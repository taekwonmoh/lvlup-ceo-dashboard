/**
 * The programs nobody signs up for directly, and the Legacy price that is the owner's alone.
 *
 * The owner's rules (Dec 29 2026):
 *   - "Nobody should be able to enroll straight into ADP." The Athlete Development Program, Tiger
 *     Leaders and Legacy are upgrades. A new student starts on a Standard membership, and is
 *     upgraded from their profile with Change membership. That road has the fee.
 *   - "Owners should be able to change the monthly price, and only owners." Legacy tuition is
 *     $289.00 every 4 weeks or $299.00 a month. Any other Legacy price, and any change of the price of a
 *     membership that is Legacy already, takes an owner.
 *
 * Neither rule is behind a switch. One place decides what an upgraded program is: the plan group in
 * class_access_plans (adp, tigers, legacy), or a plan name that says so. The upgrade step of Change
 * membership (upgrade-flow.ts) reads the same two things.
 */
import type { Actor } from './auth.ts';
import { cadenceOf } from './billing-plan.ts';
import { CrmError } from './errors.ts';
import { platformRoleOf } from './scope.ts';
import { LEGACY_CENTS, upgradeRhythm } from './upgrade-rules.ts';

/** A membership named for ADP, Tiger Leaders or Legacy, the way Change membership reads a plan name (assertPlanModel). */
export const TIER_NAME = /tiger[-\s]?leader|\blegacy\b|\badp\b|accelerated|athlete development/i;
/** The same test for Postgres (`~*`). \y is its word edge. */
const TIER_NAME_SQL = `'tiger[-[:space:]]?leader|\\ylegacy\\y|\\yadp\\y|accelerated|athlete development'`;
const LEGACY_NAME = /\blegacy\b/i;
const LEGACY_NAME_SQL = `'\\ylegacy\\y'`;

export const UPGRADE_GROUPS = ['adp', 'tigers', 'legacy'] as const;

/**
 * True for a plan that is an upgraded program: its group, its name, the tier the plan settings gave
 * it (plans.tier is adp, legacy or tiger_leaders), or the leadership program, which is ADP. Expects
 * the plans table as `p`.
 */
export const UPGRADE_ONLY_SQL = `(p.tier is not null or p.program::text = 'leadership' or p.name ~* ${TIER_NAME_SQL} or exists (select 1 from class_access_plans uo
    where uo.name_key = public.class_name_key(p.name) and uo.plan_group in ('adp', 'tigers', 'legacy')))`;

/** True for a plan name that is Legacy: by the class access plan list, or by its name when the list does not have it. */
const legacySql = (name: string) => `(case (select lg.plan_group from class_access_plans lg where lg.name_key = public.class_name_key(${name}))
    when 'legacy' then true else ((select lg.plan_group from class_access_plans lg where lg.name_key = public.class_name_key(${name})) is null and ${name} ~* ${LEGACY_NAME_SQL}) end)`;
/** True for a Legacy plan. Expects the plans table as `p`. */
export const LEGACY_PLAN_SQL = `(p.tier = 'legacy' or ${legacySql('p.name')})`;

/** A plan row read with `${UPGRADE_ONLY_SQL} as upgrade_only`. The name is tested here as well. */
export function isUpgradeOnly(plan: { name?: unknown; upgrade_only?: unknown; program?: unknown; tier?: unknown }): boolean {
  return plan.upgrade_only === true || !!plan.tier || String(plan.program || '') === 'leadership' || TIER_NAME.test(String(plan.name || ''));
}

/** A plan by its group and name. */
export function isLegacyPlan(name: unknown, group: string | null | undefined): boolean {
  return group === 'legacy' || (!group && LEGACY_NAME.test(String(name || '')));
}

export const UPGRADE_ONLY_WORDS = {
  staff: (name: string) => `${name} is an upgrade. Nobody signs up for it directly. Start a Standard membership. Then open the student's profile and upgrade them with Change membership.`,
  family: (name: string) => `${name} is an upgrade. Start with a Standard membership. Your school upgrades it after that.`,
};

/** Every road that makes a membership for somebody new calls this with the plan it was sent. */
export function assertNotUpgradeOnly(plan: { name?: unknown; upgrade_only?: unknown; program?: unknown; tier?: unknown }, actor?: Actor | null): void {
  if (!isUpgradeOnly(plan)) return;
  const name = String(plan.name || 'That membership');
  const staff = !!actor && (actor.role === 'staff' || actor.role === 'admin');
  throw new CrmError(409, 'upgrade_only', staff ? UPGRADE_ONLY_WORDS.staff(name) : UPGRADE_ONLY_WORDS.family(name));
}

export const isOwnerActor = (actor: Actor) => platformRoleOf(actor) === 'owner';

type Reader = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/** The membership is Legacy now: by its plan, or by a bill of it that is running or paused. */
export async function isLegacyMembership(db: Reader, membershipId: string): Promise<boolean> {
  const row = (await db.query(
    `/* legacy-price */ select (exists (select 1 from memberships ms join plans p on p.id = ms.plan_id where ms.id = $1 and ${LEGACY_PLAN_SQL})
        or exists (select 1 from imported_billing_schedules s
                    where s.membership_id = $1 and s.schedule_status in ('active', 'paused') and s.plan_name is not null and ${legacySql('s.plan_name')})) as legacy`,
    [membershipId],
  )).rows[0];
  return row?.legacy === true;
}

const money = (cents: number) => '$' + (cents / 100).toFixed(2);
/** The two set Legacy prices, in words. */
const legacySetWords = () => `${money(LEGACY_CENTS.every_4_weeks)} every 4 weeks or ${money(LEGACY_CENTS.monthly)} a month`;

export const LEGACY_PRICE_WORDS = {
  // Read when it is said, not when this file loads. upgrade-rules.ts and this file reach each other through
  // billing-plan.ts, and whichever loads first must not need the other's numbers yet.
  get set() { return `Legacy tuition is ${legacySetWords()}. Only an owner sets another Legacy price. Nothing was saved.`; },
  change: 'This is a Legacy membership. Only an owner changes its price. Nothing was changed.',
  get askOwner() { return `Only an owner sets a Legacy price that is not ${legacySetWords()}. Ask an owner to make this change.`; },
};

/**
 * Whether this Legacy price takes an owner. A student who is Legacy already: any change of what
 * they pay or how often. A student who becomes Legacy: anything but the set price for their rhythm.
 */
export function legacyPriceNeedsOwner(input: {
  wasLegacy: boolean; newCents: number; newCadence: unknown; nowCents: number | null; nowCadence: unknown;
}): boolean {
  if (input.wasLegacy) {
    const rhythm = (value: unknown) => cadenceOf(value == null ? null : String(value));
    const same = input.nowCents != null && input.nowCents === input.newCents && !!rhythm(input.nowCadence) && rhythm(input.nowCadence) === rhythm(input.newCadence);
    return !same;
  }
  const rhythm = upgradeRhythm(input.newCadence);
  return !(rhythm && input.newCents === LEGACY_CENTS[rhythm]);
}

/** The stop for a price change on a membership that is Legacy, for anybody but an owner. */
export async function assertLegacyPriceOwner(db: Reader, actor: Actor, membershipId: string | null | undefined): Promise<void> {
  if (!membershipId || isOwnerActor(actor)) return;
  if (await isLegacyMembership(db, membershipId)) throw new CrmError(403, 'legacy_owner_price', LEGACY_PRICE_WORDS.change);
}
