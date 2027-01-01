/**
 * The daily jobs, automatic billing among them, start at 6:00 AM in Wisconsin all year.
 *
 * Timers only know UTC, so there are two, at 11:00 and 12:00 UTC. In summer 11:00 is 6 AM, in
 * winter 12:00 is. The one that lands on 6 AM does the work.
 *   - 5 AM: too early. Nothing runs, the other timer comes in an hour.
 *   - 7 AM: nothing runs, except on a day whose billing never started. That happens when a release
 *     carried this code without the 11:00 timer, or replaced the timers just before 6 AM.
 *     Leftovers from a run that paused for time continue on the 5-minute timer, not here.
 * job_runs keeps each step to once a day, so two timers on one morning never do a step twice.
 */
import { chicagoHour, RUN_HOUR } from './billing-next-run.ts';
import type { DailyRunDeps } from './daily-recurring-billing.ts';
import { runDailyJobs } from './daily-jobs.ts';
import { chicagoToday } from './dates.ts';
import type { SqlPool } from './query.ts';

export type TimerEvent = { cron?: string; scheduledTime?: number };

const ONCE_A_DAY = /^(\d{1,2}) (\d{1,2}) \* \* \*$/;
const DAY_MS = 86400_000;
/** A machine's clock can be a little behind the timer. */
const CLOCK_MS = 5 * 60_000;

/**
 * What a timer is for: 'run' the daily jobs, too 'early', 'late' (7 AM or after), or 'unknown'
 * when it is not a timer that goes off once a day. The time it was set for counts, not the
 * minute the code got to run. A time that is missing or makes no sense is worked out from the timer itself.
 */
export function dailyTimer(event: TimerEvent, now = new Date()): 'run' | 'early' | 'late' | 'unknown' {
  const cron = ONCE_A_DAY.exec(event.cron || '');
  if (!cron) return 'unknown';
  const soon = new Date(now.getTime() + CLOCK_MS);
  const set = event.scheduledTime;
  const from = typeof set === 'number' && Math.abs(now.getTime() - set) < DAY_MS ? new Date(set) : soon;
  let at = new Date(from);
  at.setUTCHours(Number(cron[2]), Number(cron[1]), 0, 0);
  if (at > from) at = new Date(at.getTime() - DAY_MS);
  // The jobs work on today. A timer left over from another day goes by the clock.
  if (chicagoToday(at) !== chicagoToday(now)) at = soon;
  const hour = chicagoHour(at);
  return hour < RUN_HOUR ? 'early' : hour > RUN_HOUR ? 'late' : 'run';
}

async function billingStarted(pool: SqlPool, now: Date): Promise<boolean> {
  try {
    return !!(await pool.query(`select 1 from job_runs where job = 'billing' and run_on = $1::date`, [chicagoToday(now)])).rows.length;
  } catch {
    // Not known, so the jobs run. Each step still looks for itself whether it was done today.
    return false;
  }
}

/** Runs the daily jobs when this is their timer. Any other timer is only written to the log. */
export async function runDailyTimer(event: TimerEvent, pool: SqlPool, env: Parameters<typeof runDailyJobs>[1], deps: DailyRunDeps = {}): Promise<void> {
  const now = deps.now || new Date();
  const what = dailyTimer(event, now);
  if (what === 'unknown') {
    console.error(JSON.stringify({ event: 'unknown_timer', cron: event.cron || '' }));
    return;
  }
  if (what === 'early' || (what === 'late' && await billingStarted(pool, now))) {
    console.log(JSON.stringify({ event: 'daily_jobs_other_timer', cron: event.cron, what }));
    return;
  }
  if (what === 'late') console.error(JSON.stringify({ event: 'daily_jobs_late', cron: event.cron }));
  for (const result of await runDailyJobs(pool, env, deps)) {
    console[result.status === 'failed' ? 'error' : 'log'](JSON.stringify({ event: 'daily_job', ...result }));
  }
}
