/**
 * A Standard 3x student who upgrades. The owner, December 29, 2026: "Both should pay 279."
 *
 * The set upgrade amount (upgrade-rules.ts) goes on top of what the same student would pay on
 * Standard 2x: same school, same way of paying, same discount on the bill. It never goes on top of
 * the 3x price. So a 3x student and a 2x student pay the same after the upgrade.
 *
 * Nothing is guessed. A 3x bill that is not at the list price, a 3x plan the school no longer sells, a school with no 2x price for that
 * way of paying, or two 2x prices to pick from: no base, and a manager types the agreed price.
 * A student on any other plan is never read here, so their upgrade is as it was.
 */
import { applyImportedDiscount } from './billing-plan.ts';
import { guessCategory } from './membership-category.ts';
import { ON_THE_LIST } from './plan-offers.ts';
import { FRESH, isUuid, type Sql } from './query.ts';

type Reader = Pick<Sql, 'query'>;

/** The catalog plan a Standard 3x student is on. */
export type ThreeXPlan = {
  planName: string; listCents: number; interval: string; program: string; locationId: string;
  /** The school sells this 3x plan now. A grandfathered 3x plan has its own old price, and no 2x price goes with it. */
  listed: boolean;
};
export type TwoXBase =
  | { cents: number; listCents: number; planName: string; why: '' }
  | { cents: null; listCents: null; planName: null; why: string };

export const THREE_X_WORDS = {
  agreed: 'This student is on Standard 3x at a price that is not the list price. The Standard 2x price for this student cannot be worked out. A manager types the agreed price.',
  school: 'This student is on Standard 3x and changes school with this upgrade. The Standard 2x price cannot be worked out. A manager types the agreed price.',
  none: 'This student is on Standard 3x. This school has no Standard 2x price for this way of paying. A manager types the agreed price.',
  many: 'This student is on Standard 3x. This school has more than one Standard 2x price for this way of paying. A manager types the agreed price.',
  merge: (student: string) => `${student} is on Standard 3x and has an ADP add-on bill. Change the membership to Standard 2x first. Then put the two bills on one.`,
  /** Said on the upgrade step, next to the new tuition. */
  how: (twoXCents: string) => `This student is on Standard 3x. The upgrade price starts from the Standard 2x price, ${twoXCents}, so it is the same as for a 2x student.`,
  lower: (from: string, to: string) => `This bill goes down from ${from} to ${to}. A Standard 3x student pays the same after the upgrade as a 2x student.`,
};

const noBase = (why: string): TwoXBase => ({ cents: null, listCents: null, planName: null, why });
const sizeless = (name: string) => name.toLowerCase().replace(/\b3\s*x\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

/** Null: the plan is not Standard with 3 classes a week on the class access plan list. */
export async function threeXPlan(db: Reader, planId: string | null | undefined): Promise<ThreeXPlan | null> {
  if (!planId || !isUuid(String(planId))) return null;
  const row = (await db.query(
    `/* upgrade-3x */ select p.name, p.amount_cents, p.interval::text as interval, p.program::text as program, p.location_id, ${ON_THE_LIST} as listed
       from plans p join class_access_plans c on c.name_key = public.class_name_key(p.name)
      where p.id = $1 and c.plan_group = 'standard' and c.per_week = 3 ${FRESH}`,
    [String(planId)],
  )).rows[0];
  if (!row) return null;
  return { planName: String(row.name), listCents: Number(row.amount_cents), interval: String(row.interval), program: String(row.program || ''), locationId: String(row.location_id), listed: row.listed === true };
}

/**
 * What this 3x student would pay on Standard 2x. `paysCents` is what the bill charges on the day the
 * new price starts, and `rhythm` is how the bill is paid (monthly or every_4_weeks).
 */
export async function twoXBase(db: Reader, three: ThreeXPlan, bill: { toLocationId: string; rhythm: string; paysCents: number; discountBps: number }): Promise<TwoXBase> {
  if (bill.toLocationId !== three.locationId) return noBase(THREE_X_WORDS.school);
  // A 3x plan the school no longer sells is an old price. Today's 2x price was never the price next to it.
  if (!three.listed) return noBase(THREE_X_WORDS.agreed);
  // The bill is the 3x list price with the discount saved on the bill, and nothing else. Any other amount was agreed by hand.
  if (three.interval !== bill.rhythm || !(three.listCents > 0) || bill.paysCents !== applyImportedDiscount(three.listCents, bill.discountBps)) return noBase(THREE_X_WORDS.agreed);
  const rows = (await db.query(
    `/* upgrade-3x */ select p.name, p.amount_cents from plans p join class_access_plans c on c.name_key = public.class_name_key(p.name)
      where p.location_id = $1 and ${ON_THE_LIST} and p.interval::text = $2 and p.program::text = $3 and p.amount_cents > 0
        and c.plan_group = 'standard' and c.per_week = 2 ${FRESH} order by p.name, p.id`,
    [three.locationId, bill.rhythm, three.program],
  )).rows.filter(row => guessCategory(row.name) !== 'mini_tigers');
  if (!rows.length) return noBase(THREE_X_WORDS.none);
  // The same name without the size is the same membership in the other size. Without one, every 2x row must agree on the price.
  const twins = rows.filter(row => sizeless(String(row.name)) === sizeless(three.planName));
  const from = twins.length ? twins : rows;
  if (new Set(from.map(row => Number(row.amount_cents))).size !== 1) return noBase(THREE_X_WORDS.many);
  const listCents = Number(from[0].amount_cents);
  return { cents: applyImportedDiscount(listCents, bill.discountBps), listCents, planName: String(from[0].name), why: '' };
}
