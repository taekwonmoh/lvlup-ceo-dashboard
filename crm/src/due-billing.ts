/**
 * Due-billing job. Given a merchant or a school and a billing date, select
 * active memberships whose next draft is that date and build draft rows.
 *
 * Dry-run is the default. The run writes a report and does not call a gateway.
 * A request to charge still has to pass BILLING_CHARGES_ENABLED and the test-host
 * guard, and this module does not submit the charge either way.
 *
 * Saved payments are chosen through payment_profile_links, then the owning
 * family on payment_profiles. The highest gateway payment profile id wins.
 * An expired card is not used. A profile on another merchant is not used.
 */
import {
  afterschoolWeeklyRate,
  configuredDraftWeekday,
  isGoNinjaAfterschool,
  MERCHANT_ACCOUNTS,
  MERCHANT_ROUTES,
  snapToWeekday,
  type DraftWeekdayConfig,
} from './billing.ts';
import {
  DEFAULT_DECLINE_RETRY_DELAY,
  DEFAULT_PROCESSING_FEE,
  declineFollowUp,
  parseRetryDelay,
  type FeeConfig,
} from './billing-rules.ts';
import { processingFeeCents } from './billing-wave2.ts';
import { monthlyHoldFeeDue } from './hold-proration.ts';
import { netTuitionCents } from './shadow-billing.ts';
import { pickPaymentWithFallback, type Queryable } from './payment-link.ts';
import { targetRefusal } from './test-copy-guard.ts';

export type PayMethod = 'card' | 'bank';

export type WeekdayConfig = DraftWeekdayConfig;

export type BillingScope = { merchantLocationId: string; schools: string[] };

const MERCHANT_SET = new Set(MERCHANT_ACCOUNTS);

/** A school limits the run to that school. A merchant id includes every school on that account. */
export function billingScope(merchantOrSchool: string): BillingScope {
  const schoolMerchant = MERCHANT_ROUTES[merchantOrSchool];
  if (schoolMerchant) {
    return { merchantLocationId: schoolMerchant, schools: [merchantOrSchool] };
  }
  if (MERCHANT_SET.has(merchantOrSchool)) {
    const schools = Object.entries(MERCHANT_ROUTES)
      .filter(([, account]) => account === merchantOrSchool)
      .map(([school]) => school);
    return { merchantLocationId: merchantOrSchool, schools };
  }
  throw new Error('No merchant route for ' + merchantOrSchool);
}

/**
 * Weekday a Go Ninja after-school draft uses, from merchant_draft_weekdays only.
 * No rows: null, and the membership date stays put.
 * One row: card and bank both use that weekday.
 * Two rows: each payment type uses its own weekday.
 */
export function draftWeekday(config: WeekdayConfig, method: PayMethod): number | null {
  return configuredDraftWeekday(config, method);
}

/** One automatic retry, 3 days after the decline, unless a retry date is already stored. */
export function scheduledRetryDate(input: {
  retryOn: string | null;
  declinedOn: string | null;
  automaticRetries: number;
}): string | null {
  if (input.automaticRetries >= 1) return null;
  if (input.retryOn) return input.retryOn;
  if (!input.declinedOn) return null;
  const follow = declineFollowUp({
    automaticRetries: 0,
    delay: parseRetryDelay(DEFAULT_DECLINE_RETRY_DELAY),
    declinedOn: input.declinedOn,
  });
  if (follow.action === 'flag_staff') return null;
  return follow.retryOn;
}

export type FamilyDiscountRule = { percentOff: number; startsAtMember: number };

export type HouseholdDiscountRule = {
  locationId: string;
  program: string;
  secondKind: 'percent' | 'amount';
  secondPercent: number;
  secondAmountCents: number;
  thirdKind: 'percent' | 'amount';
  thirdPercent: number;
  thirdAmountCents: number;
};

export type DueMembership = {
  membershipId: string;
  familyId: string;
  memberRef: string;
  locationId: string;
  status: string;
  startedOn: string;
  nextBillOn: string | null;
  billingCadence: string | null;
  planInterval: string | null;
  planName: string;
  program: string;
  amountCents: number;
  discountBps: number;
  manualPayment: boolean;
  autopayMethod: PayMethod | null;
  overrideAmountCents: number | null;
  overridePlan: string | null;
  overrideCadence: string | null;
  overrideFirstChargeOn: string | null;
  ignoreGymdeskNext: boolean;
  ledgerStatus: string | null;
  automaticRetries: number;
  ledgerPeriodOn: string | null;
  ledgerRetryOn: string | null;
  /** True when this same child has an active or held LVLUP taekwondo membership. */
  lvlupMartialArts?: boolean;
  rateRule?: string | null;
};

export type LinkedSavedProfile = {
  ownerFamilyId: string;
  merchantLocationId: string;
  customerProfileId: string;
  paymentProfileId: string;
  methodType: PayMethod | null;
  expMonth: number | null;
  expYear: number | null;
  linkStatus: 'confirmed' | 'needs_staff_confirm' | null;
  isDefault?: boolean;
  linkFamilyId: string | null;
  linkSchoolId: string | null;
  linkMerchantId: string | null;
  /** The linked family chose this shared card as its default. */
  linkDefault?: boolean;
};

export type DueLineReason = 'zero_amount' | 'manual_pay' | 'no_saved_payment' | 'duplicate_line';

export type DueLineKind = 'tuition' | 'hold_fee' | 'proration';

/** Active or scheduled hold the due job must honor. Ended rows carry a resume charge. */
export type DueHold = {
  membershipId: string;
  startOn: string;
  endOn: string | null;
  status: string;
  holdFeeCents: number;
  billingMode: 'keep_day_prorate' | 'shift';
  resumeProrationCents: number;
  prorationCreditCents: number;
  nextBillAfter: string | null;
  /** First day back. A proration line drafts on this date and not again on the next full bill. */
  resumeChargeOn: string | null;
};

export type DueLine = {
  membershipId: string;
  familyId: string;
  memberRef: string;
  locationId: string;
  merchantLocationId: string;
  planName: string;
  billingOn: string;
  listCents: number;
  discountCents: number;
  tuitionCents: number;
  feeCents: number;
  totalCents: number;
  method: PayMethod | null;
  /** Membership autopay method when the draft used the other saved profile. */
  fallbackFrom: PayMethod | null;
  paymentProfileId: string | null;
  customerProfileId: string | null;
  disposition: 'draft' | 'held' | 'skipped';
  reason: DueLineReason | null;
  retry: boolean;
  rateCode: 'lvlup_member' | 'standard' | null;
  rateNote: string | null;
  kind: DueLineKind;
};

export type DueBuildInput = {
  billingOn: string;
  merchantLocationId: string;
  memberships: DueMembership[];
  profiles: LinkedSavedProfile[];
  weekdays: WeekdayConfig;
  familyRules: FamilyDiscountRule | null | Map<string, FamilyDiscountRule>;
  householdRules: HouseholdDiscountRule[];
  fee: FeeConfig;
  /** Active holds plus any resume proration still waiting to draft. Omitted means no holds. */
  holds?: DueHold[];
};

const HOUSEHOLD_PROGRAMS = new Set(['ninja_8wk', 'summer_camp', 'afterschool', 'pno']);

function familyRuleFor(rules: DueBuildInput['familyRules'], locationId: string): FamilyDiscountRule | null {
  if (!rules) return null;
  if (rules instanceof Map) return rules.get(locationId) || null;
  return rules;
}

function programFor(row: DueMembership): string | null {
  const plan = row.overridePlan || row.planName;
  if (isGoNinjaAfterschool(row.locationId, plan)) return 'afterschool';
  if (HOUSEHOLD_PROGRAMS.has(row.program)) return row.program;
  return null;
}

function householdRuleFor(rules: HouseholdDiscountRule[], row: DueMembership): HouseholdDiscountRule | null {
  const program = programFor(row);
  if (!program) return null;
  const mine = rules.filter(rule => rule.locationId === row.locationId || rule.locationId === 'all');
  return mine.find(rule => rule.program === program)
    || mine.find(rule => rule.program === 'all')
    || null;
}

function householdOff(listCents: number, place: number, rule: HouseholdDiscountRule): number {
  if (place <= 0 || listCents <= 0) return 0;
  const second = place === 1;
  if (second && rule.secondKind === 'amount') return Math.min(listCents, Math.max(0, rule.secondAmountCents));
  if (!second && rule.thirdKind === 'amount') return Math.min(listCents, Math.max(0, rule.thirdAmountCents));
  const percent = second ? rule.secondPercent : rule.thirdPercent;
  return Math.min(listCents, Math.round(listCents * Math.max(0, percent) / 100));
}

function pricedList(row: DueMembership): { listCents: number; rateCode: 'lvlup_member' | 'standard' | null; rateNote: string | null } {
  const planName = (row.overridePlan || row.planName || '').trim();
  const rate = afterschoolWeeklyRate({
    locationId: row.locationId,
    planName,
    amountCents: row.amountCents,
    overrideAmountCents: row.overrideAmountCents,
    rateRule: row.rateRule || null,
    lvlupMartialArts: row.lvlupMartialArts === true,
  });
  if (rate.rateCode) return rate;
  const listCents = row.overrideAmountCents != null ? row.overrideAmountCents : row.amountCents;
  return { listCents, rateCode: null, rateNote: null };
}

function priceMembership(row: DueMembership, place: number, input: DueBuildInput): {
  listCents: number;
  discountCents: number;
  tuitionCents: number;
  planName: string;
  cadence: string;
  rateCode: 'lvlup_member' | 'standard' | null;
  rateNote: string | null;
} {
  const chosen = pricedList(row);
  const listCents = chosen.listCents;
  const planName = (row.overridePlan || row.planName || '').trim();
  const cadence = row.overrideCadence || row.billingCadence || row.planInterval || '';
  const rateCode = chosen.rateCode;
  const rateNote = chosen.rateNote;
  const goninja = row.locationId === 'goninjaW' || row.locationId === 'goninjaV';
  if (row.overrideAmountCents == null && row.discountBps > 0) {
    const tuitionCents = netTuitionCents(listCents, row.discountBps);
    return { listCents, discountCents: Math.max(0, listCents - tuitionCents), tuitionCents, planName, cadence, rateCode, rateNote };
  }
  if (goninja) {
    const rule = householdRuleFor(input.householdRules, row);
    if (rule) {
      const discountCents = householdOff(listCents, place, rule);
      return { listCents, discountCents, tuitionCents: listCents - discountCents, planName, cadence, rateCode, rateNote };
    }
  } else {
    const rule = familyRuleFor(input.familyRules, row.locationId);
    if (rule && place + 1 >= rule.startsAtMember) {
      const discountCents = Math.min(listCents, Math.round(listCents * rule.percentOff / 100));
      return { listCents, discountCents, tuitionCents: listCents - discountCents, planName, cadence, rateCode, rateNote };
    }
  }
  return { listCents, discountCents: 0, tuitionCents: listCents, planName, cadence, rateCode, rateNote };
}

/** List price before the sibling discount. The after-school rate is chosen first. */
function basePriceCents(row: DueMembership): number {
  return pricedList(row).listCents;
}

/**
 * Who pays full price when several siblings are ranked together.
 * Highest base price first. Equal prices keep the earliest start date.
 * A remaining tie uses membership id so the order does not follow input order.
 */
function compareSiblingRank(a: DueMembership, b: DueMembership): number {
  const price = basePriceCents(b) - basePriceCents(a);
  if (price !== 0) return price;
  const started = a.startedOn.localeCompare(b.startedOn);
  if (started !== 0) return started;
  return a.membershipId.localeCompare(b.membershipId);
}

function activeHold(holds: DueHold[] | undefined, membershipId: string, day: string): DueHold | null {
  if (!holds) return null;
  return holds.find(hold => (
    hold.membershipId === membershipId
    && (hold.status === 'active' || hold.status === 'approved')
    && hold.startOn <= day
    && (hold.endOn == null || hold.endOn >= day)
  )) || null;
}

function resumeHold(holds: DueHold[] | undefined, membershipId: string, day: string): DueHold | null {
  if (!holds) return null;
  return holds.find(hold => (
    hold.membershipId === membershipId
    && hold.resumeChargeOn === day
    && ((hold.resumeProrationCents || 0) !== 0 || (hold.prorationCreditCents || 0) !== 0)
  )) || null;
}

/** Frozen siblings drop out of the family rank. GymDesk auto-adjusts the remaining prices. */
function countsForFamily(row: DueMembership, holds: DueHold[] | undefined, billingOn: string): boolean {
  return row.status === 'active' && !activeHold(holds, row.membershipId, billingOn);
}

function householdPlace(row: DueMembership, rows: DueMembership[], holds: DueHold[] | undefined, billingOn: string): number {
  const program = programFor(row);
  const peers = rows.filter(other =>
    countsForFamily(other, holds, billingOn)
    && other.familyId === row.familyId
    && other.locationId === row.locationId
    && programFor(other) === program
  );
  peers.sort(compareSiblingRank);
  const index = peers.findIndex(other => other.membershipId === row.membershipId);
  return index < 0 ? 0 : index;
}

function placesOf(rows: DueMembership[], holds: DueHold[] | undefined, billingOn: string): Map<string, number> {
  const groups = new Map<string, DueMembership[]>();
  for (const row of rows) {
    if (!countsForFamily(row, holds, billingOn)) continue;
    const key = `${row.familyId}|${row.locationId}`;
    const list = groups.get(key) || [];
    list.push(row);
    groups.set(key, list);
  }
  const places = new Map<string, number>();
  for (const list of groups.values()) {
    list.sort(compareSiblingRank);
    list.forEach((row, index) => places.set(row.membershipId, index));
  }
  return places;
}

type ServedProfile = {
  locationId: string;
  customerProfileId: string;
  paymentProfileId: string;
  methodType: PayMethod | null;
  expMonth: number | null;
  expYear: number | null;
  linkStatus: 'confirmed' | null;
  isDefault: boolean;
  shared: boolean;
  linkDefault: boolean;
};

function profilesForMembership(row: DueMembership, profiles: LinkedSavedProfile[], merchantLocationId: string): ServedProfile[] {
  const seen = new Set<string>();
  const out: ServedProfile[] = [];
  for (const profile of profiles) {
    if (profile.merchantLocationId !== merchantLocationId) continue;
    if (profile.linkStatus != null && profile.linkStatus !== 'confirmed') continue;
    const linkedHere = profile.linkFamilyId === row.familyId
      && profile.linkSchoolId === row.locationId
      && profile.linkMerchantId === merchantLocationId;
    const owns = profile.ownerFamilyId === row.familyId;
    if (!linkedHere && !owns) continue;
    if (seen.has(profile.paymentProfileId)) continue;
    seen.add(profile.paymentProfileId);
    out.push({
      locationId: profile.merchantLocationId,
      customerProfileId: profile.customerProfileId,
      paymentProfileId: profile.paymentProfileId,
      methodType: profile.methodType,
      expMonth: profile.expMonth,
      expYear: profile.expYear,
      linkStatus: 'confirmed',
      isDefault: profile.isDefault === true,
      shared: !owns,
      linkDefault: linkedHere && profile.linkDefault === true,
    });
  }
  return out;
}

function methodFor(row: DueMembership, profiles: ServedProfile[]): PayMethod {
  if (row.autopayMethod === 'bank' || row.autopayMethod === 'card') return row.autopayMethod;
  const banks = profiles.some(profile => profile.methodType === 'bank');
  const cards = profiles.some(profile => profile.methodType !== 'bank');
  if (banks && !cards) return 'bank';
  return 'card';
}

function regularDraftOn(row: DueMembership, method: PayMethod, cadence: string, planName: string, input: DueBuildInput): string | null {
  let next = row.nextBillOn;
  if (row.ignoreGymdeskNext && row.overrideFirstChargeOn) next = row.overrideFirstChargeOn;
  else if (!next && row.overrideFirstChargeOn) next = row.overrideFirstChargeOn;
  if (!next) return null;
  if (cadence === 'prepaid_term') return null;
  if (cadence === 'weekly' && isGoNinjaAfterschool(row.locationId, planName)) {
    const weekday = draftWeekday(input.weekdays, method);
    if (weekday != null) next = snapToWeekday(next, weekday);
  }
  return next === input.billingOn ? next : null;
}

function feeFor(tuitionCents: number, method: PayMethod, fee: FeeConfig): number {
  return processingFeeCents({
    amountCents: tuitionCents,
    method: method === 'bank' ? 'ach' : 'card',
    cardFeeBps: fee.cardFeeBps,
    cardFeeFixedCents: fee.cardFeeFixedCents,
    achFeeBps: fee.achFeeBps,
    achFeeCents: fee.achFeeCents,
    passThrough: fee.passThrough,
  });
}

/** Pure draft builder. No database and no gateway. Holds skip tuition and can add a fee or proration line. */
export function buildDueDrafts(input: DueBuildInput): DueLine[] {
  const holds = input.holds || [];
  const places = placesOf(input.memberships, holds, input.billingOn);
  const pending: DueLine[] = [];
  const active = input.memberships.filter(row => row.status === 'active');
  for (const row of active) {
    const profiles = profilesForMembership(row, input.profiles, input.merchantLocationId);
    const explicit = row.autopayMethod === 'card' || row.autopayMethod === 'bank' ? row.autopayMethod : null;
    const choice = pickPaymentWithFallback(profiles, {
      merchantLocationId: input.merchantLocationId,
      autopayMethod: explicit,
      on: input.billingOn,
    });
    const method = choice.profile
      ? (choice.method || explicit || methodFor(row, profiles))
      : (explicit || methodFor(row, profiles));
    const goninja = row.locationId === 'goninjaW' || row.locationId === 'goninjaV';
    const place = goninja ? householdPlace(row, active, holds, input.billingOn) : (places.get(row.membershipId) ?? 0);
    const priced = priceMembership(row, place, input);
    const frozen = activeHold(holds, row.membershipId, input.billingOn);
    if (frozen) {
      if (frozen.holdFeeCents > 0 && monthlyHoldFeeDue({
        billingOn: input.billingOn,
        startOn: frozen.startOn,
        endOn: frozen.endOn,
        anchorOn: row.nextBillOn || frozen.startOn,
      })) {
        const feeCents = feeFor(frozen.holdFeeCents, method, input.fee);
        let disposition: DueLine['disposition'] = 'draft';
        let reason: DueLine['reason'] = null;
        if (row.manualPayment) {
          disposition = 'held';
          reason = 'manual_pay';
        } else if (!choice.profile) {
          disposition = 'held';
          reason = 'no_saved_payment';
        }
        pending.push({
          membershipId: row.membershipId,
          familyId: row.familyId,
          memberRef: row.memberRef.trim(),
          locationId: row.locationId,
          merchantLocationId: input.merchantLocationId,
          planName: 'Hold fee',
          billingOn: input.billingOn,
          listCents: frozen.holdFeeCents,
          discountCents: 0,
          tuitionCents: frozen.holdFeeCents,
          feeCents: disposition === 'draft' ? feeCents : feeCents,
          totalCents: disposition === 'draft' ? frozen.holdFeeCents + feeCents : frozen.holdFeeCents + feeCents,
          method,
          fallbackFrom: disposition === 'draft' ? choice.fallbackFrom : null,
          paymentProfileId: disposition === 'draft' && choice.profile ? choice.profile.paymentProfileId : null,
          customerProfileId: disposition === 'draft' && choice.profile ? choice.profile.customerProfileId : null,
          disposition,
          reason,
          retry: false,
          rateCode: null,
          rateNote: null,
          kind: 'hold_fee',
        });
      }
      continue;
    }
    const comingBack = resumeHold(holds, row.membershipId, input.billingOn);
    const retryOn = row.ledgerStatus === 'failed'
      ? scheduledRetryDate({
        retryOn: row.ledgerRetryOn,
        declinedOn: row.ledgerPeriodOn,
        automaticRetries: row.automaticRetries,
      })
      : null;
    const regular = regularDraftOn(row, method, priced.cadence, priced.planName, input);
    const retry = retryOn === input.billingOn;
    const netProration = comingBack
      ? (comingBack.resumeProrationCents || 0) - (comingBack.prorationCreditCents || 0)
      : 0;
    const suppressTuition = !!(comingBack
      && comingBack.resumeProrationCents > 0
      && comingBack.nextBillAfter
      && comingBack.nextBillAfter !== input.billingOn);
    if (comingBack && netProration !== 0) {
      const amount = netProration;
      const feeCents = amount > 0 ? feeFor(amount, method, input.fee) : 0;
      let disposition: DueLine['disposition'] = 'draft';
      let reason: DueLine['reason'] = null;
      if (row.manualPayment) {
        disposition = 'held';
        reason = 'manual_pay';
      } else if (!choice.profile && amount > 0) {
        disposition = 'held';
        reason = 'no_saved_payment';
      }
      pending.push({
        membershipId: row.membershipId,
        familyId: row.familyId,
        memberRef: row.memberRef.trim(),
        locationId: row.locationId,
        merchantLocationId: input.merchantLocationId,
        planName: amount < 0 ? 'Proration credit' : 'Proration',
        billingOn: input.billingOn,
        listCents: Math.max(0, amount),
        discountCents: 0,
        tuitionCents: amount,
        feeCents: disposition === 'draft' ? feeCents : 0,
        totalCents: disposition === 'draft' ? amount + feeCents : amount,
        method: amount === 0 ? null : method,
        fallbackFrom: disposition === 'draft' ? choice.fallbackFrom : null,
        paymentProfileId: disposition === 'draft' && choice.profile ? choice.profile.paymentProfileId : null,
        customerProfileId: disposition === 'draft' && choice.profile ? choice.profile.customerProfileId : null,
        disposition,
        reason,
        retry: false,
        rateCode: priced.rateCode,
        rateNote: priced.rateNote,
        kind: 'proration',
      });
    }
    if (suppressTuition || (!regular && !retry)) continue;
    const picked = choice.profile;
    let disposition: DueLine['disposition'] = 'draft';
    let reason: DueLine['reason'] = null;
    const feeCents = priced.tuitionCents > 0 ? feeFor(priced.tuitionCents, method, input.fee) : 0;
    if (!(priced.tuitionCents > 0)) {
      disposition = 'held';
      reason = 'zero_amount';
    } else if (row.manualPayment) {
      disposition = 'held';
      reason = 'manual_pay';
    } else if (!picked) {
      disposition = 'held';
      reason = 'no_saved_payment';
    }
    pending.push({
      membershipId: row.membershipId,
      familyId: row.familyId,
      memberRef: row.memberRef.trim(),
      locationId: row.locationId,
      merchantLocationId: input.merchantLocationId,
      planName: priced.planName,
      billingOn: input.billingOn,
      listCents: priced.listCents,
      discountCents: priced.discountCents,
      tuitionCents: priced.tuitionCents,
      feeCents: disposition === 'draft' ? feeCents : (reason === 'zero_amount' ? 0 : feeCents),
      totalCents: disposition === 'draft' ? priced.tuitionCents + feeCents : (reason === 'zero_amount' ? 0 : priced.tuitionCents + feeCents),
      method: reason === 'zero_amount' ? null : method,
      fallbackFrom: disposition === 'draft' ? choice.fallbackFrom : null,
      paymentProfileId: disposition === 'draft' && picked ? picked.paymentProfileId : null,
      customerProfileId: disposition === 'draft' && picked ? picked.customerProfileId : null,
      disposition,
      reason,
      retry: retry && !regular,
      rateCode: priced.rateCode,
      rateNote: priced.rateNote,
      kind: 'tuition',
    });
  }
  const drafts = pending.filter(line => line.disposition === 'draft')
    .sort((a, b) => a.membershipId.localeCompare(b.membershipId));
  const seen = new Set<string>();
  const duplicateIds = new Set<string>();
  for (const line of drafts) {
    const member = line.memberRef || line.membershipId;
    const key = `${member}|${line.billingOn}|${line.planName.toLowerCase()}|${line.tuitionCents}`;
    if (seen.has(key)) duplicateIds.add(line.membershipId);
    else seen.add(key);
  }
  return pending.map(line => {
    if (!duplicateIds.has(line.membershipId)) return line;
    return {
      ...line,
      disposition: 'skipped',
      reason: 'duplicate_line',
      paymentProfileId: null,
      customerProfileId: null,
      feeCents: 0,
      totalCents: 0,
    };
  });
}

export type DueBillingEnv = {
  BILLING_CHARGES_ENABLED?: string;
  databaseUrl?: string;
  expectHost?: string;
};

/**
 * Why a non-dry run still does not charge.
 * Dry-run returns null. Flag off, or a host that is not the test project,
 * blocks before the not-submitted result. This job never calls the gateway.
 */
export function dueChargeBlock(input: {
  dryRun: boolean;
  env?: DueBillingEnv;
}): string | null {
  if (input.dryRun) return null;
  if (input.env?.BILLING_CHARGES_ENABLED !== '1') return 'billing_flag';
  if (targetRefusal(input.env?.databaseUrl || '', input.env?.expectHost || '')) return 'test_host';
  return 'not_submitted';
}

export type DueBillingReport = {
  billingOn: string;
  merchantLocationId: string;
  schools: string[];
  dryRun: boolean;
  submitted: false;
  charged: false;
  gatewayCalls: 0;
  chargeBlock: string | null;
  lines: DueLine[];
  draftCount: number;
  heldCount: number;
  skippedCount: number;
  totalCents: number;
};

function day(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  const text = String(value);
  const match = text.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function int(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function methodOf(value: unknown): PayMethod | null {
  return value === 'card' || value === 'bank' ? value : null;
}

function mapMembership(row: Record<string, unknown>): DueMembership {
  return {
    membershipId: String(row.membership_id),
    familyId: String(row.family_id),
    memberRef: row.member_ref == null ? '' : String(row.member_ref),
    locationId: String(row.location_id),
    status: String(row.status || ''),
    startedOn: day(row.started_on) || '',
    nextBillOn: day(row.next_bill_on),
    billingCadence: row.billing_cadence == null ? null : String(row.billing_cadence),
    planInterval: row.plan_interval == null ? null : String(row.plan_interval),
    planName: row.plan_name == null ? '' : String(row.plan_name),
    program: row.program == null ? '' : String(row.program),
    amountCents: int(row.amount_cents),
    discountBps: int(row.discount_bps),
    manualPayment: row.manual_payment === true,
    autopayMethod: methodOf(row.autopay_method),
    overrideAmountCents: row.override_amount_cents == null ? null : int(row.override_amount_cents),
    overridePlan: row.override_plan == null ? null : String(row.override_plan),
    overrideCadence: row.override_cadence == null ? null : String(row.override_cadence),
    overrideFirstChargeOn: day(row.override_first_charge_on),
    ignoreGymdeskNext: row.ignore_gymdesk_next_draft === true,
    ledgerStatus: row.ledger_status == null ? null : String(row.ledger_status),
    automaticRetries: int(row.automatic_retries),
    ledgerPeriodOn: day(row.ledger_period_on),
    ledgerRetryOn: day(row.ledger_retry_on),
    lvlupMartialArts: row.lvlup_martial_arts === true,
    rateRule: row.rate_rule == null ? null : String(row.rate_rule),
  };
}

function mapProfile(row: Record<string, unknown>): LinkedSavedProfile {
  const linkStatus = row.link_status === 'confirmed' || row.link_status === 'needs_staff_confirm'
    ? row.link_status
    : null;
  return {
    ownerFamilyId: String(row.owner_family_id || ''),
    merchantLocationId: String(row.merchant_location_id || ''),
    customerProfileId: String(row.customer_profile_id || ''),
    paymentProfileId: String(row.payment_profile_id || ''),
    methodType: methodOf(row.method_type),
    expMonth: row.exp_month == null ? null : int(row.exp_month),
    expYear: row.exp_year == null ? null : int(row.exp_year),
    linkStatus,
    isDefault: row.is_default === true,
    linkFamilyId: row.link_family_id == null ? null : String(row.link_family_id),
    linkSchoolId: row.link_school_id == null ? null : String(row.link_school_id),
    linkMerchantId: row.link_merchant_id == null ? null : String(row.link_merchant_id),
    linkDefault: row.link_default === true,
  };
}

async function loadMemberships(client: Queryable, schools: string[]): Promise<DueMembership[]> {
  const result = await client.query(
    `select ms.id::text as membership_id,
            ms.family_id::text as family_id,
            coalesce(ms.gymdesk_member_id, '') as member_ref,
            ms.location_id,
            ms.status::text as status,
            to_char(ms.started_on, 'YYYY-MM-DD') as started_on,
            to_char(ms.next_bill_on, 'YYYY-MM-DD') as next_bill_on,
            ms.billing_cadence,
            ms.manual_payment,
            ms.autopay_method,
            ms.discount_bps,
            p.name as plan_name,
            p.program::text as program,
            p.amount_cents,
            p.interval::text as plan_interval,
            p.rate_rule,
            exists (
              select 1
                from membership_members self_link
                join membership_members other_link on other_link.member_id = self_link.member_id
                join memberships other_ms on other_ms.id = other_link.membership_id
                join plans other_plan on other_plan.id = other_ms.plan_id
               where self_link.membership_id = ms.id
                 and other_ms.id <> ms.id
                 and other_ms.status::text in ('active', 'hold')
                 and other_ms.location_id in ('waunakee', 'eastmad', 'verona', 'deforest')
                 and other_plan.program::text = 'taekwondo'
            ) as lvlup_martial_arts,
            ov.amount_cents as override_amount_cents,
            nullif(ov.plan_name, '') as override_plan,
            ov.billing_cadence as override_cadence,
            to_char(ov.first_charge_on, 'YYYY-MM-DD') as override_first_charge_on,
            ov.ignore_gymdesk_next_draft,
            led.status as ledger_status,
            led.automatic_retries,
            to_char(led.period_on, 'YYYY-MM-DD') as ledger_period_on,
            to_char(led.retry_on, 'YYYY-MM-DD') as ledger_retry_on
       from memberships ms
       join plans p on p.id = ms.plan_id
       left join lateral (
         select amount_cents, plan_name, billing_cadence, first_charge_on, ignore_gymdesk_next_draft
           from imported_billing_overrides o
          where o.location_id = ms.location_id
            and o.gymdesk_member_id = ms.gymdesk_member_id
            and (
              o.applied_to_membership_id = ms.id
              or lower(o.plan_name) = lower(p.name)
              or o.plan_name = ''
            )
          order by (o.applied_to_membership_id = ms.id) desc,
                   (lower(o.plan_name) = lower(p.name)) desc
          limit 1
       ) ov on true
       left join lateral (
         select status, automatic_retries, period_on, retry_on
           from billing_charge_ledger
          where membership_id = ms.id
            and status = 'failed'
            and automatic_retries = 0
          order by period_on desc
          limit 1
       ) led on true
      where ms.status = 'active'
        and ms.status::text <> 'superseded'
        and ms.location_id = any($1::text[])`,
    [schools],
  );
  return result.rows.map(mapMembership);
}

async function loadProfiles(client: Queryable, merchantLocationId: string, familyIds: string[]): Promise<LinkedSavedProfile[]> {
  if (!familyIds.length) return [];
  const result = await client.query(
    `select pp.family_id::text as owner_family_id,
            pp.location_id as merchant_location_id,
            pp.customer_profile_id,
            pp.payment_profile_id,
            pp.method_type,
            pp.exp_month,
            pp.exp_year,
            pp.link_status,
            pp.is_default,
            ppl.family_id::text as link_family_id,
            ppl.location_id as link_school_id,
            ppl.merchant_location_id as link_merchant_id,
            ppl.is_default as link_default
       from payment_profiles pp
       left join payment_profile_links ppl
         on ppl.profile_id = pp.id
        and ppl.merchant_location_id = pp.location_id
      where pp.link_status = 'confirmed'
        and pp.location_id = $1
        and (
          pp.family_id = any($2::uuid[])
          or ppl.family_id = any($2::uuid[])
        )`,
    [merchantLocationId, familyIds],
  );
  return result.rows.map(mapProfile);
}

async function loadFee(client: Queryable, merchantLocationId: string): Promise<FeeConfig> {
  const result = await client.query(
    `select pass_through, card_fee_bps, card_fee_fixed_cents, ach_fee_bps, ach_fee_cents
       from merchant_accounts
      where location_id = $1`,
    [merchantLocationId],
  );
  const row = result.rows[0];
  if (!row) return DEFAULT_PROCESSING_FEE;
  return {
    passThrough: row.pass_through !== false,
    cardFeeBps: row.card_fee_bps == null ? DEFAULT_PROCESSING_FEE.cardFeeBps : int(row.card_fee_bps),
    cardFeeFixedCents: int(row.card_fee_fixed_cents),
    achFeeBps: row.ach_fee_bps == null ? DEFAULT_PROCESSING_FEE.achFeeBps : int(row.ach_fee_bps),
    achFeeCents: int(row.ach_fee_cents),
  };
}

async function loadWeekdays(client: Queryable, merchantLocationId: string): Promise<WeekdayConfig> {
  const result = await client.query(
    `select method_type, weekday
       from merchant_draft_weekdays
      where merchant_location_id = $1`,
    [merchantLocationId],
  );
  const config: WeekdayConfig = { card: null, bank: null };
  for (const row of result.rows) {
    const dayNumber = int(row.weekday);
    if (row.method_type === 'card') config.card = dayNumber;
    if (row.method_type === 'bank') config.bank = dayNumber;
  }
  return config;
}

async function loadFamilyRules(client: Queryable, schools: string[]): Promise<Map<string, FamilyDiscountRule>> {
  const rules = new Map<string, FamilyDiscountRule>();
  const result = await client.query(
    `select location_id, percent_off, starts_at_member
       from family_discount_rules
      where location_id = any($1::text[])`,
    [schools],
  );
  for (const row of result.rows) {
    rules.set(String(row.location_id), {
      percentOff: int(row.percent_off),
      startsAtMember: int(row.starts_at_member) || 3,
    });
  }
  return rules;
}

function mapHold(row: Record<string, unknown>): DueHold {
  const mode = row.billing_mode === 'shift' ? 'shift' : 'keep_day_prorate';
  return {
    membershipId: String(row.membership_id),
    startOn: day(row.start_on) || '',
    endOn: day(row.end_on),
    status: String(row.status || ''),
    holdFeeCents: int(row.hold_fee_cents),
    billingMode: mode,
    resumeProrationCents: int(row.resume_proration_cents),
    prorationCreditCents: int(row.proration_credit_cents),
    nextBillAfter: day(row.next_bill_after),
    resumeChargeOn: day(row.resume_charge_on),
  };
}

async function loadHoldWindows(client: Queryable, schools: string[]): Promise<DueHold[]> {
  const freezes = await client.query(
    `select f.membership_id::text as membership_id,
            to_char(f.start_on, 'YYYY-MM-DD') as start_on,
            to_char(f.end_on, 'YYYY-MM-DD') as end_on,
            f.status,
            f.hold_fee_cents,
            f.billing_mode,
            f.resume_proration_cents,
            f.proration_credit_cents,
            to_char(f.next_bill_after, 'YYYY-MM-DD') as next_bill_after,
            case when f.end_on is null then null else to_char(f.end_on + 1, 'YYYY-MM-DD') end as resume_charge_on
       from membership_freezes f
       join memberships ms on ms.id = f.membership_id
      where f.status in ('active', 'ended')
        and ms.location_id = any($1::text[])`,
    [schools],
  );
  const legacy = await client.query(
    `select h.membership_id::text as membership_id,
            to_char(h.start_on, 'YYYY-MM-DD') as start_on,
            to_char(h.end_on, 'YYYY-MM-DD') as end_on,
            h.status,
            0 as hold_fee_cents,
            'keep_day_prorate' as billing_mode,
            0 as resume_proration_cents,
            0 as proration_credit_cents,
            null as next_bill_after,
            case when h.end_on is null then null else to_char(h.end_on + 1, 'YYYY-MM-DD') end as resume_charge_on
       from holds h
       join memberships ms on ms.id = h.membership_id
      where h.status in ('active', 'approved')
        and ms.location_id = any($1::text[])
        and not exists (
          select 1 from membership_freezes f where f.hold_id = h.id
        )`,
    [schools],
  );
  return [...freezes.rows.map(mapHold), ...legacy.rows.map(mapHold)];
}

async function loadHouseholdRules(client: Queryable, schools: string[]): Promise<HouseholdDiscountRule[]> {
  const result = await client.query(
    `select location_id, program, second_kind, second_percent, second_amount_cents,
            third_kind, third_percent, third_amount_cents
       from household_discount_rules
      where active = true
        and (location_id = any($1::text[]) or location_id = 'all')`,
    [schools],
  );
  return result.rows.map(row => ({
    locationId: String(row.location_id),
    program: String(row.program),
    secondKind: row.second_kind === 'amount' ? 'amount' : 'percent',
    secondPercent: Number(row.second_percent ?? 0),
    secondAmountCents: int(row.second_amount_cents),
    thirdKind: row.third_kind === 'amount' ? 'amount' : 'percent',
    thirdPercent: Number(row.third_percent ?? 0),
    thirdAmountCents: int(row.third_amount_cents),
  }));
}

function reportOf(input: {
  billingOn: string;
  scope: BillingScope;
  dryRun: boolean;
  chargeBlock: string | null;
  lines: DueLine[];
}): DueBillingReport {
  const drafts = input.lines.filter(line => line.disposition === 'draft');
  return {
    billingOn: input.billingOn,
    merchantLocationId: input.scope.merchantLocationId,
    schools: input.scope.schools,
    dryRun: input.dryRun,
    submitted: false,
    charged: false,
    gatewayCalls: 0,
    chargeBlock: input.chargeBlock,
    lines: input.lines,
    draftCount: drafts.length,
    heldCount: input.lines.filter(line => line.disposition === 'held').length,
    skippedCount: input.lines.filter(line => line.disposition === 'skipped').length,
    totalCents: drafts.reduce((sum, line) => sum + line.totalCents, 0),
  };
}

async function persistRun(client: Queryable, report: DueBillingReport): Promise<void> {
  const inserted = await client.query(
    `insert into due_billing_runs
       (billing_on, merchant_location_id, dry_run, submitted, charged, gateway_calls,
        draft_count, held_count, skipped_count, total_cents, charge_block)
     values ($1::date, $2, $3, false, false, 0, $4, $5, $6, $7, $8)
     returning id`,
    [
      report.billingOn,
      report.merchantLocationId,
      report.dryRun,
      report.draftCount,
      report.heldCount,
      report.skippedCount,
      report.totalCents,
      report.chargeBlock,
    ],
  );
  const runId = inserted.rows[0]?.id;
  if (!runId) throw new Error('due billing run was not recorded');
  for (const line of report.lines) {
    await client.query(
      `insert into due_billing_lines
         (run_id, membership_id, family_id, member_ref, location_id, merchant_location_id,
          plan_name, billing_on, list_cents, discount_cents, tuition_cents, fee_cents, total_cents,
          method_type, payment_profile_ref, disposition, reason, retry, fallback_from, rate_code, rate_note, line_kind)
       values ($1, $2::uuid, $3::uuid, $4, $5, $6, $7, $8::date, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
      [
        runId,
        line.membershipId,
        line.familyId,
        line.memberRef || line.membershipId,
        line.locationId,
        line.merchantLocationId,
        line.planName,
        line.billingOn,
        line.listCents,
        line.discountCents,
        line.tuitionCents,
        line.feeCents,
        line.totalCents,
        line.method,
        line.paymentProfileId,
        line.disposition,
        line.reason,
        line.retry,
        line.fallbackFrom,
        line.rateCode,
        line.rateNote,
        line.kind || 'tuition',
      ],
    );
  }
}

/**
 * Select the memberships due on billingOn and write the run report.
 * dryRun defaults to true. Nothing in this function calls a gateway.
 */
export async function runDueBilling(client: Queryable, input: {
  merchantOrSchool: string;
  billingOn: string;
  dryRun?: boolean;
  env?: DueBillingEnv;
}): Promise<DueBillingReport> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.billingOn)) {
    throw new Error('billingOn must be YYYY-MM-DD');
  }
  const scope = billingScope(input.merchantOrSchool);
  const dryRun = input.dryRun !== false;
  const [memberships, fee, weekdays, familyRules, householdRules, holds] = await Promise.all([
    loadMemberships(client, scope.schools),
    loadFee(client, scope.merchantLocationId),
    loadWeekdays(client, scope.merchantLocationId),
    loadFamilyRules(client, scope.schools),
    loadHouseholdRules(client, scope.schools),
    loadHoldWindows(client, scope.schools),
  ]);
  const familyIds = [...new Set(memberships.map(row => row.familyId))];
  const profiles = await loadProfiles(client, scope.merchantLocationId, familyIds);
  const lines = buildDueDrafts({
    billingOn: input.billingOn,
    merchantLocationId: scope.merchantLocationId,
    memberships,
    profiles,
    weekdays,
    familyRules,
    householdRules,
    fee,
    holds,
  });
  const report = reportOf({
    billingOn: input.billingOn,
    scope,
    dryRun,
    chargeBlock: dueChargeBlock({ dryRun, env: input.env }),
    lines,
  });
  await persistRun(client, report);
  return report;
}
