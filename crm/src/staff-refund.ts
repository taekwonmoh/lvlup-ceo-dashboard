/**
 * Staff refund and void.
 *
 * STAFF_REFUNDS_ENABLED defaults off. Off means this route writes nothing and
 * does not call Authorize.net. On, an owner or a manager (the billing switch,
 * and not front desk or instructor) can refund or void.
 *
 * Full and partial refunds cannot exceed the amount still refundable. A void
 * is the whole unsettled charge. Each post writes an audit_log row and updates
 * the charge, the invoice refunded balance, and a ledger entry when the family
 * is known. paid_through_on is not moved.
 */
import type { Actor } from './auth.ts';
import { canSeeLocation } from './auth.ts';
import { assertSwitch } from './staff-access.ts';
import { CrmError } from './errors.ts';
import { findCardPayload } from './card-guard.ts';
import { chicagoToday } from './dates.ts';
import { isLocationId } from './automations.ts';
import { postAccountAdjustment, postVoid, type RefundEnv } from './refunds.ts';
import type { SqlPool } from './query.ts';
import { applyPaymentFollowUp, paymentReceiptsEnabled, type FollowUpDeps, type PaymentEvent } from './payment-followup.ts';

export type StaffRefundEnv = RefundEnv & { STAFF_REFUNDS_ENABLED?: string };

export function staffRefundsEnabled(env: { STAFF_REFUNDS_ENABLED?: string } | undefined): boolean {
  return env?.STAFF_REFUNDS_ENABLED === '1';
}

/** Owner and manager. Front desk and instructor are refused even if billing is on. */
export function assertCanRefund(actor: Actor): void {
  assertSwitch(actor, 'billing');
  const role = actor.platformRole;
  if (role === 'front_desk' || role === 'coach' || role === 'family') {
    throw new CrmError(403, 'forbidden', 'Only an owner or a manager can refund.');
  }
  if (role === 'owner' || role === 'school_lead') return;
  if (!role && (actor.role === 'admin' || actor.canFinance)) return;
  if (role) throw new CrmError(403, 'forbidden', 'Only an owner or a manager can refund.');
  throw new CrmError(403, 'forbidden', 'Only an owner or a manager can refund.');
}

export type RefundBalanceInput = {
  originalCents: number;
  alreadyRefundedCents: number;
  amountCents: number;
  action: 'refund' | 'void';
};

export type RefundBalance =
  | { ok: true; remainingCents: number; refundedCents: number; status: 'partial' | 'refunded' | 'voided' }
  | { ok: false; code: 'bad_amount' | 'exceeds_remaining' | 'void_must_be_full' };

/** Pure cap. Remaining is original minus what was already refunded. */
export function planRefundBalance(input: RefundBalanceInput): RefundBalance {
  const original = input.originalCents;
  const already = input.alreadyRefundedCents;
  const amount = input.amountCents;
  if (!Number.isInteger(original) || original <= 0) return { ok: false, code: 'bad_amount' };
  if (!Number.isInteger(already) || already < 0) return { ok: false, code: 'bad_amount' };
  if (!Number.isInteger(amount) || amount <= 0) return { ok: false, code: 'bad_amount' };
  const remaining = original - already;
  if (remaining <= 0) return { ok: false, code: 'exceeds_remaining' };
  if (input.action === 'void') {
    if (amount !== remaining || already !== 0) return { ok: false, code: 'void_must_be_full' };
    return { ok: true, remainingCents: 0, refundedCents: original, status: 'voided' };
  }
  if (amount > remaining) return { ok: false, code: 'exceeds_remaining' };
  const refundedCents = already + amount;
  const left = original - refundedCents;
  return {
    ok: true,
    remainingCents: left,
    refundedCents,
    status: left === 0 ? 'refunded' : 'partial',
  };
}

export function isStaffRefundPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'billing' && parts[2] === 'staff-refunds' && parts.length === 3;
}

function cleanReason(raw: unknown): string {
  const reason = String(raw ?? '').trim();
  if (!reason) throw new CrmError(400, 'reason_required', 'A reason is required.');
  if (reason.length > 1000) throw new CrmError(400, 'reason_too_long', 'reason must be at most 1000 characters.');
  return reason;
}

function cleanNote(raw: unknown): string | null {
  if (raw == null || String(raw).trim() === '') return null;
  const note = String(raw).trim();
  if (note.length > 1000) throw new CrmError(400, 'note_too_long', 'note must be at most 1000 characters.');
  return note;
}

export async function applyRefundBalances(
  pool: SqlPool,
  input: {
    action: 'refund' | 'void';
    amountCents: number;
    originalTransId: string;
    locationId: string;
    adjustmentId: string;
    actorEmail: string;
    reason: string;
    note: string | null;
    familyId: string | null;
    memberId: string | null;
    on: string;
    plan: Extract<RefundBalance, { ok: true }>;
  },
): Promise<void> {
  await pool.query(
    `update charges
        set refunded_cents = least(amount_cents, coalesce(refunded_cents, 0) + $2),
            status = case
              when $3 = 'void' then 'voided'::charge_status
              when coalesce(refunded_cents, 0) + $2 >= amount_cents then 'refunded'::charge_status
              else status
            end
      where trans_id = $1`,
    [input.originalTransId, input.action === 'void' ? input.plan.refundedCents : input.amountCents, input.action],
  );
  await pool.query(
    `update invoices i
        set refunded_cents = least(i.total_cents, coalesce(i.refunded_cents, 0) + $2),
            status = case when $3 = 'void' then 'void'::invoice_status else i.status end
       from charges c
      where c.trans_id = $1 and c.invoice_id = i.id`,
    [input.originalTransId, input.action === 'void' ? input.plan.refundedCents : input.amountCents, input.action],
  );
  await pool.query(
    `update billing_charge_ledger
        set refunded_cents = least(amount_cents, coalesce(refunded_cents, 0) + $2),
            updated_at = now()
      where gateway_trans_id = $1`,
    [input.originalTransId, input.action === 'void' ? input.plan.refundedCents : input.amountCents],
  );
  if (input.familyId && input.memberId) {
    await pool.query(
      `insert into ledger_entries
         (occurred_on, family_id, member_id, location_id, source_type, source_id, amount_cents, memo)
       values ($1::date, $2, $3, $4, $5, $6, $7, $8)`,
      [
        input.on,
        input.familyId,
        input.memberId,
        input.locationId,
        input.action === 'void' ? 'void' : 'refund',
        input.adjustmentId,
        -Math.abs(input.amountCents),
        input.action === 'void' ? 'void' : 'refund',
      ],
    );
  }
  await pool.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
     values ($1, $2, 'account_adjustment', $3, $4, $5::jsonb)`,
    [
      input.actorEmail,
      input.action === 'void' ? 'payment_voided' : 'payment_refunded',
      input.adjustmentId,
      input.locationId,
      JSON.stringify({
        amountCents: input.amountCents,
        originalTransId: input.originalTransId,
        reason: input.reason,
        note: input.note,
        remainingCents: input.plan.remainingCents,
        status: input.plan.status,
      }),
    ],
  );
}

export async function handleStaffRefund(input: {
  actor: Actor | null;
  body: Record<string, unknown>;
  env: StaffRefundEnv;
  pool: SqlPool;
  followUp?: FollowUpDeps;
  today?: string;
  postAdjustment?: typeof postAccountAdjustment;
  postVoidFn?: typeof postVoid;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (findCardPayload(input.body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A refund references the prior transaction.');
  }
  if (!staffRefundsEnabled(input.env)) {
    return { status: 200, body: { enabled: false, persisted: false, charged: false, gateway: { attempted: false } } };
  }
  assertCanRefund(input.actor);
  if (input.body.confirm !== true) {
    throw new CrmError(400, 'confirm_required', 'Confirm the refund before it is saved.');
  }
  const locationId = String(input.body.locationId || '').trim();
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(input.actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  const action = input.body.action === 'void' || input.body.unsettled === true ? 'void' : 'refund';
  const reason = cleanReason(input.body.reason);
  const note = cleanNote(input.body.note);
  const originalCents = Number(input.body.originalAmountCents ?? input.body.original_amount_cents);
  const already = Number(input.body.alreadyRefundedCents ?? input.body.already_refunded_cents ?? 0);
  const amountCents = Number(input.body.amountCents ?? input.body.amount_cents);
  const plan = planRefundBalance({
    originalCents,
    alreadyRefundedCents: Number.isFinite(already) ? already : -1,
    amountCents,
    action,
  });
  if (!plan.ok) {
    const message = plan.code === 'void_must_be_full'
      ? 'A void is the full unsettled amount. Use a refund for part of a settled charge.'
      : plan.code === 'exceeds_remaining'
        ? 'That amount is more than the refundable balance.'
        : 'Enter a refund amount.';
    throw new CrmError(400, plan.code, message);
  }
  const on = input.today || chicagoToday();
  const originalTransId = String(input.body.originalTransId ?? input.body.original_trans_id ?? '').trim();
  const postAdjustment = input.postAdjustment || postAccountAdjustment;
  const postVoidFn = input.postVoidFn || postVoid;
  const posted = action === 'void'
    ? await postVoidFn(input.pool, input.actor, {
      ...input.body,
      reason,
      amountCents: plan.refundedCents,
      originalAmountCents: originalCents,
      idempotencyKey: input.body.idempotencyKey || `void:${locationId}:${originalTransId}`,
      locationId,
    }, input.env)
    : await postAdjustment(input.pool, input.actor, {
      ...input.body,
      kind: 'refund',
      reason,
      amountCents,
      originalAmountCents: originalCents,
      locationId,
      gateway: input.body.gateway === true,
    }, input.env);

  const postedBody = posted.body as {
    id?: string;
    familyId?: string | null;
    memberId?: string | null;
    idempotent?: boolean;
    gatewayTransId?: string | null;
    amountCents?: number;
  };
  if (!postedBody.idempotent && postedBody.id) {
    await applyRefundBalances(input.pool, {
      action,
      amountCents: action === 'void' ? plan.refundedCents : amountCents,
      originalTransId,
      locationId,
      adjustmentId: postedBody.id,
      actorEmail: input.actor.email,
      reason,
      note,
      familyId: postedBody.familyId || null,
      memberId: postedBody.memberId || null,
      on,
      plan,
    });
  }
  let receipt: unknown = null;
  if (input.followUp && paymentReceiptsEnabled(input.followUp.env) && !postedBody.idempotent) {
    const event: PaymentEvent = {
      outcome: action === 'void' ? 'voided' : 'refunded',
      source: action === 'void' ? 'void' : 'refund',
      locationId,
      amountCents: action === 'void' ? plan.refundedCents : amountCents,
      on,
      invoiceNumber: String(input.body.originalInvoiceNumber || input.body.original_invoice_number || originalTransId),
      transactionId: postedBody.gatewayTransId || originalTransId,
      purpose: reason,
      memberId: postedBody.memberId || null,
      familyId: postedBody.familyId || null,
      email: input.body.email == null ? null : String(input.body.email),
      cardBrand: input.body.cardBrand == null ? null : String(input.body.cardBrand),
      last4: input.body.last4 == null ? null : String(input.body.last4),
    };
    receipt = await applyPaymentFollowUp(input.followUp, event);
  }
  return {
    status: posted.status,
    body: {
      ...(posted.body as Record<string, unknown>),
      enabled: true,
      action,
      balance: plan,
      note,
      charged: false,
      receipt,
    },
  };
}
