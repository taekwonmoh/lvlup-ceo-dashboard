/**
 * The payments ledger: every payment the CRM took, once, in manual_payments.
 *
 * Cash and checks are written by manual-payment.ts. Card and bank charges are
 * written here, after Authorize.net approves them. One row per line, with the price,
 * sales tax, and card fee kept apart, so revenue can sum amount_cents alone.
 *
 * A charge is saved once per claim_key, however many times it is reported. Saving it
 * never throws: the money has already moved, so a database problem must not turn an
 * approved charge into an error. The daily sweep adds anything that was missed.
 *
 * Nothing here charges a card or calls the network.
 */
import type { DeskDue } from './desk-due.ts';
import { isGoNinjaAfterschool } from './billing.ts';
import { chicagoToday } from './dates.ts';
import { tellIfSpotCanceled } from './event-spot-charge.ts';
import type { Queryable } from './payment-link.ts';
import { addPaymentTask } from './payment-tasks.ts';
import { isUuid } from './query.ts';
import { creditedDescription } from './tuition-credits.ts';

/** The ledger categories that pay a monthly bill. */
export const TUITION_KINDS = ['tuition', 'gn_classes', 'gn_after_school'];

/**
 * A fee for a membership, such as an upgrade fee or an entry fee. It is LVLUP income and it is
 * never tuition: it is not in TUITION_KINDS, so no bill is closed with it, none waits for it as
 * paid ahead, and it always gets a receipt. Recorded payments only. The register has no such line.
 */
export const MEMBERSHIP_FEE = 'membership_fee';
export const MEMBERSHIP_FEE_LABEL = 'Membership fee';

export type LedgerLine = {
  /** A revenue category id from pos-charge.ts, such as tuition, retail, or gn_classes. */
  category: string;
  description?: string | null;
  /** The line's price before tax and fee, after any discount. */
  amountCents: number;
  taxCents?: number;
  feeCents?: number;
  qty?: number;
  /** Shop item, event, or other record this line was for. */
  refId?: string | null;
};

export type GatewayPayment = {
  /** The idempotency key the gateway call used. The same key is never saved twice. */
  claimKey: string;
  /** The school the money is credited to. */
  locationId: string;
  /** The Authorize.net account that was charged. merchantAccountFor() maps a school to it. */
  merchantLocationId?: string | null;
  memberId?: string | null;
  /** Read from the member when left out. */
  familyId?: string | null;
  membershipId?: string | null;
  /** The day the money moved, America/Chicago. */
  paidOn: string;
  /** Tuition only: the billing date the charge was for. */
  periodOn?: string | null;
  method: 'card' | 'bank';
  /** "Visa ending 1111" */
  methodLabel?: string | null;
  transactionId?: string | null;
  invoiceNumber?: string | null;
  customerProfileId?: string | null;
  paymentProfileId?: string | null;
  brand?: string | null;
  last4?: string | null;
  lines: LedgerLine[];
  source: 'pos' | 'one_off' | 'recurring' | 'plan' | 'event' | 'party' | 'camp';
  note?: string | null;
  recordedBy?: string | null;
  needsDetails?: boolean;
  /** The bill or event spot this pays for, when the register was opened from one. */
  due?: DeskDue | null;
  /** The parent who paid, in a family with two payers. */
  payerGuardianId?: string | null;
  /** The share of a split bill this paid. */
  billingShareId?: string | null;
};

export type RecordResult = {
  /** The payment is in the ledger, from this call or an earlier one. */
  recorded: boolean;
  /** This call is the one that saved it. */
  inserted: boolean;
  paymentRef: string | null;
};

/** The claim key for one schedule and one billing date. The billing run and the sweep share it. */
export function recurringClaimKey(scheduleId: string, billDate: string): string {
  return `recurring:${scheduleId}:${billDate}`;
}

/** The same for one payer's share of a split bill. */
export function shareClaimKey(scheduleId: string, billDate: string, slot: 1 | 2): string {
  return `${recurringClaimKey(scheduleId, billDate)}:${slot}`;
}

/** Split cents over weights so the parts always add up to the whole. */
export function splitCents(total: number, weights: number[]): number[] {
  const sum = weights.reduce((n, weight) => n + weight, 0);
  if (!sum || !total) return weights.map(() => 0);
  const parts = weights.map(weight => Math.floor((total * weight) / sum));
  let left = total - parts.reduce((n, part) => n + part, 0);
  const order = weights
    .map((weight, index) => ({ index, rest: (total * weight) % sum }))
    .sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (const { index } of order) {
    if (left <= 0) break;
    parts[index] += 1;
    left -= 1;
  }
  return parts;
}

/**
 * Put one tax and one fee amount onto the lines. The customer is charged tax on the
 * taxed total, rounded once, so the lines share that number instead of each rounding.
 */
export function spreadTaxAndFee<T extends { amountCents: number; taxable?: boolean }>(
  lines: T[], taxCents: number, feeCents = 0,
): Array<T & { taxCents: number; feeCents: number }> {
  const taxes = splitCents(taxCents, lines.map(line => (line.taxable ? line.amountCents : 0)));
  const fees = splitCents(feeCents, lines.map(line => line.amountCents));
  return lines.map((line, index) => ({ ...line, taxCents: taxes[index], feeCents: fees[index] }));
}

/**
 * SQL: this imported GymDesk row is a charge the ledger already has. The ledger row is
 * the one to count, because it has the tax and the items.
 */
export function importedInLedgerSql(alias: string): string {
  return `exists (select 1 from manual_payments lp where lp.gateway_trans_id = ${alias}.gateway_txn_ref and lp.entry_type = 'payment')`;
}

/** SQL: GymDesk lists referral rewards and skipped invoices as payments. No money moved, so every total leaves them out. */
export const movedMoneySql = (kind: string) => `(lower(coalesce(${kind}, '')) not like '%referral%' and lower(coalesce(${kind}, '')) not like '%skip%')`;

/** SQL: everything a family paid on an imported GymDesk payment, tax and card fee included. $0 on a free one. */
export const importedTotalSql = (a: string) =>
  `coalesce(${a}.total_cents, ${a}.amount_cents + coalesce(${a}.tax_cents, 0) + coalesce(${a}.fee_cents, 0))`;

/**
 * SQL: the price before tax and card fee, as the family paid it. GymDesk's own amount is the
 * list price before discounts, so it is used only when the row has no total. Somebody who
 * trains for free has a full price there and a total of 0.
 */
export const importedPriceSql = (a: string) =>
  `(case when ${a}.total_cents is null then ${a}.amount_cents
    else greatest(0, ${a}.total_cents - coalesce(${a}.fee_cents, 0) - coalesce(${a}.tax_cents, 0)) end)`;

/** SQL: an imported GymDesk payment that was collected. GymDesk calls one it gave part of back "refunded". */
export function importedPaidSql(alias: string): string {
  return `(lower(coalesce(${alias}.status, '')) = 'paid' or (lower(coalesce(${alias}.status, '')) = 'refunded'
    and ${alias}.refunded_cents > 0 and ${alias}.refunded_cents < ${importedTotalSql(alias)}))`;
}

/** GymDesk's words for a payment that went through. */
export const WENT_THROUGH = `('paid', 'settled', 'approved', 'captured', 'success', 'succeeded', 'charged')`;

/** SQL: an imported GymDesk payment that may cover a bill: it went through, and GymDesk kept at least part of it. */
export function importedCoversSql(alias: string): string {
  return `((lower(${alias}.status) in ${WENT_THROUGH} or ${importedPaidSql(alias)}) and ${importedCentsSql(alias)} > 0)`;
}

/**
 * SQL: the price of an imported GymDesk payment, after discounts and what GymDesk gave back. A refund comes
 * off the price, tax, and fee in the same proportion, like a refund made here. Every page
 * that adds imported payments up uses this, so they agree with each other.
 */
export function importedCentsSql(alias: string, column: 'amount_cents' | 'tax_cents' | 'fee_cents' = 'amount_cents'): string {
  const cents = column === 'amount_cents' ? importedPriceSql(alias) : `${alias}.${column}`;
  const total = importedTotalSql(alias);
  return `(case when coalesce(${alias}.refunded_cents, 0) <= 0 or ${total} <= 0 then ${cents}
    else greatest(0, ${cents} - round(${alias}.refunded_cents::numeric * ${cents} / ${total}))::int end)`;
}

/**
 * SQL columns for one imported GymDesk row: cents (the price, as importedCentsSql has it), tax_cents,
 * total_cents (what the family paid and GymDesk kept), and refunded_cents. The card fee is
 * total_cents - cents - tax_cents, so the parts always add up to the total, even when a part
 * refund does not divide evenly. A row given back in full adds only to refunded_cents. The
 * table must have refunded_cents, and the caller keeps rows importedPaidOrBackSql says yes to.
 */
export function importedPartsSql(alias: string): string {
  const paid = importedPaidSql(alias);
  const price = importedCentsSql(alias);
  const total = `greatest(${price}, ${importedTotalSql(alias)} - greatest(0, coalesce(${alias}.refunded_cents, 0)))`;
  const tax = `least(greatest(0, coalesce(${importedCentsSql(alias, 'tax_cents')}, 0)), ${total} - ${price})`;
  return `case when ${paid} then ${price} else 0 end as cents,
    case when ${paid} then ${tax} else 0 end as tax_cents,
    case when ${paid} then ${total} else 0 end as total_cents,
    case when lower(${alias}.status) = 'refunded' then coalesce(nullif(${alias}.refunded_cents, 0), ${importedTotalSql(alias)})
      else greatest(0, coalesce(${alias}.refunded_cents, 0)) end as refunded_cents`;
}

/** SQL: an imported GymDesk payment that was collected, or was given back in full. */
export const importedPaidOrBackSql = (alias: string) => `lower(coalesce(${alias}.status, '')) in ('paid', 'refunded')`;

function text(value: unknown, max: number): string | null {
  const clean = String(value ?? '').trim().slice(0, max);
  return clean || null;
}

/** Authorize.net answers 0 for a transaction that has no id. */
function transId(value: unknown): string | null {
  const clean = text(value, 40);
  return clean && clean !== '0' ? clean : null;
}

function cents(value: unknown): number {
  const n = Number(value ?? 0);
  if (!Number.isInteger(n)) throw new Error('ledger amounts must be whole cents');
  return n;
}

/** In audit_log: the ordinary sale and how much of it a register payment counted when it took the rest of a month. */
export const PART_COUNTED = 'payment_part_counted';

/** SQL: the sales a payment counted, as saveCountedSql wrote them down. */
export const countedSalesSql = (paymentRef: string) =>
  `(select jsonb_agg(jsonb_build_object('ref', a.detail->>'ref', 'cents', (a.detail->>'cents')::int) order by a.id) from audit_log a
     where a.entity_type = 'payment' and a.entity_id = ${paymentRef} and a.action = '${PART_COUNTED}')`;

/**
 * SQL, as two statements for one WITH: ordinary tuition sales that paid part of a bill belong to that
 * bill from the moment the register takes the rest. How much of each was counted is written down
 * with the payment that took the rest, so when it goes back later, or went back while a card
 * had no answer yet, that much is owed again. One that is still whole also gets the month, so a
 * refund, a return, or a hold finds it like any payment taken for it. `sales` is CountedSale[].
 */
export const saveCountedSql = (at: { sales: string; paymentRef: string; membershipId: string; periodOn: string; kinds: string; actor: string; locationId: string; when?: string }) =>
  `counted as (insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
     select ${at.actor}, '${PART_COUNTED}', 'payment', ${at.paymentRef}::uuid, ${at.locationId}, jsonb_build_object('ref', x->>'ref', 'cents', (x->>'cents')::int, 'dueOn', ${at.periodOn}::date)
       from jsonb_array_elements(${at.sales}::jsonb) x where ${at.when || 'true'}),
   tied as (update manual_payments p set membership_id = ${at.membershipId}::uuid, period_on = ${at.periodOn}::date
      from jsonb_array_elements(${at.sales}::jsonb) x
     where ${at.when || 'true'} and x->>'whole' = 'true' and (x->>'ref')::uuid in (p.payment_ref, p.refund_of) and p.period_on is null and p.kind = any(${at.kinds}::text[])
       and (select sum(k.amount_cents) from manual_payments k where (x->>'ref')::uuid in (k.payment_ref, k.refund_of) and k.status = 'paid' and k.kind = any(${at.kinds}::text[])) = (x->>'cents')::int
       and not exists (select 1 from recurring_billing_items i where i.settled_with @> jsonb_build_array(jsonb_build_object('source', 'ledger', 'ref', x->>'ref'))))`;

const PAID_SELECT = `select payment_ref from manual_payments
  where entry_type = 'payment' and (claim_key = $1 or ($2::text is not null and gateway_trans_id = $2)) limit 1`;

type OrdinarySale = { ref: string; cents: number; on: string; mine: boolean };

/** Tuition the register took from this family without saying which month it is for. `mine`: for this student, or for the whole family. */
export async function ordinarySales(db: Queryable, scheduleId: string): Promise<OrdinarySale[]> {
  const { rows } = await db.query(
    `select p.payment_ref::text as ref, sum(p.amount_cents)::int as cents, min(p.paid_on)::text as on_day,
            bool_or(p.member_id is null or exists (select 1 from membership_members mm where mm.membership_id = s.membership_id and mm.member_id = p.member_id)) as mine
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
       join manual_payments p on p.family_id = ms.family_id or p.member_id in (select mm.member_id from membership_members mm where mm.membership_id = ms.id)
      where s.id = $1 and p.entry_type = 'payment' and p.status = 'paid' and p.kind = any($2::text[]) and p.period_on is null and p.recorded_at > now() - interval '30 days'
        and not exists (select 1 from manual_payments r where r.refund_of = p.payment_ref)
      group by p.payment_ref order by min(p.recorded_at)`,
    [scheduleId, TUITION_KINDS],
  );
  return rows.map(row => ({ ref: String(row.ref), cents: Number(row.cents), on: String(row.on_day), mine: row.mine === true }));
}

/** Ordinary sales saved since the desk looked at this bill. None for an event, or for a charge from before this was asked. */
export async function newSales(db: Queryable, due: DeskDue): Promise<OrdinarySale[]> {
  const seen = due.seenSales;
  if (!seen || !due.periodOn) return [];
  return (await ordinarySales(db, due.key.split(':')[1])).filter(row => !seen.includes(row.ref));
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const longDay = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });

/**
 * The card is charged and saved for a month, and an ordinary sale that may be for the same month was
 * saved in the meantime. Both stay, so somebody is told. Never throws.
 */
async function tellIfPaidTwice(db: Queryable, due: DeskDue, paid: { locationId: string; memberId: string | null; paymentRef: string; invoiceNumber: string; tuitionCents: number }): Promise<void> {
  try {
    const other = (await newSales(db, due)).find(row => (row.mine ? row.cents * 10 >= paid.tuitionCents : row.cents * 2 >= paid.tuitionCents * 3));
    if (!other) return;
    await addPaymentTask(db, {
      key: `month-paid-twice:${paid.paymentRef}`, locationId: paid.locationId, memberId: paid.memberId, paymentRef: paid.paymentRef, invoiceNumber: paid.invoiceNumber,
      title: 'One month may be paid twice',
      body: `${dollars(paid.tuitionCents)} was charged for the ${longDay(due.periodOn!)} payment, and a ${dollars(other.cents)} tuition sale was saved at the same time, on ${longDay(other.on)}. Look at both. Nothing was refunded.`,
    });
  } catch (err) {
    console.error(JSON.stringify({ event: 'paid_twice_task_failed', invoice: paid.invoiceNumber, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
}

/** Save one approved charge. Safe to call again with the same claimKey. Never throws. */
export async function recordGatewayPayment(db: Queryable, payment: GatewayPayment): Promise<RecordResult> {
  try {
    const transactionId = transId(payment.transactionId);
    const lines = payment.lines
      .map(line => ({
        kind: line.category,
        description: text(line.description, 200),
        ref_id: text(line.refId, 64),
        qty: line.qty ?? 1,
        amount_cents: cents(line.amountCents),
        tax_cents: cents(line.taxCents),
        fee_cents: cents(line.feeCents),
      }))
      .filter(line => line.amount_cents > 0)
      .map((line, index) => ({ line_no: index + 1, ...line }));
    if (!lines.length) throw new Error('a ledger payment needs a line');
    const member = payment.memberId && isUuid(payment.memberId) ? payment.memberId : null;
    const family = payment.familyId && isUuid(payment.familyId) ? payment.familyId : null;
    const last4 = /^\d{4}$/.test(String(payment.last4 ?? '')) ? payment.last4 : null;
    const counted = payment.membershipId && payment.periodOn ? payment.due?.countedSales || [] : [];
    // One statement, so either every line is saved or none is.
    const saved = await db.query(
      `with saved as (insert into manual_payments
         (payment_ref, location_id, member_id, family_id, membership_id, paid_on, period_on, amount_cents, tax_cents,
          fee_cents, status, kind, description, ref_id, qty, line_no, method, method_label, note, source, recorded_by,
          claim_key, gateway_trans_id, invoice_number, merchant_location_id, customer_profile_id, payment_profile_id,
          brand, last4, needs_details, payer_guardian_id, billing_share_id)
       select $1::uuid, $2, (select m.id from members m where m.id = $3::uuid),
              coalesce($4::uuid, (select m.family_id from members m where m.id = $3::uuid)), $5::uuid, $6::date, $7::date,
              l.amount_cents, l.tax_cents, l.fee_cents, 'paid', l.kind, l.description, l.ref_id, l.qty, l.line_no,
              $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21,
              -- A card that belongs to one parent says who paid, also after their split has ended.
              coalesce($23::uuid, (select o.guardian_id from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id
                                    where pp.customer_profile_id = $17 and pp.payment_profile_id = $18 and o.family_id = coalesce($4::uuid, (select m.family_id from members m where m.id = $3::uuid)) limit 1)), $24::uuid
         from jsonb_to_recordset($22::jsonb) as l(line_no int, kind text, description text, ref_id text, qty int,
              amount_cents int, tax_cents int, fee_cents int)
        where not exists (select 1 from manual_payments p
                           where p.entry_type = 'payment' and $14::text is not null and p.gateway_trans_id = $14)
       on conflict do nothing
       returning payment_ref)${counted.length ? `, ${saveCountedSql({ sales: '$25', paymentRef: '$1', membershipId: '$5', periodOn: '$7', kinds: '$26', actor: '$12', locationId: '$2', when: 'exists (select 1 from saved)' })}` : ''}
       select payment_ref from saved`,
      [
        crypto.randomUUID(), payment.locationId, member, family,
        payment.membershipId && isUuid(payment.membershipId) ? payment.membershipId : null,
        payment.paidOn, payment.periodOn || null,
        payment.method, text(payment.methodLabel, 80) || (payment.method === 'bank' ? 'Bank account' : 'Card'),
        text(payment.note, 300), payment.source, String(payment.recordedBy || '').slice(0, 120),
        payment.claimKey, transactionId, text(payment.invoiceNumber, 40), text(payment.merchantLocationId, 60),
        text(payment.customerProfileId, 40), text(payment.paymentProfileId, 40), text(payment.brand, 40), last4,
        payment.needsDetails === true, JSON.stringify(lines), payment.payerGuardianId || null, payment.billingShareId || null, ...(counted.length ? [JSON.stringify(counted), TUITION_KINDS] : []),
      ],
    );
    if (saved.rowCount) {
      const paymentRef = String(saved.rows[0].payment_ref);
      if (payment.due) {
        await tellIfPaidTwice(db, payment.due, {
          locationId: payment.locationId, memberId: member, paymentRef, invoiceNumber: String(payment.invoiceNumber || ''), tuitionCents: lines.reduce((sum, line) => sum + line.amount_cents, 0),
        });
        await tellIfSpotCanceled(db, payment.due, {
          locationId: payment.locationId, memberId: member, paymentRef, invoiceNumber: String(payment.invoiceNumber || ''),
          totalCents: lines.reduce((sum, line) => sum + line.amount_cents + line.tax_cents + line.fee_cents, 0), what: lines[0].description || 'an event',
        });
      }
      return { recorded: true, inserted: true, paymentRef };
    }
    const earlier = await db.query(PAID_SELECT, [payment.claimKey, transactionId]);
    return { recorded: !!earlier.rowCount, inserted: false, paymentRef: earlier.rowCount ? String(earlier.rows[0].payment_ref) : null };
  } catch (err) {
    console.error(JSON.stringify({
      event: 'payment_ledger_write_failed', claimKey: payment.claimKey, locationId: payment.locationId,
      message: err instanceof Error ? err.message.slice(0, 200) : 'unknown',
    }));
    return { recorded: false, inserted: false, paymentRef: null };
  }
}

/** A stored claim as a ledger payment. A claim from before the ledger has only its amount, school, and date. */
export function paymentFromClaim(row: Record<string, any>): GatewayPayment {
  const base = {
    claimKey: String(row.idempotency_key),
    transactionId: row.gateway_trans_id == null ? null : String(row.gateway_trans_id),
    invoiceNumber: String(row.invoice_number || ''),
    paidOn: String(row.paid_on),
  };
  const detail = row.detail as GatewayPayment | null;
  const total = (detail?.lines || []).reduce((sum, line) => sum + line.amountCents + (line.taxCents || 0) + (line.feeCents || 0), 0);
  if (detail && total === Number(row.amount_cents)) return { ...detail, ...base };
  const goninja = String(row.location_id).startsWith('goninja');
  return {
    ...base,
    locationId: String(row.location_id),
    method: 'card',
    source: 'pos',
    // Where it was charged is still known, and a refund has to go there.
    ...(detail?.merchantLocationId ? { merchantLocationId: detail.merchantLocationId } : {}),
    needsDetails: true,
    // The tax in an old total is unknown, so none is guessed.
    lines: [{ category: goninja ? 'gn_retail' : 'retail', description: 'Card charge', amountCents: Number(row.amount_cents) }],
  };
}

export const CLAIM_COLUMNS = `c.idempotency_key, c.location_id, c.amount_cents, c.invoice_number, c.gateway_trans_id, c.detail,
  to_char(c.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as paid_on`;

/** SQL: a bill of the daily run, with what paymentFromDailyBill needs. */
export const DAILY_BILL_SELECT = `select i.id, i.schedule_id, to_char(i.bill_date, 'YYYY-MM-DD') as bill_date, i.location_id, i.membership_id,
       i.amount_cents, i.credit_cents, i.fee_cents, i.gateway_transaction_id, i.attempt_count, i.method_label, ms.family_id,
       s.plan_name, coalesce(pp.location_id, i.merchant_location_id) as merchant_location_id, pp.customer_profile_id, pp.payment_profile_id, pp.brand, pp.last4,
       -- Whose card it was sent to. A bill from before that was written down: whoever owns the card.
       coalesce(i.payer_guardian_id, (select o.guardian_id from payer_payment_methods o where o.payment_profile_id = i.payment_profile_id and o.family_id = ms.family_id))::text as payer_guardian_id,
       (select mm.member_id from membership_members mm where mm.membership_id = i.membership_id order by mm.member_id limit 1) as member_id,
       to_char(coalesce(i.attempted_at, i.updated_at) at time zone 'America/Chicago', 'YYYY-MM-DD') as paid_on
  from recurring_billing_items i
  left join memberships ms on ms.id = i.membership_id
  left join imported_billing_schedules s on s.id = i.schedule_id
  left join payment_profiles pp on pp.id = i.payment_profile_id`;

export function paymentFromDailyBill(row: Record<string, any>): GatewayPayment {
  const planName = String(row.plan_name || '');
  return {
    claimKey: recurringClaimKey(String(row.schedule_id), String(row.bill_date)),
    locationId: String(row.location_id),
    memberId: row.member_id == null ? null : String(row.member_id),
    familyId: row.family_id == null ? null : String(row.family_id),
    membershipId: row.membership_id == null ? null : String(row.membership_id),
    paidOn: String(row.paid_on || chicagoToday()),
    periodOn: String(row.bill_date),
    method: /^(Bank account|Checking|Savings)/.test(String(row.method_label || '')) ? 'bank' : 'card',
    methodLabel: String(row.method_label || 'Saved payment method'),
    transactionId: row.gateway_transaction_id == null ? null : String(row.gateway_transaction_id),
    merchantLocationId: row.merchant_location_id == null ? null : String(row.merchant_location_id),
    customerProfileId: row.customer_profile_id == null ? null : String(row.customer_profile_id),
    paymentProfileId: row.payment_profile_id == null ? null : String(row.payment_profile_id),
    brand: row.brand == null ? null : String(row.brand),
    last4: row.last4 == null ? null : String(row.last4),
    source: 'recurring',
    ...(row.payer_guardian_id ? { payerGuardianId: String(row.payer_guardian_id) } : {}),
    lines: [{
      // The same words and category the daily run saves.
      category: isGoNinjaAfterschool(String(row.location_id), planName) ? 'gn_after_school' : String(row.location_id).startsWith('goninja') ? 'gn_classes' : 'tuition',
      description: creditedDescription(planName || 'Tuition', Number(row.credit_cents) || 0),
      amountCents: Number(row.amount_cents),
      feeCents: Number(row.fee_cents) || 0,
    }],
  };
}

/** SQL: one payer's share, in the shape paymentFromDailyBill reads. The amounts are what the card was charged. */
export const SHARE_BILL_SELECT = `select x.id, x.item_id, x.slot, x.guardian_id, i.schedule_id, to_char(i.bill_date, 'YYYY-MM-DD') as bill_date, i.location_id, i.membership_id,
       x.total_cents - x.fee_cents as amount_cents, i.credit_cents, x.fee_cents, x.total_cents, x.gateway_transaction_id, x.attempt_count, x.method_label, x.status, x.reason, x.updated_at, ms.family_id,
       s.plan_name, pp.location_id as merchant_location_id, pp.customer_profile_id, pp.payment_profile_id, pp.brand, pp.last4,
       (select mm.member_id from membership_members mm where mm.membership_id = i.membership_id order by mm.member_id limit 1) as member_id,
       to_char(coalesce(x.attempted_at, x.updated_at) at time zone 'America/Chicago', 'YYYY-MM-DD') as paid_on
  from recurring_billing_shares x
  join recurring_billing_items i on i.id = x.item_id
  left join memberships ms on ms.id = i.membership_id
  left join imported_billing_schedules s on s.id = i.schedule_id
  left join payment_profiles pp on pp.id = x.payment_profile_id`;

export function paymentFromShare(row: Record<string, any>): GatewayPayment {
  const payment = paymentFromDailyBill(row);
  return {
    ...payment,
    claimKey: shareClaimKey(String(row.schedule_id), String(row.bill_date), Number(row.slot) as 1 | 2),
    payerGuardianId: String(row.guardian_id), billingShareId: String(row.id),
    lines: payment.lines.map(line => ({ ...line, description: `${line.description} (split payment)` })),
  };
}

/**
 * Save any approved charge that has no ledger row: the Worker stopped, or the database
 * was down, right after the card was charged. Safe to run at any time.
 *
 * Approved charges from before the ledger have no details and are left out. Some were
 * tests, or were voided or refunded in Authorize.net, so charges-to-check.ts asks a person.
 */
export async function sweepUnrecordedPayments(db: Queryable): Promise<{ found: number; recorded: number }> {
  // The ledger row was saved but the claim was not, so the charge still looks unclear.
  await db.query(
    `update billing_gateway_claims c
        set status = 'approved', gateway_trans_id = p.gateway_trans_id, needs_staff = false, staff_reason = null, updated_at = now()
       from manual_payments p
      where p.claim_key = c.idempotency_key and p.entry_type = 'payment' and p.line_no = 1
        and c.kind = 'charge' and (c.status = 'pending' or c.staff_reason = 'unconfirmed')`,
  );
  const claims = await db.query(
    `select ${CLAIM_COLUMNS}
       from billing_gateway_claims c
      where c.kind = 'charge' and c.status = 'approved' and c.detail is not null and c.updated_at < now() - interval '2 minutes'
        and not exists (select 1 from manual_payments p where p.entry_type = 'payment'
                          and (p.claim_key = c.idempotency_key or p.gateway_trans_id = c.gateway_trans_id))
      order by c.created_at limit 500`,
  );
  const recurring = await db.query(
    `${DAILY_BILL_SELECT}
      where i.status = 'charged' and i.updated_at < now() - interval '2 minutes'
        and not exists (select 1 from manual_payments p where p.entry_type = 'payment'
                          and (p.claim_key = 'recurring:' || i.schedule_id || ':' || to_char(i.bill_date, 'YYYY-MM-DD')
                               or p.gateway_trans_id = i.gateway_transaction_id))
      order by i.bill_date limit 500`,
  );
  // A share is paid by card when nothing on the bill says how. closeStaleShares() puts the payment on the bill.
  const shares = await db.query(
    `${SHARE_BILL_SELECT}
      where x.status = 'paid' and x.attempted_at is not null and x.total_cents > x.fee_cents and x.updated_at < now() - interval '2 minutes'
        and coalesce((select sum((part->>'cents')::int) from jsonb_array_elements(i.settled_with) part where part->>'share' = x.id::text), 0) < x.paid_cents
        and not exists (select 1 from manual_payments p where p.entry_type = 'payment' and (p.claim_key = x.claim_key or p.gateway_trans_id = x.gateway_transaction_id))
      order by i.bill_date limit 500`,
  );
  const missing: GatewayPayment[] = [
    ...claims.rows.map(paymentFromClaim),
    ...recurring.rows.map(paymentFromDailyBill),
    ...shares.rows.map(paymentFromShare),
  ];
  let recorded = 0;
  for (const payment of missing) {
    if ((await recordGatewayPayment(db, payment)).recorded) recorded += 1;
  }
  return { found: missing.length, recorded };
}
