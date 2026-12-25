/**
 * Refunds, credits & account adjustments (ops-refunds).
 *
 * Posts a REFUND, a goodwill/account CREDIT, or a manual ACCOUNT ADJUSTMENT to the
 * member/family ledger (`account_adjustments`, migration 043) AND — only for a
 * refund, and only when the Authorize.net charge gate is on — would submit the
 * matching gateway refund. The two halves are deliberately independent:
 *
 *   * LEDGER (always works, no gateway needed). The accounting record — amount
 *     (signed, in the member's favor), reason, the original payment it reverses
 *     (for a refund), the finance staff actor, and the date — is written whether
 *     or not any gateway call is ever made. A goodwill credit or a manual
 *     correction touches the gateway at all and posts here with gateway_status
 *     'none'. The post is idempotent on a deterministic key: a retried post of the
 *     same refund is a no-op, never a double-post.
 *
 *   * GATEWAY (built, but gated OFF — same posture as the charge path). A refund
 *     that returns money to the card/bank on file goes through the gated
 *     `attemptRefund` → `submitRefund`, which is SANDBOX-ONLY and throws
 *     synchronously while BILLING_CHARGES_ENABLED is off (and throws for live
 *     mode). This module NEVER calls it unless that existing charge gate is on
 *     (it is not), so with the gate off the ledger intent is recorded and the
 *     gateway is simply not touched — a live refund is never silently "succeeded".
 *     No new live flag is introduced: the gateway refund reuses the charge gate.
 *
 * A refund references a prior transaction id and a stored CIM profile, never a
 * card number — `findCardPayload` refuses a PAN in the request body, exactly like
 * the charge path. Staff can refund part of a captured payment. One refund cannot
 * exceed the original, and the sum of every partial refund against that original
 * cannot exceed it either. A later partial that quotes a different original
 * amount is refused, so the cap cannot be raised after the first refund.
 *
 * Staff-only and finance-scoped: `assertFinance` (admin or a staff login with
 * finance access) plus `canSeeLocation`. Posting a refund/credit/adjustment is a
 * money/accounting action, so it sits behind the same finance gate as the GymDesk
 * revenue view, a tier above the plain-staff ops routes.
 *
 * A refund or void also needs an owner or a school lead and STAFF_REFUNDS_ENABLED. When
 * money would really go back, the payment is read from the payments ledger: its amount,
 * school, card, and merchant account never come from the request.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { assertStaffFamilyScope } from './family-scope.ts';
import { assertSwitch } from './staff-access.ts';
import { isLocationId } from './automations.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { findCardPayload } from './card-guard.ts';
import { attemptRefund, attemptVoid, type ChargeEnv, type RefundBody } from './charge-gate.ts';
import type { SubmitChargeDeps } from './authorize.ts';
import { findGatewayPayment, type LedgerPayment } from './payments-ledger.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { assertRefundsOpen } from './refund-access.ts';

export type RefundEnv = ChargeEnv & { STAFF_REFUNDS_ENABLED?: string };

const KINDS = new Set(['refund', 'credit', 'adjustment']);
const CATEGORIES = new Set(['refund', 'goodwill', 'correction', 'overpayment', 'promo', 'other']);

/** `POST /v1/account-adjustments` — post a refund, credit, or adjustment. */
export function isRefundPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'account-adjustments' && parts.length === 2;
}

/**
 * The validated, normalized shape of a refund/credit/adjustment, DB-free. A pure
 * transform of the request body: it decides amount sign, kind, the original-
 * payment reference, and the per-request "refund ≤ original" rule, and refuses a
 * card payload — with no database access at all.
 */
export type NormalizedAdjustment = {
  kind: 'refund' | 'credit' | 'adjustment';
  amountCents: number;
  reason: string;
  category: string | null;
  occurredOn: string;
  originalTransId: string | null;
  originalInvoiceNumber: string | null;
  originalAmountCents: number | null;
  /** Caller-supplied stable idempotency key, if any. */
  idempotencyKey: string | null;
  /** Gateway refund request parts (refund only; used only when the charge gate is on). */
  gateway: { requested: boolean; customerProfileId: string | null; paymentProfileId: string | null; paymentProfileType: 'card' | 'bank' | null };
};

function slug(reason: string): string {
  return reason.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x';
}

/**
 * Validate and normalize the request body into a `NormalizedAdjustment`. Pure and
 * DB-free. Throws `CrmError` on any bad field. The "refund amount can't exceed the
 * original" rule is applied here per-request; the cumulative-across-refunds rule
 * is enforced in `postAccountAdjustment` inside the posting transaction.
 */
export function normalizeAdjustment(body: Record<string, unknown>): NormalizedAdjustment {
  // No card number ever reaches the ledger or the gateway — a refund references
  // the prior transaction, never a PAN.
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A refund references the prior transaction.');
  }

  const kind = String(body.kind || '').trim();
  if (!KINDS.has(kind)) throw new CrmError(400, 'bad_kind', 'kind must be refund, credit, or adjustment.');

  const amountCents = Number(body.amountCents ?? body.amount_cents);
  if (!Number.isInteger(amountCents) || amountCents === 0) {
    throw new CrmError(400, 'bad_amount', 'amountCents must be a non-zero integer.');
  }
  // A refund and a credit are always in the member's favor (positive). Only an
  // adjustment may be a negative debit.
  if (kind !== 'adjustment' && amountCents <= 0) {
    throw new CrmError(400, 'bad_amount', 'A refund or credit amount must be positive.');
  }

  const reason = String(body.reason ?? '').trim();
  if (!reason) throw new CrmError(400, 'reason_required', 'A reason is required.');
  if (reason.length > 1000) throw new CrmError(400, 'reason_too_long', 'reason must be at most 1000 characters.');

  const rawCategory = body.category == null ? '' : String(body.category).trim();
  if (rawCategory && !CATEGORIES.has(rawCategory)) throw new CrmError(400, 'bad_category', 'Unknown category.');
  const category = rawCategory || null;

  const occurredOn = body.occurredOn ? String(body.occurredOn).trim() : chicagoToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(occurredOn)) throw new CrmError(400, 'bad_date', 'occurredOn must be YYYY-MM-DD.');

  let originalTransId: string | null = null;
  let originalInvoiceNumber: string | null = null;
  let originalAmountCents: number | null = null;
  if (kind === 'refund') {
    originalTransId = String(body.originalTransId ?? body.original_trans_id ?? '').trim();
    if (!/^\d{1,20}$/.test(originalTransId)) {
      throw new CrmError(400, 'bad_ref_trans', 'A refund must reference the original transaction id.');
    }
    originalAmountCents = Number(body.originalAmountCents ?? body.original_amount_cents);
    if (!Number.isInteger(originalAmountCents) || originalAmountCents <= 0) {
      throw new CrmError(400, 'original_amount_required', 'A refund must carry the original payment amount.');
    }
    // Per-request rule: one refund can never exceed the original payment.
    if (amountCents > originalAmountCents) {
      throw new CrmError(400, 'refund_exceeds_original', 'A refund cannot exceed the original payment.');
    }
    const inv = body.originalInvoiceNumber ?? body.original_invoice_number;
    originalInvoiceNumber = inv == null || String(inv).trim() === '' ? null : String(inv).trim();
  }

  const idempRaw = body.idempotencyKey ?? body.idempotency_key;
  const idempotencyKey = idempRaw == null || String(idempRaw).trim() === '' ? null : String(idempRaw).trim();

  const gatewayRequested = kind === 'refund' && (body.gateway === true || body.gateway === 'true');
  const customerProfileId = body.customerProfileId == null ? null : String(body.customerProfileId).trim() || null;
  const paymentProfileId = body.paymentProfileId == null ? null : String(body.paymentProfileId).trim() || null;
  const ppType = body.paymentProfileType;
  const paymentProfileType = ppType === 'bank' || ppType === 'card' ? ppType : null;

  return {
    kind: kind as NormalizedAdjustment['kind'],
    amountCents,
    reason,
    category,
    occurredOn,
    originalTransId,
    originalInvoiceNumber,
    originalAmountCents,
    idempotencyKey,
    gateway: { requested: gatewayRequested, customerProfileId, paymentProfileId, paymentProfileType },
  };
}

/**
 * Deterministic idempotency key, DB-free. A caller-supplied key always wins. The
 * default dedupes an exact retry: a refund keys on (location, original txn,
 * amount) so re-submitting the same refund is a no-op, while a DIFFERENT partial
 * amount against the same original is a new row; a credit/adjustment keys on the
 * subject + amount + date + reason.
 */
export function adjustmentDedupeKey(input: {
  norm: NormalizedAdjustment;
  locationId: string;
  familyId: string | null;
  memberId: string | null;
}): string {
  const { norm } = input;
  if (norm.idempotencyKey) return `k:${norm.idempotencyKey}`;
  if (norm.kind === 'refund') {
    return `refund:${input.locationId}:${norm.originalTransId}:${norm.amountCents}`;
  }
  return `${norm.kind}:${input.familyId || '-'}:${input.memberId || '-'}:${norm.amountCents}:${norm.occurredOn}:${slug(norm.reason)}`;
}

type Resolved = { familyId: string | null; memberId: string | null };

/** Resolve the subject member/family server-side. A member supplies its family. */
async function resolveSubject(pool: SqlPool, actor: Actor, body: Record<string, unknown>): Promise<Resolved> {
  const rawMember = body.memberId == null ? '' : String(body.memberId).trim();
  const rawFamily = body.familyId == null ? '' : String(body.familyId).trim();
  if (rawMember) {
    const id = assertUuid(rawMember);
    const row = await pool.query(`select id, family_id, location_id from members where id = $1`, [id]);
    if (!row.rowCount || !canSeeLocation(actor, String(row.rows[0].location_id || ''))) throw new CrmError(404, 'unknown_member', 'That member is not recognized.');
    return { memberId: id, familyId: row.rows[0].family_id ? String(row.rows[0].family_id) : (rawFamily ? assertUuid(rawFamily) : null) };
  }
  if (rawFamily) {
    const id = assertUuid(rawFamily);
    const row = await pool.query(`select id from families where id = $1`, [id]);
    if (!row.rowCount) throw new CrmError(404, 'unknown_family', 'That family is not recognized.');
    await assertStaffFamilyScope(pool, actor, id);
    return { memberId: null, familyId: id };
  }
  throw new CrmError(400, 'no_subject', 'A memberId or familyId is required.');
}

/**
 * The payment a gateway refund or void sends back. What the browser says about it only has
 * to agree. A charge the ledger does not have is refunded in Authorize.net.
 */
async function originalPayment(
  pool: SqlPool, transactionId: string, claimed: { locationId: string; amountCents: number; familyId: string | null },
): Promise<LedgerPayment> {
  const paid = await findGatewayPayment(pool, transactionId);
  if (!paid || paid.locationId !== claimed.locationId || (paid.familyId && claimed.familyId && paid.familyId !== claimed.familyId)) {
    throw new CrmError(404, 'payment_not_found', 'That card payment is not in the CRM for this family and school. Nothing was refunded.');
  }
  if (paid.totalCents !== claimed.amountCents) {
    throw new CrmError(409, 'original_amount_mismatch', 'The original amount does not match the payment on file. Nothing was refunded.');
  }
  return paid;
}

export type PostAdjustmentDeps = SubmitChargeDeps & {
  /** Injected in tests. Defaults to the gated `attemptRefund`. */
  attemptRefund?: typeof attemptRefund;
  /** Injected in tests. Defaults to the gated `attemptVoid`. */
  attemptVoid?: typeof attemptVoid;
};

type AdjustmentRow = {
  id: string;
  kind: string;
  amount_cents: number;
  location_id: string;
  family_id: string | null;
  member_id: string | null;
  occurred_on: string;
  gateway_status: string;
  gateway_trans_id: string | null;
};

function adjustmentResponse(row: AdjustmentRow, extra: Record<string, unknown>) {
  return {
    id: String(row.id),
    kind: String(row.kind),
    amountCents: Number(row.amount_cents),
    locationId: String(row.location_id),
    familyId: row.family_id ? String(row.family_id) : null,
    memberId: row.member_id ? String(row.member_id) : null,
    occurredOn: String(row.occurred_on),
    ledger: 'posted' as const,
    gatewayStatus: String(row.gateway_status),
    gatewayTransId: row.gateway_trans_id ? String(row.gateway_trans_id) : null,
    ...extra,
  };
}

/**
 * Post a refund / credit / adjustment. The ledger write ALWAYS happens (it works
 * with the gateway gated off); the gateway refund is attempted only when the
 * charge gate is on, which it is not. Idempotent on `adjustmentDedupeKey`.
 */
export async function postAccountAdjustment(
  pool: SqlPool,
  actor: Actor | null,
  body: Record<string, unknown>,
  env: RefundEnv,
  deps: PostAdjustmentDeps = {},
) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  // Finance-scoped: posting money/accounting entries sits behind the finance gate.
  assertSwitch(actor, 'billing');

  const locationId = body.locationId == null ? '' : String(body.locationId).trim();
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');

  const norm = normalizeAdjustment(body);
  if (norm.kind === 'refund') assertRefundsOpen(actor, env);
  const subject = await resolveSubject(pool, actor, body);
  const toGateway = norm.kind === 'refund' && norm.gateway.requested && env.BILLING_CHARGES_ENABLED === '1';
  const paid = toGateway
    ? await originalPayment(pool, norm.originalTransId!, { locationId, amountCents: norm.originalAmountCents!, familyId: subject.familyId })
    : null;
  const dedupeKey = adjustmentDedupeKey({ norm, locationId, familyId: subject.familyId, memberId: subject.memberId });

  let inserted: AdjustmentRow | null = null;
  let idempotent = false;
  try {
    const result = await withTx(pool, async (client: Sql) => {
      // Idempotency first: an identical prior post short-circuits to a no-op, so a
      // retry neither re-checks the cumulative cap nor re-attempts the gateway.
      const existing = await client.query(
        `select id, kind, amount_cents, location_id, family_id, member_id, occurred_on, gateway_status, gateway_trans_id
         from account_adjustments where idempotency_key = $1`,
        [dedupeKey],
      );
      if (existing.rowCount) return { row: existing.rows[0] as AdjustmentRow, created: false };

      // Cumulative rule: the sum of all partial refunds against one original
      // transaction (at this school) can never exceed the original payment.
      // The lock serializes two staff posts against the same payment. The cap
      // is the original amount already stored, so a later post cannot raise it.
      if (norm.kind === 'refund') {
        await client.query(
          `select pg_advisory_xact_lock(hashtext($1))`,
          [`refund:${locationId}:${norm.originalTransId}`],
        );
        const voided = await client.query(
          `select id from account_adjustments where kind = 'void' and location_id = $1 and original_trans_id = $2 limit 1`,
          [locationId, norm.originalTransId],
        );
        if (voided.rowCount) {
          throw new CrmError(409, 'already_voided', 'This payment was voided. It cannot also be refunded.');
        }
        const prior = await client.query(
          `select coalesce(sum(amount_cents), 0)::int as refunded,
                  min(original_amount_cents)::int as original_amount
           from account_adjustments
           where kind = 'refund' and location_id = $1 and original_trans_id = $2`,
          [locationId, norm.originalTransId],
        );
        const already = Number(prior.rows[0]?.refunded ?? 0);
        const storedRaw = prior.rows[0]?.original_amount;
        const storedOriginal = storedRaw == null ? null : Number(storedRaw);
        if (storedOriginal != null && storedOriginal !== norm.originalAmountCents) {
          throw new CrmError(409, 'original_amount_mismatch', 'This payment was already refunded against a different original amount.');
        }
        const cap = storedOriginal ?? norm.originalAmountCents ?? 0;
        if (already + norm.amountCents > cap) {
          throw new CrmError(409, 'refund_exceeds_original', 'Refunds against this payment would exceed the original.');
        }
      }

      const ins = await client.query(
        `insert into account_adjustments
           (occurred_on, location_id, family_id, member_id, kind, amount_cents, reason, category,
            original_trans_id, original_invoice_number, original_amount_cents,
            gateway_status, actor_staff_id, actor_email, idempotency_key)
         values ($1::date, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'none', $12, $13, $14)
         on conflict (idempotency_key) do nothing
         returning id, kind, amount_cents, location_id, family_id, member_id, occurred_on, gateway_status, gateway_trans_id`,
        [
          norm.occurredOn, locationId, subject.familyId, subject.memberId, norm.kind, norm.amountCents,
          norm.reason, norm.category, norm.originalTransId, norm.originalInvoiceNumber, norm.originalAmountCents,
          // The signed-token Actor carries no staff_users id, only an email; record
          // the actor by email and leave the FK null.
          null, actor.email, dedupeKey,
        ],
      );
      if (ins.rowCount) return { row: ins.rows[0] as AdjustmentRow, created: true };
      // Lost a concurrent race on the same key: fetch the winner.
      const winner = await client.query(
        `select id, kind, amount_cents, location_id, family_id, member_id, occurred_on, gateway_status, gateway_trans_id
         from account_adjustments where idempotency_key = $1`,
        [dedupeKey],
      );
      return { row: winner.rows[0] as AdjustmentRow, created: false };
    });
    inserted = result.row;
    idempotent = !result.created;
  } catch (err) {
    rethrowDb(err);
  }

  const row = inserted!;

  // Gateway refund — built but gated OFF. Only a NEW refund row that explicitly
  // requested a gateway refund, and only when the EXISTING charge gate is on,
  // reaches the gateway. The gate is off, so this branch is inert: the ledger
  // intent stands and the gateway is never touched. A live refund is never
  // silently succeeded.
  let gateway: Record<string, unknown> = norm.kind === 'refund'
    ? { attempted: false, status: row.gateway_status, reason: idempotent ? 'already_posted' : 'charges_disabled' }
    : { attempted: false, status: 'none', reason: 'not_applicable' };

  if (!idempotent && paid) {
    const doRefund = deps.attemptRefund || attemptRefund;
    const refundBody: RefundBody = {
      customerProfileId: paid.customerProfileId ?? undefined,
      paymentProfileId: paid.paymentProfileId ?? undefined,
      amountCents: norm.amountCents,
      refTransId: norm.originalTransId ?? undefined,
      // Authorize.net refuses an invoice number over 20 characters.
      invoiceNumber: (paid.invoiceNumber ?? `refund-${row.id}`).slice(0, 20),
      paymentProfileType: paid.method,
      // The account that took the money. It can differ from the member's school.
      locationId: paid.locationId,
      merchantLocationId: paid.merchantLocationId ?? undefined,
    };
    try {
      const res = await doRefund(env, refundBody, { fetch: deps.fetch });
      await pool.query(
        `update account_adjustments set gateway_status = 'submitted', gateway_trans_id = $2 where id = $1`,
        [row.id, res.transactionId],
      );
      row.gateway_status = 'submitted';
      row.gateway_trans_id = res.transactionId;
      gateway = { attempted: true, status: 'submitted', transactionId: res.transactionId };
    } catch (err) {
      // The ledger intent is already recorded; mark the gateway attempt failed and
      // surface the code. The refund did not go through — never reported as done.
      await pool.query(`update account_adjustments set gateway_status = 'failed' where id = $1`, [row.id]);
      row.gateway_status = 'failed';
      const code = err instanceof CrmError ? String(err.details?.gatewayCode ?? err.code) : 'refund_error';
      gateway = { attempted: true, status: 'failed', code };
    }
  }

  return {
    status: idempotent ? 200 : 201,
    body: adjustmentResponse(row, { idempotent, gateway }),
  };
}

/** `POST /v1/billing/voids` — full void of an unsettled charge, on the member ledger. */
export function isVoidPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'billing' && parts[2] === 'voids' && parts.length === 3;
}

/**
 * Record a full void and, when the charge flag is on, submit it. A smaller
 * amount is refused (that is a refund). The same idempotency key does not
 * call the gateway twice.
 */
export async function postVoid(
  pool: SqlPool,
  actor: Actor | null,
  body: Record<string, unknown>,
  env: RefundEnv,
  deps: PostAdjustmentDeps = {},
) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertRefundsOpen(actor, env);
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A void references the prior transaction.');
  }
  const locationId = body.locationId == null ? '' : String(body.locationId).trim();
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  const idempotencyKey = String(body.idempotencyKey ?? body.idempotency_key ?? '').trim();
  if (!idempotencyKey) throw new CrmError(400, 'idempotency_required', 'A void requires an Idempotency-Key.');
  const originalTransId = String(body.originalTransId ?? body.original_trans_id ?? '').trim();
  if (!/^\d{1,20}$/.test(originalTransId)) {
    throw new CrmError(400, 'bad_ref_trans', 'A void must reference the original transaction id.');
  }
  const originalAmountCents = Number(body.originalAmountCents ?? body.original_amount_cents);
  if (!Number.isInteger(originalAmountCents) || originalAmountCents <= 0) {
    throw new CrmError(400, 'original_amount_required', 'A void must carry the original payment amount.');
  }
  if (body.amountCents != null && Number(body.amountCents) !== originalAmountCents) {
    throw new CrmError(400, 'partial_void', 'A void reverses the whole transaction. Use a refund for a partial amount.');
  }
  const reason = String(body.reason ?? '').trim();
  if (!reason) throw new CrmError(400, 'reason_required', 'A reason is required.');
  const subject = await resolveSubject(pool, actor, body);
  const paid = env.BILLING_CHARGES_ENABLED === '1'
    ? await originalPayment(pool, originalTransId, { locationId, amountCents: originalAmountCents, familyId: subject.familyId })
    : null;
  const dedupeKey = `void:${idempotencyKey}`;
  const occurredOn = body.occurredOn ? String(body.occurredOn).trim() : chicagoToday();

  let inserted: AdjustmentRow | null = null;
  let idempotent = false;
  const result = await withTx(pool, async (client: Sql) => {
    const existing = await client.query(
      `select id, kind, amount_cents, location_id, family_id, member_id, occurred_on, gateway_status, gateway_trans_id
       from account_adjustments where idempotency_key = $1`,
      [dedupeKey],
    );
    if (existing.rowCount) return { row: existing.rows[0] as AdjustmentRow, created: false };
    const prior = await client.query(
      `select kind from account_adjustments where location_id = $1 and original_trans_id = $2`,
      [locationId, originalTransId],
    );
    if (prior.rows.some(row => row.kind === 'void' || row.kind === 'refund')) {
      throw new CrmError(409, 'already_reversed', 'This payment already has a refund or a void.');
    }
    const ins = await client.query(
      `insert into account_adjustments
         (occurred_on, location_id, family_id, member_id, kind, amount_cents, reason, category,
          original_trans_id, original_invoice_number, original_amount_cents,
          gateway_status, actor_staff_id, actor_email, idempotency_key)
       values ($1::date, $2, $3, $4, 'void', $5, $6, 'refund', $7, $8, $9, 'none', $10, $11, $12)
       on conflict (idempotency_key) do nothing
       returning id, kind, amount_cents, location_id, family_id, member_id, occurred_on, gateway_status, gateway_trans_id`,
      [
        occurredOn, locationId, subject.familyId, subject.memberId, originalAmountCents, reason,
        originalTransId, body.originalInvoiceNumber ?? null, originalAmountCents,
        null, actor.email, dedupeKey,
      ],
    );
    if (ins.rowCount) return { row: ins.rows[0] as AdjustmentRow, created: true };
    const winner = await client.query(
      `select id, kind, amount_cents, location_id, family_id, member_id, occurred_on, gateway_status, gateway_trans_id
       from account_adjustments where idempotency_key = $1`,
      [dedupeKey],
    );
    return { row: winner.rows[0] as AdjustmentRow, created: false };
  });
  inserted = result.row;
  idempotent = !result.created;
  const row = inserted!;
  let gateway: Record<string, unknown> = {
    attempted: false,
    status: row.gateway_status,
    reason: idempotent ? 'already_posted' : 'charges_disabled',
  };
  if (!idempotent && paid) {
    const doVoid = deps.attemptVoid || attemptVoid;
    try {
      const res = await doVoid(env, {
        refTransId: originalTransId,
        originalAmountCents,
        amountCents: originalAmountCents,
        invoiceNumber: (paid.invoiceNumber || 'void').slice(0, 20),
        locationId,
        merchantLocationId: paid.merchantLocationId ?? undefined,
      }, { fetch: deps.fetch });
      await pool.query(
        `update account_adjustments set gateway_status = 'submitted', gateway_trans_id = $2 where id = $1`,
        [row.id, res.transactionId],
      );
      row.gateway_status = 'submitted';
      row.gateway_trans_id = res.transactionId;
      gateway = { attempted: true, status: 'submitted', transactionId: res.transactionId };
    } catch (err) {
      await pool.query(`update account_adjustments set gateway_status = 'failed' where id = $1`, [row.id]);
      row.gateway_status = 'failed';
      const code = err instanceof CrmError ? String(err.details?.gatewayCode ?? err.code) : 'void_error';
      gateway = { attempted: true, status: 'failed', code };
    }
  }
  return {
    status: idempotent ? 200 : 201,
    body: adjustmentResponse(row, { idempotent, gateway, voided: row.gateway_status === 'submitted' }),
  };
}
