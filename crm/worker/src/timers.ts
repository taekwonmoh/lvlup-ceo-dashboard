/** What each of the Worker's timers does. The times are in wrangler.jsonc. */
import { runAutoCheckins } from '../../src/auto-checkin.ts';
import { runDailyJobs } from '../../src/daily-jobs.ts';
import type { SqlPool } from '../../src/query.ts';
import type { CrmWorkerEnv } from './app.ts';

/** Every 5 minutes: students with a reservation are checked in once class starts. Nothing else runs then. */
export const AUTO_CHECKIN_CRON = '*/5 * * * *';

/** Billing is one of the daily jobs, so only a timer that goes off once a day may start them. */
const ONCE_A_DAY = /^\d{1,2} \d{1,2} \* \* \*$/;

export async function runTimer(cron: string | undefined, pool: SqlPool, env: CrmWorkerEnv): Promise<void> {
  if (cron === AUTO_CHECKIN_CRON) {
    const run = await runAutoCheckins(pool, env);
    if (run.checkedIn || run.already || run.refused || run.failed) {
      console[run.failed ? 'error' : 'log'](JSON.stringify({ event: 'auto_checkin', ...run }));
    }
    return;
  }
  if (!ONCE_A_DAY.test(cron || '')) {
    console.error(JSON.stringify({ event: 'unknown_timer', cron: cron || '' }));
    return;
  }
  for (const result of await runDailyJobs(pool, env)) {
    console[result.status === 'failed' ? 'error' : 'log'](JSON.stringify({ event: 'daily_job', ...result }));
  }
}
