/**
 * After School in Waunakee: how many children fit, adding a student, the waitlist, and leaving.
 *
 *   PUT  /v1/goninja/after-school                 the number of spots, dates, the signup fee, switches
 *   POST /v1/goninja/after-school/quote           what a child would pay, and when. Saves nothing
 *   POST /v1/goninja/after-school/students        add a student, or finish a sign-up from the website
 *   GET  /v1/goninja/after-school/waitlist        POST puts a family in line
 *   POST /v1/goninja/after-school/:requestId      change, offer, take_back, remove
 *   POST /v1/goninja/after-school/leave           the last day of one student
 *
 * A spot is taken from a first day to a last day. A student who starts later has one, and so has an
 * offer that has not run out and a sign-up that is not finished. Everything that takes a spot locks
 * the one row of gn_after_school first, then counts, then writes, so two people never both get the
 * last one. No other server is called while that row is locked.
 *
 * Nothing here charges. A new student gets a weekly bill the daily run collects, and the signup fee is
 * a one-time price on the first one. No plan, bill, or membership of another student is changed.
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterSchoolStays, afterSchoolStudents, campDays, oneForEach, type AfterSchoolStay, type AfterSchoolStudent } from './after-school.ts';
import { copyWords, emailFamily, joinLink, offerWords, waitWords, yearDay, type EmailState, type OfferWords } from './after-school-email.ts';
import { isGoNinjaAfterschool, LVLUP_MARTIAL_ARTS_SCHOOLS, merchantAccountFor } from './billing.ts';
import { cadenceOf, feeCentsFor, methodForFamily, paysInPerson, scheduledCents } from './billing-plan.ts';
import { BACK_IN, endMembership, ensureBillingSchedule, FIRST_WEEK, ownMemberships } from './billing-schedule.ts';
import { matchHousehold, saveStudent } from './enroll-household.ts';
import {
  audit, GnRefusal, isDesk, isManager, needAfterSchool, needDesk, needManager, needOwner, notFound, notOn, readKey, readPhone, readText, refuse, refuseCards, staffNames, versionSql, type Answer, type Ctx, type Db,
} from './gn-access.ts';
import { keepAnswers, readCare, studentAllergies, type Care } from './gn-answers.ts';
import { kidOfStudent, loadKids } from './gn-kids.ts';
import { bookSettings } from './gn-prices.ts';
import { forgetCare, keepOrHold } from './gn-told.ts';
import { AFTER_SCHOOL_AT, ageOn, isDay, maybeOneName, nameWords, plusDays, sameName, shortDay, tidy, weekdayOf } from './gn-words.ts';
import { partyCardForm, takesCards } from './party-times.ts';
import { dollars } from './party-words.ts';
import { clearFamilyDefault, storeVaultedProfile } from './payment-link.ts';
import { loadMerchantFee, savedMethodLabel } from './pos-method.ts';
import { isUuid, withTx, type Sql } from './query.ts';
import { scheduleMemberCancelIn } from './scheduled-cancel.ts';
import { isOwnerActor } from './staff-access.ts';
import { loadSplits } from './split-terms.ts';

const PLACE = AFTER_SCHOOL_AT;
export const MERCHANT = merchantAccountFor(PLACE).merchantLocationId;
/** Staff may write down a child who began up to this many days ago. */
const DAYS_BACK = 30;
/** A card is saved in seconds. The spot is held this long for it, and then it is free again. */
export const JOIN_MINUTES = 10;

// ---------------------------------------------------------------------------
// The one row of settings.
// ---------------------------------------------------------------------------

export type Switches = { staff: boolean; wait: boolean; join: boolean; email: boolean };
export type Setup = {
  version: string; spots: number; lastDay: string; weeklyCents: number; lvlupOffCents: number; siblingOffCents: number; signupFeeCents: number; billWeekday: number; offerHours: number; on: Switches;
};

/** Null before migration 257: then everything is as it was. */
export async function loadSetup(db: Db, lock = false): Promise<Setup | null> {
  if (!(await db.query(`select to_regclass('public.gn_after_school') is not null as there`)).rows[0]?.there) return null;
  const row = (await db.query(`select s.*, s.last_day::text as last_day, ${versionSql('s.updated_at')} as version from gn_after_school s where s.location_id = $1${lock ? ' for update' : ''}`, [PLACE])).rows[0];
  return row ? {
    version: String(row.version), spots: Number(row.spots), lastDay: String(row.last_day), weeklyCents: Number(row.weekly_cents), lvlupOffCents: Number(row.lvlup_off_cents), siblingOffCents: Number(row.sibling_off_cents),
    signupFeeCents: Number(row.signup_fee_cents), billWeekday: Number(row.bill_weekday), offerHours: Number(row.offer_hours), on: { staff: row.staff_on, wait: row.wait_on, join: row.join_on, email: row.email_on },
  } : null;
}

/** The setup when staff use it. The website and every staff path but the switches need this. */
async function needOn(db: Db): Promise<Setup> {
  const setup = await loadSetup(db);
  if (!setup?.on.staff) throw notOn();
  return setup;
}

/**
 * Locks the row everybody who takes a spot waits for. A website sign-up whose card was never saved in
 * time is taken off the list here too: it had no offer to fall back to.
 */
export async function lockSpots(client: Sql, now: Date): Promise<Setup> {
  const setup = await loadSetup(client, true);
  if (!setup?.on.staff) throw notOn();
  await client.query(
    `update gn_after_school_requests set status = 'removed', removed_at = $1, removed_by = 'Online', removed_why = 'The card was not saved', care = null, code = null, ends_on = null, updated_by = 'Online', updated_at = clock_timestamp()
      where location_id = $2 and status = 'joining' and join_until <= $1 and offer_until is null`, [now, PLACE]);
  return setup;
}

// ---------------------------------------------------------------------------
// Days and money.
// ---------------------------------------------------------------------------

/** The first bill day on or after a day. */
export const billDayFrom = (day: string, weekday: number): string => plusDays(day, (weekday - weekdayOf(day) + 7) % 7);
/** The last bill day on or before the last day. */
export const lastBillDay = (lastDay: string, weekday: number): string => plusDays(lastDay, -((weekdayOf(lastDay) - weekday + 7) % 7));
export const isSchoolWeekday = (day: string): boolean => weekdayOf(day) >= 1 && weekdayOf(day) <= 5;
export const later = (a: string, b: string): string => (a > b ? a : b);

/**
 * The school days a child can begin on, with a payment left before the last one. A camp day in
 * Waunakee has no After School. A school break without a camp is not known to the CRM.
 */
export async function startDays(db: Db, setup: Setup, from: string, to: string): Promise<string[]> {
  const end = to < setup.lastDay ? to : setup.lastDay, camps = await campDays(db, from, end), last = lastBillDay(setup.lastDay, setup.billWeekday), days: string[] = [];
  for (let day = from; day <= end; day = plusDays(day, 1)) if (isSchoolWeekday(day) && !camps.has(day) && billDayFrom(day, setup.billWeekday) <= last) days.push(day);
  return days;
}
/** What the family agreed to on the website holds: a school year that got longer since does not make their payments longer. */
export const agreedSetup = (setup: Setup, row: Request | null | undefined): Setup =>
  (row && ['joining', 'joined', 'enrolled'].includes(row.status) && row.ends_on && row.ends_on < setup.lastDay ? { ...setup, lastDay: row.ends_on } : setup);

export const priceFrom = (setup: Setup, off: { lvlup: boolean; sibling: boolean }): number => setup.weeklyCents - (off.lvlup ? setup.lvlupOffCents : 0) - (off.sibling ? setup.siblingOffCents : 0);

type Money = { cardFeeCents: (cents: number) => number; feeWords: string; hasFee: boolean };
export async function cardMoney(db: Db): Promise<Money> {
  const fee = await loadMerchantFee(db as Sql, MERCHANT);
  const percent = fee.passThrough ? fee.cardFeeBps / 100 : 0, fixed = fee.passThrough ? fee.cardFeeFixedCents ?? 0 : 0;
  const words = [percent ? `${percent}%` : '', fixed ? dollars(fixed) : ''].filter(Boolean).join(' and ');
  return { cardFeeCents: cents => feeCentsFor(cents, 'card', fee), feeWords: words ? `plus a ${words} card fee` : '', hasFee: !!words };
}

// ---------------------------------------------------------------------------
// Counting.
// ---------------------------------------------------------------------------

type Stay = { from: string | null; to: string | null };

/**
 * The most children here on one day, on `from` or later. A student who leaves on Friday and one who
 * starts on Monday after take one spot, not two. `to`: only up to this day.
 */
export function mostAtOnce(stays: Stay[], from: string, to?: string): number {
  const days = [from, ...stays.flatMap(stay => (stay.from && stay.from > from && !(to && stay.from > to) ? [stay.from] : []))];
  return Math.max(...days.map(day => stays.filter(stay => (!stay.from || stay.from <= day) && (!stay.to || stay.to >= day)).length));
}

/** The stays of all children. A child who leaves and comes back has two, and is one child on a day when both go on. */
export function staysOf(list: Array<Pick<AfterSchoolStay, 'memberId' | 'startsOn' | 'lastDay'>>): Stay[] {
  const byChild = new Map<string, Stay[]>();
  for (const { memberId, startsOn: from, lastDay: to } of [...list].sort((a, b) => (a.startsOn ?? '').localeCompare(b.startsOn ?? ''))) {
    const mine = byChild.get(memberId) ?? [], last = mine.at(-1);
    if (last && (!last.to || !from || from <= last.to)) last.to = !last.to || !to ? null : later(last.to, to);
    else mine.push({ from, to });
    byChild.set(memberId, mine);
  }
  return [...byChild.values()].flat();
}

/** A sign-up or an offer that holds a spot at this moment. */
const HOLDS = `(r.status = 'joined' or (r.status in ('offered', 'joining') and r.offer_until > $2) or (r.status = 'joining' and r.join_until > $2))`;

export async function staysFrom(db: Db, setup: Setup, input: { day: string; now: Date; except?: string | null }): Promise<{ students: AfterSchoolStudent[]; stays: Stay[]; held: number }> {
  const all = await afterSchoolStays(db, input.day);
  const held = (await db.query(
    `select case when r.status in ('offered', 'joining') then coalesce(r.offer_starts_on, r.starts_on) else r.starts_on end::text as starts_on, r.ends_on::text as ends_on from gn_after_school_requests r where r.location_id = $1 and ${HOLDS} and ($3::uuid is null or r.id <> $3)`, [PLACE, input.now, input.except ?? null])).rows;
  return {
    students: oneForEach(all), held: held.length,
    stays: [...staysOf(all), ...held.map(row => ({ from: row.starts_on ?? null, to: row.ends_on ?? setup.lastDay }))],
  };
}

export const taken = async (db: Db, setup: Setup, startsOn: string, now: Date, except?: string | null, to?: string): Promise<number> => mostAtOnce((await staysFrom(db, setup, { day: startsOn, now, except })).stays, startsOn, to);
/** Families on the waitlist, or only those who asked before one of them. */
export const waitingCount = async (db: Db, before?: Request | null): Promise<number> => Number((await db.query(
  `select count(*)::int as n from gn_after_school_requests where location_id = $1 and status = 'waiting' and ($2::uuid is null or (asked_at, id) < (select asked_at, id from gn_after_school_requests where id = $2))`, [PLACE, before?.id ?? null])).rows[0].n);
const askedWords = (count: number) => (count === 1 ? '1 family asked' : `${count} families asked`);

export const spotWords = (count: number, limit: number): string => (count > limit ? `${count} of ${limit}. Nobody is removed. Sign-up is closed.` : count === limit ? 'Full.' : limit - count === 1 ? '1 spot is open.' : `${limit - count} spots are open.`);

/** Only with the row of settings locked. Everybody goes through here, staff and the website. */
async function takeSpot(client: Sql, ctx: Ctx, setup: Setup, startsOn: string, except?: string | null): Promise<void> {
  const count = await taken(client, setup, startsOn, ctx.now, except);
  if (count < setup.spots) return;
  throw new GnRefusal(409, 'full', `After School is full from ${shortDay(startsOn)}. ${isManager(ctx.actor) ? 'Raise the number of spots first, or put the child on the waitlist.' : 'Put the child on the waitlist, or ask a manager to raise the number of spots.'} Nothing was saved.`,
    async db => ({ spots: await spotsView(db, setup, ctx) }));
}

export async function spotsView(db: Db, setup: Setup, ctx: Pick<Ctx, 'today' | 'now'>): Promise<Record<string, unknown>> {
  const { today, now } = ctx, { students, stays, held } = await staysFrom(db, setup, { day: today, now }), count = mostAtOnce(stays, today);
  // A child who is back after the last day is not leaving.
  const going = students.filter(one => one.lastDay && one.lastDay < setup.lastDay && !one.backOn);
  const names = new Map((await db.query(`select id::text as id, first_name, last_name from members where id = any($1::uuid[])`, [going.map(one => one.memberId)])).rows.map(row => [String(row.id), row]));
  const rows = (await loadRequests(db, `r.status in ('waiting', 'offered', 'joining', 'joined')`, [])).map(row => ({ row, state: stateOf(row, now) }));
  const line = rows.filter(one => one.state === 'waiting'), first = line[0]?.row;
  return {
    limit: setup.spots, taken: count, free: Math.max(0, setup.spots - count), words: spotWords(count, setup.spots),
    students: students.filter(one => !one.startsOn || one.startsOn <= today).length, startLater: students.filter(one => one.startsOn && one.startsOn > today).length, held,
    leaving: going.map(one => ({ memberId: one.memberId, first: names.get(one.memberId)?.first_name ?? '', last: names.get(one.memberId)?.last_name ?? '', lastDay: one.lastDay })).sort((a, b) => String(a.lastDay).localeCompare(String(b.lastDay))),
    waiting: line.length, toFinish: rows.filter(one => one.state === 'joined').length, finishNow: rows.filter(one => one.state === 'joined' && one.row.first_bill_on <= plusDays(today, 1)).length, offers: rows.filter(one => one.state === 'offered').length, ranOut: rows.filter(one => one.state === 'ran_out').length,
    firstInLine: first ? { id: first.id, first: first.child_first, last: first.child_last, grade: first.grade, wantsOn: first.wants_on } : null,
  };
}

// ---------------------------------------------------------------------------
// The switches and the numbers.
// ---------------------------------------------------------------------------

/** What is missing before families can sign up online. `ask`: ask the card company too, not only the settings. */
async function joinNeeds(ctx: Ctx, ask: boolean): Promise<Array<'card_account' | 'waiver'>> {
  const cards = ask ? (await partyCardForm(ctx.pool, ctx.env, PLACE, ctx.deps.fetch)).ready
    : takesCards(ctx.env, PLACE) && !(await ctx.pool.query(`select 1 from merchant_accounts where location_id = $1 and billing_paused`, [MERCHANT])).rows[0];
  return [...(cards ? [] : ['card_account' as const]), ...((await bookSettings(ctx.pool, PLACE)).waiver ? [] : ['waiver' as const])];
}
const settingsView = async (ctx: Ctx, setup: Setup, needs?: string[]) => ({ ...setup, joinNeeds: needs ?? await joinNeeds(ctx, false) });

/** What the After School list says about spots. Null parts leave the page as it was. */
export async function listExtras(ctx: Ctx): Promise<{ spots?: unknown; settings?: unknown; may?: Record<string, boolean> }> {
  const setup = await loadSetup(ctx.pool);
  if (!setup) return {};
  const { actor } = ctx, owner = isOwnerActor(actor);
  if (!setup.on.staff) return owner ? { spots: null, settings: await settingsView(ctx, setup), may: { add: false, price: false, settings: false, switches: true } } : {};
  return {
    spots: await spotsView(ctx.pool, setup, ctx), ...(isManager(actor) ? { settings: await settingsView(ctx, setup) } : {}),
    may: { add: isDesk(actor), price: isManager(actor), settings: isManager(actor), switches: owner },
  };
}

const NEEDS_WORDS = { card_account: 'Go Ninja Waunakee cannot take cards online right now', waiver: 'the Go Ninja waiver is not saved yet' };
const whole = (value: unknown, least: number, most: number): number | null => (typeof value === 'number' && Number.isInteger(value) && value >= least && value <= most ? value : null);

export async function saveSetup(ctx: Ctx): Promise<Answer> {
  const { pool, actor, body } = ctx;
  needAfterSchool(ctx, PLACE);
  refuseCards(body);
  const now = await loadSetup(pool);
  if (!now || (!now.on.staff && !isOwnerActor(actor))) throw notOn();
  needManager(actor, 'change After School settings');
  const asked = body.on && typeof body.on === 'object' && !Array.isArray(body.on) ? body.on as Record<string, unknown> : {};
  const on = { ...now.on };
  for (const key of ['staff', 'wait', 'join', 'email'] as const) {
    if (asked[key] === undefined) continue;
    if (typeof asked[key] !== 'boolean') throw refuse(400, 'bad_switch', 'Choose on or off. Nothing was saved.');
    on[key] = asked[key] as boolean;
  }
  if (Object.keys(asked).length) needOwner(actor, 'turn a part of After School on or off');
  // With the staff side off, nothing else can be on.
  if (!on.staff) {
    if ((asked.wait || asked.join || asked.email) && asked.staff !== false) throw refuse(409, 'staff_first', 'Turn on spots and the waitlist for staff first. Nothing was saved.');
    on.wait = on.join = on.email = false;
  }
  const set: Record<string, unknown> = {};
  if (body.spots !== undefined) {
    set.spots = whole(body.spots, 1, 200);
    if (set.spots === null) throw refuse(400, 'bad_spots', 'Type a number of spots from 1 to 200. Nothing was saved.');
  }
  if (body.lastDay !== undefined) {
    if (!isDay(body.lastDay) || String(body.lastDay) <= ctx.today || String(body.lastDay) > plusDays(ctx.today, 550)) throw refuse(400, 'bad_date', 'Choose a last day after today. Nothing was saved.');
    set.last_day = body.lastDay;
  }
  if (body.signupFeeCents !== undefined) {
    set.signup_fee_cents = whole(body.signupFeeCents, 0, 100_000);
    if (set.signup_fee_cents === null) throw refuse(400, 'bad_fee', 'Type a signup fee from $0 to $1,000. Nothing was saved.');
  }
  if (body.offerHours !== undefined) {
    set.offer_hours = whole(body.offerHours, 1, 336);
    if (set.offer_hours === null) throw refuse(400, 'bad_hours', 'Type how many hours a spot is held, from 1 to 336. Nothing was saved.');
  }
  let needs: string[] | undefined;
  if (on.join && !now.on.join) {
    // Asked before the row is locked, because this can ask the card company.
    needs = await joinNeeds(ctx, true);
    if (needs.length) {
      const missing = needs;
      throw new GnRefusal(409, 'join_not_ready', `Online sign-up was not turned on: ${missing.map(one => NEEDS_WORDS[one as keyof typeof NEEDS_WORDS]).join(', and ')}. Nothing was saved.`, async () => ({ joinNeeds: missing }));
    }
  }
  const columns = { ...set, staff_on: on.staff, wait_on: on.wait, join_on: on.join, email_on: on.email };
  const setup = await withTx(pool, async client => {
    const was = (await loadSetup(client, true))!;
    if (body.version !== was.version) throw new GnRefusal(409, 'changed', 'Somebody changed these settings since you opened them. They are up to date now. Nothing of yours was saved.', async db => ({ settings: await settingsView(ctx, (await loadSetup(db))!) }));
    const names = Object.keys(columns);
    await client.query(`update gn_after_school set ${names.map((name, i) => `${name} = $${i + 3}`).join(', ')}, updated_by = $2, updated_at = clock_timestamp() where location_id = $1`, [PLACE, actor.email, ...Object.values(columns)]);
    const next = (await loadSetup(client))!;
    const said = [
      was.spots !== next.spots ? `spots ${was.spots} to ${next.spots}` : '', was.lastDay !== next.lastDay ? `last day for new students ${was.lastDay} to ${next.lastDay}` : '',
      was.signupFeeCents !== next.signupFeeCents ? `signup fee ${dollars(was.signupFeeCents)} to ${dollars(next.signupFeeCents)}` : '', was.offerHours !== next.offerHours ? `a spot is held ${next.offerHours} hours` : '',
      ...(['staff', 'wait', 'join', 'email'] as const).filter(key => was.on[key] !== next.on[key]).map(key => `${{ staff: 'staff side', wait: 'waitlist on the website', join: 'online sign-up', email: 'emails to families' }[key]} ${next.on[key] ? 'on' : 'off'}`),
    ].filter(Boolean);
    if (said.length) await audit(client, { by: actor.email, action: 'gn_after_school_settings', entity: 'gn_after_school', id: null, locationId: PLACE, text: `After School: ${said.join(', ')}.` });
    return next;
  });
  return { status: 200, body: { settings: await settingsView(ctx, setup), spots: setup.on.staff ? await spotsView(pool, setup, ctx) : null } };
}

// ---------------------------------------------------------------------------
// Reading what was typed.
// ---------------------------------------------------------------------------

export type Child = { first: string; last: string; birthDate: string };
export type Parent = { name: string; email: string; phone: string };
type Body = Record<string, unknown>;
const part = (value: unknown): Body => (value && typeof value === 'object' && !Array.isArray(value) ? value as Body : {});

function readName(value: unknown, label: string): string {
  const name = tidy(value);
  if (!name || name.length > 40 || /[@<>]|\d{4}/.test(name)) throw refuse(400, 'bad_name', `Type ${label}. Nothing was saved.`);
  return name;
}
export function readChild(value: unknown, today: string): Child {
  const child = part(value), first = readName(child.first, 'the child’s first name'), last = readName(child.last, 'the child’s last name');
  const birthDate = child.birthDate, age = isDay(birthDate) && birthDate <= today ? ageOn(birthDate, today) : null;
  if (age === null || age < 4 || age > 17) throw refuse(400, 'bad_birth_date', `Check the birth date of ${first}. Nothing was saved.`);
  return { first, last, birthDate: birthDate as string };
}
/** `email`: a new family needs one, because their record is made with it. */
export function readParent(value: unknown, need: 'email' | 'one' | 'none'): Parent {
  const parent = part(value), name = tidy(parent.name), email = tidy(parent.email).toLowerCase(), phone = readPhone(parent.phone, 'The parent’s phone number') ?? '';
  if (need !== 'none' && (name.length < 2 || name.length > 80 || /[@<>]|\d{4}/.test(name))) throw refuse(400, 'bad_name', 'Type the parent’s name. Nothing was saved.');
  if (email && !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) throw refuse(400, 'bad_email', 'Check the parent’s email. Nothing was saved.');
  if (need === 'email' && !email) throw refuse(400, 'bad_email', 'Type the parent’s email. A new family needs one. Nothing was saved.');
  if (need === 'one' && !email && !phone) throw refuse(400, 'contact_needed', 'Type an email or a phone number of the parent. Nothing was saved.');
  return { name, email, phone };
}
/** The same child, however the name is typed. The name is not written there. */
export const childKeyOf = (child: Child): string => createHash('sha256').update(`after-school:${nameWords(`${child.first} ${child.last}`).join('')}:${child.birthDate}`).digest('hex');
export const hashOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const DAY_WORDS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayIn = (value: unknown): string => (isDay(value) ? String(value) : '');
function readStart(typed: unknown, setup: Setup, today: string, back = DAYS_BACK): string {
  const value = dayIn(typed);
  if (!value || value < plusDays(today, -back)) throw refuse(400, 'bad_date', 'Choose the first day. Nothing was saved.');
  if (value > setup.lastDay) throw refuse(400, 'after_last_day', `The last day of the school year is ${yearDay(setup.lastDay)}. Choose an earlier first day. Nothing was saved.`);
  if (!isSchoolWeekday(value)) throw refuse(400, 'bad_date', `${shortDay(value)} is a ${DAY_WORDS[weekdayOf(value)]}. Choose a school day. Nothing was saved.`);
  return value;
}
/** The days the front desk can choose for the first payment: the first bill day of the child, or one week later. */
function billChoices(setup: Setup, today: string, startsOn: string, request: Request | null): string[] {
  const least = billDayFrom(later(startsOn, today), setup.billWeekday), last = lastBillDay(setup.lastDay, setup.billWeekday);
  if (least > last) throw refuse(400, 'after_last_day', `The last payment is ${yearDay(last)}. Choose an earlier first day. Nothing was saved.`);
  const agreed = request?.status === 'joined' && request.first_bill_on >= least ? [String(request.first_bill_on)] : [];
  return [...new Set([least, plusDays(least, 7), ...agreed])].filter(day => day <= last).sort();
}
function readFirstBill(typed: unknown, setup: Setup, today: string, startsOn: string, request: Request | null): string {
  const least = billChoices(setup, today, startsOn, request)[0], last = lastBillDay(setup.lastDay, setup.billWeekday);
  if (typed === undefined || typed === null || typed === '') return request?.status === 'joined' ? later(least, request.first_bill_on) : least;
  const value = dayIn(typed);
  if (!value || value < today) throw refuse(400, 'bad_date', 'The first payment cannot be before today. Nothing was saved.');
  if (weekdayOf(value) !== setup.billWeekday) throw refuse(400, 'not_a_bill_day', `Payments are on ${DAY_WORDS[setup.billWeekday]}s. ${shortDay(value)} is a ${DAY_WORDS[weekdayOf(value)]}. Nothing was saved.`);
  if (value > last) throw refuse(400, 'after_last_day', `The last payment is ${yearDay(last)}. Choose an earlier day. Nothing was saved.`);
  return value;
}
/** The weeks the family agreed to pay online that went by before staff pressed Finish. */
function missedBills(setup: Setup, today: string, startsOn: string, request: Request | null): string[] {
  const days: string[] = [];
  if (request?.status === 'joined') for (let day = billDayFrom(later(startsOn, request.first_bill_on), setup.billWeekday); day < today && days.length < 20; day = plusDays(day, 7)) days.push(day);
  return days;
}

// ---------------------------------------------------------------------------
// Which family, and what the child pays.
// ---------------------------------------------------------------------------

type Choice = { familyId: string; name: string; hint: string };
type Family = { state: 'known'; familyId: string; name: string } | { state: 'new' } | { state: 'choose'; choices: Choice[] };
const andList = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** Families a parent with this email or phone is on. Reads only. */
async function familiesOf(db: Db, parent: Parent): Promise<Array<Choice & { byEmail: boolean }>> {
  const digits = parent.phone.replace(/\D/g, '');
  if (!parent.email && !digits) return [];
  return (await db.query(
    `select gf.family_id::text as family_id, bool_or($1 <> '' and $1 in (lower(g.email), lower(g.email_2), lower(g.secondary_email))) as by_email,
            min(btrim(concat_ws(' ', g.first_name, g.last_name))) as parent,
            (select string_agg(distinct btrim(m.first_name), ', ' order by btrim(m.first_name)) from members m where m.family_id = gf.family_id) as children
       from guardians g join guardian_families gf on gf.guardian_id = g.id
      where ($1 <> '' and $1 in (lower(g.email), lower(g.email_2), lower(g.secondary_email))) or ($2 <> '' and right(regexp_replace(coalesce(g.phone, ''), '\\D', '', 'g'), 10) = $2)
      group by gf.family_id order by by_email desc, gf.family_id limit 6`, [parent.email, digits])).rows
    .map(row => ({ familyId: String(row.family_id), name: tidy(row.parent) || 'Family', hint: row.children ? `Children: ${row.children}` : 'No children on file', byEmail: row.by_email === true }));
}

/** An email on one family is that family. A phone number alone, or more than one family, is a question for staff. */
async function whichFamily(db: Db, body: Body, parent: Parent): Promise<Family> {
  if (body.memberId != null && body.memberId !== '') {
    const row = isUuid(String(body.memberId)) ? (await db.query(`select m.family_id::text as family_id, (select btrim(concat_ws(' ', g.first_name, g.last_name)) from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = m.family_id order by g.created_at limit 1) as parent from members m where m.id = $1`, [body.memberId])).rows[0] : null;
    if (!row) throw notFound();
    return { state: 'known', familyId: String(row.family_id), name: tidy(row.parent) || 'Family' };
  }
  const found = await familiesOf(db, parent), choices = found.map(({ byEmail, ...choice }) => choice), byEmail = found.filter(one => one.byEmail);
  if (body.familyId != null && body.familyId !== '') {
    const picked = found.find(one => one.familyId === body.familyId);
    if (!picked) throw refuse(404, 'not_found', 'That family does not have this email or phone number. Choose again. Nothing was saved.');
    return { state: 'known', familyId: picked.familyId, name: picked.name };
  }
  if (byEmail.length === 1) return { state: 'known', familyId: byEmail[0].familyId, name: byEmail[0].name };
  if (!found.length || (body.newFamily === true && !byEmail.length)) return { state: 'new' };
  return { state: 'choose', choices };
}

/** This family, and every other one of the same parent. LVLUP and Go Ninja can each have a record of one family. */
async function familiesTogether(db: Db, familyId: string): Promise<string[]> {
  return (await db.query(
    `with mine as (select g.id, array_remove(array[nullif(lower(btrim(g.email)), ''), nullif(lower(btrim(g.email_2)), ''), nullif(lower(btrim(g.secondary_email)), '')], null) as mails
                     from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1)
     select $1::uuid::text as id union
     select gf.family_id::text from guardian_families gf join guardians g on g.id = gf.guardian_id
      where exists (select 1 from mine where mine.id = g.id or lower(btrim(g.email)) = any (mine.mails) or lower(btrim(g.email_2)) = any (mine.mails) or lower(btrim(g.secondary_email)) = any (mine.mails))`, [familyId])).rows.map(row => String(row.id));
}

type OnFile = { id: string; familyId: string; first: string; last: string; birthDate: string | null };
async function studentsHere(db: Db, startsOn: string): Promise<OnFile[]> {
  return (await db.query(`select id::text as id, family_id::text as family_id, first_name, last_name, birth_date::text as birth_date from members where id = any($1::uuid[])`, [(await afterSchoolStudents(db, startsOn)).map(one => one.memberId)])).rows
    .map(row => ({ id: String(row.id), familyId: String(row.family_id), first: tidy(row.first_name), last: tidy(row.last_name), birthDate: row.birth_date ?? null }));
}
const fullName = (one: { first: string; last: string }) => `${one.first} ${one.last}`;

/**
 * Whether this child is in After School already on that day or later, in any family. `alike`: somebody
 * with the same name is, and the birth date does not say that it is this child. Staff answer that.
 */
async function whoIsIn(db: Db, familyId: string | null, child: Child, startsOn: string): Promise<{ already: boolean; alike: OnFile | null }> {
  const here = await studentsHere(db, startsOn), key = childKeyOf(child);
  const already = here.some(one => (one.birthDate !== null && childKeyOf({ ...one, birthDate: one.birthDate }) === key)
    || (one.familyId === familyId && one.first.toLowerCase() === child.first.toLowerCase() && (one.birthDate === null || one.birthDate === child.birthDate)));
  return { already, alike: already ? null : here.find(one => sameName(fullName(one), fullName(child))) ?? null };
}
const alikeWords = (one: OnFile): string => `${fullName(one)} is in After School already, ${one.birthDate ? `born ${yearDay(one.birthDate)}` : 'without a birth date on file'}.`;

type Price = { weeklyCents: number; why: Array<'lvlup' | 'sibling'>; words: string; /** What this child pays to sign up, why nothing, and what a new child pays. */ signupCents: number; signupWords: string | null; usualSignupCents: number };
/**
 * Null when the child was never in After School, or when their signup fee was never paid. The fee of a
 * student from GymDesk was paid there. `paidOn`: the day of the payment that had the fee here.
 */
async function hereBefore(db: Db, families: string[], child: Child, familyId: string): Promise<{ paidOn: string | null } | null> {
  const rows = (await db.query(
    `select p.name as plan_name, (select jsonb_agg(s.plan_name) from imported_billing_schedules s where s.membership_id = ms.id) as lines, coalesce(r.signup_cents, 0) as fee,
            (select min(i.bill_date)::text from scheduled_payment_overrides o join recurring_billing_items i on i.membership_id = o.membership_id and i.bill_date in (o.due_on, coalesce(o.new_due_on, o.due_on))
              where o.membership_id = ms.id and o.undone_at is null and o.reason like $5 and i.status in ('charged', 'settled')) as paid_on
       from members m join membership_members mm on mm.member_id = m.id join memberships ms on ms.id = mm.membership_id left join plans p on p.id = ms.plan_id
       left join gn_after_school_requests r on r.membership_id = ms.id and r.status = 'enrolled'
      where m.family_id = any($1::uuid[]) and lower(btrim(m.first_name)) = lower($2) and (m.birth_date = $3::date or m.birth_date is null and (m.family_id = $6 or lower(btrim(m.last_name)) = lower($7)))
        and ms.location_id = $4 and ms.status::text <> 'trial' and not (ms.status::text = 'cancelled' and ms.ends_on is not distinct from ms.started_on)
      order by ms.started_on desc nulls last, ms.id`, [families, child.first, child.birthDate, PLACE, `${FIRST_WEEK}%signup fee`, familyId, child.last])).rows
    .filter(row => (row.lines?.length ? row.lines as string[] : [String(row.plan_name ?? '')]).some(name => isGoNinjaAfterschool(PLACE, name)))
    .filter(row => !Number(row.fee) || row.paid_on);
  return rows.length ? { paidOn: rows.find(row => row.paid_on)?.paid_on ?? null } : null;
}

/** Who this child is to us decides the price: an LVLUP membership, and a brother or sister who is in After School. */
async function priceOf(db: Db, setup: Setup, familyId: string | null, child: Child, startsOn: string, anotherChild: boolean): Promise<Price> {
  let lvlup = false, siblings: string[] = [], before: { paidOn: string | null } | null = null;
  if (familyId) {
    const together = await familiesTogether(db, familyId);
    // Until the owner says otherwise, nobody pays the one-time fee twice.
    before = await hereBefore(db, together, child, familyId);
    // LVLUP and Go Ninja have their own row for one child, so the name and the birth date say it is the same one.
    lvlup = !!(await db.query(
      `select 1 from members m join membership_members mm on mm.member_id = m.id join memberships ms on ms.id = mm.membership_id
        where m.family_id = any($1::uuid[]) and lower(btrim(m.first_name)) = lower($2) and (m.birth_date = $3::date or m.birth_date is null and (m.family_id = $6 or lower(btrim(m.last_name)) = lower($7)))
          and ms.location_id = any($4::text[]) and ms.status::text in ('active', 'hold', 'past_due', 'pending_cancel') and (ms.ends_on is null or ms.ends_on >= $5::date) limit 1`,
      [together, child.first, child.birthDate, [...LVLUP_MARTIAL_ARTS_SCHOOLS], startsOn, familyId, child.last])).rows[0];
    // The same name is not a brother or sister until staff say that it is another child.
    siblings = [...new Set((await studentsHere(db, startsOn)).filter(one => together.includes(one.familyId) && !(one.first.toLowerCase() === child.first.toLowerCase() && (one.birthDate === null || one.birthDate === child.birthDate)) && (anotherChild || !sameName(fullName(one), fullName(child)))).map(one => one.first))].sort();
  }
  const cents = priceFrom(setup, { lvlup, sibling: siblings.length > 0 });
  const why = [...(lvlup ? [`${child.first} is an LVLUP member`] : []), ...(siblings.length ? [`${andList(siblings)} ${siblings.length > 1 ? 'are' : 'is'} in After School`] : [])];
  return { weeklyCents: cents, why: [...(lvlup ? ['lvlup' as const] : []), ...(siblings.length ? ['sibling' as const] : [])], words: `${dollars(cents)} a week. ${why.length ? `${why.join(', and ')}.` : 'The usual price.'}`,
    signupCents: before ? 0 : setup.signupFeeCents, usualSignupCents: setup.signupFeeCents,
    signupWords: before && setup.signupFeeCents ? (before.paidOn ? `The signup fee was paid on ${yearDay(before.paidOn)}. It is not charged again.` : `${child.first} was in After School before. The signup fee is not charged again.`) : null };
}

/** A bill of a Go Ninja membership that is not over: "Movement Academy, $159 a month". */
type OtherBill = { scheduleId: string; first: string; planName: string; words: string; afterSchool: boolean; endsOn: string | null; /** Paid at the desk. No card is charged for it. */ inPerson: boolean };
const EVERY: Record<string, string> = { weekly: 'a week', every_2_weeks: 'every 2 weeks', every_4_weeks: 'every 4 weeks', monthly: 'a month', every_6_months: 'every 6 months', yearly: 'a year' };
const planWords = (row: Record<string, any>) => (isGoNinjaAfterschool(String(row.location_id), String(row.plan_name)) ? 'After School' : tidy(row.plan_name) || 'another membership');
async function otherBills(db: Db, who: { memberIds?: string[]; familyId?: string }, startsOn: string): Promise<OtherBill[]> {
  const rows = (await db.query(
    `select distinct s.id::text as id, s.plan_name, s.location_id, s.amount_cents, s.discount_bps, s.rate_2027_cents, s.rate_effective_on::text as rate_on, s.billing_cadence as cadence, s.payment_method_type, ms.manual_payment, ms.autopay_method,
            least(ms.ends_on, (select min(c.effective_on) - 1 from scheduled_cancellations c where c.membership_id = ms.id and c.status = 'scheduled'))::text as ends_on,
            (select string_agg(btrim(m.first_name), ' and ' order by m.first_name) from membership_members x join members m on m.id = x.member_id where x.membership_id = ms.id) as first
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where s.location_id like 'goninja%' and s.schedule_status in ('active', 'paused') and ms.status::text in ('active', 'past_due', 'hold', 'pending_cancel')
        and ($1::uuid[] is null or exists (select 1 from membership_members x where x.membership_id = ms.id and x.member_id = any($1))) and ($2::uuid is null or ms.family_id = $2 and s.location_id = $3) order by 2, 1`,
    [who.memberIds ?? null, who.familyId ?? null, PLACE])).rows;
  return rows.map(row => {
    const cents = scheduledCents({ amountCents: Number(row.amount_cents), discountBps: Number(row.discount_bps || 0), rate2027Cents: row.rate_2027_cents, rateEffectiveOn: row.rate_on } as Parameters<typeof scheduledCents>[0], startsOn).amountCents;
    return { scheduleId: String(row.id), first: String(row.first ?? ''), planName: planWords(row), words: `${planWords(row)}, ${dollars(cents)} ${EVERY[cadenceOf(row.cadence) ?? 'monthly'] ?? EVERY.monthly}`, afterSchool: isGoNinjaAfterschool(String(row.location_id), String(row.plan_name)), endsOn: row.ends_on ?? null,
      inPerson: paysInPerson({ manualPayment: row.manual_payment === true, autopayMethod: row.autopay_method ?? null, methodType: row.payment_method_type ?? null }) };
  });
}
/** The rows of this child in this family, as saveStudent finds them. */
const rowsOfChild = async (db: Db, familyId: string, child: Child): Promise<string[]> => (await db.query(
  `select id::text as id from members where family_id = $1 and lower(btrim(first_name)) = lower($2) and (birth_date is null or birth_date = $3::date)`, [familyId, child.first, child.birthDate])).rows.map(row => String(row.id));

/**
 * Staff add After School next to what the child has, and the page said so. Without this the daily run
 * charges neither plan until somebody answers, also the one that was paid all along.
 */
async function keepBothBills(client: Sql, scheduleId: string, others: OtherBill[], by: string): Promise<void> {
  for (const other of others) await client.query(
    `insert into billing_second_plans_ok (schedule_id, other_schedule_id, approved_by, note) values (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid), $3, $4) on conflict do nothing`,
    [scheduleId, other.scheduleId, by, other.afterSchool ? BACK_IN : 'Added to After School, and keeps the other plan']);
}

const NO_CARD = { no_saved_method: 'No card yet. Add one before the first payment.', card_expired: 'The card on file has expired. Add a new one before the first payment.', no_default_method: 'More than one card is on file and none is chosen. Choose one on the student’s page.',
  choose_lvlup_card: 'This family has cards at LVLUP, and nobody chose which one pays for Go Ninja. Choose one on the student’s page.',
  two_payers: 'Two parents pay separately in this family. Look at Split payments on the student’s page: who pays After School, and what is missing before it can be charged.' };
/** Of two parents who each pay with cards of their own, the one who signed up online: their email is on the sign-up. Null when it is nobody's, or more than one's. */
async function onlinePayer(db: Db, familyId: string, request: Request): Promise<string | null> {
  const payers = [...new Set(((await loadSplits(db as Sql, [familyId])).get(familyId)?.terms ?? []).flatMap(terms => terms.payers).map(payer => payer.guardianId))], email = String(request.email ?? '').trim().toLowerCase();
  const rows = !email || !payers.length ? [] : (await db.query(`select id::text as id from guardians where id = any($1::uuid[]) and $2 in (lower(btrim(email)), lower(btrim(secondary_email)))`, [payers, email])).rows;
  return rows.length === 1 ? String(rows[0].id) : null;
}
/** `request`: a website sign-up staff are finishing. Its card pays only when the family has none that works, and then it pays every bill of the family here. See keepCard. */
async function cardView(db: Db, familyId: string | null, on: string, request?: Request | null): Promise<{ onFile: boolean; words: string }> {
  const { method, reason } = familyId ? await methodForFamily(db as Sql, familyId, MERCHANT, on) : { method: null, reason: 'no_saved_method' as const };
  const online = request?.payment_profile_id ? savedMethodLabel(request.card_brand, request.card_last4, 'card') : '';
  if (reason === 'two_payers' && online) return { onFile: false, words: `${NO_CARD[reason]} The card from the website (${online}) ${await onlinePayer(db, familyId!, request!) ? 'is saved as the own card of the parent who signed up' : 'is not saved, because the sign-up is not from one of the two'}.` };
  // A card at LVLUP pays only while the family has none at Go Ninja. The one from the website is one.
  const lvlup = method && method.merchantLocationId !== MERCHANT ? method : null;
  if (method && !(lvlup && online)) return { onFile: true, words: `${method.label} pays.${online ? ` It is on file already. The card from the website (${online}) is saved too, and it does not pay.` : ''}` };
  if (!online) return { onFile: false, words: NO_CARD[reason] };
  if (reason === 'no_default_method') return { onFile: false, words: `${NO_CARD[reason]} The card from the website (${online}) is saved too.` };
  const older = familyId ? (await otherBills(db, { familyId }, on)).filter(one => !one.inPerson && (!one.endsOn || one.endsOn >= on)) : [];
  return { onFile: true, words: `${online}, saved by the family online, pays.${older.length ? ` From then on it also pays for ${andList(older.map(one => `${one.first} (${one.words})`))}, ${lvlup ? `and no longer ${lvlup.label}` : 'because no other card on file works'}.` : ''}` };
}

type Asked = { child: Child; parent: Parent; startsOn: string; firstBillOn: string; request: Request | null; setup: Setup; choices: string[]; missed: string[]; anotherChild: boolean };
async function readAsked(ctx: Ctx, db: Db, setup: Setup, options: { need: 'email' | 'none' }): Promise<Asked> {
  const { body, today } = ctx, given = body.requestId == null || body.requestId === '' ? null : await oneRequest(db, body.requestId);
  let typed = part(body.child);
  // A student who was picked from the list: the name and birth date on file.
  if (body.memberId) {
    const row = isUuid(String(body.memberId)) ? (await db.query(`select first_name, last_name, birth_date::text as birth_date from members where id = $1`, [body.memberId])).rows[0] : null;
    if (!row) throw notFound();
    typed = { ...typed, first: row.first_name, last: row.last_name, birthDate: row.birth_date ?? typed.birthDate };
  }
  const child = readChild(typed, today), parent = readParent(body.parent, body.memberId || body.familyId ? 'none' : options.need);
  // A child who is in line already takes that place in line, also when staff did not open it from there.
  const request = given ?? await liveRequest(db, childKeyOf(child)) ?? null, agreed = agreedSetup(setup, request), startsOn = readStart(body.startsOn, agreed, today);
  return {
    child, parent, startsOn, firstBillOn: readFirstBill(body.firstBillOn, agreed, today, startsOn, request), request, setup: agreed,
    choices: billChoices(agreed, today, startsOn, request), missed: missedBills(agreed, today, startsOn, request), anotherChild: body.anotherChild === true,
  };
}

/** The spot of an offer or a website sign-up is this child's already, from its first day on. Also when the limit was lowered since. */
const holdsSpot = (request: Request | null, state: State | null, startsOn: string): boolean => !!request && (state === 'joined' || state === 'offered') && startsOn >= (state === 'offered' ? request.offer_starts_on ?? request.starts_on : request.starts_on);
/** How many families asked before this child. An offer or a sign-up had its turn already. */
const askedBefore = async (db: Db, request: Request | null, state: State | null): Promise<number> => (state === null || state === 'waiting' ? waitingCount(db, request) : 0);

const plainPeople = (list: Array<{ name: string; phone?: string; relation?: string }>) => list.map(({ name, phone, relation }) => ({ name, phone: phone ?? '', relation: relation ?? '' }));
/** Everything the family typed on the website and who signed, next to what is on file. Staff read it before they press Finish. */
async function toldView(db: Db, ctx: Pick<Ctx, 'today' | 'actor'>, request: Request | null, family: Family, child: Child): Promise<Record<string, unknown> | null> {
  if (request?.status !== 'joined' || !request.care) return null;
  const care = request.care as Care, known = family.state === 'known';
  const memberIds = known ? await rowsOfChild(db, family.familyId, child) : [];
  const kid = memberIds.length ? (await loadKids(db, ctx.actor, ctx.today, { memberIds, twins: false })).byMember.get(memberIds[0]) ?? null : null;
  const parents = known ? (await db.query(`select btrim(concat_ws(' ', g.first_name, g.last_name)) as name, coalesce(g.phone, '') as phone from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = $1 order by g.created_at, g.id`, [family.familyId])).rows : [];
  const barred = [...care.mayNot, ...(kid?.mayNot ?? [])].map(one => one.name), barredToo = (name: string) => barred.some(one => maybeOneName(one, name));
  return {
    /** Then only a new allergy counts at once. The rest waits until staff asked a parent on file. */
    waits: known, parentName: request.parent_name, signer: request.waiver_signer, signedOn: request.waiver_at ? new Date(request.waiver_at).toISOString() : null, signerOnFile: !known || parents.some(one => sameName(one.name, request.waiver_signer)),
    allergies: care.allergies, noAllergies: care.noAllergies, emergency: care.emergencyPhone ? { name: care.emergencyName ?? '', phone: care.emergencyPhone, relation: '' } : null,
    pickup: plainPeople(care.pickup).map(one => ({ ...one, barred: barredToo(one.name) })), mayNot: care.mayNot, signerBarred: barredToo(String(request.waiver_signer ?? '')), parentBarred: barredToo(String(request.parent_name ?? '')),
    onFile: !known ? null : {
      parents, allergies: kid ? kid.allergies.map(one => one.text) : [], noAllergies: !!kid?.noAllergiesOn, emergency: kid ? plainPeople(kid.emergency) : [], pickup: kid ? plainPeople(kid.pickup) : [], mayNot: kid ? kid.mayNot.map(({ name, note }) => ({ name, note })) : [],
    },
  };
}

async function quoteOf(db: Db, ctx: Pick<Ctx, 'today' | 'now' | 'body' | 'actor'>, asked: Asked, family: Family): Promise<Record<string, unknown>> {
  const { child, startsOn, firstBillOn, request, setup, choices, missed } = asked, familyId = family.state === 'known' ? family.familyId : null, state = request ? stateOf(request, ctx.now) : null;
  const price = await priceOf(db, setup, familyId, child, startsOn, asked.anotherChild), money = await cardMoney(db), firstPaymentCents = price.weeklyCents + price.signupCents;
  const count = await taken(db, setup, startsOn, ctx.now, request?.id), free = Math.max(0, setup.spots - count), holds = holdsSpot(request, state, startsOn);
  const { already, alike } = await whoIsIn(db, familyId, child, startsOn), camp = (await campDays(db, startsOn, startsOn)).get(startsOn);
  const others = familyId ? await otherBills(db, { memberIds: isUuid(String(ctx.body.memberId ?? '')) ? [String(ctx.body.memberId)] : await rowsOfChild(db, familyId, child) }, startsOn) : [];
  const ended = others.filter(one => one.endsOn && one.endsOn < startsOn), both = others.filter(one => !ended.includes(one));
  return {
    ...price, firstBillOn, firstPaymentCents, cardFeeCents: money.cardFeeCents(firstPaymentCents), weeklyFeeCents: money.cardFeeCents(price.weeklyCents), lastBillOn: lastBillDay(setup.lastDay, setup.billWeekday), lastDay: setup.lastDay,
    family, card: await cardView(db, familyId, later(firstBillOn, ctx.today), request), spot: { free: holds ? Math.max(1, free) : free, words: holds ? `A spot is held for ${child.first}.` : free ? spotWords(count, setup.spots) : `Full from ${shortDay(startsOn)}.` },
    alreadyIn: already, sameName: alike ? alikeWords(alike) : null, firstBillChoices: choices, missed, askedBefore: await askedBefore(db, request, state),
    noSchool: camp ? `${shortDay(startsOn)} has no After School. ${camp} is that day.` : null,
    also: both.length ? `${andList(both.map(one => one.words))}. ${child.first} keeps ${both.length > 1 ? 'them' : 'it'}${both.some(one => one.inPerson) ? '' : ', and both are charged'}.` : null,
    earlier: ended.length ? `${andList(ended.map(one => `${one.words}, ends ${yearDay(one.endsOn!)}`))}. Payments up to then stay.` : null,
    told: await toldView(db, ctx, request, family, child),
  };
}

export async function quote(ctx: Ctx): Promise<Answer> {
  needAfterSchool(ctx, PLACE);
  const setup = await needOn(ctx.pool);
  needDesk(ctx.actor, 'add a student');
  refuseCards(ctx.body);
  const asked = await readAsked(ctx, ctx.pool, setup, { need: 'none' });
  return { status: 200, body: await quoteOf(ctx.pool, ctx, asked, await whichFamily(ctx.pool, ctx.body, asked.parent)) };
}

// ---------------------------------------------------------------------------
// Adding a student.
// ---------------------------------------------------------------------------

/** The After School plan on file with this price, or the usual one. The bill has the agreed amount in any case. */
async function planFor(client: Sql, setup: Setup, cents: number): Promise<string> {
  const plans = (await client.query(`select id::text as id, name, amount_cents from plans where location_id = $1 and interval = 'weekly' order by active desc, created_at, id`, [PLACE])).rows.filter(row => isGoNinjaAfterschool(PLACE, String(row.name)));
  const plan = plans.find(row => Number(row.amount_cents) === cents) ?? plans.find(row => Number(row.amount_cents) === setup.weeklyCents) ?? plans[0];
  if (!plan) throw refuse(409, 'no_plan', 'The CRM has no After School membership to use. Ask an owner. Nothing was saved.');
  return String(plan.id);
}

/**
 * The card of a website sign-up. It becomes the one that pays only when the family has none that works, so
 * nobody else's payment moves to it. Afterwards the card that pays is looked up again, by the rules of the
 * daily run: when it is another one than before, nothing is saved.
 */
async function keepCard(client: Sql, familyId: string, request: Request, on: string, by: string): Promise<void> {
  // One change at a time for each family, like everywhere a card is saved.
  await client.query('select 1 from families where id = $1 for no key update', [familyId]);
  const found = await methodForFamily(client, familyId, MERCHANT, on), { reason } = found;
  const card = {
    merchantLocationId: MERCHANT, familyId, customerProfileId: String(request.customer_profile_id), paymentProfileId: String(request.payment_profile_id), methodType: 'card' as const,
    brand: request.card_brand, last4: request.card_last4, expMonth: request.card_exp_month, expYear: request.card_exp_year, environment: request.card_environment ?? 'sandbox',
  };
  // Two parents who each pay with cards of their own: it is only for the one who signed up, and charged only for what they agreed to under Split payments.
  if (reason === 'two_payers') {
    const guardianId = await onlinePayer(client, familyId, request);
    if (guardianId) await storeVaultedProfile(client, { ...card, isDefault: false, owner: { guardianId, assignedBy: by } });
    return;
  }
  // One saved at LVLUP pays only while there is none at Go Ninja, so the new one takes over from it. Nothing at LVLUP changes.
  const method = found.method?.merchantLocationId === MERCHANT ? found.method : null;
  // One card works and nobody chose it: it pays now, and has to stay the one that pays when there are two.
  // GymDesk marked every card it had, also an expired one. Two marks are no choice, so the others come off first.
  if (method && !method.isDefault) {
    await clearFamilyDefault(client, familyId, MERCHANT);
    const own = await client.query(`update payment_profiles set is_default = true where id = $1 and family_id = $2`, [method.profileId, familyId]);
    if (!own.rowCount) await client.query(`update payment_profile_links set is_default = true where profile_id = $1 and family_id = $2 and merchant_location_id = $3`, [method.profileId, familyId, MERCHANT]);
  }
  await storeVaultedProfile(client, { ...card, isDefault: !method && reason !== 'no_default_method' });
  const pays = method?.paymentProfileId ?? (reason === 'no_default_method' ? null : String(request.payment_profile_id)), now = await methodForFamily(client, familyId, MERCHANT, on);
  if ((now.method?.paymentProfileId ?? null) !== pays) throw refuse(409, 'card_unclear', 'It is not clear which card of this family pays. Choose one on the student’s page, then finish it again. Nothing was saved.');
}

/** What the first payment of a membership is, with the signup fee and the weeks that went by. */
const firstPaymentOf = async (db: Db, row: Request): Promise<number> => Number((await db.query(
  `select new_amount_cents from scheduled_payment_overrides where membership_id = $1 and undone_at is null and new_amount_cents is not null and reason like $2 order by created_at desc limit 1`, [row.membership_id, `${FIRST_WEEK}%`])).rows[0]?.new_amount_cents ?? row.weekly_cents);
const addedBody = async (db: Db, setup: Setup, ctx: Ctx, row: Request) => ({
  memberId: row.member_id, membershipId: row.membership_id, kidId: row.kid_id, startsOn: row.starts_on, lastDay: row.ends_on ?? setup.lastDay, weeklyCents: row.weekly_cents, signupCents: row.signup_cents, firstBillOn: row.first_bill_on,
  firstPaymentCents: await firstPaymentOf(db, row), waits: !!row.waits, requestId: row.id,
  card: await cardView(db, row.member_id ? String((await db.query(`select family_id from members where id = $1`, [row.member_id])).rows[0]?.family_id ?? '') || null : null, later(String(row.first_bill_on), ctx.today)),
  spots: await spotsView(db, setup, ctx),
});

/** Add a student, or finish a sign-up from the website. One transaction: everything or nothing. */
export async function addStudent(ctx: Ctx): Promise<Answer> {
  const { pool, actor, body, today, now } = ctx;
  needAfterSchool(ctx, PLACE);
  await needOn(pool);
  needDesk(actor, 'add a student');
  refuseCards(body);
  const key = readKey(body.key), { key: _, familySaidYes, ...content } = body, hash = hashOf(content);
  const row = await withTx(pool, async client => {
    const locked = await lockSpots(client, now);
    const before = (await loadRequests(client, 'r.add_key = $2', [key]))[0];
    if (before) {
      if (before.add_hash !== hash) throw refuse(409, 'key_used', 'Refresh the page and start again. Nothing was saved.');
      return before;
    }
    // `setup` has the last day the family agreed to, when that is earlier.
    const asked = await readAsked(ctx, client, locked, { need: 'email' }), { child, parent, startsOn, firstBillOn, request, setup, missed } = asked;
    const state = request ? stateOf(request, now) : null;
    if (request && (state === 'enrolled' || state === 'removed')) throw refuse(409, 'changed', 'This line was finished or removed already. Look at the list again. Nothing was saved.');
    if (state === 'joining') throw refuse(409, 'joining_now', `The family of ${child.first} is signing up online right now. Wait a few minutes. Nothing was saved.`);
    const family = await whichFamily(client, body, parent);
    if (family.state === 'choose') throw new GnRefusal(409, 'choose_family', 'More than one family could be this one. Choose the family. Nothing was saved.', async () => ({ choices: family.choices }));
    const { already, alike } = await whoIsIn(client, family.state === 'known' ? family.familyId : null, child, startsOn);
    if (already) throw refuse(409, 'already_in', `${child.first} is in After School already. Nothing was saved.`);
    if (alike && !asked.anotherChild) throw new GnRefusal(409, 'same_name', `${alikeWords(alike)} Check the birth date. Is this another child? Nothing was saved.`, async () => ({ sameName: alikeWords(alike) }));
    if (!holdsSpot(request, state, startsOn)) await takeSpot(client, ctx, setup, startsOn, request?.id);
    const ahead = await askedBefore(client, request, state), lineReason = readText(body.lineReason, 200, 'The reason');
    if (ahead && !lineReason) throw new GnRefusal(400, 'reason_needed', `${askedWords(ahead)} before ${child.first}. Write why ${child.first} goes first. Nothing was saved.`, async () => ({ askedBefore: ahead }));
    // The next bill day, or one week later. Any other day moves money, so a manager says why.
    const billReason = readText(body.billReason, 200, 'The reason'), ownDay = !asked.choices.includes(firstBillOn);
    if (ownDay && !isManager(actor)) throw refuse(403, 'bill_day_needs_manager', `Choose ${asked.choices.map(shortDay).join(' or ')} for the first payment. Only an owner or a manager can choose another day. Nothing was saved.`);
    if (ownDay && !billReason) throw refuse(400, 'bill_reason_needed', 'Write why the first payment is on another day. Nothing was saved.');

    const price = await priceOf(client, setup, family.state === 'known' ? family.familyId : null, child, startsOn, asked.anotherChild), reason = readText(body.priceReason, 200, 'The reason');
    const weekly = whole(body.weeklyCents, 100, 100_000), signup = whole(body.signupCents, 0, 100_000);
    if (weekly === null || signup === null) throw refuse(400, 'bad_price', 'Type a weekly price of $1 or more. Nothing was saved.');
    const another = weekly !== price.weeklyCents || signup !== price.signupCents;
    if (another && reason && !isManager(actor)) throw refuse(403, 'price_needs_manager', 'Only an owner or a manager can give another price. Nothing was saved.');
    if (another && !reason) throw new GnRefusal(409, 'price_changed', `The price is ${dollars(price.weeklyCents)} a week and ${price.signupCents ? `${dollars(price.signupCents)} to sign up` : 'no signup fee'}. ${isManager(actor) ? 'For another price, write why.' : 'Check it with the family and add the student again.'} Nothing was saved.`,
      async db => ({ quote: await quoteOf(db, ctx, asked, family) }));
    const sooner = state === 'joined' && firstBillOn < request!.first_bill_on;
    if (state === 'joined' && familySaidYes !== true && (weekly > Number(request!.weekly_cents) || signup > Number(request!.signup_cents) || sooner)) {
      throw new GnRefusal(409, 'more_than_agreed', `The family agreed online to ${dollars(Number(request!.weekly_cents))} a week and ${dollars(Number(request!.signup_cents))} to sign up, from ${shortDay(request!.first_bill_on)}. This is ${sooner ? 'earlier' : 'more'}. Ask them first. Nothing was saved.`,
        async () => ({ agreed: { weeklyCents: Number(request!.weekly_cents), signupCents: Number(request!.signup_cents), firstBillOn: request!.first_bill_on, sooner } }));
    }

    // Staff read which card pays before they press Finish. Another one by now is a reason to look again.
    if (request?.payment_profile_id && typeof body.cardWords === 'string') {
      const { words } = await cardView(client, family.state === 'known' ? family.familyId : null, later(firstBillOn, today), request);
      if (words !== body.cardWords) throw new GnRefusal(409, 'card_changed', 'The card that pays is not the one shown before. It is up to date now. Look at it, then press the button again. Nothing was saved.', async db => ({ quote: await quoteOf(db, ctx, asked, family) }));
    }

    let familyId = family.state === 'known' ? family.familyId : '';
    if (!familyId) {
      const words = parent.name.split(' ');
      // Without the phone number: a family that only has the same one is a question for staff, asked above.
      familyId = (await matchHousehold(client, { first: words[0], last: words.slice(1).join(' '), email: parent.email, phone: '' }, parent.name)).familyId;
      if (parent.phone) await client.query(`update guardians set phone = $2 where lower(email) = $1 and coalesce(btrim(phone), '') = ''`, [parent.email, parent.phone]);
    }
    const knewFamily = family.state === 'known', { memberId } = await saveStudent(client, familyId, PLACE, child);
    // Before the new membership is there: every other Go Ninja bill of this child. The page showed them.
    const others = await otherBills(client, { memberIds: [memberId] }, startsOn);
    // On another live Go Ninja membership the record is left as it is, and it may still say canceled.
    await client.query(`update members set status = 'active', cancel_reason = null, canceled_on = null, status_changed_at = now() where id = $1 and status::text in ('cancelled', 'inactive')`, [memberId]);
    const membershipId = String((await client.query(
      `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, ends_on, next_bill_on) values ($1, $2, $3, 'active', 'lvlup', $4::date, $5::date, $6::date, $5::date) returning id`,
      [familyId, PLACE, await planFor(client, setup, weekly), startsOn, firstBillOn, setup.lastDay])).rows[0].id);
    await client.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membershipId, memberId]);
    const scheduleId = await ensureBillingSchedule(client, { membershipId, amountCents: weekly, cadence: 'weekly', firstBillOn });
    if (!scheduleId) throw refuse(500, 'no_bill', 'The weekly payment could not be made. Nothing was saved.');
    await keepBothBills(client, scheduleId, others, actor.email);
    // The weeks that went by come along only when staff say so.
    const late = body.addMissed === true ? missed : [];
    // The run bills this amount once, also when a declined card is tried again, and takes it along when the bill moves.
    if (signup > 0 || late.length) await client.query(
      `insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, reason, created_by) values ($1, $2::date, $3, $4, $5, $6)`,
      [membershipId, firstBillOn, weekly, weekly * (1 + late.length) + signup, `${FIRST_WEEK}${dollars(weekly)}${late.length ? ` and ${late.length === 1 ? 'the week' : `${late.length} weeks`} before it (${late.map(shortDay).join(', ')})` : ''}${signup ? ` and the one-time ${dollars(signup)} signup fee` : ''}`, actor.email]);

    const kid = await kidOfStudent(client, memberId, PLACE, actor.email);
    // What staff typed with the family on the phone counts.
    const care: Care | null = body.care ? readCare(body.care, { first: child.first, last: child.last }, { mustAnswer: false }) : null;
    if (care) await keepAnswers(client, kid, { answers: care, before: null, by: actor.email, from: null, studentSays: await studentAllergies(client, memberId), waivers: [] });
    // What came from the website about a family on file waits, like a camp booking: anybody can type a child's name and an email. See gn-told.ts.
    if (request?.care) await keepOrHold(client, (await kidOfStudent(client, memberId, PLACE, actor.email)), { ...request, source: 'after_school', made_kid: !knewFamily, kid_id: kid.id, held: false, waits: null, applied: null }, {
      care: request.care, before: null, by: 'Online', buyerName: String(request.parent_name),
      waivers: request.waiver_at ? [{ at: PLACE, on: new Date(request.waiver_at), signer: String(request.waiver_signer), version: String(request.waiver_version) }] : [],
    });
    const typed = part(body.child), school = readText(typed.school, 80, 'The school') ?? request?.school ?? null, grade = readText(typed.grade, 40, 'The grade') ?? request?.grade ?? null;
    if (school || grade) await client.query(`update gn_kids set school = coalesce($2, school), grade = coalesce($3, grade), staff_changed_at = clock_timestamp(), updated_by = $4, updated_at = clock_timestamp() where id = $1`, [kid.id, school, grade, actor.email]);
    if (request?.payment_profile_id) await keepCard(client, familyId, request, later(firstBillOn, today), actor.email);

    const done = [key, hash, membershipId, memberId, kid.id, startsOn, firstBillOn, weekly, signup, actor.email, setup.lastDay, !knewFamily];
    const id = request ? request.id : String((await client.query(
      `insert into gn_after_school_requests (location_id, source, status, child_first, child_last, birth_date, child_key, parent_name, email, phone, school, grade, created_by)
       values ($1, 'staff', 'enrolled', $2, $3, $4::date, $5, $6, $7, $8, $9, $10, $11) returning id`, [PLACE, child.first, child.last, child.birthDate, childKeyOf(child), parent.name || (family.state === 'known' ? family.name : ''), parent.email || null, parent.phone || null, school, grade, actor.email])).rows[0].id);
    await client.query(
      `update gn_after_school_requests set status = 'enrolled', add_key = $2, add_hash = $3, membership_id = $4, member_id = $5, kid_id = $6, starts_on = $7::date, first_bill_on = $8::date, weekly_cents = $9, signup_cents = $10,
              ends_on = $12::date, made_kid = $13, join_until = null, updated_by = $11, updated_at = clock_timestamp() where id = $1`, [id, ...done]);
    // The private link stays, so it can say that the child is signed up.
    await forgetCare(client, id);
    await audit(client, {
      by: actor.email, action: 'gn_after_school_added', entity: 'gn_after_school', id: membershipId, locationId: PLACE,
      text: `Added ${child.first} ${child.last} to After School from ${shortDay(startsOn)}. ${dollars(weekly)} a week${another ? ` (${reason})` : ''}, first payment ${shortDay(firstBillOn)}${signup ? ` with the ${dollars(signup)} signup fee` : ', no signup fee'}.${!signup && price.signupWords ? ` ${price.signupWords}` : ''}${late.length ? ` It has ${late.length === 1 ? 'the week' : 'the weeks'} of ${andList(late.map(shortDay))} too.` : missed.length ? ` ${andList(missed.map(shortDay))} went by without a payment.` : ''}${ownDay ? ` The first payment is on another day: ${billReason}.` : ''}${ahead ? ` ${askedWords(ahead)} before: ${lineReason}.` : ''}`,
      more: {
        memberId, requestId: id, weeklyCents: weekly, ruleCents: price.weeklyCents, why: price.why, signupCents: signup, firstBillOn, source: request?.source ?? 'staff', ...(ownDay ? { billReason } : {}), ...(ahead ? { askedBefore: ahead, lineReason } : {}),
        ...(missed.length ? { missed, missedAdded: late.length > 0 } : {}), ...(others.length ? { keeps: others.map(one => one.words) } : {}), ...(alike ? { anotherChild: true } : {}), ...(familySaidYes === true ? { familySaidYes: true } : {}),
      },
    });
    return (await loadRequests(client, 'r.id = $2', [id]))[0];
  });
  return { status: 201, body: await addedBody(pool, (await loadSetup(pool))!, ctx, row) };
}

// ---------------------------------------------------------------------------
// The waitlist.
// ---------------------------------------------------------------------------

export type Request = Record<string, any>;
const REQUEST = `select r.*, r.id::text as id, r.birth_date::text as birth_date, r.wants_on::text as wants_on, r.starts_on::text as starts_on, r.first_bill_on::text as first_bill_on,
    r.offer_starts_on::text as offer_starts_on, r.ends_on::text as ends_on, r.membership_id::text as membership_id, r.member_id::text as member_id, r.kid_id::text as kid_id, ${versionSql('r.updated_at')} as version from gn_after_school_requests r`;
export const loadRequests = async (db: Db, where: string, params: unknown[], lock = false): Promise<Request[]> => (await db.query(`${REQUEST} where r.location_id = $1 and ${where} order by r.asked_at, r.id${lock ? ' for update' : ''}`, [PLACE, ...params])).rows;
/** The line of a child who asked and is not finished. There is one at most. */
export const liveRequest = async (db: Db, childKey: string): Promise<Request | undefined> => (await loadRequests(db, `r.child_key = $2 and r.status in ('waiting', 'offered', 'joining', 'joined')`, [childKey]))[0];
async function oneRequest(db: Db, id: unknown, lock = false): Promise<Request> {
  const row = isUuid(String(id)) ? (await loadRequests(db, 'r.id = $2', [id], lock))[0] : null;
  if (!row) throw notFound();
  return row;
}

export type State = 'waiting' | 'offered' | 'ran_out' | 'joining' | 'joined' | 'enrolled' | 'removed';
/** Worked out when somebody looks, so nothing has to run at the minute an offer ends. */
export function stateOf(row: Request, now: Date): State {
  const over = (at: unknown) => !at || new Date(at as string) <= now;
  if (row.status === 'joining' && !over(row.join_until)) return 'joining';
  if (row.status === 'joining' || row.status === 'offered') return !over(row.offer_until) ? 'offered' : row.offer_until ? 'ran_out' : 'removed';
  return row.status;
}

const ORDER: State[] = ['joined', 'ran_out', 'offered', 'joining', 'waiting'];
async function rowsView(db: Db, ctx: Ctx, only?: string): Promise<Record<string, unknown>[]> {
  const { now, today, actor } = ctx, desk = isDesk(actor);
  const all = (await loadRequests(db, `r.status in ('waiting', 'offered', 'joining', 'joined')`, [])).map(row => ({ row, state: stateOf(row, now) })).filter(one => one.state !== 'removed');
  const line = all.filter(one => one.state === 'waiting').map(one => one.row.id), names = await staffNames(db, all.map(one => one.row.offered_by));
  const inside = new Set((await db.query(`select first_name, last_name, birth_date::text as birth_date from members where id = any($1::uuid[]) and birth_date is not null`, [(await afterSchoolStudents(db, today)).map(one => one.memberId)])).rows
    .map(row => childKeyOf({ first: String(row.first_name), last: String(row.last_name), birthDate: String(row.birth_date) })));
  return all.sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state)).filter(one => !only || one.row.id === only).map(({ row, state }) => {
    const link = row.code ? joinLink(row.code) : '';
    return {
      id: row.id, version: row.version, state, place: state === 'waiting' ? line.indexOf(row.id) + 1 : null, first: row.child_first, last: row.child_last, age: ageOn(row.birth_date, today), birthDate: desk ? row.birth_date : null, school: row.school, grade: row.grade,
      wantsOn: row.wants_on, note: desk ? row.note ?? '' : '', askedAt: new Date(row.asked_at).toISOString(), source: row.source, saysLvlup: row.says_lvlup, saysSibling: row.says_sibling,
      parent: desk ? { name: row.parent_name, email: row.email ?? '', phone: row.phone ?? '' } : null,
      offer: state === 'offered' || state === 'ran_out' ? {
        until: new Date(row.offer_until).toISOString(), by: names(row.offered_by), startsOn: row.offer_starts_on ?? row.starts_on, weeklyCents: desk ? row.weekly_cents : null,
        link: desk && state === 'offered' ? link : null, copyWords: desk && state === 'offered' ? copyWords({ first: row.child_first, parentName: row.parent_name, until: new Date(row.offer_until), link }) : null,
      } : null,
      joined: state === 'joined' ? { at: new Date(row.agreed_at).toISOString(), startsOn: row.starts_on, weeklyCents: desk ? row.weekly_cents : null, signupCents: desk ? row.signup_cents : null, firstBillOn: row.first_bill_on, lastDay: row.ends_on, card: desk ? savedMethodLabel(row.card_brand, row.card_last4, 'card') : null } : null,
      alreadyIn: inside.has(row.child_key), askedAgain: desk ? ((row.asked_again ?? []) as AskedAgain[]).map(one => ({ at: one.at, join: one.join === true, changed: one.changed })) : [],
    };
  });
}
const rowView = async (db: Db, ctx: Ctx, id: string) => (await rowsView(db, ctx, id))[0] ?? null;

export async function waitlist(ctx: Ctx): Promise<Answer> {
  needAfterSchool(ctx, PLACE);
  await needOn(ctx.pool);
  return { status: 200, body: { rows: await rowsView(ctx.pool, ctx) } };
}

type Line = { child: Child; parent: Parent; school: string | null; grade: string | null; wantsOn: string | null; note: string | null; saysLvlup: boolean; saysSibling: boolean };
export function readLine(body: Body, today: string, need: 'email' | 'one'): Line {
  const wantsOn = body.wantsOn == null || body.wantsOn === '' ? null : dayIn(body.wantsOn), child = part(body.child);
  if (wantsOn !== null && (!wantsOn || wantsOn < today || wantsOn > plusDays(today, 400))) throw refuse(400, 'bad_date', 'Choose a first day from today on. Nothing was saved.');
  return {
    child: readChild(child, today), parent: readParent(body.parent, need), school: readText(child.school ?? body.school, 80, 'The school'), grade: readText(child.grade ?? body.grade, 40, 'The grade'), wantsOn,
    note: readText(body.note, 500, 'The note'), saysLvlup: body.saysLvlup === true, saysSibling: body.saysSibling === true,
  };
}
/** Puts a family at the end of the line. A child who is in line keeps the place they have: then this gives nothing back. */
export async function putInLine(client: Sql, line: Line, input: { source: 'staff' | 'website'; key: string; hash: string; by: string; now: Date }): Promise<Request | null> {
  const id = (await client.query(
    `insert into gn_after_school_requests (location_id, source, status, press_key, press_hash, child_first, child_last, birth_date, school, grade, wants_on, child_key, parent_name, email, phone, note, says_lvlup, says_sibling, asked_at, created_by, updated_by)
     values ($1, $2, 'waiting', $3, $4, $5, $6, $7::date, $8, $9, $10::date, $11, $12, $13, $14, $15, $16, $17, $18, $19, $19) on conflict do nothing returning id`,
    [PLACE, input.source, input.key, input.hash, line.child.first, line.child.last, line.child.birthDate, line.school, line.grade, line.wantsOn, childKeyOf(line.child), line.parent.name, line.parent.email || null, line.parent.phone || null, line.note, line.saysLvlup, line.saysSibling, input.now, input.by])).rows[0]?.id;
  return id ? (await loadRequests(client, 'r.id = $2', [id]))[0] : null;
}
/** `day`: from the website, where anybody can type any email. Then one address gets one of these a day. */
export const emailWait = (ctx: Pick<Ctx, 'pool' | 'deps'>, setup: Setup, row: Request, day?: string): Promise<EmailState> =>
  emailFamily(ctx.pool, ctx.deps.followUp, { on: setup.on.email, key: `after-school-wait:${day ? `${hashOf(row.email).slice(0, 32)}:${day}` : row.id}`, email: row.email, words: waitWords({ first: row.child_first, parentName: row.parent_name, offerHours: setup.offerHours }) });

export type AskedAgain = { at: string; join?: boolean; changed: Record<string, string> };
/**
 * Somebody typed a child on the website who is in line already. Only the family knows whether it was
 * them, so nothing in the line changes: what is different is kept for staff. False when nothing is new.
 */
export async function askedAgain(client: Sql, row: Request, line: Line, now: Date, join = false): Promise<boolean> {
  const typed = { parent: line.parent.name, email: line.parent.email, phone: line.parent.phone, wantsOn: line.wantsOn ?? '', note: line.note ?? '', school: line.school ?? '', grade: line.grade ?? '' };
  const filed: Record<string, unknown> = { parent: row.parent_name, email: row.email, phone: row.phone, wantsOn: row.wants_on, note: row.note, school: row.school, grade: row.grade };
  const same = (a: unknown, b: unknown) => tidy(a).toLowerCase() === tidy(b).toLowerCase();
  const changed = Object.fromEntries(Object.entries(typed).filter(([key, value]) => value && !same(value, filed[key]) && !(key === 'phone' && String(filed.phone ?? '').replace(/\D/g, '') === value.replace(/\D/g, ''))));
  // The database gives the parts back in another order, so they are compared in one order.
  const list = (row.asked_again ?? []) as AskedAgain[], sorted = (value: object) => JSON.stringify(Object.entries(value).sort());
  if ((!join && !Object.keys(changed).length) || list.some(one => (one.join === true) === join && sorted(one.changed) === sorted(changed))) return false;
  await client.query(`update gn_after_school_requests set asked_again = $2::jsonb, updated_by = 'Online', updated_at = clock_timestamp() where id = $1`, [row.id, JSON.stringify([...list, { at: now.toISOString(), ...(join ? { join } : {}), changed }].slice(-5))]);
  const words: Record<string, string> = { parent: 'parent', email: 'email', phone: 'phone number', wantsOn: 'first day', note: 'note', school: 'school', grade: 'grade' };
  const other = andList(Object.keys(changed).map(key => words[key]));
  await audit(client, {
    by: 'Online', action: 'gn_after_school_asked_again', entity: 'gn_after_school_request', id: row.id, locationId: PLACE,
    text: join ? `Somebody tried to sign up ${row.child_first} ${row.child_last} on the website with another email. Nothing was saved from it.` : `Somebody put ${row.child_first} ${row.child_last} on the After School waitlist on the website again, with another ${other}. The line did not change.`,
  });
  return true;
}
/** The offer ran out and the family asks again: they are at the end of the line. */
export async function backInLine(client: Sql, row: Request, wantsOn: string | null, now: Date): Promise<Request> {
  await client.query(`update gn_after_school_requests set status = 'waiting', asked_at = $2, wants_on = coalesce($3::date, wants_on), ${NO_OFFER}, updated_by = 'Online', updated_at = clock_timestamp() where id = $1`, [row.id, now, wantsOn]);
  await audit(client, { by: 'Online', action: 'gn_after_school_waiting', entity: 'gn_after_school_request', id: row.id, locationId: PLACE, text: `The offer to ${row.child_first} ${row.child_last} ran out, and the family asked again on the website. They are at the end of the After School waitlist.` });
  return (await loadRequests(client, 'r.id = $2', [row.id]))[0];
}
/** SQL: everything of an offer and of a sign-up that did not finish. */
const NO_OFFER = `code = null, offered_at = null, offered_by = null, offer_reason = null, offer_until = null, offer_starts_on = null, link_sent_at = null, join_until = null, starts_on = null, first_bill_on = null, ends_on = null, weekly_cents = null, signup_cents = null`;

/** The email with the private link of an offer. `again`: the family asked on the website while the link was good, so it goes out once more. */
export async function emailOffer(ctx: Pick<Ctx, 'pool' | 'deps'>, setup: Setup, row: Request, again?: Date): Promise<{ emailed: EmailState; offer: OfferWords }> {
  const offer = { first: String(row.child_first), parentName: String(row.parent_name), until: new Date(row.offer_until), link: joinLink(row.code), weeklyCents: Number(row.weekly_cents), signupCents: Number(row.signup_cents), hasFee: (await cardMoney(ctx.pool)).hasFee };
  const key = `after-school-offer:${row.id}:${new Date(row.offered_at).getTime()}${again ? `:${again.getTime()}` : ''}`;
  return { offer, emailed: await emailFamily(ctx.pool, ctx.deps.followUp, { on: setup.on.email, key, email: row.email, words: offerWords(offer) }) };
}

const inLine = (ctx: Ctx, first: string, id: string) => new GnRefusal(409, 'in_line', `${first} is on the list already. Nothing was saved.`, async db => ({ row: await rowView(db, ctx, id) }));

export async function addToLine(ctx: Ctx): Promise<Answer> {
  const { pool, actor, body, now, today } = ctx;
  needAfterSchool(ctx, PLACE);
  await needOn(pool);
  needDesk(actor, 'change the waitlist');
  refuseCards(body);
  const key = readKey(body.key), { key: _, ...content } = body, hash = hashOf(content), line = readLine(body, today, 'one');
  const { row, setup, fresh } = await withTx(pool, async client => {
    const setup = await lockSpots(client, now), before = (await loadRequests(client, 'r.press_key = $2', [key]))[0];
    if (before && before.press_hash !== hash) throw refuse(409, 'key_used', 'Refresh the page and start again. Nothing was saved.');
    if (before) return { row: before, setup, fresh: false };
    const there = await liveRequest(client, childKeyOf(line.child));
    if (there) throw inLine(ctx, line.child.first, there.id);
    const row = await putInLine(client, line, { source: 'staff', key, hash, by: actor.email, now });
    if (!row) throw refuse(409, 'in_line', `${line.child.first} is on the list already. Nothing was saved.`);
    await audit(client, { by: actor.email, action: 'gn_after_school_waiting', entity: 'gn_after_school_request', id: row.id, locationId: PLACE, text: `Put ${line.child.first} ${line.child.last} on the After School waitlist.` });
    return { row, setup, fresh: true };
  });
  return { status: 201, body: { row: await rowView(pool, ctx, row.id), emailed: fresh ? await emailWait(ctx, setup, row) : 'off', spots: await spotsView(pool, setup, ctx) } };
}

export async function changeRequest(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, body, now, today } = ctx, { action } = body;
  needAfterSchool(ctx, PLACE);
  if (!isUuid(id)) throw notFound();
  await needOn(pool);
  needDesk(actor, 'change the waitlist');
  refuseCards(body);
  if (!['change', 'offer', 'take_back', 'remove'].includes(String(action))) throw refuse(400, 'bad_action', 'Refresh the page and start again. Nothing was saved.');
  const { setup, row } = await withTx(pool, async client => {
    const setup = await lockSpots(client, now), row = await oneRequest(client, id, true), state = stateOf(row, now), name = String(row.child_first);
    if (state === 'enrolled' || state === 'removed' || body.version !== row.version) throw new GnRefusal(409, 'changed', `Somebody changed the line of ${name} since you opened it. It is up to date now. Nothing of yours was saved.`, async db => ({ row: await rowView(db, ctx, id) }));
    if (state === 'joining') throw refuse(409, 'joining_now', `The family of ${name} is signing up online right now. Wait a few minutes. Nothing was saved.`);
    const save = (set: string, params: unknown[], text: string, what: string) => Promise.resolve()
      .then(() => client.query(`update gn_after_school_requests set ${set}, updated_by = $2, updated_at = clock_timestamp() where id = $1`, [id, actor.email, ...params]))
      .then(() => audit(client, { by: actor.email, action: `gn_after_school_${what}`, entity: 'gn_after_school_request', id, locationId: PLACE, text }));

    if (action === 'change') {
      const was = { child: { first: row.child_first, last: row.child_last, birthDate: row.birth_date, school: row.school, grade: row.grade }, parent: { name: row.parent_name, email: row.email, phone: row.phone }, note: row.note, saysLvlup: row.says_lvlup, saysSibling: row.says_sibling };
      // A first day that has passed since is not a reason to refuse a new phone number.
      const wantsOn = body.wantsOn === undefined ? row.wants_on && row.wants_on >= today ? row.wants_on : null : body.wantsOn;
      const line = readLine({ ...was, ...body, child: { ...was.child, ...part(body.child) }, parent: { ...was.parent, ...part(body.parent) }, wantsOn }, today, 'one'), childKey = childKeyOf(line.child);
      const other = childKey === row.child_key ? undefined : await liveRequest(client, childKey);
      if (other) throw inLine(ctx, line.child.first, other.id);
      await save(`child_first = $3, child_last = $4, birth_date = $5::date, child_key = $6, school = $7, grade = $8, parent_name = $9, email = $10, phone = $11, wants_on = $12::date, note = $13, says_lvlup = $14, says_sibling = $15, asked_again = null`,
        [line.child.first, line.child.last, line.child.birthDate, childKey, line.school, line.grade, line.parent.name, line.parent.email || null, line.parent.phone || null, line.wantsOn, line.note, line.saysLvlup, line.saysSibling], `Changed the line of ${line.child.first} ${line.child.last}.`, 'line_changed');
    } else if (action === 'offer') {
      if (state === 'joined') throw refuse(409, 'joined', `${name} signed up already. Press Finish. Nothing was saved.`);
      if (!setup.on.join) throw refuse(409, 'join_off', 'Online sign-up is off, so a private link would not work. Add the student here instead. Nothing was saved.');
      const startsOn = readStart(body.startsOn, setup, today, 0), reason = readText(body.reason, 200, 'The reason');
      // The website lets the family choose only days that have After School, so the first one has to be one too.
      const camp = (await campDays(client, startsOn, startsOn)).get(startsOn), firstBillOn = billChoices(setup, today, startsOn, null)[0];
      if (camp) throw refuse(400, 'no_school_day', `${shortDay(startsOn)} has no After School. ${camp} is that day. Choose another first day. Nothing was saved.`);
      const ahead = await askedBefore(client, row, state);
      if (ahead && !reason) throw refuse(400, 'reason_needed', `${askedWords(ahead)} before ${name}. Write why ${name} goes first. Nothing was saved.`);
      await takeSpot(client, ctx, setup, startsOn, id);
      const weekly = priceFrom(setup, { lvlup: row.says_lvlup, sibling: row.says_sibling }), until = new Date(now.getTime() + setup.offerHours * 3_600_000);
      await save(`status = 'offered', code = $3, offered_at = $4, offered_by = $2, offer_reason = $5, offer_until = $6, join_until = null, starts_on = $7::date, offer_starts_on = $7::date, link_sent_at = $4, ends_on = null, first_bill_on = $8::date, weekly_cents = $9, signup_cents = $10`,
        [randomBytes(32).toString('hex'), now, reason, until, startsOn, firstBillOn, weekly, setup.signupFeeCents], `Offered ${name} a spot in After School from ${shortDay(startsOn)}${reason ? ` before ${ahead} other${ahead === 1 ? '' : 's'}: ${reason}` : ''}.`, 'offered');
    } else if (action === 'take_back') {
      if (state !== 'offered' && state !== 'ran_out') throw refuse(409, 'no_offer', `${name} has no offer to take back. Nothing was saved.`);
      await save(`status = 'waiting', ${NO_OFFER}`, [], `Took back the offer to ${name}. ${name} has the same place in line.`, 'taken_back');
    } else {
      const why = readText(body.why, 200, 'The reason');
      await save(`status = 'removed', removed_at = $3, removed_by = $2, removed_why = $4, care = null, code = null, join_until = null, asked_again = null`, [now, why], `Took ${name} ${row.child_last} off the After School list${why ? `: ${why}` : ''}.`, 'removed');
    }
    return { setup, row: (await loadRequests(client, 'r.id = $2', [id]))[0] };
  });
  const spots = await spotsView(pool, setup, ctx);
  if (action === 'remove') return { status: 200, body: { row: { id, state: 'removed', first: row.child_first, last: row.child_last }, spots } };
  const view = await rowView(pool, ctx, id);
  if (action !== 'offer') return { status: 200, body: { row: view, spots } };
  const { offer, emailed } = await emailOffer(ctx, setup, row);
  return { status: 200, body: { row: view, link: offer.link, copyWords: copyWords(offer), emailed, spots } };
}

// ---------------------------------------------------------------------------
// Leaving.
// ---------------------------------------------------------------------------

/**
 * The last day of one student in After School: nothing of After School goes on after it. Any other Go Ninja
 * membership of the child stays.
 *
 * A child who left and comes back has two memberships. The last day is for the one that goes on that day. When
 * the child is back only after it, staff say whether they still come back (`comesBack`). An older membership
 * never gets a later day while a newer one follows, because then both would be billed. A later day than the one
 * that is set needs a spot like a new student does: somebody else may have it by now.
 */
export async function leave(ctx: Ctx): Promise<Answer> {
  const { pool, actor, body, today, now } = ctx;
  needAfterSchool(ctx, PLACE);
  await needOn(pool);
  needDesk(actor, 'set the last day of a student');
  refuseCards(body);
  const memberId = String(body.memberId), lastDay = dayIn(body.lastDay), reason = readText(body.reason, 200, 'The reason'), comesBack = typeof body.comesBack === 'boolean' ? body.comesBack : null;
  const { setup, backOn } = await withTx(pool, async client => {
    const setup = await lockSpots(client, now), stays = isUuid(memberId) ? await afterSchoolStays(client, today, memberId) : [];
    if (!stays.length) throw notFound();
    if (!lastDay || lastDay < plusDays(today, -60)) throw refuse(400, 'bad_date', 'Choose the last day. Nothing was saved.');
    const first = String((await client.query('select first_name from members where id = $1', [memberId])).rows[0].first_name);
    // The membership of that day, or the one that begins next. Everything that begins after it is `after`.
    const begun = stays.filter(one => !one.startsOn || one.startsOn <= lastDay), mine = begun.length ? begun : [stays[0]], after = stays.filter(one => !mine.includes(one)), stay = mine.at(-1)!;
    const back = after[0]?.startsOn ?? null, goesOn = mine.filter(one => !one.lastDay || one.lastDay > lastDay), moves = goesOn.length ? goesOn : [stay], further = !goesOn.length && !!stay.lastDay && lastDay > stay.lastDay;
    if (back && comesBack === null) throw new GnRefusal(409, 'comes_back', `${first} is set to come back on ${yearDay(back)}. Say whether ${first} still comes back. Nothing was saved.`, async () => ({ comesBack: { first, on: back } }));
    if (back && comesBack && further) throw refuse(400, 'after_last_day', `${first}’s last day is ${yearDay(stay.lastDay!)} already, until ${first} is back on ${yearDay(back)}. Choose an earlier day. Nothing was saved.`);
    const prior = (await client.query(`select coalesce((select c.prior_ends_on from scheduled_cancellations c where c.membership_id = ms.id and c.status = 'scheduled' limit 1), ms.ends_on)::text as on from memberships ms where ms.id = $1`, [stay.membershipId])).rows[0].on;
    if (prior && lastDay >= prior && !(after.length && lastDay === stay.lastDay)) throw refuse(400, 'after_last_day', `${first}’s last day is ${yearDay(prior)} already. Choose an earlier day. Nothing was saved.`);
    if (!reason) throw refuse(400, 'reason_needed', 'Write why they are leaving. Nothing was saved.');
    const ends = [...moves, ...(comesBack ? [] : after)], own = await ownMemberships(client, memberId, ['active', 'hold', 'past_due', 'pending_cancel']);
    if (ends.some(one => !own.includes(one.membershipId))) throw refuse(409, 'shared', `${first} shares one membership with a brother or sister. Change it on the student’s page. Nothing was saved.`);
    let ended = false;
    for (const one of ends) {
      // Today is still a day they come. Over already, or they never begin: it ends now.
      if (lastDay >= today && !(one.startsOn && lastDay < one.startsOn)) continue;
      await endMembership(client, { membershipId: one.membershipId, endsOn: lastDay, today });
      ended = true;
    }
    if (further) {
      const from = plusDays(stay.lastDay!, 1);
      if (await taken(client, setup, from, now, null, lastDay) >= setup.spots) {
        throw new GnRefusal(409, 'full', `After School is full from ${shortDay(from)}, because the spot of ${first} was free from then on. ${isManager(actor) ? 'Raise the number of spots first' : 'Ask a manager to raise the number of spots'}, or keep ${shortDay(stay.lastDay!)} as the last day. Nothing was saved.`, async db => ({ spots: await spotsView(db, setup, ctx) }));
      }
    }
    const goOn = ends.filter(one => lastDay >= today && !(one.startsOn && lastDay < one.startsOn)).map(one => one.membershipId);
    if (goOn.length) await scheduleMemberCancelIn(client, { memberId, locationId: PLACE, effectiveOn: plusDays(lastDay, 1), reason, actorEmail: actor.email, today, membershipIds: goOn });
    if (ended) await client.query(
      `update members m set status = 'cancelled', cancel_reason = $2, canceled_on = $3::date, hold_reason = null, hold_resume_on = null, status_changed_at = now()
        where m.id = $1 and not exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id where mm.member_id = m.id and ms.status::text in ('trial', 'active', 'hold', 'past_due', 'pending_cancel'))`, [memberId, reason, lastDay]);
    await audit(client, { by: actor.email, action: 'gn_after_school_leaving', entity: 'gn_after_school', id: stay.membershipId, locationId: PLACE, text: `${first}’s last day in After School is ${shortDay(lastDay)}: ${reason}.${back ? comesBack ? ` ${first} is back on ${shortDay(back)}.` : ` ${first} does not come back on ${shortDay(back)}.` : ''}`, more: { memberId } });
    return { setup, backOn: comesBack ? back : null };
  });
  const spots = await spotsView(pool, setup, ctx);
  return { status: 200, body: { lastDay, freeFrom: later(plusDays(lastDay, 1), today), backOn, firstInLine: spots.firstInLine, spots } };
}
