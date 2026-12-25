/**
 * Receipts for one-time purchases: register sales, single charges, plan payments, events, parties,
 * and lessons, by card, cash, or check. Each one emails one receipt to whoever paid, at every
 * school. No family choice and no school switch turns it off. A refund emails its own.
 *
 * Monthly tuition is different. It goes to the parents who asked for it (tuition-receipts.ts),
 * also when the desk takes the month. Tuition here means the daily run, a month opened from a
 * profile, or cash or a check written down on a profile as one month. Tuition sold any other way,
 * such as a year paid at once, is a one-time purchase. Money that goes back always emails, for
 * tuition too: to the parents who asked for tuition receipts, or else to whoever pays.
 *
 * Everything is read from the payments ledger, so the desk, the morning job, and the Email
 * receipt button send the same thing. The answer says what really happened, so a screen
 * only says a receipt was emailed when it was. Never throws: the payment is already done.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { asDay } from './dates.ts';
import { CrmError } from './errors.ts';
import { buyerEmail } from './family-payer.ts';
import { loadMoneyTaken, loadPaidPayment, type PaidPayment } from './money-back.ts';
import { recipientKey } from './outbound.ts';
import { accountEmailDeps, applyPaymentFollowUp, receiptEmailsSending, type FollowUpDeps, type PaymentEvent } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { addPaymentTask, closePaymentTask } from './payment-tasks.ts';
import { PART_COUNTED, TUITION_KINDS } from './payments-ledger.ts';
import { assertUuid } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { assertSwitch } from './staff-access.ts';
import { methodWords } from './tuition-notices.ts';
import { receiptParents } from './tuition-receipts.ts';

/**
 * off: receipt emails are off for the whole CRM. not_asked: tuition, and no parent turned receipts
 * on. bounced: the address on file does not work. sending: another request is sending it right now.
 * That one writes down how it went, so 'sending' is an answer for a screen and is never saved.
 */
export type ReceiptStatus = 'sent' | 'off' | 'not_asked' | 'no_email' | 'bounced' | 'not_sent' | 'sending';

/** The number on a receipt. Cash and checks use the start of the payment's own id. */
export const receiptNumber = (paid: PaidPayment) => paid.invoiceNumber || paid.paymentRef.slice(0, 8).toUpperCase();

/** "Cash", "Check", or "Visa ending in 4242". */
function paidWith(paid: PaidPayment): string {
  if (paid.method === 'cash') return 'Cash';
  if (paid.method === 'check') return 'Check';
  const words = methodWords({ type: paid.method, brand: paid.brand, last4: paid.last4 }).replace(/^the /, '');
  return words ? words[0].toUpperCase() + words.slice(1) : paid.methodLabel;
}

/** What the ledger says about the payment besides its lines. */
async function saleFacts(db: Queryable, paid: PaidPayment) {
  const row = (await db.query(
    `select p.paid_on, coalesce(p.note, '') as note, p.claim_key, p.receipt_status, p.tuition_paid_once,
            -- An ordinary sale that later counted for a month is still an ordinary sale.
            exists (select 1 from audit_log a where a.action = $2 and a.detail->>'ref' = $1::text) as counted
       from manual_payments p where p.payment_ref = $1::uuid and p.entry_type = 'payment' order by p.line_no limit 1`,
    [paid.paymentRef, PART_COUNTED])).rows[0];
  const allTuition = paid.lines.every(line => TUITION_KINDS.includes(line.kind));
  return {
    on: asDay(row.paid_on)!, note: String(row.note), status: row.receipt_status as string | null,
    tuition: paid.source === 'recurring' || (allTuition && ((!!paid.periodOn && row.counted !== true) || (row.claim_key == null && paid.source === 'pos' && row.tuition_paid_once !== true))),
  };
}

async function send(db: Queryable, followUp: FollowUpDeps, event: Partial<PaymentEvent> & Pick<PaymentEvent, 'outcome' | 'source' | 'amountCents' | 'on' | 'invoiceNumber' | 'receiptKey' | 'email'>, paid: PaidPayment): Promise<ReceiptStatus> {
  if (!event.email) return 'no_email';
  const { receipt } = await applyPaymentFollowUp(accountEmailDeps(followUp, db), {
    locationId: paid.locationId, memberId: paid.memberId, familyId: paid.familyId, transactionId: null, paidBy: paidWith(paid),
    purpose: paid.lines.map(line => line.description).filter(Boolean).join(', ').slice(0, 120) || 'Payment', ...event,
  });
  if (receipt?.status === 'sent' || receipt?.status === 'duplicate') return 'sent';
  if (receipt?.status === 'disabled') return 'off';
  if (receipt?.status === 'sending') return 'sending';
  return receipt?.status === 'suppressed' ? 'bounced' : 'not_sent';
}

/** To every parent who asked for tuition emails, or to whoever bought it. `always`: when no parent asked, to whoever pays. */
async function toEach(db: Queryable, paid: PaidPayment, tuition: boolean, always: boolean, one: (email: string | null, who: string) => Promise<ReceiptStatus>): Promise<ReceiptStatus> {
  if (!tuition) return one(await buyerEmail(db, paid), '');
  const statuses: ReceiptStatus[] = [];
  const parents = await receiptParents(db, paid.familyId);
  if (!parents.length && always) return one(await buyerEmail(db, paid), '');
  for (const parent of parents) statuses.push(await one(parent.email, `:${recipientKey(parent.email)}`));
  return statuses.includes('sending') ? 'sending' : statuses.includes('sent') ? 'sent' : statuses[0] ?? 'not_asked';
}

const failed = (event: string, ref: string, err: unknown): ReceiptStatus => {
  console.error(JSON.stringify({ event, ref, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  return 'not_sent';
};

/**
 * Email the receipt of a payment that was just saved. The same payment never sends two, also when
 * several requests ask at once: one takes it first (transactional.ts) and the others wait for it.
 * `online`: nobody at a desk sees the answer. One that did not go out is left for the morning job,
 * which tries once more with the same key and gives the desk a task when it still cannot.
 */
export async function emailSaleReceipt(db: Queryable, followUp: FollowUpDeps | undefined, paymentRef: string | null, asked?: {
  /** Staff pressed Email receipt. It goes out again, to the address they typed or to whoever paid. */
  sendKey: string; email: string | null;
}, online = false): Promise<ReceiptStatus> {
  // The payment is not in the ledger yet. The morning job saves it, and then emails the receipt.
  if (!paymentRef) return 'not_sent';
  let status: ReceiptStatus = 'off';
  try {
    if (receiptEmailsSending(followUp)) {
      const paid = await loadPaidPayment(db, { paymentRef });
      if (!paid) return 'not_sent';
      const { on, note, tuition, status: before } = await saleFacts(db, paid);
      // Money received earlier and written down today. The family got nothing new.
      if (!asked && paid.source === 'backfill') return 'not_asked';
      if (!asked && before === 'sent') return 'sent';
      // A sale saved without its items is one line: its note and everything paid.
      const bare = paid.lines.every(line => !line.description);
      const sum = (field: 'taxCents' | 'feeCents') => (bare ? 0 : paid.lines.reduce((total, line) => total + line[field], 0));
      const taken = asked ? (await loadMoneyTaken(db, [paymentRef])).get(paymentRef) : undefined;
      const receipt = {
        outcome: 'charged' as const, source: 'pos' as const, amountCents: paid.totalCents, on, invoiceNumber: receiptNumber(paid),
        items: bare ? [{ description: note || 'Payment', qty: 1, amountCents: paid.totalCents }]
          : paid.lines.map(line => ({ description: line.description || 'Item', qty: line.qty, amountCents: line.amountCents })),
        taxCents: sum('taxCents'), feeCents: sum('feeCents'), givenBackCents: taken ? taken.cents - taken.waitingCents : 0,
      };
      status = asked
        ? await send(db, followUp!, { ...receipt, email: asked.email || await buyerEmail(db, paid), receiptKey: `sale-receipt:${paymentRef}:${asked.sendKey}` }, paid)
        // A card payment keeps its key if the ledger saves it again under another id.
        : await toEach(db, paid, tuition, false, (email, who) => send(db, followUp!, { ...receipt, email, receiptKey: `sale:${paid.transactionId || paymentRef}${who}` }, paid));
    }
    const waits = online && (status === 'not_sent' || status === 'no_email' || status === 'bounced');
    if (status !== 'sending' && !waits && (!asked || status === 'sent')) {
      await db.query(`update manual_payments set receipt_status = $2 where payment_ref = $1 and entry_type = 'payment' and receipt_status is distinct from 'sent'`, [paymentRef, status]);
    }
    if (asked && status === 'sent') await closePaymentTask(db, `receipt-not-sent:${paymentRef}`);
    return status;
  } catch (err) {
    return status === 'sent' ? status : failed('sale_receipt_failed', paymentRef, err);
  }
}

/** What happened to the receipt of a payment that was already saved, for a desk that lost the first answer. */
export async function savedReceipt(db: Queryable, paymentRef: string | null): Promise<ReceiptStatus | null> {
  if (!paymentRef) return null;
  const status = (await db.query(`select receipt_status from manual_payments where payment_ref = $1 and entry_type = 'payment' limit 1`, [paymentRef])).rows[0]?.receipt_status;
  return status && status !== 'before' ? status as ReceiptStatus : null;
}

/** Email that money went back. Always, for tuition too. */
export async function emailRefundReceipt(db: Queryable, followUp: FollowUpDeps | undefined, paid: PaidPayment, back: {
  kind: 'refund' | 'void'; amountCents: number; on: string; invoiceNumber: string | null; claimKey: string;
}): Promise<ReceiptStatus> {
  let status: ReceiptStatus = 'off';
  try {
    if (receiptEmailsSending(followUp)) {
      const { tuition } = await saleFacts(db, paid);
      status = await toEach(db, paid, tuition, true, (email, who) => send(db, followUp!, {
        outcome: back.kind === 'void' ? 'voided' : 'refunded', source: back.kind, amountCents: back.amountCents, on: back.on,
        invoiceNumber: back.invoiceNumber || receiptNumber(paid), email, receiptKey: `${back.claimKey}${who}`,
      }, paid));
    }
    if (status !== 'sending') await db.query(`update manual_payments set receipt_status = $2 where claim_key = $1 and entry_type in ('refund', 'void') and receipt_status is distinct from 'sent'`, [back.claimKey, status]);
    return status;
  } catch (err) {
    return status === 'sent' ? status : failed('refund_receipt_failed', back.claimKey, err);
  }
}

/**
 * Receipts for payments and refunds that were saved with nobody at the desk: Authorize.net confirmed one
 * later, a person settled it, the page closed, or an online receipt did not go out. The morning job
 * calls this. It never looks further back than a week. A receipt whose request stopped half way is sent here too, once. When it
 * cannot reach the family, or cannot tell, the desk gets a note.
 */
export async function sendLateSaleReceipts(db: Queryable, followUp: FollowUpDeps): Promise<{ found: number; sent: number }> {
  const rows = (await db.query(
    `select p.payment_ref::text as ref, p.refund_of::text as refund_of, p.entry_type, min(p.claim_key) as claim_key, min(p.invoice_number) as invoice_number,
            min(p.paid_on) as paid_on, abs(sum(p.total_cents))::int as cents
       from manual_payments p
      where p.receipt_status is null and p.status = 'paid' and p.recorded_at > now() - interval '7 days'
        -- Not one the desk may still be sending. A charge from yesterday that was saved a second ago is ready.
        and coalesce((select c.created_at from billing_gateway_claims c where c.idempotency_key = p.claim_key), p.recorded_at) < now() - interval '10 minutes'
        and ((p.entry_type = 'payment' and p.source not in ('recurring', 'backfill')) or (p.entry_type in ('refund', 'void') and p.claim_key is not null))
      group by p.payment_ref, p.refund_of, p.entry_type order by min(p.recorded_at) limit 200`)).rows;
  let sent = 0;
  for (const row of rows) {
    const refund = row.entry_type !== 'payment';
    const paid = await loadPaidPayment(db, { paymentRef: String(refund ? row.refund_of : row.ref) });
    if (!paid) continue;
    const status = refund
      ? await emailRefundReceipt(db, followUp, paid, {
        kind: row.entry_type as 'refund' | 'void', amountCents: Number(row.cents), on: asDay(row.paid_on)!, invoiceNumber: row.invoice_number as string | null, claimKey: String(row.claim_key),
      })
      : await emailSaleReceipt(db, followUp, paid.paymentRef);
    if (status === 'sent') sent += 1;
    if (status !== 'no_email' && status !== 'bounced' && status !== 'not_sent') continue;
    await addPaymentTask(db, {
      key: `receipt-not-sent:${row.ref}`, locationId: paid.locationId, memberId: paid.memberId, paymentRef: paid.paymentRef, invoiceNumber: paid.invoiceNumber,
      title: refund ? 'A refund receipt could not be emailed' : 'A receipt could not be emailed',
      body: `$${(Number(row.cents) / 100).toFixed(2)} on ${asDay(row.paid_on)}. ${status === 'bounced' ? 'The email on file does not work.' : status === 'no_email' ? 'There is no email on file.' : 'The email may not have gone out.'} To send the receipt, find the payment in Billing, Transactions and press Email receipt.`,
    });
  }
  return { found: rows.length, sent };
}

export function isPaymentReceiptPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'billing' && parts[2] === 'payments' && parts[4] === 'receipt' && parts.length === 5;
}

/** Staff pressed Email receipt on any payment the CRM took, however old. `email` left out goes to whoever paid. */
export async function sendAskedReceipt(db: Queryable, followUp: FollowUpDeps | undefined, paymentRef: string, body: Record<string, unknown>) {
  const sendKey = String(body.sendKey ?? '');
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(sendKey)) throw new CrmError(400, 'bad_key', 'Refresh the page and try again. Nothing was sent.');
  const email = String(body.email ?? '').trim();
  if (email && (email.length > 120 || !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(email))) throw new CrmError(400, 'bad_email', 'Check the email address. Nothing was sent.');
  return { status: 200, body: { receipt: await emailSaleReceipt(db, followUp, paymentRef, { sendKey, email: email || null }) } };
}

/** POST /v1/billing/payments/:paymentRef/receipt { sendKey, email? } */
export async function handlePaymentReceipt(input: { paymentRef: string; actor: Actor | null; body: Record<string, unknown>; db: Queryable; followUp?: FollowUpDeps }) {
  const { actor, db } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (actor.access) assertSwitch(actor, 'billing');
  else if (platformRoleOf(actor) === 'coach') throw new CrmError(403, 'forbidden', 'An instructor login cannot open billing.');
  const paid = await loadPaidPayment(db, { paymentRef: assertUuid(input.paymentRef) });
  if (!paid || !canSeeLocation(actor, paid.locationId)) throw new CrmError(404, 'payment_not_found', 'That payment is not in the CRM.');
  return sendAskedReceipt(db, input.followUp, paid.paymentRef, input.body);
}
