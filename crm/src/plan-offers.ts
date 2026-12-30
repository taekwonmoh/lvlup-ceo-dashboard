/**
 * Which memberships staff can enroll someone into, and the words for each way to pay.
 *
 * A school sells the plans marked `offered`. Everything else in the table is an old price somebody
 * may still pay: it stays with them, and a new person gets it only when a login that sees money
 * asks for it. A school with nothing marked keeps the list it always had.
 *
 * The SQL here expects the plans table as `p`.
 */
import { canSeeMoney, type Actor } from './auth.ts';
import { stepCadence, type Cadence } from './billing.ts';
import { CrmError } from './errors.ts';
import { assertUuid, type Sql } from './query.ts';
import { assertNotUpgradeOnly, UPGRADE_ONLY_SQL } from './upgrade-only.ts';

/** How a membership somebody enrolls into can bill. */
export const TUITION_INTERVALS = ['every_4_weeks', 'monthly', 'every_6_months'];
const inSql = (list: string[]) => `(${list.map(name => `'${name}'`).join(', ')})`;

/** The school of plan `p` has marked what it sells. */
export const SCHOOL_SELLS = `exists (select 1 from plans o where o.location_id = p.location_id and o.active and o.offered)`;
/** Staff see this without asking for old prices. A school with nothing marked never listed a 6-month price. */
export const ON_THE_LIST = `(p.active and (p.offered or (not ${SCHOOL_SELLS} and p.interval::text <> 'every_6_months')))`;

export type PlanForSale = {
  id: string; name: string; program: string; amount_cents: number; interval: string;
  offered: boolean; start_on_first_checkin: boolean;
};

const PAY_WORDS: Record<string, string> = {
  every_4_weeks: 'every 4 weeks',
  monthly: 'a month',
  every_6_months: 'every 6 months, paid up front',
  weekly: 'a week',
  every_2_weeks: 'every 2 weeks',
  yearly: 'a year',
  prepaid_term: 'one time',
};
const PAY_ORDER = ['weekly', 'every_2_weeks', 'every_4_weeks', 'monthly', 'every_6_months', 'yearly', 'prepaid_term'];
const PROGRAM_ORDER = ['taekwondo', 'leadership', 'mini_tigers', 'tigers', 'goninja'];

export function payWords(interval: string): string {
  return PAY_WORDS[interval] || interval.replace(/_/g, ' ');
}

/** "2027 Tiger Leaders - 6 months prepaid" and "2027 Tiger Leaders" are one membership with two ways to pay. */
export function groupName(name: string): string {
  const short = String(name || '')
    .replace(/^\s*20\d\d\s+/, '')
    .replace(/\s*[-–—(,]\s*(6|six)[\s-]*months?(\s*(prepaid|paid up front|up front))?\s*\)?\s*$/i, '')
    .trim();
  return short || String(name || '').trim();
}

/** Same membership together, ways to pay in order, cheapest membership of a program first. */
export function inGroups<T extends { name: string; program: string; interval: string; amountCents: number }>(plans: T[]): Array<T & { group: string; pays: string }> {
  const rows = plans.map(plan => ({ ...plan, group: groupName(plan.name), pays: payWords(plan.interval) }));
  const key = (row: { program: string; group: string }) => row.program + '|' + row.group.toLowerCase();
  // Compared by the month, so a 6-month price does not push its membership down the list.
  const months: Record<string, number> = { every_4_weeks: 12 / 13, every_6_months: 6, yearly: 12 };
  const cheapest = new Map<string, number>();
  for (const row of rows) {
    const each = row.amountCents / (months[row.interval] || 1);
    cheapest.set(key(row), Math.min(each, cheapest.get(key(row)) ?? Infinity));
  }
  const place = (list: string[], value: string) => (list.indexOf(value) + 1) || list.length + 1;
  return rows.sort((a, b) =>
    place(PROGRAM_ORDER, a.program) - place(PROGRAM_ORDER, b.program)
    || cheapest.get(key(a))! - cheapest.get(key(b))!
    || a.group.localeCompare(b.group)
    || place(PAY_ORDER, a.interval) - place(PAY_ORDER, b.interval)
    || a.amountCents - b.amountCents
    || a.name.localeCompare(b.name));
}

/** An old price is for a special case, so it takes a login that sees money at that school. */
export function assertMaySell(actor: Actor, plan: { listed?: unknown }, locationId: string): void {
  if (plan.listed === true || canSeeMoney(actor, locationId)) return;
  throw new CrmError(403, 'old_price', 'That is an old price. Pick a membership that is for sale, or ask a manager.');
}

/**
 * The one check every staff enrollment makes on the membership it was sent. The Athlete Development
 * Program, Tiger Leaders and Legacy are refused: a student is upgraded to those from the profile. `hold` keeps the
 * price from being edited until this transaction ends, so what is read is what is saved.
 */
export async function planToSell(db: Sql, actor: Actor, planId: string, locationId: string, how: { hold?: boolean } = {}): Promise<PlanForSale> {
  const row = (await db.query(
    `select p.id, p.name, p.program::text as program, p.amount_cents, p.interval::text as interval, p.offered, p.start_on_first_checkin, ${ON_THE_LIST} as listed,
            ${UPGRADE_ONLY_SQL} as upgrade_only
       from plans p
      where p.id = $1 and p.location_id = $2 and p.active and p.interval::text in ${inSql(TUITION_INTERVALS)}${how.hold ? ' for share of p' : ''}`,
    [assertUuid(planId), locationId],
  )).rows[0];
  if (!row) throw new CrmError(404, 'bad_plan', 'That membership is not offered at this school.');
  // An upgraded program is never where somebody starts.
  assertNotUpgradeOnly(row, actor);
  assertMaySell(actor, { listed: row.listed }, locationId);
  return { ...row, id: String(row.id), amount_cents: Number(row.amount_cents) } as PlanForSale;
}

/** The bill after the first one, on the same calendar the billing run keeps. */
export function billAfter(firstOn: string, interval: string): string {
  return stepCadence(firstOn, interval as Cadence, Number(firstOn.slice(8, 10)));
}
