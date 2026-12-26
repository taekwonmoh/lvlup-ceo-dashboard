/**
 * Which membership category a plan name belongs to, and which one a person is in.
 *
 * Words in, answer out: nothing here reads a database, and nothing here may decide a price, a bill
 * date, or a charge. The Memberships page reads it now. Class limits can read the same answer later
 * instead of keeping a second list of names.
 *
 * The rules are the owner's, from Dec 25, 2026.
 */

/** Highest first. An add-on or an upgrade puts the person in the higher one. */
export const CATEGORIES = ['legacy', 'adp', 'tiger_leaders', 'standard', 'mini_tigers', 'fitboxing'] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_NAMES: Record<Category, string> = {
  legacy: 'Legacy',
  adp: 'Athlete Development (ADP)',
  tiger_leaders: 'Tiger Leaders',
  standard: 'Standard (Black Belt Journey)',
  mini_tigers: 'Mini-Tigers',
  fitboxing: 'Fitboxing',
};

/**
 * A membership a school sells under a name the owner's list does not have, like "Adults", is its
 * own category at that school. The key keeps the name: "own:adults".
 */
export const ownCategory = (name: string) => `own:${nameKey(name)}`;
export const isCategory = (value: unknown): value is Category => (CATEGORIES as readonly unknown[]).includes(value);

/** The words GymDesk adds around a plan name: a number in front, "Fees" at the end. */
export function cleanName(name: unknown): string {
  return String(name ?? '')
    .replace(/[\u00a0\s]+/g, ' ').trim()
    .replace(/^\d{1,2}[.)]\s+/, '')
    .replace(/\s*(\(\s*fees?\s*\)|\bfees?)\s*$/i, '')
    .replace(/\s+[-–—:]$/, '')
    .trim();
}

/** Two spellings of one plan name have the same key: small letters, plain dashes, no "Fees". */
export function nameKey(name: unknown): string {
  return cleanName(name).toLowerCase().replace(/\s*[\u2010-\u2015\u2212-]\s*/g, '-').slice(0, 200);
}

/** The import writes this word when GymDesk gave no name, so by itself it says nothing. */
export const isNameless = (name: unknown) => ['', 'standard'].includes(nameKey(name));

/** The category a plan name says, or null when it does not say one for sure. The order matters. */
export function guessCategory(name: unknown): Category | null {
  const key = nameKey(name);
  if (isNameless(key) || /\bgo[ -]?ninja/.test(key)) return null;
  // An extra on top of a membership, for people in any category.
  if (/\bcompetition\b/.test(key)) return null;
  if (/\blegacy\b/.test(key)) return 'legacy';
  if (/\btiger[ -]?leader/.test(key)) return 'tiger_leaders';
  if (/\badp\b|\bathletes?[ -]dev|\bleadership\b/.test(key)) return 'adp';
  if (/\bfit[ -]?box/.test(key)) return 'fitboxing';
  if (/\bmini[ -]?tiger/.test(key)) return 'mini_tigers';
  if (/\bblack belt journey\b|\bmpk\b|\bbasic\b|\bstandard\b/.test(key)) return 'standard';
  return null;
}

/** Sold on top of another membership. */
export const isAddOn = (name: unknown) => /\badd[ -]?ons?\b|\bupgrade\b|\bsupplement/.test(nameKey(name));

const rank = (category: string) => {
  const at = (CATEGORIES as readonly string[]).indexOf(category);
  // A school's own category comes after the owner's, and before Fitboxing.
  return at < 0 ? CATEGORIES.length - 1.5 : at;
};

/** The highest of these, or null when none of them says one. */
export function highest(categories: Array<string | null>): string | null {
  return categories.reduce<string | null>((best, one) => (one && (!best || rank(one) < rank(best)) ? one : best), null);
}

/**
 * The category of one person. `chosen` is what staff picked for them, and it always wins.
 * `lines` are the categories of everything they are on now, from guessCategory() or a saved row.
 * `unnamed`: one of those has no name. Fitboxing is an extra next to a membership, so it does not
 * say what that one is, and staff still have to place them.
 */
export function personCategory(chosen: string | null, lines: Array<string | null>, unnamed = false): string | null {
  const best = highest(lines);
  return chosen || (best === 'fitboxing' && unnamed ? null : best);
}

/** `tuition`: the payment's own category says it was for a membership. `at`: the school it was paid at. */
export type PaidTuition = { on: string; words: string; tuition: boolean; at?: string };
export type Suggestion = { category: Category; on: string; name: string; at?: string; sure: boolean };

const DAY_MS = 86_400_000;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);

/**
 * For somebody whose membership has no name: what their latest paid tuition was for.
 *
 * A payment that may be for something else, like a uniform, is used only when there is no tuition from
 * the last 13 months, and it is never sure. Tuition is sure when it is that recent and nothing paid in
 * the five weeks up to it says another category. A base plan with an add-on is not a disagreement: the add-on puts them higher.
 */
export function suggestFromPayments(paid: PaidTuition[], today: string): Suggestion | null {
  const all = paid
    .map(row => ({ ...row, category: guessCategory(row.words) }))
    .filter((row): row is PaidTuition & { category: Category } => !!row.category)
    .sort((a, b) => b.on.localeCompare(a.on));
  if (!all.length) return null;
  const recent = (row: { on: string }) => daysBetween(row.on, today) <= 400;
  const tuition = all.filter(row => row.tuition);
  const named = tuition.some(recent) ? tuition : all;
  // Fitboxing next to a membership never decides, however recent it is.
  const latest = named.find(row => row.category !== 'fitboxing' && daysBetween(row.on, named[0].on) <= 35) || named[0];
  const near = named.filter(row => row.category !== 'fitboxing' && row.on <= latest.on && daysBetween(row.on, latest.on) <= 35);
  const top = near.find(row => row.category === highest(near.map(one => one.category))) || latest;
  const agree = near.every(row => row.category === top.category);
  const addOn = near.some(row => row.category === top.category && isAddOn(row.words));
  const pick = agree || addOn ? top : latest;
  return { category: pick.category, on: pick.on, name: cleanName(pick.words).slice(0, 120), at: pick.at, sure: pick.tuition && (agree || addOn) && recent(pick) };
}
