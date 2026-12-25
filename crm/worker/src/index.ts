/**
 * lvlup-crm-api. Serves the CRM /v1 routes.
 * No custom domain is attached. Hyperdrive is preferred when the binding exists;
 * DATABASE_URL is the local fallback. Neither value is logged or returned.
 * Charges, QuickBooks, and message delivery stay off unless a later approval flips them.
 *
 * scheduled() runs the daily imported-schedule billing pass. The database config
 * defaults to enabled = false and dry_run = true, so the cron cannot charge
 * until those columns are flipped and the existing charge flags are on.
 */
import { handleWorkerRequest, type CrmWorkerEnv } from './app.ts';
import { workerLoaders } from './fixtures.ts';
import { createCrmPool, resolveDatabase } from './db.ts';
import { runDailyRecurringBillingCron } from '../../src/daily-recurring-billing.ts';
import { sweepUnrecordedPayments } from '../../src/payments-ledger.ts';
import { sweepUnrecordedRefunds } from '../../src/money-back.ts';
import { checkReturnsForSchools } from '../../src/payment-returns.ts';
import { settleReturns } from '../../src/sale-returns.ts';
import { finishPaidSales } from '../../src/shop-sales.ts';
import type { SqlPool } from '../../src/query.ts';

const loaders = workerLoaders();

export default {
  async fetch(request: Request, env: CrmWorkerEnv, ctx: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
    return handleWorkerRequest(request, env, ctx, { loaders });
  },

  async scheduled(
    _event: { cron?: string; scheduledTime?: number },
    env: CrmWorkerEnv,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<void> {
    const source = resolveDatabase(env);
    if (!source.connectionString) {
      console.error(JSON.stringify({ event: 'recurring_billing_cron_skipped', reason: 'database_unconfigured' }));
      return;
    }
    const pool = createCrmPool(source.connectionString);
    const work = (async () => {
      try {
        const result = await runDailyRecurringBillingCron(pool as unknown as SqlPool, env);
        console.log(JSON.stringify({
          event: 'recurring_billing_cron',
          runId: result.id,
          runDate: result.runDate,
          mode: result.mode,
          plannedCount: result.plannedCount,
          chargedCount: result.chargedCount,
          declinedCount: result.declinedCount,
          skippedCount: result.skippedCount,
          missingProfileCount: result.missingProfileCount,
          errorCount: result.errorCount,
        }));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'cron_failed';
        console.error(JSON.stringify({ event: 'recurring_billing_cron_failed', message }));
      }
      try {
        // Charges nobody: it only saves approved charges the ledger missed.
        const swept = await sweepUnrecordedPayments(pool as unknown as SqlPool);
        console.log(JSON.stringify({ event: 'payment_ledger_sweep', ...swept }));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'sweep_failed';
        console.error(JSON.stringify({ event: 'payment_ledger_sweep_failed', message }));
      }
      try {
        // Refunds nobody and charges nobody. The returns check does nothing until an owner turns it on.
        const swept = await sweepUnrecordedRefunds(pool as unknown as SqlPool);
        console.log(JSON.stringify({ event: 'refund_ledger_sweep', ...swept }));
        const returns = await checkReturnsForSchools(pool as unknown as SqlPool, env);
        console.log(JSON.stringify({ event: 'returns_check', ...returns }));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'returns_failed';
        console.error(JSON.stringify({ event: 'returns_check_failed', message }));
      }
      try {
        // Stock only: paid Pro Shop sales and approved returns whose last step never ran.
        const sales = await finishPaidSales(pool as unknown as SqlPool);
        console.log(JSON.stringify({ event: 'shop_sale_sweep', ...sales, returns: await settleReturns(pool as unknown as SqlPool) }));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'shop_sales_failed';
        console.error(JSON.stringify({ event: 'shop_sale_sweep_failed', message }));
      } finally {
        await pool.end().catch(() => undefined);
      }
    })();
    ctx.waitUntil(work);
    await work;
  },
};
