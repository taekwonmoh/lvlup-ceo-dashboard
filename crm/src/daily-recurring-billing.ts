/**
 * The daily billing run: carries out what billing-plan.ts decided.
 *
 * Off by default. recurring_billing_config.enabled is false and dry_run is true, so the
 * morning job only saves what it would have done. Charging also needs
 * BILLING_CHARGES_ENABLED=1, AUTHORIZENET_MODE=live, AUTHORIZENET_LIVE=1, and a school with
 * tuition_billing_on, not paused, environment live, and a billing_start_on date.
 *
 * How a bill is kept from being charged twice:
 *   1. One transaction claims it: the item row (one per schedule and date, one per
 *      membership and date), the ledger row, and the move to the next bill date.
 *   2. Only then is the card charged, outside any transaction.
 *   3. No clear answer means "unconfirmed". A person checks Authorize.net. The run never
 *      tries that bill again. A claim with no answer after 20 minutes ends the same way.
 *
 * Because the date moves with the claim, a declined month never stops the next month.
 * The switches are read again before every charge, so turning billing off stops a run that is going.
 */
import { assertFinance, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { addDays, isGoNinjaAfterschool } from './billing.ts';
import {
  gatewayInvoiceNumber, loadBillingConfig, merchantAccountId, methodStillChosen, planBillingRun, scheduledCents, takeRoom, TAKES_MONEY,
  type BillingPlan, type PlanLine, type RecurringConfig,
} from './billing-plan.ts';
import { chargeUnconfirmed } from './billing-collect.ts';
import { reopenGivenUp } from './billing-items.ts';
import { liveGatesOpen } from './billing-next-run.ts';
import { lockHolds, markHoldMove, moveWithHold, setBillDate } from './billing-schedule.ts';
import { reasonText, runText, STOPS_A_RUN, TURNED_OFF } from './billing-words.ts';
import { closeRescueForBill, openRescueFromDecline, type CardRescueEnv } from './card-rescue.ts';
import { findCardPayload } from './card-guard.ts';
import { attemptCharge, type ChargeEnv } from './charge-gate.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { lockPayment } from './money-back.ts';
import { followUpDepsFromEnv, type FollowUpDeps, type FollowUpEnv } from './payment-followup.ts';
import { recordGatewayPayment, recurringClaimKey, TUITION_KINDS } from './payments-ledger.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { chargeShare, closeStaleShares, openAndCharge } from './split-shares.ts';
import { creditedDescription, creditedItems, newCredit, settleCredits } from './tuition-credits.ts';
import { closeDoneBillTasks, closeCardTasks } from './payment-tasks.ts';
import { askAboutExpiredCard, askForSavedCard, askToChargeNewCard, billOf, sendDeclineNotice, sendLateDeclines, sendLateReceipts, sendTuitionReceipts } from './tuition-notices.ts';

export { liveGatesOpen } from './billing-next-run.ts';
export {
  advanceBillDate, applyImportedDiscount, cadenceOf, chooseTuitionCents, dueDateOf, merchantAccountId, recurringInvoiceNumber,
  type RateChoice, type RecurringConfig,
} from './billing-plan.ts';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Leaves room under the Worker's 15 minute limit for the charge in progress. Leftovers continue on the next 5-minute timer. */
export const BUDGET_MS = 10 * 60_000;
/**
 * Each charge is one Authorize.net fetch, and a receipt or a decline notice can be another.
 * 450 charges leaves room under 1,000 subrequests even when every family is told.
 */
export const CHARGE_CAP = 450;
/** Parallel Authorize.net charges. Five keeps a 400-payment day well under the 10 minute budget. */
export const CHARGE_CONCURRENCY = 5;
/** Longer than any charge can take. A claim this old has no process behind it. */
const STALE_MS = 20 * 60_000;
/** Schools a later pass the same day does not charge again, because this run already stopped there. */
export const SCHOOL_STOPS = new Set(['school_login_failed', 'too_many_declines', 'records_not_found', 'gateway_not_answering', 'school_turned_off', 'lvlup_account_stopped']);

export type RecurringBillingEnv = ChargeEnv & FollowUpEnv & CardRescueEnv & {
  AUTHORIZENET_LIVE?: string;
  RESEND_API_KEY?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
};

export type LineStatus =
  /** Would be charged. Only in a dry run, or when the run ran out of time. */
  | 'planned' | 'leftover'
  | 'charged' | 'declined' | 'unconfirmed' | 'error'
  /** A split bill was opened and nobody's share could be charged. */
  | 'opened'
  | 'settled' | 'skipped' | 'decision' | 'missing_profile';

/** One line of a run, as saved. Ids, amounts, and codes. No names and no card details. */
export type RunLine = {
  scheduleId: string;
  membershipId: string | null;
  familyId: string | null;
  memberId: string | null;
  locationId: string;
  dueOn: string;
  /** Collected before the card fee, after any credit. */
  tuitionCents: number;
  /** Credit taken off the price. Missing on runs saved before credits. */
  creditCents?: number;
  feeCents: number;
  totalCents: number;
  attempt: number;
  itemId: string | null;
  invoiceNumber: string;
  status: LineStatus;
  reason: string | null;
  nextOn: string | null;
  until: string | null;
  retryOn: string | null;
  transactionId: string | null;
  /** The charge was never asked for: the login was refused, or the account or saved record is wrong. */
  stops?: 'setup' | 'record';
  /** Each payer's part of a split bill. On such a line, status is the worst of them. */
  shares?: RunLine[];
  /** On a share's own line. */
  shareId?: string;
  slot?: 1 | 2;
  payerName?: string;
};

export type DailyRunResult = {
  id: string;
  runDate: string;
  mode: 'dry_run' | 'live';
  triggeredBy: 'cron' | 'manual';
  plannedCount: number;
  chargedCount: number;
  declinedCount: number;
  skippedCount: number;
  missingProfileCount: number;
  errorCount: number;
  unconfirmedCount: number;
  leftoverCount: number;
  plannedCents: number;
  chargedCents: number;
  /** Split bills with one share in and one not. Left out when there is none. */
  partPaidCount?: number;
  lines: RunLine[];
  errorSummary: string | null;
  config: RecurringConfig;
  /** True when the owner’s request answered before the charges finished. */
  running?: boolean;
};

export type DailyRunInput = {
  /** A dry run can look at any day. A live run is always today. */
  billDate?: string;
  triggeredBy: 'cron' | 'manual';
  dryRun?: boolean;
  confirm?: boolean;
  actorEmail?: string | null;
  locationIds?: string[];
  /** Schools a continuation does not charge again today, because an earlier pass already stopped there. */
  skipLocationIds?: string[];
  /** What the person saw before confirming. */
  expectedCount?: number;
  expectedCents?: number;
};

export type DailyRunDeps = {
  attemptCharge?: typeof attemptCharge;
  fetch?: typeof fetch;
  followUp?: FollowUpDeps;
  now?: Date;
  budgetMs?: number;
  /** Most charges this invocation may send. Tests set a small number. */
  chargeCap?: number;
  /** How many gateway charges may be in flight. Tests can set 1 to keep the old order. */
  chargeConcurrency?: number;
  /** The time now. Set by the run when `now` is given, and it goes on from there. */
  clock?: () => Date;
  /** Worker fetch: keep charging after the owner’s request has already answered. */
  waitUntil?: (promise: Promise<unknown>) => void;
};

/** HTTP waitUntil lasts about 30 seconds after the answer. Leave room to save the run. */
export const WAIT_BUDGET_MS = 20_000;

/** What one charge or one save needs to know about the run it belongs to. */
export type RunContext = {
  pool: SqlPool;
  env: RecurringBillingEnv;
  deps: DailyRunDeps;
  runId: string;
  on: string;
  now: Date;
  config: RecurringConfig;
};

export function runLine(line: PlanLine, status: LineStatus, extra: Partial<RunLine> = {}): RunLine {
  return {
    scheduleId: line.scheduleId, membershipId: line.membershipId, familyId: line.familyId, memberId: line.memberId, locationId: line.locationId,
    dueOn: line.dueOn, tuitionCents: line.tuitionCents, creditCents: line.creditCents, feeCents: line.feeCents, totalCents: line.totalCents, attempt: line.attempt,
    itemId: line.itemId, invoiceNumber: line.invoiceNumber, status, reason: line.reason, nextOn: line.moveTo, until: line.until,
    retryOn: line.retryOn, transactionId: null, ...(line.share ? { shareId: line.share.id, slot: line.share.slot, payerName: line.share.name } : {}), ...extra,
  };
}

/** The status a line has when nothing was carried out. */
function plannedStatus(line: PlanLine): LineStatus {
  if (TAKES_MONEY.has(line.action)) return line.blockedBy ? 'skipped' : 'planned';
  if (line.action === 'settle') return 'settled';
  if (line.action === 'no_method') return 'missing_profile';
  if (line.reason === 'over_day_cap') return 'leftover';
  return line.action === 'decide' ? 'decision' : 'skipped';
}

/** Somebody else changed or claimed this bill since the plan was made. */
export class Changed extends Error {
  readonly reason: 'already_handled' | 'price_changed' | 'method_changed' | 'credit_changed' | 'over_day_cap' | 'split_changed' | 'split_off';
  constructor(reason: Changed['reason'] = 'already_handled') {
    super(reason);
    this.reason = reason;
  }
}

/** Lock the schedule and check it is still due on the date, and at the price, the plan saw. */
export async function lockDue(client: Sql, line: PlanLine): Promise<void> {
  if (line.membershipId) await lockHolds(client, line.membershipId);
  const row = (await client.query(
    `select schedule_status, coalesce(crm_next_bill_on, gymdesk_next_bill_on)::text as due_on,
            amount_cents, discount_bps, rate_2027_cents, rate_effective_on::text as rate_effective_on
       from imported_billing_schedules where id = $1 for update`,
    [line.scheduleId],
  )).rows[0];
  if (row?.schedule_status !== 'active' || row.due_on !== line.dueOn) throw new Changed();
  const { amountCents } = scheduledCents({
    amountCents: Number(row.amount_cents), discountBps: Number(row.discount_bps || 0),
    rate2027Cents: row.rate_2027_cents == null ? null : Number(row.rate_2027_cents), rateEffectiveOn: asDay(row.rate_effective_on),
  }, line.dueOn);
  if (amountCents !== line.priceCents) throw new Changed('price_changed');
}

/** Use the credit the plan took off this bill, or stop when it is not there any more. */
export async function useCredit(client: Sql, line: PlanLine, input: { on: string; by?: string }): Promise<void> {
  if (!line.creditCents && !line.creditUses.length && line.kind === 'due') return;
  if (!(await settleCredits(client, line, { on: input.on, by: input.by || 'billing run' }))) throw new Changed('credit_changed');
}

/** A price, credit, or payment method that changed under the run, or a daily limit another run used up, is looked at again next time. Anything else was dealt with elsewhere. */
export const changedLine = (line: PlanLine, { reason }: Changed): RunLine => runLine(line, reason === 'already_handled' ? 'skipped' : 'leftover', { reason });

/** SQL: the bill has a row already, and costs something else now: a credit, a part paid, or a new price after its money went back. */
const REPRICED = `recurring_billing_items.credit_cents <> excluded.credit_cents or (excluded.status = 'skipped' and excluded.settled_with <> '[]'::jsonb)
             or (excluded.status = 'settled' and recurring_billing_items.reason in ('payment_refunded', 'payment_returned', 'payment_disputed') and recurring_billing_items.gateway_transaction_id is null)`;

/** Save the answer for a bill that is not charged here. */
export async function saveItem(client: Sql, ctx: Pick<RunContext, 'runId'>, line: PlanLine, item: { status: 'settled' | 'skipped' | 'waived'; needsStaff: boolean }): Promise<string> {
  const saved = (await client.query(
    `insert into recurring_billing_items
       (run_id, schedule_id, bill_date, location_id, membership_id, amount_cents, fee_cents, total_cents, rate_source, status, live_claim,
        needs_staff, reason, settled_with, credit_cents)
     values ($1, $2, $3::date, $4, $5, $6, 0, $6, $7, $8, false, $9, $10, $11::jsonb, $12)
     on conflict (schedule_id, bill_date) do update
        set amount_cents = case when ${REPRICED} then excluded.amount_cents else recurring_billing_items.amount_cents end,
            fee_cents = case when ${REPRICED} then 0 else recurring_billing_items.fee_cents end,
            total_cents = case when ${REPRICED} then excluded.total_cents else recurring_billing_items.total_cents end,
            credit_cents = excluded.credit_cents, run_id = excluded.run_id, status = excluded.status, live_claim = false, needs_staff = excluded.needs_staff, retry_on = null,
            reason = excluded.reason, settled_with = recurring_billing_items.settled_with || excluded.settled_with, updated_at = now()
      where recurring_billing_items.status not in ('charged', 'settled', 'waived', 'split')
        and not (recurring_billing_items.live_claim and recurring_billing_items.status in ('planned', 'unconfirmed'))
     returning id::text as id`,
    [ctx.runId, line.scheduleId, line.dueOn, line.locationId, line.membershipId, line.tuitionCents, line.rateSource, item.status,
      item.needsStaff, line.reason, JSON.stringify(line.settledWith), line.creditCents],
  )).rows[0];
  if (!saved) throw new Changed();
  return String(saved.id);
}

export async function saveLedger(client: Sql, line: { membershipId: string | null; locationId: string; dueOn: string; invoiceNumber: string }, row: {
  status: 'pending' | 'failed' | 'charged' | 'settled' | 'waived'; amountCents: number; feeCents?: number; needsStaff?: boolean; retryOn?: string | null;
  reason?: string | null; firstFailedOn?: string | null; transactionId?: string | null; code?: string | null; retries?: number;
}): Promise<void> {
  if (!line.membershipId) return;
  if (!(row.amountCents > 0)) {
    // A credit covered all that was left. An earlier try has a row here, and it is not owed any more.
    if (row.status === 'settled' || row.status === 'waived') {
      await client.query(
        `update billing_charge_ledger set status = $3, needs_staff = false, retry_on = null, updated_at = now()
          where membership_id = $1 and period_on = $2::date and status in ('failed', 'pending')`, [line.membershipId, line.dueOn, row.status]);
    }
    return;
  }
  const saved = await client.query(
    `insert into billing_charge_ledger
       (membership_id, location_id, period_on, invoice_number, amount_cents, fee_cents, status, needs_staff, retry_on, failure_reason,
        first_failed_on, gateway_trans_id, gateway_code, automatic_retries)
     values ($1, $2, $3::date, $4, $5, $6, $7, $8, $9::date, $10, $11::date, $12, $13, $14)
     on conflict (membership_id, period_on) do update
        set invoice_number = excluded.invoice_number, amount_cents = excluded.amount_cents, fee_cents = excluded.fee_cents, status = excluded.status,
            needs_staff = excluded.needs_staff, retry_on = excluded.retry_on, failure_reason = excluded.failure_reason,
            first_failed_on = coalesce(billing_charge_ledger.first_failed_on, excluded.first_failed_on),
            gateway_trans_id = coalesce(excluded.gateway_trans_id, billing_charge_ledger.gateway_trans_id),
            gateway_code = excluded.gateway_code, automatic_retries = excluded.automatic_retries, updated_at = now()
      where billing_charge_ledger.status <> 'charged'
        and (excluded.status <> 'pending' or billing_charge_ledger.status = 'failed')
     returning id`,
    [line.membershipId, line.locationId, line.dueOn, line.invoiceNumber, row.amountCents, row.feeCents ?? 0, row.status, row.needsStaff ?? false,
      row.retryOn ?? null, row.reason?.replace(/\d{13,19}/g, '[redacted]').slice(0, 500) ?? null, row.firstFailedOn ?? null, row.transactionId ?? null,
      row.code ?? null, Math.min(row.retries ?? 0, 8)],
  );
  if (!saved.rowCount) throw new Changed();
}

/** Another payment, or a credit, covered this bill. */
export async function settleLine(ctx: RunContext, line: PlanLine, first?: (client: Sql) => Promise<void>): Promise<RunLine> {
  const itemId = await withTx(ctx.pool, async client => {
    // Before anything else, like a hold being placed, or the two could wait for each other.
    if (line.membershipId) await lockHolds(client, line.membershipId);
    if (first) await first(client);
    if (line.kind === 'due') await lockDue(client, line);
    const id = await saveItem(client, ctx, line, { status: 'settled', needsStaff: false });
    await useCredit(client, line, ctx);
    await saveLedger(client, line, { status: 'settled', amountCents: line.tuitionCents });
    if (line.kind === 'due' && line.moveTo) await setBillDate(client, { scheduleId: line.scheduleId, to: line.moveTo, billedThrough: line.dueOn });
    await closeRescueForBill(client, { itemId: id, locationId: line.locationId, invoiceNumber: line.invoiceNumber }, line.reason === 'account_credit' ? 'Covered by a credit.' : 'Paid another way.');
    return id;
  });
  return runLine(line, 'settled', { itemId });
}

/** The payment may have been given back between the plan and now. Refunds of it wait until this is saved. */
export async function stillPaid(client: Sql, line: PlanLine): Promise<void> {
  for (const part of line.settledWith.filter(row => row.source === 'ledger').sort((a, b) => a.ref.localeCompare(b.ref))) {
    await lockPayment(client, part.ref);
    // Part of it given back on purpose still counts, as long as some of it is here.
    const { left } = (await client.query(
      `select (select case when coalesce(sum(p.amount_cents), 0) <= 0 then 0 else sum(p.amount_cents) filter (where p.entry_type not in ('refund', 'void')) end
                 from manual_payments p where (p.payment_ref = $1::uuid or p.refund_of = $1::uuid) and p.status = 'paid' and p.kind = any($2::text[]))
            - (select coalesce(sum((x->>'cents')::int), 0) from recurring_billing_items i, jsonb_array_elements(i.settled_with) x
                where i.settled_with @> jsonb_build_array(jsonb_build_object('source', 'ledger', 'ref', $1::text)) and x->>'source' = 'ledger' and x->>'ref' = $1::text) as left`,
      [part.ref, TUITION_KINDS],
    )).rows[0];
    if (Number(left) < part.cents) throw new Changed();
  }
}

/** Leave a bill for a person, and let later months go on. */
async function saveDecision(ctx: RunContext, line: PlanLine): Promise<RunLine> {
  // It waits as it is, and goes on the day split payments are turned on again.
  if (line.reason === 'split_off') return runLine(line, 'decision');
  if (line.share) {
    // Only this payer's share. The bill, and the other share, are left as they are.
    await ctx.pool.query(
      `update recurring_billing_shares set needs_staff = true, retry_on = null, updated_at = now()
        where id = $1 and status in ('due', 'declined', 'error') and (not needs_staff or retry_on is not null)`, [line.share.id]);
    return runLine(line, 'decision');
  }
  if (line.kind === 'retry') {
    // Cancelled, on hold, partly paid, or no card since the decline: still owed, no longer tried by itself.
    await ctx.pool.query(`update recurring_billing_items set needs_staff = true, retry_on = null, updated_at = now() where id = $1 and not needs_staff`, [line.itemId]);
    return runLine(line, 'decision');
  }
  if (!line.moveTo) return runLine(line, 'decision');
  const moveTo = line.moveTo;
  const itemId = await withTx(ctx.pool, async client => {
    if (line.membershipId) await lockHolds(client, line.membershipId);
    // The part the family did pay is saved with the bill, so only the rest is owed.
    await stillPaid(client, line);
    await lockDue(client, line);
    const id = await saveItem(client, ctx, line, { status: 'skipped', needsStaff: true });
    await useCredit(client, line, ctx);
    // GymDesk's month may be paid there, so it is not called owed here.
    if (line.reason !== 'before_start') {
      await saveLedger(client, line, { status: 'failed', amountCents: line.tuitionCents, needsStaff: true, reason: line.reason, firstFailedOn: ctx.on });
    }
    await setBillDate(client, { scheduleId: line.scheduleId, to: moveTo, billedThrough: line.dueOn });
    return id;
  });
  return runLine(line, 'decision', { itemId });
}

export async function skipLine(ctx: RunContext, line: PlanLine): Promise<RunLine> {
  if (line.kind === 'due' && line.moveTo) {
    const moveTo = line.moveTo;
    await withTx(ctx.pool, async client => {
      await lockDue(client, line);
      if (line.reason === 'on_hold' && line.membershipId) {
        const sameBill = await markHoldMove(client, line.membershipId, line.dueOn, moveTo);
        await moveWithHold(client, { scheduleId: line.scheduleId, membershipId: line.membershipId, from: line.dueOn, to: moveTo, sameBill });
      }
      await setBillDate(client, { scheduleId: line.scheduleId, to: moveTo, billedThrough: line.reason === 'on_hold' ? null : line.dueOn });
    });
  }
  return runLine(line, plannedStatus(line));
}

type Claim = { itemId: string; attempt: number; firstFailedOn: string | null; /** The family's list did not have this month before this try. */ newRow: boolean };

/** Take the bill before the card is charged. Changed when it was already taken, or is not what the plan saw. */
async function claimLine(ctx: RunContext, line: PlanLine, pastLimit: boolean): Promise<Claim | Changed> {
  const method = line.method!;
  const values = [ctx.runId, line.tuitionCents, line.feeCents, line.totalCents, ctx.now.toISOString(), method.profileId, method.label, line.creditCents, method.merchantLocationId, line.payer?.guardianId ?? null];
  try {
    return await withTx(ctx.pool, async client => {
      if (line.kind === 'due') {
        if (line.membershipId) await lockHolds(client, line.membershipId);
        await stillPaid(client, line);
        await lockDue(client, line);
      }
      if (!(await methodStillChosen(client, line, ctx.on))) throw new Changed('method_changed');
      if (await newCredit(client, line, ctx.on)) throw new Changed('credit_changed');
      if (!(await takeRoom(client, line, ctx.on)) && !pastLimit) throw new Changed('over_day_cap');
      const row = (line.itemId
        ? await client.query(
          `update recurring_billing_items
              set run_id = $1, amount_cents = $2, fee_cents = $3, total_cents = $4, attempted_at = $5, payment_profile_id = $6, method_label = $7, credit_cents = $8, merchant_location_id = $9, payer_guardian_id = $10,
                  status = 'planned', live_claim = true, attempt_count = attempt_count + 1, needs_staff = false, retry_on = null, reason = null, notification_status = null, updated_at = now()
            where id = $11 and status in ('declined', 'error', 'skipped') and attempt_count = $12 and attempt_count < 9
            returning id::text as id, attempt_count, first_failed_on::text as first_failed_on`,
          [...values, line.itemId, line.attempt - 1],
        )
        : await client.query(
          `insert into recurring_billing_items
             (run_id, amount_cents, fee_cents, total_cents, attempted_at, payment_profile_id, method_label, credit_cents, merchant_location_id, payer_guardian_id,
              schedule_id, bill_date, location_id, membership_id, rate_source, settled_with, status, live_claim, attempt_count)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::date, $13, $14, $15, $16::jsonb, 'planned', true, 1)
           on conflict (schedule_id, bill_date) do update
              set run_id = excluded.run_id, amount_cents = excluded.amount_cents, fee_cents = excluded.fee_cents, total_cents = excluded.total_cents,
                  attempted_at = excluded.attempted_at, payment_profile_id = excluded.payment_profile_id, method_label = excluded.method_label, credit_cents = excluded.credit_cents, merchant_location_id = excluded.merchant_location_id, payer_guardian_id = excluded.payer_guardian_id,
                  rate_source = excluded.rate_source, settled_with = recurring_billing_items.settled_with || excluded.settled_with, status = 'planned', live_claim = true, attempt_count = 1, reason = null, notification_status = null, updated_at = now()
            where not recurring_billing_items.live_claim and not recurring_billing_items.needs_staff
              and recurring_billing_items.status in ('planned', 'skipped', 'missing_profile', 'error')
           returning id::text as id, attempt_count, first_failed_on::text as first_failed_on`,
          [...values, line.scheduleId, line.dueOn, line.locationId, line.membershipId, line.rateSource, JSON.stringify(line.settledWith)],
        )).rows[0];
      if (!row) throw new Changed();
      await useCredit(client, line, ctx);
      const known = await client.query(`select 1 from billing_charge_ledger where membership_id = $1 and period_on = $2::date`, [line.membershipId, line.dueOn]);
      await saveLedger(client, line, { status: 'pending', amountCents: line.totalCents, feeCents: line.feeCents, retries: line.attempt - 1 });
      if (line.kind === 'due') await setBillDate(client, { scheduleId: line.scheduleId, to: line.moveTo || line.nextOn!, billedThrough: line.dueOn });
      return { itemId: String(row.id), attempt: Number(row.attempt_count), firstFailedOn: asDay(row.first_failed_on), newRow: !known.rows.length };
    });
  } catch (err) {
    // 23505: another schedule for the same membership and date got there first.
    if (err instanceof Changed) return err;
    if ((err as { code?: string }).code === '23505') return new Changed();
    throw err;
  }
}

/**
 * Answers about the school's card account: login not valid or not active (13), no bank payments (18),
 * not set up right at the bank (30, 31, 34, 35, 38, 43), not allowed (87, 103, 123).
 */
const ACCOUNT_CODES = new Set(['13', '18', '30', '31', '34', '35', '38', '43', '87', '103', '123']);

/**
 * What a failed charge call means for the money. setup: nobody at this school can be charged.
 * record: the account or the saved payment method record is wrong, so no card was asked.
 * Neither says anything about the family's card.
 */
export function chargeOutcome(err: unknown): 'declined' | 'unconfirmed' | 'setup' | 'record' {
  if (!(err instanceof CrmError) || chargeUnconfirmed(err)) return 'unconfirmed';
  const code = String(err.details?.gatewayCode ?? '');
  if (['charges_disabled', 'live_disabled', 'bad_mode', 'gateway_credentials_missing', 'fetch_unavailable'].includes(err.code)) return 'setup';
  // The school's Authorize.net login was refused. The family's card is fine.
  if (/^E0000[5-9]$|^E0001[01]$/.test(code)) return 'setup';
  // E00027 is how Authorize.net says the card was declined. Any other E code is about the request, like E00040, record not found.
  return ACCOUNT_CODES.has(code) || (/^E\d{5}$/.test(code) && code !== 'E00027') ? 'record' : 'declined';
}

/**
 * Charge one line that the plan, or a person, said to charge. The caller has checked every rule.
 * `pastLimit`: an owner pressed Charge now for this one bill, which may go past a daily limit.
 */
export async function chargeLine(ctx: RunContext, line: PlanLine, { pastLimit = false } = {}): Promise<RunLine> {
  const method = line.method;
  if (!method || !(line.totalCents > 0) || (line.kind === 'due' && !(line.moveTo || line.nextOn))) return runLine(line, plannedStatus(line));
  const claim = await claimLine(ctx, line, pastLimit);
  if (claim instanceof Changed) return changedLine(line, claim);
  const done = { itemId: claim.itemId, attempt: claim.attempt, reason: null };
  let approved: { transactionId?: string | null } | null = null;
  let failure: unknown = null;
  try {
    approved = await (ctx.deps.attemptCharge || attemptCharge)(ctx.env, {
      customerProfileId: method.customerProfileId,
      paymentProfileId: method.paymentProfileId,
      amountCents: line.totalCents,
      invoiceNumber: gatewayInvoiceNumber(line.invoiceNumber, claim.attempt),
      locationId: line.locationId,
      // Where the method is saved. For a Go Ninja bill that can be an LVLUP account. See goninja-card.ts.
      merchantLocationId: method.merchantLocationId,
      paymentProfileType: method.type,
    }, { fetch: ctx.deps.fetch });
  } catch (err) {
    failure = err;
  }
  if (approved) {
    const transactionId = approved.transactionId && approved.transactionId !== '0' ? String(approved.transactionId) : null;
    await finishCharged(ctx, line, claim, transactionId);
    return runLine(line, 'charged', { ...done, transactionId });
  }
  // A notice from Authorize.net can confirm the charge while this run still waits for the answer.
  const confirmed = async (saved: Finished): Promise<RunLine | null> => {
    if (saved.done) return null;
    await finishCharged(ctx, line, claim, saved.transactionId);
    return runLine(line, 'charged', { ...done, transactionId: saved.transactionId });
  };
  const outcome = chargeOutcome(failure);
  const reason = (failure instanceof Error ? failure.message : 'No answer').replace(/\d{13,19}/g, '[redacted]').slice(0, 500);
  const code = failure instanceof CrmError ? String(failure.details?.gatewayCode ?? failure.code) : null;
  if (outcome === 'unconfirmed') {
    return await confirmed(await finishItem(ctx.pool, line, claim.itemId, { status: 'unconfirmed', needsStaff: true, reason }))
      ?? runLine(line, 'unconfirmed', { ...done, reason });
  }
  if (outcome === 'setup' || outcome === 'record') {
    const why = code === 'E00040' ? 'record_not_found' : reason;
    return await confirmed(await finishItem(ctx.pool, line, claim.itemId, { status: 'error', needsStaff: true, reason: why, code, notAsked: { newRow: claim.newRow } }))
      ?? runLine(line, 'error', { ...done, reason: why, stops: outcome });
  }
  const firstFailedOn = claim.firstFailedOn || ctx.on;
  const retryOn = claim.attempt >= 9 ? null : ctx.config.retryDays.map(days => addDays(firstFailedOn, days)).find(day => day > ctx.on) ?? null;
  const paid = await confirmed(await finishItem(ctx.pool, line, claim.itemId, {
    status: 'declined', needsStaff: !retryOn, retryOn, reason, code, firstFailedOn, retries: claim.attempt - 1,
  }));
  if (paid) return paid;
  await followDecline(ctx, line, claim, { reason, retryOn, firstFailedOn });
  return runLine(line, 'declined', { ...done, reason, retryOn });
}

type Finished = { done: true } | { done: false; transactionId: string | null };

/**
 * Save what the gateway said. A bill that is already marked charged is left alone and its
 * transaction comes back. A failure here leaves the claim, which the next run reports as unconfirmed.
 */
export async function finishItem(pool: SqlPool, line: PlanLine, itemId: string, row: {
  status: 'declined' | 'error' | 'unconfirmed'; needsStaff: boolean; retryOn?: string | null; reason: string; code?: string | null; firstFailedOn?: string | null; retries?: number;
  /** No card was asked, so this was not a try, and a family with nothing owed before still has nothing past due. */
  notAsked?: { newRow: boolean };
}): Promise<Finished> {
  return withTx(pool, async (client): Promise<Finished> => {
    const item = (await client.query(`select status, gateway_transaction_id from recurring_billing_items where id = $1 for update`, [itemId])).rows[0];
    if (item?.status === 'charged') return { done: false, transactionId: item.gateway_transaction_id == null ? null : String(item.gateway_transaction_id) };
    await client.query(
      `update recurring_billing_items
          set status = $2, needs_staff = $3, retry_on = $4::date, reason = $5, first_failed_on = coalesce(first_failed_on, $6::date),
              attempt_count = greatest(0, attempt_count - $7), updated_at = now()
        where id = $1`,
      [itemId, row.status, row.needsStaff, row.retryOn ?? null, row.reason, row.firstFailedOn ?? null, row.notAsked ? 1 : 0],
    );
    if (row.notAsked?.newRow) {
      await client.query(`delete from billing_charge_ledger where membership_id = $1 and period_on = $2::date and status = 'pending'`, [line.membershipId, line.dueOn]);
      return { done: true };
    }
    // An unclear charge stays pending: it is neither paid nor owed until somebody has looked.
    if (row.status === 'unconfirmed') {
      await client.query(
        `update billing_charge_ledger set needs_staff = true, failure_reason = $3, updated_at = now() where membership_id = $1 and period_on = $2::date and status = 'pending'`,
        [line.membershipId, line.dueOn, row.reason],
      );
    } else {
      await saveLedger(client, line, {
        status: 'failed', amountCents: line.totalCents, feeCents: line.feeCents, needsStaff: row.needsStaff, retryOn: row.retryOn, reason: row.reason,
        code: row.code, firstFailedOn: row.firstFailedOn, retries: row.retries,
      });
    }
    return { done: true };
  });
}

/** Money moved. Save it in the ledger first, then everything that reads from it. */
export async function finishCharged(ctx: RunContext, line: PlanLine, claim: { itemId: string; attempt: number }, transactionId: string | null): Promise<void> {
  const { pool } = ctx;
  await recordGatewayPayment(pool, {
    claimKey: recurringClaimKey(line.scheduleId, line.dueOn),
    locationId: line.locationId,
    merchantLocationId: line.method?.merchantLocationId || line.merchantLocationId,
    memberId: line.memberId,
    familyId: line.familyId,
    membershipId: line.membershipId,
    paidOn: ctx.on,
    periodOn: line.dueOn,
    method: line.method?.type || 'card',
    methodLabel: line.method?.label || null,
    transactionId,
    invoiceNumber: gatewayInvoiceNumber(line.invoiceNumber, claim.attempt),
    customerProfileId: line.method?.customerProfileId || null,
    paymentProfileId: line.method?.paymentProfileId || null,
    brand: line.method?.brand || null,
    last4: line.method?.last4 || null,
    source: 'recurring',
    ...(line.payer?.guardianId ? { payerGuardianId: line.payer.guardianId } : {}),
    lines: [{
      category: isGoNinjaAfterschool(line.locationId, line.planName) ? 'gn_after_school' : line.locationId.startsWith('goninja') ? 'gn_classes' : 'tuition',
      // The amount is what was collected. The credit is said, never booked as money.
      description: creditedDescription(line.planName || 'Tuition', line.creditCents),
      amountCents: line.tuitionCents,
      feeCents: line.feeCents,
    }],
  });
  try {
    await withTx(pool, async client => {
      const before = (await client.query(`select status from recurring_billing_items where id = $1 for update`, [claim.itemId])).rows[0];
      await client.query(
        `update recurring_billing_items
            set status = 'charged', gateway_transaction_id = coalesce($2, gateway_transaction_id), needs_staff = false, retry_on = null, reason = null, updated_at = now()
          where id = $1`,
        [claim.itemId, transactionId],
      );
      // A notice from Authorize.net may have closed the bill first, and its ledger row with it.
      if (before?.status !== 'charged') {
        await saveLedger(client, line, { status: 'charged', amountCents: line.totalCents, feeCents: line.feeCents, transactionId, retries: claim.attempt - 1 });
      }
      await closeRescueForBill(client, { itemId: claim.itemId, locationId: line.locationId, invoiceNumber: line.invoiceNumber }, 'The card went through.');
    });
  } catch (err) {
    console.error(JSON.stringify({ event: 'recurring_charge_not_marked', itemId: claim.itemId, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    return;
  }
  await tellFamily(ctx, claim.itemId, followUp => sendTuitionReceipts(pool, followUp, {
    ...billOf(line, ctx.on), transactionId, feeCents: line.feeCents, items: creditedItems(line.planName || 'Tuition', line),
  }, true), []); // One try, so a mail service in trouble does not hold up the charges. sendLateReceipts tries again.
}

async function followDecline(ctx: RunContext, line: PlanLine, claim: Claim, decline: { reason: string; retryOn: string | null; firstFailedOn: string }): Promise<void> {
  const last4 = line.method?.last4 ?? null;
  try {
    await closeCardTasks(ctx.pool, line.invoiceNumber);
    await openRescueFromDecline(ctx.pool, ctx.env, {
      locationId: line.locationId, memberId: line.memberId, familyId: line.familyId, membershipId: line.membershipId, invoiceNumber: line.invoiceNumber,
      amountCents: line.totalCents, declinedOn: decline.firstFailedOn, declineReason: decline.reason, cardLast4: last4, attempt: claim.attempt,
      nextRetryOn: decline.retryOn, recurringItemId: claim.itemId,
    });
  } catch {
    // The bill itself is already on the staff list.
  }
  // Every try that is declined, first, middle, and last. Off only while billing is off.
  if (!ctx.config.declineNotices) return;
  await tellFamily(ctx, claim.itemId, followUp => sendDeclineNotice(ctx.pool, followUp, { ...billOf(line, ctx.on), attempt: claim.attempt, retryOn: decline.retryOn }));
}

/**
/**
 * What a saved card means for a bill this run does not charge. When no method works, a family whose
 * card has expired is told once, and the desk gets one task when there is no card at all. It is looked
 * at again each morning until the bill is late, and both keep the bill's own key, so nobody hears
 * twice. The email says a new card is all it takes: the next run charges it, or the bill waits under
 * Needs attention, and the desk gets a task that says so.
 */
async function tellAboutCard(ctx: RunContext, line: PlanLine): Promise<void> {
  try {
    const late = line.reason === 'late' || line.reason === 'older_period';
    if ((late || line.reason === 'declined') && line.method) await askToChargeNewCard(ctx.pool, billOf(line, line.billOn), line.itemId);
    else if (line.noMethod === 'card_expired') await askAboutExpiredCard(ctx.pool, billOf(line, line.billOn), late || addDays(line.dueOn, ctx.config.maxDaysLate) < ctx.on);
    if (!line.needsCard) return;
    const now = await switchesNow(ctx.pool, line.merchantLocationId);
    if (!now.on || !now.schoolOn) return;
    const { expired } = line.needsCard;
    const bill = { ...billOf(line, line.billOn), method: expired, beforeCardFee: line.needsCard.addsFee };
    if (!expired) await askForSavedCard(ctx.pool, bill);
    else if (ctx.config.declineNotices) await sendDeclineNotice(ctx.pool, followUpOf(ctx), { ...bill, attempt: line.attempt, retryOn: null, expired: true, cardId: expired.profileId });
  } catch (err) {
    // The bill waits either way, and the next run tells them.
    notSent(err);
  }
}

/** A receipt or notice never changes what happened to the money. */
async function tellFamily(ctx: RunContext, itemId: string, send: (followUp: FollowUpDeps) => Promise<string>, retryWaits?: number[]): Promise<void> {
  const work = (async () => {
    try {
      const status = await send({ ...followUpOf(ctx), ...(retryWaits ? { retryWaits } : {}) });
      // Whoever is sending it writes it down.
      if (status === 'sending') return;
      await ctx.pool.query(`update recurring_billing_items set notification_status = $2 where id = $1`, [itemId, status]);
    } catch {
      // Nothing to undo.
    }
  })();
  await work;
}

const notSent = (err: unknown) => console.error(JSON.stringify({ event: 'late_tuition_emails_failed', message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));

export const followUpOf = (ctx: { deps: DailyRunDeps; env: RecurringBillingEnv; pool: SqlPool }) =>
  ({ ...(ctx.deps.followUp || followUpDepsFromEnv(ctx.env, ctx.pool)), ...(ctx.deps.clock ? { clock: ctx.deps.clock } : {}) });

/** Goes on from the time a run was given. */
const clockFrom = (start: Date) => { const began = Date.now(); return () => new Date(start.getTime() + Date.now() - began); };

/** Claims whose run stopped before an answer was saved. Paid if the ledger has the payment, otherwise unclear. */
export async function closeStaleClaims(pool: SqlPool, now: Date): Promise<number> {
  const rows = (await pool.query(
    `update recurring_billing_items i
        set status = case when p.payment_ref is null then 'unconfirmed' else 'charged' end,
            needs_staff = p.payment_ref is null,
            gateway_transaction_id = coalesce(i.gateway_transaction_id, p.gateway_trans_id),
            reason = case when p.payment_ref is null then 'The run stopped before an answer came back.' end, updated_at = now()
       from recurring_billing_items o
       left join manual_payments p on p.claim_key = 'recurring:' || o.schedule_id || ':' || to_char(o.bill_date, 'YYYY-MM-DD') and p.entry_type = 'payment' and p.line_no = 1
      where o.id = i.id and i.live_claim and i.status in ('planned', 'unconfirmed')
        and (p.payment_ref is not null or (i.status = 'planned' and coalesce(i.attempted_at, i.updated_at) < $1))
      returning i.membership_id, i.bill_date::text as bill_date, i.status, i.gateway_transaction_id`,
    [new Date(now.getTime() - STALE_MS).toISOString()],
  )).rows;
  for (const row of rows) {
    await pool.query(
      `update billing_charge_ledger set status = $3, needs_staff = $4, gateway_trans_id = coalesce(gateway_trans_id, $5), updated_at = now()
        where membership_id = $1 and period_on = $2::date and status = 'pending'`,
      [row.membership_id, row.bill_date, row.status === 'charged' ? 'charged' : 'pending', row.status !== 'charged', row.gateway_transaction_id],
    );
  }
  return rows.length + await closeStaleShares(pool, new Date(now.getTime() - STALE_MS));
}

export async function startRun(pool: SqlPool, input: { on: string; mode: 'dry_run' | 'live'; triggeredBy: 'cron' | 'manual'; actorEmail: string | null; locationIds: string[] }): Promise<string> {
  return String((await pool.query(
    `insert into recurring_billing_runs (run_date, mode, triggered_by, actor_email, location_ids) values ($1::date, $2, $3, $4, $5) returning id`,
    [input.on, input.mode, input.triggeredBy, input.actorEmail, input.locationIds],
  )).rows[0].id);
}

function totalsOf(lines: RunLine[]) {
  const of = (...statuses: LineStatus[]) => lines.filter(line => statuses.includes(line.status));
  // One bill in the counts, and each payer's own charge in the money.
  const money = lines.flatMap(line => line.shares || [line]);
  const cents = (...statuses: LineStatus[]) => money.filter(line => statuses.includes(line.status)).reduce((sum, line) => sum + line.totalCents, 0);
  const partPaid = lines.filter(line => line.shares?.some(share => share.status === 'charged' || share.status === 'settled')
    && line.shares.some(share => share.status !== 'charged' && share.status !== 'settled')).length;
  return {
    plannedCount: of('planned', 'charged', 'leftover').length,
    chargedCount: of('charged').length,
    declinedCount: of('declined').length,
    skippedCount: of('skipped', 'settled', 'decision', 'opened').length,
    missingProfileCount: of('missing_profile').length,
    errorCount: of('error').length,
    unconfirmedCount: of('unconfirmed').length,
    leftoverCount: of('leftover').length,
    plannedCents: cents('planned', 'charged', 'leftover'),
    chargedCents: cents('charged'),
    /** Split bills where one payer's share is in and the other's is not. */
    ...(partPaid ? { partPaidCount: partPaid } : {}),
  };
}

export async function finishRun(pool: SqlPool, runId: string, lines: RunLine[], notes: string[]): Promise<ReturnType<typeof totalsOf> & { errorSummary: string | null }> {
  const totals = totalsOf(lines);
  // Why it stopped comes first, so a long list of small problems never cuts it off.
  const kept = [...new Set(notes)].sort((a, b) => Number(STOPS_A_RUN.has(b.split(':')[0])) - Number(STOPS_A_RUN.has(a.split(':')[0])));
  const errorSummary = kept.length ? kept.slice(0, 20).join('; ').slice(0, 1000) : null;
  await pool.query(
    `update recurring_billing_runs
        set planned_count = $2, charged_count = $3, declined_count = $4, skipped_count = $5, missing_profile_count = $6, error_count = $7,
            planned_cents = $8, charged_cents = $9, unconfirmed_count = $10, leftover_count = $11, lines = $12::jsonb, error_summary = $13, finished_at = now()
      where id = $1`,
    [runId, totals.plannedCount, totals.chargedCount, totals.declinedCount, totals.skippedCount, totals.missingProfileCount, totals.errorCount,
      totals.plannedCents, totals.chargedCents, totals.unconfirmedCount, totals.leftoverCount, JSON.stringify(lines), errorSummary],
  );
  return { ...totals, errorSummary };
}

/** Schedule ids by family, in plan order. A line with no family stands alone. */
function families(plan: BillingPlan): Array<{ scheduleIds: string[]; lines: PlanLine[] }> {
  const groups = new Map<string, PlanLine[]>();
  for (const line of plan.lines) {
    const key = line.familyId || line.scheduleId;
    groups.set(key, [...(groups.get(key) || []), line]);
  }
  return [...groups.values()].map(lines => ({ lines, scheduleIds: [...new Set(lines.map(line => line.scheduleId))] }));
}

const SCHOOL_OFF = new Set<string>(['school_billing_off', 'school_paused']);

/** Another school's account that would carry this bill. */
const carrierOf = (line: PlanLine): string | null => (line.method && line.method.merchantLocationId !== line.merchantLocationId ? line.method.merchantLocationId : null);

/** The switches as they are saved this moment. */
async function switchesNow(pool: SqlPool, merchantLocationId: string, carrier: string | null = null): Promise<{ on: boolean; schoolOn: boolean; carrierOn: boolean }> {
  const row = (await pool.query(
    `select c.enabled and not c.dry_run as on, a.tuition_billing_on and not a.billing_paused as school_on,
            $2::text is null or exists (select 1 from merchant_accounts b where b.location_id = $2 and not b.billing_paused) as carrier_on
       from recurring_billing_config c left join merchant_accounts a on a.location_id = $1 where c.id = 1`,
    [merchantLocationId, carrier],
  )).rows[0];
  return { on: row?.on === true, schoolOn: row?.school_on === true, carrierOn: row?.carrier_on === true };
}

/** This many declines in a row are not bad luck. Something is wrong with the school's account. */
export const DECLINES_IN_A_ROW = 8;
/** This many answers in a row that the account or the saved records are wrong, or that never came. */
const PROBLEMS_IN_A_ROW = 3;

/** Why the rest of a card account waits after this bill, so a wrong account does not work through every family. A bill nobody tried to charge changes nothing. */
function stopAfter(inRow: Map<string, { unclear: number; declined: number; record: number }>, account: string, result: RunLine): string | null {
  const was = inRow.get(account) || { unclear: 0, declined: 0, record: 0 };
  if (!['charged', 'declined', 'unconfirmed', 'error'].includes(result.status)) return null;
  // One that never got an answer says nothing about the ones before it.
  const now = {
    unclear: result.status === 'unconfirmed' ? was.unclear + 1 : 0,
    declined: result.status === 'declined' ? was.declined + 1 : result.status === 'unconfirmed' ? was.declined : 0,
    record: result.stops === 'record' ? was.record + 1 : result.status === 'unconfirmed' ? was.record : 0,
  };
  inRow.set(account, now);
  if (result.status === 'error' && result.stops !== 'record') return 'school_login_failed';
  if (now.record >= PROBLEMS_IN_A_ROW) return 'records_not_found';
  if (now.declined >= DECLINES_IN_A_ROW) return 'too_many_declines';
  return now.unclear >= PROBLEMS_IN_A_ROW ? 'gateway_not_answering' : null;
}

/**
 * Carry the plan out. Families stay in order. Different families, and different schools,
 * charge together up to `chargeConcurrency`. Each family is planned again just before its
 * turn, so a payment, hold, or cancellation from a moment ago counts. A batch of families
 * is planned in one read.
 */
export async function executePlan(ctx: RunContext, plan: BillingPlan, locationIds: string[]): Promise<{ lines: RunLine[]; notes: string[] }> {
  const lines: RunLine[] = [];
  const notes: string[] = [];
  const started = Date.now();
  const budget = ctx.deps.budgetMs ?? BUDGET_MS;
  const chargeCap = ctx.deps.chargeCap ?? CHARGE_CAP;
  const concurrency = Math.min(6, Math.max(1, ctx.deps.chargeConcurrency ?? CHARGE_CONCURRENCY));
  let charges = 0;
  const pause = () => off || Date.now() - started >= budget || charges >= chargeCap;
  /** Card accounts nothing more is charged on. */
  const stopped = new Set<string>();
  /** How many bills in a row went wrong on a card account, and how. */
  const inRow = new Map<string, { unclear: number; declined: number; record: number }>();
  let off = false;
  /** A school stays at one charge at a time until a charge there succeeds, so a bad account stops after the same three or eight answers as before. */
  const healthy = new Set<string>();
  /** `carrier`: the LVLUP account that takes a Go Ninja bill. Read again before every charge. */
  const stillOn = async (school: string, carrier: string | null = null): Promise<boolean> => {
    const now = await switchesNow(ctx.pool, school, carrier);
    if (now.on && now.schoolOn && now.carrierOn) return true;
    if (now.on && now.schoolOn) {
      notes.push(`lvlup_account_stopped:${school}`);
      return false;
    }
    if (!now.on) off = true;
    else stopped.add(school);
    notes.push(now.on ? `school_turned_off:${school}` : 'turned_off');
    return false;
  };
  /** `account`: the card account that was asked. */
  const count = (account: string, result: RunLine): RunLine => {
    const stop = stopAfter(inRow, account, result);
    if (stop) {
      stopped.add(account);
      notes.push(`${stop}:${account}`);
    }
    if (result.status === 'charged') healthy.add(account);
    else healthy.delete(account);
    return result;
  };
  const work = (line: PlanLine) => !line.blockedBy && (TAKES_MONEY.has(line.action) || line.action === 'settle' || !!line.moveTo || line.kind !== 'due');

  const carryFamily = async (family: { scheduleIds: string[]; lines: PlanLine[] }, fresh: PlanLine[]) => {
    for (const line of fresh) {
      const school = line.merchantLocationId;
      try {
        if (line.blockedBy) {
          const since = (SCHOOL_OFF.has(line.blockedBy) || line.blockedBy === 'lvlup_account_paused') && family.lines.some(was => was.merchantLocationId === school && work(was));
          if (since) notes.push(`${line.blockedBy === 'lvlup_account_paused' ? 'lvlup_account_stopped' : 'school_turned_off'}:${school}`);
          lines.push(runLine(line, since ? 'leftover' : 'skipped', { reason: line.blockedBy }));
        }
        else if (off) lines.push(runLine(line, TAKES_MONEY.has(line.action) ? 'leftover' : plannedStatus(line)));
        else if (line.action === 'settle') lines.push(await settleLine(ctx, line));
        else if (line.action === 'decide') {
          await tellAboutCard(ctx, line);
          lines.push(await saveDecision(ctx, line));
        }
        else if (line.action === 'skip') lines.push(await skipLine(ctx, line));
        else if (line.action === 'no_method') {
          await tellAboutCard(ctx, line);
          lines.push(runLine(line, 'missing_profile'));
        }
        else if (stopped.has(school)) lines.push(runLine(line, 'leftover'));
        else if (carrierOf(line) && stopped.has(carrierOf(line)!)) {
          notes.push(`lvlup_account_stopped:${school}`);
          lines.push(runLine(line, 'leftover'));
        }
        else if (!(await stillOn(school, carrierOf(line)))) lines.push(runLine(line, 'leftover'));
        else if (line.action === 'split') {
          lines.push(await openAndCharge(ctx, line, async (share, charge) => {
            if (off || stopped.has(school) || !(await stillOn(school))) return runLine(share, 'leftover');
            if (pause()) {
              notes.push(off ? 'turned_off' : 'out_of_time');
              return runLine(share, 'leftover');
            }
            charges += 1;
            return count(school, await charge());
          }));
        }
        else {
          if (pause()) {
            notes.push(off ? 'turned_off' : 'out_of_time');
            lines.push(runLine(line, 'leftover'));
          } else {
            charges += 1;
            lines.push(count(carrierOf(line) || school, await (line.action === 'share' ? chargeShare(ctx, line) : chargeLine(ctx, line))));
          }
        }
      } catch (err) {
        if (err instanceof Changed) lines.push(changedLine(line, err));
        else {
          lines.push(runLine(line, 'error', { reason: 'not_saved' }));
          notes.push(`not_saved:${line.scheduleId}`);
          console.error(JSON.stringify({ event: 'recurring_billing_line_failed', scheduleId: line.scheduleId, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
        }
      }
    }
  };

  const leave = (family: { lines: PlanLine[] }) => {
    lines.push(...family.lines.map(line => runLine(line, work(line) && TAKES_MONEY.has(line.action) ? 'leftover' : plannedStatus(line))));
    if (family.lines.some(work)) notes.push(off ? 'turned_off' : 'out_of_time');
  };

  const runSchool = async (schoolFamilies: Array<{ scheduleIds: string[]; lines: PlanLine[] }>) => {
    let at = 0;
    while (at < schoolFamilies.length) {
      if (pause()) {
        for (const family of schoolFamilies.slice(at)) leave(family);
        await saveProgress(ctx.pool, ctx.runId, lines);
        return;
      }
      const chargeAccount = (family: { lines: PlanLine[] }) => {
        const line = family.lines.find(one => work(one)) || family.lines[0];
        return line?.method?.merchantLocationId || line?.merchantLocationId || '';
      };
      // The first charge on an account runs alone, so a pause or a bad answer stops the next one.
      // After that account has a success, later families on it may charge together.
      const batch: typeof schoolFamilies = [];
      for (const family of schoolFamilies.slice(at)) {
        const paying = chargeAccount(family);
        const payingRow = inRow.get(paying);
        const payingStreak = (payingRow?.declined || 0) + (payingRow?.record || 0) + (payingRow?.unclear || 0);
        const open = healthy.has(paying) && payingStreak === 0 && !stopped.has(paying);
        if (!batch.length) {
          batch.push(family);
          if (!open) break;
          continue;
        }
        if (!open || batch.length >= concurrency) break;
        batch.push(family);
      }
      at += batch.length;
      const ready = batch.filter(family => family.lines.some(line => work(line) || (!!line.needsCard && !line.blockedBy)));
      for (const family of batch) {
        if (ready.includes(family)) continue;
        lines.push(...family.lines.map(line => (line.blockedBy ? runLine(line, 'skipped', { reason: line.blockedBy }) : runLine(line, plannedStatus(line)))));
        notes.push(...family.lines.flatMap(line => (line.blockedBy === 'no_own_login' ? [`no_own_login:${line.merchantLocationId}`] : [])));
      }
      if (!ready.length) continue;
      let fresh: PlanLine[] = [];
      try {
        fresh = (await planBillingRun(ctx.pool, { on: ctx.on, locationIds, scheduleIds: ready.flatMap(family => family.scheduleIds), config: ctx.config, env: ctx.env })).lines;
      } catch {
        notes.push('plan_failed');
        for (const family of ready) lines.push(...family.lines.map(line => runLine(line, 'leftover')));
        continue;
      }
      await Promise.all(ready.map(family => carryFamily(family, fresh.filter(line => family.scheduleIds.includes(line.scheduleId)))));
      await saveProgress(ctx.pool, ctx.runId, lines);
    }
  };

  const bySchool = new Map<string, Array<{ scheduleIds: string[]; lines: PlanLine[] }>>();
  for (const family of families(plan)) {
    const school = family.lines[0]?.locationId || family.lines[0]?.merchantLocationId || '';
    bySchool.set(school, [...(bySchool.get(school) || []), family]);
  }
  await Promise.all([...bySchool.values()].map(runSchool));
  return { lines, notes };
}

async function saveProgress(pool: SqlPool, runId: string, lines: RunLine[]): Promise<void> {
  const totals = totalsOf(lines);
  await pool.query(
    `update recurring_billing_runs
        set planned_count = $2, charged_count = $3, declined_count = $4, skipped_count = $5, missing_profile_count = $6, error_count = $7,
            planned_cents = $8, charged_cents = $9, unconfirmed_count = $10, leftover_count = $11, lines = $12::jsonb
      where id = $1 and finished_at is null`,
    [runId, totals.plannedCount, totals.chargedCount, totals.declinedCount, totals.skippedCount, totals.missingProfileCount, totals.errorCount,
      totals.plannedCents, totals.chargedCents, totals.unconfirmedCount, totals.leftoverCount, JSON.stringify(lines)],
  ).catch(() => undefined);
}

/** One billing pass. A dry run reads, saves the list of what would happen, and changes nothing else. */
export async function runDailyRecurringBilling(pool: SqlPool, env: RecurringBillingEnv, input: DailyRunInput, deps: DailyRunDeps = {}): Promise<DailyRunResult> {
  const now = deps.now || new Date();
  if (deps.now) deps = { ...deps, clock: clockFrom(now) };
  const today = chicagoToday(now);
  const on = input.billDate || today;
  if (!DAY.test(on)) throw new CrmError(400, 'bad_date', 'Use a date like 2027-01-05.');
  const asked = input.locationIds || [...LOCATION_IDS];
  for (const id of asked) if (!isLocationId(id)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  const locationIds = asked.filter(id => !(input.skipLocationIds || []).includes(id));
  if (!locationIds.length) throw new CrmError(400, 'bad_location', 'Unknown school.');

  const config = await loadBillingConfig(pool);
  const manualLive = input.triggeredBy === 'manual' && input.dryRun === false;
  if (manualLive) {
    if (input.confirm !== true) throw new CrmError(400, 'confirm_required', 'Confirm the total before charging.');
    if (on !== today) throw new CrmError(400, 'bad_date', 'Billing can only be run for today.');
    if (!config.enabled || config.dryRun) throw new CrmError(403, 'runner_disabled', 'Automatic billing is off. Nothing was charged.');
    if (!liveGatesOpen(env, config)) throw new CrmError(403, 'live_gates_closed', 'Card charging is off. Nothing was charged.');
  }
  const live = (manualLive || (input.triggeredBy === 'cron' && on === today)) && liveGatesOpen(env, config);
  if (live) {
    await closeStaleClaims(pool, now);
    await reopenGivenUp(pool, on);
  }

  const plan = await planBillingRun(pool, { on, locationIds, config, env });
  if (manualLive) {
    const noLogin = plan.lines.find(line => line.blockedBy === 'no_own_login');
    if (noLogin) throw new CrmError(409, 'no_own_login', `${reasonText('no_own_login')} Nothing was charged.`);
  }
  if (manualLive && (input.expectedCount != null || input.expectedCents != null)) {
    const charges = plan.lines.filter(line => TAKES_MONEY.has(line.action) && line.totalCents > 0 && !line.blockedBy);
    const cents = charges.reduce((sum, line) => sum + line.totalCents, 0);
    if (charges.length !== input.expectedCount || cents !== input.expectedCents) {
      throw new CrmError(409, 'preview_changed', 'The list changed since you looked. Check it again. Nothing was charged.', { count: charges.length, totalCents: cents });
    }
  }
  const mode = live ? 'live' : 'dry_run';
  const runId = await startRun(pool, { on, mode, triggeredBy: input.triggeredBy, actorEmail: input.actorEmail || null, locationIds });
  const planned = plan.lines.filter(line => TAKES_MONEY.has(line.action) && line.totalCents > 0 && !line.blockedBy);
  await pool.query(`update recurring_billing_runs set planned_count = $2, planned_cents = $3 where id = $1`, [runId, planned.length, planned.reduce((sum, line) => sum + line.totalCents, 0)]).catch(() => undefined);

  const carryOut = async (): Promise<DailyRunResult> => {
    let lines: RunLine[];
    let notes: string[] = [];
    const followUp = followUpOf({ deps, env, pool });
    if (live) {
      const same = plan.lines.filter(line => line.itemId && ((line.action === 'skip' && line.reason === 'retry_later') || (line.action === 'decide' && line.reason === 'declined')));
      if (config.declineNotices && same.length) await sendLateDeclines(pool, followUp, now, on, same.map(line => line.itemId!)).catch(notSent);
      await sendLateReceipts(pool, followUp, on, true).catch(notSent);
    }
    if (live) ({ lines, notes } = await executePlan({ pool, env, deps, runId, on, now, config }, plan, locationIds));
    else lines = plan.lines.map(line => runLine(line, plannedStatus(line), line.blockedBy ? { reason: line.reason || line.blockedBy } : {}));
    const totals = await finishRun(pool, runId, lines, notes);
    if (live) {
      if (config.declineNotices) await sendLateDeclines(pool, followUp, now, on).catch(notSent);
      await sendLateReceipts(pool, followUp, on).catch(notSent);
      await closeDoneBillTasks(pool).catch(notSent);
      if (input.triggeredBy === 'manual' && totals.leftoverCount > 0 && pausedForLimits(totals.errorSummary)) {
        await pool.query(
          `insert into job_runs (job, run_on, status, detail) values ('billing', $1::date, 'partial', $2::jsonb)
           on conflict (job, run_on) do update set status = 'partial', finished_at = now(), detail = excluded.detail
             where job_runs.status <> 'running'`,
          [on, JSON.stringify({ leftoverCount: totals.leftoverCount, errorSummary: totals.errorSummary, runId })],
        ).catch(() => undefined);
      }
    }
    return { id: runId, runDate: on, mode, triggeredBy: input.triggeredBy, ...totals, lines, config };
  };

  if (live && input.triggeredBy === 'manual' && deps.waitUntil) {
    deps.budgetMs = deps.budgetMs ?? WAIT_BUDGET_MS;
    deps.waitUntil(runDailyRecurringBillingCarry(carryOut, pool, runId));
    return {
      id: runId, runDate: on, mode, triggeredBy: input.triggeredBy, running: true,
      plannedCount: planned.length, chargedCount: 0, declinedCount: 0, skippedCount: 0, missingProfileCount: 0, errorCount: 0,
      unconfirmedCount: 0, leftoverCount: planned.length, plannedCents: planned.reduce((sum, line) => sum + line.totalCents, 0), chargedCents: 0,
      lines: [], errorSummary: null, config,
    };
  }
  return await carryOut();
}

async function runDailyRecurringBillingCarry(carryOut: () => Promise<DailyRunResult>, pool: SqlPool, runId: string): Promise<void> {
  try {
    await carryOut();
  } catch (err) {
    console.error(JSON.stringify({ event: 'manual_billing_failed', runId, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    await pool.query(`update recurring_billing_runs set error_summary = 'not_finished', finished_at = now() where id = $1 and finished_at is null`, [runId]).catch(() => undefined);
  }
}

/** A run that left bills it was going to charge: where, why, and how many. No school: it is not known which bills it left. `turnedOff`: nothing charges them until billing is turned on again. */
export type RunStop = { locationId: string | null; text: string; turnedOff: boolean; notReached: number; continuing?: boolean };

export const pausedForLimits = (summary: string | null) => (summary || '').split('; ').some(note => note.split(':')[0] === 'out_of_time');

/** Schools this summary says not to charge again on a later pass the same day. */
export function schoolsStoppedIn(errorSummary: string | null): string[] {
  return [...new Set((errorSummary || '').split('; ').map(note => note.split(':')).filter(([code, merchant]) => SCHOOL_STOPS.has(code) && merchant)
    .map(([, merchant]) => LOCATION_IDS.find(id => id === merchant || merchantAccountId(id, null) === merchant) ?? merchant!))];
}

export async function schoolsStoppedToday(pool: SqlPool, on: string): Promise<string[]> {
  const rows = (await pool.query(
    `select error_summary from recurring_billing_runs where run_date = $1::date and mode = 'live' and finished_at is not null`,
    [on],
  )).rows;
  return [...new Set(rows.flatMap(row => schoolsStoppedIn(row.error_summary as string | null)))];
}

function stopsOf(errorSummary: string | null, lines: RunLine[], sees: (locationId: string) => boolean = () => true): RunStop[] {
  const stops = [...new Set((errorSummary || '').split('; '))].map(note => note.split(':')).filter(([code]) => STOPS_A_RUN.has(code))
    .map(([code, merchant]) => ({ code, locationId: merchant ? LOCATION_IDS.find(id => id === merchant || merchantAccountId(id, null) === merchant) ?? merchant : null }));
  const named = new Set(stops.map(stop => stop.locationId));
  // One the day's limit or a changed price left has its own reason.
  const left = lines.filter(line => line.status === 'leftover' && (!line.reason || SCHOOL_OFF.has(line.reason)) && sees(line.locationId));
  return stops.filter(stop => stop.locationId === null || sees(stop.locationId)).flatMap(({ code, locationId }) => {
    const rest = left.filter(line => (locationId ? line.locationId === locationId : !named.has(line.locationId)));
    // One that ended for every school is told for each school it left bills at, so another school's run does not answer it.
    const schools = locationId || !rest.length ? [locationId] : [...new Set(rest.map(line => line.locationId))];
    return schools.map(school => ({ locationId: school, text: runText(code)!, turnedOff: TURNED_OFF.has(code), notReached: rest.filter(line => !school || line.locationId === school).length, ...(code === 'out_of_time' ? { continuing: true } : {}) }));
  });
}

/** A run still going is not one that ended early. No run lasts this long. */
const STILL_GOING_MS = 15 * 60 * 1000;

/**
 * The stops nobody has gotten past yet, for the top of the Billing run page: of the newest morning
 * run, and of the ones started by hand since. Charging one bill by hand does not get past a stop.
 * Another run at that school does.
 */
async function openStops(pool: SqlPool, actor: Actor, now: Date): Promise<Array<RunStop & { runId: string; runDate: string | null; triggeredBy: string }>> {
  const runs = (await pool.query(
    `select id::text as id, run_date::text as run_date, triggered_by, started_at, finished_at, error_summary, lines, location_ids from recurring_billing_runs r
      where r.mode = 'live' and r.actor_email is distinct from 'system:desk-payments' and r.run_date >= $1::date - 7 and (r.location_ids is null or r.location_ids && $2::text[])
        and r.started_at >= coalesce((select max(c.started_at) from recurring_billing_runs c where c.mode = 'live' and c.triggered_by = 'cron'), '-infinity')
      order by r.started_at desc`,
    [chicagoToday(now), seesRun(actor)],
  )).rows.map(row => ({
    id: String(row.id), runDate: asDay(row.run_date), triggeredBy: String(row.triggered_by), errorSummary: row.error_summary as string | null, lines: (Array.isArray(row.lines) ? row.lines : []) as RunLine[],
    locationIds: (Array.isArray(row.location_ids) ? row.location_ids : LOCATION_IDS).map(String).filter(id => canSeeLocation(actor, id)),
    gone: !row.finished_at && now.getTime() - new Date(row.started_at as string).getTime() > STILL_GOING_MS,
  }));
  const billed = new Set(runs.some(run => run.gone) ? (await pool.query(
    `select r.location_id as id from merchant_routes r join merchant_accounts a on a.location_id = r.merchant_location_id where a.tuition_billing_on and a.billing_start_on is not null`,
  )).rows.map(row => String(row.id)) : []);
  return runs.flatMap((run, at) => {
    const since = runs.slice(0, at);
    const passedAt = (school: string) => since.some(later => {
      const there = later.lines.filter(line => line.locationId === school);
      return there.length > 1 || there.some(line => line.status !== 'leftover' && run.lines.some(was => was.status === 'leftover' && was.scheduleId === line.scheduleId));
    });
    // A run that ended without a word left no list, so every school it was for that bills here has to be run again.
    const schools = run.locationIds.length > 1 ? run.locationIds.filter(id => billed.has(id)) : run.locationIds;
    const passed = (stop: RunStop) => (stop.locationId ? passedAt(stop.locationId) : schools.length > 0 && schools.every(passedAt));
    return stopsOf(run.gone ? 'not_finished' : run.errorSummary, run.lines, id => canSeeLocation(actor, id))
      .map(stop => (run.gone && !stop.locationId && schools.length === 1 ? { ...stop, locationId: schools[0] } : stop))
      .filter(stop => (stop.locationId !== null || run.gone || stop.notReached > 0) && !passed(stop))
      // Today's pause for time is continued by the 5-minute timer. It is not a stop that waits until tomorrow.
      .filter(stop => !(stop.continuing && run.runDate === chicagoToday(now)))
      .map(stop => ({ ...stop, runId: run.id, runDate: run.runDate, triggeredBy: run.triggeredBy }));
  });
}

const RUN_COLUMNS = `id, run_date::text as run_date, mode, triggered_by, planned_count, charged_count, declined_count, skipped_count, missing_profile_count, error_count,
  unconfirmed_count, leftover_count, planned_cents, charged_cents, started_at, finished_at, error_summary, actor_email, location_ids, lines`;

/** A person who works at one school sees that school's part of a run, with its own totals. */
function runView(row: Record<string, unknown>, actor: Actor, withLines: boolean) {
  const stamp = (value: unknown) => (value == null ? null : new Date(value as string).toISOString());
  const all = Array.isArray(row.lines) ? row.lines as RunLine[] : [];
  const mine = all.filter(line => canSeeLocation(actor, line.locationId));
  const everything = LOCATION_IDS.every(id => canSeeLocation(actor, id));
  // Read from the saved lines: it has no column of its own.
  const { partPaidCount } = totalsOf(mine);
  const saved = {
    ...(partPaidCount ? { partPaidCount } : {}),
    plannedCount: Number(row.planned_count), chargedCount: Number(row.charged_count), declinedCount: Number(row.declined_count),
    skippedCount: Number(row.skipped_count), missingProfileCount: Number(row.missing_profile_count), errorCount: Number(row.error_count),
    unconfirmedCount: Number(row.unconfirmed_count), leftoverCount: Number(row.leftover_count),
    plannedCents: Number(row.planned_cents), chargedCents: Number(row.charged_cents),
  };
  return {
    id: String(row.id),
    runDate: asDay(row.run_date),
    mode: String(row.mode),
    triggeredBy: String(row.triggered_by),
    ...(everything ? saved : totalsOf(mine)),
    startedAt: stamp(row.started_at),
    finishedAt: stamp(row.finished_at),
    errorSummary: everything && row.error_summary != null ? String(row.error_summary) : null,
    /** The same, for people. Each note is a code, or a code and a school. */
    errorText: everything && row.error_summary != null
      ? [...new Set(String(row.error_summary).split('; ').map(note => runText(note.split(':')[0])))].join(' ') : null,
    actorEmail: row.actor_email == null ? null : String(row.actor_email),
    ...(withLines ? { lines: mine } : {}),
  };
}

export function isDailyRecurringBillingPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'admin' || parts[2] !== 'billing') return false;
  if ((parts.length === 4 || parts.length === 5) && parts[3] === 'runs') return method === 'GET';
  return parts.length === 4 && parts[3] === 'run' && method === 'POST';
}

const seesRun = (actor: Actor) => LOCATION_IDS.filter(id => canSeeLocation(actor, id));

async function listRuns(pool: SqlPool, actor: Actor, search: URLSearchParams, now: Date) {
  const asked = Number(search.get('limit'));
  const limit = Number.isInteger(asked) && asked > 0 && asked <= 200 ? asked : 50;
  const config = await loadBillingConfig(pool);
  const runs = await pool.query(
    `select ${RUN_COLUMNS} from recurring_billing_runs where (location_ids is null or location_ids && $1::text[]) and actor_email is distinct from 'system:desk-payments' order by run_date desc, started_at desc limit ${limit}`,
    [seesRun(actor)],
  );
  return { status: 200, body: { config, runs: runs.rows.map(row => runView(row, actor, false)), /** Runs that stopped early and nobody has run again since. */ stopped: await openStops(pool, actor, now), today: await todayBilling(pool, actor, now, false) } };
}

type DayCounts = { chargedCount: number; chargedCents: number; declinedCount: number; errorCount: number; unconfirmedCount: number; leftoverCount: number };
type DayLine = {
  scheduleId: string; membershipId: string | null; memberId: string | null; memberNames: string; locationId: string;
  status: 'charged' | 'declined' | 'error' | 'unconfirmed' | 'leftover'; totalCents: number; reason: string | null; reasonText: string | null;
};

const emptyDay = (): DayCounts => ({ chargedCount: 0, chargedCents: 0, declinedCount: 0, errorCount: 0, unconfirmedCount: 0, leftoverCount: 0 });

/**
 * The whole billing day, not one run. Paid comes from the ledger. Declined, error, and no clear
 * answer come from the bills as they stand now, so a later retry that went through is paid, not
 * still declined. Leftover is a bill a run today did not reach and nobody has charged since.
 * A continuation run, a manual run, a single charge, and a retry all land here.
 * `continuing` is a run still going, or leftovers a time pause will charge on the next timer.
 */
async function todayBilling(pool: SqlPool, actor: Actor, now: Date, withLines: boolean) {
  const on = chicagoToday(now);
  const schools = seesRun(actor);
  const runs = (await pool.query(
    `select triggered_by, started_at, finished_at, error_summary, leftover_count, lines
       from recurring_billing_runs
      where run_date = $1::date and mode = 'live' and actor_email is distinct from 'system:desk-payments'
      order by started_at`,
    [on],
  )).rows;
  const paid = (await pool.query(
    `select location_id, count(*)::int as n, coalesce(sum(amount_cents), 0)::int as cents
       from billing_charge_ledger
      where period_on = $1::date and status = 'charged' and location_id = any($2::text[])
      group by location_id`,
    [on, schools],
  )).rows;
  const items = (await pool.query(
    `select i.schedule_id::text as schedule_id, i.membership_id::text as membership_id, i.location_id, i.status, i.reason, i.total_cents,
            (select min(mm.member_id::text) from membership_members mm where mm.membership_id = i.membership_id) as member_id,
            (select string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id)
               from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = i.membership_id) as names
       from recurring_billing_items i
      where i.bill_date = $1::date and i.location_id = any($2::text[])
        and i.status in ('charged', 'declined', 'error', 'unconfirmed', 'settled', 'waived', 'split')`,
    [on, schools],
  )).rows;
  if (!runs.length && !paid.length && !items.length) return null;
  const bySchool: Record<string, DayCounts> = {};
  const all = emptyDay();
  const schoolOf = (id: string) => (bySchool[id] ||= emptyDay());
  for (const row of paid) {
    const mine = schoolOf(String(row.location_id));
    mine.chargedCount += Number(row.n);
    mine.chargedCents += Number(row.cents);
    all.chargedCount += Number(row.n);
    all.chargedCents += Number(row.cents);
  }
  const lines: DayLine[] = [];
  const seen = new Set(items.map(row => String(row.schedule_id)));
  for (const row of items) {
    const status = String(row.status);
    if (status !== 'charged' && status !== 'declined' && status !== 'error' && status !== 'unconfirmed') continue;
    const mine = schoolOf(String(row.location_id));
    if (status === 'declined') { mine.declinedCount += 1; all.declinedCount += 1; }
    if (status === 'error') { mine.errorCount += 1; all.errorCount += 1; }
    if (status === 'unconfirmed') { mine.unconfirmedCount += 1; all.unconfirmedCount += 1; }
    if (withLines) {
      lines.push({
        scheduleId: String(row.schedule_id), membershipId: row.membership_id == null ? null : String(row.membership_id),
        memberId: row.member_id == null ? null : String(row.member_id), memberNames: String(row.names || ''),
        locationId: String(row.location_id), status, totalCents: Number(row.total_cents),
        reason: row.reason == null ? null : String(row.reason), reasonText: status === 'charged' ? null : runText(row.reason == null ? null : String(row.reason)),
      });
    }
  }
  const leftover = new Map<string, RunLine>();
  for (const run of runs) {
    for (const line of (Array.isArray(run.lines) ? run.lines : []) as RunLine[]) {
      if (line.status !== 'leftover' || !canSeeLocation(actor, line.locationId) || seen.has(line.scheduleId) || leftover.has(line.scheduleId)) continue;
      leftover.set(line.scheduleId, line);
    }
  }
  if (leftover.size) {
    const still = (await pool.query(
      `select schedule_id::text as id, status from recurring_billing_items where bill_date = $1::date and schedule_id = any($2::uuid[])`,
      [on, [...leftover.keys()]],
    )).rows;
    for (const row of still) if (String(row.status) !== 'planned') leftover.delete(String(row.id));
  }
  const leftoverNames = leftover.size && withLines ? new Map((await pool.query(
    `select mm.membership_id::text as id, string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id) as names, min(m.id::text) as member_id
       from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = any($1::uuid[]) group by 1`,
    [[...new Set([...leftover.values()].flatMap(line => line.membershipId || []))]],
  )).rows.map(item => [String(item.id), { names: String(item.names), memberId: String(item.member_id) }])) : new Map();
  for (const line of leftover.values()) {
    const mine = schoolOf(line.locationId);
    mine.leftoverCount += 1;
    all.leftoverCount += 1;
    if (withLines) {
      const named = leftoverNames.get(line.membershipId || '');
      lines.push({
        scheduleId: line.scheduleId, membershipId: line.membershipId, memberId: named?.memberId || line.memberId, memberNames: named?.names || '',
        locationId: line.locationId, status: 'leftover', totalCents: line.totalCents, reason: line.reason, reasonText: runText(line.reason) || 'Not reached yet.',
      });
    }
  }
  const last = runs[runs.length - 1];
  const going = !!(last && !last.finished_at && now.getTime() - new Date(last.started_at as string).getTime() <= STILL_GOING_MS);
  const laterRuns = runs.length > 1 || (runs.length === 1 && String(runs[0].triggered_by) !== 'cron');
  const paused = runs.some(run => run.finished_at && Number(run.leftover_count) > 0 && pausedForLimits(run.error_summary == null ? null : String(run.error_summary)));
  const continuing = going || (all.leftoverCount > 0 && paused);
  const finishedAt = !continuing && last?.finished_at ? new Date(last.finished_at as string).toISOString() : null;
  return { runDate: on, laterRuns, going, continuing, finishedAt, ...all, schools: bySchool, ...(withLines ? { lines } : {}) };
}

async function getToday(pool: SqlPool, actor: Actor, now: Date) {
  const today = await todayBilling(pool, actor, now, true);
  return { status: 200, body: today || { runDate: chicagoToday(now), laterRuns: false, going: false, continuing: false, finishedAt: null, ...emptyDay(), schools: {}, lines: [] } };
}

/** Names are joined when a run is opened, never saved with it. */
async function getRun(pool: SqlPool, actor: Actor, id: string) {
  const row = (await pool.query(
    `select ${RUN_COLUMNS} from recurring_billing_runs where id = $1 and (location_ids is null or location_ids && $2::text[])`,
    [assertUuid(id), seesRun(actor)],
  )).rows[0];
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  const view = runView(row, actor, true) as ReturnType<typeof runView> & { lines: RunLine[] };
  const names = new Map((await pool.query(
    `select mm.membership_id::text as id, string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id) as names, min(m.id::text) as member_id
       from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = any($1::uuid[]) group by 1`,
    [[...new Set(view.lines.flatMap(line => line.membershipId || []))]],
  )).rows.map(item => [String(item.id), { names: String(item.names), memberId: String(item.member_id) }]));
  return { status: 200, body: { ...view, running: !view.finishedAt, lines: view.lines.map(line => ({ ...line, memberNames: names.get(line.membershipId || '')?.names || '', memberId: names.get(line.membershipId || '')?.memberId || null, reasonText: runText(line.reason),
    ...(line.shares ? { shares: line.shares.map(share => ({ ...share, reasonText: runText(share.reason) })) } : {}) })) } };
}

const optionalInt = (value: unknown): number | undefined => (value == null || value === '' ? undefined : Number(value));

async function triggerRun(pool: SqlPool, actor: Actor, body: Record<string, unknown>, env: RecurringBillingEnv, deps: DailyRunDeps) {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  const live = body.dryRun === false;
  const locationId = String(body.locationId ?? '').trim();
  if (locationId && !isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (locationId && !canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  if (live) {
    if (actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Only an owner of every school can run billing.');
    if (!locationId) throw new CrmError(400, 'bad_location', 'Pick one school.');
    if (optionalInt(body.expectedCount) == null || optionalInt(body.expectedCents) == null) {
      throw new CrmError(400, 'confirm_required', 'Look at the list and confirm the total before charging.');
    }
  }
  const result = await runDailyRecurringBilling(pool, env, {
    billDate: body.billDate == null ? undefined : String(body.billDate),
    triggeredBy: 'manual',
    dryRun: !live,
    confirm: body.confirm === true,
    actorEmail: actor.email,
    locationIds: locationId ? [locationId] : seesRun(actor),
    expectedCount: optionalInt(body.expectedCount),
    expectedCents: optionalInt(body.expectedCents),
  }, deps);
  return { status: result.running ? 202 : 200, body: { ...result, stops: stopsOf(result.errorSummary, result.lines) } };
}

export async function handleDailyRecurringBilling(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: RecurringBillingEnv;
  deps?: DailyRunDeps;
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<{ status: number; body: unknown }> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertFinance(ctx.actor);
  try {
    if (ctx.parts.length === 5 && ctx.parts[4] === 'today') return await getToday(ctx.pool, ctx.actor, ctx.deps?.now || new Date());
    if (ctx.parts.length === 5) return await getRun(ctx.pool, ctx.actor, ctx.parts[4]);
    if (ctx.method === 'POST') return await triggerRun(ctx.pool, ctx.actor, ctx.body, ctx.env, { ...(ctx.deps || {}), ...(ctx.waitUntil ? { waitUntil: ctx.waitUntil } : {}) });
    return await listRuns(ctx.pool, ctx.actor, ctx.search, ctx.deps?.now || new Date());
  } catch (err) {
    rethrowDb(err);
  }
}
