/**
 * Taking one payment of a payment plan. A plan never charges by itself: a person takes each
 * payment here, through the same path as any other charge to a saved card.
 *
 * GET  /v1/installment-plans/due                    payments due in the next week or late
 * POST /v1/installment-plans/payments/:id/take      charge the saved card. quote:true only prices it
 * POST /v1/installment-plans/payments/:id/close     paid another way, or not owed. Moves no money
 * POST /v1/installment-plans/payments/:id/reopen    undo a close
 *
 * The charge number is made here from the plan payment, not sent by the browser, so two open
 * pages cannot charge the same payment twice. A new number is used only after a clear decline.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { LOCATION_IDS } from './automations.ts';
import { addDays } from './billing.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { assertCanTakeCash } from './owner-rules.ts';
import type { CollectEnv } from './billing-collect.ts';
import type { ClaimStore } from './gateway-claim.ts';
import { handleOneOffCharge } from './one-off-charge.ts';
import type { FollowUpDeps } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { assertUuid, FRESH } from './query.ts';
import { platformRoleOf } from './scope.ts';

export function isPlanPaymentPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'installment-plans') return false;
  if (method === 'GET') return parts.length === 3 && parts[2] === 'due';
  return method === 'POST' && parts.length === 5 && parts[2] === 'payments' && ['take', 'close', 'reopen'].includes(parts[4]);
}

/** Who may charge a plan payment, and so who may say it is not owed. The charge path asks the same. */
export function canTakePlanPayments(actor: Actor): boolean {
  const role = platformRoleOf(actor);
  return role === 'owner' || role === 'school_lead';
}

/**
 * Mark every plan payment that is in the payments ledger as paid. The ledger is the answer,
 * so this also catches a charge whose answer was lost and settled later.
 */
export async function matchPlanPayments(db: Queryable, memberId: string | null = null): Promise<void> {
  await db.query(
    `update installment_payments i set status = 'paid', payment_ref = mp.payment_ref, paid_on = mp.paid_on
       from manual_payments mp, installment_plans p
      where p.id = i.plan_id and i.status = 'scheduled' and mp.entry_type = 'payment'
        and mp.member_id = p.member_id and ($1::uuid is null or p.member_id = $1::uuid)
        and mp.source = 'plan' and mp.claim_key like 'plan:' || i.id || ':%'`,
    [memberId],
  );
}

const PAYMENT_SELECT = `
  select i.id, i.seq, i.amount_cents, i.status, i.payment_ref, to_char(i.due_date, 'YYYY-MM-DD') as due_on, p.member_id, p.note,
         (select count(*)::int from installment_payments n where n.plan_id = p.id) as payments,
         m.location_id, btrim(concat_ws(' ', m.first_name, m.last_name)) as member_name
    from installment_payments i
    join installment_plans p on p.id = i.plan_id
    join members m on m.id = p.member_id`;

/** The number for the next try. The last try keeps its number until it is known to have failed. */
async function chargeKey(db: Queryable, id: string): Promise<string> {
  const failed = (await db.query(
    `select count(*)::int as n from billing_gateway_claims
      where idempotency_key like $1 and status in ('declined', 'error') and staff_reason is distinct from 'unconfirmed'`,
    [`plan:${id}:%`],
  )).rows[0];
  return `plan:${id}:${Number(failed.n) + 1}`;
}

const notOwedIsForLeads = () => new CrmError(403, 'forbidden', 'Only an owner or a school lead can say a plan payment is not owed, or undo it.');

export async function handlePlanPayments(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  env: CollectEnv;
  db: Queryable;
  store?: ClaimStore;
  fetch?: typeof fetch;
  followUp?: FollowUpDeps;
}): Promise<{ status: number; body: unknown }> {
  const { actor, body, db } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (input.method === 'GET') {
    await matchPlanPayments(db);
    const today = chicagoToday();
    const rows = (await db.query(
      `${PAYMENT_SELECT} where i.status = 'scheduled' and p.status = 'scheduled' and i.due_date <= $1::date and m.location_id = any($2::text[])
        order by i.due_date, i.id limit 200`,
      [addDays(today, 7), LOCATION_IDS.filter(id => canSeeLocation(actor, id))],
    )).rows;
    return {
      status: 200,
      body: {
        payments: rows.map(row => ({
          id: String(row.id), memberId: String(row.member_id), memberName: String(row.member_name), locationId: String(row.location_id),
          dueDate: String(row.due_on), late: String(row.due_on) < today, amountCents: Number(row.amount_cents),
          seq: Number(row.seq), payments: Number(row.payments), note: row.note == null ? null : String(row.note),
        })),
      },
    };
  }

  const id = assertUuid(input.parts[3]);
  const load = async () => (await db.query(`${PAYMENT_SELECT} where i.id = $1`, [id])).rows[0];
  let payment = await load();
  if (!payment || !canSeeLocation(actor, String(payment.location_id))) throw new CrmError(404, 'not_found', 'That plan payment was not found.');
  const memberId = String(payment.member_id);
  await matchPlanPayments(db, memberId);
  payment = await load();

  if (input.parts[4] === 'reopen') {
    if (payment.payment_ref) throw new CrmError(409, 'already_paid', 'A payment was taken for this, so it stays paid.');
    if (payment.status === 'scheduled') throw new CrmError(409, 'already_open', 'This plan payment is already open.');
    if (payment.status === 'skipped' && !canTakePlanPayments(actor)) throw notOwedIsForLeads();
    // Paid with no payment behind it means someone marked it paid by hand.
    if (payment.status === 'paid') assertCanTakeCash(actor, 'Only an owner can undo a payment that was marked paid by hand.');
    const opened = await db.query(
      `with opened as (update installment_payments set status = 'scheduled', paid_on = null where id = $1 and status = $2 and payment_ref is null returning id)
       insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
       select $3, 'plan_payment_reopened', 'installment_payment', id, $4, jsonb_build_object('was', $2::text, 'amountCents', $5::int) from opened`,
      [id, payment.status, String(actor.email || ''), String(payment.location_id), Number(payment.amount_cents)],
    );
    if (!opened.rowCount) throw new CrmError(409, 'changed', 'Someone else just changed this plan payment. Reload the page.');
    return { status: 200, body: { reopened: true } };
  }

  if (payment.status !== 'scheduled') {
    throw new CrmError(409, 'already_closed', payment.status === 'paid' ? 'This plan payment is already paid. Nothing was charged.' : 'This plan payment was marked as not owed. Nothing was charged.');
  }

  if (input.parts[4] === 'close') {
    const status = body.outcome === 'paid' ? 'paid' : body.outcome === 'not_owed' ? 'skipped' : null;
    if (!status) throw new CrmError(400, 'bad_outcome', 'Choose if it was paid another way or is not owed.');
    if (status === 'skipped' && !canTakePlanPayments(actor)) throw notOwedIsForLeads();
    if (status === 'paid') assertCanTakeCash(actor, 'Only an owner can mark this as paid by hand. Nothing was changed.');
    const open = await db.query(
      `select 1 from billing_gateway_claims where idempotency_key like $1 and (status = 'pending' or staff_reason = 'unconfirmed') ${FRESH} limit 1`, [`plan:${id}:%`]);
    if (open.rowCount) throw new CrmError(409, 'charge_unconfirmed', 'Authorize.net has not confirmed a charge for this payment. Look it up under Charges to check first.');
    await db.query(
      `with closed as (update installment_payments set status = $2, paid_on = case when $2 = 'paid' then $3::date end where id = $1 and status = 'scheduled' returning id)
       insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
       select $4, 'plan_payment_closed', 'installment_payment', id, $5, jsonb_build_object('outcome', $2::text, 'amountCents', $6::int) from closed`,
      [id, status, chicagoToday(), String(actor.email || ''), String(payment.location_id), Number(payment.amount_cents)],
    );
    return { status: 200, body: { closed: true, status } };
  }

  const quote = body.quote === true;
  const answer = await handleOneOffCharge({
    ...input,
    // With charging off, the charge path prices the payment and stops there.
    env: quote ? { ...input.env, BILLING_CHARGES_ENABLED: '0' } : input.env,
    source: 'plan',
    body: {
      locationId: String(payment.location_id),
      memberId,
      category: body.category,
      amountCents: Number(payment.amount_cents),
      description: `Plan payment ${payment.seq} of ${payment.payments}`,
      paymentMethodId: body.paymentMethodId,
      expectedTotalCents: body.expectedTotalCents,
      checkedInvoice: body.checkedInvoice,
      idempotencyKey: quote ? undefined : await chargeKey(db, id),
    },
  });
  if (!quote) await matchPlanPayments(db, memberId);
  return answer;
}
