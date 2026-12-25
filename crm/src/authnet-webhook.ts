/**
 * Inbound Authorize.net webhook endpoint (receive-side reconciliation).
 *
 * This is the one link in the sandbox payments arc that does NOT charge: it only
 * learns about asynchronous events after the fact and reconciles them against the
 * charge outcomes the recurring run already recorded (#134 `runScheduledCharges` /
 * `billing_charge_runs`). It adds no outbound gateway call and handles no card
 * number.
 *
 * Why it exists: a synchronous Authorize.net approval is not the end of the story.
 * A charge can settle later, be refunded or voided, or — for eCheck / fraud
 * review — be returned or held AFTER it was approved. The webhook is how the CRM
 * finds out, so a previously-`charged` period that reverses can reopen dunning.
 *
 * Posture, mirroring #132–#135:
 *   - Disabled unless `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY` is set. An unconfigured
 *     deploy answers the route with 404 and exposes nothing.
 *   - The `X-ANET-Signature` HMAC-SHA512 over the EXACT raw body is verified
 *     constant-time BEFORE anything is parsed or any side effect runs. A mismatch
 *     is 401 `bad_signature`.
 *   - Redelivered events are deduped on `notificationId` (migration 030
 *     `billing_webhook_events`, UNIQUE); a duplicate is a 200 no-op.
 *   - No outbound charge, no PAN. The signature key is never echoed in a response.
 *
 * Authorize.net signature spec: header `X-ANET-Signature: sha512=<HEX>` where HEX
 * is the uppercase HMAC-SHA512 of the raw request body keyed by the merchant's
 * Signature Key. We recompute over the raw body and compare case-insensitively,
 * constant-time.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { CrmError } from './errors.ts';
import { chicagoToday } from './dates.ts';
import {
  advanceDunning,
  loadOpenDunning,
  storeDunningRecords,
  type DunningRecord,
} from './dunning-run.ts';
import { reportDunning } from './monitoring.ts';
import { fireDryRun, toE164 } from './automation-run.ts';
import { noticeDeps, sendMemberNotice } from './member-notices.ts';
import { isValidEmail } from './email-send.ts';
import type { ChargeRunItem } from './recurring-billing.ts';
import type { Queryable } from './payment-link.ts';
import { MERCHANT_ACCOUNTS } from './billing.ts';
import { merchantEnvSuffix } from './authorize.ts';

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

/**
 * A settled capture — the sync approval is now confirmed settled. Reconciling it
 * confirms the matching charge; it never moves dunning.
 */
const SETTLE_EVENTS = new Set<string>([
  'net.authorize.payment.authcapture.created',
  'net.authorize.payment.priorAuthCapture.created',
  'net.authorize.payment.capture.created',
]);

/**
 * A reversal of money that was already taken (refund / void). On a period that was
 * previously `charged`, this is an after-the-fact failure → reopen dunning.
 */
const REVERSAL_EVENTS = new Set<string>([
  'net.authorize.payment.refund.created',
  'net.authorize.payment.void.created',
]);

/**
 * An async decline that lands AFTER a synchronous approval: fraud held, or an
 * eCheck that is later returned. Same effect as a reversal — reopen dunning.
 */
const AFTER_FAIL_EVENTS = new Set<string>([
  'net.authorize.payment.fraud.held',
  'net.authorize.payment.fraud.declined',
  'net.authorize.payment.returned',
]);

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

/** A charge outcome matched by transaction id, pulled out of `billing_charge_runs`. */
export type MatchedCharge = {
  membershipId: string;
  memberId: string | null;
  locationId: string;
  invoiceNumber: string;
  amountCents: number;
  transactionId: string;
  outcome: string;
};

export type ReconcileDecision =
  /** A settled capture confirmed the matching charge; no dunning change. */
  | { kind: 'confirmed'; transId: string; invoiceNumber: string }
  /** A reversal/return on a charged period: reopen dunning with this synthetic failure. */
  | { kind: 'reopen'; item: ChargeRunItem }
  /** Known event but no matching charged period to reconcile against. */
  | { kind: 'unmatched'; reason: 'no_matching_charge' | 'not_charged' }
  /** Unknown event type: stored, but a no-op for reconciliation. */
  | { kind: 'ignored_unknown' };

/**
 * Pure reconciliation core: given a parsed event and the charge (if any) its
 * transaction id matched, decide the effect. DB-free and unit-testable.
 *
 * - unknown eventType            -> `ignored_unknown` (store + no-op)
 * - no matching charge           -> `unmatched`
 * - matching charge not `charged`-> `unmatched` (nothing was ever approved to reverse)
 * - settle on a charged period   -> `confirmed`
 * - reversal/return on charged   -> `reopen` with a synthetic `failed` ChargeRunItem
 *
 * The synthetic item carries the membership/location/invoice/amount of the
 * reversed charge and a `failed` outcome, so it feeds straight into
 * `advanceDunning` and reuses the existing retry ladder rather than duplicating it.
 */
export function decideReconcile(
  event: ParsedWebhookEvent,
  charge: MatchedCharge | null,
  onDate: string,
): ReconcileDecision {
  const cls = classifyEvent(event.eventType);
  if (cls === 'unknown') return { kind: 'ignored_unknown' };
  if (!charge) return { kind: 'unmatched', reason: 'no_matching_charge' };
  if (charge.outcome !== 'charged') return { kind: 'unmatched', reason: 'not_charged' };
  if (cls === 'settle') {
    return { kind: 'confirmed', transId: charge.transactionId, invoiceNumber: charge.invoiceNumber };
  }
  // reversal | after_fail: an approved charge reversed → reopen dunning.
  const item: ChargeRunItem = {
    id: charge.membershipId,
    memberId: charge.memberId,
    locationId: charge.locationId,
    on: onDate,
    invoiceNumber: charge.invoiceNumber,
    amountCents: charge.amountCents,
    outcome: 'failed',
    paymentProfileType: null,
    transactionId: null,
    gatewayCode: `webhook_${cls}`,
    reason: event.eventType,
  };
  return { kind: 'reopen', item };
}

/**
 * Find the recorded charge outcome for a transaction id by scanning the jsonb
 * summaries in `billing_charge_runs`. Prefers a `charged` row (that is the one a
 * reversal reverses) when the same transaction id appears more than once.
 */
export async function findChargeByTransId(
  client: Queryable,
  transId: string,
): Promise<MatchedCharge | null> {
  const { rows } = await client.query(
    `select item
       from billing_charge_runs,
            lateral jsonb_array_elements(summary->'items') as item
      where item->>'transactionId' = $1
      order by (item->>'outcome' = 'charged') desc
      limit 1`,
    [transId],
  );
  if (!rows.length) return null;
  const item = rows[0].item as Record<string, unknown>;
  if (item.id == null || item.locationId == null || item.invoiceNumber == null) return null;
  return {
    membershipId: String(item.id),
    memberId: item.memberId == null ? null : String(item.memberId),
    locationId: String(item.locationId),
    invoiceNumber: String(item.invoiceNumber),
    amountCents: Number(item.amountCents ?? 0),
    transactionId: String(item.transactionId ?? transId),
    outcome: String(item.outcome ?? ''),
  };
}

/**
 * Idempotency gate: store the event, deduped on `notificationId`. Returns
 * `{ stored: true }` when this is the first delivery and `{ stored: false }` when
 * the unique constraint turned the insert into a skip (a redelivery). Writes to
 * `billing_webhook_events` (migration 030); the handler is the only writer.
 */
export async function storeWebhookEvent(
  client: Queryable,
  event: ParsedWebhookEvent,
): Promise<{ stored: boolean }> {
  const { rowCount } = await client.query(
    `insert into billing_webhook_events (notification_id, event_type, trans_id, payload, received_at)
     values ($1, $2, $3, $4::jsonb, now())
     on conflict (notification_id) do nothing`,
    [event.notificationId, event.eventType, event.transId, JSON.stringify(event.payload)],
  );
  return { stored: (rowCount ?? 0) > 0 };
}

/** Stamp `processed_at` once reconciliation finishes for a notification. */
export async function markProcessed(client: Queryable, notificationId: string): Promise<void> {
  await client.query(
    `update billing_webhook_events set processed_at = now() where notification_id = $1`,
    [notificationId],
  );
}

export type ReconcileResult = {
  effect: ReconcileDecision['kind'];
  /** Dunning records opened/advanced/exhausted by a reopen, if any. */
  reopened?: DunningRecord[];
};

type DailyBill = { id: string; membershipId: string | null; billDate: string; status: string };

/** The daily billing run keeps its transaction ids on the bill itself. */
async function dailyBillFor(client: Queryable, transId: string): Promise<DailyBill | null> {
  const row = (await client.query(
    `select id::text as id, membership_id::text as membership_id, bill_date::text as bill_date, status
       from recurring_billing_items where gateway_transaction_id = $1 limit 1`,
    [transId],
  )).rows[0];
  return row ? { id: String(row.id), membershipId: row.membership_id == null ? null : String(row.membership_id), billDate: String(row.bill_date), status: String(row.status) } : null;
}

/**
 * A returned bank draft means the family still owes the month, so it goes to staff. It is
 * not tried again by itself: another return costs the family another fee. A refund or void
 * was somebody's choice, and staff-refund.ts already saved it, so the bill stays paid.
 */
async function reconcileDailyBill(client: Queryable, event: ParsedWebhookEvent, bill: DailyBill): Promise<ReconcileResult> {
  const cls = classifyEvent(event.eventType);
  if (cls === 'unknown') return { effect: 'ignored_unknown' };
  if (bill.status !== 'charged') return { effect: 'unmatched' };
  if (cls !== 'after_fail') return { effect: 'confirmed' };
  await client.query(
    `update recurring_billing_items set status = 'declined', needs_staff = true, retry_on = null, reason = 'payment_returned', updated_at = now() where id = $1`,
    [bill.id],
  );
  await client.query(
    `update billing_charge_ledger set status = 'failed', needs_staff = true, retry_on = null, failure_reason = 'payment_returned', updated_at = now()
      where membership_id = $1 and period_on = $2::date and status = 'charged'`,
    [bill.membershipId, bill.billDate],
  );
  return { effect: 'reopen', reopened: [] };
}

/**
 * DB reconciliation: match the event's transaction id against the recorded charge
 * outcomes, decide the effect with the pure core, and — only on a reopen — load
 * the open dunning records, advance the ladder with the synthetic failure, and
 * persist the changed records. Reuses `dunning-run.ts`; it never charges or POSTs.
 */
export async function reconcileWebhookEvent(
  client: Queryable,
  event: ParsedWebhookEvent,
  onDate: string,
  env?: WebhookEnv,
): Promise<ReconcileResult> {
  const bill = event.transId ? await dailyBillFor(client, event.transId) : null;
  if (bill) return reconcileDailyBill(client, event, bill);
  const charge = event.transId ? await findChargeByTransId(client, event.transId) : null;
  const decision = decideReconcile(event, charge, onDate);
  if (decision.kind !== 'reopen') {
    return { effect: decision.kind };
  }
  const open = await loadOpenDunning(client);
  const advanced = advanceDunning({ result: { items: [decision.item] }, open, runOn: onDate });
  const changed = [...advanced.opened, ...advanced.advanced, ...advanced.exhausted];
  await storeDunningRecords(client, changed);
  // Fire the `payment_failed` automation for this member, in DRY-RUN (preview) — the
  // established integration pattern (forms/booking use fireDryRun too). It enrolls in the
  // dunning flow and drafts the "update your card" message but DELIVERS NOTHING; real
  // delivery is the separately gated AUTOMATION_DELIVERY_ENABLED path. Best-effort: a
  // failure here must never break webhook reconciliation (which already succeeded).
  if (decision.item.memberId) {
    try {
      await fireDryRun(client, { trigger: 'payment_failed', locationId: decision.item.locationId, memberId: decision.item.memberId });
    } catch { /* observability only; reconciliation stands */ }
    try {
      await queueDunningNotices(client, env, decision.item, changed);
    } catch { /* a notice must not undo a recorded decline */ }
  }
  // Observability only: raise the alertable `dunning_exhausted` event if this
  // webhook reopen drove any ladder to its terminal attempt. Silent otherwise.
  reportDunning(advanced, { runOn: onDate, source: 'webhook' });
  return { effect: 'reopen', reopened: changed };
}

async function queueDunningNotices(
  client: Queryable,
  env: WebhookEnv | undefined,
  item: ChargeRunItem,
  records: DunningRecord[],
): Promise<void> {
  const flags = env as { EMAIL_DELIVERY_ENABLED?: string; SMS_DELIVERY_ENABLED?: string } | undefined;
  if (!flags || !item.memberId) return;
  if (flags.EMAIL_DELIVERY_ENABLED !== '1' && flags.SMS_DELIVERY_ENABLED !== '1') return;
  const contact = await client.query(
    `select m.first_name, g.email, g.phone
       from members m
       left join guardian_families gf on gf.family_id = m.family_id
       left join guardians g on g.id = gf.guardian_id
      where m.id = $1
      limit 1`,
    [item.memberId],
  );
  const row = contact.rows[0] as { first_name?: string; email?: string; phone?: string } | undefined;
  const email = String(row?.email || '');
  const phone = toE164(row?.phone) || '';
  const deps = noticeDeps(env as never);
  for (const rec of records) {
    if (rec.status === 'resolved') continue;
    const template = rec.attempt > 1 ? 'dunning_notice' as const : 'payment_failed' as const;
    const fields = {
      memberName: String(row?.first_name || ''),
      invoiceNumber: rec.invoiceNumber,
      amountCents: item.amountCents,
      on: rec.lastAttemptOn,
      exhausted: rec.status === 'exhausted',
    };
    if (flags.EMAIL_DELIVERY_ENABLED === '1' && isValidEmail(email)) {
      await sendMemberNotice(env as never, {
        template,
        channel: 'email',
        locationId: rec.locationId,
        to: email,
        entityId: `${rec.membershipId}:${rec.invoiceNumber}`,
        occurrence: String(rec.attempt),
        memberId: item.memberId,
        fields,
      }, deps);
    }
    if (flags.SMS_DELIVERY_ENABLED === '1' && phone) {
      await sendMemberNotice(env as never, {
        template,
        channel: 'sms',
        locationId: rec.locationId,
        to: phone,
        entityId: `${rec.membershipId}:${rec.invoiceNumber}`,
        occurrence: String(rec.attempt),
        memberId: item.memberId,
        fields,
      }, deps);
    }
  }
}

/** True when the request targets the inbound Authorize.net webhook route. */
export function isAuthnetWebhookPath(method: string, parts: string[]): boolean {
  // `/v1/webhooks/authnet` (shared endpoint, multi-key verify) or
  // `/v1/webhooks/authnet/<account>` (one account registers its own endpoint).
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'webhooks' && parts[2] === 'authnet'
    && (parts.length === 3 || parts.length === 4);
}

export type WebhookResponse = { status: number; body: unknown };

/**
 * Handle `POST /v1/webhooks/authnet`.
 *
 * Disabled (404) without the signature key. Otherwise: verify the signature over
 * the raw body constant-time BEFORE parsing (401 on mismatch), dedupe on
 * notificationId (duplicate → 200 no-op), store, reconcile, mark processed, 200.
 * The signature key and full payload are never echoed in a response.
 */
export async function handleAuthnetWebhook(input: {
  method: string;
  parts: string[];
  rawBody: string;
  signature: string | null | undefined;
  env: WebhookEnv;
  pool: Queryable;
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

  // Idempotency: a redelivered notificationId is already handled.
  const { stored } = await storeWebhookEvent(input.pool, event);
  if (!stored) {
    return { status: 200, body: { ok: true, duplicate: true, notificationId: event.notificationId } };
  }

  const onDate = chicagoToday(input.now || new Date());
  const result = await reconcileWebhookEvent(input.pool, event, onDate, input.env);
  await markProcessed(input.pool, event.notificationId);

  return {
    status: 200,
    body: {
      ok: true,
      duplicate: false,
      eventType: event.eventType,
      effect: result.effect,
      ...(result.reopened ? { reopened: result.reopened.length } : {}),
    },
  };
}
