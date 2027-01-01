/**
 * The morning job, in order: plan changes whose day came, cancellations whose day came,
 * holds that ended, bills the desk was already paid for, tuition, upgrade welcome emails, then payments and refunds that went through but were not saved,
 * payments the bank took back, removed cards Authorize.net has not deleted yet, weekly classes that need more weeks, and Pro Shop
 * stock for paid sales and returns left half done.
 *
 * Each step runs on its own. A step that fails is logged and does not stop the next one,
 * because billing checks every member again before it charges. job_runs keeps one row per
 * step and day. Running the job again the same day is safe and picks up what was left:
 * finished steps are skipped, and failed or partial ones run again.
 *
 * Only the billing step can charge anyone, and only when the owner has turned it on. Ending holds
 * and cancellations waits for its own switch, recurring_billing_config.finish_memberships.
 */
import { loadBillingConfig } from './billing-plan.ts';
import { refreshHoldDate } from './billing-schedule.ts';
import { featureOn } from './feature-flags.ts';
import { runFamilyReferrals } from './family-referrals.ts';
import { sendEarnedEmails } from './family-referral-email.ts';
import { settleDeskBills } from './desk-settle.ts';
import { LOCATION_IDS } from './automations.ts';
import { liveGatesOpen } from './billing-next-run.ts';
import { pausedForLimits, runDailyRecurringBilling, schoolsStoppedToday, type DailyRunDeps, type RecurringBillingEnv } from './daily-recurring-billing.ts';
import { chicagoToday } from './dates.ts';
import type { ScheduleBuilderEnv } from './class-schedule.ts';
import { extendClasses } from './extend-classes.ts';
import { finishEventOrders } from './event-orders.ts';
import { finishCampOrders, sendLateCampEmails } from './gn-orders.ts';
import { sendLateSignupEmails } from './event-signup-email.ts';
import { finishPartyOrders } from './party-orders.ts';
import { forgetUnfinished } from './party-unfinished.ts';
import { FINISHED_HOLDS_SQL } from './membership-finish.ts';
import { applyDueTransfers, backFromHold } from './membership-lifecycle.ts';
import { sweepUnrecordedRefunds } from './money-back.ts';
import { followUpDepsFromEnv } from './payment-followup.ts';
import { checkReturnsForSchools } from './payment-returns.ts';
import { retryGatewayDeletes, type WalletEnv } from './payment-method-service.ts';
import { sweepUnrecordedPayments } from './payments-ledger.ts';
import { withTx, type SqlPool } from './query.ts';
import { sendLateSaleReceipts } from './sale-receipt.ts';
import { sendUpgradeWelcomes } from './upgrade-welcome-email.ts';
import { adpOn, runAdpDaily } from './adp-orders.ts';
import { settleReturns } from './sale-returns.ts';
import { runDueCancellations } from './scheduled-cancel.ts';
import { settleHeldDiscounts } from './shop-discount-store.ts';
import { finishPaidSales } from './shop-sales.ts';

/** Written to the audit log in place of a person. */
export const SYSTEM_ACTOR = 'system:daily-jobs';

export type JobResult = { job: string; status: 'done' | 'partial' | 'failed' | 'already_done' | 'running'; detail: Record<string, unknown> };

type Step = { job: string; run: () => Promise<{ partial: boolean; detail: Record<string, unknown> }> };

/** Holds with an end date are over the day after it. The student and the membership go back to active. */
export async function endFinishedHolds(pool: SqlPool, today: string): Promise<{ ended: number; failed: string[] }> {
  const due = (await pool.query(
    `select h.id::text as id, h.membership_id::text as membership_id ${FINISHED_HOLDS_SQL} order by h.end_on, h.id`,
    [today],
  )).rows;
  const failed: string[] = [];
  for (const row of due) {
    try {
      await withTx(pool, async client => {
        await client.query(`update holds set status = 'ended' where id = $1`, [row.id]);
        await client.query(`update membership_freezes set status = 'ended', updated_at = now() where hold_id = $1 and status = 'active'`, [row.id]);
        await backFromHold(client, row.membership_id, today, { early: false, holdId: row.id });
        await refreshHoldDate(client, row.membership_id);
        await client.query(
          `insert into audit_log (actor_email, action, entity_type, entity_id, location_id) select $1, 'hold_ended', 'membership', id, location_id from memberships where id = $2`,
          [SYSTEM_ACTOR, row.membership_id],
        );
      });
    } catch {
      failed.push(String(row.id));
    }
  }
  return { ended: due.length - failed.length, failed };
}

/** Take the step for today. False when it is finished, or another run is doing it now. */
async function claimStep(pool: SqlPool, job: string, on: string): Promise<'go' | 'done' | 'running'> {
  const taken = await pool.query(
    `insert into job_runs (job, run_on) values ($1, $2::date)
     on conflict (job, run_on) do update set status = 'running', attempts = job_runs.attempts + 1, started_at = now(), finished_at = null
       where job_runs.status in ('failed', 'partial') or (job_runs.status = 'running' and job_runs.started_at < now() - interval '20 minutes')
     returning id`,
    [job, on],
  );
  if (taken.rowCount) return 'go';
  return (await pool.query(`select status from job_runs where job = $1 and run_on = $2::date`, [job, on])).rows[0]?.status === 'running' ? 'running' : 'done';
}

export async function runDailyJobs(pool: SqlPool, env: RecurringBillingEnv & WalletEnv & ScheduleBuilderEnv, deps: DailyRunDeps = {}): Promise<JobResult[]> {
  const now = deps.now || new Date();
  const today = chicagoToday(now);
  const welcomeOn = await featureOn(pool, 'upgrade_welcome_email').catch(() => false);
  const adpStepOn = await adpOn(pool).catch(() => false);
  const steps: Step[] = [
    { job: 'transfers', run: async () => {
      const out = await applyDueTransfers(pool, today);
      return { partial: out.failed.length > 0, detail: { applied: out.applied, failed: out.failed } };
    } },
    // These two do nothing until an owner has seen who they would change and turned them on.
    { job: 'cancellations', run: async () => {
      if (!(await loadBillingConfig(pool)).finishMemberships) return { partial: false, detail: { off: true } };
      const out = await runDueCancellations(pool, { asOf: today, actorEmail: SYSTEM_ACTOR });
      return { partial: out.failed.length > 0, detail: { ended: out.executed.length, failed: out.failed } };
    } },
    { job: 'holds', run: async () => {
      if (!(await loadBillingConfig(pool)).finishMemberships) return { partial: false, detail: { off: true } };
      const out = await endFinishedHolds(pool, today);
      return { partial: out.failed.length > 0, detail: { ended: out.ended, failed: out.failed } };
    } },
    // Free payments a family earned by sending a new student. Before the bills are closed, so the credit is on
    // its bill at that morning's price. Does nothing while an owner has not turned it on. It charges nobody.
    { job: 'family_referrals', run: async () => {
      const out = await runFamilyReferrals(pool, { now });
      // Off: nothing is emailed until the owner has approved the words. An email that fails never holds up billing.
      const told = out.off ? {} : await sendEarnedEmails(pool, deps.followUp || followUpDepsFromEnv(env, pool)).catch(() => ({ earnedEmailsFailed: true }));
      return { partial: out.failed.length > 0, detail: { ...out, ...told } };
    } },
    // Closes bills a register payment covers, for students this app does not charge yet. It charges nobody.
    { job: 'desk_bills', run: async () => {
      const out = await settleDeskBills(pool, { now });
      return { partial: out.failed > 0, detail: { ...out } };
    } },
    // Retries of declined charges are part of the billing plan, so they follow the same rules.
    { job: 'billing', run: async () => {
      const run = await runDailyRecurringBilling(pool, env, { triggeredBy: 'cron' }, deps);
      const { id, mode, plannedCount, chargedCount, declinedCount, unconfirmedCount, skippedCount, missingProfileCount, errorCount, leftoverCount, errorSummary } = run;
      return {
        partial: leftoverCount > 0 || !!errorSummary,
        detail: { runId: id, mode, plannedCount, chargedCount, declinedCount, unconfirmedCount, skippedCount, missingProfileCount, errorCount, leftoverCount, errorSummary },
      };
    } },
    // The welcome email of an upgrade, once each. The step is only there while its switch is on, so with it off the
    // morning job is the list of steps it always was. It charges nobody, and an email that fails never holds up the steps after it.
    ...(welcomeOn ? [{ job: 'upgrade_welcome', run: async () => {
      const out = await sendUpgradeWelcomes(pool, deps.followUp || followUpDepsFromEnv(env, pool), today).catch(() => ({ welcomeEmails: 0, failed: true }));
      return { partial: false, detail: { ...out } };
    } }] : []),
    { job: 'payment_sweep', run: async () => ({ partial: false, detail: { ...await sweepUnrecordedPayments(pool) } }) },
    // Pro Shop discounts that were held for a card: applied when the payment is in the ledger, let go after a clear decline.
    // After the sweep, so a payment it just saved has its discounts before its receipt goes out. It runs with the switch off too,
    // for what was held before. It never charges, and never lets go of one whose charge is unclear.
    { job: 'shop_discounts', run: async () => ({ partial: false, detail: { ...await settleHeldDiscounts(pool) } }) },
    // Free ADP items: only there while both of its switches are on. It may place an order that is fully cleared. It never charges, emails or moves a count.
    ...(adpStepOn ? [{ job: 'adp_free_items', run: async () => { const out = await runAdpDaily(pool); return { partial: out.partial, detail: { ...out.detail } }; } }] : []),
    { job: 'event_orders', run: async () => ({ partial: false, detail: { ...await finishEventOrders(pool) } }) },
    { job: 'party_orders', run: async () => ({ partial: false, detail: { ...await finishPartyOrders(pool), ...await forgetUnfinished(pool) } }) },
    { job: 'camp_orders', run: async () => ({ partial: false, detail: { ...await finishCampOrders(pool), ...await sendLateCampEmails(pool, deps.followUp || followUpDepsFromEnv(env, pool)) } }) },
    { job: 'refund_sweep', run: async () => ({ partial: false, detail: { ...await sweepUnrecordedRefunds(pool) } }) },
    // Receipts for one-time purchases and refunds that were saved after the desk had its answer.
    { job: 'sale_receipts', run: async () => ({ partial: false, detail: { ...await sendLateSaleReceipts(pool, deps.followUp || followUpDepsFromEnv(env, pool)) } }) },
    // The same for sign-ups for an event where nothing was paid. After the receipts, which carry the others.
    { job: 'signup_emails', run: async () => ({ partial: false, detail: { ...await sendLateSignupEmails(pool, deps.followUp || followUpDepsFromEnv(env, pool)) } }) },
    // Does nothing until an owner turns it on. A school whose login failed is read again on the next run.
    { job: 'returns_check', run: async () => {
      const out = await checkReturnsForSchools(pool, env, { now, deps: { fetch: deps.fetch }, followUp: deps.followUp });
      return { partial: out.schools.some(school => school.problem), detail: { ...out } };
    } },
    // Does nothing unless a school's merchant_accounts.delete_removed_cards is on.
    { job: 'removed_cards', run: async () => {
      const out = await retryGatewayDeletes(pool, env, { gateway: { fetch: deps.fetch } });
      return { partial: out.deleted < out.tried, detail: { ...out } };
    } },
    // Only at a school that turned it on. It adds days after the last one, and never brings a class back.
    { job: 'weekly_classes', run: async () => {
      const out = await extendClasses(pool, env, { today });
      return { partial: out.failed.length > 0, detail: { ...out } };
    } },
    // Stock only. It never charges, refunds, or sends anything.
    { job: 'shop_stock', run: async () => {
      const sales = await finishPaidSales(pool);
      return { partial: sales.finished < sales.found, detail: { ...sales, returns: await settleReturns(pool) } };
    } },
  ];
  const out: JobResult[] = [];
  for (const step of steps) {
    let result: JobResult;
    try {
      const claim = await claimStep(pool, step.job, today);
      if (claim !== 'go') {
        out.push({ job: step.job, status: claim === 'done' ? 'already_done' : 'running', detail: {} });
        continue;
      }
      const done = await step.run();
      result = { job: step.job, status: done.partial ? 'partial' : 'done', detail: done.detail };
    } catch (err) {
      result = { job: step.job, status: 'failed', detail: { message: err instanceof Error ? err.message.slice(0, 300) : 'unknown' } };
    }
    out.push(result);
    try {
      await pool.query(
        `update job_runs set status = $3, finished_at = now(), detail = $4::jsonb where job = $1 and run_on = $2::date`,
        [step.job, today, result.status, JSON.stringify(result.detail)],
      );
    } catch {
      // The row stays "running" and the next run treats it as stale.
    }
  }
  return out;
}

const GOING_MS = 15 * 60_000;

/**
 * After a morning or owner run paused for time, the 5-minute timer charges the rest.
 * Same claim as the morning billing step, so two timers never charge the same bill.
 * Schools that already stopped today (declines, login, turned off) wait until tomorrow.
 */
export async function continueBillingToday(pool: SqlPool, env: RecurringBillingEnv, deps: DailyRunDeps = {}): Promise<JobResult | null> {
  const now = deps.now || new Date();
  const today = chicagoToday(now);
  const config = await loadBillingConfig(pool);
  if (!config.enabled || config.dryRun || !liveGatesOpen(env, config)) return null;

  const runs = (await pool.query(
    `select leftover_count, error_summary, started_at, finished_at, triggered_by, lines from recurring_billing_runs
      where run_date = $1::date and mode = 'live' order by started_at`,
    [today],
  )).rows as Array<{ leftover_count: number; error_summary: string | null; started_at: string; finished_at: string | null; triggered_by: string; lines: unknown }>;
  const last = runs[runs.length - 1];
  if (!last) return null;
  const age = now.getTime() - new Date(last.started_at).getTime();
  const goingFor = last.triggered_by === 'manual' ? 45_000 : GOING_MS;
  if (!last.finished_at && age <= goingFor) return { job: 'billing', status: 'running', detail: {} };
  const done = new Set(runs.flatMap(run => (Array.isArray(run.lines) ? run.lines as Array<{ scheduleId?: string; status?: string }> : [])
    .filter(line => line.status && line.status !== 'leftover' && line.status !== 'planned').map(line => String(line.scheduleId || ''))));
  const pause = [...runs].reverse().find(run => run.finished_at && Number(run.leftover_count) > 0 && pausedForLimits(run.error_summary));
  const still = pause ? (Array.isArray(pause.lines) ? pause.lines as Array<{ scheduleId?: string; status?: string; locationId?: string }> : [])
    .filter(line => line.status === 'leftover' && !done.has(String(line.scheduleId || ''))) : [];
  const paused = still.length > 0;
  const died = !last.finished_at && age > goingFor;
  if (!paused && !died) return null;

  const skip = await schoolsStoppedToday(pool, today);
  const locationIds = LOCATION_IDS.filter(id => !skip.includes(id));
  if (!locationIds.length) return null;
  if (paused && !still.some(line => !line.locationId || !skip.includes(String(line.locationId)))) return null;

  if (paused || died) {
    await pool.query(`update job_runs set status = 'partial' where job = 'billing' and run_on = $1::date and status = 'done'`, [today]);
  }
  const claim = await claimStep(pool, 'billing', today);
  if (claim !== 'go') return { job: 'billing', status: claim === 'done' ? 'already_done' : 'running', detail: {} };

  let result: JobResult;
  try {
    const run = await runDailyRecurringBilling(pool, env, { triggeredBy: 'cron', locationIds, skipLocationIds: skip }, deps);
    const { id, mode, plannedCount, chargedCount, declinedCount, unconfirmedCount, skippedCount, missingProfileCount, errorCount, leftoverCount, errorSummary } = run;
    result = {
      job: 'billing',
      status: leftoverCount > 0 || !!errorSummary ? 'partial' : 'done',
      detail: { runId: id, mode, plannedCount, chargedCount, declinedCount, unconfirmedCount, skippedCount, missingProfileCount, errorCount, leftoverCount, errorSummary, continued: true },
    };
  } catch (err) {
    result = { job: 'billing', status: 'failed', detail: { message: err instanceof Error ? err.message.slice(0, 300) : 'unknown' } };
  }
  try {
    await pool.query(
      `update job_runs set status = $3, finished_at = now(), detail = $4::jsonb where job = $1 and run_on = $2::date`,
      ['billing', today, result.status, JSON.stringify(result.detail)],
    );
  } catch {
    // The row stays "running" and the next run treats it as stale.
  }
  return result;
}
