/** When the next morning run is, and whether it charges anybody. */
import { resolveChargeGateway } from './authorize.ts';
import { loadBillingConfig, loadSchoolBilling, merchantAccountId, type RecurringConfig } from './billing-plan.ts';
import { schoolChargeAllowed } from './charge-ledger.ts';
import type { ChargeEnv } from './charge-gate.ts';
import { chicagoToday } from './dates.ts';
import type { Queryable } from './payment-link.ts';

/** The morning run starts at 6:00 AM in Wisconsin all year. daily-timer.ts starts it. */
export const RUN_HOUR = 6;
/** The timers in worker/wrangler.jsonc: 6:00 AM is 11:00 UTC in summer and 12:00 UTC in winter. */
export const TIMER_HOURS_UTC = [11, 12];

const hours = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23' });
export const chicagoHour = (at: Date): number => Number(hours.format(at));

/** The first 6:00 AM after this moment. */
export function nextRun(now: Date): { on: string; at: string } {
  const timers = [0, 1].flatMap(day => TIMER_HOURS_UTC.map(hour => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + day, hour))));
  const at = timers.find(time => time > now && chicagoHour(time) === RUN_HOUR)!;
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

/** The schools where the next morning run really charges cards. `by`: the run of that day, when a school is all set and only its first day is still ahead. */
export async function schoolsCharging(db: Queryable, env: ChargeEnv, now: Date, by?: string): Promise<(locationId: string) => boolean> {
  if (!liveGatesOpen(env, await loadBillingConfig(db))) return () => false;
  const { on } = nextRun(now);
  const schools = await loadSchoolBilling(db, on);
  return locationId => {
    const school = schools.get(merchantAccountId(locationId, null));
    return !!school?.startOn && school.startOn <= (by && by > on ? by : on) && schoolChargeAllowed(school.gate, 'live');
  };
}

/**
 * The schools the CRM has taken over from GymDesk: automatic billing is on, also there, and the first
 * day has come. GymDesk bills nobody there any more. An owner's pause of the school does not change that.
 */
export async function schoolsTakenOver(db: Queryable, on = chicagoToday()): Promise<(locationId: string, merchantLocationId?: string | null) => boolean> {
  const config = await loadBillingConfig(db);
  if (!config.enabled || config.dryRun) return () => false;
  const schools = await loadSchoolBilling(db, on);
  return (locationId, merchantLocationId = null) => {
    const school = schools.get(merchantAccountId(locationId, merchantLocationId));
    return !!school?.startOn && school.startOn <= on && school.gate.liveEnabled;
  };
}

export const prettyDay = (day: string): string => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
