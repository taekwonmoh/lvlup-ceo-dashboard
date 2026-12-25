/**
 * Pure GymDesk-style hold math. No database, no gateway, no messages.
 *
 * keep_day_prorate keeps the original bill day, skips scheduled charges inside
 * the hold, credits frozen days already paid, and charges the gap from the
 * resume date to the next bill day. shift moves next_bill_on forward by the
 * hold length in days. Discounts apply to the net cycle before it is prorated.
 *
 * A price paid 6 or 12 months at a time always moves by the days on hold. Keeping the bill day
 * would skip a whole paid term for a short hold, or give nothing back for one in the middle.
 */

export type BillingMode = 'keep_day_prorate' | 'shift';

export type HoldCycle = 'every_4_weeks' | 'every_2_weeks' | 'monthly' | 'prepaid' | 'weekly' | 'every_6_months' | 'yearly';

export type FamilySibling = {
  membershipId: string;
  amountCents: number;
  discountBps?: number;
  frozen?: boolean;
};

export type FamilyDiscountSpec = {
  percentOff: number;
  startsAtMember: number;
};

export type HoldMathInput = {
  startOn: string;
  endOn?: string | null;
  indefinite?: boolean;
  billingMode?: BillingMode | string | null;
  cycle?: string | null;
  amountCents: number;
  discountBps?: number;
  familyDiscountPercent?: number;
  familyDiscountCents?: number;
  nextBillOn?: string | null;
  paidThroughOn?: string | null;
  endsOn?: string | null;
  holdFeeCents?: number;
  applyCredit?: boolean;
  extendMembership?: boolean;
  bookingsInWindow?: number;
  siblings?: FamilySibling[];
  familyRule?: FamilyDiscountSpec | null;
  membershipId?: string | null;
  /** First day back. When set, endOn is the last frozen day. */
  resumeOn?: string | null;
};

export type SkippedCharge = { on: string; amountCents: number };

export type FamilyPlace = { membershipId: string; place: number; discountCents: number; amountCents: number };

export type FamilyDiscountImpact = {
  excludedMembershipId: string | null;
  placesBefore: FamilyPlace[];
  placesAfter: FamilyPlace[];
  payerStillActive: boolean;
  frozenChargeCleared: boolean;
};

export type HoldPreview = {
  skippedCharges: SkippedCharge[];
  prorationCreditCents: number;
  resumeProrationCents: number;
  holdFeeCents: number;
  nextBillBefore: string | null;
  nextBillAfter: string | null;
  prepaidExtensionDays: number;
  bookingsToRemoveCount: number;
  familyDiscountImpact: FamilyDiscountImpact;
  holdDays: number;
  indefinite: boolean;
  billingMode: BillingMode;
  cycle: HoldCycle;
  netCycleCents: number;
  resumeOn: string | null;
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  const day = Math.min(d, last);
  return new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), day)).toISOString().slice(0, 10);
}

/** Whole days from a to b. b is exclusive. */
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  const ms = Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad);
  return Math.round(ms / 86400000);
}

export function inclusiveDays(start: string, end: string): number {
  if (!DATE_RE.test(start) || !DATE_RE.test(end) || end < start) return 0;
  return daysBetween(start, end) + 1;
}

export function normalizeCycle(raw: string | null | undefined): HoldCycle {
  const value = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (value === 'every_4_weeks' || value === '4_week' || value === '4_weeks' || value === 'four_week' || value === 'four_weeks') return 'every_4_weeks';
  if (value === 'every_2_weeks' || value === '2_week' || value === '2_weeks' || value === 'biweekly') return 'every_2_weeks';
  if (value === 'prepaid' || value === 'prepaid_term' || value === 'fixed' || value === 'fixed_term' || value === 'term') return 'prepaid';
  if (value === 'weekly') return 'weekly';
  if (value === 'every_6_months' || value === 'semiannual') return 'every_6_months';
  if (value === 'yearly' || value === 'annual' || value === 'annually') return 'yearly';
  return 'monthly';
}

export function normalizeBillingMode(raw: string | null | undefined): BillingMode {
  return String(raw || '').trim().toLowerCase() === 'shift' ? 'shift' : 'keep_day_prorate';
}

/** Prices that cover so long that a hold moves the next bill by its own days. */
export const LONG_CYCLES = ['every_6_months', 'yearly'];

/** How a hold treats the bill date. Long prices have one way, whatever was asked for. */
export function holdModeFor(cycle: string | null | undefined, asked: string | null | undefined): BillingMode {
  return LONG_CYCLES.includes(normalizeCycle(cycle)) ? 'shift' : normalizeBillingMode(asked);
}

function stepForward(iso: string, cycle: HoldCycle): string {
  if (cycle === 'every_4_weeks') return addDays(iso, 28);
  if (cycle === 'every_2_weeks') return addDays(iso, 14);
  if (cycle === 'weekly') return addDays(iso, 7);
  if (cycle === 'every_6_months') return addMonths(iso, 6);
  if (cycle === 'yearly') return addMonths(iso, 12);
  if (cycle === 'prepaid') return iso;
  return addMonths(iso, 1);
}

function stepBack(iso: string, cycle: HoldCycle): string {
  if (cycle === 'every_4_weeks') return addDays(iso, -28);
  if (cycle === 'every_2_weeks') return addDays(iso, -14);
  if (cycle === 'weekly') return addDays(iso, -7);
  if (cycle === 'every_6_months') return addMonths(iso, -6);
  if (cycle === 'yearly') return addMonths(iso, -12);
  if (cycle === 'prepaid') return iso;
  return addMonths(iso, -1);
}

function applyBps(cents: number, bps: number): number {
  const list = Math.max(0, Math.round(cents) || 0);
  const off = Math.min(10000, Math.max(0, Math.round(bps) || 0));
  return Math.max(0, Math.round(list * (10000 - off) / 10000));
}

function overlapDays(aStart: string, aEnd: string, bStart: string, bEnd: string): number {
  const start = aStart > bStart ? aStart : bStart;
  const end = aEnd < bEnd ? aEnd : bEnd;
  if (end < start) return 0;
  return daysBetween(start, end) + 1;
}

function rankSiblings(rows: FamilySibling[]): FamilySibling[] {
  return [...rows].sort((a, b) => {
    const price = Math.round(b.amountCents) - Math.round(a.amountCents);
    if (price !== 0) return price;
    return a.membershipId.localeCompare(b.membershipId);
  });
}

function familyOff(amountCents: number, place: number, rule: FamilyDiscountSpec | null | undefined): number {
  if (!rule || amountCents <= 0 || place < 0) return 0;
  if (place + 1 < Math.max(1, rule.startsAtMember || 1)) return 0;
  const percent = Math.max(0, rule.percentOff || 0);
  return Math.min(amountCents, Math.round(amountCents * percent / 100));
}

function placesFor(rows: FamilySibling[], rule: FamilyDiscountSpec | null | undefined): FamilyPlace[] {
  const ranked = rankSiblings(rows);
  return ranked.map((row, place) => ({
    membershipId: row.membershipId,
    place,
    amountCents: Math.max(0, Math.round(row.amountCents) || 0),
    discountCents: familyOff(Math.max(0, Math.round(row.amountCents) || 0), place, rule),
  }));
}

function familyImpact(input: HoldMathInput): FamilyDiscountImpact {
  const id = input.membershipId ? String(input.membershipId) : null;
  const siblings = input.siblings || [];
  if (!siblings.length || !input.familyRule) {
    return {
      excludedMembershipId: id,
      placesBefore: [],
      placesAfter: [],
      payerStillActive: siblings.some(row => row.membershipId !== id && !row.frozen) || siblings.length === 0,
      frozenChargeCleared: true,
    };
  }
  const before = placesFor(siblings.filter(row => !row.frozen), input.familyRule);
  const after = placesFor(siblings.filter(row => !row.frozen && row.membershipId !== id), input.familyRule);
  return {
    excludedMembershipId: id,
    placesBefore: before,
    placesAfter: after,
    payerStillActive: after.length > 0,
    frozenChargeCleared: !after.some(row => row.membershipId === id),
  };
}

function netCycleCents(input: HoldMathInput, impact: FamilyDiscountImpact): number {
  let net = applyBps(input.amountCents, input.discountBps || 0);
  if (input.familyDiscountCents) {
    net -= Math.max(0, Math.round(input.familyDiscountCents));
  } else if (input.familyDiscountPercent) {
    net -= Math.round(net * Math.max(0, input.familyDiscountPercent) / 100);
  } else if (input.membershipId && impact.placesBefore.length) {
    const mine = impact.placesBefore.find(row => row.membershipId === input.membershipId);
    if (mine) net -= mine.discountCents;
  }
  return Math.max(0, net);
}

function roundShare(net: number, days: number, cycleDays: number): number {
  if (net <= 0 || days <= 0 || cycleDays <= 0) return 0;
  return Math.round(net * days / cycleDays);
}

type ScheduleScan = { skipped: string[]; nextAfter: string | null };

function scanSchedule(nextBillOn: string, cycle: HoldCycle, startOn: string, endOn: string | null): ScheduleScan {
  if (cycle === 'prepaid') return { skipped: [], nextAfter: nextBillOn };
  if (!endOn) {
    return { skipped: nextBillOn >= startOn ? [nextBillOn] : [], nextAfter: null };
  }
  let cursor = nextBillOn;
  for (let i = 0; i < 8 && stepBack(cursor, cycle) < cursor && stepBack(cursor, cycle) >= startOn; i++) {
    cursor = stepBack(cursor, cycle);
  }
  const skipped: string[] = [];
  let nextAfter: string | null = null;
  for (let i = 0; i < 48; i++) {
    if (cursor > endOn) {
      if (cursor >= nextBillOn) nextAfter = cursor;
      break;
    }
    if (cursor >= startOn && cursor >= nextBillOn && cursor <= endOn) skipped.push(cursor);
    const next = stepForward(cursor, cycle);
    if (next <= cursor) break;
    cursor = next;
  }
  if (!nextAfter && nextBillOn > endOn) nextAfter = nextBillOn;
  return { skipped, nextAfter };
}

function paidCredit(input: {
  net: number;
  cycle: HoldCycle;
  startOn: string;
  endOn: string;
  nextBillOn: string;
  paidThroughOn: string;
  applyCredit: boolean;
}): number {
  if (!input.applyCredit || input.cycle === 'prepaid') return 0;
  const prev = stepBack(input.nextBillOn, input.cycle);
  const cycleDays = daysBetween(prev, input.nextBillOn);
  if (cycleDays <= 0) return 0;
  const paidEnd = input.paidThroughOn < addDays(input.nextBillOn, -1) ? input.paidThroughOn : addDays(input.nextBillOn, -1);
  if (paidEnd < prev) return 0;
  const days = overlapDays(input.startOn, input.endOn, prev, paidEnd);
  return roundShare(input.net, days, cycleDays);
}

function resumeCharge(input: {
  net: number;
  cycle: HoldCycle;
  resumeOn: string | null;
  nextAfter: string | null;
}): number {
  if (!input.resumeOn || !input.nextAfter || input.cycle === 'prepaid') return 0;
  if (input.resumeOn >= input.nextAfter) return 0;
  const cycleDays = daysBetween(stepBack(input.nextAfter, input.cycle), input.nextAfter);
  const days = daysBetween(input.resumeOn, input.nextAfter);
  return roundShare(input.net, days, cycleDays);
}

export function monthlyHoldFeeDue(input: {
  billingOn: string;
  startOn: string;
  endOn: string | null;
  anchorOn: string | null;
}): boolean {
  if (!DATE_RE.test(input.billingOn) || !DATE_RE.test(input.startOn)) return false;
  if (input.billingOn < input.startOn) return false;
  if (input.endOn && input.billingOn > input.endOn) return false;
  const anchor = input.anchorOn && DATE_RE.test(input.anchorOn) ? input.anchorOn : input.startOn;
  const anchorDay = Number(anchor.slice(8, 10));
  const year = Number(input.billingOn.slice(0, 4));
  const month = Number(input.billingOn.slice(5, 7));
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Number(input.billingOn.slice(8, 10)) === Math.min(anchorDay, last);
}

export function previewHold(input: HoldMathInput): HoldPreview {
  const cycle = normalizeCycle(input.cycle);
  const billingMode = holdModeFor(cycle, input.billingMode);
  const indefinite = input.indefinite === true || input.endOn == null || input.endOn === '';
  const startOn = input.startOn;
  const endOn = indefinite ? null : String(input.endOn);
  const holdDays = !endOn ? 0 : inclusiveDays(startOn, endOn);
  const resumeOn = input.resumeOn || (endOn ? addDays(endOn, 1) : null);
  const impact = familyImpact(input);
  const net = netCycleCents(input, impact);
  const nextBillBefore = input.nextBillOn && DATE_RE.test(input.nextBillOn) ? input.nextBillOn : null;
  const applyCredit = input.applyCredit !== false;
  const extend = input.extendMembership !== false;
  const holdFeeCents = Math.max(0, Math.round(input.holdFeeCents || 0));

  let skippedOn: string[] = [];
  let nextBillAfter: string | null = nextBillBefore;
  if (billingMode === 'shift') {
    // A bill due before the hold starts is still due. The one after it moves.
    if (indefinite) nextBillAfter = null;
    else if (nextBillBefore && startOn <= nextBillBefore) nextBillAfter = addDays(nextBillBefore, holdDays);
  } else if (nextBillBefore && cycle !== 'prepaid') {
    const scan = scanSchedule(nextBillBefore, cycle, startOn, endOn);
    skippedOn = scan.skipped;
    nextBillAfter = scan.nextAfter;
  } else if (cycle === 'prepaid') {
    nextBillAfter = nextBillBefore;
  }

  const credit = endOn && nextBillBefore && input.paidThroughOn && DATE_RE.test(input.paidThroughOn)
    ? paidCredit({
      net,
      cycle,
      startOn,
      endOn,
      nextBillOn: nextBillBefore,
      paidThroughOn: input.paidThroughOn,
      applyCredit: applyCredit && billingMode === 'keep_day_prorate',
    })
    : 0;

  const resumeProrationCents = billingMode === 'keep_day_prorate'
    ? resumeCharge({ net, cycle, resumeOn: indefinite ? null : resumeOn, nextAfter: nextBillAfter })
    : 0;

  const prepaidExtensionDays = cycle === 'prepaid' && extend && !indefinite ? holdDays : 0;

  return {
    skippedCharges: skippedOn.map(on => ({ on, amountCents: net })),
    prorationCreditCents: credit,
    resumeProrationCents,
    holdFeeCents,
    nextBillBefore,
    nextBillAfter,
    prepaidExtensionDays,
    bookingsToRemoveCount: Math.max(0, Math.round(input.bookingsInWindow || 0)),
    familyDiscountImpact: impact,
    holdDays,
    indefinite,
    billingMode,
    cycle,
    netCycleCents: net,
    resumeOn: indefinite ? null : resumeOn,
  };
}

export function previewEarlyResume(input: HoldMathInput & { resumeOn: string }): HoldPreview {
  const last = addDays(input.resumeOn, -1);
  const endOn = last < input.startOn ? input.startOn : last;
  return previewHold({ ...input, endOn, indefinite: false, resumeOn: input.resumeOn });
}

/** Days to add to a prepaid ends_on / paid_through_on. */
export function extendedThrough(current: string | null | undefined, days: number): string | null {
  if (!current || !DATE_RE.test(current) || days <= 0) return current && DATE_RE.test(current) ? current : null;
  return addDays(current, days);
}
