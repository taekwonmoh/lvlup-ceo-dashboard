/**
 * The money rules of a membership upgrade. Pure sums, whole cents, no database.
 *
 * The owner's rules (Dec 28 2026):
 *   - Upgrade fee: Athlete Development Program $349, Tiger Leaders $349, Legacy $200. Never taxed.
 *   - Tuition after the upgrade: the student's own standard price plus a set amount. ADP is $60 more
 *     a month or $55 more every 4 weeks. Tiger Leaders is $30 more a month or $25 more every 4 weeks.
 *     A Tiger Leader who moves to ADP pays $30 more either way. Legacy is $299 every 4 weeks.
 *   - Any other rhythm has no set price. A manager types the agreed one.
 *   - A year is 12 payments by the month and 13 payments every 4 weeks. Paid in full is the year less 15%.
 */
import { cadenceOf } from './billing-plan.ts';
import { addDays, addMonths, daysBetween } from './hold-proration.ts';

export const UPGRADE_FEE_CENTS = { adp: 34900, tiger_leaders: 34900, legacy: 20000 } as const;
export const UPGRADE_ADD_CENTS = {
  adp: { monthly: 6000, every_4_weeks: 5500 },
  tiger_leaders: { monthly: 3000, every_4_weeks: 2500 },
  tl_to_adp: { monthly: 3000, every_4_weeks: 3000 },
} as const;
export const LEGACY_FOUR_WEEK_CENTS = 29900 as const;
export const STAFF_FEE_DISCOUNT_MAX_CENTS = 10000 as const;
export const BACKGROUND_CHECK_CENTS = 5000 as const;

export type UpgradeKind = 'adp' | 'tiger_leaders' | 'tl_to_adp' | 'legacy';
export type UpgradeRhythm = 'monthly' | 'every_4_weeks';

/** The two rhythms that have a set price. Anything else, or a rhythm that cannot be read, is null. */
export function upgradeRhythm(cadence: unknown): UpgradeRhythm | null {
  const read = cadenceOf(cadence == null ? null : String(cadence));
  return read === 'monthly' || read === 'every_4_weeks' ? read : null;
}

/** Which upgrade a move between two plan groups is. Null: not an upgrade. */
export function upgradeKind(fromGroup: string, toGroup: string): UpgradeKind | null {
  if (fromGroup === 'standard' && toGroup === 'adp') return 'adp';
  if (fromGroup === 'standard' && toGroup === 'tigers') return 'tiger_leaders';
  if (fromGroup === 'tigers' && toGroup === 'adp') return 'tl_to_adp';
  if ((fromGroup === 'standard' || fromGroup === 'adp' || fromGroup === 'tigers') && toGroup === 'legacy') return 'legacy';
  return null;
}

/** What the set amount on top is. Null: no set amount for this kind and rhythm. */
export function upgradeAddCents(kind: string, cadence: unknown): number | null {
  const rhythm = upgradeRhythm(cadence);
  if (!rhythm || !(kind === 'adp' || kind === 'tiger_leaders' || kind === 'tl_to_adp')) return null;
  return UPGRADE_ADD_CENTS[kind][rhythm];
}

/** The new tuition by rule. Null: a manager types the agreed price. */
export function upgradeTuitionCents(kind: string, cadence: string, baseCents: number): number | null {
  const rhythm = upgradeRhythm(cadence);
  if (!rhythm) return null;
  if (kind === 'legacy') return rhythm === 'every_4_weeks' ? LEGACY_FOUR_WEEK_CENTS : null;
  const add = upgradeAddCents(kind, cadence);
  if (add == null || !Number.isInteger(baseCents) || baseCents <= 0) return null;
  return baseCents + add;
}

/** Payments in one year. Null: this rhythm has no year in full. */
export function yearPayments(cadence: string): 12 | 13 | null {
  const rhythm = upgradeRhythm(cadence);
  return rhythm === 'monthly' ? 12 : rhythm === 'every_4_weeks' ? 13 : null;
}

/** Less 15 percent, to the cent, half up. */
export function lessFifteenCents(cents: number): number {
  return Math.floor((cents * 85 + 50) / 100);
}

/** One year of this price less 15 percent, in one payment. */
export function yearLumpCents(priceCents: number, cadence: string): number | null {
  const payments = yearPayments(cadence);
  if (!payments || !Number.isInteger(priceCents) || priceCents <= 0) return null;
  return lessFifteenCents(priceCents * payments);
}

/**
 * Whole pay periods that fit from the start day through the paid through day. A part of a period
 * is not counted. Never more than one year: 12 by the month, 13 every 4 weeks.
 */
export function prepaidPeriodsLeft(startOn: string, paidThroughOn: string, rhythm: UpgradeRhythm): number {
  if (!startOn || !paidThroughOn || paidThroughOn < startOn) return 0;
  if (rhythm === 'every_4_weeks') return Math.min(13, Math.floor(daysBetween(startOn, addDays(paidThroughOn, 1)) / 28));
  let fit = 0;
  while (fit < 12 && addDays(addMonths(startOn, fit + 1), -1) <= paidThroughOn) fit += 1;
  return fit;
}

/**
 * Whether this login may give this much off the fee. ADP: anybody up to $100, an owner more.
 * Tiger Leaders and Legacy: an owner only. Never more than the fee.
 */
export function feeDiscountAllowed(kind: string, discountCents: number, listCents: number, isOwner: boolean): boolean {
  if (!Number.isInteger(discountCents) || discountCents < 0 || discountCents > listCents) return false;
  if (discountCents === 0) return true;
  if (isOwner) return true;
  return kind === 'adp' && discountCents <= STAFF_FEE_DISCOUNT_MAX_CENTS;
}
