/** When the next morning run is, whether it charges anybody, and putting a failed bill back for it. */
import { resolveChargeGateway } from './authorize.ts';
import { queueRetry } from './billing-items.ts';
import { loadBillingConfig, loadSchoolBilling, merchantAccountId, type RecurringConfig } from './billing-plan.ts';
import { schoolChargeAllowed } from './charge-ledger.ts';
import type { ChargeEnv } from './charge-gate.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import type { Sql } from './query.ts';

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

/** Let the next morning run try a failed bill again. Says truthfully whether that run charges anybody. */
export async function tryNextRun(db: Sql, env: ChargeEnv, input: { itemId: string; locationId: string; actorEmail: string | null; now: Date }) {
  const today = chicagoToday(input.now);
  if (!(await queueRetry(db, input.itemId, today))) {
    throw new CrmError(409, 'not_retryable', 'This bill cannot be tried again. Check whether it was already paid or closed.');
  }
  await db.query(
    `update declined_card_rescues set next_retry_on = $2::date, retry_status = 'queued', updated_at = now() where recurring_item_id = $1 and status in ('open', 'card_updated')`,
    [input.itemId, today],
  );
  await db.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id) values ($1, 'bill_retry_queued', 'billing_item', $2, $3)`,
    [input.actorEmail, input.itemId, input.locationId],
  );
  const billingEnabled = (await schoolsCharging(db as unknown as Queryable, env, input.now))(input.locationId);
  return {
    queued: true as const,
    charged: false as const,
    billingEnabled,
    message: billingEnabled
      ? `This will be tried again with the morning billing run on ${prettyDay(nextRun(input.now).on)}. Nothing was charged now.`
      : 'Automatic billing is off at this school, so this will not be tried until it is turned on. Nothing was charged.',
  };
}
