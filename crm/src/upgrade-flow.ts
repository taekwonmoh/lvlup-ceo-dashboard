/**
 * The upgrade step inside Change membership. Switch: crm_feature_flags.upgrade_flow (off by default).
 *
 * With the switch off nothing here is reached and Change membership is as it was. With it on, a
 * change from a standard membership to the Athlete Development Program, Tiger Leaders or Legacy
 * (and a Tiger Leader to ADP) gets a set tuition, a fee record, a class access day, a tuition
 * promotion, and what is still to pay. This file works that out, says it back to the screen, and
 * saves it next to the change. It NEVER charges. A person presses for each payment in
 * upgrade-dues.ts.
 *
 * The owner's rules are in upgrade-rules.ts. What is not decided is a stop or a manager's typed price.
 */
import { canSeeLocation, moneyReaches, type Actor } from './auth.ts';
import { advanceBillDate, cadenceOf, merchantAccountId, scheduledCents } from './billing-plan.ts';
import { priceCharge } from './billing-rules.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { addDays } from './hold-proration.ts';
import { payWords } from './plan-offers.ts';
import type { Queryable } from './payment-link.ts';
import { loadMerchantFee } from './pos-method.ts';
import { FRESH, type Sql } from './query.ts';
import { canEnroll, platformRoleOf } from './scope.ts';
import { TIER_NAME } from './upgrade-only.ts';
import { livePromos, promoOffer, promosOn } from './upgrade-promos.ts';
import {
  BACKGROUND_CHECK_CENTS, feeDiscountAllowed, lessFifteenCents, prepaidPeriodsLeft, STAFF_FEE_DISCOUNT_MAX_CENTS, staffMayDiscountFee, UPGRADE_ADD_CENTS, UPGRADE_FEE_CENTS,
  IN_FORCE_SQL, upgradeKind, upgradeRhythm, upgradeTuitionCents, yearPayments, type UpgradeRhythm,
} from './upgrade-rules.ts';
import { lessBps, prepaidDifference, prepaidTermOff, THREE_X_WORDS, threeXPlan, twoXBase } from './upgrade-3x-base.ts';

export { IN_FORCE_SQL };

type Result = { status: number; body: unknown };
type Reader = Pick<Sql, 'query'>;

export type FlowKind = 'adp' | 'tiger_leaders' | 'tl_to_adp' | 'legacy' | 'merge' | 'year_only';

/** One bill row, as Change membership reads it. */
export type FlowLine = {
  id: string; amount_cents: number | string; discount_bps: number | string | null; rate_2027_cents: number | string | null; rate_effective_on: string | null;
  billing_cadence: string | null; schedule_status: string; due: string | null; plan_name: string | null;
  /** The name on the bill row itself, when the caller read the membership's plan into plan_name. */
  bill_plan_name?: string | null;
};
const billName = (line: FlowLine) => String((line.bill_plan_name === undefined ? line.plan_name : line.bill_plan_name) || '');
type FlowOther = { membershipId: string; planName: string; addOn: boolean; canEnd: boolean; status: string };

export const dollars = (cents: number) => '$' + (cents / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
export const dayWords = (iso: string) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const realDay = (text: string) => DATE_RE.test(text) && !Number.isNaN(Date.parse(text + 'T00:00:00Z')) && new Date(text + 'T00:00:00Z').toISOString().slice(0, 10) === text;
const dayText = (value: unknown): string | null => (value == null || value === '' ? null : value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));
const paysWords = (cadence: unknown) => payWords(String(cadence || '')).split(',')[0];
/** 'a month' is said next to a price. After a verb it is 'monthly'. */
export const oftenWords = (cadence: unknown) => {
  const pays = paysWords(cadence);
  return ({ 'a month': 'monthly', 'a week': 'weekly', 'a year': 'yearly' } as Record<string, string>)[pays] || pays;
};
/** The test the billing run makes on a plan name (ADD_ON in billing-plan.ts). */
const ADD_ON_NAME = /add[ _-]?on([^a-z]|s([^a-z]|$)|$)/i;
/** An add-on that is named for the Athlete Development Program, whatever the class access list says. */
const ADP_NAME = /(^|[^a-z])adp([^a-z]|$)|athlete development/i;
const billedWords = (bill: { pays: string; on: string | null }) => (bill.on ? `billed ${bill.pays} and due on ${dayWords(bill.on)}` : `billed ${bill.pays} with no bill day on file`);

export const stopWith = (status: number, code: string, message: string, more: Record<string, unknown> = {}): Result =>
  ({ status, body: { error: { code, message }, ...more, charged: false } });

export const PROGRAM_NAMES: Record<string, string> = {
  adp: 'Athlete Development Program', tl_to_adp: 'Athlete Development Program', merge: 'Athlete Development Program', year_only: 'Athlete Development Program',
  tiger_leaders: 'Tiger Leaders', legacy: 'Legacy',
};
export const DUE_LABELS: Record<string, string> = {
  fee: 'Upgrade fee', year: 'Year paid in full', prepaid_lump: 'Rest of the prepaid year', background_check: 'Background check',
};
export const dueLabel = (kind: string, seq: number, of: number) => (kind === 'prepaid_extra' ? `Upgrade extra ${seq} of ${of}` : DUE_LABELS[kind] || 'Upgrade payment');

/** Every sentence this file can answer with. One place, so the screen and the tests read the same words. */
export const WORDS = {
  notHere: 'Tiger Leaders is not offered at DeForest.',
  managerOnly: 'Legacy is by invitation. A manager starts a Legacy upgrade.',
  prepaidAskManager: 'This student is prepaid. Ask a manager to make this change.',
  prepaidAskOwner: 'This student is prepaid. Ask an owner how this upgrade is paid.',
  prepaidDetails: 'Choose how the rest of the prepaid year is counted and how the family pays.',
  prepaidPrice: 'Type the bill after the prepaid time ends.',
  otherRhythm: (often: string) => (often
    ? `This family pays ${often}. The set upgrade prices are for monthly and every 4 weeks. A manager types the agreed price.`
    : 'This bill has no rhythm on file. The set upgrade prices are for monthly and every 4 weeks. A manager types the agreed price.'),
  noBill: 'This student has no bill now. A manager types the agreed price.',
  laterPrice: (cents: number, on: string) => `A new price of ${dollars(cents)} starts on ${dayWords(on)}. The set upgrade price cannot be worked out. A manager types the agreed price.`,
  priceRight: 'Ask a manager to set a special price.',
  legacyOwnerPrice: (cents: number, often = 'every 4 weeks') => `Legacy tuition is ${dollars(cents)} ${often}. Only an owner sets another Legacy price. Nothing was saved.`,
  legacyOwnerTypes: 'There is no set Legacy price for this bill. Only an owner types the agreed Legacy price. Nothing was saved.',
  badAmount: 'Enter the agreed price as dollars and cents.',
  badAccess: 'Class access cannot start after the new price starts. Pick the same day or an earlier one.',
  accessBeforeToday: 'Class access cannot start before today. Pick today or a later day.',
  discountStaff: 'You can take up to $100.00 off the fee. Only an owner can take off more.',
  discountOwnerOnly: 'Only an owner can take money off this fee.',
  discountOverFee: 'The money off cannot be more than the fee.',
  discountNote: 'Name the promotion for the money off.',
  promoSplit: 'This bill is split between two payers. The tuition promotion is not offered here. Ask an owner.',
  promoPaidInFull: 'The tuition promotion is not used with paid in full.',
  promoPrepaid: 'This student is prepaid. The tuition promotion is not offered here.',
  promoKind: 'The tuition promotion is for a new ADP or Tiger Leaders upgrade.',
  promoNotLower: 'The price this student pays now is not lower than the new price. The tuition promotion is not offered here.',
  promoHold: 'This bill is paused for a hold. The tuition promotion is not offered here. Ask an owner.',
  promoNoBill: 'The change was not made. The bills for the tuition promotion could not be found. The bill may be paused. Ask a manager.',
  promoConflict: (on: string) => `A one time price is already set for the bill on ${dayWords(on)}. Ask a manager before you add a promotion.`,
  promoNotPlaced: 'The change was not made. A one time price is already set for a bill the promotion needs.',
  /** `pays` is the word after a verb: monthly, every 4 weeks. */
  mergeMismatch: (a: { pays: string; on: string | null }, b: { pays: string; on: string | null }) =>
    `The two bills do not match. One is ${billedWords(a)}. The other is ${billedWords(b)}. Ask a manager.`,
  mergeMismatchType: (a: { pays: string; on: string | null }, b: { pays: string; on: string | null }) =>
    `The two bills do not match. One is ${billedWords(a)}. The other is ${billedWords(b)}. Type the price the family agreed to. No fee is added.`,
  mergeNone: 'There is not one ADP add-on bill to put on this bill. Ask a manager.',
  mergeOdd: 'The ADP bills of this student do not fit the clean-up. Ask an owner.',
  mergeCannotEnd: 'The ADP add-on cannot be ended with this change. Ask an owner.',
  mergeAskManager: (student: string) => `${student} already has an ADP add-on bill. This is not a new upgrade. Ask a manager to put the two bills on one.`,
  mergeTick: 'Tick the box to put the two bills on one. Nothing was saved.',
  notFromHere: (from: string, to: string) => `${from} is not a Standard membership, so the price and the fee of an upgrade to ${to} cannot be worked out. Move the student to a Standard membership first, or ask an owner. Nothing was saved.`,
  ownerPrice: (cents: number, pays: string) => `The upgrade price is ${dollars(cents)} ${pays}. Only an owner sets another price for an upgrade. Nothing was saved.`,
  planGroupMissing: (plan: string) => `${plan} is not on the class access plan list. The upgrade price and the fee cannot be worked out. Ask an owner to add it. Nothing was saved.`,
  prepaidTooMany: (fits: number, on: string) => (fits > 0
    ? `Only ${fits} whole pay ${fits === 1 ? 'period fits' : 'periods fit'} before ${dayWords(on)}. Type ${fits} or fewer.`
    : `No whole pay period fits before ${dayWords(on)}. Type 0.`),
  feeAtRegister: (cents: number, on: string) =>
    `A membership fee of ${dollars(cents)} was paid at the register on ${dayWords(on)}. If that was this upgrade fee, do not charge it again. Ask an owner to mark the fee as paid another way.`,
  mergeName: 'Tick the add-on so it ends with this change. Then save again.',
  mergeTyped: (total: number) => `The one bill is the two amounts added. That is ${dollars(total)}. Take the typed price out to use the clean-up.`,
  mergeNotSame: 'The two bills are not as they were when this was saved. The change was not made. Ask a manager.',
  yearRhythm: 'Paid in full is for families who pay monthly or every 4 weeks. Ask an owner.',
  yearSplit: 'This bill is split between two payers. Paid in full is not offered here. Ask an owner.',
  yearPrepaid: 'This student is prepaid. Paid in full is not offered here.',
  yearHold: 'This bill is paused for a hold. Paid in full is not offered here. Ask an owner.',
  yearOther: 'Paid in full is not offered for this change.',
  choices: 'Reload the page. This change needs the upgrade step. Nothing was saved.',
  changed: 'The amounts changed since you looked. Check them again. Nothing was saved.',
  feeTaken: 'The upgrade fee was already paid. Only an owner can cancel this change. The fee is not returned.',
  paymentTaken: 'A payment was taken for this upgrade. It cannot be cancelled here. Ask an owner.',
  promoReason: 'Upgrade promotion. Old price for this bill.',
  // Dated promotions (the upgrade_promos switch).
  promoGone: 'That promotion is not running today. Pick again. Nothing was saved.',
  promoOrHand: 'Pick a promotion or type the money off, not both. Nothing was saved.',
  promoNeeded: 'The old price for more bills is given only with a promotion that has it. Pick that promotion first.',
  promoMonths: (most: number) => (most > 0
    ? `This promotion keeps the old price for ${most === 1 ? '1 bill' : `${most} bills`} at most.`
    : 'This promotion does not keep the old price for any bill.'),
  prepaidNote: (student: string, on: string | null) => (on
    ? `${student} is prepaid through ${dayWords(on)}. No bill is due before then.`
    : `${student} is prepaid. We do not have the end date on file.`),
};

// ---------------------------------------------------------------------------
// What the screen sends.
// ---------------------------------------------------------------------------

type Ask = {
  given: boolean;
  accessOn: string | null; feeDiscountCents: number; feeDiscountNote: string; feeWhen: 'now' | 'start'; keepOldBills: number; payInFull: boolean; mergeAddOn: boolean;
  /** The promotion staff picked, by its id. The amounts are never read from the page. */
  promoId: string | null;
  prepaid: { rhythm: UpgradeRhythm; periodsLeft: number; choice: 'extra' | 'lump' } | null; prepaidBad: boolean;
  backgroundCheck: boolean; agreed: boolean; expectedFeeCents: number | null; expectedLumpCents: number | null;
};

function readAsk(raw: unknown): Ask {
  const given = !!raw && typeof raw === 'object' && !Array.isArray(raw);
  const body = (given ? raw : {}) as Record<string, unknown>;
  const whole = (value: unknown): number | null => (value == null || value === '' ? null : Number(value));
  const discount = whole(body.feeDiscountCents) ?? 0;
  if (!Number.isInteger(discount) || discount < 0) throw new CrmError(400, 'bad_amount', 'Enter the money off as dollars and cents.');
  const keep = whole(body.keepOldBills) ?? 0;
  if (![0, 1, 2].includes(keep)) throw new CrmError(400, 'bad_request', 'The tuition promotion is for 1 or 2 bills.');
  const access = body.accessOn == null || body.accessOn === '' ? null : String(body.accessOn).trim();
  if (access != null && !realDay(access)) throw new CrmError(400, 'bad_date', 'That class access day is not a real day, so pick the day again.');
  let prepaid: Ask['prepaid'] = null;
  let prepaidBad = false;
  if (body.prepaid != null) {
    const p = (typeof body.prepaid === 'object' ? body.prepaid : {}) as Record<string, unknown>;
    const rhythm = p.rhythm === 'monthly' || p.rhythm === 'every_4_weeks' ? p.rhythm : null;
    const periods = Number(p.periodsLeft);
    const choice = p.choice === 'extra' || p.choice === 'lump' ? p.choice : null;
    if (rhythm && choice && p.periodsLeft != null && p.periodsLeft !== '' && Number.isInteger(periods) && periods >= 0 && periods <= (rhythm === 'monthly' ? 12 : 13)) {
      prepaid = { rhythm, periodsLeft: periods, choice };
    } else prepaidBad = true;
  }
  const expected = (value: unknown) => { const n = whole(value); return n == null || !Number.isInteger(n) ? null : n; };
  const promoId = body.promoId == null || body.promoId === '' ? null : String(body.promoId).trim().toLowerCase();
  if (promoId != null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(promoId)) throw new CrmError(400, 'bad_request', 'That promotion was not found. Pick again.');
  return {
    promoId,
    given, accessOn: access, feeDiscountCents: discount, feeDiscountNote: String(body.feeDiscountNote ?? '').trim(),
    feeWhen: body.feeWhen === 'start' ? 'start' : 'now', keepOldBills: keep, payInFull: body.payInFull === true, mergeAddOn: body.mergeAddOn === true,
    prepaid, prepaidBad, backgroundCheck: body.backgroundCheck === true, agreed: body.agreed === true,
    expectedFeeCents: expected(body.expectedFeeCents), expectedLumpCents: expected(body.expectedLumpCents),
  };
}

// ---------------------------------------------------------------------------
// Small reads.
// ---------------------------------------------------------------------------

export function linePays(line: Pick<FlowLine, 'amount_cents' | 'discount_bps' | 'rate_2027_cents' | 'rate_effective_on'>, day: string): number {
  return scheduledCents({
    amountCents: Number(line.amount_cents), discountBps: Number(line.discount_bps || 0),
    rate2027Cents: line.rate_2027_cents == null ? null : Number(line.rate_2027_cents), rateEffectiveOn: dayText(line.rate_effective_on),
  }, day).amountCents;
}

/** The plan group of each name, from class_access_plans. A name with no row has none. */
export async function groupsOf(db: Reader, names: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (!names.length) return out;
  const rows = (await db.query(
    `/* upgrade-groups */ select n.name, c.plan_group from unnest($1::text[]) as n(name)
       left join class_access_plans c on c.name_key = public.class_name_key(n.name) where true ${FRESH}`,
    [names],
  )).rows;
  for (const row of rows) out.set(String(row.name), row.plan_group ? String(row.plan_group) : null);
  return out;
}

/** Two parents share this membership's bill now. A database without split payments has none. */
export async function isSplit(db: Reader, membershipId: string, today: string): Promise<boolean> {
  // Asked first, so a missing table never breaks the transaction this may run in.
  const there = (await db.query(`/* upgrade-split */ select to_regclass('public.payment_splits') is not null as there`)).rows[0];
  if (!there?.there) return false;
  return !!(await db.query(
    `/* upgrade-split */ select 1 from membership_members x join members o on o.id = x.member_id
       join payment_splits s on s.family_id = o.family_id and (s.member_id is null or s.member_id = o.id)
      where x.membership_id = $1 and (s.ends_on is null or s.ends_on > $2::date) ${FRESH} limit 1`,
    [membershipId, today],
  )).rowCount;
}

export type BillFacts = {
  prepaidFlag: boolean; planInterval: string | null; planName: string | null; paidThroughOn: string | null; anchorDay: number | null; status: string;
  /** The next bill day of a bill that is running. Null: no bill runs. */
  nextBillOn: string | null;
};

export async function billFacts(db: Reader, membershipId: string): Promise<BillFacts> {
  const row = (await db.query(
    `/* upgrade-facts */ select ms.prepaid, ms.status::text as status, ms.anchor_day, p.name as plan_name, p.interval::text as plan_interval,
            greatest(ms.paid_through_on, (select max(s.paid_through_on) from imported_billing_schedules s
                                           where s.membership_id = ms.id and s.schedule_status in ('active', 'paused')))::text as paid_through_on,
            (select min(coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)) from imported_billing_schedules s
              where s.membership_id = ms.id and s.schedule_status = 'active')::text as next_bill_on
       from memberships ms left join plans p on p.id = ms.plan_id where ms.id = $1 ${FRESH}`,
    [membershipId],
  )).rows[0] || {};
  return {
    prepaidFlag: row.prepaid === true, planInterval: row.plan_interval ? String(row.plan_interval) : null, planName: row.plan_name ? String(row.plan_name) : null,
    paidThroughOn: dayText(row.paid_through_on), anchorDay: row.anchor_day == null ? null : Number(row.anchor_day), status: String(row.status || ''),
    nextBillOn: dayText(row.next_bill_on),
  };
}

/**
 * Prepaid: the mark on the membership, a prepaid plan, or paid ahead. Paid ahead is the rule the
 * billing run uses to skip a bill: the paid through day reaches the next bill day. A paid through
 * day that ends before the next bill is an ordinary member whose next bill is charged as always.
 */
export const isPrepaid = (facts: BillFacts, day: string): boolean =>
  facts.prepaidFlag || facts.planInterval === 'prepaid_term'
  || (!!facts.paidThroughOn && facts.paidThroughOn >= day && (!facts.nextBillOn || facts.paidThroughOn >= facts.nextBillOn));

/** The bill day stepped forward. The anchor is the saved one, or the day of the month the bill has. */
export function stepBill(day: string, cadence: string | null, anchorDay: number | null, times = 1): string | null {
  const read = cadenceOf(cadence);
  if (!read) return null;
  const anchor = anchorDay && anchorDay >= 1 && anchorDay <= 31 ? anchorDay : Number(day.slice(8, 10));
  let out = day;
  for (let i = 0; i < times; i += 1) out = advanceBillDate(out, read, anchor);
  return out;
}

/** The first bill day on or after a day. Null: no bill day, or a rhythm that cannot be read. */
export function firstBillFrom(due: string | null, cadence: string | null, anchorDay: number | null, day: string): string | null {
  if (!due) return null;
  let on = due;
  for (let guard = 0; on < day && guard < 800; guard += 1) {
    const next = stepBill(on, cadence, anchorDay);
    if (!next || next === on) return null;
    on = next;
  }
  return on < day ? null : on;
}

/** The days a year in full covers, from its first bill day. */
export function yearDates(from: string, cadence: string | null, anchorDay: number | null): { from: string; through: string; nextBillOn: string } | null {
  const payments = yearPayments(String(cadence || ''));
  const next = payments ? stepBill(from, cadence, anchorDay, payments) : null;
  return next ? { from, through: addDays(next, -1), nextBillOn: next } : null;
}

// ---------------------------------------------------------------------------
// The plan of one upgrade: what the screen is told, and what a save writes.
// ---------------------------------------------------------------------------

type DueDraft = { kind: 'fee' | 'year' | 'prepaid_lump' | 'prepaid_extra' | 'background_check'; seq: number; of: number; dueOn: string; amountCents: number; coversFrom?: string; coversThrough?: string };

export type UpgradePlan = {
  kind: FlowKind;
  /** The new tuition. */
  amountCents: number;
  /** A manager typed the price. */
  typed: boolean;
  block: Record<string, unknown>;
  /** Shape (b) of the add-on clean-up: the add-on bill row on this same membership that is stopped. */
  mergeBillId: string | null;
  /** A save needs this answered first. */
  saveStop: Result | null;
  /** What is written. Compared again once the membership is held. */
  save: {
    memberId: string; fromPlanName: string | null; fromGroup: string | null; toPlanName: string; accessOn: string; cadence: string | null; standardCents: number | null; addCents: number;
    newCents: number; agreed: boolean; keepOldBills: number; feeListCents: number; feeDiscountCents: number; feeDiscountNote: string | null;
    /** The dated promotion it was saved with, as it was that day. Absent: none. */
    promo?: { id: string; name: string; feeOffCents: number; monthsOff: number };
    prepaid: { rhythm: UpgradeRhythm; periodsLeft: number; choice: 'extra' | 'lump' } | null; backgroundCheck: boolean; dues: DueDraft[];
  };
};

export type FlowContext = {
  actor: Actor; today: string; effectiveOn: string; membershipId: string; fromLocationId: string; toLocationId: string;
  plan: { id: string; name: string }; fromPlanId: string; samePlace: boolean;
  lines: FlowLine[]; students: Array<{ memberId: string; name: string }>; others: FlowOther[];
  /** The ids the screen asked to end with the change, as sent. */
  alsoEndRaw: unknown;
  /** The price a manager typed, or null. */
  typed: number | null;
  /** This login may set a price at both schools. */
  mayPrice: boolean;
  preview: boolean;
  ask: unknown;
};

export type FlowAnswer = { stop?: Result; plan?: UpgradePlan; /** A prepaid student on a change that is not an upgrade, for a manager. */ prepaidNote?: { paidThroughOn: string | null; message: string } };

const isOwner = (actor: Actor) => platformRoleOf(actor) === 'owner';
const canCharge = (actor: Actor) => { const role = platformRoleOf(actor); return role === 'owner' || role === 'school_lead'; };

/**
 * Work out the upgrade for one change. Null: the switch is off, and Change membership is as it was.
 * An answer with neither a stop nor a plan: the switch is on and this change is not an upgrade.
 */
export async function planUpgrade(db: Reader, c: FlowContext): Promise<FlowAnswer | null> {
  if (!(await featureOn(db as Sql, 'upgrade_flow'))) return null;
  const ask = readAsk(c.ask);
  const facts = await billFacts(db, c.membershipId);
  const prepaid = isPrepaid(facts, c.effectiveOn);
  // Every change on a prepaid student is a manager's.
  if (prepaid && !c.mayPrice) return { stop: stopWith(409, 'prepaid_ask_manager', WORDS.prepaidAskManager) };

  const active = c.lines.filter(line => line.schedule_status === 'active');
  const names = [...new Set([facts.planName || '', c.plan.name, ...active.map(billName)].filter(Boolean))];
  const groups = await groupsOf(db, names);
  const fromGroup = (facts.planName && groups.get(facts.planName)) || null;
  const toGroup = groups.get(c.plan.name) || null;
  const base: FlowKind | null = c.samePlace ? null : upgradeKind(String(fromGroup || ''), String(toGroup || ''));
  const student = c.students[0];
  // The plan the student is on has no row in the class access plan list. Nobody can say it is a standard
  // membership, so the price and the fee cannot be worked out. Without this stop the change would be saved
  // with a typed price and no fee step at all.
  if (!c.samePlace && !fromGroup && ['adp', 'tigers', 'legacy'].includes(String(toGroup || '')) && facts.planName !== c.plan.name) {
    return { stop: stopWith(409, 'plan_group_missing', WORDS.planGroupMissing(facts.planName || 'The membership this student has now')) };
  }
  // The same hole from the other side: the plan the student moves to is named for ADP, Tiger Leaders or Legacy and has
  // no row in the list. Without this stop it would be saved as a plain change: no fee, no set price, no DeForest rule.
  if (!c.samePlace && !toGroup && TIER_NAME.test(c.plan.name) && facts.planName !== c.plan.name) {
    return { stop: stopWith(409, 'plan_group_missing', WORDS.planGroupMissing(c.plan.name)) };
  }
  // The plan the student is on is on the list, but not as a standard membership or an upgraded program (Mini-Tigers, fit boxing,
  // an add-on, a fee). No upgrade rule covers that move. Without this stop it would be saved as a plain change with no fee step,
  // and that would be a way to start somebody outside Standard and move them up for free.
  if (!c.samePlace && !base && fromGroup && !['standard', 'adp', 'tigers', 'legacy'].includes(fromGroup) && ['adp', 'tigers', 'legacy'].includes(String(toGroup || ''))) {
    return { stop: stopWith(409, 'upgrade_not_from_here', WORDS.notFromHere(facts.planName || 'The membership this student has now', c.plan.name), { askOwner: true }) };
  }
  // A student with an ADP add-on bill is in ADP already. That is the clean-up of two bills onto one,
  // for a manager. It is never a new upgrade with a fee and a higher price.
  const addOns = base === 'adp' ? await adpAddOns(db, c, active, groups) : { inside: [], outside: [] };
  const hasAddOn = addOns.inside.length + addOns.outside.length > 0;
  if (hasAddOn && !c.mayPrice) return { stop: stopWith(409, 'merge_ask_manager', WORDS.mergeAskManager(student?.name || 'This student')) };
  const kind: FlowKind | null = base === 'adp' && c.mayPrice && (hasAddOn || ask.mergeAddOn) ? 'merge' : base;
  const note = prepaid ? { prepaidNote: { paidThroughOn: facts.paidThroughOn, message: WORDS.prepaidNote(student?.name || 'This student', facts.paidThroughOn) } } : {};
  if (!kind) return note;
  if (kind === 'tiger_leaders' && c.toLocationId === 'deforest') return { stop: stopWith(409, 'upgrade_not_here', WORDS.notHere) };
  if (kind === 'legacy' && !c.mayPrice) return { stop: stopWith(409, 'upgrade_manager_only', WORDS.managerOnly) };
  // Standard 3x: the upgrade price starts from the Standard 2x price (upgrade-3x-base.ts). Null for every other plan.
  const threeX = kind === 'adp' || kind === 'tiger_leaders' || kind === 'merge' ? await threeXPlan(db, c.fromPlanId) : null;
  // The owner: "3x not avail at tigers level." Nobody makes this change, no typed price gets around it,
  // and it is asked before the rule for a shared membership so that one is refused too.
  if (threeX && kind === 'tiger_leaders') return { stop: stopWith(409, 'three_x_no_tigers', THREE_X_WORDS.noTigers) };
  // One membership for one student. A membership more than one student is on is not decided: Change membership as it was.
  if (c.students.length !== 1) return note;
  if (threeX && kind === 'merge') return { stop: stopWith(409, 'three_x_merge', THREE_X_WORDS.merge(student?.name || 'This student')) };
  // Prepaid on 3x: the family pays the difference for the time left (below). The prices are this school's, so a move is an owner's.
  if (threeX && prepaid && c.toLocationId !== threeX.locationId) return { stop: stopWith(409, 'prepaid_ask_owner', THREE_X_WORDS.prepaidSchool) };

  const paidInFullOn = await featureOn(db as Sql, 'upgrade_paid_in_full');
  if (prepaid && (kind === 'legacy' || kind === 'tl_to_adp' || kind === 'merge' || !paidInFullOn)) {
    return { stop: stopWith(409, 'prepaid_ask_owner', WORDS.prepaidAskOwner) };
  }
  // Marked prepaid with no end date, and a bill that runs: the bill would be charged next to the prepaid payments.
  if (prepaid && !facts.paidThroughOn && facts.nextBillOn) return { stop: stopWith(409, 'prepaid_ask_owner', WORDS.prepaidAskOwner) };
  // Marked prepaid with no end date and no bill at all: the change would start a bill at the typed price today,
  // and the morning job would charge it next to the prepaid payments. Nobody knows when the paid time ends, so an owner is asked.
  if (prepaid && !facts.paidThroughOn && !c.lines.length) return { stop: stopWith(409, 'prepaid_ask_owner', WORDS.prepaidAskOwner) };
  const split = await isSplit(db, c.membershipId, c.today);
  const programName = PROGRAM_NAMES[kind];

  // --- the bill --------------------------------------------------------------------------------
  let now: FlowLine | undefined = c.lines[0];
  let merge: MergeOffer | null = null;
  let mergeBillId: string | null = null;
  /** The clean-up is offered and its box is not ticked yet. Nothing is saved until it is. */
  let mergeNotTicked = false;
  /** The two bills do not match, so a manager types the price. The add-on that must end with the change. */
  let mergeTypedEnds: string | null = null;
  let mergeWhy = '';
  if (kind === 'merge') {
    const found = await findMerge(db, c, addOns, active, split, ask.mergeAddOn);
    if ('stop' in found) {
      // Ticked, or nothing a typed price can settle: a stop for everyone.
      if (ask.mergeAddOn || !found.typeIt) return { stop: found.stop };
      mergeTypedEnds = found.typeIt.endId;
      mergeWhy = found.typeIt.message;
    } else {
      now = found.base;
      merge = { ...found.merge, picked: ask.mergeAddOn };
      mergeBillId = found.billId;
      mergeNotTicked = !ask.mergeAddOn;
    }
  } else if (active.length > 1) {
    // Two bills that are charged, and no clean-up asked: the stop Change membership always gave.
    return {};
  }
  const cadence = now?.billing_cadence ? String(now.billing_cadence) : null;
  const firstBill = now ? firstBillFrom(dayText(now.due), cadence, facts.anchorDay, c.effectiveOn) : null;
  const priceDay = firstBill || c.effectiveOn;
  const standardCents = now ? linePays(now, priceDay) : null;
  const laterOn = now && now.rate_2027_cents != null ? dayText(now.rate_effective_on) : null;
  const laterPrice = !!laterOn && laterOn > priceDay;
  const rhythm = upgradeRhythm(cadence);
  const size = threeX && now && standardCents != null && !laterPrice && rhythm
    ? await twoXBase(db, threeX, { toLocationId: c.toLocationId, rhythm, paysCents: standardCents, discountBps: Number(now.discount_bps || 0) }) : null;
  /** What the set amount is added to: the bill, or for a Standard 3x student what they would pay on 2x. */
  const baseCents = size ? size.cents : standardCents;

  // --- tuition ---------------------------------------------------------------------------------
  let rule: number | null = null;
  if (merge) rule = merge.totalCents;
  else if (!prepaid && now && baseCents != null && !laterPrice) rule = upgradeTuitionCents(kind, String(cadence || ''), baseCents);
  if (merge && c.typed != null && c.typed !== merge.totalCents) return { stop: stopWith(409, 'merge_mismatch', WORDS.mergeTyped(merge.totalCents)) };
  if (c.typed != null && c.typed !== rule && !c.mayPrice) throw new CrmError(403, 'price_right', WORDS.priceRight);
  // The Legacy price is the owner's alone. Any price typed that is not the set Legacy tuition, higher or lower, and any
  // typed price where there is no set one (another rhythm), takes an owner, whoever may type other prices.
  const ownerPrice = kind === 'legacy' && !isOwner(c.actor);
  if (ownerPrice && c.typed != null && c.typed !== rule) {
    return { stop: stopWith(409, 'legacy_owner_price', rule != null ? WORDS.legacyOwnerPrice(rule, paysWords(cadence)) : WORDS.legacyOwnerTypes, { askOwner: true, askManager: true }) };
  }
  // "Owners should be able to change the monthly price, and only owners." Where the upgrade has a set price (the student's own
  // standard price plus the set amount), any other price takes an owner, whoever may type other prices. Where there is no set
  // price (a prepaid student, no bill, another rhythm), a manager still types the agreed one, as before.
  if (kind !== 'legacy' && kind !== 'merge' && rule != null && c.typed != null && c.typed !== rule && !isOwner(c.actor)) {
    return { stop: stopWith(409, 'upgrade_owner_price', WORDS.ownerPrice(rule, oftenWords(cadence)), { askOwner: true, askManager: true }) };
  }
  if (c.typed == null && rule == null) {
    const why = prepaid ? WORDS.prepaidPrice
      : mergeWhy ? mergeWhy
      : !now ? WORDS.noBill
        : laterPrice ? WORDS.laterPrice(Number(now.rate_2027_cents), laterOn!)
          : size && size.cents == null ? size.why
          : WORDS.otherRhythm(oftenWords(cadence));
    // For Legacy the one who types is an owner, and nobody else is asked for a price.
    const said = kind === 'legacy' ? why.replace('A manager types the agreed price.', 'An owner types the agreed price.') : why;
    return { stop: stopWith(409, 'price_required', said, { currentAmountCents: standardCents, planAmountCents: null, askManager: ownerPrice || !c.mayPrice, ...(ownerPrice ? { askOwner: true } : {}) }) };
  }
  const newCents = c.typed ?? rule!;
  if (!Number.isInteger(newCents) || newCents <= 0) throw new CrmError(400, 'bad_amount', WORDS.badAmount);
  const typed = c.typed != null && c.typed !== rule;
  const fromCents = baseCents ?? standardCents;
  const addCents = merge ? merge.addOnCents : fromCents == null ? 0 : newCents - fromCents;
  const tuitionRule = typed ? 'typed' : merge ? 'merge' : kind === 'legacy' ? 'legacy' : kind === 'tl_to_adp' ? 'current_plus' : 'standard_plus';

  // --- class access ----------------------------------------------------------------------------
  const accessOn = ask.accessOn || c.effectiveOn;
  if (accessOn > c.effectiveOn) return { stop: stopWith(409, 'bad_access_date', WORDS.badAccess) };
  if (accessOn < c.today) throw new CrmError(400, 'bad_date', WORDS.accessBeforeToday);

  // --- the fee ---------------------------------------------------------------------------------
  const feeKind = kind === 'adp' || kind === 'tiger_leaders' || kind === 'legacy' ? kind : null;
  let feeWhy: '' | 'tiger_leader' | 'already_paid' | 'already_open' | 'merge' = kind === 'tl_to_adp' ? 'tiger_leader' : kind === 'merge' ? 'merge' : '';
  let listCents = feeKind ? UPGRADE_FEE_CENTS[feeKind] : 0;
  if (feeKind && await feeAlreadyPaid(db, student.memberId, feeKind)) { listCents = 0; feeWhy = 'already_paid'; }
  // A fee from an earlier upgrade of this student is still open. It is the fee. A second one is never added.
  else if (feeKind && await feeStillOpen(db, student.memberId, c.membershipId, feeKind)) { listCents = 0; feeWhy = 'already_open'; }
  const owner = isOwner(c.actor);
  // Dated promotions. With the upgrade_promos switch off none of this is read, and the step is as it was.
  const promosAreOn = await promosOn(db);
  const offers = promosAreOn && feeKind
    ? (await livePromos(db, feeKind, c.today)).map(promo => promoOffer(promo, feeKind, listCents)).filter(offer => offer.feeOffCents > 0 || offer.monthsOff > 0)
    : [];
  // The page names a promotion by its id. What it gives is read here, today, and again when the save holds the membership.
  const picked = ask.promoId ? offers.find(offer => offer.id === ask.promoId) || null : null;
  if (ask.promoId && !picked) return { stop: stopWith(409, 'promo_gone', WORDS.promoGone) };
  if (picked && ask.feeDiscountCents > 0) return { stop: stopWith(409, 'promo_or_hand', WORDS.promoOrHand) };
  // A promotion is taken at its amount, whoever picks it. Money off by hand keeps its rule: staff up to $100, an owner more, Legacy an owner only.
  const discountCents = picked ? picked.feeOffCents : listCents > 0 ? ask.feeDiscountCents : 0;
  const discountNote = picked ? picked.name : ask.feeDiscountNote;
  if (!picked) {
    if (discountCents > listCents) return { stop: stopWith(409, 'discount_too_big', WORDS.discountOverFee) };
    if (!feeDiscountAllowed(kind, discountCents, listCents, owner)) {
      return { stop: stopWith(409, 'discount_too_big', staffMayDiscountFee(kind) ? WORDS.discountStaff : WORDS.discountOwnerOnly) };
    }
    if (discountCents > 0 && (discountNote.length < 1 || discountNote.length > 200)) return { stop: stopWith(409, 'discount_note_required', WORDS.discountNote) };
  }
  const feeDue = listCents - discountCents;
  const feeDueOn = ask.feeWhen === 'start' ? c.effectiveOn : c.today;
  const quoted = feeDue > 0 ? await feeQuote(db as unknown as Queryable, c.toLocationId, feeDue) : { card: null, bank: null };

  // --- tuition promotion and paid in full ---------------------------------------------------------
  const promoKind = kind === 'adp' || kind === 'tiger_leaders';
  // A bill that is paused for a hold is not charged, so a one time price for it would be lost.
  const paused = !!now && (now.schedule_status !== 'active' || facts.status === 'hold');
  // With dated promotions on, the old price for more bills is given only by a live promotion that has it, and that many at most.
  const mostKeep = promosAreOn ? (picked ? picked.monthsOff : 0) : 2;
  // The promotion keeps the old price for a bill or two. An old price that is not lower would cost the family more,
  // which is what happens when a Standard 3x student moves to a program that costs less than 3x.
  const oldPrice = now && firstBill ? linePays(now, firstBill) : null;
  const promoWhy: '' | 'split' | 'prepaid' | 'paid_in_full' | 'kind' | 'hold' | 'not_lower' | 'no_promo' = !promoKind ? 'kind' : prepaid ? 'prepaid' : split ? 'split' : paused ? 'hold'
    : ask.payInFull ? 'paid_in_full' : !firstBill || !now ? 'kind' : oldPrice != null && oldPrice >= newCents ? 'not_lower' : mostKeep === 0 ? 'no_promo' : '';
  if (ask.keepOldBills > 0 && promoWhy) {
    const words = {
      split: WORDS.promoSplit, prepaid: WORDS.promoPrepaid, paid_in_full: WORDS.promoPaidInFull, kind: WORDS.promoKind, hold: WORDS.promoHold,
      not_lower: WORDS.promoNotLower, no_promo: picked ? WORDS.promoMonths(0) : WORDS.promoNeeded,
    }[promoWhy];
    return { stop: stopWith(409, 'promo_not_allowed', words) };
  }
  if (ask.keepOldBills > mostKeep) return { stop: stopWith(409, 'promo_not_allowed', WORDS.promoMonths(mostKeep)) };
  const keep = ask.keepOldBills;
  const second = firstBill ? stepBill(firstBill, cadence, facts.anchorDay) : null;
  const third = second ? stepBill(second, cadence, facts.anchorDay) : null;
  const keptDates = (keep === 0 || !firstBill ? [] : keep === 1 || !second ? [firstBill] : [firstBill, second]) as string[];
  if (keptDates.length) {
    const taken = await overrideOn(db, c.membershipId, keptDates);
    if (taken) return { stop: stopWith(409, 'promo_conflict', WORDS.promoConflict(taken)) };
  }
  const promo = {
    offered: !promoWhy, whyNot: promoWhy, keepOldBills: keep, oldCents: oldPrice, keptDates,
    firstNewBillOn: keep === 0 ? firstBill : keep === 1 ? second : third,
    // Only with dated promotions on: how many bills the picked promotion allows.
    ...(promosAreOn ? { mostKeep } : {}),
  };

  let year: Record<string, unknown> | null = null;
  let yearDue: DueDraft | null = null;
  if (paidInFullOn) {
    const payments = yearPayments(String(cadence || ''));
    const dates = firstBill ? yearDates(firstBill, cadence, facts.anchorDay) : null;
    const whyNot = kind === 'merge' ? 'kind' : !payments || !dates ? 'rhythm' : split ? 'split' : prepaid ? 'prepaid' : paused ? 'hold' : keep > 0 ? 'promo' : '';
    const full = payments ? newCents * payments : null;
    const lump = full == null ? null : lessFifteenCents(full);
    year = {
      offered: !whyNot, whyNot, payments, eachCents: newCents, fullCents: full, lumpCents: lump, savesCents: full == null || lump == null ? null : full - lump,
      from: dates?.from ?? null, through: dates?.through ?? null, nextBillOn: dates?.nextBillOn ?? null, picked: ask.payInFull && !whyNot,
    };
    if (ask.payInFull && whyNot) {
      const words = { rhythm: WORDS.yearRhythm, split: WORDS.yearSplit, prepaid: WORDS.yearPrepaid, hold: WORDS.yearHold, promo: WORDS.promoPaidInFull, kind: WORDS.yearOther }[whyNot];
      return { stop: stopWith(409, 'year_not_offered', words) };
    }
    if (ask.payInFull && lump != null && dates) yearDue = { kind: 'year', seq: 1, of: 1, dueOn: c.today, amountCents: lump, coversFrom: dates.from, coversThrough: dates.through };
  } else if (ask.payInFull) {
    return { stop: stopWith(409, 'year_not_offered', WORDS.yearOther) };
  }

  // --- a prepaid student ---------------------------------------------------------------------------
  let prepaidBlock: Record<string, unknown> | null = null;
  const prepaidDues: DueDraft[] = [];
  let saveStop: Result | null = null;
  if (prepaid) {
    const set = UPGRADE_ADD_CENTS[kind as 'adp' | 'tiger_leaders'];
    // A prepaid Standard 3x student pays the difference between ADP and 3x for each pay period left, never less than nothing.
    const gap = threeX ? { monthly: await prepaidDifference(db, threeX, 'monthly', set.monthly), every_4_weeks: await prepaidDifference(db, threeX, 'every_4_weeks', set.every_4_weeks) } : null;
    const extras: Record<UpgradeRhythm, number | null> = gap ? { monthly: gap.monthly?.extraCents ?? null, every_4_weeks: gap.every_4_weeks?.extraCents ?? null } : set;
    const proposed = {
      monthly: facts.paidThroughOn ? prepaidPeriodsLeft(c.effectiveOn, facts.paidThroughOn, 'monthly') : null,
      every_4_weeks: facts.paidThroughOn ? prepaidPeriodsLeft(c.effectiveOn, facts.paidThroughOn, 'every_4_weeks') : null,
    };
    const picked = ask.prepaid;
    const extra = picked ? extras[picked.rhythm] : null;
    const total = picked && extra != null ? picked.periodsLeft * extra : null;
    // All at once: less 15 percent. For a prepaid Standard 3x student, less the discount of the term they prepaid, 10 percent for 6 months and 15 for 12.
    const termOff = threeX ? prepaidTermOff(threeX) : null;
    const lumpOf = (cents: number): number | null => (!threeX ? lessFifteenCents(cents) : termOff ? lessBps(cents, termOff.bps) : null);
    prepaidBlock = {
      paidThroughOn: facts.paidThroughOn, extra: { monthly: extras.monthly, every_4_weeks: extras.every_4_weeks }, proposed,
      rhythm: picked?.rhythm ?? null, periodsLeft: picked?.periodsLeft ?? null, choice: picked?.choice ?? null,
      extraTotalCents: total, lumpCents: total == null ? null : lumpOf(total), canChoose: true,
      ...(gap ? { threeX: {
        monthly: gap.monthly, every_4_weeks: gap.every_4_weeks,
        /** The prepaid term the plan names and its discount, for paying all at once. Null: the plan does not say. */
        termMonths: termOff?.months ?? null, lumpPercent: termOff ? termOff.bps / 100 : null,
        message: picked && gap[picked.rhythm] ? THREE_X_WORDS.prepaidHow(dollars(gap[picked.rhythm]!.extraCents), dollars(gap[picked.rhythm]!.adpCents), dollars(gap[picked.rhythm]!.threeXCents), paysWords(picked.rhythm)) : '',
      } } : {}),
    };
    // The picked way of paying has no one 2x price and one 3x price at this school: nothing is guessed.
    if (gap && picked && !gap[picked.rhythm]) return { stop: stopWith(409, 'three_x_prepaid_no_price', THREE_X_WORDS.prepaidNoPrice(oftenWords(picked.rhythm))) };
    if (ask.prepaidBad || !picked) saveStop = stopWith(409, 'prepaid_details_required', WORDS.prepaidDetails);
    if (ask.prepaidBad) return { stop: saveStop! };
    // With an end date on file, no more pay periods are sold than fit before it. More would be charged next to a bill that runs.
    const fits = picked ? proposed[picked.rhythm] : null;
    if (picked && fits != null && picked.periodsLeft > fits) return { stop: stopWith(409, 'prepaid_too_many', WORDS.prepaidTooMany(fits, facts.paidThroughOn!)) };
    if (picked && extra != null && extra > 0 && picked.periodsLeft > 0) {
      const lump = picked.choice === 'lump' ? lumpOf(picked.periodsLeft * extra) : null;
      if (picked.choice === 'lump' && lump == null) return { stop: stopWith(409, 'three_x_prepaid_no_term', THREE_X_WORDS.prepaidNoTerm) };
      if (picked.choice === 'lump') prepaidDues.push({ kind: 'prepaid_lump', seq: 1, of: 1, dueOn: c.today, amountCents: lump! });
      else {
        for (let k = 0; k < picked.periodsLeft; k += 1) {
          const dueOn = k === 0 ? c.effectiveOn : stepBill(c.effectiveOn, picked.rhythm, null, k)!;
          prepaidDues.push({ kind: 'prepaid_extra', seq: k + 1, of: picked.periodsLeft, dueOn, amountCents: extra });
        }
      }
    }
  }

  // --- Legacy background check -----------------------------------------------------------------------
  let byBirthDate = false;
  if (kind === 'legacy') {
    const birth = dayText((await db.query(`/* upgrade-birth */ select birth_date::text as birth_date from members where id = $1 ${FRESH}`, [student.memberId])).rows[0]?.birth_date);
    byBirthDate = !!birth && addYears(birth, 18) <= c.effectiveOn;
  }
  const checkDue = kind === 'legacy' && (byBirthDate || ask.backgroundCheck);

  const dues: DueDraft[] = [];
  if (feeDue > 0) dues.push({ kind: 'fee', seq: 1, of: 1, dueOn: feeDueOn, amountCents: feeDue });
  if (yearDue) dues.push(yearDue);
  dues.push(...prepaidDues);
  if (checkDue) dues.push({ kind: 'background_check', seq: 1, of: 1, dueOn: c.effectiveOn, amountCents: BACKGROUND_CHECK_CENTS });

  const lumpShown = yearDue ? yearDue.amountCents : prepaidDues.find(due => due.kind === 'prepaid_lump')?.amountCents ?? null;
  // The clean-up is saved only with its box ticked. A typed price next to an add-on that does not match ends that add-on with the change.
  if (!saveStop && mergeNotTicked) saveStop = stopWith(409, 'merge_tick_required', WORDS.mergeTick);
  if (!saveStop && mergeTypedEnds) {
    const named = Array.isArray(c.alsoEndRaw) ? c.alsoEndRaw.map(id => String(id).toLowerCase()) : [];
    if (!named.includes(mergeTypedEnds.toLowerCase())) saveStop = stopWith(409, 'merge_mismatch', WORDS.mergeName);
  }
  if (!saveStop && !ask.agreed) saveStop = stopWith(409, 'upgrade_choices_required', WORDS.choices);
  if (!saveStop && ((ask.expectedFeeCents != null && ask.expectedFeeCents !== feeDue) || (ask.expectedLumpCents != null && ask.expectedLumpCents !== (lumpShown ?? 0)))) {
    saveStop = stopWith(409, 'changed', WORDS.changed);
  }

  // A membership fee taken at the register is not known to be this fee. Staff are told before a second one can be charged.
  const warnings: Array<{ code: string; message: string }> = [];
  const atRegister = feeDue > 0 ? await registerFee(db, student.memberId, c.today) : null;
  if (atRegister) warnings.push({ code: 'fee_at_register', message: WORDS.feeAtRegister(atRegister.cents, atRegister.on) });
  if (size?.cents != null && !typed && standardCents != null && newCents < standardCents) warnings.push({ code: 'three_x_lower', message: THREE_X_WORDS.lower(dollars(standardCents), dollars(newCents)) });
  const maxDiscount = listCents === 0 ? 0 : owner ? listCents : staffMayDiscountFee(kind) ? Math.min(STAFF_FEE_DISCOUNT_MAX_CENTS, listCents) : 0;
  const block = {
    kind, programName,
    tuition: {
      rule: tuitionRule, standardCents: fromCents, addCents, newCents, pays: paysWords(cadence), cadence, agreed: typed,
      ...(size?.cents != null ? { threeX: { nowCents: standardCents, twoXCents: size.cents, twoXPlanName: size.planName, message: THREE_X_WORDS.how(dollars(size.cents)) } } : {}),
    },
    fee: {
      listCents, discountCents, dueCents: feeDue, maxDiscountCents: maxDiscount, discountNote: discountCents > 0 ? discountNote : '',
      when: ask.feeWhen, dueOn: feeDue > 0 ? feeDueOn : null, why: feeWhy, card: quoted.card, bank: quoted.bank, canCharge: canCharge(c.actor),
    },
    promo,
    access: { accessOn, min: c.today, max: c.effectiveOn },
    year,
    prepaid: prepaidBlock,
    merge,
    backgroundCheck: { due: checkDue, cents: BACKGROUND_CHECK_CENTS, byBirthDate },
    warnings,
    // Only with dated promotions on: the ones that run today for this upgrade, and the one that is picked.
    ...(promosAreOn ? { promos: offers, promoId: picked ? picked.id : null } : {}),
  };
  return {
    plan: {
      kind, amountCents: newCents, typed, block, mergeBillId, saveStop,
      save: {
        memberId: student.memberId, fromPlanName: facts.planName, fromGroup, toPlanName: c.plan.name, accessOn, cadence, standardCents: fromCents, addCents, newCents, agreed: typed,
        keepOldBills: keep, feeListCents: listCents, feeDiscountCents: discountCents, feeDiscountNote: discountCents > 0 ? discountNote : null,
        ...(picked ? { promo: { id: picked.id, name: picked.name, feeOffCents: picked.feeOffCents, monthsOff: picked.monthsOff } } : {}),
        prepaid: prepaid ? ask.prepaid : null, backgroundCheck: checkDue, dues,
      },
    },
  };
}

function addYears(iso: string, years: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const out = new Date(Date.UTC(y + years, m - 1, d));
  // Feb 29 becomes Mar 1 in a year without it.
  return out.toISOString().slice(0, 10);
}

/** The fee with the card fee and with the bank fee the school adds to tuition. For showing only: the charge prices itself. */
async function feeQuote(db: Queryable, locationId: string, cents: number) {
  const fee = await loadMerchantFee(db, merchantAccountId(locationId, null));
  const one = async (method: 'card' | 'bank') => {
    const priced = await priceCharge({ listCents: cents, method, locationId, fee });
    return { feeCents: priced.feeCents, totalCents: priced.totalCents };
  };
  return { card: await one('card'), bank: await one('bank') };
}

/** ADP and Tiger Leaders are one fee. Legacy is its own. Paid once, it is never asked again. */
async function feeAlreadyPaid(db: Reader, memberId: string, kind: 'adp' | 'tiger_leaders' | 'legacy'): Promise<boolean> {
  const family = kind === 'legacy' ? ['legacy'] : ['adp', 'tiger_leaders'];
  return !!(await db.query(
    `/* upgrade-fee-paid */ select 1 from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id
      where u.member_id = $1 and u.kind = any($2::text[]) and d.kind = 'fee' and d.state in ('paid', 'paid_elsewhere') ${FRESH} limit 1`,
    [memberId, family],
  )).rowCount;
}

/**
 * A fee of the same family that is still to pay and can still be taken once this change is made: on an
 * earlier upgrade of this membership that was made, or on an upgrade of another membership of this
 * student that is still in force. An upgrade that still waits on this same membership does not count:
 * a new save takes its place and cancels it with its fee.
 */
// ---------------------------------------------------------------------------
// An upgrade fee that is not paid when the student leaves the program.
// The owner's answer (December 29, 2026): "Ask me each time." So the CRM stops. It does not decide
// whether the fee is still owed, and nobody but an owner lets the change go on.
// ---------------------------------------------------------------------------

export type UnpaidFee = {
  dueId: string; upgradeId: string; kind: string; programName: string; cents: number;
  /** `charging`: a try is out and its answer is not known yet. */
  state: 'due' | 'charging';
};

async function openFee(db: Reader, membershipId: string): Promise<{ fee: UnpaidFee; toPlanId: string | null } | null> {
  const row = (await db.query(
    `/* upgrade-fee-unpaid */ select d.id::text as due_id, u.id::text as upgrade_id, u.kind, u.to_plan_id::text as to_plan_id, d.amount_cents, d.state
       from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id
      where u.membership_id = $1 and u.state = 'active' and d.kind = 'fee' and d.state in ('due', 'charging') and ${IN_FORCE_SQL} ${FRESH}
      order by d.created_at, d.id limit 1`, [membershipId])).rows[0];
  if (!row) return null;
  return {
    fee: {
      dueId: String(row.due_id), upgradeId: String(row.upgrade_id), kind: String(row.kind), programName: PROGRAM_NAMES[String(row.kind)] || 'the program', cents: Number(row.amount_cents),
      state: row.state === 'charging' ? 'charging' : 'due',
    },
    toPlanId: row.to_plan_id ? String(row.to_plan_id) : null,
  };
}

/** The fee of an upgrade of this membership that is in force and not paid. Null: there is none. */
export async function unpaidFeeOf(db: Reader, membershipId: string): Promise<UnpaidFee | null> {
  return (await openFee(db, membershipId))?.fee || null;
}

/** The same fee, but only when the plan the student moves to takes them out of the program the fee was for. */
export async function unpaidFeeOnLeaving(db: Reader, membershipId: string, toPlan: { id: string; name: string }): Promise<UnpaidFee | null> {
  const open = await openFee(db, membershipId);
  if (!open || open.toPlanId === toPlan.id) return null;
  const group = (await groupsOf(db, [toPlan.name])).get(toPlan.name) || '';
  // The same test IN_FORCE_SQL makes: Legacy stays Legacy, and ADP and Tiger Leaders are one family.
  if ((open.fee.kind === 'legacy' ? ['legacy'] : ['adp', 'tigers']).includes(group)) return null;
  return open.fee;
}

export const UNPAID_FEE_WORDS = {
  what: (fee: UnpaidFee) => (fee.state === 'charging'
    ? `A payment of the ${dollars(fee.cents)} upgrade fee for ${fee.programName} is still being checked.`
    : `The ${dollars(fee.cents)} upgrade fee for ${fee.programName} is not paid.`),
  askOwner: 'An owner decides what happens to the fee before this student leaves the program. Nothing was changed.',
  ownerPicks: 'Take it or close it under Upgrade payments first. Or tick the box to leave it open.',
  tick: 'Leave the fee open. It stays on the list of upgrade payments, and this change does not charge it.',
  nothing: 'Nothing was changed.',
};

/** What an owner sent with the save: the fee that was on the screen, left open. Nothing else is a decision. */
export function leavesFeeOpen(raw: unknown, fee: UnpaidFee): boolean {
  const ask = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return ask.decision === 'stays_open' && String(ask.dueId || '').toLowerCase() === fee.dueId;
}

/**
 * The stop for a change that takes the student out of the program with the fee not paid. Null: go on.
 * Anybody but an owner is stopped, on the first look too. An owner sees the question on the first look
 * and is stopped on the save until the answer names this fee.
 */
export function unpaidFeeStop(fee: UnpaidFee | null, actor: Actor, raw: unknown, preview: boolean): Result | null {
  if (!fee) return null;
  if (!isOwner(actor)) return stopWith(409, 'fee_unpaid', `${UNPAID_FEE_WORDS.what(fee)} ${UNPAID_FEE_WORDS.askOwner}`, { unpaidFee: fee, askOwner: true });
  if (preview || leavesFeeOpen(raw, fee)) return null;
  return stopWith(409, 'fee_unpaid', `${UNPAID_FEE_WORDS.what(fee)} ${UNPAID_FEE_WORDS.ownerPicks} ${UNPAID_FEE_WORDS.nothing}`, { unpaidFee: unpaidFeeView(fee), askOwner: false });
}

/** What the page shows an owner before the save. */
export const unpaidFeeView = (fee: UnpaidFee) => ({ ...fee, message: `${UNPAID_FEE_WORDS.what(fee)} ${UNPAID_FEE_WORDS.ownerPicks}`, tick: UNPAID_FEE_WORDS.tick });

async function feeStillOpen(db: Reader, memberId: string, membershipId: string, kind: 'adp' | 'tiger_leaders' | 'legacy'): Promise<boolean> {
  const family = kind === 'legacy' ? ['legacy'] : ['adp', 'tiger_leaders'];
  return !!(await db.query(
    `/* upgrade-fee-open */ select 1 from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id
      where u.member_id = $1 and u.kind = any($2::text[]) and d.kind = 'fee' and d.state in ('due', 'charging')
        and ((u.membership_id = $3 and u.state = 'active') or (u.membership_id <> $3 and ${IN_FORCE_SQL})) ${FRESH} limit 1`,
    [memberId, family, membershipId],
  )).rowCount;
}

/**
 * A membership fee this student paid at the register in the last 120 days that was not refunded and
 * is not an upgrade payment taken here. Nobody can say it was this fee, so it is only told to staff.
 */
export async function registerFee(db: Reader, memberId: string, today: string): Promise<{ cents: number; on: string } | null> {
  const row = (await db.query(
    `/* upgrade-fee-register */ select p.paid_on::text as paid_on, p.amount_cents from manual_payments p
      where p.member_id = $1 and p.kind = 'membership_fee' and p.entry_type = 'payment' and p.status = 'paid' and p.paid_on >= $2::date - 120
        and coalesce(p.claim_key, '') not like 'upg:%'
        and not exists (select 1 from manual_payments r where r.refund_of = p.payment_ref) ${FRESH}
      order by p.paid_on desc, p.recorded_at desc limit 1`,
    [memberId, today],
  )).rows[0];
  return row ? { cents: Number(row.amount_cents), on: dayText(row.paid_on)! } : null;
}

/** The first of these bill days that already has a one time price or a skip. */
async function overrideOn(db: Reader, membershipId: string, days: string[]): Promise<string | null> {
  const row = (await db.query(
    `/* upgrade-override */ select o.due_on::text as due_on from scheduled_payment_overrides o
      where o.membership_id = $1 and o.undone_at is null and (o.due_on = any($2::date[]) or o.new_due_on = any($2::date[])) ${FRESH} order by o.due_on limit 1`,
    [membershipId, days],
  )).rows[0];
  return row ? dayText(row.due_on) : null;
}

type MergeOffer = {
  baseCents: number; addOnCents: number; totalCents: number; pays: string; nextBillOn: string | null; shape: 'membership' | 'bill';
  /** The box is ticked. Not ticked, the clean-up is only offered and nothing is saved. */
  picked: boolean;
};
type AddOns = { inside: FlowLine[]; outside: FlowOther[] };

/**
 * The ADP add-on bills of this student: a second bill row on this membership (shape b), or another
 * membership that is an add-on (shape a). ADP by the class access plan list, or by an add-on's name.
 */
async function adpAddOns(db: Reader, c: FlowContext, active: FlowLine[], groups: Map<string, string | null>): Promise<AddOns> {
  const adp = (name: string, group: string | null | undefined) => group === 'adp' || (ADD_ON_NAME.test(name) && ADP_NAME.test(name));
  const inside = active.filter(line => adp(billName(line), groups.get(billName(line))));
  const others = c.others.filter(other => other.addOn);
  const otherGroups = await groupsOf(db, [...new Set(others.map(other => other.planName))]);
  return { inside, outside: others.filter(other => adp(other.planName, otherGroups.get(other.planName))) };
}

/**
 * The add-on clean-up: a Standard bill and one ADP add-on bill become one bill of the two amounts
 * added. Anything that does not match is a stop. Nothing is guessed. `typeIt` on a stop: the add-on
 * is its own membership and only the two bills differ, so a manager may type the agreed price, and
 * that add-on ends with the change.
 */
async function findMerge(db: Reader, c: FlowContext, addOns: AddOns, active: FlowLine[], split: boolean, ticked: boolean): Promise<
  { stop: Result; typeIt?: { endId: string; message: string } } | { base: FlowLine; billId: string | null; merge: Omit<MergeOffer, 'picked'> }> {
  const { inside, outside } = addOns;
  if (inside.length + outside.length === 0) return { stop: stopWith(409, 'merge_mismatch', WORDS.mergeNone) };
  const odd = { stop: stopWith(409, 'merge_mismatch', WORDS.mergeOdd) };
  if (inside.length + outside.length !== 1) return odd;
  let base: FlowLine;
  let addOn: FlowLine;
  let shape: 'membership' | 'bill';
  let endId: string | null = null;
  let differs = false;
  if (inside.length) {
    if (active.length !== 2) return odd;
    addOn = inside[0];
    base = active.find(line => line.id !== addOn.id)!;
    shape = 'bill';
  } else {
    if (active.length !== 1) return odd;
    const other = outside[0];
    if (!other.canEnd) return { stop: stopWith(409, 'merge_mismatch', WORDS.mergeCannotEnd) };
    const named = Array.isArray(c.alsoEndRaw) ? c.alsoEndRaw.map(id => String(id).toLowerCase()) : [];
    if (ticked && !named.includes(other.membershipId.toLowerCase())) return { stop: stopWith(409, 'merge_mismatch', WORDS.mergeName) };
    const theirs = (await db.query(
      `/* upgrade-merge */ select s.id::text as id, s.amount_cents, s.discount_bps, s.rate_2027_cents, s.rate_effective_on::text as rate_effective_on, s.billing_cadence, s.schedule_status,
              coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due, s.plan_name
         from imported_billing_schedules s where s.membership_id = $1 and s.schedule_status = 'active' ${FRESH} order by s.id`,
      [other.membershipId],
    )).rows as FlowLine[];
    if (theirs.length !== 1) return odd;
    const theirFacts = await billFacts(db, other.membershipId);
    differs = other.status === 'hold' || isPrepaid(theirFacts, c.effectiveOn) || await isSplit(db, other.membershipId, c.today);
    base = active[0];
    addOn = theirs[0];
    shape = 'membership';
    endId = other.membershipId;
  }
  const facts = await billFacts(db, c.membershipId);
  const day = dayText(base.due);
  const later = (line: FlowLine) => line.rate_2027_cents != null && !!dayText(line.rate_effective_on) && dayText(line.rate_effective_on)! > (day || c.effectiveOn);
  const same = !!day && day === dayText(addOn.due) && !!base.billing_cadence && String(base.billing_cadence) === String(addOn.billing_cadence || '');
  if (differs || !same || later(base) || later(addOn) || split || facts.status === 'hold') {
    const one = { pays: oftenWords(base.billing_cadence), on: day };
    const two = { pays: oftenWords(addOn.billing_cadence), on: dayText(addOn.due) };
    return { stop: stopWith(409, 'merge_mismatch', WORDS.mergeMismatch(one, two)), ...(endId ? { typeIt: { endId, message: WORDS.mergeMismatchType(one, two) } } : {}) };
  }
  const on = day! > c.effectiveOn ? day! : c.effectiveOn;
  const baseCents = linePays(base, on);
  const addOnCents = linePays(addOn, on);
  return {
    base, billId: shape === 'bill' ? addOn.id : null,
    merge: { baseCents, addOnCents, totalCents: baseCents + addOnCents, pays: paysWords(base.billing_cadence), nextBillOn: day, shape },
  };
}

// ---------------------------------------------------------------------------
// Saving, inside the transaction of the change.
// ---------------------------------------------------------------------------

/** The upgrade row and what is still to pay for it. The change row is already there and names this id. */
export async function saveUpgrade(client: Sql, input: {
  id: string; transferId: string | null; membershipId: string; locationId: string; fromPlanId: string | null; toPlanId: string | null; startOn: string; by: string;
  state?: 'waiting' | 'active'; kind: FlowKind; save: UpgradePlan['save'];
}): Promise<void> {
  const s = input.save;
  await client.query(
    `/* upgrade-save */ insert into membership_upgrades
       (id, membership_id, member_id, location_id, kind, state, transfer_id, from_plan_id, from_plan_name, from_group, to_plan_id, to_plan_name, start_on, access_on, cadence,
        standard_cents, add_cents, new_cents, agreed, keep_old_bills, fee_list_cents, fee_discount_cents, fee_discount_note, fee_discount_by,
        prepaid_rhythm, prepaid_periods, prepaid_choice, background_check, created_by, activated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::date, $14::date, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29,
             case when $6 = 'active' then now() end)`,
    [input.id, input.membershipId, s.memberId, input.locationId, input.kind, input.state || 'waiting', input.transferId, input.fromPlanId, s.fromPlanName, s.fromGroup, input.toPlanId, s.toPlanName,
      input.startOn, s.accessOn, s.cadence, s.standardCents, s.addCents, s.newCents, s.agreed, s.keepOldBills, s.feeListCents, s.feeDiscountCents, s.feeDiscountNote,
      s.feeDiscountCents > 0 ? input.by : null, s.prepaid?.rhythm ?? null, s.prepaid?.periodsLeft ?? null, s.prepaid?.choice ?? null, s.backgroundCheck, input.by],
  );
  // The promotion as it was today: its name and what it gave. The four columns came with migration 282, and only a promotion writes them.
  if (s.promo) {
    await client.query(
      `/* upgrade-save */ update membership_upgrades set promo_id = $2, promo_name = $3, promo_fee_off_cents = $4, promo_months_off = $5 where id = $1`,
      [input.id, s.promo.id, s.promo.name, s.promo.feeOffCents, s.promo.monthsOff],
    );
  }
  for (const due of s.dues) {
    await client.query(
      `/* upgrade-save */ insert into membership_upgrade_dues (upgrade_id, kind, seq, of, due_on, amount_cents, covers_from, covers_through)
       values ($1, $2, $3, $4, $5::date, $6, $7::date, $8::date)`,
      [input.id, due.kind, due.seq, due.of, due.dueOn, due.amountCents, due.coversFrom ?? null, due.coversThrough ?? null],
    );
  }
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'membership_upgrade_saved', 'membership', $2, $3, $4::jsonb)`,
    [input.by, input.membershipId, input.locationId, JSON.stringify({
      upgradeId: input.id, transferId: input.transferId, kind: input.kind, memberId: s.memberId, startOn: input.startOn, accessOn: s.accessOn,
      standardCents: s.standardCents, addCents: s.addCents, newCents: s.newCents, agreedPrice: s.agreed, keepOldBills: s.keepOldBills,
      feeListCents: s.feeListCents, feeDiscountCents: s.feeDiscountCents, feeDiscountNote: s.feeDiscountNote, feeDueCents: s.feeListCents - s.feeDiscountCents,
      prepaid: s.prepaid, backgroundCheck: s.backgroundCheck, dues: s.dues, by: input.by, charged: false,
      ...(s.promo ? { promo: s.promo } : {}),
    })],
  );
}

/**
 * A waiting change is cancelled or replaced. With money taken for its upgrade that is a stop. With
 * only the fee paid an owner may. Otherwise the upgrade and what was still to pay are cancelled.
 * Returns the stop, or null when the change may go. The fee is never returned.
 */
export async function cancelUpgradeOf(client: Sql, input: { upgradeId: string | null | undefined; actor: Actor; by: string | null }): Promise<Result | null> {
  if (!input.upgradeId) return null;
  const upgrade = (await client.query(`/* upgrade-cancel */ select id, state from membership_upgrades where id = $1 for update`, [input.upgradeId])).rows[0];
  if (!upgrade || upgrade.state === 'cancelled') return null;
  const dues = (await client.query(`/* upgrade-cancel */ select kind, state from membership_upgrade_dues where upgrade_id = $1 for update`, [input.upgradeId])).rows;
  const taken = (due: Record<string, unknown>) => due.state === 'paid' || due.state === 'paid_elsewhere';
  if (dues.some(due => due.state === 'charging' || (taken(due) && due.kind !== 'fee'))) return stopWith(409, 'upgrade_payment_taken', WORDS.paymentTaken);
  if (dues.some(due => taken(due) && due.kind === 'fee') && !isOwner(input.actor)) return stopWith(409, 'upgrade_payment_taken', WORDS.feeTaken);
  await client.query(`update membership_upgrades set state = 'cancelled', cancelled_at = now(), cancelled_by = $2 where id = $1`, [input.upgradeId, input.by]);
  await client.query(`update membership_upgrade_dues set state = 'cancelled', updated_at = now() where upgrade_id = $1 and state = 'due'`, [input.upgradeId]);
  return null;
}

/**
 * A waiting change is about to be deleted, by a cancel or by a save that takes its place. Its
 * upgrade is cancelled with it (or it is a stop, see above).
 */
export async function dropWaitingExtras(client: Sql, input: { transferId: string; actor: Actor; by: string | null }): Promise<Result | null> {
  const row = (await client.query(
    `/* change-upgrade */ select to_jsonb(t)->>'upgrade_id' as upgrade_id
       from membership_transfers t where t.id = $1 and t.applied_at is null`, [input.transferId])).rows[0];
  if (!row) return null;
  return cancelUpgradeOf(client, { upgradeId: row.upgrade_id, actor: input.actor, by: input.by });
}

// ---------------------------------------------------------------------------
// The day the change is made. Called by applyTransfer, in its transaction.
// ---------------------------------------------------------------------------

/**
 * Before the bill is rewritten. For the add-on clean-up on one membership (shape b) the add-on bill
 * row is stopped here, with the statement the Billing run page uses for a second schedule, so one
 * bill is left for the change to write the sum on. If the two bills are not as they were, nothing
 * is changed and the change waits.
 */
export async function beforeUpgradeChange(client: Sql, saved: Record<string, any>, change: { membershipId: string; amountCents: number; by: string | null }): Promise<void> {
  if (!saved.upgrade_id) return;
  const upgrade = (await client.query(`/* upgrade-apply */ select id, kind, state, standard_cents, add_cents, agreed, location_id from membership_upgrades where id = $1 for update`, [saved.upgrade_id])).rows[0];
  if (!upgrade || upgrade.kind !== 'merge' || upgrade.state === 'cancelled') return;
  const lines = (await client.query(
    `/* upgrade-apply */ select s.id::text as id, s.amount_cents, s.discount_bps, s.rate_2027_cents, s.rate_effective_on::text as rate_effective_on, s.billing_cadence, s.schedule_status,
            coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due, s.plan_name, to_jsonb(s) as was
       from imported_billing_schedules s where s.membership_id = $1 and s.schedule_status = 'active' order by s.id for update of s`,
    [change.membershipId],
  )).rows as Array<FlowLine & { was: unknown }>;
  // Shape (a) has one bill here. Its add-on is another membership and ends the way any add-on ends with a change.
  // The two bills are read again first: the one bill is still the two amounts added, on the same day, in the same rhythm.
  if (lines.length < 2) {
    // A price a manager typed because the bills did not match is not the sum, and was never said to be.
    if (upgrade.agreed === true) return;
    const ends = Array.isArray(saved.also_end_membership_ids) ? saved.also_end_membership_ids.map(String) : [];
    const theirs = !ends.length ? [] : (await client.query(
      `/* upgrade-apply */ select s.id::text as id, s.amount_cents, s.discount_bps, s.rate_2027_cents, s.rate_effective_on::text as rate_effective_on, s.billing_cadence, s.schedule_status,
              coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due, s.plan_name, p.name as membership_plan_name
         from imported_billing_schedules s join memberships e on e.id = s.membership_id left join plans p on p.id = e.plan_id
        where s.membership_id = any($1::uuid[]) and s.schedule_status = 'active' order by s.id for update of s`,
      [ends],
    )).rows as Array<FlowLine & { membership_plan_name: string | null }>;
    const names = theirs.flatMap(line => [String(line.plan_name || ''), String(line.membership_plan_name || '')]).filter(Boolean);
    const theirGroups = await groupsOf(client, [...new Set(names)]);
    const adp = (name: string) => !!name && (theirGroups.get(name) === 'adp' || (ADD_ON_NAME.test(name) && ADP_NAME.test(name)));
    const addOn = theirs.filter(line => adp(String(line.plan_name || '')) || adp(String(line.membership_plan_name || '')));
    const one = lines[0];
    const due = one ? dayText(one.due) : null;
    const start = dayText(saved.effective_on);
    const on = due && start && due < start ? start : due;
    const asSaved = !!one && addOn.length === 1 && !!on && due === dayText(addOn[0].due)
      && !!one.billing_cadence && String(one.billing_cadence) === String(addOn[0].billing_cadence || '')
      && linePays(one, on) + linePays(addOn[0], on) === change.amountCents;
    if (!asSaved) throw new CrmError(409, 'merge_mismatch', WORDS.mergeNotSame);
    return;
  }
  const groups = await groupsOf(client, lines.map(line => String(line.plan_name || '')));
  const addOns = lines.filter(line => groups.get(String(line.plan_name || '')) === 'adp');
  const base = lines.find(line => !addOns.includes(line));
  const day = base ? dayText(base.due) : null;
  const same = lines.length === 2 && addOns.length === 1 && !!base && !!day && day === dayText(addOns[0].due)
    && String(base.billing_cadence || '') === String(addOns[0].billing_cadence || '')
    && linePays(base, day) + linePays(addOns[0], day) === change.amountCents;
  if (!same) throw new CrmError(409, 'merge_mismatch', WORDS.mergeNotSame);
  await client.query(
    `/* upgrade-apply */ update imported_billing_schedules s set schedule_status = 'cancelled', crm_date_owned = true where s.id = $1 and s.schedule_status = 'active'`,
    [addOns[0].id],
  );
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'upgrade_add_on_bill_stopped', 'membership', $2, $3, $4::jsonb)`,
    [change.by, change.membershipId, String(upgrade.location_id), JSON.stringify({ upgradeId: String(upgrade.id), transferId: String(saved.id), row: addOns[0].was, oneBillCents: change.amountCents, charged: false })],
  );
}

/**
 * After the bill has the new price. The tuition promotion puts the old price back on the first one
 * or two bills as one time prices, and the upgrade is active. A bill that already has a one time
 * price stops the whole change: nothing is overwritten.
 */
export async function afterUpgradeChange(client: Sql, saved: Record<string, any>, change: { membershipId: string; amountCents: number; effectiveOn: string }): Promise<void> {
  const keep = Number(saved.keep_old_bills || 0);
  if (keep > 0) {
    const row = (await client.query(
      `/* upgrade-apply */ select t.from_amount_cents, t.from_rate_2027_cents, t.from_rate_effective_on::text as from_rate_effective_on, t.from_discount_bps, t.created_by,
              ms.anchor_day, l.billing_cadence, l.due::text as due
         from membership_transfers t join memberships ms on ms.id = t.membership_id
         left join lateral (select s.billing_cadence, coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on) as due from imported_billing_schedules s
                             where s.membership_id = ms.id and s.schedule_status = 'active' order by coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on) nulls last, s.id limit 1) l on true
        where t.id = $1`,
      [saved.id],
    )).rows[0];
    const first = row?.from_amount_cents == null ? null : firstBillFrom(dayText(row.due), row.billing_cadence, row.anchor_day == null ? null : Number(row.anchor_day), change.effectiveOn);
    // A promotion that cannot be written is never dropped without a word. The change is not made, and staff are told.
    if (!first) throw new CrmError(409, 'promo_conflict', WORDS.promoNoBill);
    const days = [first];
    const second = keep > 1 ? stepBill(first, row.billing_cadence, row.anchor_day == null ? null : Number(row.anchor_day)) : null;
    if (second) days.push(second);
    if (await overrideOn(client, change.membershipId, days)) throw new CrmError(409, 'promo_conflict', WORDS.promoNotPlaced);
    for (const day of days) {
      const old = linePays({ amount_cents: row.from_amount_cents, discount_bps: row.from_discount_bps, rate_2027_cents: row.from_rate_2027_cents, rate_effective_on: row.from_rate_effective_on }, day);
      await client.query(
        `/* upgrade-apply */ insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, reason, created_by)
         values ($1, $2::date, $3, $4, $5, $6)`,
        [change.membershipId, day, change.amountCents, old, WORDS.promoReason, row.created_by ?? null],
      );
    }
  }
  if (saved.upgrade_id) {
    await client.query(`/* upgrade-apply */ update membership_upgrades set state = 'active', activated_at = now() where id = $1 and state = 'waiting'`, [saved.upgrade_id]);
  }
}

// ---------------------------------------------------------------------------
// Views.
// ---------------------------------------------------------------------------

export type DueView = {
  dueId: string; upgradeId: string; kind: string; label: string; seq: number; of: number; dueOn: string; late: boolean; amountCents: number; state: string;
  coversFrom: string | null; coversThrough: string | null; paidOn: string | null; invoiceNumber: string | null; canTake: boolean;
  /** `ended`: the student is not in this program now (the membership ended, or the plan changed back). Not charged here. */
  why: '' | 'role' | 'switch' | 'not_yet' | 'year_too_early' | 'year_out_of_date' | 'reminder' | 'ended';
  /** The next bill day of the membership, for the sentence about a year that is too early. */
  nextBillOn: string | null;
};

export type UpgradeView = {
  upgradeId: string; membershipId: string; memberId: string; memberName: string; locationId: string; kind: string; programName: string; state: string; startOn: string; accessOn: string;
  transferId: string | null; standardCents: number | null; addCents: number; newCents: number; pays: string; agreed: boolean; keepOldBills: number;
  fee: { listCents: number; discountCents: number; dueCents: number; discountNote: string; canChangeDiscount: boolean; promo?: { id: string; name: string; feeOffCents: number; monthsOff: number } };
  prepaid: null | { rhythm: string; periodsLeft: number; choice: string };
  dues: DueView[]; createdBy: string; createdAt: string | null;
};

export const NEEDS_PAID_IN_FULL = ['year', 'prepaid_lump', 'prepaid_extra'];

export function dueView(row: Record<string, any>, facts: { actor: Actor; today: string; paidInFullOn: boolean; nextBillOn: string | null }): DueView {
  const kind = String(row.kind);
  const state = String(row.state);
  const dueOn = dayText(row.due_on)!;
  const open = state === 'due' || state === 'charging';
  const from = dayText(row.covers_from);
  let why: DueView['why'] = '';
  if (kind === 'background_check') why = 'reminder';
  else if (!open) why = '';
  // A new press is never taken for a program the student is not in. A try that is already out can still be checked.
  else if (state === 'due' && row.in_force === false) why = 'ended';
  else if (!canCharge(facts.actor)) why = 'role';
  else if (NEEDS_PAID_IN_FULL.includes(kind) && !facts.paidInFullOn) why = 'switch';
  else if (kind === 'prepaid_extra' && dueOn > facts.today) why = 'not_yet';
  else if (kind === 'year' && state === 'due' && from && facts.nextBillOn && facts.nextBillOn < from) why = 'year_too_early';
  else if (kind === 'year' && state === 'due' && from && (!facts.nextBillOn || facts.nextBillOn > from)) why = 'year_out_of_date';
  return {
    dueId: String(row.id), upgradeId: String(row.upgrade_id), kind, label: dueLabel(kind, Number(row.seq), Number(row.of)), seq: Number(row.seq), of: Number(row.of),
    dueOn, late: state === 'due' && dueOn < facts.today, amountCents: Number(row.amount_cents), state,
    coversFrom: from, coversThrough: dayText(row.covers_through), paidOn: dayText(row.paid_on), invoiceNumber: row.invoice_number ? String(row.invoice_number) : null,
    canTake: open && why === '', why, nextBillOn: facts.nextBillOn,
  };
}

export const UPGRADE_SELECT = `
  select u.*, btrim(concat_ws(' ', m.first_name, m.last_name)) as member_name, ${IN_FORCE_SQL} as in_force,
         (select min(coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on))::text from imported_billing_schedules s
           where s.membership_id = u.membership_id and s.schedule_status = 'active') as next_bill_on
    from membership_upgrades u left join members m on m.id = u.member_id`;

/** Upgrades as the screens show them, each with what is still to pay. Only schools where this login sees payments. */
export async function upgradeViews(db: Reader, actor: Actor, where: string, params: unknown[], today: string): Promise<UpgradeView[]> {
  const rows = (await db.query(`/* upgrade-views */ ${UPGRADE_SELECT} where ${where} ${FRESH} order by u.created_at desc, u.id`, params)).rows
    .filter(row => canSeeLocation(actor, String(row.location_id)) && moneyReaches(actor, String(row.location_id)));
  if (!rows.length) return [];
  const dues = (await db.query(
    `/* upgrade-views */ select d.* from membership_upgrade_dues d where d.upgrade_id = any($1::uuid[]) ${FRESH} order by d.due_on, d.kind, d.seq`, [rows.map(row => String(row.id))])).rows;
  const paidInFullOn = await featureOn(db as Sql, 'upgrade_paid_in_full');
  const mayChange = canEnroll(platformRoleOf(actor));
  return rows.map(row => {
    const mine = dues.filter(due => String(due.upgrade_id) === String(row.id)).map(due => dueView({ ...due, in_force: row.in_force }, { actor, today, paidInFullOn, nextBillOn: dayText(row.next_bill_on) }));
    const fee = mine.find(due => due.kind === 'fee');
    return {
      upgradeId: String(row.id), membershipId: String(row.membership_id), memberId: String(row.member_id), memberName: String(row.member_name || ''), locationId: String(row.location_id),
      kind: String(row.kind), programName: PROGRAM_NAMES[String(row.kind)] || '', state: String(row.state), startOn: dayText(row.start_on)!, accessOn: dayText(row.access_on)!,
      transferId: row.transfer_id ? String(row.transfer_id) : null,
      standardCents: row.standard_cents == null ? null : Number(row.standard_cents), addCents: Number(row.add_cents || 0), newCents: Number(row.new_cents),
      pays: paysWords(row.cadence), agreed: row.agreed === true, keepOldBills: Number(row.keep_old_bills || 0),
      fee: {
        listCents: Number(row.fee_list_cents || 0), discountCents: Number(row.fee_discount_cents || 0), dueCents: Number(row.fee_list_cents || 0) - Number(row.fee_discount_cents || 0),
        // Only an owner takes money off a Legacy fee, so nobody else is offered the button.
        discountNote: String(row.fee_discount_note || ''),
        // The dated promotion the upgrade was saved with, as it was that day.
        ...(row.promo_id ? { promo: { id: String(row.promo_id), name: String(row.promo_name || ''), feeOffCents: Number(row.promo_fee_off_cents || 0), monthsOff: Number(row.promo_months_off || 0) } } : {}),
        canChangeDiscount: mayChange && row.state !== 'cancelled' && fee?.state === 'due' && (staffMayDiscountFee(String(row.kind)) || isOwner(actor)),
      },
      prepaid: row.prepaid_rhythm ? { rhythm: String(row.prepaid_rhythm), periodsLeft: Number(row.prepaid_periods || 0), choice: String(row.prepaid_choice || '') } : null,
      dues: mine, createdBy: String(row.created_by || ''), createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at ? String(row.created_at) : null,
    };
  });
}
