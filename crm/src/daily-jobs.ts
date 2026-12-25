/**
 * The morning job, in order: plan changes whose day came, cancellations whose day came,
 * holds that ended, tuition, then payments and refunds that went through but were not saved,
 * payments the bank took back, removed cards Authorize.net has not deleted yet, and Pro Shop
 * stock for paid sales and returns left half done.
 *
 * Each step runs on its own. A step that fails is logged and does not stop the next one,
 * because billing checks every member again before it charges. job_runs keeps one row per
 * step and day. Running the job again the same day is safe and picks up what was left:
 * finished steps are skipped, and failed or partial ones run again.
 *
 * Only the billing step can charge anyone, and only when the owner has turned it on.
 */
import { refreshHoldDate } from './billing-schedule.ts';
import { runDailyRecurringBilling, type DailyRunDeps, type RecurringBillingEnv } from './daily-recurring-billing.ts';
import { chicagoToday } from './dates.ts';
import { applyDueTransfers } from './membership-lifecycle.ts';
import { sweepUnrecordedRefunds } from './money-back.ts';
import { checkReturnsForSchools } from './payment-returns.ts';
import { retryGatewayDeletes, type WalletEnv } from './payment-method-service.ts';
import { sweepUnrecordedPayments } from './payments-ledger.ts';
import { withTx, type SqlPool } from './query.ts';
import { settleReturns } from './sale-returns.ts';
import { runDueCancellations } from './scheduled-cancel.ts';
import { finishPaidSales } from './shop-sales.ts';

/** Written to the audit log in place of a person. */
export const SYSTEM_ACTOR = 'system:daily-jobs';

export type JobResult = { job: string; status: 'done' | 'partial' | 'failed' | 'already_done' | 'running'; detail: Record<string, unknown> };

type Step = { job: string; run: () => Promise<{ partial: boolean; detail: Record<string, unknown> }> };

/** Holds with an end date are over the day after it. The student and the membership go back to active. */
export async function endFinishedHolds(pool: SqlPool, today: string): Promise<{ ended: number; failed: string[] }> {
  const due = (await pool.query(
    `select h.id::text as id, h.membership_id::text as membership_id
       from holds h left join membership_freezes f on f.hold_id = h.id and f.status = 'active'
      where h.status::text in ('approved', 'active') and h.end_on < $1::date and coalesce(f.auto_resume, true)
      order by h.end_on, h.id`,
    [today],
  )).rows;
  const failed: string[] = [];
  for (const row of due) {
    try {
      await withTx(pool, async client => {
        await client.query(`update holds set status = 'ended' where id = $1`, [row.id]);
        await client.query(`update membership_freezes set status = 'ended', updated_at = now() where hold_id = $1 and status = 'active'`, [row.id]);
        const more = (await client.query(
          `select 1 from holds where membership_id = $1 and status::text in ('approved', 'active') and start_on <= $2::date and (end_on is null or end_on >= $2::date) limit 1`,
          [row.membership_id, today],
        )).rowCount;
        if (!more) {
          await client.query(`update memberships set status = 'active' where id = $1 and status = 'hold'`, [row.membership_id]);
          await client.query(
            `update members m set status = 'active', hold_reason = null, hold_resume_on = null, status_changed_at = now()
               from membership_members mm
              where mm.membership_id = $1 and m.id = mm.member_id and m.status = 'hold' and (m.hold_resume_on is null or m.hold_resume_on <= $2::date)`,
            [row.membership_id, today],
          );
        }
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

export async function runDailyJobs(pool: SqlPool, env: RecurringBillingEnv & WalletEnv, deps: DailyRunDeps = {}): Promise<JobResult[]> {
  const now = deps.now || new Date();
  const today = chicagoToday(now);
  const steps: Step[] = [
    { job: 'transfers', run: async () => {
      const out = await applyDueTransfers(pool, today);
      return { partial: out.failed.length > 0, detail: { applied: out.applied, failed: out.failed } };
    } },
    { job: 'cancellations', run: async () => {
      const out = await runDueCancellations(pool, { asOf: today, actorEmail: SYSTEM_ACTOR });
      return { partial: out.failed.length > 0, detail: { ended: out.executed.length, failed: out.failed } };
    } },
    { job: 'holds', run: async () => {
      const out = await endFinishedHolds(pool, today);
      return { partial: out.failed.length > 0, detail: { ended: out.ended, failed: out.failed } };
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
    { job: 'payment_sweep', run: async () => ({ partial: false, detail: { ...await sweepUnrecordedPayments(pool) } }) },
    { job: 'refund_sweep', run: async () => ({ partial: false, detail: { ...await sweepUnrecordedRefunds(pool) } }) },
    // Does nothing until an owner turns it on. A school whose login failed is read again on the next run.
    { job: 'returns_check', run: async () => {
      const out = await checkReturnsForSchools(pool, env, { now, deps: { fetch: deps.fetch } });
      return { partial: out.schools.some(school => school.problem), detail: { ...out } };
    } },
    // Does nothing unless a school's merchant_accounts.delete_removed_cards is on.
    { job: 'removed_cards', run: async () => {
      const out = await retryGatewayDeletes(pool, env, { gateway: { fetch: deps.fetch } });
      return { partial: out.deleted < out.tried, detail: { ...out } };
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
