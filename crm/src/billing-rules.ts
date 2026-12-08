/**
 * Amount rules applied inside a charge run.
 *
 * Family percents come from FAMILY_DISCOUNT_PERCENT (Waunakee 30, Verona /
 * East Madison / DeForest 50, 3rd paying member and beyond). Go Ninja program
 * lines use the household rules in crm/lib/household-discounts.js. Card and
 * bank fees use processingFeeCents. Confirmed against GymDesk Dec 8, 2026:
 * card 2.90% at every school, bank/eCheck debit 0.80% at five schools, and
 * no bank/eCheck fee at DeForest. There is no flat add-on.
 *
 * A decline gets exactly one automatic retry, 3 days later when
 * BILLING_DECLINE_RETRY_DELAY is 3d (the worker default), then the account is
 * flagged for staff. The 4-step ladder in dunning.ts is not this policy.
 *
 * Nothing here calls Authorize.net or writes a stored price.
 */
import { familyDiscountPreview, type FamilyMember } from './billing.ts';
import { processingFeeCents } from './billing-wave2.ts';
import { addDays } from './holds.ts';

export type FeeConfig = {
  passThrough: boolean;
  cardFeeBps: number;
  cardFeeFixedCents: number;
  /** Bank/eCheck percent of the charge, in basis points. 80 is 0.80%. */
  achFeeBps: number;
  /** Flat bank/eCheck cents. The Waunakee schedule is 0. */
  achFeeCents: number;
};

/**
 * Confirmed against GymDesk Dec 8, 2026.
 * Card is 2.90% at every school. Bank/eCheck debit is 0.80% at Waunakee,
 * East Madison, Verona, Go Ninja Waunakee, and Go Ninja Verona.
 * Both are a percent of the charge. There is no flat add-on.
 * DeForest's bank/eCheck rate is 0% (`processingFeeForLocation`).
 */
export const DEFAULT_PROCESSING_FEE: FeeConfig = {
  passThrough: true,
  cardFeeBps: 290,
  cardFeeFixedCents: 0,
  achFeeBps: 80,
  achFeeCents: 0,
};

/** DeForest GymDesk Billing Settings: card 2.90%, bank/eCheck 0%. Confirmed against GymDesk Dec 8, 2026. */
export const DEFOREST_PROCESSING_FEE: FeeConfig = {
  passThrough: true,
  cardFeeBps: 290,
  cardFeeFixedCents: 0,
  achFeeBps: 0,
  achFeeCents: 0,
};

/** The school's confirmed pass-through. An explicit `fee` on a charge still wins. */
export function processingFeeForLocation(locationId: string): FeeConfig {
  if (locationId === 'deforest') return DEFOREST_PROCESSING_FEE;
  return DEFAULT_PROCESSING_FEE;
}

/** Worker default. One automatic retry this many days after a decline. */
export const DEFAULT_DECLINE_RETRY_DELAY = '3d';

export type PayMethod = 'card' | 'bank';

export type HouseholdProgram = 'ninja_8wk' | 'summer_camp' | 'afterschool' | 'pno';

/** One Go Ninja child being charged, plus siblings already in that program. */
export type HouseholdChargeContext = {
  program: HouseholdProgram;
  childKey: string;
  /** Earlier siblings, in rank order. They occupy the first ranks. */
  enrolledChildKeys?: string[];
  weeks?: number;
  /** Omit to use the documented default rules. */
  rules?: unknown[];
};

export type PricedCharge = {
  listCents: number;
  discountCents: number;
  tuitionCents: number;
  feeCents: number;
  totalCents: number;
  percentOff: number;
  discountRule: 'family' | 'household' | 'none';
  /** False when no fee config was supplied. The fee is then 0, not a guessed rate. */
  feeConfigured: boolean;
  method: PayMethod;
  /** The membership's stored price is not written by pricing a charge. */
  storedPriceUnchanged: true;
};

export type PricedInput = {
  listCents: number;
  method: PayMethod;
  locationId: string;
  membershipId?: string;
  family?: FamilyMember[];
  household?: HouseholdChargeContext | null;
  fee?: FeeConfig | null;
};

type HouseholdApi = {
  defaultRules: () => unknown[];
  quoteHousehold: (input: {
    lines: unknown[];
    enrolled?: unknown[];
    rules?: unknown[];
  }) => { lines: Array<{ lineId: string; dueCents: number; discountCents: number; listCents: number }> };
};

async function householdApi(): Promise<HouseholdApi> {
  await import('../lib/household-discounts.js');
  const api = (globalThis as { HouseholdDiscounts?: HouseholdApi }).HouseholdDiscounts;
  if (!api) throw new Error('Household discount rules did not load');
  return api;
}

/** Go Ninja sibling / multi-week due amount for one program line. */
export async function householdDueCents(input: HouseholdChargeContext & {
  locationId: string;
  listCents: number;
}): Promise<{ dueCents: number; discountCents: number }> {
  const api = await householdApi();
  const quote = api.quoteHousehold({
    rules: input.rules && input.rules.length ? input.rules : api.defaultRules(),
    enrolled: (input.enrolledChildKeys || []).map(childKey => ({
      childKey,
      program: input.program,
      locationId: input.locationId,
    })),
    lines: [{
      lineId: 'tuition',
      childKey: input.childKey,
      program: input.program,
      locationId: input.locationId,
      unitPriceCents: input.listCents,
      quantity: 1,
      weeks: input.weeks ?? 1,
      label: input.program,
    }],
  });
  const line = quote.lines.find(row => row.lineId === 'tuition');
  const dueCents = line ? line.dueCents : input.listCents;
  const discountCents = line ? line.discountCents : 0;
  return { dueCents, discountCents };
}

export async function priceCharge(input: PricedInput): Promise<PricedCharge> {
  const listCents = input.listCents;
  let tuitionCents = listCents;
  let discountCents = 0;
  let percentOff = 0;
  let discountRule: PricedCharge['discountRule'] = 'none';

  if (input.household && (input.locationId === 'goninjaW' || input.locationId === 'goninjaV')) {
    const quoted = await householdDueCents({ ...input.household, locationId: input.locationId, listCents });
    tuitionCents = quoted.dueCents;
    discountCents = quoted.discountCents;
    discountRule = discountCents > 0 ? 'household' : 'none';
  } else if (input.family && input.membershipId) {
    const preview = familyDiscountPreview(input.family).find(row => row.id === input.membershipId);
    if (preview) {
      tuitionCents = preview.proposedAmountCents;
      discountCents = Math.max(0, preview.currentAmountCents - preview.proposedAmountCents);
      percentOff = preview.percentOff;
      discountRule = percentOff > 0 ? 'family' : 'none';
    }
  }

  const schedule = input.fee ?? processingFeeForLocation(input.locationId);
  const feeConfigured = schedule.passThrough;
  const feeCents = processingFeeCents({
    amountCents: tuitionCents,
    method: input.method === 'bank' ? 'ach' : 'card',
    cardFeeBps: schedule.cardFeeBps,
    cardFeeFixedCents: schedule.cardFeeFixedCents,
    achFeeBps: schedule.achFeeBps,
    achFeeCents: schedule.achFeeCents,
    passThrough: schedule.passThrough,
  });

  return {
    listCents,
    discountCents,
    tuitionCents,
    feeCents,
    totalCents: tuitionCents + feeCents,
    percentOff,
    discountRule,
    feeConfigured,
    method: input.method,
    storedPriceUnchanged: true,
  };
}

/**
 * Day count for the one automatic retry. Empty means not configured.
 * A value that is not `Nd` (0–60) is invalid and must not be treated as a delay.
 */
export function parseRetryDelay(raw: string | null | undefined): { days: number | null; invalid: boolean } {
  if (raw == null || String(raw).trim() === '') return { days: null, invalid: false };
  const match = String(raw).trim().toLowerCase().match(/^(\d{1,2})d$/);
  if (!match) return { days: null, invalid: true };
  const days = Number(match[1]);
  if (days > 60) return { days: null, invalid: true };
  return { days, invalid: false };
}

export type FollowUp =
  | { action: 'retry_now'; retryOn: string }
  | { action: 'retry_later'; retryOn: string }
  | { action: 'flag_staff'; reason: 'retry_exhausted' | 'retry_delay_unconfigured' | 'retry_delay_invalid' };

/**
 * After a decline: at most one automatic retry. `automaticRetries` is how many
 * automatic retries have already been submitted (0 right after the first decline).
 */
export function declineFollowUp(input: {
  automaticRetries: number;
  delay: { days: number | null; invalid: boolean };
  declinedOn: string;
}): FollowUp {
  if (input.automaticRetries >= 1) return { action: 'flag_staff', reason: 'retry_exhausted' };
  if (input.delay.invalid) return { action: 'flag_staff', reason: 'retry_delay_invalid' };
  if (input.delay.days == null) return { action: 'flag_staff', reason: 'retry_delay_unconfigured' };
  const retryOn = addDays(input.declinedOn, input.delay.days);
  if (input.delay.days === 0) return { action: 'retry_now', retryOn };
  return { action: 'retry_later', retryOn };
}
