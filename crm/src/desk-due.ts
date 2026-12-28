/**
 * A payment taken at the register for one thing that is owed: a tuition bill the CRM does
 * not collect by itself, or a spot at an event.
 *
 * The register sends which one it is. The payment is then saved with it, so the bill is
 * settled, the roster says who paid, and the same thing cannot be paid for twice.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import type { CountedSale } from './billing-plan.ts';
import { billToTake, deskKeptCents } from './billing-price.ts';
import { asDay } from './dates.ts';
import { CrmError } from './errors.ts';
import { lockPayment } from './money-back.ts';
import type { Queryable } from './payment-link.ts';
import { addPaymentTask } from './payment-tasks.ts';
import { newSales, ordinarySales, TUITION_KINDS } from './payments-ledger.ts';
import type { PosCategoryId } from './pos-charge.ts';
import { assertUuid } from './query.ts';

export type DeskDue = {
  /** "bill:<schedule>:<date>" or "event:<sign-up>". */
  key: string;
  category: PosCategoryId;
  /** Tuition carries the card or bank fee, like a payment the billing run takes. An event at the desk does not. */
  addsFee: boolean;
  /** Set for tuition. */
  membershipId: string | null;
  periodOn: string | null;
  /** The sign-up, for an event. */
  refId: string | null;
  /** Already paid for this bill when it was looked at, and not all of it. The rest can be taken once. */
  seenCents?: number;
  /** Ordinary sales counted for it, so only the rest is taken now. They are saved as this bill's own with the payment. */
  countedSales?: CountedSale[];
  /** The family's ordinary tuition sales when this was looked at. One that is not among them was saved since, and it may be for the same month. */
  seenSales?: string[];
};

type Wanted = {
  memberId: string | null;
  locationId: string;
  lines: Array<{ category: string; amountCents: number; qty: number }>;
  /** "Nothing was charged." or "Nothing was recorded." */
  nothing: string;
};

const goNinja = (locationId: string) => locationId.startsWith('goninja');

/** Check what the register says this pays for. Null for an ordinary sale. */
export async function resolveDue(db: Queryable, actor: Actor, raw: unknown, sale: Wanted): Promise<DeskDue | null> {
  if (raw == null) return null;
  const line = sale.lines[0];
  if (typeof raw !== 'object' || sale.lines.length !== 1 || line.qty !== 1) throw new CrmError(400, 'bad_due', `Take this payment by itself. ${sale.nothing}`);
  const due = raw as Record<string, unknown>;
  const found = due.registrationId != null
    ? await eventDue(db, actor, assertUuid(String(due.registrationId)), sale)
    : await billDue(db, actor, due, sale);
  if (line.category !== found.category) throw new CrmError(400, 'bad_due', `That is the wrong kind of sale for this payment. ${sale.nothing}`);
  await assertNotPaid(db, found, sale.nothing);
  return found;
}

async function billDue(db: Queryable, actor: Actor, due: Record<string, unknown>, sale: Wanted): Promise<DeskDue> {
  const scheduleId = assertUuid(String(due.scheduleId ?? ''));
  const dueOn = asDay(due.dueOn);
  // Before the bill itself, so a sale saved between the two looks is told as new.
  const seenSales = (await ordinarySales(db, scheduleId)).map(row => row.ref);
  const bill = dueOn ? await billToTake(db, scheduleId, dueOn) : null;
  if (!bill || !canSeeLocation(actor, bill.locationId) || !sale.memberId || !bill.memberIds.includes(sale.memberId) || bill.locationId !== sale.locationId) {
    throw new CrmError(409, 'bill_changed', `This payment is not on this member any more. Open the profile again. ${sale.nothing}`);
  }
  if (bill.state === 'paid') throw new CrmError(409, 'already_paid', `This payment is already recorded as paid. ${sale.nothing}`);
  const found: DeskDue = {
    key: `bill:${scheduleId}:${bill.paidOnDay}`, category: goNinja(bill.locationId) ? 'gn_classes' : 'tuition', addsFee: true,
    membershipId: bill.membershipId, periodOn: bill.paidOnDay, refId: null, ...(bill.seenCents > 0 ? { seenCents: bill.seenCents } : {}),
    ...(bill.countedSales.length ? { countedSales: bill.countedSales } : {}), seenSales,
  };
  // A card with no answer has its own message, which says where to look.
  if (bill.state !== 'desk') await assertNotPaid(db, found, sale.nothing);
  if (bill.state !== 'desk') throw new CrmError(409, 'not_at_desk', `This payment is not taken at the desk now. Open the profile again. ${sale.nothing}`);
  if (bill.amountCents !== sale.lines[0].amountCents) {
    throw new CrmError(409, 'total_changed', `The payment is now $${(bill.amountCents / 100).toFixed(2)}. Open the profile again. ${sale.nothing}`);
  }
  if (bill.look.length && due.looked !== true) {
    throw new CrmError(409, 'look_first',
      `A payment of ${bill.look.map(row => `$${(row.cents / 100).toFixed(2)} on ${row.on}`).join(' and ')} may already cover this. Open the profile again and check it first. ${sale.nothing}`);
  }
  return found;
}

/** Tuition for one family is saved one sale at a time, so whichever is second sees the first. Held until the transaction ends. */
export async function lockTuition(client: Queryable, familyId: string): Promise<void> {
  await client.query('select pg_advisory_xact_lock(hashtext($1))', [`tuition-sale:${familyId}`]);
}

/** SQL: this order `o` is a payment with no answer yet for sign-up `r`, its student `m`, or its guest `l`. A guest is matched by name. */
const CHECKING_ORDER = `o.event_id = r.event_id and o.status = 'checking'
                and (a->>'memberId' = r.member_id::text
                     or lower(btrim(a->>'name')) = lower(btrim(coalesce(l.child_name, l.guardian_name, concat_ws(' ', m.first_name, m.last_name)))))`;
/** SQL: a card charge for due key $1 that has no answer, or one the ledger does not have yet. */
const OPEN_CHARGE = `c.kind = 'charge' and c.detail->'due'->>'key' = $1 and (c.status <> 'declined' or c.staff_reason = 'unconfirmed')
        and not exists (select 1 from manual_payments p where p.claim_key = c.idempotency_key and p.entry_type = 'payment')`;
const spotKey = (registrationId: string) => `event:${registrationId}`;

/** Nobody knows yet if this spot was paid for: online, or with a card at the desk. */
export async function spotChargeOpen(db: Queryable, registrationId: string): Promise<boolean> {
  return !!(await db.query(
    `select 1 where exists (select 1 from billing_gateway_claims c where ${OPEN_CHARGE})
        or exists (select 1 from event_registrations r left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id
                     join event_orders o on o.event_id = r.event_id cross join lateral jsonb_array_elements(o.attendees) a where r.id = $2::uuid and ${CHECKING_ORDER})`,
    [spotKey(registrationId), registrationId])).rowCount;
}

async function eventDue(db: Queryable, actor: Actor, id: string, sale: Wanted): Promise<DeskDue> {
  const row = (await db.query(
    `select r.member_id::text as member_id, r.status, r.order_id, r.payment_status, r.amount_paid_cents, e.location_id,
            -- An online payment for this person with no answer yet.
            (select o.invoice_number from event_orders o, jsonb_array_elements(o.attendees) a where ${CHECKING_ORDER} limit 1) as checking
       from event_registrations r join events e on e.id = r.event_id
       left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id where r.id = $1`,
    [id],
  )).rows[0];
  if (!row || (row.location_id && !canSeeLocation(actor, String(row.location_id)))) {
    throw new CrmError(404, 'not_found', `That sign-up was not found. ${sale.nothing}`);
  }
  if (row.status !== 'registered') throw new CrmError(409, 'not_registered', `They are not on the roster now. Open the roster again. ${sale.nothing}`);
  if (row.member_id && row.member_id !== sale.memberId) throw new CrmError(409, 'other_member', `This spot belongs to somebody else. Open the roster again. ${sale.nothing}`);
  if (row.location_id && row.location_id !== sale.locationId) throw new CrmError(409, 'other_school', `This event is at another school. Open the roster again. ${sale.nothing}`);
  if (row.order_id || Number(row.amount_paid_cents) > 0 || row.payment_status === 'paid' || row.payment_status === 'free') {
    throw new CrmError(409, 'already_paid', `This spot is already paid for. ${sale.nothing}`);
  }
  if (row.checking) {
    throw new CrmError(409, 'charge_unanswered',
      `They may have already paid online for this. Look for ${row.checking} in Authorize.net, then answer it under Billing, Charges to check. ${sale.nothing}`);
  }
  return { key: spotKey(id), category: goNinja(sale.locationId) ? 'gn_events' : 'events', addsFee: false, membershipId: null, periodOn: null, refId: id };
}

/**
 * Refuse when this was paid already, or a card charge for it has no answer yet. A payment
 * that went back in full counts as not paid. `saleKey` is the sale asking, which is not its own rival.
 */
export async function assertNotPaid(db: Queryable, due: DeskDue, nothing: string, saleKey: string | null = null): Promise<void> {
  // Charges with no answer first, then the ledger. One saved between the two looks is then seen in both, not missed.
  const open = (await db.query(
    `select c.invoice_number from billing_gateway_claims c
      where ${OPEN_CHARGE} and c.idempotency_key <> $2
      limit 1`,
    [due.key, saleKey || ''],
  )).rows[0];
  const kept = due.refId
    ? Number((await db.query(`select coalesce(sum(amount_cents), 0)::int as cents from manual_payments where ref_id = $1 and status = 'paid'`, [due.refId])).rows[0].cents)
    : await deskKeptCents(db, due.membershipId!, due.periodOn!);
  if (kept > (due.seenCents || 0)) throw new CrmError(409, 'already_paid', `This is already recorded as paid. ${nothing}`);
  if (open) {
    throw new CrmError(409, 'charge_unanswered',
      `A card may already have been charged for this. Look for ${open.invoice_number} in Authorize.net, then answer it under Billing, Charges to check. ${nothing}`);
  }
}

/** Two people taking the same payment go one at a time. Held until the transaction ends. */
export async function lockDue(client: Queryable, due: DeskDue, nothing: string, saleKey: string): Promise<void> {
  await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`due:${due.key}`]);
  await assertNotPaid(client, due, nothing, saleKey);
  if (due.membershipId) {
    const family = (await client.query('select family_id::text as id from memberships where id = $1', [due.membershipId])).rows[0];
    if (family) await lockTuition(client, String(family.id));
    if ((await newSales(client, due)).length) throw new CrmError(409, 'total_changed', `Another tuition payment for this family was saved just now. Open the profile again. ${nothing}`);
  }
  await assertStillCounted(client, due.countedSales || [], nothing);
}

/** One of the sales that were taken off the price was given back or used since. Then the rest is another amount. */
async function assertStillCounted(client: Queryable, sales: CountedSale[], nothing: string): Promise<void> {
  if (!sales.length) return;
  const refs = sales.map(sale => sale.ref).sort();
  // Its refunds wait their turn, so none is saved between this look and the payment.
  for (const ref of refs) await lockPayment(client, ref);
  const rows = (await client.query(
    `select r.ref, coalesce(sum(p.amount_cents), 0)::int as cents, max(p.period_on)::text as period_on,
            (select coalesce(sum((x->>'cents')::int), 0)::int from recurring_billing_items i, jsonb_array_elements(i.settled_with) x
              where i.settled_with @> jsonb_build_array(jsonb_build_object('source', 'ledger', 'ref', r.ref)) and x->>'ref' = r.ref) as used
       from unnest($1::text[]) as r(ref) join manual_payments p on r.ref::uuid in (p.payment_ref, p.refund_of)
      where p.status = 'paid' and p.kind = any($2::text[]) group by r.ref`,
    [refs, TUITION_KINDS],
  )).rows;
  const same = sales.every(sale => rows.some(row => row.ref === sale.ref && !row.period_on
    && (sale.whole ? Number(row.cents) === sale.cents && !Number(row.used) : Number(row.cents) - Number(row.used) >= sale.cents)));
  if (!same) throw new CrmError(409, 'total_changed', `Another payment for this bill changed. Open the profile again. ${nothing}`);
}

/** The spot was canceled while the card was being charged. The money is taken, so somebody is told. Never throws. */
export async function tellIfSpotCanceled(db: Queryable, due: DeskDue | null, paid: { locationId: string; memberId: string | null; paymentRef: string | null; invoiceNumber: string; totalCents: number; what: string }): Promise<void> {
  if (!due?.refId) return;
  try {
    const spot = (await db.query('select status from event_registrations where id = $1', [due.refId])).rows[0];
    if (spot?.status !== 'cancelled') return;
    await addPaymentTask(db, {
      key: `event-paid-cancelled:${due.refId}:${paid.invoiceNumber}`, locationId: paid.locationId, memberId: paid.memberId, paymentRef: paid.paymentRef, invoiceNumber: paid.invoiceNumber,
      title: 'Paid for an event spot that was canceled',
      body: `$${(paid.totalCents / 100).toFixed(2)} was taken for ${paid.what} as the spot was being canceled. Nothing was refunded.`,
    });
  } catch (err) {
    console.error(JSON.stringify({ event: 'canceled_spot_task_failed', invoice: paid.invoiceNumber, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
}

export type DeskPayment = {
  locationId: string; paymentRef: string; paidOn: string; methodLabel: string; invoiceNumber: string;
  totalCents: number; refundedCents: number; returnedCents: number; disputedCents: number;
  /** The parent who paid, when staff said which of two. */
  payerGuardianId: string | null;
};

const keptCents = (row: DeskPayment) => row.totalCents - row.refundedCents - row.returnedCents - row.disputedCents;

/** What was paid at the register for these event sign-ups. One that was kept wins over one that went back. */
export async function deskEventPayments(db: Queryable, registrationIds: string[]): Promise<Map<string, DeskPayment & { keptCents: number }>> {
  const out = new Map<string, DeskPayment & { keptCents: number }>();
  if (!registrationIds.length) return out;
  const rows = (await db.query(
    `select q.*, coalesce(b.refunded, 0)::int as refunded, coalesce(b.returned, 0)::int as returned, coalesce(b.disputed, 0)::int as disputed
       from (select p.ref_id, p.payment_ref, max(p.location_id) as location_id, max(p.paid_on)::text as paid_on, max(p.method_label) as method_label,
                    max(p.invoice_number) as invoice_number, sum(p.total_cents)::int as total, max(p.recorded_at) as at, max(p.payer_guardian_id::text) as payer_id
               from manual_payments p
              where p.ref_id = any($1::text[]) and p.entry_type = 'payment' and p.status = 'paid'
              group by 1, 2) q
       left join lateral (
             select -sum(r.total_cents) filter (where r.entry_type in ('refund', 'void')) as refunded,
                    -sum(r.total_cents) filter (where r.entry_type = 'return') as returned,
                    -sum(r.total_cents) filter (where r.entry_type = 'chargeback') as disputed
               from manual_payments r where r.refund_of = q.payment_ref and r.status = 'paid') b on true
      order by q.at`,
    [registrationIds],
  )).rows;
  for (const row of rows) {
    const next: DeskPayment = {
      locationId: String(row.location_id), paymentRef: String(row.payment_ref), paidOn: String(row.paid_on),
      methodLabel: String(row.method_label || ''), invoiceNumber: row.invoice_number ? String(row.invoice_number) : '', totalCents: Number(row.total) || 0,
      refundedCents: Number(row.refunded) || 0, returnedCents: Number(row.returned) || 0, disputedCents: Number(row.disputed) || 0,
      payerGuardianId: row.payer_id == null ? null : String(row.payer_id),
    };
    const id = String(row.ref_id);
    const before = out.get(id);
    if (!before || keptCents(next) > 0 || before.keptCents <= 0) out.set(id, { ...next, keptCents: Math.max(0, keptCents(next)) });
  }
  return out;
}
