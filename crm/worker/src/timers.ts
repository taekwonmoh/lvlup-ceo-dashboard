/** What each of the Worker's timers does. The times are in wrangler.jsonc. */
import { runAutoCheckins } from '../../src/auto-checkin.ts';
import { runDailyJobs } from '../../src/daily-jobs.ts';
import { runFirstClassMessages } from '../../src/first-class-messages.ts';
import type { SqlPool } from '../../src/query.ts';
import type { CrmWorkerEnv } from './app.ts';

/**
 * Every 5 minutes: students with a reservation are checked in once class starts, and then the free
 * class messages whose time has come go out. Nothing else runs then, and never billing.
 */
export const AUTO_CHECKIN_CRON = '*/5 * * * *';

/** Billing is one of the daily jobs, so only a timer that goes off once a day may start them. */
const ONCE_A_DAY = /^\d{1,2} \d{1,2} \* \* \*$/;

/** One of the two going wrong must not stop the other. */
async function alone(event: string, job: () => Promise<void>): Promise<void> {
  try {
    await job();
  } catch (err) {
    console.error(JSON.stringify({ event, failed: true, error: err instanceof Error ? err.message.slice(0, 300) : 'unknown' }));
  }
}

export async function runTimer(cron: string | undefined, pool: SqlPool, env: CrmWorkerEnv): Promise<void> {
  if (cron === AUTO_CHECKIN_CRON) {
    await alone('auto_checkin', async () => {
      const run = await runAutoCheckins(pool, env);
      if (run.checkedIn || run.already || run.refused || run.failed) {
        console[run.failed ? 'error' : 'log'](JSON.stringify({ event: 'auto_checkin', ...run }));
      }
    });
    await alone('first_class_messages', async () => {
      const run = await runFirstClassMessages(pool, env);
      if (run.sent) console.log(JSON.stringify({ event: 'first_class_messages', sent: run.sent }));
    });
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
