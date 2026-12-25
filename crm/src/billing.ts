/**
 * Billing rules.
 * Brand-new plans created in the CRM still default from the plan name:
 * Mini-Tigers and grandfathered plans are monthly, and every other new plan
 * is every 4 weeks when no interval is stored.
 * Imported GymDesk memberships do not use that name rule. Each one keeps the
 * frequency on the membership (`billing_cadence`), parsed from the export.
 * The first draft comes from the scheduled last-paid date, then stepped to the
 * cutover. That step never moves earlier than GymDesk's next payment date when
 * the next payment date is already on or after the cutover. The join date is not
 * a billing anchor for an import.
 * No charge is sent from this file.
 *
 * Cutover is 2027-01-01. GymDesk bills through December 2026.
 */

export type Cadence =
  | 'weekly'
  | 'every_2_weeks'
  | 'every_4_weeks'
  | 'monthly'
  | 'every_6_months'
  | 'yearly'
  | 'prepaid_term';

export type RecurringCadence = Exclude<Cadence, 'prepaid_term'>;

export const CUTOVER_ON = '2027-01-01';

export const RECURRING_CADENCES: RecurringCadence[] = [
  'weekly',
  'every_2_weeks',
  'every_4_weeks',
  'monthly',
  'every_6_months',
  'yearly',
];

export type PlanCadenceInput = {
  name?: string;
  program?: string;
  grandfathered?: boolean;
  interval?: string | null;
};

const MINI = /mini[-\s]?tiger/i;

const FREQUENCY_LABELS: Record<string, RecurringCadence> = {
  weekly: 'weekly',
  week: 'weekly',
  'every week': 'weekly',
  'every 1 week': 'weekly',
  'every 2 weeks': 'every_2_weeks',
  'every 2 week': 'every_2_weeks',
  'every two weeks': 'every_2_weeks',
  '2 weeks': 'every_2_weeks',
  '2 week': 'every_2_weeks',
  biweekly: 'every_2_weeks',
  'bi weekly': 'every_2_weeks',
  fortnightly: 'every_2_weeks',
  'every 4 weeks': 'every_4_weeks',
  'every 4 week': 'every_4_weeks',
  'every four weeks': 'every_4_weeks',
  '4 weeks': 'every_4_weeks',
  '4 week': 'every_4_weeks',
  monthly: 'monthly',
  month: 'monthly',
  'every month': 'monthly',
  'every 6 months': 'every_6_months',
  'every 6 month': 'every_6_months',
  'every six months': 'every_6_months',
  '6 months': 'every_6_months',
  '6 month': 'every_6_months',
  semiannual: 'every_6_months',
  'semi annual': 'every_6_months',
  yearly: 'yearly',
  annual: 'yearly',
  annually: 'yearly',
  'every year': 'yearly',
  'every 12 months': 'yearly',
  'every 12 month': 'yearly',
  '12 months': 'yearly',
  '12 month': 'yearly',
  '1 year': 'yearly',
  'one year': 'yearly',
  'per year': 'yearly',
  'once a year': 'yearly',
  'once per year': 'yearly',
  prepaid: 'yearly',
  'prepaid annual': 'yearly',
  'annual prepaid': 'yearly',
  'prepaid yearly': 'yearly',
  'yearly prepaid': 'yearly',
  'semi annually': 'every_6_months',
  semiannually: 'every_6_months',
  'every six month': 'every_6_months',
  biannual: 'every_6_months',
  'bi annual': 'every_6_months',
  'twice a year': 'every_6_months',
  'twice yearly': 'every_6_months',
  'monthly on the 1st': 'monthly',
  'monthly on the 1': 'monthly',
};

/** `monthly on the 1st` bills on day 1. Other labels do not set an anchor day. */
export function anchorDayFromFrequency(raw: string): number | null {
  const key = normalizeFrequencyText(raw);
  if (key === 'monthly on the 1st' || key === 'monthly on the 1') return 1;
  return null;
}

export class BillingFrequencyError extends Error {
  code = 'unknown_frequency';
  raw: string;
  constructor(raw: string) {
    const shown = raw.trim() ? raw.trim() : '(blank)';
    super(
      `Unknown billing frequency "${shown}". Expected weekly, every 2 weeks, every 4 weeks, monthly, every 6 months, or yearly.`,
    );
    this.name = 'BillingFrequencyError';
    this.raw = raw;
  }
}

export function normalizeFrequencyText(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

/** Map a GymDesk frequency. Blank and unknown values throw. Never defaults to every 4 weeks. */
export function parseBillingFrequency(raw: string): RecurringCadence {
  const key = normalizeFrequencyText(raw);
  const found = FREQUENCY_LABELS[key];
  if (!found) throw new BillingFrequencyError(raw);
  return found;
}

/** A stored frequency, or null when there is none or it is not one we know. */
export function cadenceOf(raw: string | null | undefined): RecurringCadence | null {
  const value = String(raw || '').trim();
  if (!value) return null;
  try {
    return parseBillingFrequency(value);
  } catch {
    return null;
  }
}

export function isRecurringCadence(value: string | null | undefined): value is RecurringCadence {
  return !!value && (RECURRING_CADENCES as string[]).includes(value);
}

/**
 * Default for a plan created in the CRM when the caller did not pass a frequency.
 * A stored interval wins, including monthly, weekly, every 2 weeks, every 6 months,
 * and yearly. The plan name does not rewrite it. Mini-Tigers and grandfathered
 * plans are monthly only when no interval was stored. An unknown interval throws.
 * Imported memberships call `membershipCadence` instead of this.
 */
export function cadenceForPlan(plan: PlanCadenceInput): Cadence {
  const raw = plan.interval == null ? '' : String(plan.interval).trim();
  if (raw === 'prepaid_term') return 'prepaid_term';
  if (raw) {
    if (isRecurringCadence(raw)) return raw;
    return parseBillingFrequency(raw);
  }
  if (plan.grandfathered) return 'monthly';
  const label = `${plan.name || ''} ${plan.program || ''}`;
  if (MINI.test(label) || /grandfather/i.test(label)) return 'monthly';
  return 'every_4_weeks';
}

/** Imported frequency wins. A membership with no stored frequency uses the new-plan default. */
export function membershipCadence(input: {
  billingCadence?: string | null;
  plan?: PlanCadenceInput;
}): Cadence {
  const raw = input.billingCadence == null ? '' : String(input.billingCadence).trim();
  if (raw) {
    if (raw === 'prepaid_term') return 'prepaid_term';
    return parseBillingFrequency(raw);
  }
  return cadenceForPlan(input.plan || {});
}

/** Drafts in one prepaid year. */
export function prepaidPaymentCount(cadence: Cadence): number {
  if (cadence === 'weekly') return 52;
  if (cadence === 'every_2_weeks') return 26;
  if (cadence === 'every_4_weeks') return 13;
  if (cadence === 'monthly') return 12;
  if (cadence === 'every_6_months') return 2;
  if (cadence === 'yearly') return 1;
  return 1;
}

export function frequencyLabel(cadence: Cadence): string {
  if (cadence === 'weekly') return 'Weekly';
  if (cadence === 'every_2_weeks') return 'Every 2 weeks';
  if (cadence === 'every_4_weeks') return 'Every 4 weeks';
  if (cadence === 'monthly') return 'Monthly';
  if (cadence === 'every_6_months') return 'Every 6 months';
  if (cadence === 'yearly') return 'Yearly';
  return 'Prepaid';
}

/** Anchor is the membership start unless someone set a different date. */
export function billingAnchor(startedOn: string, anchorOn?: string | null): string {
  return anchorOn && /^\d{4}-\d{2}-\d{2}$/.test(anchorOn) ? anchorOn : startedOn;
}

export function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

/**
 * Move `months` ahead and clamp to that month.
 * `anchorDay` is the original billing day (29–31). Each step clamps from that
 * day, so Feb 28 does not become the new anchor and March does not stay on the 28th.
 */
export function addMonths(iso: string, months: number, anchorDay?: number | null): string {
  const [y, m, d] = iso.split('-').map(Number);
  const wanted = anchorDay != null && anchorDay >= 1 && anchorDay <= 31 ? anchorDay : d;
  const dt = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  const day = Math.min(wanted, last);
  return dt.toISOString().slice(0, 8) + String(day).padStart(2, '0');
}

/** One step forward on the cadence grid. Prepaid does not move. */
export function stepCadence(iso: string, cadence: Cadence, anchorDay?: number | null): string {
  if (cadence === 'weekly') return addDays(iso, 7);
  if (cadence === 'every_2_weeks') return addDays(iso, 14);
  if (cadence === 'every_4_weeks') return addDays(iso, 28);
  if (cadence === 'monthly') return addMonths(iso, 1, anchorDay);
  if (cadence === 'every_6_months') return addMonths(iso, 6, anchorDay);
  if (cadence === 'yearly') return addMonths(iso, 12, anchorDay);
  return iso;
}

function monthSpan(cadence: Cadence): number {
  if (cadence === 'monthly') return 1;
  if (cadence === 'every_6_months') return 6;
  if (cadence === 'yearly') return 12;
  return 0;
}

function dayOf(iso: string): number {
  return Number(iso.slice(8, 10));
}

/** Inclusive last day of the period that starts on `start`. */
export function periodEndOn(cadence: Cadence, start: string): string {
  if (cadence === 'weekly') return addDays(start, 6);
  if (cadence === 'every_2_weeks') return addDays(start, 13);
  if (cadence === 'every_4_weeks') return addDays(start, 27);
  if (cadence === 'monthly') return addDays(addMonths(start, 1), -1);
  if (cadence === 'every_6_months') return addDays(addMonths(start, 6), -1);
  if (cadence === 'yearly') return addDays(addMonths(start, 12), -1);
  return start;
}

function isoDay(value: string | null | undefined): string {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '';
}

/**
 * First CRM draft on or after cutover.
 * `lastPaidOn` is the scheduled date of the last tuition draft. The next draft
 * is one interval later, then stepped until it is on or after cutover.
 * With no last paid date, `anchor` is a schedule date (the GymDesk next payment
 * date). It is kept when it is already on or after cutover, and stepped by the
 * cadence until then when it is earlier. This function does not invent a date.
 * Dates before cutover are not drafted, so December is not caught up.
 */
export function nextBillOnAfterCutover(input: {
  cadence: Cadence;
  anchor: string;
  lastPaidOn?: string | null;
  cutover?: string;
  /** Original billing day. Monthly steps clamp from this day, not from a short month. */
  anchorDay?: number | null;
}): string | null {
  if (input.cadence === 'prepaid_term') return null;
  const cutover = isoDay(input.cutover) || CUTOVER_ON;
  const lastPaid = isoDay(input.lastPaidOn);
  const anchor = isoDay(input.anchor);
  const origin = lastPaid || anchor;
  if (!origin) throw new Error('A membership needs a last paid date or an anchor to schedule the next draft.');
  const span = monthSpan(input.cadence);
  const anchorDay = input.anchorDay ?? dayOf(origin);
  if (span) {
    let steps = lastPaid ? 1 : 0;
    let cursor = addMonths(origin, steps * span, anchorDay);
    let guard = 0;
    while (cursor < cutover) {
      steps += 1;
      const next = addMonths(origin, steps * span, anchorDay);
      if (next === cursor || ++guard > 5000) break;
      cursor = next;
    }
    return cursor;
  }
  let cursor = lastPaid ? stepCadence(lastPaid, input.cadence) : anchor;
  let guard = 0;
  while (cursor < cutover) {
    const next = stepCadence(cursor, input.cadence);
    if (next === cursor || ++guard > 5000) break;
    cursor = next;
  }
  return cursor;
}

/**
 * First draft for an imported GymDesk membership.
 * `lastPaidOn` steps one interval forward, then forward again until the date
 * is on or after cutover. That step is not allowed to land earlier than
 * GymDesk's `nextPaymentOn` when that date is already on or after cutover.
 * A yearly or every-6-month line whose GymDesk next payment is 2028-01-01
 * stays on 2028-01-01. A next payment date before cutover is stepped forward
 * by the cadence. A later step (the last paid date is already the GymDesk
 * next payment, so the following interval is later) is kept. Neither the join
 * date nor a hardcoded date is an anchor. Returns null when both dates are missing.
 */
export function importedNextBillOn(input: {
  cadence: Cadence;
  lastPaidOn?: string | null;
  nextPaymentOn?: string | null;
  cutover?: string;
  anchorDay?: number | null;
}): string | null {
  if (input.cadence === 'prepaid_term') return null;
  const cutover = isoDay(input.cutover) || CUTOVER_ON;
  const lastPaid = isoDay(input.lastPaidOn);
  const nextPayment = isoDay(input.nextPaymentOn);
  if (!lastPaid && !nextPayment) return null;
  const stepped = nextBillOnAfterCutover({
    cadence: input.cadence,
    anchor: lastPaid || nextPayment,
    lastPaidOn: lastPaid || null,
    cutover,
    anchorDay: input.anchorDay,
  });
  if (nextPayment && nextPayment >= cutover && (!stepped || stepped < nextPayment)) return nextPayment;
  return stepped;
}

/** Draft dates in [from, through], inclusive. A 4-week plan can land twice in one calendar month. */
export function draftDates(input: {
  anchor: string;
  cadence: Cadence;
  from: string;
  through: string;
  anchorDay?: number | null;
}): string[] {
  if (input.cadence === 'prepaid_term') return [];
  const span = monthSpan(input.cadence);
  const anchorDay = input.anchorDay ?? dayOf(input.anchor);
  if (span) {
    const out: string[] = [];
    let steps = 0;
    let guard = 0;
    let prev = '';
    while (guard++ < 5000) {
      const cursor = addMonths(input.anchor, steps * span, anchorDay);
      if (cursor === prev) break;
      prev = cursor;
      if (cursor > input.through) break;
      if (cursor >= input.from) out.push(cursor);
      steps += 1;
    }
    return out;
  }
  const out: string[] = [];
  let cursor = input.anchor;
  let guard = 0;
  while (cursor < input.from) {
    const next = stepCadence(cursor, input.cadence);
    if (next === cursor || ++guard > 5000) return out;
    cursor = next;
  }
  guard = 0;
  while (cursor <= input.through) {
    out.push(cursor);
    const next = stepCadence(cursor, input.cadence);
    if (next === cursor || ++guard > 5000) break;
    cursor = next;
  }
  return out;
}

export function monthsWithTwoDrafts(dates: string[]): string[] {
  const counts = new Map<string, number>();
  for (const d of dates) {
    const key = d.slice(0, 7);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()].filter(([, n]) => n >= 2).map(([k]) => k);
}

/**
 * Where a school's tuition is drafted — which Authorize.net merchant account.
 *
 * Six accounts. Each school drafts on its own. DeForest is not the Waunakee
 * account, and the two Go Ninja schools do not share an account:
 *   - `waunakee`          ← LVLUP Waunakee
 *   - `eastmad`           ← LVLUP East Madison
 *   - `verona`            ← LVLUP Verona
 *   - `deforest`          ← LVLUP DeForest
 *   - `goninja_waunakee`  ← Go Ninja Waunakee
 *   - `goninja_verona`    ← Go Ninja Verona
 *
 * The brand on the member record does not change. Reconciliation groups by
 * this merchant account and keeps two plans for the same member apart.
 */
export const MERCHANT_ROUTES: Record<string, string> = {
  waunakee: 'waunakee',
  eastmad: 'eastmad',
  verona: 'verona',
  deforest: 'deforest',
  goninjaW: 'goninja_waunakee',
  goninjaV: 'goninja_verona',
};

/** The distinct merchant accounts (6), deduped from the routes above. */
export const MERCHANT_ACCOUNTS: string[] = [...new Set(Object.values(MERCHANT_ROUTES))].sort();

/**
 * `merchant_accounts.location_id` for a school or for an account id that is
 * already routed. Go Ninja Waunakee is `goninja_waunakee`. Go Ninja Verona is
 * `goninja_verona`. A LVLUP school id is its own account id.
 */
export function merchantAccountKey(locationOrAccount: string): string {
  const routed = MERCHANT_ROUTES[locationOrAccount];
  if (routed) return routed;
  if (MERCHANT_ACCOUNTS.includes(locationOrAccount)) return locationOrAccount;
  throw new Error('No merchant route for ' + locationOrAccount);
}

export function merchantAccountFor(locationId: string): { locationId: string; merchantLocationId: string; shared: boolean } {
  const merchantLocationId = MERCHANT_ROUTES[locationId];
  if (!merchantLocationId) {
    throw new Error('No merchant route for ' + locationId);
  }
  const shared = Object.entries(MERCHANT_ROUTES).some(
    ([school, account]) => school !== locationId && account === merchantLocationId,
  );
  return { locationId, merchantLocationId, shared };
}

/** Go Ninja after-school drafts weekly. The weekday comes from merchant_draft_weekdays. */
const AFTERSCHOOL_PLAN = /after[\s-]?school/i;

export const AFTERSCHOOL_STANDARD_CENTS = 12900;
export const AFTERSCHOOL_LVLUP_CENTS = 11900;
export const LVLUP_MARTIAL_ARTS_SCHOOLS = new Set(['waunakee', 'eastmad', 'verona', 'deforest']);

export function isGoNinjaAfterschool(locationId: string, plan: string): boolean {
  return (locationId === 'goninjaW' || locationId === 'goninjaV') && AFTERSCHOOL_PLAN.test(plan || '');
}

/**
 * Weekly after-school list price. The child themself must hold the LVLUP
 * taekwondo membership. A sibling's membership does not qualify.
 * Active and hold (frozen) count. Other stored amounts are left alone.
 */
export function afterschoolWeeklyRate(input: {
  locationId: string;
  planName: string;
  amountCents: number;
  overrideAmountCents: number | null;
  rateRule: string | null;
  lvlupMartialArts: boolean;
}): { listCents: number; rateCode: 'lvlup_member' | 'standard' | null; rateNote: string | null } {
  const official = input.amountCents === AFTERSCHOOL_STANDARD_CENTS || input.amountCents === AFTERSCHOOL_LVLUP_CENTS;
  const marked = input.rateRule === 'afterschool_lvlup_member';
  if (input.overrideAmountCents != null || !isGoNinjaAfterschool(input.locationId, input.planName) || (!official && !marked)) {
    return { listCents: input.overrideAmountCents != null ? input.overrideAmountCents : input.amountCents, rateCode: null, rateNote: null };
  }
  if (input.lvlupMartialArts) {
    return {
      listCents: AFTERSCHOOL_LVLUP_CENTS,
      rateCode: 'lvlup_member',
      rateNote: '119 dollars a week because this child has an active or held LVLUP taekwondo membership.',
    };
  }
  return {
    listCents: AFTERSCHOOL_STANDARD_CENTS,
    rateCode: 'standard',
    rateNote: '129 dollars a week because this child has no active or held LVLUP taekwondo membership.',
  };
}

export type DraftWeekdayConfig = { card: number | null; bank: number | null };

function weekdayOrNull(value: number | null | undefined): number | null {
  if (value == null) return null;
  if (!Number.isInteger(value) || value < 0 || value > 6) return null;
  return value;
}

/**
 * Weekday from merchant_draft_weekdays. 0 is Sunday.
 * No rows: null, and the membership date stays put.
 * One row: card and bank both use that weekday.
 * Two rows: each payment type uses its own weekday.
 */
export function configuredDraftWeekday(config: DraftWeekdayConfig, method: 'card' | 'bank'): number | null {
  const card = weekdayOrNull(config.card);
  const bank = weekdayOrNull(config.bank);
  if (card == null && bank == null) return null;
  if (card != null && bank != null) return method === 'bank' ? bank : card;
  return card ?? bank;
}

/** Snap a Go Ninja after-school date only when the merchant table names a weekday. */
export function applyDraftWeekday(input: {
  nextBill: string;
  locationId: string;
  plan: string;
  method: 'card' | 'bank' | null;
  weekdays: DraftWeekdayConfig;
}): string {
  if (!isGoNinjaAfterschool(input.locationId, input.plan)) return input.nextBill;
  if (input.method !== 'card' && input.method !== 'bank') return input.nextBill;
  const weekday = configuredDraftWeekday(input.weekdays, input.method);
  if (weekday == null) return input.nextBill;
  return snapToWeekday(input.nextBill, weekday);
}

/** Move `iso` forward to the next `weekday`, or leave it when it already lands there. */
export function snapToWeekday(iso: string, weekday: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const delta = (weekday - dt.getUTCDay() + 7) % 7;
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

export type FamilyMember = {
  id: string;
  locationId: string;
  startedOn: string;
  status: 'active' | 'hold' | 'cancelled' | 'past_due' | 'trial' | 'inactive';
  currentAmountCents: number;
};

/**
 * LVLUP: 3rd paying member and beyond. A hold or a cancellation drops them out of the count.
 * Preview only. Imported GymDesk amounts are already net and are not discounted again.
 */
export const FAMILY_DISCOUNT_PERCENT: Record<string, number> = {
  waunakee: 30,
  verona: 50,
  eastmad: 50,
  deforest: 50,
};

/** Go Ninja sibling preview. Second child 10%, third and later 20%. Not applied to imported amounts. */
export const GONINJA_FAMILY_DISCOUNT = {
  secondChildPercent: 10,
  thirdAndLaterPercent: 20,
  campMinWeeks: 3,
  campWeeksPercent: 5,
} as const;

const GONINJA_LOCATIONS = new Set(['goninjaW', 'goninjaV']);

export function familyDiscountPercent(locationId: string, place: number): number {
  if (place < 0) return 0;
  if (GONINJA_LOCATIONS.has(locationId)) {
    if (place === 1) return GONINJA_FAMILY_DISCOUNT.secondChildPercent;
    if (place >= 2) return GONINJA_FAMILY_DISCOUNT.thirdAndLaterPercent;
    return 0;
  }
  const rate = FAMILY_DISCOUNT_PERCENT[locationId];
  if (rate == null || place < 2) return 0;
  return rate;
}

/** Camps of 3 or more weeks at Go Ninja. Preview only. */
export function campWeeksDiscountPercent(locationId: string, weeks: number): number {
  if (!GONINJA_LOCATIONS.has(locationId)) return 0;
  if (weeks >= GONINJA_FAMILY_DISCOUNT.campMinWeeks) return GONINJA_FAMILY_DISCOUNT.campWeeksPercent;
  return 0;
}

function countsTowardFamily(status: FamilyMember['status']) {
  return status === 'active' || status === 'past_due';
}

export type DiscountPreview = {
  id: string;
  currentAmountCents: number;
  proposedAmountCents: number;
  percentOff: number;
  /** The stored price is not changed by this preview. */
  priceUnchanged: true;
};

export function familyDiscountPreview(members: FamilyMember[]): DiscountPreview[] {
  const paying = members
    .filter(m => countsTowardFamily(m.status))
    .slice()
    .sort((a, b) => a.startedOn.localeCompare(b.startedOn) || a.id.localeCompare(b.id));
  return members.map(m => {
    const place = paying.findIndex(p => p.id === m.id);
    const rate = familyDiscountPercent(m.locationId, place);
    const proposed = rate
      ? Math.round(m.currentAmountCents * (100 - rate) / 100)
      : m.currentAmountCents;
    return {
      id: m.id,
      currentAmountCents: m.currentAmountCents,
      proposedAmountCents: proposed,
      percentOff: rate,
      priceUnchanged: true,
    };
  });
}

/** A price write is refused until the upcoming schedule has been snapshotted. */
export function guardedPriceChange(input: {
  currentAmountCents: number;
  proposedAmountCents: number;
  snapshot: { at: string; rows: unknown[] } | null;
}): { amountCents: number; previousCents: number } {
  if (!input.snapshot || !input.snapshot.at || !Array.isArray(input.snapshot.rows)) {
    throw new Error('Snapshot upcoming charges before changing a price');
  }
  return { amountCents: input.proposedAmountCents, previousCents: input.currentAmountCents };
}
