/**
 * The price sheet: what everything costs at one school, for staff to read at the desk.
 *
 *   GET /v1/desk/price-sheet?locationId=   one school, LVLUP or Go Ninja
 *
 * No amount is typed here. Each one is read from the table the charge reads (plans, gn_prices,
 * gn_sessions, gn_after_school, party_packages, party_settings, family_discount_rules,
 * intro_credit_settings, merchant_accounts, events, tournament_rules) or is the constant the
 * charging code uses (upgrade-rules.ts, tournament-rules.ts, party-words.ts). A percent off is
 * worked out from two prices, never written down.
 *
 * It shows what a family can buy today: the memberships on the enrollment list (ON_THE_LIST in
 * plan-offers.ts). Old prices somebody still pays are left out. A new membership in the catalog
 * shows here with no change to this file: a second size of Standard is another column.
 *
 * Where two places say different things the sheet does not pick. A login that sees money gets
 * `checks`, one plain line for each. Reads only. Off until the switch `price_sheet` is on.
 */
import { assertStaff, canSeeLocation, canSeeMoney, type Actor } from './auth.ts';
import { FAMILY_DISCOUNT_PERCENT, merchantAccountFor } from './billing.ts';
import { PLAN_GROUPS, type PlanGroup } from './class-access.ts';
import { PREPAID_12MO_DISCOUNT_BPS } from './conversion-enroll.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { SIBLING_SECOND_BPS, SIBLING_THIRD_PLUS_BPS } from './family-enroll.ts';
import { featureOn } from './feature-flags.ts';
import { agesOf, agesWords, bookSettings, loadPrices, priceOf, stepOn, stepWords } from './gn-prices.ts';
import { findSessions } from './gn-sessions.ts';
import { loadSetup, priceFrom } from './after-school-spots.ts';
import { isGnLocation, KIND_NAMES, KINDS, shortDay, type Kind } from './gn-words.ts';
import { INTRO_LABEL, introSetting } from './intro-credit.ts';
import { guessCategory } from './membership-category.ts';
import { PARTY_PRICE_CENTS } from './party-flow.ts';
import { partyPrice, partySettings } from './party-times.ts';
import { EXTRA_CHILD_CENTS, INCLUDED_CHILDREN, MAX_CHILDREN, PARTY_MINUTES } from './party-words.ts';
import type { Queryable } from './payment-link.ts';
import { groupName, ON_THE_LIST, payWords } from './plan-offers.ts';
import { loadMerchantFee } from './pos-method.ts';
import type { Sql } from './query.ts';
import { presetRules } from './tournament-rules.ts';
import {
  LEGACY_CENTS, STAFF_FEE_DISCOUNT_MAX_CENTS, staffMayDiscountFee, UPGRADE_ADD_CENTS, UPGRADE_FEE_CENTS, yearPayments,
} from './upgrade-rules.ts';

export function isPriceSheetPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'desk' && parts[2] === 'price-sheet' && parts.length === 3;
}

// ---------------------------------------------------------------------------
// LVLUP memberships. Pure: rows in, the sheet out.
// ---------------------------------------------------------------------------

export type PlanRow = {
  id: string; name: string; program: string; interval: string; amountCents: number;
  /** From class_access_plans, by the plan's name. Null: the name is not on that list. */
  group: PlanGroup | null; perWeek: number | null; onAccessList: boolean;
};

/** One way to pay one membership. */
export type Way = {
  planId: string; planName: string; interval: string; pays: string; cents: number;
  /** Against the same membership paid every 4 weeks (or by the month where it has no 4-week price). Null: nothing to compare with. */
  off: { percent: number; cents: number; against: string; payments: number } | null;
};
export type Membership = { key: string; name: string; perWeek: number | null; includes: string[]; ways: Way[] };
type Bucket = 'standard' | 'mini_tigers' | 'adp' | 'tigers' | 'legacy' | 'extra' | 'other';

const WAY_ORDER = ['every_4_weeks', 'monthly', 'every_6_months', 'yearly', 'weekly', 'every_2_weeks', 'prepaid_term'];
const place = (interval: string) => (WAY_ORDER.indexOf(interval) + 1) || WAY_ORDER.length + 1;
/** The heading of a way to pay. A new rhythm in the catalog reads as its own words. */
const WAY_NAMES: Record<string, string> = { every_4_weeks: 'Every 4 weeks', monthly: 'Monthly', every_6_months: '6 months, paid up front', yearly: '12 months, paid up front', prepaid_term: 'One time' };
export const wayName = (interval: string) => WAY_NAMES[interval] || payWords(interval).replace(/^./, first => first.toUpperCase());

/** "2027 Black Belt Journey - 12 months prepaid" is the same membership as "2027 Black Belt Journey". */
const baseName = (name: string) => groupName(groupName(name).replace(/\s*[-–—(,]\s*(12|twelve)[\s-]*months?(\s*(prepaid|paid up front|up front))?\s*\)?\s*$/i, '').replace(/\s*[-–—(,]\s*(yearly|annual|1 year|one year)(\s*(prepaid|paid up front|up front))?\s*\)?\s*$/i, ''));

function bucketOf(row: PlanRow): Bucket {
  const guess = guessCategory(row.name);
  if (row.program === 'mini_tigers' || guess === 'mini_tigers') return 'mini_tigers';
  const group = row.group ?? (guess === 'tiger_leaders' ? 'tigers' : guess === 'legacy' || guess === 'adp' || guess === 'standard' || guess === 'fitboxing' ? guess : null);
  if (group === 'standard' || group === 'adp' || group === 'tigers' || group === 'legacy') return group;
  if (row.interval === 'prepaid_term' || group === 'competition' || group === 'fitboxing' || group === 'fee') return 'extra';
  return 'other';
}

const weekWords = (perWeek: number | null) => (perWeek == null ? 'No weekly limit' : perWeek === 1 ? '1 class a week' : `${perWeek} classes a week`);
/** What a membership opens. The same rules class-access.ts decides by. */
function includesOf(bucket: Bucket, perWeek: number | null, known: boolean): string[] {
  const week = known ? [weekWords(perWeek)] : [];
  if (bucket === 'standard') return [...week, 'Regular classes', 'No Athlete Development classes'];
  if (bucket === 'adp') return ['No weekly limit', 'Regular and Athlete Development classes', 'Fitboxing is free for adults'];
  if (bucket === 'legacy') return ['No weekly limit', 'Regular, Athlete Development and Legacy classes', 'Fitboxing is free for adults'];
  if (bucket === 'tigers') return ['No weekly limit', 'Tiger Leaders classes', 'No Athlete Development classes'];
  // An add-on or a fee beside the membership says nothing about classes a week.
  if (bucket === 'extra') return known && perWeek != null ? week : [];
  return week;
}

/** How many payments of `base` one payment of `interval` stands for. Null: they cannot be compared. */
function paymentsIn(interval: string, base: string): number | null {
  const year = yearPayments(base);
  if (!year) return null;
  return interval === 'yearly' ? year : interval === 'every_6_months' ? year / 2 : null;
}

function waysOf(rows: PlanRow[]): Way[] {
  const sorted = [...rows].sort((a, b) => place(a.interval) - place(b.interval) || a.amountCents - b.amountCents || a.name.localeCompare(b.name));
  const base = sorted.find(row => row.interval === 'every_4_weeks') ?? sorted.find(row => row.interval === 'monthly');
  return sorted.map(row => {
    const payments = base && base !== row ? paymentsIn(row.interval, base.interval) : null;
    const full = payments && base ? Math.round(base.amountCents * payments) : 0;
    const off = full > row.amountCents && payments && base
      ? { percent: Math.round((1 - row.amountCents / full) * 1000) / 10, cents: full - row.amountCents, against: payWords(base.interval), payments } : null;
    return { planId: row.id, planName: row.name, interval: row.interval, pays: payWords(row.interval), cents: row.amountCents, off };
  });
}

/** The memberships of one bucket: one for each name, or for Standard one for each number of classes a week. */
function memberships(rows: PlanRow[], bucket: Bucket): Membership[] {
  const by = new Map<string, PlanRow[]>();
  for (const row of rows) {
    const key = bucket === 'standard' ? (row.onAccessList ? `week:${row.perWeek ?? 'any'}` : `name:${baseName(row.name).toLowerCase()}`) : baseName(row.name).toLowerCase();
    by.set(key, [...(by.get(key) || []), row]);
  }
  return [...by.entries()].map(([key, list]) => {
    const { perWeek, onAccessList } = list[0];
    const name = bucket === 'standard' && onAccessList ? (perWeek == null ? 'Standard, no limit' : `Standard ${perWeek}x`) : baseName(list[0].name);
    return { key, name, perWeek: onAccessList ? perWeek : null, includes: includesOf(bucket, perWeek, onAccessList), ways: waysOf(list) };
  }).sort((a, b) => (a.perWeek ?? 99) - (b.perWeek ?? 99) || (a.ways[0]?.cents ?? 0) - (b.ways[0]?.cents ?? 0) || a.name.localeCompare(b.name));
}

export type Upgrade = {
  kind: 'adp' | 'tiger_leaders' | 'legacy'; name: string; feeCents: number;
  /** Added to the member's own price. Null for Legacy, which has one price. */
  add: { monthlyCents: number; fourWeekCents: number } | null;
  /** Legacy: its own price every 4 weeks, and by the month for a student whose bill is monthly. Null for the others. */
  fourWeekCents: number | null; monthlyCents: number | null;
  /** The most any staff login may take off the fee. 0: an owner only. */
  staffOffMaxCents: number; feeOff: string;
  includes: string[];
  /** The price of this program for a new student, where the catalog has one for sale. */
  forSale: Membership[];
  promos: Promo[];
};
export type Promo = { name: string; feeOffCents: number; billsAtOldPrice: number; from: string | null; until: string | null };

const UPGRADE_NAMES = { adp: 'Athlete Development', tiger_leaders: 'Tiger Leaders', legacy: 'Legacy' } as const;

/**
 * "2027 Standard 3x Membership - 6 months prepaid" may not be on the class limits list by that exact name.
 * It is the same membership as the name without the ending, so it takes that one's group and classes a week.
 */
function withFamily(rows: PlanRow[]): PlanRow[] {
  const known = new Map<string, PlanRow>();
  for (const row of rows) if (row.onAccessList && !known.has(baseName(row.name).toLowerCase())) known.set(baseName(row.name).toLowerCase(), row);
  return rows.map(row => {
    const same = row.onAccessList ? null : known.get(baseName(row.name).toLowerCase());
    return same ? { ...row, group: same.group, perWeek: same.perWeek, onAccessList: true } : row;
  });
}

export function lvlupMemberships(plans: PlanRow[], promos: Array<Promo & { programs: string[] }> = []) {
  const rows = withFamily(plans);
  const of = (bucket: Bucket) => memberships(rows.filter(row => bucketOf(row) === bucket), bucket);
  const standard = of('standard');
  const upgrade = (kind: Upgrade['kind'], bucket: Bucket): Upgrade => {
    const staff = staffMayDiscountFee(kind);
    return {
      kind, name: UPGRADE_NAMES[kind], feeCents: UPGRADE_FEE_CENTS[kind],
      add: kind === 'legacy' ? null : { monthlyCents: UPGRADE_ADD_CENTS[kind].monthly, fourWeekCents: UPGRADE_ADD_CENTS[kind].every_4_weeks },
      fourWeekCents: kind === 'legacy' ? LEGACY_CENTS.every_4_weeks : null, monthlyCents: kind === 'legacy' ? LEGACY_CENTS.monthly : null,
      staffOffMaxCents: staff ? STAFF_FEE_DISCOUNT_MAX_CENTS : 0,
      feeOff: staff ? 'Any staff' : 'An owner only',
      includes: includesOf(bucket, null, true), forSale: of(bucket),
      promos: promos.filter(promo => promo.programs.includes(kind)).map(({ programs: _programs, ...promo }) => promo),
    };
  };
  const tigersSold = of('tigers').length > 0;
  return {
    standard: {
      sizes: standard.map(({ key, name, perWeek, includes }) => ({ key, name, perWeek, includes })),
      // One row for each way to pay that any size has, in the order staff say them.
      ways: [...new Set(standard.flatMap(one => one.ways.map(way => way.interval)))].sort((a, b) => place(a) - place(b)).map(interval => ({
        interval, name: wayName(interval),
        cells: standard.map(one => one.ways.filter(way => way.interval === interval)),
      })),
    },
    miniTigers: of('mini_tigers'),
    other: of('other'),
    extras: of('extra'),
    // Tiger Leaders is not at every school. Its card shows only where the catalog has a Tiger Leaders membership for sale.
    upgrades: [upgrade('adp', 'adp'), ...(tigersSold ? [upgrade('tiger_leaders', 'tigers')] : []), upgrade('legacy', 'legacy')],
    tigerLeaderToAdp: tigersSold ? { monthlyCents: UPGRADE_ADD_CENTS.tl_to_adp.monthly, fourWeekCents: UPGRADE_ADD_CENTS.tl_to_adp.every_4_weeks } : null,
  };
}

const usd = (cents: number) => '$' + (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100));

/** Where the catalog and the rules of an upgrade say different things. For a login that sees money. */
export function lvlupChecks(rows: PlanRow[]): string[] {
  const out: string[] = [];
  const sheet = lvlupMemberships(rows);
  const fourWeek = (list: Membership[]) => list.flatMap(one => one.ways).filter(way => way.interval === 'every_4_weeks');
  const base = sheet.standard.ways.find(way => way.interval === 'every_4_weeks')?.cells[0]?.[0];
  for (const up of sheet.upgrades) {
    for (const way of up.forSale.flatMap(one => one.ways)) {
      const set = up.kind === 'legacy' && (way.interval === 'every_4_weeks' || way.interval === 'monthly') ? LEGACY_CENTS[way.interval] : null;
      if (set != null && way.cents !== set) out.push(`Legacy: the catalog sells "${way.planName}" at ${usd(way.cents)} ${way.pays}. The upgrade step sets ${usd(set)}.`);
    }
    for (const way of fourWeek(up.forSale)) {
      if (up.add && base && way.cents !== base.cents + up.add.fourWeekCents) {
        out.push(`${up.name}: the catalog sells "${way.planName}" at ${usd(way.cents)} every 4 weeks. ${sheet.standard.sizes[0].name} plus ${usd(up.add.fourWeekCents)} is ${usd(base.cents + up.add.fourWeekCents)}.`);
      }
    }
  }
  for (const row of sheet.standard.ways) {
    for (const way of row.cells.flat()) {
      if (way.interval === 'yearly' && way.off && Math.abs(way.off.percent - PREPAID_12MO_DISCOUNT_BPS / 100) > 0.5) {
        out.push(`"${way.planName}" is ${way.off.percent}% less than ${way.off.payments} payments ${way.off.against}. The enrollment code uses ${PREPAID_12MO_DISCOUNT_BPS / 100}% for a year paid up front.`);
      }
    }
  }
  for (const row of withFamily(rows)) {
    if (!row.onAccessList && bucketOf(row) !== 'extra' && bucketOf(row) !== 'mini_tigers') out.push(`"${row.name}" is for sale but is not on the class limits list, so the sheet cannot say how many classes a week it gives.`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading.
// ---------------------------------------------------------------------------

type Db = Pick<Sql, 'query'>;
const has = async (db: Db, table: string) => (await db.query(`select to_regclass($1) is not null as there`, ['public.' + table])).rows[0]?.there === true;
/** A part of the sheet that cannot be read leaves that part out. The rest still shows. */
async function soft<T>(read: () => Promise<T>, otherwise: T): Promise<T> {
  try { return await read(); } catch { return otherwise; }
}

async function plansForSale(db: Db, locationId: string): Promise<PlanRow[]> {
  const rows = (await db.query(
    `select p.id::text as id, p.name, p.program::text as program, p.interval::text as interval, p.amount_cents, c.plan_group, c.per_week, c.name_key is not null as listed
       from plans p left join class_access_plans c on c.name_key = public.class_name_key(p.name)
      where p.location_id = $1 and p.amount_cents > 0
        and (${ON_THE_LIST} or (p.active and p.interval::text = 'prepaid_term'))
      order by p.amount_cents, p.name, p.id`,
    [locationId],
  )).rows;
  return rows.map(row => ({
    id: String(row.id), name: String(row.name), program: String(row.program), interval: String(row.interval), amountCents: Number(row.amount_cents),
    group: (PLAN_GROUPS as readonly string[]).includes(row.plan_group) ? row.plan_group as PlanGroup : null,
    perWeek: row.per_week == null ? null : Number(row.per_week), onAccessList: row.listed === true,
  }));
}

/** Promotions on the upgrade fee that run today. The table and its switch come with migration 282; without them there are none. */
async function upgradePromos(db: Db, today: string): Promise<Array<Promo & { programs: string[] }>> {
  if (!await has(db, 'upgrade_promos')) return [];
  if ((await db.query(`select enabled from crm_feature_flags where key = 'upgrade_promos'`)).rows[0]?.enabled !== true) return [];
  const rows = (await db.query(
    `select name, programs, fee_off_cents, months_off, starts_on::text as starts_on, ends_on::text as ends_on from upgrade_promos
      where active and (starts_on is null or starts_on <= $1::date) and (ends_on is null or ends_on >= $1::date) order by ends_on nulls last, name`, [today])).rows;
  return rows.map(row => ({ name: String(row.name), programs: (row.programs || []).map(String), feeOffCents: Number(row.fee_off_cents) || 0, billsAtOldPrice: Number(row.months_off) || 0, from: row.starts_on || null, until: row.ends_on || null }));
}

async function cardFee(db: Db, locationId: string) {
  const fee = await loadMerchantFee(db as unknown as Queryable, merchantAccountFor(locationId).merchantLocationId);
  return { added: fee.passThrough, cardBps: fee.cardFeeBps, cardFixedCents: fee.cardFeeFixedCents, bankBps: fee.achFeeBps, bankFixedCents: fee.achFeeCents };
}

async function comingEvents(db: Db, locationId: string, today: string) {
  const rows = (await db.query(
    `select e.id::text as id, e.name, e.event_type, e.starts_on::text as starts_on, e.price_cents, e.member_price_cents, e.non_member_price_cents,
            (select t.rules from tournament_rules t where t.event_id = e.id and t.active) as rules
       from events e
      where e.event_type in ('belt_test', 'tournament') and e.starts_on >= $2::date and e.cancelled_at is null and e.published
        and (e.location_id = $1 or e.location_id is null)
      order by e.starts_on, e.name limit 12`, [locationId, today])).rows;
  const cents = (value: unknown) => (value == null ? null : Number(value));
  return rows.map(row => {
    const rules = row.rules && typeof row.rules === 'object' ? row.rules as { fee?: { name?: string; cents?: number } | null; paidTo?: string | null; groups?: Array<{ oneCents?: number }> } : null;
    const entries = (rules?.groups || []).map(group => Number(group.oneCents)).filter(one => Number.isInteger(one) && one > 0);
    return {
      id: String(row.id), name: String(row.name), kind: String(row.event_type), on: String(row.starts_on),
      cents: cents(row.member_price_cents) ?? cents(row.price_cents), otherCents: cents(row.non_member_price_cents),
      // A tournament with its own rules: the lowest entry, and its sign-up fee when LVLUP takes the money.
      entryFromCents: entries.length ? Math.min(...entries) : null,
      fee: rules?.fee?.cents && rules.paidTo !== 'host' && rules.paidTo !== 'ata' ? { name: String(rules.fee.name || 'Fee'), cents: Number(rules.fee.cents) } : null,
      hasRules: !!rules,
    };
  });
}

async function lvlupSheet(db: Db, locationId: string, today: string, money: boolean) {
  const rows = await plansForSale(db, locationId);
  const promos = await soft(() => upgradePromos(db, today), []);
  const rule = (await db.query(`select percent_off, starts_at_member from family_discount_rules where location_id = $1`, [locationId])).rows[0];
  const family = rule ? { percentOff: Number(rule.percent_off), fromMember: Number(rule.starts_at_member) || 3 } : null;
  const intro = await soft(() => introSetting(db as unknown as Queryable, locationId), { on: false, amountCents: 0 });
  const ata = presetRules('regional').fee;
  const checks = lvlupChecks(rows);
  const codePercent = FAMILY_DISCOUNT_PERCENT[locationId];
  if (family && codePercent != null && codePercent !== family.percentOff) checks.push(`Family discount: the school's rule is ${family.percentOff}% off. The billing code has ${codePercent}%.`);
  if (!family && codePercent != null) checks.push(`Family discount: this school has no rule saved. The billing code has ${codePercent}% off.`);
  checks.push(`Family discount: enrolling a whole family at once (family enrollment) takes ${SIBLING_SECOND_BPS / 100}% off the 2nd child and ${SIBLING_THIRD_PLUS_BPS / 100}% off the 3rd and later. The school's rule is ${family ? `${family.percentOff}% off from family member ${family.fromMember}` : 'not saved'}.`);
  return {
    ...lvlupMemberships(rows, promos),
    familyDiscount: family,
    introCredit: { name: INTRO_LABEL, on: intro.on, cents: intro.amountCents },
    cardFee: await soft(() => cardFee(db, locationId), null),
    events: await soft(() => comingEvents(db, locationId, today), []),
    ataFee: ata ? { name: ata.name, cents: ata.cents, kept: ata.keep, once: ata.per === 'sign_up' } : null,
    checks: money ? checks : [],
  };
}

// ---------------------------------------------------------------------------
// Go Ninja.
// ---------------------------------------------------------------------------

async function goNinjaSheet(db: Db, locationId: string, today: string, money: boolean) {
  const checks: string[] = [];
  const book = await loadPrices(db);
  const sessions = (await findSessions(db, `s.location_id = $1 and s.status = 'on' and d.last_day >= $2`, [locationId, today]));
  const settings = await soft(() => bookSettings(db, locationId), null);
  const programs = KINDS.map((kind: Kind) => {
    const mine = sessions.filter(session => session.kind === kind);
    const step = stepOn(book.steps(locationId, kind), today);
    // Dates with the same price are one line.
    const lines = new Map<string, { fullCents: number; todayCents: number; afterSchoolCents: number | null; names: string[]; from: string; to: string; count: number; ages: string }>();
    let unpriced = 0;
    for (const session of mine) {
      const price = priceOf(book, session, today, { inAfterSchool: false });
      if (!price) { unpriced += 1; continue; }
      const school = priceOf(book, session, today, { inAfterSchool: true });
      const ages = agesWords(agesOf(session));
      const afterSchoolCents = school && school.kind === 'after_school' ? school.cents : null;
      const key = kind === 'movement_academy' ? session.id : [price.listCents, price.cents, afterSchoolCents, ages].join('|');
      const line = lines.get(key) || { fullCents: price.listCents, todayCents: price.cents, afterSchoolCents, names: [], from: session.from, to: session.to, count: 0, ages };
      line.names.push(session.name); line.count += 1;
      line.from = session.from < line.from ? session.from : line.from; line.to = session.to > line.to ? session.to : line.to;
      lines.set(key, line);
    }
    return {
      kind, name: KIND_NAMES[kind], dates: mine.length, unpriced,
      early: step && kind !== 'movement_academy' ? { percentOff: step.percentOff, until: step.until, words: stepWords(step) } : null,
      lines: [...lines.values()].map(line => ({ ...line, names: line.names.slice(0, 3), when: line.from === line.to ? shortDay(line.from) : `${shortDay(line.from)} to ${shortDay(line.to)}` })),
    };
  });
  const setup = locationId === 'goninjaW' ? await soft(() => loadSetup(db), null) : null;
  const price = await soft(() => partyPrice(db, locationId), null);
  const party = await soft(() => partySettings(db, locationId), null);
  const codeParty = (PARTY_PRICE_CENTS as Record<string, number>)[locationId];
  if (price && codeParty != null && codeParty !== price.cents) checks.push(`Parties: the booking price is ${usd(price.cents)}. The older party pages have ${usd(codeParty)} in their code.`);
  if (!price) checks.push('Parties: no single active "Ninja Party" price is saved for this location, so the sheet shows none.');
  return {
    programs,
    refundDays: settings?.refundDays ?? null,
    afterSchool: setup ? {
      weeklyCents: setup.weeklyCents, lvlupMemberCents: priceFrom(setup, { lvlup: true, sibling: false }), siblingCents: priceFrom(setup, { lvlup: false, sibling: true }),
      bothCents: priceFrom(setup, { lvlup: true, sibling: true }), signupFeeCents: setup.signupFeeCents, spots: setup.spots, lastDay: setup.lastDay,
    } : null,
    party: price ? {
      cents: price.cents, minutes: PARTY_MINUTES, includedChildren: INCLUDED_CHILDREN, maxChildren: MAX_CHILDREN, extraChildCents: EXTRA_CHILD_CENTS,
      lateFeeCents: party?.lateFeeCents ?? null, lateDays: party?.lateDays ?? null, cancelFeeCents: party?.cancelFeeCents ?? null, fullRefundDays: party?.fullRefundDays ?? null,
    } : null,
    cardFee: await soft(() => cardFee(db, locationId), null),
    checks: money ? checks : [],
  };
}

// ---------------------------------------------------------------------------
// The answer.
// ---------------------------------------------------------------------------

export async function priceSheet(db: Sql, actor: Actor | null, search: URLSearchParams, today = chicagoToday()): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!await featureOn(db, 'price_sheet')) throw new CrmError(404, 'price_sheet_off', 'The price sheet is not turned on.');
  const locationId = String(search.get('locationId') || '').trim();
  const school = (await db.query(`select id, name, brand::text as brand from locations where id = $1`, [locationId])).rows[0];
  if (!school || !canSeeLocation(actor, locationId)) throw new CrmError(404, 'bad_location', 'Pick one of your schools.');
  const money = canSeeMoney(actor, locationId);
  const ninja = isGnLocation(locationId);
  return {
    status: 200,
    body: {
      locationId, school: String(school.name), side: ninja ? 'goninja' : 'lvlup', asOf: today,
      ...(ninja ? { goninja: await goNinjaSheet(db, locationId, today, money) } : { lvlup: await lvlupSheet(db, locationId, today, money) }),
    },
  };
}
