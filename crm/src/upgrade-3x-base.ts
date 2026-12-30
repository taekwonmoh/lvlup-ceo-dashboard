/**
 * A Standard 3x student who upgrades. The owner, December 29, 2026: "Both should pay 279."
 *
 * The same day: "3x not avail at tigers level." A 3x student is never upgraded to Tiger Leaders.
 *
 * For the Athlete Development Program, the set upgrade amount (upgrade-rules.ts) goes on top of what the same student would pay on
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
  /** The owner, December 29, 2026: "3x not avail at tigers level." */
  noTigers: 'Standard 3x is not offered at the Tiger Leaders level. A Standard 3x student cannot be upgraded to Tiger Leaders. Nothing was saved.',
  merge: (student: string) => `${student} is on Standard 3x and has an ADP add-on bill. Change the membership to Standard 2x first. Then put the two bills on one.`,
  prepaidSchool: 'This student is prepaid on Standard 3x and changes school with this upgrade. Ask an owner how this upgrade is paid.',
  prepaidNoPrice: (often: string) => `This school has no one Standard 2x price and one Standard 3x price for paying ${often}. The difference cannot be worked out. Count the prepaid time another way, or ask an owner.`,
  prepaidHow: (extra: string, adp: string, three: string, often: string) => (extra === '$0.00'
    ? `This student prepaid Standard 3x. Athlete Development is ${adp} ${often} and Standard 3x is ${three}, so there is nothing more to pay for the prepaid time.`
    : `This student prepaid Standard 3x. Each pay period costs the difference: Athlete Development ${adp} ${often} less Standard 3x ${three} is ${extra}.`),
  prepaidNoTerm: 'The membership this student is on does not say whether they prepaid 6 months or 12 months, so the discount for paying all at once cannot be worked out. Pick each pay period, or ask an owner.',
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
  const list = await listPrice(db, three, bill.rhythm, 2);
  if (list.cents == null) return noBase(list.why === 'many' ? THREE_X_WORDS.many : THREE_X_WORDS.none);
  return { cents: applyImportedDiscount(list.cents, bill.discountBps), listCents: list.cents, planName: list.planName, why: '' };
}

type ListPrice = { cents: number; planName: string; why: '' } | { cents: null; planName: null; why: 'none' | 'many' };

/**
 * The one price the school sells Standard for today, in this size and this way of paying, in the program of
 * the 3x plan. The same name without the size settles it. Without one, every row must agree on the price.
 */
async function listPrice(db: Reader, three: ThreeXPlan, rhythm: string, perWeek: 2 | 3): Promise<ListPrice> {
  const rows = (await db.query(
    `/* upgrade-3x */ select p.name, p.amount_cents from plans p join class_access_plans c on c.name_key = public.class_name_key(p.name)
      where p.location_id = $1 and ${ON_THE_LIST} and p.interval::text = $2 and p.program::text = $3 and p.amount_cents > 0
        and c.plan_group = 'standard' and c.per_week = $4 ${FRESH} order by p.name, p.id`,
    [three.locationId, rhythm, three.program, perWeek],
  )).rows.filter(row => guessCategory(row.name) !== 'mini_tigers');
  if (!rows.length) return { cents: null, planName: null, why: 'none' };
  const twins = rows.filter(row => sizeless(String(row.name)) === sizeless(three.planName));
  const from = twins.length ? twins : rows;
  if (new Set(from.map(row => Number(row.amount_cents))).size !== 1) return { cents: null, planName: null, why: 'many' };
  return { cents: Number(from[0].amount_cents), planName: String(from[0].name), why: '' };
}

/**
 * The discount a prepaid family got for paying ahead. The owner, December 29, 2026: "They would get the same
 * discount that they prepaid for: 10% if they paid for 6 months, and 15% if they prepaid 12 months." Read from
 * the plan they are on: how it is paid, or the months in its name. Null: the plan does not say, and nothing is guessed.
 */
export function prepaidTermOff(three: Pick<ThreeXPlan, 'planName' | 'interval'>): { months: 6 | 12; bps: 1000 | 1500 } | null {
  const name = three.planName.toLowerCase();
  const six = three.interval === 'every_6_months' || /(^|[^a-z0-9])(6|six)[\s-]*months?([^a-z]|$)/.test(name);
  const twelve = three.interval === 'yearly' || /(^|[^a-z0-9])(12|twelve)[\s-]*months?([^a-z]|$)|(^|[^a-z])(yearly|annual|1 year|one year)([^a-z]|$)/.test(name);
  if (six === twelve) return null;
  return six ? { months: 6, bps: 1000 } : { months: 12, bps: 1500 };
}

/** Less the prepaid discount, to the cent, half up. */
export const lessBps = (cents: number, bps: number) => Math.floor((cents * (10000 - bps) + 5000) / 10000);

export type PrepaidDifference = { extraCents: number; adpCents: number; threeXCents: number; twoXCents: number };

/**
 * A prepaid Standard 3x student who moves to the Athlete Development Program. The owner, December 29, 2026:
 * "yes, charge the difference for the time left." For one pay period that is what ADP costs (the Standard 2x
 * price plus the set amount) less the Standard 3x price, from the prices the school sells today. Never below
 * zero: nothing is given back. Null: the school has no one 2x price or no one 3x price for this way of paying.
 *
 * The list prices are used as they are, with no discount from the bill, the way the set extra of any other
 * prepaid student is the same for every family. Paid all at once, the difference is less the discount of the
 * family's own prepaid term (prepaidTermOff), and not the 15 percent every other prepaid upgrade gets.
 */
export async function prepaidDifference(db: Reader, three: ThreeXPlan, rhythm: 'monthly' | 'every_4_weeks', addCents: number): Promise<PrepaidDifference | null> {
  const two = await listPrice(db, three, rhythm, 2);
  const own = await listPrice(db, three, rhythm, 3);
  if (two.cents == null || own.cents == null) return null;
  const adpCents = two.cents + addCents;
  return { extraCents: Math.max(0, adpCents - own.cents), adpCents, threeXCents: own.cents, twoXCents: two.cents };
}
