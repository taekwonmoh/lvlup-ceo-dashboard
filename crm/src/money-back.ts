/**
 * Money that went back on a payment: refunds, voids, bank returns, and card disputes.
 *
 * Each one is saved as negative rows beside the payment in manual_payments, with refund_of
 * pointing at it. The price, sales tax, and card fee go back in the same proportion they
 * were paid, so a full refund always ends at exactly zero.
 *
 * Nothing here calls the network.
 */
import { reopenReturnedBill, reopenSettledBills } from './billing-items.ts';
import { asDay } from './dates.ts';
import type { Queryable } from './payment-link.ts';
import { splitCents, TUITION_KINDS } from './payments-ledger.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { returnCredits } from './tuition-credits.ts';

export type MoneyLine = {
  lineNo: number;
  kind: string;
  description: string | null;
  refId: string | null;
  qty: number;
  amountCents: number;
  taxCents: number;
  feeCents: number;
};

export type PaidPayment = {
  paymentRef: string;
  locationId: string;
  merchantLocationId: string | null;
  memberId: string | null;
  familyId: string | null;
  membershipId: string | null;
  periodOn: string | null;
  method: 'cash' | 'check' | 'card' | 'bank';
  methodLabel: string;
  transactionId: string | null;
  invoiceNumber: string | null;
  customerProfileId: string | null;
  paymentProfileId: string | null;
  brand: string | null;
  last4: string | null;
  source: string;
  totalCents: number;
  /** The parent who paid, and their share of a split bill. Only for a family with two payers. */
  payerGuardianId: string | null;
  billingShareId: string | null;
  lines: MoneyLine[];
};

const lineTotal = (line: { amountCents: number; taxCents: number; feeCents: number }) => line.amountCents + line.taxCents + line.feeCents;
export const linesTotal = (lines: MoneyLine[]) => lines.reduce((sum, line) => sum + lineTotal(line), 0);

export async function loadPaidPayment(db: Queryable, where: { paymentRef: string } | { transactionId: string }): Promise<PaidPayment | null> {
  const byRef = 'paymentRef' in where;
  const rows = (await db.query(
    `select * from manual_payments
      where ${byRef ? 'payment_ref = $1::uuid' : 'gateway_trans_id = $1'} and entry_type = 'payment' and status = 'paid'
      order by line_no, recorded_at, id`,
    [byRef ? where.paymentRef : where.transactionId],
  )).rows;
  if (!rows.length) return null;
  const head = rows[0];
  const maybe = (value: unknown) => (value == null ? null : String(value));
  // Cash rows from before the ledger all say line 1, so lines are counted here.
  const lines = rows.map((row, index): MoneyLine => ({
    lineNo: index + 1,
    kind: String(row.kind || ''),
    description: maybe(row.description),
    refId: maybe(row.ref_id),
    qty: Number(row.qty) || 1,
    amountCents: Number(row.amount_cents),
    taxCents: Number(row.tax_cents),
    feeCents: Number(row.fee_cents),
  }));
  return {
    paymentRef: String(head.payment_ref),
    locationId: String(head.location_id),
    merchantLocationId: maybe(head.merchant_location_id),
    memberId: maybe(head.member_id),
    familyId: maybe(head.family_id),
    membershipId: maybe(head.membership_id),
    periodOn: asDay(head.period_on),
    method: head.method as PaidPayment['method'],
    methodLabel: String(head.method_label),
    transactionId: maybe(head.gateway_trans_id),
    invoiceNumber: maybe(head.invoice_number),
    customerProfileId: maybe(head.customer_profile_id),
    paymentProfileId: maybe(head.payment_profile_id),
    brand: maybe(head.brand),
    last4: maybe(head.last4),
    source: String(head.source || 'pos'),
    totalCents: linesTotal(lines),
    payerGuardianId: maybe(head.payer_guardian_id),
    billingShareId: maybe(head.billing_share_id),
    lines,
  };
}

/** What a refund claim remembers, so it can be saved later if the Worker stops after approval. */
export type RefundDetail = {
  refundOf: string;
  lines: MoneyLine[];
  reason: string;
  actorEmail: string;
  memberId: string | null;
  methodLabel: string;
};

/** Money already returned, or that may already be on its way back. */
export type MoneyTaken = { cents: number; waitingCents: number; lines: MoneyLine[] };

/** A refund that was sent, or may have been. An approved one that is not in the ledger yet counts too. */
const HELD_CLAIM = `c.kind in ('refund', 'void')
  and (c.status in ('pending', 'approved', 'voided') or c.staff_reason = 'unconfirmed')
  and not exists (select 1 from manual_payments p where p.claim_key = c.idempotency_key and p.entry_type <> 'payment')`;

export async function loadMoneyTaken(db: Queryable, paymentRefs: string[]): Promise<Map<string, MoneyTaken>> {
  const taken = new Map<string, MoneyTaken>();
  if (!paymentRefs.length) return taken;
  const entry = (ref: string) => {
    if (!taken.has(ref)) taken.set(ref, { cents: 0, waitingCents: 0, lines: [] });
    return taken.get(ref)!;
  };
  const returned = await db.query(
    `select refund_of, line_no, amount_cents, tax_cents, fee_cents from manual_payments
      where refund_of = any($1::uuid[]) and entry_type <> 'payment' and status = 'paid'`,
    [paymentRefs],
  );
  for (const row of returned.rows) {
    const line = {
      lineNo: Number(row.line_no), kind: '', description: null, refId: null, qty: 1,
      amountCents: -Number(row.amount_cents), taxCents: -Number(row.tax_cents), feeCents: -Number(row.fee_cents),
    };
    const at = entry(String(row.refund_of));
    at.lines.push(line);
    at.cents += lineTotal(line);
  }
  const held = await db.query(
    `select c.amount_cents, c.detail from billing_gateway_claims c where c.detail->>'refundOf' = any($1::text[]) and ${HELD_CLAIM}`,
    [paymentRefs],
  );
  for (const row of held.rows) {
    const detail = row.detail as RefundDetail;
    const at = entry(detail.refundOf);
    at.lines.push(...detail.lines);
    at.cents += Number(row.amount_cents);
    at.waitingCents += Number(row.amount_cents);
  }
  // Refunds from the older screen. Whether those reached the card was never certain, so they all count.
  const older = await db.query(
    `select p.payment_ref, sum(a.amount_cents)::int as cents
       from account_adjustments a
       join (select distinct payment_ref, gateway_trans_id from manual_payments
              where payment_ref = any($1::uuid[]) and entry_type = 'payment' and gateway_trans_id is not null) p
         on p.gateway_trans_id = a.original_trans_id
      where a.kind in ('refund', 'void')
      group by p.payment_ref`,
    [paymentRefs],
  );
  for (const row of older.rows) entry(String(row.payment_ref)).cents += Number(row.cents);
  return taken;
}

/** Spread one refund over what is left of each line. The last refund takes what remains. */
export function splitRefund(lines: MoneyLine[], taken: MoneyLine[], refundCents: number): MoneyLine[] {
  const left = lines.map(line => {
    const back = taken.filter(row => row.lineNo === line.lineNo);
    const rest = (field: 'amountCents' | 'taxCents' | 'feeCents') =>
      Math.max(0, line[field] - back.reduce((sum, row) => sum + row[field], 0));
    return { ...line, amountCents: rest('amountCents'), taxCents: rest('taxCents'), feeCents: rest('feeCents') };
  });
  const parts = splitCents(refundCents, left.flatMap(line => [line.amountCents, line.taxCents, line.feeCents]));
  return left
    .map((line, index) => ({ ...line, amountCents: parts[index * 3], taxCents: parts[index * 3 + 1], feeCents: parts[index * 3 + 2] }))
    .filter(line => lineTotal(line) > 0);
}

/** A refund for certain items comes off their own lines. When those no longer have enough left, it is spread over all of them. */
export function splitItemRefund(lines: MoneyLine[], taken: MoneyLine[], refundCents: number, lineNos: number[]): MoneyLine[] {
  const own = lines.filter(line => lineNos.includes(line.lineNo));
  const left = linesTotal(own) - linesTotal(taken.filter(line => lineNos.includes(line.lineNo)));
  return splitRefund(left >= refundCents ? own : lines, taken, refundCents);
}

export type MoneyBack = {
  /** One refund, void, or return. The same key is never saved twice. */
  claimKey: string;
  type: 'refund' | 'void' | 'return' | 'chargeback';
  paid: PaidPayment;
  lines: MoneyLine[];
  /** The day the money went back, America/Chicago. */
  on: string;
  transactionId: string | null;
  invoiceNumber: string | null;
  reason: string;
  actorEmail: string;
};

/** Save it inside the caller's transaction. False means it was already saved. */
export async function saveMoneyBack(client: Sql, back: MoneyBack): Promise<boolean> {
  const { paid } = back;
  const saved = await client.query(
    `insert into manual_payments
       (payment_ref, refund_of, entry_type, location_id, member_id, family_id, membership_id, paid_on, period_on,
        amount_cents, tax_cents, fee_cents, status, kind, description, ref_id, qty, line_no, method, method_label, note,
        source, recorded_by, claim_key, gateway_trans_id, invoice_number, merchant_location_id, brand, last4, payer_guardian_id, billing_share_id)
     select $1::uuid, $2::uuid, $3, $4, $5::uuid, $6::uuid, $7::uuid, $8::date, $9::date,
            -l."amountCents", -l."taxCents", -l."feeCents", 'paid', l.kind, l.description, l."refId", l.qty, l."lineNo",
            $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $22::uuid, $23::uuid
       from jsonb_to_recordset($21::jsonb) as l("lineNo" int, kind text, description text, "refId" text, qty int,
            "amountCents" int, "taxCents" int, "feeCents" int)
     on conflict do nothing
     returning id`,
    [
      crypto.randomUUID(), paid.paymentRef, back.type, paid.locationId, paid.memberId, paid.familyId, paid.membershipId,
      back.on, paid.periodOn, paid.method, paid.methodLabel, back.reason.slice(0, 300), paid.source,
      back.actorEmail.slice(0, 120), back.claimKey, back.transactionId, back.invoiceNumber, paid.merchantLocationId,
      paid.brand, paid.last4, JSON.stringify(back.lines), paid.payerGuardianId, paid.billingShareId,
    ],
  );
  if (!saved.rowCount) return false;
  const cents = linesTotal(back.lines);
  if (paid.transactionId) {
    await client.query(
      `update billing_charge_ledger set refunded_cents = least(amount_cents, refunded_cents + $2), updated_at = now()
        where gateway_trans_id = $1`,
      [paid.transactionId, cents],
    );
  }
  await returnBillCredits(client, back);
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
     values ($1, $2, 'payment', $3, $4, $5::jsonb)`,
    [
      back.actorEmail, `payment_${back.type}`, paid.paymentRef, paid.locationId,
      JSON.stringify({ amountCents: cents, reason: back.reason, claimKey: back.claimKey, transactionId: back.transactionId, method: paid.method }),
    ],
  );
  return true;
}

/**
 * A tuition payment that was given back whole takes its credit back too: the family is where
 * it was before the payment. Part of a refund leaves the credit used. A returned draft or a
 * dispute does as well, because that month is still owed, less the credit.
 */
async function returnBillCredits(client: Sql, back: MoneyBack): Promise<void> {
  if (back.type !== 'refund' && back.type !== 'void') return;
  const { paid } = back;
  const taken = (await loadMoneyTaken(client as unknown as Queryable, [paid.paymentRef])).get(paid.paymentRef);
  if (!taken || taken.cents - taken.waitingCents < paid.totalCents) return;
  const bills = (await client.query(
    `select i.schedule_id::text as schedule_id, i.bill_date::text as bill_date, i.location_id
       from recurring_billing_items i
      where i.credit_cents > 0 and not exists (select 1 from recurring_billing_shares x where x.item_id = i.id)
        and ((i.status = 'charged' and $1::text is not null and i.gateway_transaction_id = $1)
             -- Cash, a check, or a card at the register that paid this bill by itself.
             or (i.status = 'settled' and jsonb_array_length(i.settled_with) = 1 and i.settled_with->0->>'source' = 'ledger' and i.settled_with->0->>'ref' = $2))`,
    [paid.transactionId, paid.paymentRef],
  )).rows;
  bills.push(...await splitBillsGivenBack(client, paid.paymentRef));
  for (const row of bills) {
    await returnCredits(client, { scheduleId: String(row.schedule_id), dueOn: String(row.bill_date), locationId: String(row.location_id) }, {
      by: back.actorEmail.slice(0, 120), note: back.type === 'void' ? 'The payment was voided.' : 'The payment was refunded.', fixBill: false,
    });
  }
}

/** A split bill this payment was on, when every payment on it has been given back whole. One payer's refund alone leaves the credit used. */
async function splitBillsGivenBack(client: Sql, paymentRef: string): Promise<Array<Record<string, any>>> {
  const bills = (await client.query(
    `select i.schedule_id::text as schedule_id, i.bill_date::text as bill_date, i.location_id, i.settled_with from recurring_billing_items i
      where i.credit_cents > 0 and i.status = 'settled' and i.settled_with @> $1::jsonb and exists (select 1 from recurring_billing_shares x where x.item_id = i.id)`,
    [JSON.stringify([{ source: 'ledger', ref: paymentRef }])],
  )).rows;
  const out = [];
  for (const bill of bills) {
    const parts = bill.settled_with as Array<{ source: string; ref: string }>;
    const refs = [...new Set(parts.map(part => part.ref))];
    if (parts.some(part => part.source !== 'ledger')) continue;
    const taken = await loadMoneyTaken(client as unknown as Queryable, refs);
    const totals = (await client.query(
      `select payment_ref::text as ref, sum(amount_cents + tax_cents + fee_cents)::int as cents from manual_payments where payment_ref = any($1::uuid[]) and entry_type = 'payment' group by 1`, [refs])).rows;
    if (totals.every(row => (taken.get(String(row.ref))?.cents ?? 0) - (taken.get(String(row.ref))?.waitingCents ?? 0) >= Number(row.cents))) out.push(bill);
  }
  return out;
}

/** SQL: a refund or void that was sent and has no clear answer. */
export const UNCLEAR_REFUND = `c.kind in ('refund', 'void') and c.detail ? 'refundOf' and (c.status = 'pending' or c.staff_reason = 'unconfirmed')`;

export type RefundClaim = { idempotency_key: string; kind: 'refund' | 'void'; invoice_number: string; detail: RefundDetail };

/**
 * Authorize.net approved this refund or void: mark the claim and save the ledger rows, in
 * the caller's transaction. Safe to repeat. False means the ledger already had it.
 */
export async function finishRefund(client: Sql, claim: RefundClaim, answer: { transactionId: string | null; on: string }): Promise<boolean> {
  const paid = await loadPaidPayment(client, { paymentRef: claim.detail.refundOf });
  if (!paid) throw new Error('refunded payment is missing from the ledger');
  await client.query(
    `update billing_gateway_claims
        set status = 'approved', gateway_trans_id = $2, needs_staff = false, staff_reason = null, updated_at = now()
      where idempotency_key = $1`,
    [claim.idempotency_key, answer.transactionId],
  );
  return saveMoneyBack(client, {
    claimKey: claim.idempotency_key, type: claim.kind, paid, lines: claim.detail.lines, on: answer.on,
    transactionId: answer.transactionId, invoiceNumber: claim.invoice_number,
    reason: claim.detail.reason, actorEmail: claim.detail.actorEmail,
  });
}

/** Refunds, voids, and returns on one payment take turns. */
export function lockPayment(client: Sql, paymentRef: string) {
  return client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`refund:${paymentRef}`]);
}

export type OutsideMoneyBack = {
  claimKey: string;
  type: MoneyBack['type'];
  transactionId: string;
  on: string;
  reason: string;
  /** Left out when it is the whole payment. */
  amountCents?: number | null;
};

/**
 * Money that went back outside the CRM, in Authorize.net or at the bank. Takes what is left
 * of the payment and no more, so two notices about one return count once. Answers how much
 * was saved.
 */
export async function saveOutsideMoneyBack(client: Sql, paid: PaidPayment, back: OutsideMoneyBack): Promise<number> {
  await lockPayment(client, paid.paymentRef);
  const taken = (await loadMoneyTaken(client, [paid.paymentRef])).get(paid.paymentRef) || { cents: 0, lines: [] };
  const cents = Math.min(back.amountCents ?? paid.totalCents, paid.totalCents - taken.cents);
  if (cents <= 0) return 0;
  const lines = splitRefund(paid.lines, taken.lines, cents);
  const saved = await saveMoneyBack(client, {
    claimKey: back.claimKey, type: back.type, paid, lines, on: back.on,
    transactionId: back.transactionId, invoiceNumber: null, reason: back.reason, actorEmail: 'authorize.net',
  });
  // The month is owed again. A void or refund was somebody's choice, so that bill stays closed.
  if (saved && (back.type === 'return' || back.type === 'chargeback')) {
    if (paid.transactionId) await reopenReturnedBill(client, paid.transactionId);
    const tuition = lines.filter(line => TUITION_KINDS.includes(line.kind)).reduce((sum, line) => sum + line.amountCents, 0);
    await reopenSettledBills(client, { paymentRef: paid.paymentRef, kinds: TUITION_KINDS, backCents: tuition });
  }
  return saved ? cents : 0;
}

/** Approved refunds whose ledger rows were not saved. The daily job calls this. It refunds nobody. */
export async function sweepUnrecordedRefunds(pool: SqlPool): Promise<{ found: number; recorded: number }> {
  const missing = (await pool.query(
    `select c.idempotency_key, c.kind, c.invoice_number, c.gateway_trans_id, c.detail,
            to_char(c.updated_at at time zone 'America/Chicago', 'YYYY-MM-DD') as day
       from billing_gateway_claims c
      where c.status = 'approved' and c.detail ? 'refundOf' and c.updated_at < now() - interval '2 minutes' and ${HELD_CLAIM}
      order by c.created_at limit 200`,
  )).rows;
  let recorded = 0;
  for (const row of missing) {
    try {
      const transactionId = row.gateway_trans_id == null ? null : String(row.gateway_trans_id);
      if (await withTx(pool, client => finishRefund(client, row as unknown as RefundClaim, { transactionId, on: String(row.day) }))) recorded += 1;
    } catch (err) {
      console.error(JSON.stringify({
        event: 'refund_ledger_write_failed', claimKey: row.idempotency_key,
        message: err instanceof Error ? err.message.slice(0, 200) : 'unknown',
      }));
    }
  }
  return { found: missing.length, recorded };
}
