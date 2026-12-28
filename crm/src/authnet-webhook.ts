/**
 * Inbound Authorize.net notices: POST /v1/webhooks/authnet
 *
 * A notice says what happened to a transaction after the CRM last heard. It is matched by
 * transaction id to the payments ledger, then the daily billing items, then the claims.
 *
 *   - A charge, refund, or void the CRM sent and never got an answer for is settled.
 *   - Our own refunds and voids are expected, so nothing happens.
 *   - A refund of ours that is held for review keeps its number, also when its answer was lost.
 *   - A refund of ours held for review there is finished when it is approved. When it is
 *     declined or canceled the amount can go back again, and staff get a note.
 *   - A refund staff said was not sent, and that Authorize.net has after all, is saved once, with
 *     a staff note.
 *   - A void made in Authorize.net is saved in the ledger, because the family was not charged,
 *     with a staff note.
 *   - A refund made or canceled there, or a payment held or declined after approval, becomes a
 *     staff note.
 *     It never starts a retry and never writes to the family.
 *
 * Off (404) until AUTHORIZENET_WEBHOOK_SIGNATURE_KEY is set. The X-ANET-Signature HMAC over
 * the exact raw body is checked before anything is read or written. A notice counts as handled
 * only once processed_at is set, in the same transaction as what it changed, so one that failed
 * halfway is done again when Authorize.net sends it again. Nothing here calls the network.
 *
 * Returned bank payments and card disputes do not come as notices. payment-returns.ts reads
 * them from the settled batches.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { merchantEnvSuffix } from './authorize.ts';
import { MERCHANT_ACCOUNTS } from './billing.ts';
import { reopenReturnedBill } from './billing-items.ts';
import { gatewayInvoiceNumber, recurringInvoiceNumber, shareInvoiceNumber } from './billing-plan.ts';
import { saveShareCharged, saveTuitionCharged, settleAppOrder } from './charges-to-check.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { settleEventOrder } from './event-orders.ts';
import { settleCampOrder } from './gn-orders.ts';
import { settlePartyOrder } from './party-orders.ts';
import { tellRefundFailed } from './event-money-notes.ts';
import { DENIED_REFUND, finishRefund, loadPaidPayment, lockPayment, saveOutsideMoneyBack, takeFoundRefund, UNCLEAR_REFUND, type PaidPayment, type RefundClaim } from './money-back.ts';
import type { Queryable } from './payment-link.ts';
import { addPaymentTask } from './payment-tasks.ts';
import { CLAIM_COLUMNS, DAILY_BILL_SELECT, paymentFromClaim, recordGatewayPayment, SHARE_BILL_SELECT } from './payments-ledger.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { finishPaidSaleIn } from './shop-sales.ts';
import { reopenStoppedShare } from './split-shares.ts';

/** Lower-cased header name Authorize.net signs the body with. */
export const WEBHOOK_SIGNATURE_HEADER = 'x-anet-signature';

/**
 * Env this endpoint reads. The key alone turns the route on.
 *
 * Mike runs SIX Authorize.net accounts, each with its OWN webhook Signature Key.
 * All six may deliver to the same endpoint, so a per-account key may be set,
 * suffixed by `merchantEnvSuffix(accountId)`, e.g.
 * `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__WAUNAKEE`,
 * `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__GONINJA_WAUNAKEE`,
 * `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__GONINJA_VERONA`. The unsuffixed global
 * stays the single-account default (and every existing test's key).
 */
export type WebhookEnv = {
  AUTHORIZENET_WEBHOOK_SIGNATURE_KEY?: string;
  [key: `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__${string}`]: string | undefined;
};

/**
 * The webhook signature keys to verify an inbound delivery against. When the path
 * names a merchant account (`/v1/webhooks/authnet/<account>`), only that account's
 * key plus the global are tried; otherwise every configured per-account key plus
 * the global is tried, so a signature from any of the six accounts is accepted.
 * Empty => the route is off (404), exactly as before when no key was set.
 */
export function webhookSignatureKeys(env: WebhookEnv, accountId?: string): string[] {
  const bag = env as Record<string, string | undefined>;
  const keys: string[] = [];
  const add = (v?: string) => { if (v && v.trim()) keys.push(v.trim()); };
  if (accountId) {
    add(bag[`AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__${merchantEnvSuffix(accountId)}`]);
  } else {
    for (const acct of MERCHANT_ACCOUNTS) add(bag[`AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__${merchantEnvSuffix(acct)}`]);
  }
  add(bag.AUTHORIZENET_WEBHOOK_SIGNATURE_KEY);
  return [...new Set(keys)];
}

/** Money was taken. */
const SETTLE_EVENTS = new Set<string>([
  'net.authorize.payment.authcapture.created',
  'net.authorize.payment.priorAuthCapture.created',
  'net.authorize.payment.capture.created',
]);

/** Money that was taken went back. */
const REVERSAL_EVENTS = new Set<string>([
  'net.authorize.payment.refund.created',
  'net.authorize.payment.void.created',
]);

/** Waiting for a person in Authorize.net to approve or decline it. */
const HELD_EVENT = 'net.authorize.payment.fraud.held';

/** An approved payment was stopped afterwards, or is waiting for a person in Authorize.net. */
const AFTER_FAIL_EVENTS = new Set<string>([
  HELD_EVENT,
  'net.authorize.payment.fraud.declined',
  'net.authorize.payment.returned',
]);

/** A person there approved something that was held. Only a refund of ours was waiting for it. */
const APPROVED_EVENT = 'net.authorize.payment.fraud.approved';

export type WebhookEventClass = 'settle' | 'reversal' | 'after_fail' | 'unknown';

/** Classify an Authorize.net eventType into the reconciliation effect it drives. */
export function classifyEvent(eventType: string): WebhookEventClass {
  if (SETTLE_EVENTS.has(eventType)) return 'settle';
  if (REVERSAL_EVENTS.has(eventType)) return 'reversal';
  if (AFTER_FAIL_EVENTS.has(eventType)) return 'after_fail';
  return 'unknown';
}

/**
 * Constant-time, case-insensitive hex equality. Both sides are lower-cased first
 * (the Authorize.net spec is uppercase, our digest is lowercase), then compared
 * with `timingSafeEqual`. A length mismatch short-circuits — a SHA-512 hex digest
 * is always 128 chars, so the only thing a length check can leak is that the
 * header was the wrong shape.
 */
function hexEqualConstantTime(a: string, b: string): boolean {
  const left = Buffer.from(a.toLowerCase(), 'utf8');
  const right = Buffer.from(b.toLowerCase(), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Verify the `X-ANET-Signature` header against the raw body.
 *
 * Tolerates the `sha512=` prefix (any case) and either hex case. Returns false —
 * never throws — on a missing key, missing header, or any mismatch, so the caller
 * treats "unverifiable" and "wrong" identically. The compare is constant-time so a
 * caller cannot time its way to the expected digest.
 */
export function verifyWebhookSignature(
  rawBody: string,
  header: string | null | undefined,
  signatureKey: string | null | undefined,
): boolean {
  if (!signatureKey) return false;
  if (!header) return false;
  const provided = header.replace(/^sha512=/i, '').trim();
  if (!provided) return false;
  const expected = createHmac('sha512', signatureKey).update(rawBody, 'utf8').digest('hex');
  return hexEqualConstantTime(provided, expected);
}

/** The parsed Authorize.net webhook envelope — only the fields we reconcile on. */
export type ParsedWebhookEvent = {
  notificationId: string;
  eventType: string;
  payload: Record<string, unknown>;
  /** The Authorize.net transaction id (`payload.id` when it is a transaction). */
  transId: string | null;
};

/**
 * Parse the raw body into the webhook envelope. Pulls `notificationId`,
 * `eventType`, and the transaction id from `payload.id` (when
 * `payload.entityName === 'transaction'`). Throws `CrmError(400, 'bad_webhook')`
 * on malformed JSON or a missing notificationId/eventType — never leaks the body.
 */
export function parseWebhookEvent(rawBody: string): ParsedWebhookEvent {
  let data: unknown;
  try {
    data = JSON.parse(rawBody);
  } catch {
    throw new CrmError(400, 'bad_webhook', 'Webhook body is not JSON.');
  }
  if (!data || typeof data !== 'object') {
    throw new CrmError(400, 'bad_webhook', 'Webhook body is not an object.');
  }
  const obj = data as Record<string, unknown>;
  const notificationId = typeof obj.notificationId === 'string' ? obj.notificationId : '';
  const eventType = typeof obj.eventType === 'string' ? obj.eventType : '';
  if (!notificationId || !eventType) {
    throw new CrmError(400, 'bad_webhook', 'Webhook is missing notificationId or eventType.');
  }
  const payload = obj.payload && typeof obj.payload === 'object'
    ? (obj.payload as Record<string, unknown>)
    : {};
  let transId: string | null = null;
  if (payload.id != null && payload.id !== '') {
    // Authorize.net stamps entityName === 'transaction' on the payment events we
    // reconcile; be tolerant and still take payload.id when entityName is absent.
    if (payload.entityName == null || payload.entityName === 'transaction') {
      transId = String(payload.id);
    }
  }
  return { notificationId, eventType, payload, transId };
}

/** Keep the notice before working on it, so one that fails halfway is not lost. */
async function storeWebhookEvent(client: Queryable, event: ParsedWebhookEvent): Promise<void> {
  await client.query(
    `insert into billing_webhook_events (notification_id, event_type, trans_id, payload, received_at)
     values ($1, $2, $3, $4::jsonb, now())
     on conflict (notification_id) do nothing`,
    [event.notificationId, event.eventType, event.transId, JSON.stringify(event.payload)],
  );
}

export type WebhookEffect =
  /** The CRM already has this charge. */
  | 'confirmed'
  /** The CRM sent this and never got an answer. Now it has one. */
  | 'settled'
  /** A refund or void the CRM made. */
  | 'our_own'
  | 'void_saved'
  | 'staff_note'
  | 'unmatched'
  | 'ignored_unknown';

type Match = {
  locationId: string; memberId: string | null; paymentRef: string | null; invoiceNumber: string; amountCents: number;
};

const text = (value: unknown) => (value == null ? '' : String(value));

const matchOf = (paid: PaidPayment): Match => ({
  locationId: paid.locationId, memberId: paid.memberId, paymentRef: paid.paymentRef, invoiceNumber: paid.invoiceNumber || '', amountCents: paid.totalCents,
});

/** The payment a notice is about: the ledger, then a daily billing item, then a claim. */
async function findPayment(client: Queryable, transId: string): Promise<Match | null> {
  const paid = await loadPaidPayment(client, { transactionId: transId });
  if (paid) return matchOf(paid);
  const item = (await client.query(
    `select i.schedule_id, to_char(i.bill_date, 'YYYY-MM-DD') as bill_date, i.location_id, i.total_cents,
            (select mm.member_id from membership_members mm where mm.membership_id = i.membership_id order by mm.member_id limit 1) as member_id
       from recurring_billing_items i where i.gateway_transaction_id = $1 limit 1`, [transId])).rows[0];
  if (item) {
    return {
      locationId: text(item.location_id), memberId: item.member_id == null ? null : text(item.member_id), paymentRef: null,
      invoiceNumber: recurringInvoiceNumber(text(item.schedule_id), text(item.bill_date)), amountCents: Number(item.total_cents) || 0,
    };
  }
  const share = (await client.query(`${SHARE_BILL_SELECT} where x.gateway_transaction_id = $1 limit 1`, [transId])).rows[0];
  if (share) {
    return {
      locationId: text(share.location_id), memberId: share.member_id == null ? null : text(share.member_id), paymentRef: null,
      invoiceNumber: shareInvoiceNumber(text(share.schedule_id), text(share.bill_date), Number(share.slot) as 1 | 2), amountCents: Number(share.total_cents) || 0,
    };
  }
  const claim = (await client.query(
    `select c.location_id, c.invoice_number, c.amount_cents, m.id as member_id
       from billing_gateway_claims c left join members m on m.id::text = c.detail->>'memberId'
      where c.kind = 'charge' and c.gateway_trans_id = $1 limit 1`, [transId])).rows[0];
  return claim
    ? { locationId: text(claim.location_id), memberId: claim.member_id == null ? null : text(claim.member_id), paymentRef: null, invoiceNumber: text(claim.invoice_number), amountCents: Number(claim.amount_cents) || 0 }
    : null;
}

/** What the notice says about itself. The amount is in dollars. */
function facts(event: ParsedWebhookEvent) {
  const amount = Number(event.payload.authAmount);
  return {
    // Refunds are sent with their number as refId too, which a notice calls merchantReferenceId.
    invoiceNumber: text(event.payload.invoiceNumber || event.payload.merchantReferenceId).trim(),
    amountCents: Number.isFinite(amount) ? Math.round(amount * 100) : null,
    approved: text(event.payload.responseCode) === '1',
  };
}

/** A register or one-off charge whose answer was lost. */
async function settleCharge(client: Sql, event: ParsedWebhookEvent): Promise<boolean> {
  const { invoiceNumber, amountCents, approved } = facts(event);
  if (!approved || !invoiceNumber || amountCents == null) return false;
  const rows = (await client.query(
    `select ${CLAIM_COLUMNS} from billing_gateway_claims c
      where c.kind = 'charge' and c.invoice_number = $1 and c.amount_cents = $2
        -- A party or camp payment, and an order from the members app, has a number of its own for each try. So one that
        -- was saved as not charged, by a person or by an answer, and is approved after all, is that payment and still
        -- needs its party, its spots, or its place on Orders.
        and (c.status = 'pending' or c.staff_reason = 'unconfirmed'
          or (c.status = 'declined' and (c.idempotency_key like 'party:%' or c.idempotency_key like 'camp:%' or c.idempotency_key like 'app:%')))`,
    [invoiceNumber, amountCents])).rows;
  if (rows.length !== 1) return false;
  const saidNo = (await client.query(`select c.status = 'declined' and c.staff_reason is distinct from 'unconfirmed' as no from billing_gateway_claims c where c.idempotency_key = $1`, [rows[0].idempotency_key])).rows[0]?.no === true;
  const saved = await recordGatewayPayment(client, { ...paymentFromClaim(rows[0]), transactionId: event.transId });
  if (!saved.recorded) throw new Error('charge notice was not saved');
  await client.query(
    `update billing_gateway_claims set status = 'approved', gateway_trans_id = $2, needs_staff = false, staff_reason = null, updated_at = now()
      where idempotency_key = $1`, [rows[0].idempotency_key, event.transId]);
  // Paid for an event, a party, or a camp: they go on the roster, or the party is booked, in the same transaction.
  await settleEventOrder(client, String(rows[0].idempotency_key), { charged: true, transactionId: event.transId });
  await settlePartyOrder(client, String(rows[0].idempotency_key), { charged: true, transactionId: event.transId });
  await settleCampOrder(client, String(rows[0].idempotency_key), { charged: true, transactionId: event.transId });
  await landAppOrder(client, rows[0], { saidNo, paymentRef: saved.paymentRef ?? null });
  return true;
}

/**
 * Paid in the members app: the pieces go on Orders in the same transaction, so a paid order is never on no
 * staff list. A sale somebody removed from Sales to finish, or wrote down as not charged, told the family
 * "not charged", and they may have paid again. That one also gets a note for a person. Nothing for any other charge.
 */
async function landAppOrder(client: Sql, claim: Record<string, unknown>, was: { saidNo: boolean; paymentRef: string | null }): Promise<void> {
  const key = String(claim.idempotency_key);
  if (!key.startsWith('app:')) return;
  const sale = (await client.query(`select status, buyer_name, actor_email from pro_shop_sale_stock where sale_key = $1`, [key])).rows[0];
  const toldNo = was.saidNo || sale?.status === 'dropped';
  await settleAppOrder(client, key, { charged: true });
  // A stock problem never stops the payment from being saved. The daily job tries again, and Sales to finish shows it meanwhile.
  let onOrders = false;
  await client.query('savepoint app_order_lands');
  try {
    await finishPaidSaleIn(client, key, sale?.actor_email == null ? null : String(sale.actor_email));
    onOrders = true;
    await client.query('release savepoint app_order_lands');
  } catch (err) {
    await client.query('rollback to savepoint app_order_lands');
    console.error(JSON.stringify({ event: 'app_order_not_queued', saleKey: key, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
  if (!toldNo) return;
  const memberId = (claim.detail as { memberId?: string | null } | null)?.memberId ?? null;
  await addPaymentTask(client, {
    key: `app-order-charged-after-all:${key}`, locationId: String(claim.location_id), memberId, paymentRef: was.paymentRef, invoiceNumber: text(claim.invoice_number),
    title: 'An app order was charged after all',
    body: `${text(sale?.buyer_name) || 'A family'} ordered in the app and paid ${dollars(Number(claim.amount_cents) || 0)}. It was written down as not charged, and the bank says it went through. `
      + `${onOrders ? 'The order is on Pro Shop, Orders now.' : 'The order waits under Pro Shop, Sales to finish.'} Check whether the family paid for the same thing twice, and refund one if they did.`,
  });
}

/** A daily tuition charge whose answer was lost, or that the run is still waiting for. */
async function settleTuition(client: Sql, event: ParsedWebhookEvent, on: string): Promise<boolean> {
  const { invoiceNumber, amountCents, approved } = facts(event);
  if (!approved || !event.transId || !invoiceNumber || amountCents == null) return false;
  const rows = (await client.query(
    `${DAILY_BILL_SELECT} where i.live_claim and i.status in ('planned', 'error', 'unconfirmed') and i.total_cents = $1
      order by i.id for update of i`, [amountCents])).rows
    .filter(row => gatewayInvoiceNumber(recurringInvoiceNumber(text(row.schedule_id), text(row.bill_date)), Number(row.attempt_count) || 1) === invoiceNumber);
  if (rows.length !== 1) return false;
  await saveTuitionCharged(client, rows[0], event.transId, 'authorize.net', on);
  return true;
}

/** The same for one payer's share of a split bill. */
async function settleShare(client: Sql, event: ParsedWebhookEvent): Promise<boolean> {
  const { invoiceNumber, amountCents, approved } = facts(event);
  if (!approved || !event.transId || !/^[st]/.test(invoiceNumber) || amountCents == null) return false;
  const rows = (await client.query(
    `${SHARE_BILL_SELECT} where x.status in ('planned', 'error', 'unconfirmed') and x.total_cents = $1 order by x.id`, [amountCents])).rows
    .filter(row => gatewayInvoiceNumber(shareInvoiceNumber(text(row.schedule_id), text(row.bill_date), Number(row.slot) as 1 | 2), Number(row.attempt_count) || 1) === invoiceNumber);
  return rows.length === 1 && saveShareCharged(client, text(rows[0].id), event.transId, 'authorize.net');
}

/** The payment behind a refund the CRM made, from the refund's own transaction id. */
async function refundedPayment(client: Queryable, transId: string): Promise<{ paid: PaidPayment; amountCents: number } | null> {
  const row = (await client.query(
    `select refund_of::text as payment_ref, -sum(total_cents)::int as cents from manual_payments
      where gateway_trans_id = $1 and entry_type = 'refund' group by refund_of
      union all
     select detail->>'refundOf', amount_cents from billing_gateway_claims
      where gateway_trans_id = $1 and kind = 'refund' and status = 'approved' and detail ? 'refundOf'
      limit 1`, [transId])).rows[0];
  const paid = row ? await loadPaidPayment(client, { paymentRef: text(row.payment_ref) }) : null;
  return paid ? { paid, amountCents: Number(row.cents) } : null;
}

/** A refund of ours that Authorize.net is holding, or the CRM has not heard the end of, by its own transaction id. */
async function heldRefund(client: Sql, event: ParsedWebhookEvent, on: string): Promise<WebhookEffect | null> {
  const find = async () => (await client.query(
    `select c.idempotency_key, c.kind, c.invoice_number, c.detail, c.location_id, c.amount_cents from billing_gateway_claims c
      where ${UNCLEAR_REFUND} and c.kind = 'refund' and c.gateway_trans_id = $1 limit 1`, [event.transId])).rows[0];
  const seen = await find();
  if (!seen) return null;
  // Staff may be answering it at this moment, or taking that person off an event.
  await lockPayment(client, (seen as unknown as RefundClaim).detail.refundOf);
  const claim = await find();
  if (!claim) return 'our_own';
  if (event.eventType === APPROVED_EVENT && facts(event).approved) {
    await finishRefund(client, claim as unknown as RefundClaim, { transactionId: event.transId, on });
    return 'settled';
  }
  if (event.eventType !== 'net.authorize.payment.fraud.declined' && event.eventType !== 'net.authorize.payment.void.created') return 'our_own';
  await client.query(
    `update billing_gateway_claims set status = 'declined', needs_staff = false, staff_reason = 'refused', updated_at = now()
      where idempotency_key = $1 and status <> 'approved'`,
    [claim.idempotency_key]);
  const detail = (claim as unknown as RefundClaim).detail;
  // Whoever is off an event gets a note of their own, which closes when they are refunded. One is enough when it was all for them.
  const told = await tellRefundFailed(client, text(claim.idempotency_key), `(transaction ${event.transId}) was held for review in Authorize.net and then declined or canceled`);
  if (told.whole) return 'staff_note';
  const paid = await loadPaidPayment(client, { paymentRef: detail.refundOf });
  await addPaymentTask(client, {
    key: `notice:${event.eventType}:${event.transId}`, locationId: text(claim.location_id), memberId: detail.memberId, paymentRef: detail.refundOf,
    invoiceNumber: paid?.invoiceNumber, title: 'A refund was declined in Authorize.net',
    body: `The ${dollars(Number(claim.amount_cents))} refund (transaction ${event.transId}) was held for review there and then declined or canceled, so the family did not get the money. It can be refunded again.`,
  });
  return 'staff_note';
}

/** A refund or void the CRM sent, from its notice of being made or held. A void keeps the payment's transaction id. A refund has its own. */
async function ourRefund(client: Sql, event: ParsedWebhookEvent, on: string): Promise<'our_own' | 'settled' | null> {
  const isVoid = event.eventType === 'net.authorize.payment.void.created';
  const { invoiceNumber, amountCents, approved } = facts(event);
  const sent = (await client.query(
    `select c.idempotency_key, c.kind, c.invoice_number, c.detail, c.status from billing_gateway_claims c
      where c.kind = $1 and c.status = 'approved' and (c.gateway_trans_id = $2 or ($1 = 'void' and c.ref_trans_id = $2)) limit 1`,
    [isVoid ? 'void' : 'refund', event.transId])).rows[0];
  if (sent) return 'our_own';
  const waiting = (await client.query(
    `select c.idempotency_key, c.kind, c.invoice_number, c.detail from billing_gateway_claims c
      where ((${UNCLEAR_REFUND}) or (${DENIED_REFUND})) and c.kind = $1
        and case when $1 = 'void' then c.ref_trans_id = $2 else c.invoice_number = $3 and c.amount_cents = $4 end`,
    [isVoid ? 'void' : 'refund', event.transId, invoiceNumber, amountCents])).rows;
  if (waiting.length !== 1) return null;
  const claim = waiting[0] as unknown as RefundClaim;
  if (isVoid) {
    await finishRefund(client, claim, { transactionId: event.transId, on });
    return 'settled';
  }
  const paid = await loadPaidPayment(client, { paymentRef: claim.detail.refundOf });
  // Held for review, or a bank refund, which is reviewed after it is created. Its number is kept and nothing is saved as given back yet.
  const held = event.eventType === HELD_EVENT || !approved || paid?.method === 'bank';
  if (event.eventType !== HELD_EVENT && !approved && text(event.payload.responseCode) !== '4') return 'our_own';
  await takeFoundRefund(client, claim, { transactionId: event.transId!, on, held });
  return held ? 'our_own' : 'settled';
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** Runs inside the notice's transaction. */
export async function reconcileWebhookEvent(client: Sql, event: ParsedWebhookEvent, on: string): Promise<WebhookEffect> {
  const cls = classifyEvent(event.eventType);
  if (event.transId) {
    const held = await heldRefund(client, event, on);
    if (held) return held;
  }
  if (cls === 'unknown') return 'ignored_unknown';
  if (!event.transId) return 'unmatched';
  const task = async (match: Match, title: string, body: string) => {
    await addPaymentTask(client, {
      key: `notice:${event.eventType}:${event.transId}`, locationId: match.locationId, memberId: match.memberId,
      paymentRef: match.paymentRef, invoiceNumber: match.invoiceNumber, title, body,
    });
    return 'staff_note' as const;
  };

  if (cls === 'settle') {
    if (await findPayment(client, event.transId)) return 'confirmed';
    return await settleCharge(client, event) || await settleTuition(client, event, on) || await settleShare(client, event) ? 'settled' : 'unmatched';
  }

  if (cls === 'reversal') {
    const ours = await ourRefund(client, event, on);
    if (ours) return ours;
    if (event.eventType === 'net.authorize.payment.void.created') {
      const voided = (match: Match) => task(match, 'A payment was voided in Authorize.net',
        `${dollars(match.amountCents)} (transaction ${event.transId}) was voided there, so the money was not taken. Check whether it is still owed.`);
      const paid = await loadPaidPayment(client, { transactionId: event.transId });
      if (paid) {
        const saved = await saveOutsideMoneyBack(client, paid, {
          claimKey: `outside-void:${event.transId}`, type: 'void', transactionId: event.transId, on, reason: 'Voided in Authorize.net',
        });
        if (!saved) return 'confirmed';
        await voided(matchOf(paid));
        return 'void_saved';
      }
      // The refund stays in the ledger: a person decides how the family gets the money.
      const refund = await refundedPayment(client, event.transId);
      if (refund) {
        return task(matchOf(refund.paid), 'A refund was canceled in Authorize.net',
          `The ${dollars(refund.amountCents)} refund (transaction ${event.transId}) was canceled there, so the family did not get the money. The payment history still shows it as given back. Refund it in Authorize.net, or pay the family another way.`);
      }
      const match = await findPayment(client, event.transId);
      return match ? voided(match) : 'unmatched';
    }
    // A refund notice has only the refund's own number. The invoice may point at the payment.
    const { invoiceNumber, amountCents, approved } = facts(event);
    if (!approved) return 'unmatched';
    const original = invoiceNumber
      ? (await client.query(
        `select distinct gateway_trans_id from manual_payments where invoice_number = $1 and entry_type = 'payment' and gateway_trans_id is not null`, [invoiceNumber])).rows
      : [];
    const match = original.length === 1 ? await findPayment(client, text(original[0].gateway_trans_id)) : null;
    if (!match) return 'unmatched';
    return task(match, 'A refund was made in Authorize.net',
      `${amountCents == null ? 'A refund' : `A ${dollars(amountCents)} refund`} (transaction ${event.transId}) was made there, not in the CRM. The payment history shows it after the next daily check for returned payments, if that check is on.`);
  }

  // A refund of ours that is held, and whose answer was lost, so its number is new here.
  const ours = event.eventType === HELD_EVENT ? await ourRefund(client, event, on) : null;
  if (ours) return ours;
  const match = await findPayment(client, event.transId);
  if (!match) {
    const refund = event.eventType === 'net.authorize.payment.fraud.declined' ? await refundedPayment(client, event.transId) : null;
    return refund
      ? task(matchOf(refund.paid), 'A refund was declined in Authorize.net',
        `The ${dollars(refund.amountCents)} refund (transaction ${event.transId}) was declined there, so the family did not get the money. The payment history still shows it as given back. Refund it in Authorize.net, or pay the family another way.`)
      : 'unmatched';
  }
  const held = event.eventType === HELD_EVENT;
  if (!held && !(await reopenReturnedBill(client, event.transId))) await reopenStoppedShare(client, event.transId);
  return task(match,
    held ? 'A payment is on hold in Authorize.net' : 'An approved payment was stopped',
    held
      ? `${dollars(match.amountCents)} (transaction ${event.transId}) is waiting for someone to approve or decline it in Authorize.net.`
      : `${dollars(match.amountCents)} (transaction ${event.transId}) was approved and then stopped. The money may not arrive. Look it up in Authorize.net before asking the family to pay again.`);
}

/** True when the request targets the inbound Authorize.net webhook route. */
export function isAuthnetWebhookPath(method: string, parts: string[]): boolean {
  // `/v1/webhooks/authnet` (shared endpoint, multi-key verify) or
  // `/v1/webhooks/authnet/<account>` (one account registers its own endpoint).
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'webhooks' && parts[2] === 'authnet'
    && (parts.length === 3 || parts.length === 4);
}

export type WebhookResponse = { status: number; body: unknown };

export async function handleAuthnetWebhook(input: {
  method: string;
  parts: string[];
  rawBody: string;
  signature: string | null | undefined;
  env: WebhookEnv;
  pool: SqlPool;
  now?: Date;
}): Promise<WebhookResponse | null> {
  if (!isAuthnetWebhookPath(input.method, input.parts)) return null;

  // Optional `/v1/webhooks/authnet/<account>` names which of the six merchant
  // accounts delivered this. Absent → verify against every configured key.
  const account = input.parts.length === 4 && input.parts[3] ? input.parts[3] : undefined;
  const keys = webhookSignatureKeys(input.env, account);
  if (keys.length === 0) {
    // Not configured → the route does not exist as far as the outside world knows.
    return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
  }

  // Constant-time signature check over the RAW body, before parsing or any write.
  // A delivery from any of the configured accounts verifies; none → 401.
  if (!keys.some(key => verifyWebhookSignature(input.rawBody, input.signature, key))) {
    return { status: 401, body: { error: { code: 'bad_signature', message: 'Invalid webhook signature.' } } };
  }

  const event = parseWebhookEvent(input.rawBody);

  await storeWebhookEvent(input.pool, event);
  const on = chicagoToday(input.now || new Date());
  const effect = await withTx(input.pool, async client => {
    const row = (await client.query(`select processed_at from billing_webhook_events where notification_id = $1 for update`, [event.notificationId])).rows[0];
    if (row?.processed_at) return null;
    const result = await reconcileWebhookEvent(client, event, on);
    await client.query(`update billing_webhook_events set processed_at = now() where notification_id = $1`, [event.notificationId]);
    return result;
  });
  return {
    status: 200,
    body: effect == null
      ? { ok: true, duplicate: true, notificationId: event.notificationId }
      : { ok: true, duplicate: false, eventType: event.eventType, effect },
  };
}
