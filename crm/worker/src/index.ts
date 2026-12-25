/**
 * lvlup-crm-api. Serves the CRM /v1 routes.
 * No custom domain is attached. Hyperdrive is preferred when the binding exists;
 * DATABASE_URL is the local fallback. Neither value is logged or returned.
 * Charges, QuickBooks, and message delivery stay off unless a later approval flips them.
 *
 * scheduled() runs src/daily-jobs.ts. Its billing step only charges when the database
 * config is on (it defaults to enabled = false and dry_run = true), the school has a
 * start date, and the existing charge flags are on.
 */
import { handleWorkerRequest, type CrmWorkerEnv } from './app.ts';
import { workerLoaders } from './fixtures.ts';
import { createCrmPool, resolveDatabase } from './db.ts';
import { runDailyJobs } from '../../src/daily-jobs.ts';
import { runFirstClassMessages } from '../../src/first-class-messages.ts';
import type { SqlPool } from '../../src/query.ts';

const loaders = workerLoaders();
const FIRST_CLASS_CRON = '*/15 * * * *';

export default {
  async fetch(request: Request, env: CrmWorkerEnv, ctx: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
    return handleWorkerRequest(request, env, ctx, { loaders });
  },

  async scheduled(
    event: { cron?: string; scheduledTime?: number },
    env: CrmWorkerEnv,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<void> {
    const source = resolveDatabase(env);
    if (!source.connectionString) {
      console.error(JSON.stringify({ event: 'daily_jobs_skipped', reason: 'database_unconfigured' }));
      return;
    }
    const pool = createCrmPool(source.connectionString);
    const work = (async () => {
      try {
        // Every 15 minutes: free first class messages that go out at a set time. Nothing else runs then.
        if (event.cron === FIRST_CLASS_CRON) {
          await runFirstClassMessages(pool as unknown as SqlPool, env);
          return;
        }
        for (const result of await runDailyJobs(pool as unknown as SqlPool, env)) {
          console[result.status === 'failed' ? 'error' : 'log'](JSON.stringify({ event: 'daily_job', ...result }));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'cron_failed';
        console.error(JSON.stringify({ event: 'daily_jobs_failed', message }));
      } finally {
        await pool.end().catch(() => undefined);
      }
    })();
    ctx.waitUntil(work);
    await work;
  },
};
