/** What each of the Worker's timers does. The times are in wrangler.jsonc. */
import { runDailyJobs } from '../../src/daily-jobs.ts';
import { runFirstClassMessages } from '../../src/first-class-messages.ts';
import type { SqlPool } from '../../src/query.ts';
import type { CrmWorkerEnv } from './app.ts';

/** Every 15 minutes: free first class messages that go out at a set time. Nothing else runs then. */
const FIRST_CLASS_CRON = '*/15 * * * *';

export async function runTimer(cron: string | undefined, pool: SqlPool, env: CrmWorkerEnv): Promise<void> {
  if (cron === FIRST_CLASS_CRON) {
    await runFirstClassMessages(pool, env);
    return;
  }
  for (const result of await runDailyJobs(pool, env)) {
    console[result.status === 'failed' ? 'error' : 'log'](JSON.stringify({ event: 'daily_job', ...result }));
  }
}
