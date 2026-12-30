/**
 * What a Go Ninja camp week, no-school day, or night costs, what families are told about it, and
 * the switches for booking on goninja.net.
 *
 * A date has the usual price of its program (gn_prices), or its own. The early price is a step in
 * gn_price_steps: it counts through its last day on the calendar in Wisconsin. "Today" always
 * comes from the caller, so one request never sees two days around midnight.
 */
import { createHash } from 'node:crypto';
import { chicagoInstant, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import type { Db } from './gn-access.ts';
import type { Session } from './gn-sessions.ts';
import { isWeekly, KIND_NAMES, KINDS, placeWords, plusDays, shortDay, whenWords, type GnLocation, type Kind } from './gn-words.ts';
import { merchantAccountFor } from './billing.ts';
import { takesCards, type PartyEnv } from './party-times.ts';
import { clock, dayWords, dollars, PARTY_TEXT } from './party-words.ts';

/** A refusal whose answer also says which dates, children, or total it is about. */
export class CampRefusal extends CrmError {
  readonly more: Record<string, unknown>;
  constructor(status: number, code: string, message: string, more: Record<string, unknown> = {}) {
    super(status, code, message);
    this.more = more;
  }
}

/** Every date. A price from a later day replaces it for the dates on or after that day. */
export const ANY_DAY = '2000-01-01';
export const LOWEST_CENTS = 100;
export const HIGHEST_CENTS = 500_000;

/**
 * Summer Camp books from age 6 (owner, Dec 30, 2026). Families are told 7 and up. No School Day Camp
 * and Parent Night Out stay at 7. The website refuses a younger child and says to call or text. The
 * desk can always add one by hand: its pages only say that the child is younger, from age 6.
 * A Movement Academy class has its own ages (gn_sessions.min_age and max_age). The 4 here is only for a
 * class that has none yet.
 * A camp date with its own gn_sessions.min_age keeps that age. Empty uses the program age here.
 */
export const MIN_AGE: Record<Kind, number> = { summer_week: 6, no_school_day: 7, parent_night_out: 7, movement_academy: 4 };
/** What families are shown. Summer Camp stays "ages 7 and up" while the booking check is 6. */
export const DISPLAY_MIN_AGE: Record<Kind, number> = { summer_week: 7, no_school_day: 7, parent_night_out: 7, movement_academy: 4 };
export const MAX_AGE = 17;
/** The ages of one date on its first day: its own, or the youngest of its program and no oldest. */
export const agesOf = (session: Pick<Session, 'kind' | 'minAge' | 'maxAge'>): { min: number; max: number | null } => ({ min: session.minAge ?? MIN_AGE[session.kind], max: session.maxAge ?? null });
/** Ages in a family-facing refusal. Summer Camp never says 6, even when the real floor is 6. */
export const publicAgesOf = (session: Pick<Session, 'kind' | 'minAge' | 'maxAge'>): { min: number; max: number | null } => {
  const ages = agesOf(session);
  const shown = DISPLAY_MIN_AGE[session.kind];
  return { min: session.kind === 'summer_week' && ages.min < shown ? shown : ages.min, max: ages.max };
};
/** "ages 5 to 6", "ages 7 and up" */
export const agesWords = (ages: { min: number; max: number | null }): string => (ages.max == null ? `ages ${ages.min} and up` : ages.max === ages.min ? `age ${ages.min}` : `ages ${ages.min} to ${ages.max}`);

const SWITCH: Record<Kind, string> = { summer_week: 'book_weeks_on', no_school_day: 'book_days_on', parent_night_out: 'book_nights_on', movement_academy: 'book_academy_on' };
export const switchColumn = (kind: Kind) => SWITCH[kind];

// ---------------------------------------------------------------------------
// Prices.
// ---------------------------------------------------------------------------

export type UsualPrice = { from: string | null; cents: number; afterSchoolCents: number | null };
export type Step = { until: string; percentOff: number };
export type PriceBook = { usual: (locationId: string, kind: Kind) => UsualPrice[]; steps: (locationId: string, kind: Kind) => Step[] };

export async function loadPrices(db: Db): Promise<PriceBook> {
  const prices = (await db.query(`select location_id, kind, from_day::text as from_day, cents, after_school_cents from gn_prices order by from_day`)).rows;
  const steps = (await db.query(`select location_id, kind, until_day::text as until_day, percent_off from gn_price_steps order by until_day`)).rows;
  const of = (rows: Record<string, any>[], locationId: string, kind: Kind) => rows.filter(row => row.location_id === locationId && row.kind === kind);
  return {
    usual: (locationId, kind) => of(prices, locationId, kind).map(row => ({
      from: row.from_day === ANY_DAY ? null : String(row.from_day), cents: Number(row.cents), afterSchoolCents: row.after_school_cents == null ? null : Number(row.after_school_cents),
    })),
    steps: (locationId, kind) => of(steps, locationId, kind).map(row => ({ until: String(row.until_day), percentOff: Number(row.percent_off) })),
  };
}

/** What a price list looked like when somebody read it, so two people never overwrite each other. */
export const priceVersion = (book: PriceBook, locationId: string, kind: Kind): string =>
  createHash('sha256').update(JSON.stringify([book.usual(locationId, kind), book.steps(locationId, kind)])).digest('hex').slice(0, 16);

type Priced = Pick<Session, 'locationId' | 'kind' | 'from' | 'ownPriceCents' | 'ownAfterSchoolCents'>;
/** The full price of a date, or null when nobody set one. It is never guessed. */
export function fullPrice(book: PriceBook, session: Priced): { cents: number; afterSchoolCents: number | null } | null {
  const usual = book.usual(session.locationId, session.kind).filter(row => (row.from ?? ANY_DAY) <= session.from).at(-1);
  const cents = session.ownPriceCents ?? usual?.cents ?? null;
  return cents == null ? null : { cents, afterSchoolCents: session.ownAfterSchoolCents ?? usual?.afterSchoolCents ?? null };
}

/** The early price that counts today: the first step that has not ended. */
export const stepOn = (steps: Step[], today: string): Step | null => steps.find(step => step.until >= today) ?? null;

const percentOf = (cents: number, percentOff: number) => cents - Math.round((cents * percentOff) / 100);

export type PriceKind = 'full' | 'early' | 'after_school' | 'special';
export type Price = { listCents: number; cents: number; kind: PriceKind; percentOff: number | null; words: string | null; reason: string | null };
export type Special = { percentOff: number | null; cents: number | null; reason: string };

/**
 * One child on one date. The lowest of the early and the After School price. A special price replaces both.
 * A Movement Academy class has one price for everybody: no early price, no After School price, and
 * nothing off for a brother or sister. The desk can still give a special price.
 */
export function priceOf(book: PriceBook, session: Priced, today: string, child: { inAfterSchool: boolean; special?: Special | null }): Price | null {
  const full = fullPrice(book, session);
  if (!full) return null;
  const listCents = full.cents;
  if (child.special) {
    const cents = child.special.cents ?? percentOf(listCents, child.special.percentOff!);
    return { listCents, cents, kind: 'special', percentOff: child.special.percentOff, words: child.special.percentOff ? `${child.special.percentOff}% off` : 'Special price', reason: child.special.reason };
  }
  if (isWeekly(session.kind)) return { listCents, cents: listCents, kind: 'full', percentOff: null, words: null, reason: null };
  const step = stepOn(book.steps(session.locationId, session.kind), today);
  const early = step ? percentOf(listCents, step.percentOff) : null;
  if (child.inAfterSchool && full.afterSchoolCents != null && full.afterSchoolCents < Math.min(listCents, early ?? listCents)) {
    return { listCents, cents: full.afterSchoolCents, kind: 'after_school', percentOff: null, words: 'After School price', reason: null };
  }
  if (step && early != null && early < listCents) return { listCents, cents: early, kind: 'early', percentOff: step.percentOff, words: stepWords(step), reason: null };
  return { listCents, cents: listCents, kind: 'full', percentOff: null, words: null, reason: null };
}

// ---------------------------------------------------------------------------
// Words.
// ---------------------------------------------------------------------------

export const stepWords = (step: Step) => `${step.percentOff}% off through ${shortDay(step.until)}`;

const daysApart = (from: string, to: string) => Math.round((Date.parse(to + 'T12:00:00Z') - Date.parse(from + 'T12:00:00Z')) / 86_400_000);
/** Whole calendar days in Wisconsin until the first day. Negative once it began. */
export const daysUntil = (session: Pick<Session, 'from'>, today: string) => daysApart(today, session.from);

// ---------------------------------------------------------------------------
// What a family gets back. Every page and every save asks owedBack, and nothing else decides it.
// ---------------------------------------------------------------------------

/** A no-school day or a night: everything back until this many hours before it starts, then a free credit until it starts. */
export const CREDIT_HOURS = 24;
/**
 * A Movement Academy class: everything back until this many hours before the first class. After that
 * no refund and no credit. This number and the sentence in refundWords are the whole rule.
 */
export const CLASS_REFUND_HOURS = 24;
/** The two programs with free credits, by name. Summer Camp and Movement Academy never have one. */
export const hasCredits = (kind: Kind) => kind === 'no_school_day' || kind === 'parent_night_out';
/** Counted in hours until the start time, not in days until the first day. */
const countsHours = (kind: Kind) => hasCredits(kind) || isWeekly(kind);
/** How many hours before the start everything still goes back, for the programs that count hours. */
const hoursOf = (kind: Kind) => (isWeekly(kind) ? CLASS_REFUND_HOURS : CREDIT_HOURS);

/** The rule of one program, for the family, before it pays. */
export const refundWords = (kind: Kind, days: number): string => (hasCredits(kind)
  ? `Cancel ${CREDIT_HOURS} hours or more before the start time and you get everything back. After that, until it starts, there is no money back, but you get one free credit for a future date of the same program. Once it has started, there is no refund and no credit.`
  : isWeekly(kind) ? `Cancel ${CLASS_REFUND_HOURS} hours or more before the first class and you get everything back. After that there is no refund and no credit. If we cancel the class, you get everything back.`
  : `Take your child off ${days} or more days before the first day and you get everything back. After that there is no refund, but you can move to another date.`);
export type RefundRule = { kinds: Kind[]; name: string; words: string };
/** One line for each different rule of these programs: "Summer Camp", and "No School Day Camp and Parent Night Out". */
export function refundRules(kinds: Kind[], days: number): RefundRule[] {
  const rules: RefundRule[] = [];
  for (const kind of KINDS.filter(one => kinds.includes(one))) {
    const words = refundWords(kind, days), same = rules.find(rule => rule.words === words);
    if (same) { same.kinds.push(kind); same.name += ` and ${KIND_NAMES[kind]}`; } else rules.push({ kinds: [kind], name: KIND_NAMES[kind], words });
  }
  return rules;
}
/** The same in one text, for a page that has one place for it. */
export const refundText = (kinds: Kind[], days: number): string => { const rules = refundRules(kinds, days); return rules.length === 1 ? rules[0].words : rules.map(rule => `${rule.name}: ${rule.words}`).join(' '); };

export type RuleDate = Pick<Session, 'kind' | 'from' | 'days' | 'status'>;
/** When it starts, on the clock in Wisconsin. Without a start time it counts from the start of that day. */
export const startsAt = (session: Pick<Session, 'from' | 'days'>): Date => chicagoInstant(session.from, session.days[0]?.start || '00:00');

/** `how`: by card here, with a free credit, or in GymDesk or another way, where the CRM does not know the money. */
export type PaidFor = { how: 'card' | 'credit' | 'elsewhere'; cents: number; wentBackCents: number; usedMove: boolean;
  /** The money went back at the bank or in Authorize.net, and nobody said that the child still comes. */ ended?: boolean };
export type OwedBack = {
  daysAhead: number; cents: number; all: boolean;
  /** The family gets one free credit, or keeps the one it used. Never together with money. */
  credit: boolean;
  /** For staff. */
  words: string;
  /** For the family, on its private page. Empty when there is nothing to say. */
  family: string;
};
/** Hours until it starts, by the clock on the wall. */
const hoursUntil = (session: RuleDate, now: Date) => (startsAt(session).getTime() - now.getTime()) / 3_600_000;
/** Early enough for everything back. We canceled: always. A class that a child moved to too late has no refund either, like a camp week. */
export const inTime = (session: RuleDate, now: Date, refundDays: number, usedMove = false): boolean => session.status === 'canceled'
  || (hasCredits(session.kind) ? hoursUntil(session, now) >= CREDIT_HOURS
    : isWeekly(session.kind) ? hoursUntil(session, now) >= CLASS_REFUND_HOURS && !usedMove
    : daysUntil(session, chicagoToday(now)) >= refundDays && !usedMove);
/**
 * What a family gets when a child is taken off now: money, a free credit, or nothing. `cents` has the
 * card fee in it. `give` is what an owner or a manager chose instead of the rule: everything, or a credit.
 */
export function owedBack(session: RuleDate, now: Date, refundDays: number, paid: PaidFor, give: 'rule' | 'all' | 'credit' = 'rule'): OwedBack {
  const daysAhead = daysUntil(session, chicagoToday(now)), left = Math.max(0, paid.cents - paid.wentBackCents), hours = countsHours(session.kind), credits = hasCredits(session.kind);
  const until = hoursUntil(session, now), begun = hours ? until <= 0 : daysAhead < 0;
  const early = inTime(session, now, refundDays, paid.usedMove);
  const back = paid.wentBackCents ? ` ${dollars(paid.wentBackCents)} was already given back.` : '';
  const noTime = hours && !session.days[0]?.start && daysAhead >= 0 && session.status !== 'canceled' ? ' No start time is set, so it counts from the start of that day.' : '';
  const away = session.status === 'canceled' ? 'We canceled this date.' : begun ? 'It began already.'
    : hours && until < 48 ? `It starts in ${until < 1 ? 'less than 1 hour' : Math.floor(until) === 1 ? '1 hour' : `${Math.floor(until)} hours`}.`
    : daysAhead === 0 ? 'It starts today.' : `It starts in ${daysAhead === 1 ? '1 day' : `${daysAhead} days`}.`;
  const start = `${away}${noTime}${back}`, another = `another ${KIND_NAMES[session.kind]} date`;
  const answer = (cents: number, credit: boolean, words: string, family: string): OwedBack => ({ daysAhead, cents, all: cents > 0, credit, words: `${start} ${words}`, family });
  const late = `That is less than ${hoursOf(session.kind)} hours, so`;
  if (paid.how === 'credit') {
    return give !== 'rule' || early ? answer(0, true, `The free credit comes back, for ${another}.`, `This spot was booked with a free credit. Text us ${CREDIT_HOURS} hours or more before it starts and you keep the credit.`)
      : answer(0, false, begun ? 'The free credit is used.' : `${late} the free credit is used.`, '');
  }
  const elsewhere = paid.how === 'elsewhere';
  if (give === 'all' || (give === 'rule' && early)) {
    return elsewhere ? answer(0, false, 'The family gets the money back. It was not paid here, so give it back where it was paid.', '')
      : answer(left, false, left ? `${paid.wentBackCents ? 'The other ' : 'All of the '}${dollars(left)} goes back.` : 'Nothing more goes back.', left ? 'If you take this off now, you get all of it back.' : '');
  }
  if (credits) {
    const some = elsewhere || (left > 0 && !paid.ended);
    if (some && (give === 'credit' || !begun)) {
      return answer(0, true, `${give === 'credit' ? 'No' : `${late} no`} money goes back. The family gets one free credit for ${another}.`, 'It is too late for money back. Text us before it starts and you get one free credit for another date.');
    }
    return answer(0, false, some ? 'No money goes back, and there is no credit.' : 'Nothing more goes back.', '');
  }
  if (isWeekly(session.kind)) {
    // A weekly class: after the 24 hours there is nothing, and no credit. Only an owner or a manager gives everything back.
    if (paid.usedMove && !begun && until >= CLASS_REFUND_HOURS) return answer(0, false, `The family moved here less than ${CLASS_REFUND_HOURS} hours before the first class they paid for, so there is no refund and no credit.`, 'It is too late for money back.');
    return answer(0, false, begun ? 'There is no refund and no credit.' : `${late} there is no refund and no credit.`, begun ? '' : 'It is too late for money back.');
  }
  if (elsewhere) return answer(0, false, `That is less than ${refundDays} days, so there is no refund. The family can move to another date.`, '');
  const move = begun ? '' : 'It is too late for money back. You can still move to another date.';
  return paid.usedMove ? answer(0, false, `The family moved here less than ${refundDays} days before the first date, so there is no refund. They can move again.`, move)
    : answer(0, false, `That is less than ${refundDays} days, so there is no refund. The family can move to another date.`, move);
}

/** What to know, from goninja.net. Times come from the date itself. */
export function goodToKnow(kind: Kind): string[] {
  const socks = 'Grip socks are required on the course. They are $6 on-site, credit card only.';
  if (kind === 'summer_week') {
    return ['Drop-off is from 7:45 to 8:30 AM.', 'Pack a nut-free lunch and a water bottle. We bring snacks.', 'Wear comfortable gym clothes and closed-toe shoes. Pack extra layers.', socks];
  }
  if (kind === 'movement_academy') return ['The class meets once a week, on the days listed.', 'Wear comfortable gym clothes.', socks];
  return kind === 'no_school_day' ? ['Pack a nut-free lunch and a water bottle.', 'Wear comfortable gym clothes.', socks] : ['Wear comfortable gym clothes.', socks];
}

/** "7:45 AM to 4:30 PM", or null while the times are not set. */
export const timeWords = (start: string | null, end: string | null): string | null => (start ? (end ? `${clock(start)} to ${clock(end)}` : `From ${clock(start)}`) : null);

// ---------------------------------------------------------------------------
// Switches.
// ---------------------------------------------------------------------------

export type BookSettings = { locationId: GnLocation; campsOn: boolean; on: Record<Kind, boolean>; refundDays: number; waiver: { version: string; text: string } | null;
  /** The booking email (gn-book-email.ts). Null: migration 225 did not run here, so there is no switch yet. */ bookEmail: boolean | null };

export async function bookSettings(db: Db, locationId: string): Promise<BookSettings> {
  const row = (await db.query(`select * from gn_settings where location_id = $1`, [locationId])).rows[0];
  return {
    locationId: locationId as GnLocation, campsOn: row?.camps_on === true, on: Object.fromEntries(KINDS.map(kind => [kind, row?.[SWITCH[kind]] === true])) as Record<Kind, boolean>,
    refundDays: row?.refund_days == null ? 14 : Number(row.refund_days), waiver: row?.waiver_text ? { version: String(row.waiver_version), text: String(row.waiver_text) } : null,
    bookEmail: typeof row?.book_email_on === 'boolean' ? row.book_email_on : null,
  };
}

/**
 * Dates of each program that are open on the website and can still be booked there. A camp or a
 * night: until the end of the day before. A Movement Academy class: until its first class starts.
 */
export async function openDates(db: Db, locationId: string, today: string, now: Date): Promise<Record<Kind, number>> {
  const rows = (await db.query(
    `select s.kind, count(*)::int as n from gn_sessions s
       join lateral (select d.on_day, d.start_time from gn_session_days d where d.session_id = s.id order by d.on_day limit 1) f on true
      where s.location_id = $1 and s.status = 'on' and s.book_open
        and (f.on_day > $2::date or (s.kind = any($3::text[]) and ((f.on_day + coalesce(f.start_time, '00:00'::time)) at time zone 'America/Chicago') > $4::timestamptz))
      group by s.kind`, [locationId, today, KINDS.filter(isWeekly), now])).rows;
  return Object.fromEntries(KINDS.map(kind => [kind, Number(rows.find(row => row.kind === kind)?.n ?? 0)])) as Record<Kind, number>;
}

/** Why families cannot book here at all, whatever the switches say. Null when they can. */
export async function whyClosed(db: Db, env: PartyEnv | undefined, settings: BookSettings): Promise<{ code: string; message: string } | null> {
  const side = (await db.query(`select 1 from crm_sides where open_to <> 'off'`)).rows[0];
  if (!side || !settings.campsOn) return { code: 'camps_off', message: 'Camps are not turned on for staff at this location yet. Turn that on first.' };
  const paused = (await db.query(`select 1 from merchant_accounts where location_id = $1 and billing_paused`, [merchantAccountFor(settings.locationId).merchantLocationId])).rows[0];
  if (paused || !takesCards(env, settings.locationId)) return { code: 'no_card_account', message: 'This location cannot take cards online right now. Its own card account has to be connected, and payments must not be paused.' };
  return null;
}

/** The programs families can book on the website, now. */
export async function programsOn(db: Db, env: PartyEnv | undefined, settings: BookSettings, today: string, now: Date): Promise<Record<Kind, boolean>> {
  const none = Object.fromEntries(KINDS.map(kind => [kind, false])) as Record<Kind, boolean>;
  if (!KINDS.some(kind => settings.on[kind]) || await whyClosed(db, env, settings)) return none;
  const dates = await openDates(db, settings.locationId, today, now);
  return Object.fromEntries(KINDS.map(kind => [kind, settings.on[kind] && dates[kind] > 0])) as Record<Kind, boolean>;
}

export const bookingOff = () => new CampRefusal(409, 'booking_off', `Booking on the website is closed right now. Nothing was charged. Text us at ${PARTY_TEXT}.`);
/**
 * Whether the website can still take a booking for this date, by the clock in Wisconsin. A camp or a
 * night closes at the end of the day before its first day. A Movement Academy class closes when its
 * first class starts (owner, Dec 29, 2026): without a start time, at the start of that day. Nobody
 * joins a running class online, the desk adds that child. openDates above asks the same in SQL.
 */
export const stillBooks = (session: Pick<Session, 'kind' | 'from' | 'days'>, today: string, now: Date): boolean =>
  (isWeekly(session.kind) ? startsAt(session).getTime() > now.getTime() : session.from >= plusDays(today, 1));
/** A date families can book on the website now: it is on, open, and stillBooks. */
export const onWebsite = (session: Session, today: string, now: Date) => session.status === 'on' && session.bookOpen && stillBooks(session, today, now);
