/**
 * Amount rules applied inside a charge run.
 *
 * Family percents come from FAMILY_DISCOUNT_PERCENT (Waunakee 30, Verona /
 * East Madison / DeForest 50, 3rd paying member and beyond). Go Ninja program
 * lines use the household rules in crm/lib/household-discounts.js. Card and
 * bank fees use processingFeeCents and whatever the caller loaded from
 * merchant_accounts. Those columns default to 0 and pass_through false. This
 * file does not invent a rate.
 *
 * A decline gets exactly one automatic retry, and only when
 * BILLING_DECLINE_RETRY_DELAY is set (a day count such as 3d). Unset is not a
 * hidden default: the account is flagged for staff and nothing is retried.
 * The 4-step ladder in dunning.ts is not this policy.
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
  achFeeCents: number;
};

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

  const feeConfigured = input.fee != null;
  const feeCents = feeConfigured
    ? processingFeeCents({
      amountCents: tuitionCents,
      method: input.method === 'bank' ? 'ach' : 'card',
      cardFeeBps: input.fee!.cardFeeBps,
      cardFeeFixedCents: input.fee!.cardFeeFixedCents,
      achFeeCents: input.fee!.achFeeCents,
      passThrough: input.fee!.passThrough,
    })
    : 0;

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
