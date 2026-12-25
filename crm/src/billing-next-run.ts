/** When the next morning run is, and whether it charges anybody. */
import { resolveChargeGateway } from './authorize.ts';
import { loadBillingConfig, loadSchoolBilling, merchantAccountId, type RecurringConfig } from './billing-plan.ts';
import { schoolChargeAllowed } from './charge-ledger.ts';
import type { ChargeEnv } from './charge-gate.ts';
import { chicagoToday } from './dates.ts';
import type { Queryable } from './payment-link.ts';

/** The morning job's time in worker/wrangler.jsonc. 6:00 AM in Wisconsin, 7:00 AM in summer. */
export const RUN_HOUR_UTC = 12;

export function nextRun(now: Date): { on: string; at: string } {
  const at = new Date(now);
  at.setUTCHours(RUN_HOUR_UTC, 0, 0, 0);
  if (at <= now) at.setUTCDate(at.getUTCDate() + 1);
  return { on: chicagoToday(at), at: at.toISOString() };
}

export function liveGatesOpen(env: ChargeEnv & { AUTHORIZENET_LIVE?: string }, config: RecurringConfig): boolean {
  if (!config.enabled || config.dryRun) return false;
  if (env.BILLING_CHARGES_ENABLED !== '1') return false;
  try {
    return resolveChargeGateway(env).mode === 'live';
  } catch {
    return false;
  }
}

/** The schools where the next morning run really charges cards. */
export async function schoolsCharging(db: Queryable, env: ChargeEnv, now: Date): Promise<(locationId: string) => boolean> {
  if (!liveGatesOpen(env, await loadBillingConfig(db))) return () => false;
  const { on } = nextRun(now);
  const schools = await loadSchoolBilling(db, on);
  return locationId => {
    const school = schools.get(merchantAccountId(locationId, null));
    return !!school?.startOn && school.startOn <= on && schoolChargeAllowed(school.gate, 'live');
  };
}

export const prettyDay = (day: string): string => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
