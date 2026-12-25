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
import { isGoNinjaAfterschool } from './billing.ts';
import { chicagoToday } from './dates.ts';
import type { Queryable } from './payment-link.ts';
import { isUuid } from './query.ts';
import { creditedDescription } from './tuition-credits.ts';

/** The ledger categories that pay a monthly bill. */
export const TUITION_KINDS = ['tuition', 'gn_classes', 'gn_after_school'];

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
  source: 'pos' | 'one_off' | 'recurring' | 'plan';
  note?: string | null;
  recordedBy?: string | null;
  needsDetails?: boolean;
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

/** SQL: everything GymDesk took for an imported row. A total of 0 is somebody who trains for free. */
const importedTotalSql = (a: string) =>
  `coalesce(${a}.total_cents, ${a}.amount_cents + coalesce(${a}.tax_cents, 0) + coalesce(${a}.fee_cents, 0))`;

/**
 * SQL: the price GymDesk really took for an imported row, before sales tax and the card fee.
 *
 * amount_cents is GymDesk's list price, before any discount, so somebody who trains for free
 * has a full price there and a total of 0. A row with no total has only its amount.
 */
export function importedPriceSql(alias: string): string {
  return `(case when ${alias}.total_cents is null then ${alias}.amount_cents
               else greatest(0, ${alias}.total_cents - coalesce(${alias}.fee_cents, 0) - coalesce(${alias}.tax_cents, 0)) end)`;
}

/** SQL: an imported GymDesk payment that was collected. GymDesk calls one it gave part of back "refunded". */
export function importedPaidSql(alias: string): string {
  return `(lower(coalesce(${alias}.status, '')) = 'paid' or (lower(coalesce(${alias}.status, '')) = 'refunded'
    and ${alias}.refunded_cents > 0 and ${alias}.refunded_cents < ${importedTotalSql(alias)}))`;
}

/**
 * SQL: the price GymDesk really took, after what it gave back. A refund comes off the price,
 * tax, and fee in the same proportion, like a refund made here. Every page that adds
 * imported payments up uses this, so they agree with each other.
 */
export function importedCentsSql(alias: string, column: 'amount_cents' | 'tax_cents' | 'fee_cents' = 'amount_cents'): string {
  const cents = column === 'amount_cents' ? importedPriceSql(alias) : `${alias}.${column}`;
  const total = importedTotalSql(alias);
  return `(case when coalesce(${alias}.refunded_cents, 0) <= 0 or ${total} <= 0 then ${cents}
    else greatest(0, ${cents} - round(${alias}.refunded_cents::numeric * ${cents} / ${total}))::int end)`;
}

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

const PAID_SELECT = `select payment_ref from manual_payments
  where entry_type = 'payment' and (claim_key = $1 or ($2::text is not null and gateway_trans_id = $2)) limit 1`;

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
    // One statement, so either every line is saved or none is.
    const saved = await db.query(
      `insert into manual_payments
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
       returning payment_ref`,
      [
        crypto.randomUUID(), payment.locationId, member, family,
        payment.membershipId && isUuid(payment.membershipId) ? payment.membershipId : null,
        payment.paidOn, payment.periodOn || null,
        payment.method, text(payment.methodLabel, 80) || (payment.method === 'bank' ? 'Bank account' : 'Card'),
        text(payment.note, 300), payment.source, String(payment.recordedBy || '').slice(0, 120),
        payment.claimKey, transactionId, text(payment.invoiceNumber, 40), text(payment.merchantLocationId, 60),
        text(payment.customerProfileId, 40), text(payment.paymentProfileId, 40), text(payment.brand, 40), last4,
        payment.needsDetails === true, JSON.stringify(lines), payment.payerGuardianId || null, payment.billingShareId || null,
      ],
    );
    if (saved.rowCount) return { recorded: true, inserted: true, paymentRef: String(saved.rows[0].payment_ref) };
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
       s.plan_name, pp.location_id as merchant_location_id, pp.customer_profile_id, pp.payment_profile_id, pp.brand, pp.last4,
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
