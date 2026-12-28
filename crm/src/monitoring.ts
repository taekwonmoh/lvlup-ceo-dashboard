/**
 * Alertable monitoring events for the billing runs.
 *
 * Thin, pure, DB-free reporting helpers the charge/dunning runs call once their
 * result is in hand. Each emits a single-line JSON event — the SAME posture as the
 * Worker's `db_probe_failed` log (`crm/worker/src/app.ts`) — that Mike can turn
 * into a Cloudflare log-based alert (see `crm/docs/monitoring.md`).
 *
 * Leak-safe BY CONSTRUCTION: every event is built from a fixed whitelist of
 * non-sensitive scalar fields — internal ids (membership / location / invoice),
 * counts, dates, and the gateway's short decline CODE. It never carries a card
 * number, a token, a stored-profile id, a free-form error `reason`, or a
 * connection string, so there is nothing for a redaction pass to catch. Keep it
 * that way: only add a field here if it is one of those safe scalars.
 *
 * A CLEAN run emits nothing — only failures/exhaustions raise an event, so a
 * healthy nightly run is silent and any line on these event names is actionable.
 *
 * Pure: the log sink is injected (`deps.log`, default `console.error`) and every
 * function also RETURNS the events it emitted, so a test asserts on the return
 * value with no global-console capture and no Postgres.
 */
import type { ChargeRunResult } from './recurring-billing.ts';
import type { AdvanceDunningResult, DunningRecord } from './dunning-run.ts';

/** Where a structured event line is written. Defaults to `console.error`. */
export type AlertLog = (line: string) => void;

const defaultLog: AlertLog = (line) => {
  // Single-line JSON on stderr, same channel as the Worker's `db_probe_failed`.
  console.error(line);
};

/**
 * Raised when a charge run finishes with one or more HARD failures (a gateway
 * decline or error) for a merchant location. `paymentMethodMissingCount` rides
 * along for triage but does NOT on its own raise the alert: a due member with no
 * stored profile is a config gap surfaced in `billing_charge_runs`, not an outage.
 */
export type BillingRunFailureEvent = {
  event: 'billing_run_failures';
  /** Merchant/school account id the failures belong to. */
  locationId: string;
  /** Hard failures (gateway decline/error) for this location. Always >= 1. */
  failedCount: number;
  /** Due members this location could not charge for lack of a stored profile. */
  paymentMethodMissingCount: number;
  /** Charges this location DID land in the same run (context for severity). */
  chargedCount: number;
  /** The draft/run date these failures are for (YYYY-MM-DD), from the run items. */
  runOn: string | null;
};

/** One exhausted ladder, trimmed to safe ids + the last decline code. */
export type DunningExhaustedRecord = {
  membershipId: string;
  locationId: string;
  invoiceNumber: string;
  attempt: number;
  lastGatewayCode: string | null;
};

/**
 * Raised when a dunning advance drives one or more retry ladders to `exhausted`
 * (the final scheduled attempt failed — the member is terminally past-due for the
 * cycle). This is the "we have stopped trying to collect" signal.
 */
export type DunningExhaustedEvent = {
  event: 'dunning_exhausted';
  /** Number of ladders that hit the end of the retry schedule in this run. */
  count: number;
  /** The run date that exhausted them (YYYY-MM-DD). */
  runOn: string;
  /** Where the advance came from — a scheduled charge run or a webhook reopen. */
  source: string;
  /** The exhausted ladders (safe ids only), capped so the log line stays bounded. */
  records: DunningExhaustedRecord[];
};

/** At most this many ladders are listed inline; `count` is always exact. */
const MAX_LISTED = 50;

/**
 * Report a completed charge run. Groups HARD failures by merchant location and
 * emits one `billing_run_failures` event per failing location. Clean run → no
 * event, empty array returned.
 */
export function reportChargeRun(
  result: Pick<ChargeRunResult, 'items'>,
  deps: { log?: AlertLog } = {},
): BillingRunFailureEvent[] {
  const log = deps.log ?? defaultLog;

  // Aggregate per location without ever touching a stored-profile id or reason.
  const byLocation = new Map<string, { failed: number; missing: number; charged: number; runOn: string | null }>();
  const bucket = (locationId: string) => {
    let b = byLocation.get(locationId);
    if (!b) { b = { failed: 0, missing: 0, charged: 0, runOn: null }; byLocation.set(locationId, b); }
    return b;
  };
  for (const item of result.items) {
    const b = bucket(item.locationId);
    if (item.outcome === 'failed') { b.failed += 1; if (!b.runOn) b.runOn = item.on || null; }
    else if (item.outcome === 'payment_method_missing') b.missing += 1;
    else if (item.outcome === 'charged') b.charged += 1;
  }

  const events: BillingRunFailureEvent[] = [];
  for (const [locationId, b] of byLocation) {
    if (b.failed === 0) continue; // only hard failures raise the alert
    const event: BillingRunFailureEvent = {
      event: 'billing_run_failures',
      locationId,
      failedCount: b.failed,
      paymentMethodMissingCount: b.missing,
      chargedCount: b.charged,
      runOn: b.runOn,
    };
    events.push(event);
    log(JSON.stringify(event));
  }
  return events;
}

/**
 * Raised when the automation engine tries to put a live email/SMS on the wire for
 * a sequence step and the provider send throws. ONE failure never aborts the rest
 * of the enrollment or the batch — it is caught, the step is recorded `failed`, and
 * this event is emitted so Mike can alert on it.
 *
 * Leak-safe BY CONSTRUCTION, same rule as the billing events: only safe scalars —
 * the channel, the workflow code, the step key, the school id, and a SHORT reason
 * CODE (a `CrmError.code` such as `bad_recipient`, never a free-form message, an
 * address, a phone number, a token, or a provider body). Keep it that way.
 */
export type AutomationSendFailureEvent = {
  event: 'automation_send_failed';
  /** Which channel the failed send was on. */
  channel: 'email' | 'sms';
  /** The workflow (journey) code the step belongs to. */
  workflowCode: string;
  /** The step key within the workflow. */
  stepKey: string;
  /** The school the enrollment is for. */
  locationId: string;
  /** A short failure CODE (never a message/address/token). */
  reason: string;
};

/**
 * Report a single automation send failure. Always emits exactly one event (the
 * caller only calls this on a real failure) and returns it, mirroring the billing
 * reporters so a test asserts on the return value with no console capture.
 */
export function reportAutomationSendFailure(
  event: AutomationSendFailureEvent,
  deps: { log?: AlertLog } = {},
): AutomationSendFailureEvent[] {
  const log = deps.log ?? defaultLog;
  log(JSON.stringify(event));
  return [event];
}

/**
 * Raised when a TRANSACTIONAL message (a receipt, a failed-payment notice, a
 * waiver request) fails to reach the provider. Like the automation send failure,
 * it is non-fatal BY DESIGN: a receipt that cannot be sent must never fail the
 * charge that earned it, so the caller catches, records a `failed` outcome, and
 * emits exactly this one event.
 *
 * Leak-safe BY CONSTRUCTION, same rule as the other events: only safe scalars —
 * the message kind, the channel, the school id, a safe invoice id, and a SHORT
 * reason CODE (a `CrmError.code`, never a free-form message, an address, a phone
 * number, a card number, or a token). Keep it that way.
 */
export type TransactionalSendFailureEvent = {
  event: 'transactional_send_failed';
  /** Which transactional message failed. */
  kind: 'receipt' | 'payment_failed' | 'waiver_request' | 'camp_confirmation' | 'referral_reward' | 'after_school';
  /** Which channel the failed send was on. */
  channel: 'email' | 'sms';
  /** The school the message belonged to, when known. */
  locationId: string | null;
  /** The invoice/period id the message was for, when known (never a card/token). */
  invoiceNumber: string | null;
  /** A short failure CODE (never a message/address/number/token). */
  reason: string;
};

/**
 * Report a single transactional send failure. Always emits exactly one event (the
 * caller only calls this on a real failure) and returns it, mirroring the other
 * reporters so a test asserts on the return value with no console capture.
 */
export function reportTransactionalSendFailure(
  event: TransactionalSendFailureEvent,
  deps: { log?: AlertLog } = {},
): TransactionalSendFailureEvent[] {
  const log = deps.log ?? defaultLog;
  log(JSON.stringify(event));
  return [event];
}

/**
 * Report a dunning advance. Emits one `dunning_exhausted` event when the advance
 * exhausted any ladders. Nothing exhausted → no event, empty array returned.
 */
export function reportDunning(
  advance: Pick<AdvanceDunningResult, 'exhausted'>,
  ctx: { runOn: string; source?: string },
  deps: { log?: AlertLog } = {},
): DunningExhaustedEvent[] {
  const log = deps.log ?? defaultLog;
  const exhausted = advance.exhausted;
  if (!exhausted || exhausted.length === 0) return [];

  const safe = (r: DunningRecord): DunningExhaustedRecord => ({
    membershipId: r.membershipId,
    locationId: r.locationId,
    invoiceNumber: r.invoiceNumber,
    attempt: r.attempt,
    lastGatewayCode: r.lastGatewayCode,
  });

  const event: DunningExhaustedEvent = {
    event: 'dunning_exhausted',
    count: exhausted.length,
    runOn: ctx.runOn,
    source: ctx.source || 'charge_run',
    records: exhausted.slice(0, MAX_LISTED).map(safe),
  };
  log(JSON.stringify(event));
  return [event];
}
