/**
 * Money that went back on a payment: refunds, voids, bank returns, and card disputes.
 *
 * Each one is saved as negative rows beside the payment in manual_payments, with refund_of
 * pointing at it. The price, sales tax, and card fee go back in the same proportion they
 * were paid, so a full refund always ends at exactly zero.
 *
 * Nothing here calls the network.
 */
import { reopenRefundedBills, reopenReturnedBill, reopenSettledBills } from './billing-items.ts';
import { asDay } from './dates.ts';
import { CrmError } from './errors.ts';
import { campRefundLines, noteKeptSpot, OUTSIDE } from './gn-owed.ts';
import { mayBeEvent, noteMoneyBack, refundIsBack } from './event-money-notes.ts';
import { notePartyRefunded } from './refund-party-note.ts';
import { ANSWER_TIME } from './event-spot-charge.ts';
import { canceledLines } from './event-spot-lines.ts';
import type { Queryable } from './payment-link.ts';
import { splitCents, TUITION_KINDS } from './payments-ledger.ts';
import { addPaymentTask } from './payment-tasks.ts';
import { cancelRefundedCustoms } from './pos-fulfillment.ts';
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

/** What makes the receipt of one payment different from every other email. A card payment keeps it if the ledger saves it again under another id. */
export const saleReceiptKey = (paid: Pick<PaidPayment, 'transactionId' | 'paymentRef'>) => `sale:${paid.transactionId || paid.paymentRef}`;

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
  // Tuition sold with something else belongs to a bill, and the other line does not.
  const tied = rows.find(row => row.membership_id != null && row.period_on != null) || head;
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
    membershipId: maybe(tied.membership_id),
    periodOn: asDay(tied.period_on),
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

/** What the refund window said happens to the booking once the money is back. The page does it, and a task says so until it is done. */
export type AfterRefund = {
  /** Event sign-ups that come off. */
  takesOff?: string[];
  /** The party that is canceled. */
  cancelsParty?: string;
};

/** What a refund claim remembers, so it can be saved later if the Worker stops after approval. */
export type RefundDetail = {
  refundOf: string;
  lines: MoneyLine[];
  reason: string;
  actorEmail: string;
  memberId: string | null;
  methodLabel: string;
  /** A part for a child on a camp list who still comes. The lists read it, so nobody is asked whether the child comes. */
  keepsSpot?: true;
  /** Which part that is. A lower price goes along when the child moves, and a price difference does not. */
  keptFor?: 'difference' | 'price';
  /** The event sign-up it is for, when it was asked for from the event's roster. */
  registrationId?: string;
  /** The account the refund was sent to. Not on refunds from before Dec 26 2026. */
  merchantLocationId?: string;
} & AfterRefund;

/**
 * Why a refund that was sent is not in the ledger. held: Authorize.net has it and a person there
 * has to approve it. unclear: nobody knows. saving: it went through, and the daily job saves it.
 * sending: it was sent moments ago, and its answer is on the way.
 */
export type Waiting = 'held' | 'unclear' | 'saving' | 'sending';

/** Money already returned, or that may already be on its way back. */
export type MoneyTaken = { cents: number; waitingCents: number; waiting?: Waiting; lines: MoneyLine[]; /** The lines of the refunds that are not finished. They are in `lines` too. */ waitingLines?: MoneyLine[] };

/** What staff read about a refund that is not finished. Nothing else on that payment can go back until it is. */
export function waitingText(taken: Pick<MoneyTaken, 'waitingCents' | 'waiting'> | undefined): string {
  if (!taken?.waitingCents) return '';
  const amount = `$${(taken.waitingCents / 100).toFixed(2)}`;
  if (taken.waiting === 'saving') return `A refund of ${amount} went through and is still being saved. Do not refund it again.`;
  if (taken.waiting === 'sending') return `A refund of ${amount} is being sent right now. Wait a minute, then look again.`;
  return taken.waiting === 'held'
    ? `Authorize.net is holding a refund of ${amount} for review. After it is approved or declined there, answer it under Billing, Charges to check.`
    : `A refund of ${amount} has no clear answer yet. Look it up in Authorize.net, then answer it under Billing, Charges to check.`;
}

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
  // Held first, then the ledger. A refund saved between the two reads is then seen twice, and counted once
  // by its request number. The other way round it could be missed.
  const held = await db.query(
    `select c.idempotency_key, c.amount_cents, c.detail, c.status, c.gateway_trans_id, c.updated_at > now() - ${ANSWER_TIME} as fresh from billing_gateway_claims c where c.detail->>'refundOf' = any($1::text[]) and ${HELD_CLAIM}`,
    [paymentRefs],
  );
  const returned = await db.query(
    `select refund_of, claim_key, line_no, amount_cents, tax_cents, fee_cents from manual_payments
      where refund_of = any($1::uuid[]) and entry_type <> 'payment' and status = 'paid'`,
    [paymentRefs],
  );
  const saved = new Set<string>();
  for (const row of returned.rows) {
    const line = {
      lineNo: Number(row.line_no), kind: '', description: null, refId: null, qty: 1,
      amountCents: -Number(row.amount_cents), taxCents: -Number(row.tax_cents), feeCents: -Number(row.fee_cents),
    };
    const at = entry(String(row.refund_of));
    at.lines.push(line);
    at.cents += lineTotal(line);
    if (row.claim_key != null) saved.add(String(row.claim_key));
  }
  for (const row of held.rows) {
    if (saved.has(String(row.idempotency_key))) continue;
    const detail = row.detail as RefundDetail;
    const at = entry(detail.refundOf);
    at.lines.push(...detail.lines);
    at.cents += Number(row.amount_cents);
    at.waitingCents += Number(row.amount_cents);
    (at.waitingLines ??= []).push(...detail.lines);
    if (row.status === 'approved' || row.status === 'voided') at.waiting ??= 'saving';
    else at.waiting = row.gateway_trans_id != null ? 'held' : row.status === 'pending' && row.fresh ? 'sending' : 'unclear';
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

/** What the school still has of one line. */
export const leftOnLine = (lines: MoneyLine[], taken: MoneyLine[], lineNo: number) =>
  linesTotal(lines.filter(line => line.lineNo === lineNo)) - linesTotal(taken.filter(line => line.lineNo === lineNo));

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

/**
 * A refund on a payment for several people: the lines of the first group go back until nothing is left of
 * them, then the next group. Only what is over after that comes off all the others.
 */
export function splitRefundInTurn(lines: MoneyLine[], taken: MoneyLine[], refundCents: number, groups: number[][]): MoneyLine[] {
  const named = new Set(groups.flat());
  const back: MoneyLine[] = [];
  let over = refundCents;
  for (const group of [...groups, lines.map(line => line.lineNo).filter(lineNo => !named.has(lineNo))]) {
    const own = lines.filter(line => group.includes(line.lineNo));
    const cents = Math.min(over, own.reduce((sum, line) => sum + Math.max(0, leftOnLine(lines, taken, line.lineNo)), 0));
    if (cents > 0) back.push(...splitRefund(own, taken, cents));
    over -= cents;
  }
  // What went back is always saved in full.
  return over ? splitRefund(lines, taken, refundCents) : back.sort((a, b) => a.lineNo - b.lineNo);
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
  /** The event sign-up it is for, when it was asked for from the event's roster. */
  registrationId?: string;
} & AfterRefund;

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
  if ((back.type === 'refund' || back.type === 'void') && paid.source !== 'recurring') {
    await reopenRefundedBills(client, { paymentRef: paid.paymentRef, kinds: TUITION_KINDS });
  }
  // A returned draft or a dispute may still be paid another way, so Orders only says it there.
  if ((back.type === 'refund' || back.type === 'void') && paid.source === 'pos') {
    await cancelRefundedCustoms(client, { paymentRef: paid.paymentRef, claimKey: back.claimKey, actorEmail: back.actorEmail });
  }
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
     values ($1, $2, 'payment', $3, $4, $5::jsonb)`,
    [
      back.actorEmail, `payment_${back.type}`, paid.paymentRef, paid.locationId,
      JSON.stringify({ amountCents: cents, reason: back.reason, claimKey: back.claimKey, transactionId: back.transactionId, method: paid.method }),
    ],
  );
  // The money has moved. A note about a booking must never stop it from being saved.
  const noting = async (what: string, note: () => Promise<void>) => {
    await client.query('savepoint booking_notes');
    try {
      await note();
      await client.query('release savepoint booking_notes');
    } catch (err) {
      await client.query('rollback to savepoint booking_notes');
      console.error(JSON.stringify({ event: what, claimKey: back.claimKey, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    }
  };
  if (mayBeEvent(paid)) await noting('event_refund_note_failed', () => noteMoneyBack(client as unknown as Queryable, paid, back.lines, back.registrationId, back.takesOff));
  const party = back.cancelsParty;
  if (party) await noting('party_refund_note_failed', () => notePartyRefunded(client as unknown as Queryable, paid, party));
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

/** SQL: a refund or void that was sent and has no clear answer. A refund held for review has its transaction id already. */
export const UNCLEAR_REFUND = `c.kind in ('refund', 'void') and c.detail ? 'refundOf' and (c.status = 'pending' or c.staff_reason = 'unconfirmed')`;

/** SQL: a refund staff answered "It did not". Authorize.net can still say later that it has it. */
export const DENIED_REFUND = `c.kind = 'refund' and c.detail ? 'refundOf' and c.status = 'declined' and c.staff_reason = 'staff_not_charged'`;

export type RefundClaim = { idempotency_key: string; kind: 'refund' | 'void'; invoice_number: string; detail: RefundDetail };

/**
 * Authorize.net approved this refund or void: mark the claim and save the ledger rows, in
 * the caller's transaction. Safe to repeat. False means the ledger already had it.
 */
export async function finishRefund(client: Sql, claim: RefundClaim, answer: { transactionId: string | null; on: string }): Promise<boolean> {
  // The refund stops being held and starts being in the ledger here. Another refund must not count in between.
  await lockPayment(client, claim.detail.refundOf);
  const paid = await loadPaidPayment(client, { paymentRef: claim.detail.refundOf });
  if (!paid) throw new Error('refunded payment is missing from the ledger');
  await client.query(
    `update billing_gateway_claims
        set status = 'approved', gateway_trans_id = $2, needs_staff = false, staff_reason = null, updated_at = now()
      where idempotency_key = $1`,
    [claim.idempotency_key, answer.transactionId],
  );
  const saved = await saveMoneyBack(client, {
    claimKey: claim.idempotency_key, type: claim.kind, paid, lines: claim.detail.lines, on: answer.on,
    transactionId: answer.transactionId, invoiceNumber: claim.invoice_number,
    reason: claim.detail.reason, actorEmail: claim.detail.actorEmail, registrationId: claim.detail.registrationId, takesOff: claim.detail.takesOff, cancelsParty: claim.detail.cancelsParty,
  });
  const itemId = claim.detail.keepsSpot && claim.detail.lines[0]?.refId;
  if (saved && itemId) await noteKeptSpot(client, { itemId, cents: linesTotal(claim.detail.lines), reason: claim.detail.reason, by: claim.detail.actorEmail });
  return saved;
}

/** This refund is in the ledger already, under any request number. Ask with the payment's lock held. */
export async function refundSaved(client: Sql, transactionId: string): Promise<boolean> {
  return !!(await client.query(`select 1 from manual_payments where gateway_trans_id = $1 and entry_type <> 'payment' limit 1`, [transactionId])).rowCount;
}

/**
 * Authorize.net has a refund of ours: save it, or keep its number while it is held for review.
 * When staff had answered "It did not", it is still saved once, and a note tells them.
 * False means the ledger already had it, or it is held.
 */
export async function takeFoundRefund(client: Sql, claim: RefundClaim, answer: { transactionId: string; on: string; held?: boolean }): Promise<boolean> {
  const { refundOf, memberId } = claim.detail;
  const { transactionId } = answer;
  await lockPayment(client, refundOf);
  const now = (await client.query(
    `select c.amount_cents, c.location_id, ${DENIED_REFUND} as denied from billing_gateway_claims c where c.idempotency_key = $1`, [claim.idempotency_key])).rows[0];
  const already = now?.denied === true && await refundSaved(client, transactionId);
  let saved = false;
  if (answer.held && !already) {
    await client.query(
      `update billing_gateway_claims set status = 'error', gateway_trans_id = $2, needs_staff = true, staff_reason = 'unconfirmed', updated_at = now()
        where idempotency_key = $1 and status <> 'approved'`, [claim.idempotency_key, transactionId]);
  } else if (!already) {
    saved = await finishRefund(client, claim, answer);
  }
  if (now?.denied === true) {
    // Whoever is off the event has a task that says to refund them again. That would be a second time.
    if (answer.held && !already) await refundIsBack(client as unknown as Queryable, claim);
    const paid = await loadPaidPayment(client, { paymentRef: refundOf });
    const refund = `The $${(Number(now.amount_cents) / 100).toFixed(2)} refund (transaction ${transactionId}) was marked here as not sent, but Authorize.net has it.`;
    await addPaymentTask(client as unknown as Queryable, {
      key: `refund-found:${claim.idempotency_key}`, locationId: String(now.location_id), memberId, paymentRef: refundOf, invoiceNumber: paid?.invoiceNumber,
      title: 'A refund marked as not sent is in Authorize.net',
      body: answer.held && !already
        ? `${refund} It has not been sent to the family yet. Do not refund it again. Wait until it is approved or declined there, then answer it under Billing, Charges to check.`
        : `${refund} The payment history shows it now. If it was refunded a second time, the family got the money twice.${paid?.source === 'pos' ? ' If it was for shop items, check the sale and the stock.' : ''}`,
    });
  }
  return saved;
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
  // A refund made in Authorize.net for somebody who is off the event is theirs first, as it is when it is made here.
  const lines = back.type === 'refund' && paid.source === 'event' && paid.lines.length > 1
    ? splitRefundInTurn(paid.lines, taken.lines, cents, [await canceledLines(client as unknown as Queryable, paid, lineNo => leftOnLine(paid.lines, taken.lines, lineNo), cents)])
    : splitItemRefund(paid.lines, taken.lines, cents, await campLinesOf(client, paid, taken.lines, cents));
  const saved = await saveMoneyBack(client, {
    claimKey: back.claimKey, type: back.type, paid, lines, on: back.on,
    transactionId: back.transactionId, invoiceNumber: null, reason: back.reason, actorEmail: 'authorize.net',
  });
  // The month is owed again. A void or refund was somebody's choice, so that bill stays closed.
  if (saved && (back.type === 'return' || back.type === 'chargeback')) {
    const why = back.type === 'chargeback' ? 'payment_disputed' : 'payment_returned';
    const tuition = lines.filter(line => TUITION_KINDS.includes(line.kind)).reduce((sum, line) => sum + line.amountCents, 0);
    if (paid.transactionId) await reopenReturnedBill(client, paid.transactionId, why, tuition);
    await reopenSettledBills(client, { paymentRef: paid.paymentRef, kinds: TUITION_KINDS, backCents: tuition, why });
  }
  return saved ? cents : 0;
}

/** A part of a camp payment comes off the child who was taken off, when that is clear. Otherwise it is spread, and the Camps page asks about every child it touched. */
async function campLinesOf(client: Sql, paid: PaidPayment, taken: MoneyLine[], cents: number): Promise<number[]> {
  const all = paid.lines.map(line => line.lineNo);
  if (paid.source !== 'camp') return all;
  const left = (lineNo: number) => linesTotal(paid.lines.filter(line => line.lineNo === lineNo)) - linesTotal(taken.filter(line => line.lineNo === lineNo));
  try { return await campRefundLines(client, paid, left, cents, OUTSIDE, null) ?? all; } catch (err) {
    if (err instanceof CrmError) return all;
    throw err;
  }
}

/**
 * Authorize.net says this payment is voided and the ledger still counts it. Our own void with a
 * lost answer is finished. Any other is saved as made there, with the note its notice would add.
 */
export async function saveVoidedPayment(client: Sql, paid: PaidPayment, on: string): Promise<boolean> {
  await lockPayment(client, paid.paymentRef);
  const ours = (await client.query(
    `select c.idempotency_key, c.kind, c.invoice_number, c.detail from billing_gateway_claims c
      where ${UNCLEAR_REFUND} and c.kind = 'void' and c.detail->>'refundOf' = $1`, [paid.paymentRef])).rows;
  if (ours.length === 1) return finishRefund(client, ours[0] as unknown as RefundClaim, { transactionId: paid.transactionId, on });
  const cents = await saveOutsideMoneyBack(client, paid, {
    claimKey: `outside-void:${paid.transactionId}`, type: 'void', transactionId: paid.transactionId!, on, reason: 'Voided in Authorize.net',
  });
  if (!cents) return false;
  await addPaymentTask(client as unknown as Queryable, {
    key: `notice:net.authorize.payment.void.created:${paid.transactionId}`, locationId: paid.locationId, memberId: paid.memberId,
    paymentRef: paid.paymentRef, invoiceNumber: paid.invoiceNumber, title: 'A payment was voided in Authorize.net',
    body: `$${(paid.totalCents / 100).toFixed(2)} (transaction ${paid.transactionId}) was voided there, so the money was not taken. Check whether it is still owed.`,
  });
  return true;
}

/**
 * Approved refunds whose ledger rows were not saved. The daily job calls this, and so does the
 * next refund on the same payment. It refunds nobody.
 */
export async function sweepUnrecordedRefunds(pool: SqlPool, paymentRef: string | null = null): Promise<{ found: number; recorded: number }> {
  const missing = (await pool.query(
    `select c.idempotency_key, c.kind, c.invoice_number, c.gateway_trans_id, c.detail,
            to_char(c.updated_at at time zone 'America/Chicago', 'YYYY-MM-DD') as day
       from billing_gateway_claims c
      where c.status = 'approved' and c.detail ? 'refundOf' and ${HELD_CLAIM}
        and case when $1::text is null then c.updated_at < now() - interval '2 minutes' else c.detail->>'refundOf' = $1 end
      order by c.created_at limit 200`, [paymentRef],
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
