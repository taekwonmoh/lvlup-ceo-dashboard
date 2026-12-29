/**
 * Receipts for one-time purchases: register sales, single charges, plan payments, events, parties,
 * and lessons, by card, cash, or check. Each one emails one receipt to whoever paid, at every
 * school. No family choice and no school switch turns it off. A refund emails its own.
 *
 * Monthly tuition is different. It goes to the parents who asked for it (tuition-receipts.ts),
 * also when the desk takes the month. Tuition here means the daily run, a month opened from a
 * profile, or cash or a check written down on a profile as one month. Tuition sold any other way,
 * such as a year paid at once, is a one-time purchase. Money that goes back always emails, for
 * tuition too: to whoever paid, and to every parent who asked for tuition receipts, one email for
 * each address. A payment that was canceled or given back in full before its receipt went out
 * sends no receipt any more: that other email already told them. Somebody who still has a spot at an
 * event is told about the spot, with no payment in it.
 *
 * The receipt of an event is also its sign-up email (event-signup-email.ts): one email, never two.
 * Once it reached the family, Email receipt sends the plain receipt again.
 *
 * Everything is read from the payments ledger, so the desk, the morning job, and the Email
 * receipt button send the same thing. The answer says what really happened, so a screen
 * only says a receipt was emailed when it was. Never throws: the payment is already done.
 */
import { isAppSale } from './app-sale.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { recurringInvoiceNumber } from './billing-plan.ts';
import { asDay } from './dates.ts';
import { CrmError } from './errors.ts';
import { emailAnswer, paidEmailKey, signupOfPayment, signupTold, soonOr, tellEach } from './event-signup-email.ts';
import { buyerEmail } from './family-payer.ts';
import { loadMoneyTaken, loadPaidPayment, saleReceiptKey, type PaidPayment } from './money-back.ts';
import { borrowedFrom } from './goninja-card.ts';
import { recipientKey } from './outbound.ts';
import { accountEmailDeps, applyPaymentFollowUp, receiptEmailsSending, type FollowUpDeps, type PaymentEvent } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { addPaymentTask, closePaymentTasks, type PaymentTask } from './payment-tasks.ts';
import { PART_COUNTED, TUITION_KINDS } from './payments-ledger.ts';
import { assertUuid } from './query.ts';
import { schoolSender } from './school-senders.ts';
import { platformRoleOf } from './scope.ts';
import { detailText, loadCustoms, NO_RETURNS, WAIT, type CustomOrder } from './shop-custom.ts';
import type { DiscountLine } from './shop-discount-store.ts';
import { matchPaidUses } from './shop-discounts.ts';
import { assertSwitch } from './staff-access.ts';
import { LATE_MS, methodWords, missedReceiptTask, NEW_EMAIL_WORDS, tuitionReceiptKey } from './tuition-notices.ts';
import { receiptParents } from './tuition-receipts.ts';

/**
 * off: receipt emails are off for the whole CRM. not_asked: tuition, and no parent turned receipts
 * on, or all of the money went back before the receipt went out. bounced: the address on file does not work.
 * sending: another request is sending it right now, or the mail service is slow and nobody waited for it.
 * How it went is written down later, so 'sending' is an answer for a screen and is never saved.
 * part_sent: tuition, several parents asked for receipts, and not all of them got it.
 */
export type ReceiptStatus = 'sent' | 'off' | 'not_asked' | 'no_email' | 'bounced' | 'not_sent' | 'sending' | 'part_sent';

/** The number on a receipt. Cash and checks use the start of the payment's own id. */
export const receiptNumber = (paid: PaidPayment) => paid.invoiceNumber || paid.paymentRef.slice(0, 8).toUpperCase();

/** "Cash", "Check", or "Visa ending in 4242". */
function paidWith(paid: PaidPayment): string {
  if (paid.method === 'cash') return 'Cash';
  if (paid.method === 'check') return 'Check';
  const words = methodWords({ type: paid.method, brand: paid.brand, last4: paid.last4, savedAt: borrowedFrom(paid.locationId, paid.merchantLocationId) }).replace(/^the /, '');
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
  const bill = String(row.claim_key ?? '').match(/^recurring:([0-9a-f-]{36}):(\d{4}-\d{2}-\d{2})$/);
  return {
    on: asDay(row.paid_on)!, note: String(row.note), status: row.receipt_status as string | null,
    /**
     * The register's sale number, for a sale at the register. Cash and checks keep it behind "cash:".
     * An order from the members app has none: it never has a register discount, so nothing is looked up for it.
     */
    saleKey: paid.source === 'pos' && row.claim_key && !isAppSale(row.claim_key) ? String(row.claim_key).replace(/^cash:/, '') : null,
    /** The daily run's own bill, whose automatic receipts are sendLateReceipts' work. */
    billNumber: bill ? recurringInvoiceNumber(bill[1], bill[2]) : null,
    /** A family ordered this in the members app, to pick up at the school. */
    fromApp: isAppSale(row.claim_key),
    tuition: paid.source === 'recurring' || (allTuition && ((!!paid.periodOn && row.counted !== true) || (row.claim_key == null && paid.source === 'pos' && row.tuition_paid_once !== true))),
  };
}

/** "Ninja Night, Kim Sample", or "Payment" when nothing says what it was. */
const purposeOf = (lines: Array<{ description: string | null }>) => lines.map(line => line.description).filter(Boolean).join(', ').slice(0, 120) || 'Payment';

async function send(db: Queryable, followUp: FollowUpDeps, event: Partial<PaymentEvent> & Pick<PaymentEvent, 'outcome' | 'source' | 'amountCents' | 'on' | 'invoiceNumber' | 'receiptKey' | 'email'>, paid: PaidPayment): Promise<ReceiptStatus> {
  if (!event.email) return 'no_email';
  const { receipt } = await applyPaymentFollowUp(accountEmailDeps(followUp, db), {
    locationId: paid.locationId, memberId: paid.memberId, familyId: paid.familyId, transactionId: null, paidBy: paidWith(paid), statementName: borrowedFrom(paid.locationId, paid.merchantLocationId),
    purpose: purposeOf(paid.lines), ...event,
  });
  return emailAnswer(receipt);
}

/**
 * The one line more on the receipt of an order from the members app: where to pick it up. It is read
 * under the last item, so it is never taken for a price. No other receipt has it.
 */
export const pickupLine = (locationId: string) => `Pick up at ${schoolSender(locationId)?.name || 'your school'}. The Shop page in your app says when it is ready.`;

/** Every choice of a custom uniform or belt, so the family can check it. Nothing for any other item. */
const choicesOf = (order: CustomOrder | undefined) => (order
  ? [...order.details.map(detailText), `Please allow ${WAIT[order.product]}. ${NO_RETURNS}`] : undefined);

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/**
 * Every discount use of a sale that is not void, held ones too, so a receipt sent before the daily step
 * still has its lines. The same rows as discountLinesFor in shop-discount-store.ts, which cannot be
 * imported here: it imports pro-shop.ts, and that file reaches this one. Empty before migration 276.
 */
async function discountLinesOf(db: Queryable, saleKey: string): Promise<DiscountLine[]> {
  try {
    return (await db.query(
      `select stock_line, ref_id, description, item_name, variant, qty, list_cents, off_cents, paid_cents, rule_name, kind, reason, status
         from shop_discount_uses where sale_key = $1 and status <> 'void' order by stock_line`, [saleKey])).rows.map(row => ({
      stockLine: Number(row.stock_line), refId: String(row.ref_id || ''), description: String(row.description || ''), itemName: String(row.item_name), variant: String(row.variant || ''),
      qty: Number(row.qty), listCents: Number(row.list_cents), offCents: Number(row.off_cents), paidCents: Number(row.paid_cents),
      ruleName: String(row.rule_name), kind: String(row.kind), reason: row.reason ? String(row.reason) : null, status: String(row.status),
    }));
  } catch (err) {
    if ((err as { code?: string })?.code === '42P01') return [];
    throw err;
  }
}

type ListedItem = { description: string; qty: number; amountCents: number; details?: string[] };

/**
 * The item list of a sale with its discounts. A discounted line says what it was and what came off.
 * A line a discount made free is not in the ledger, so it is added back at $0.00 with its retail
 * price. A use is matched to its paid line by item, count and the amount paid, never by line number:
 * the ledger drops $0 lines and renumbers the rest. The amount keeps the note off a full price line
 * of the same item.
 */
export function withDiscounts(
  items: ListedItem[], paidLines: Array<{ refId: string | null; description: string | null; qty: number; amountCents: number }>, uses: DiscountLine[],
  choices: (refId: string) => string[] | undefined = () => undefined,
): ListedItem[] {
  if (!uses.length) return items;
  const out = items.map(item => ({ ...item }));
  const paidUses = uses.filter(one => one.paidCents > 0);
  const lineOf = matchPaidUses(paidLines, paidUses);
  for (const [index, use] of paidUses.entries()) {
    const at = lineOf[index];
    if (at < 0 || !out[at]) continue;
    out[at].details = [`Was ${dollars(use.listCents)}. ${use.ruleName} −${dollars(use.offCents)}.`, ...(out[at].details || [])];
  }
  for (const use of uses.filter(one => one.paidCents === 0)) {
    out.push({
      description: use.description || `${use.itemName}${use.variant ? ` · ${use.variant}` : ''}`, qty: use.qty, amountCents: 0,
      details: [`Retail price ${dollars(use.listCents)}. ${use.ruleName}.`, ...(choices(use.refId) || [])],
    });
  }
  return out;
}

type Told = {
  status: ReceiptStatus;
  /** Of several parents, the ones this did not reach. No screen says who, so the morning job looks after them. */
  missed: Array<{ email: string; firstName: string; status: ReceiptStatus }>;
  /** A sign-up email that one address has and another may not, after the last try. */
  task?: PaymentTask;
  /** The morning job writes the answer down itself, after its tasks. Until then the next morning looks at this payment again. */
  save?: () => Promise<unknown>;
};

const NOT_REACHED = new Set<ReceiptStatus>(['not_sent', 'no_email', 'bounced']);

/** To every parent who asked for tuition emails, or to whoever bought it. `back`: money went back, so whoever paid is always told, and so is every parent who asked. Each address has a key of its own, so trying again only reaches the ones who missed it. */
async function toEach(db: Queryable, paid: PaidPayment, tuition: boolean, back: boolean, one: (email: string | null, who: string) => Promise<ReceiptStatus>): Promise<Told> {
  const payer = !tuition || back ? await buyerEmail(db, paid) : null;
  if (!tuition && !back) return { status: await one(payer, ''), missed: [] };
  const asked = await receiptParents(db, paid.familyId, paid.payerGuardianId);
  const same = (email: string) => email.trim().toLowerCase() === payer?.trim().toLowerCase();
  if (payer && !asked.some(parent => same(parent.email))) asked.unshift({ email: payer, firstName: '' });
  if (!asked.length && back) return { status: await one(null, ''), missed: [] };
  const parents: Told['missed'] = [];
  for (const parent of asked) parents.push({ ...parent, status: await one(parent.email, `:${recipientKey(parent.email)}`) });
  if (parents.some(parent => parent.status === 'sending')) return { status: 'sending', missed: [] };
  const missed = parents.length > 1 ? parents.filter(parent => NOT_REACHED.has(parent.status)) : [];
  if (!missed.length) return { status: parents[0]?.status ?? 'not_asked', missed };
  return { status: missed.length < parents.length ? 'part_sent' : (missed.find(parent => parent.status === 'not_sent') || missed[0]).status, missed };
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
 * The page never waits long for the mail service. One it did not wait for is the morning job's too.
 */
export async function emailSaleReceipt(db: Queryable, followUp: FollowUpDeps | undefined, paymentRef: string | null, asked?: {
  /** Staff pressed Email receipt. It goes out again, to the address they typed or to whoever paid. */
  sendKey: string; email: string | null;
}, online = false): Promise<ReceiptStatus> {
  const how = { asked, online };
  const work = sendReceiptOf(db, followUp, paymentRef, how);
  // Staff who pressed Email receipt wait for the answer. Everybody else has paid, and goes on.
  const told = asked ? await work : await soonOr<Told | null>(work, null);
  if (told) return told.status;
  how.online = true;
  return 'sending';
}

async function sendReceiptOf(db: Queryable, followUp: FollowUpDeps | undefined, paymentRef: string | null, how: {
  asked?: { sendKey: string; email: string | null }; online?: boolean;
  /** The morning job. Nobody tries again after this, so what it could not send is written down. */
  last?: boolean;
}): Promise<Told> {
  const { asked } = how;
  const only = (answer: ReceiptStatus): Told => ({ status: answer, missed: [] });
  // The payment is not in the ledger yet. The morning job saves it, and then emails the receipt.
  if (!paymentRef) return only('not_sent');
  let status: ReceiptStatus = 'off';
  let missed: Told['missed'] = [];
  let task: PaymentTask | undefined;
  /** The morning job still has something to send for this payment. */
  let open = false;
  try {
    if (receiptEmailsSending(followUp)) {
      const paid = await loadPaidPayment(db, { paymentRef });
      if (!paid) return only('not_sent');
      const { on, note, tuition, billNumber, saleKey, fromApp, status: before } = await saleFacts(db, paid);
      // Money received earlier and written down today. The family got nothing new.
      if (!asked && paid.source === 'backfill') return only('not_asked');
      if (!asked && before === 'sent') return only('sent');
      // A sale saved without its items is one line: its note and everything paid.
      const bare = paid.lines.every(line => !line.description);
      const sum = (field: 'taxCents' | 'feeCents') => (bare ? 0 : paid.lines.reduce((total, line) => total + line[field], 0));
      const taken = (await loadMoneyTaken(db, [paymentRef])).get(paymentRef);
      const givenBackCents = taken ? taken.cents - taken.waitingCents : 0;
      // What a discount took off, and what it made free. Nothing for a sale with no discount on record.
      const uses = bare || !saleKey ? [] : await discountLinesOf(db, saleKey);
      const customs = bare ? new Map() : await loadCustoms(db, [...paid.lines.map(line => line.refId), ...uses.map(use => use.refId)]);
      const listed = paid.lines.map(line => ({ description: line.description || 'Item', qty: line.qty, amountCents: line.amountCents, details: choicesOf(customs.get(String(line.refId))) }));
      const items: ListedItem[] = bare ? [{ description: note || 'Payment', qty: 1, amountCents: paid.totalCents }]
        : withDiscounts(listed, paid.lines, uses, refId => choicesOf(customs.get(refId)));
      const last = fromApp ? items[items.length - 1] : undefined;
      if (last) last.details = [...(last.details || []), pickupLine(paid.locationId)];
      const receipt = {
        outcome: 'charged' as const, source: 'pos' as const, amountCents: paid.totalCents, on, invoiceNumber: receiptNumber(paid),
        items, taxCents: sum('taxCents'), feeCents: sum('feeCents'), givenBackCents,
      };
      const key = saleReceiptKey(paid);
      const allBack = givenBackCents > 0 && givenBackCents >= paid.totalCents;
      const plain = tuition || (asked && paid.source === 'event' && ['sent', 'before', 'off', 'not_asked'].includes(before!));
      const signup = plain ? null : await signupOfPayment(db, paid);
      const words = (to: string | null) => (signup ? { signup: signup.words(to) } : {});
      if (asked) {
        const email = asked.email || await buyerEmail(db, paid);
        status = await send(db, followUp!, { ...receipt, ...words(email), email, receiptKey: `sale-receipt:${paymentRef}:${asked.sendKey}` }, paid);
        if (status === 'sent') {
          await closeReceiptTasks(db, paid, email!);
          open = tuition && (before === null || before === 'part_sent');
          // This parent has it now. The morning job only writes to the others.
          if (open) await noteDeskCopy(db, paid, billNumber ? tuitionReceiptKey(billNumber, email!) : `${key}:${recipientKey(email!)}`);
        }
      } else if (allBack && !signup) status = 'not_asked'; // "Thank you for your payment" now would only confuse them.
      else if (signup) {
        // Another email told them that all of the money went back. They still have the spot, so this one is only about that.
        const told = await tellEach(signup.emails, email => send(db, followUp!, { ...receipt, ...words(email), ...(allBack || signup.noMoney(email) ? { amountCents: 0 } : {}), email, receiptKey: paidEmailKey(paid, email, signup.buyer) }, paid));
        status = told.status;
        // The family still has to be told the day and the time, so the morning job tries this one again too, also when only one address missed it.
        open = !how.last && told.missed.length > 0 && (status === 'sent' || (status === 'not_sent' && signup.noteIds.length > 0));
        if (how.last && status === 'sent' && told.missed.length) task = { key: `signup-email:${paymentRef}`, locationId: paid.locationId, memberId: paid.memberId, paymentRef, invoiceNumber: paid.invoiceNumber, ...signup.missedTask(told.to, told.missed) };
      } else ({ status, missed } = await toEach(db, paid, tuition, false, (email, who) => send(db, followUp!, { ...receipt, email, receiptKey: `${key}${who}` }, paid)));
      if (signup && status === 'sent' && !open) await signupTold(db, signup.noteIds);
    }
    const waits = open || (!how.last && (missed.length > 0 || (how.online === true && NOT_REACHED.has(status))));
    if (status !== 'sending' && !waits && (!asked || status === 'sent')) {
      const save = () => db.query(`update manual_payments set receipt_status = $2 where payment_ref = $1 and entry_type = 'payment' and receipt_status is distinct from 'sent'`, [paymentRef, status]);
      if (how.last) return { status, missed, task, save };
      await save();
    }
    return { status, missed };
  } catch (err) {
    return only(status === 'sent' ? status : failed('sale_receipt_failed', paymentRef, err));
  }
}

/** The desk emailed this payment's receipt to this address, so the tasks that asked for it are done. One about another parent stays. */
const closeReceiptTasks = (db: Queryable, paid: PaidPayment, email: string) => closePaymentTasks(
  // One from the monthly run knows the bill's number, which is how the payment's number starts.
  db, `(t.payment_ref = $1::uuid or (t.payment_ref is null and t.invoice_number <> '' and starts_with($3, t.invoice_number)))
    and t.idempotency_key like 'receipt-not-sent:%' and split_part(t.idempotency_key, ':', 3) in ('', $2)`, [paid.paymentRef, recipientKey(email), paid.invoiceNumber || '']);

/** So the automatic receipt with this key is not sent as well. The message list leaves it out: the copy has a line of its own. */
const noteDeskCopy = (db: Queryable, paid: PaidPayment, key: string) => db.query(
  `insert into transactional_messages (kind, channel, idempotency_key, location_id, invoice_number, status, reason)
   values ('receipt', 'email', $1, $2, $3, 'sent', 'desk_copy') on conflict (kind, idempotency_key, status) do nothing`, [key, paid.locationId, receiptNumber(paid)]);

/** What happened to the receipt of a payment that was already saved, for a desk that lost the first answer. */
export async function savedReceipt(db: Queryable, paymentRef: string | null): Promise<ReceiptStatus | null> {
  if (!paymentRef) return null;
  const status = (await db.query(`select receipt_status from manual_payments where payment_ref = $1 and entry_type = 'payment' limit 1`, [paymentRef])).rows[0]?.receipt_status;
  return status && status !== 'before' ? status as ReceiptStatus : null;
}

/** The same for a refund that was already saved. While its email is still on the way, or waits for the morning job, it says 'sending'. */
export async function savedRefundReceipt(db: Pick<Queryable, 'query'>, claimKey: string): Promise<ReceiptStatus> {
  const status = (await db.query(`select receipt_status from manual_payments where claim_key = $1 and entry_type in ('refund', 'void') limit 1`, [claimKey])).rows[0]?.receipt_status;
  return status === 'before' ? 'off' : status as ReceiptStatus ?? 'sending';
}

/** What a refund was for: only the parts that went back, so nobody reads the name of a child whose money stayed. */
async function wentBack(db: Queryable, paid: PaidPayment, back: MoneyBack): Promise<string> {
  if (back.amountCents >= paid.totalCents) return purposeOf(paid.lines);
  const rows = (await db.query(
    `select description from manual_payments where claim_key = $1 and refund_of = $2::uuid and entry_type in ('refund', 'void') order by line_no`, [back.claimKey, paid.paymentRef])).rows;
  // Not saved in the history yet: the morning job does that. The request that sent the money knows the parts too.
  const parts = rows.length ? rows : (await db.query(
    `select part->>'description' as description from billing_gateway_claims c, jsonb_array_elements(c.detail->'lines') part where c.idempotency_key = $1`, [back.claimKey])).rows;
  return purposeOf(parts.length ? parts as Array<{ description: string | null }> : paid.lines);
}

type MoneyBack = { kind: 'refund' | 'void'; amountCents: number; on: string; invoiceNumber: string | null; claimKey: string };

/** Email that money went back. Always, for tuition too. */
export async function emailRefundReceipt(db: Queryable, followUp: FollowUpDeps | undefined, paid: PaidPayment, back: MoneyBack): Promise<ReceiptStatus> {
  return (await sendRefundOf(db, followUp, paid, back, false)).status;
}

async function sendRefundOf(db: Queryable, followUp: FollowUpDeps | undefined, paid: PaidPayment, back: MoneyBack, last: boolean): Promise<Told> {
  let status: ReceiptStatus = 'off';
  let missed: Told['missed'] = [];
  try {
    if (receiptEmailsSending(followUp)) {
      const { tuition } = await saleFacts(db, paid);
      const purpose = await wentBack(db, paid, back);
      ({ status, missed } = await toEach(db, paid, tuition, true, (email, who) => send(db, followUp!, {
        outcome: back.kind === 'void' ? 'voided' : 'refunded', source: back.kind, amountCents: back.amountCents, on: back.on,
        invoiceNumber: back.invoiceNumber || receiptNumber(paid), email, receiptKey: `${back.claimKey}${who}`, purpose,
      }, paid)));
    }
    // Left empty when a parent missed it, so the morning job tries once more.
    if (status !== 'sending' && (last || !missed.length)) {
      const save = () => db.query(`update manual_payments set receipt_status = $2 where claim_key = $1 and entry_type in ('refund', 'void') and receipt_status is distinct from 'sent'`, [back.claimKey, status]);
      if (last) return { status, missed, save };
      await save();
    }
    return { status, missed };
  } catch (err) {
    return { status: status === 'sent' ? status : failed('refund_receipt_failed', back.claimKey, err), missed: [] };
  }
}

/**
 * Receipts for payments and refunds that were saved with nobody at the desk: Authorize.net confirmed one
 * later, a person settled it, the page closed, an online receipt did not go out, or one of two
 * parents missed a tuition receipt. The morning job calls this. It never looks further back than a
 * week. A receipt whose request stopped half way is sent here too, once. When it cannot reach the
 * family, or cannot tell, the desk gets a note, and one for each parent who missed a tuition receipt.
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
  const until = Date.now() + LATE_MS;
  for (const row of rows) {
    if (Date.now() > until) break;
    const refund = row.entry_type !== 'payment';
    const paid = await loadPaidPayment(db, { paymentRef: String(refund ? row.refund_of : row.ref) });
    if (!paid) continue;
    const { status, missed, task, save } = refund
      ? await sendRefundOf(db, followUp, paid, {
        kind: row.entry_type as 'refund' | 'void', amountCents: Number(row.cents), on: asDay(row.paid_on)!, invoiceNumber: row.invoice_number as string | null, claimKey: String(row.claim_key),
      }, true)
      : await sendReceiptOf(db, followUp, paid.paymentRef, { last: true });
    if (status === 'sent') sent += 1;
    if (task) await addPaymentTask(db, task);
    for (const parent of missed) {
      await addPaymentTask(db, missedReceiptTask({
        ref: String(row.ref), locationId: paid.locationId, memberId: paid.memberId, paymentRef: paid.paymentRef, invoiceNumber: paid.invoiceNumber,
        cents: Number(row.cents), on: asDay(row.paid_on)!, refund,
      }, parent, parent.status === 'bounced' ? null : 'The email may not have gone out.'));
    }
    if (!missed.length && NOT_REACHED.has(status)) await addPaymentTask(db, {
      key: `receipt-not-sent:${row.ref}`, locationId: paid.locationId, memberId: paid.memberId, paymentRef: paid.paymentRef, invoiceNumber: paid.invoiceNumber,
      title: refund ? 'A refund receipt could not be emailed' : 'A receipt could not be emailed',
      body: `$${(Number(row.cents) / 100).toFixed(2)} on ${asDay(row.paid_on)}. ${status === 'not_sent' ? 'The email may not have gone out. To send the receipt, find the payment in Billing, Transactions and press Email receipt.'
        : `${status === 'bounced' ? 'The email on file does not work.' : 'There is no email on file.'} Ask the family for an email that works. Then ${NEW_EMAIL_WORDS}`}`,
    });
    if (status === 'sent') await closePaymentTasks(db, 'starts_with(t.idempotency_key, $1)', [`receipt-not-sent:${row.ref}`]);
    // Last: a job that stops before this looks at the payment again, and no task or email is made twice.
    await save?.();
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
