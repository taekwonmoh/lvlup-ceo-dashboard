/**
 * What a Go Ninja camp week, no-school day, or night costs, what families are told about it, and
 * the switches for booking on goninja.net.
 *
 * A date has the usual price of its program (gn_prices), or its own. The early price is a step in
 * gn_price_steps: it counts through its last day on the calendar in Wisconsin. "Today" always
 * comes from the caller, so one request never sees two days around midnight.
 */
import { createHash } from 'node:crypto';
import { CrmError } from './errors.ts';
import type { Db } from './gn-access.ts';
import type { Session } from './gn-sessions.ts';
import { KINDS, plusDays, type GnLocation, type Kind } from './gn-words.ts';
import { merchantAccountFor } from './billing.ts';
import { takesCards, type PartyEnv } from './party-times.ts';
import { clock, dayWords, dollars, PARTY_PHONE, PARTY_TEXT } from './party-words.ts';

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

/** Summer Camp is for ages 7 and up, as goninja.net says. The course is for ages 4 and up. */
export const MIN_AGE: Record<Kind, number> = { summer_week: 7, no_school_day: 4, parent_night_out: 4 };
export const MAX_AGE = 17;

const SWITCH: Record<Kind, string> = { summer_week: 'book_weeks_on', no_school_day: 'book_days_on', parent_night_out: 'book_nights_on' };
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

/** One child on one date. The lowest of the early and the After School price. A special price replaces both. */
export function priceOf(book: PriceBook, session: Priced, today: string, child: { inAfterSchool: boolean; special?: Special | null }): Price | null {
  const full = fullPrice(book, session);
  if (!full) return null;
  const listCents = full.cents;
  if (child.special) {
    const cents = child.special.cents ?? percentOf(listCents, child.special.percentOff!);
    return { listCents, cents, kind: 'special', percentOff: child.special.percentOff, words: child.special.percentOff ? `${child.special.percentOff}% off` : 'Special price', reason: child.special.reason };
  }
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

/** "Feb 28, 2027" */
const shortDay = (day: string) => dayWords(day).replace(/^\S+ /, '');
export const stepWords = (step: Step) => `${step.percentOff}% off through ${shortDay(step.until)}`;

/** "Fri Jan 29, 2027", or "Jun 14 to Jun 18, 2027". */
export function whenWords(session: Pick<Session, 'from' | 'to'>): string {
  if (session.from === session.to) return dayWords(session.from);
  const start = shortDay(session.from);
  return `${session.from.slice(0, 4) === session.to.slice(0, 4) ? start.replace(/, \d{4}$/, '') : start} to ${shortDay(session.to)}`;
}
export const placeWords = (session: Pick<Session, 'name' | 'from' | 'to'>) => `${session.name}, ${whenWords(session)}`;

export const refundWords = (days: number) =>
  `Take your child off ${days} or more days before the first day and you get everything back. After that there is no refund, but you can move to another date.`;

const daysApart = (from: string, to: string) => Math.round((Date.parse(to + 'T12:00:00Z') - Date.parse(from + 'T12:00:00Z')) / 86_400_000);
/** Whole calendar days in Wisconsin until the first day. Negative once it began. */
export const daysUntil = (session: Pick<Session, 'from'>, today: string) => daysApart(today, session.from);

export type OwedBack = { daysAhead: number; cents: number; all: boolean; words: string };
/** What goes back when a child is taken off today. `paidCents` has the card fee in it. */
export function owedBack(session: Pick<Session, 'from'>, today: string, refundDays: number, paid: { cents: number; wentBackCents: number; usedMove: boolean }, giveAll = false): OwedBack {
  const daysAhead = daysUntil(session, today);
  const inTime = daysAhead >= refundDays && !paid.usedMove;
  const left = Math.max(0, paid.cents - paid.wentBackCents);
  const cents = giveAll || inTime ? left : 0;
  const away = daysAhead < 0 ? 'It began already.' : daysAhead === 0 ? 'It starts today.' : `It starts in ${daysAhead === 1 ? '1 day' : `${daysAhead} days`}.`;
  const back = paid.wentBackCents ? ` ${dollars(paid.wentBackCents)} was already given back.` : '';
  const words = giveAll || inTime ? `${away}${back} ${left ? `${paid.wentBackCents ? 'The other ' : 'All of the '}${dollars(left)} goes back.` : 'Nothing more goes back.'}`
    : paid.usedMove ? `${away}${back} The family moved here less than ${refundDays} days before the first date, so there is no refund. They can move again.`
    : `${away}${back} That is less than ${refundDays} days, so there is no refund. The family can move to another date.`;
  return { daysAhead, cents, all: cents > 0, words };
}

/** What to know, from goninja.net. Times come from the date itself. */
export function goodToKnow(kind: Kind): string[] {
  const socks = 'Grip socks are required on the course. They are $6 on-site, credit card only.';
  if (kind === 'summer_week') {
    return ['Drop-off is from 7:45 to 8:30 AM.', 'Pack a nut-free lunch and a water bottle. We bring snacks.', 'Wear comfortable gym clothes and closed-toe shoes. Pack extra layers.', socks];
  }
  return kind === 'no_school_day' ? ['Pack a nut-free lunch and a water bottle.', 'Wear comfortable gym clothes.', socks] : ['Wear comfortable gym clothes.', socks];
}

/** "7:45 AM to 4:30 PM", or null while the times are not set. */
export const timeWords = (start: string | null, end: string | null): string | null => (start ? (end ? `${clock(start)} to ${clock(end)}` : `From ${clock(start)}`) : null);

// ---------------------------------------------------------------------------
// Switches.
// ---------------------------------------------------------------------------

export type BookSettings = { locationId: GnLocation; campsOn: boolean; on: Record<Kind, boolean>; refundDays: number; waiver: { version: string; text: string } | null };

export async function bookSettings(db: Db, locationId: string): Promise<BookSettings> {
  const row = (await db.query(`select * from gn_settings where location_id = $1`, [locationId])).rows[0];
  return {
    locationId: locationId as GnLocation, campsOn: row?.camps_on === true, on: Object.fromEntries(KINDS.map(kind => [kind, row?.[SWITCH[kind]] === true])) as Record<Kind, boolean>,
    refundDays: row?.refund_days == null ? 14 : Number(row.refund_days), waiver: row?.waiver_text ? { version: String(row.waiver_version), text: String(row.waiver_text) } : null,
  };
}

/** Dates of each program that are open on the website and have not begun. */
export async function openDates(db: Db, locationId: string, today: string): Promise<Record<Kind, number>> {
  const rows = (await db.query(
    `select s.kind, count(*)::int as n from gn_sessions s where s.location_id = $1 and s.status = 'on' and s.book_open
        and (select min(d.on_day) from gn_session_days d where d.session_id = s.id) > $2::date group by s.kind`, [locationId, today])).rows;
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
export async function programsOn(db: Db, env: PartyEnv | undefined, settings: BookSettings, today: string): Promise<Record<Kind, boolean>> {
  const none = Object.fromEntries(KINDS.map(kind => [kind, false])) as Record<Kind, boolean>;
  if (!KINDS.some(kind => settings.on[kind]) || await whyClosed(db, env, settings)) return none;
  const dates = await openDates(db, settings.locationId, today);
  return Object.fromEntries(KINDS.map(kind => [kind, settings.on[kind] && dates[kind] > 0])) as Record<Kind, boolean>;
}

export const bookingOff = () => new CampRefusal(409, 'booking_off', `Booking on the website is closed right now. Nothing was charged. Call ${PARTY_PHONE} or text ${PARTY_TEXT}.`);
/** A date families can still book on the website: it is open and starts tomorrow or later. */
export const onWebsite = (session: Session, today: string) => session.status === 'on' && session.bookOpen && session.from >= plusDays(today, 1);
