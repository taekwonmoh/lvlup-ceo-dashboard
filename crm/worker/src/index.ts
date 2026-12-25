/**
 * lvlup-crm-api. Serves the CRM /v1 routes.
 * No custom domain is attached. Hyperdrive is preferred when the binding exists;
 * DATABASE_URL is the local fallback. Neither value is logged or returned.
 * Charges, QuickBooks, and message delivery stay off unless a later approval flips them.
 *
 * scheduled() runs src/daily-jobs.ts at 6:00 AM in Wisconsin (src/daily-timer.ts picks the timer).
 * Its billing step only charges when the database
 * config is on (it defaults to enabled = false and dry_run = true), the school has a
 * start date, and the existing charge flags are on.
 */
import { handleWorkerRequest, type CrmWorkerEnv } from './app.ts';
import { workerLoaders } from './fixtures.ts';
import { createCrmPool, resolveDatabase } from './db.ts';
import { runDailyTimer } from '../../src/daily-timer.ts';
import type { SqlPool } from '../../src/query.ts';

const loaders = workerLoaders();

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
        await runDailyTimer(event, pool as unknown as SqlPool, env);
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
