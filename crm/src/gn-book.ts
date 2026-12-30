/**
 * Booking Go Ninja camp weeks, no-school days, and Parent Night Out on goninja.net. No login.
 *
 *   GET  /v1/public/camp-booking/switches                which programs are open, for the notice
 *   GET  /v1/public/camp-booking/open?locationId=        dates, spots left, and prices for today
 *   GET  /v1/public/camp-booking/pay-config?locationId=
 *   POST /v1/public/camp-booking/quote
 *   POST /v1/public/camp-booking/pay                     charge once, for every child and date or for none
 *   GET  /v1/public/camp-booking/orders/:key
 *   GET  /v1/public/camp-booking/family/:code            the private page of one booking
 *   POST /v1/public/camp-booking/family/:code/children/:id, /waiver, /move
 *   POST /v1/public/camp-booking/family/:code/credits/:id   a free credit pays for another date
 *   GET  /v1/public/camp-booking/prefill                 a signed-in family's parent contact and children
 *
 * docs/crm/GN-CAMP-BOOKING.md is the agreement with the pages. The browser names dates, people,
 * and a card token. Prices, spots, the fee, and who is in After School are read here. No answer
 * says who is on a list, and Pay answers for a child who is on a date as for a card that was
 * refused (what is left of a sign is in gn-orders.ts). The After School price is the one thing that
 * says a child is in After School, so it is given only when the name, the birth date, and a parent's
 * phone or email are all the ones on file. The private page works when booking is off, takes nobody
 * off, and gives nothing back. It books one thing: a date for a free credit the family has.
 */
import { createHash } from 'node:crypto';
import { cleanEmail, cleanName } from './events-public.ts';
import { audit, refuseCards, type Answer } from './gn-access.ts';
import { careOf, careVersion, missingOf, readCare, readWaiver, saysAll, signaturesOf, type Care } from './gn-answers.ts';
import { creditDate, findCredits, putOnWithCredit, type Credit } from './gn-credits.ts';
import { lockLiveKid } from './gn-kids.ts';
import {
  campAnswer, campClaimKey, campConfirmation, chargeCamp, isSamePress, loadCampOrder, orderPlaces, pickupWords, placeView, quoteCamp, readCampOrder, samePress, type Buyer, type CampOrder, type OrderChild, type Place,
} from './gn-orders.ts';
import {
  agesOf, agesWords, bookingOff, bookSettings, CampRefusal, DISPLAY_MIN_AGE, goodToKnow, hasCredits, inTime, loadPrices, MAX_AGE, MIN_AGE, onWebsite, owedBack, priceOf, programsOn, publicAgesOf, refundRules, refundText, refundWords, stepWords, type BookSettings,
} from './gn-prices.ts';
import { findSessions, readSession, type Session } from './gn-sessions.ts';
import { keepOrHold, whoCounts } from './gn-told.ts';
import { ageOn, GN_LOCATIONS, isDay, isGnLocation, isKind, isWeekly, KIND_NAMES, KINDS, nameWords, placeWords, sameName, signUpWords, tidy, weekdayWords, whenWords, type GnLocation, type Kind } from './gn-words.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { withTags } from './order-source.ts';
import { readPhone, readWords, refuseCardNumbers } from './party-book.ts';
import type { PartyDeps } from './party-orders.ts';
import { NOTHING, partyCardForm, type PartyEnv } from './party-times.ts';
import { PARTY_EMAIL, PARTY_PHONE, PARTY_TEXT, partyPlace } from './party-words.ts';
import { assertCaptcha, assertRateLimit } from './public-guard.ts';
import { isUuid, withTx, type SqlPool } from './query.ts';
import { readOpaqueData } from './staff-payment-vault.ts';
import type { Actor } from './auth.ts';
import { lookupParentByEmail } from './parent-identity.ts';

export const CAMP_BASE = 'camp-booking';
const MOST_CHILDREN = 6;
const MOST_PLACES = 40;
const contacts = { phone: PARTY_PHONE, text: PARTY_TEXT, email: PARTY_EMAIL };
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const bad = (code: string, message: string, ref?: string) => new CampRefusal(400, code, message, ref ? { ref } : {});

// ---------------------------------------------------------------------------
// What somebody typed. The desk uses the same checks.
// ---------------------------------------------------------------------------

export function readLocation(value: unknown): GnLocation {
  if (!isGnLocation(value)) throw bad('bad_location', 'Choose Go Ninja Waunakee or Go Ninja Verona.');
  return value;
}

export const readBuyer = (value: unknown): Buyer => {
  const buyer = isObject(value) ? value : {};
  return { name: cleanName(buyer.name, 'Your name'), email: cleanEmail(buyer.email), phone: readPhone(buyer.phone) };
};
/** A card number in any box is refused before anything is saved, also in the middle of a note. */
function noCards(body: Record<string, unknown>): void {
  // `version` is a code this page was given. By chance it can be all digits. It is only compared, never saved.
  const { key, version, opaqueData, captchaToken, ...typed } = body;
  refuseCardNumbers({ ...body, version: null });
  try { refuseCards(typed); } catch { throw bad('card_not_allowed', 'Card numbers are not accepted here. Take the card number out of the text.'); }
}

/** While the family is still choosing: whatever is there and right. */
const maybeBuyer = (value: unknown) => {
  const buyer = isObject(value) ? value : {};
  const email = tidy(buyer.email).toLowerCase(), phone = tidy(buyer.phone);
  return email || phone ? { email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '', phone } : null;
};

const childName = (value: unknown, label: string, ref: string): string => {
  const name = tidy(value);
  if (!name || name.length > 40 || /[@<>]|\d{4}/.test(name)) throw bad('bad_child', `Type the child’s ${label}.`, ref);
  return name;
};

/** `complete`: paying, so names and birth dates have to be there. The desk may give an age instead. */
export function readChildren(value: unknown, today: string, options: { complete: boolean; desk?: boolean }): OrderChild[] {
  if (!Array.isArray(value) || !value.length || !value.every(isObject)) throw bad('no_places', 'Choose a child and at least one date.');
  if (value.length > MOST_CHILDREN) throw bad('too_many', `One payment can have up to ${MOST_CHILDREN} children. Pay for the others after.`);
  const refs = new Set<string>();
  const children = value.map((row, index): OrderChild => {
    const ref = tidy(row.ref) || String(index + 1);
    if (ref.length > 40 || refs.has(ref)) throw bad('bad_child', 'Refresh the page and start again.');
    refs.add(ref);
    const named = options.complete || tidy(row.first) || tidy(row.last);
    const first = named ? childName(row.first, 'first name', ref) : '', last = named && (options.complete || tidy(row.last)) ? childName(row.last, 'last name', ref) : '';
    const birthDate = row.birthDate == null || row.birthDate === '' ? null : row.birthDate;
    if (birthDate !== null && (!isDay(birthDate) || birthDate > today || ageOn(birthDate, today)! > MAX_AGE)) throw bad('bad_birth_date', `Check the birth date${first ? ` of ${first}` : ''}.`, ref);
    const age = options.desk && row.age != null && row.age !== '' ? Number(row.age) : null;
    if (age !== null && (!Number.isInteger(age) || age < 0 || age > MAX_AGE)) throw bad('bad_age', `Type the age in years, 0 to ${MAX_AGE}.`, ref);
    const onFile = options.desk && (row.kidId || row.memberId);
    if (options.complete && !birthDate && age === null && !onFile) throw bad('bad_birth_date', `Type the birth date of ${first}.`, ref);
    const ids = Array.isArray(row.sessionIds) ? row.sessionIds.map(String) : [];
    if (options.complete && !ids.length) throw bad('no_places', `Choose at least one date for ${first}.`, ref);
    if (!ids.every(isUuid)) throw new CampRefusal(409, 'not_open', `One of these dates cannot be booked any more. ${NOTHING}`, { sessionIds: ids.filter(id => !isUuid(id)) });
    if (new Set(ids).size !== ids.length) throw bad('same_twice', `${first || 'A child'} is on the same date twice.`, ref);
    return { ref, first, last, birthDate, age, sessionIds: ids, afterSchool: row.afterSchool === true, care: null, kidId: null, memberId: null, special: null };
  });
  const places = children.reduce((sum, child) => sum + child.sessionIds.length, 0);
  if (!places) throw bad('no_places', 'Choose at least one date.');
  if (places > MOST_PLACES) throw bad('too_many', `One payment can have up to ${MOST_PLACES} dates. Pay for the others after.`);
  // The rule of the lists: capitals, accents, and marks do not make another child.
  const names = children.filter(child => child.first && child.last).map(child => `${child.first} ${child.last}`);
  if (names.some((name, i) => names.slice(0, i).some(other => sameName(other, name)))) throw bad('same_twice', 'Two children have the same name. Put all dates of one child together.');
  return children;
}

/**
 * Ages on the first day of each date, for the website. The desk may book a younger child: its page only says so.
 * A class has its own ages, a youngest and an oldest, and they count on the day of the first class.
 */
export function checkAges(children: OrderChild[], sessions: Iterable<Session>): void {
  const all = [...sessions];
  for (const child of children.filter(one => one.birthDate)) {
    for (const session of all.filter(one => child.sessionIds.includes(one.id))) {
      const age = ageOn(child.birthDate, session.from)!, ages = agesOf(session);
      if (age >= ages.min && (ages.max == null || age <= ages.max)) continue;
      const shown = publicAgesOf(session);
      const what = isWeekly(session.kind) ? `${session.name} is for ${agesWords(shown)}` : `${KIND_NAMES[session.kind]} is for ${agesWords(shown)}`;
      throw bad('bad_age', `${what}. ${child.first} is ${age} on ${isWeekly(session.kind) ? 'the day of the first class' : session.from === session.to ? 'that day' : 'the first day'}. Text us at ${PARTY_TEXT}, and we will look at it with you.`, child.ref);
    }
  }
}

/** Every refusal on the way to paying says that nothing was charged, and which part it is about. */
export async function campAnswers(run: () => Promise<Answer>): Promise<Answer> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof CrmError)) throw err;
    const message = err.code === 'payment_being_checked' || /charged/i.test(err.message) ? err.message : `${err.message} ${NOTHING}`;
    return { status: err.status, body: { error: { code: err.code, message }, ...(err instanceof CampRefusal ? err.more : {}) } };
  }
}

// ---------------------------------------------------------------------------
// What can be booked.
// ---------------------------------------------------------------------------

type Input = { method: string; parts: string[]; search: URLSearchParams; body: Record<string, unknown>; pool: SqlPool; env: PartyEnv; clientIp?: string; deps?: PartyDeps; verifySession?: () => Promise<Actor> };
type Ctx = Input & { today: string; now: Date; deps: PartyDeps; ip: string };

/** A signed-in family. Nobody else. Medical notes never leave this answer for an unsigned visitor. */
async function prefill(ctx: Ctx): Promise<Answer> {
  if (!ctx.verifySession) return { status: 200, body: { signedIn: false } };
  let actor: Actor;
  try { actor = await ctx.verifySession(); } catch { return { status: 200, body: { signedIn: false } }; }
  if (actor.role !== 'guardian' && actor.role !== 'member') return { status: 200, body: { signedIn: false } };
  const match = await lookupParentByEmail(ctx.pool as unknown as { query: SqlPool['query'] }, actor.email);
  const familyId = match?.familyIds.find(id => actor.familyIds.includes(id)) || actor.familyIds[0] || '';
  if (!familyId) return { status: 200, body: { signedIn: false } };
  const guardian = (await ctx.pool.query(
    `select g.first_name, g.last_name, g.email, g.phone from guardian_families gf join guardians g on g.id = gf.guardian_id
      where gf.family_id = $1 order by (gf.role = 'payer') desc, g.first_name, g.id limit 1`, [familyId])).rows[0];
  const members = (await ctx.pool.query(
    `select m.first_name, m.last_name, m.birth_date::text as birth_date, k.medical_notes
       from members m left join gn_kids k on k.member_id = m.id and k.joined_to is null
      where m.family_id = $1 and m.location_id in ('goninjaW', 'goninjaV') and m.status::text not in ('cancelled', 'inactive')
      order by m.first_name, m.last_name, m.id`, [familyId])).rows;
  const campKids = (await ctx.pool.query(
    `select first_name, last_name, birth_date::text as birth_date, medical_notes, parent_name, parent_phone, parent_email
       from gn_kids where joined_to is null and member_id is null
        and (lower(coalesce(parent_email, '')) = lower($1) or ($2 <> '' and regexp_replace(coalesce(parent_phone, ''), '\\D', '', 'g') like '%' || $2))
      order by first_name, last_name, id`,
    [actor.email, String(guardian?.phone ?? '').replace(/\D/g, '').slice(-10)])).rows;
  const children = [...members, ...campKids].map(row => ({
    first: String(row.first_name || ''), last: String(row.last_name || ''), birthDate: row.birth_date || null, medicalNotes: row.medical_notes ? String(row.medical_notes) : '',
  })).filter((row, i, all) => row.first && all.findIndex(one => one.first === row.first && one.last === row.last && one.birthDate === row.birthDate) === i);
  const parent = {
    name: guardian ? `${guardian.first_name} ${guardian.last_name}`.trim() : '',
    email: String(guardian?.email || actor.email || ''),
    phone: String(guardian?.phone || campKids[0]?.parent_phone || ''),
  };
  return { status: 200, body: { signedIn: true, parent, children } };
}

async function switches({ pool, env, today, now }: Ctx): Promise<Answer> {
  const programs: Record<string, Record<Kind, boolean>> = {};
  for (const id of GN_LOCATIONS) programs[id] = await programsOn(pool, env, await bookSettings(pool, id), today, now);
  return { status: 200, body: { programs } };
}

async function open({ pool, env, today, now, search }: Ctx): Promise<Answer> {
  const locationId = readLocation(search.get('locationId')), kind = search.get('kind');
  if (kind !== null && !isKind(kind)) throw bad('bad_kind', 'Choose Summer Camp, a no-school day, Parent Night Out, or Movement Academy.');
  const settings = await bookSettings(pool, locationId), on = await programsOn(pool, env, settings, today, now), book = await loadPrices(pool);
  const kinds = KINDS.filter(one => on[one] && (!kind || one === kind));
  // A class that starts today is still there until its first class starts. Every other date ends the day before.
  const sessions = kinds.length ? (await findSessions(pool, `s.location_id = $1 and s.kind = any($2::text[]) and s.status = 'on' and s.book_open and d.first_day::date >= $3::date`, [locationId, kinds, today])).filter(session => onWebsite(session, today, now)) : [];
  return {
    status: 200,
    body: {
      on: kinds.length > 0, locationId, school: partyPlace(locationId).school, today,
      programs: KINDS.filter(one => !kind || one === kind).map(one => ({
        kind: one, name: KIND_NAMES[one], on: on[one], minAge: MIN_AGE[one], displayMinAge: DISPLAY_MIN_AGE[one], maxAge: MAX_AGE, goodToKnow: goodToKnow(one), refundWords: refundWords(one, settings.refundDays),
        early: book.steps(locationId, one).filter(step => step.until >= today).map(step => ({ ...step, words: stepWords(step) })),
      })),
      sessions: sessions.flatMap(session => {
        const price = priceOf(book, session, today, { inAfterSchool: false });
        if (!price) return [];
        const student = priceOf(book, session, today, { inAfterSchool: true })!, { signUp, words } = signUpWords(session.taken, session.spots);
        return [{
          sessionId: session.id, kind: session.kind, name: session.name, when: whenWords(session), from: session.from, to: session.to, days: session.days, start: session.days[0].start, end: session.days[0].end,
          left: Math.max(0, session.spots - session.taken), full: signUp !== 'open', words: signUp === 'open' ? words : 'Full.',
          listCents: price.listCents, priceCents: price.cents, offWords: price.words, afterSchoolCents: student.kind === 'after_school' ? student.cents : null,
          // The ages of this date itself. A weekly class also says its weekday and every day it meets.
          minAge: agesOf(session).min, maxAge: agesOf(session).max,
          ...(isWeekly(session.kind) ? { weekly: true, weekday: weekdayWords(session.days)?.replace(/s$/, '') ?? null, classCount: session.days.length, classDates: session.days.map(day => day.on) } : {}),
        }];
      }),
      refund: { days: settings.refundDays, words: refundText(kinds.length ? kinds : [...KINDS], settings.refundDays), rules: refundRules(kinds.length ? kinds : [...KINDS], settings.refundDays) }, waiver: settings.waiver, ...contacts,
    },
  };
}

/** What the website may book: the program is on, the date is open, and it has not begun. */
async function websiteRule({ pool, env, today, now }: Ctx, settings: BookSettings) {
  const on = await programsOn(pool, env, settings, today, now);
  if (!KINDS.some(kind => on[kind])) throw bookingOff();
  return (session: Session) => on[session.kind] && onWebsite(session, today, now);
}

const QUOTES = 200;
async function quoteLimit({ pool, env }: Ctx, who: string, endpoint: string): Promise<void> {
  try { await assertRateLimit(pool, env, { ip: who, endpoint, limit: QUOTES }); } catch (err) {
    if (!(err instanceof CrmError) || err.status !== 429) throw err;
    const seconds = Number(env.PUBLIC_RATE_WINDOW_SEC) || 600;
    const row = (await pool.query(`select extract(epoch from min(created_at) + ($2 || ' seconds')::interval - now()) as wait from public_rate_events where bucket_key = $1 and created_at > now() - ($2 || ' seconds')::interval`, [`${endpoint}|${who.slice(0, 120)}`, String(seconds)])).rows[0];
    const minutes = Math.max(1, Math.ceil(Number(row?.wait ?? seconds) / 60));
    throw new CampRefusal(429, 'rate_limited', `The total changed very often. Wait ${minutes === 1 ? '1 minute' : `${minutes} minutes`}, then press Try again. ${NOTHING}`);
  }
}

async function quote(ctx: Ctx): Promise<Answer> {
  const { pool, env, body, today, ip } = ctx;
  // Every tick of a date asks again, so a family that looks around needs many.
  await quoteLimit(ctx, ip, 'camp-quote:ip');
  const locationId = readLocation(body.locationId), children = readChildren(body.children, today, { complete: false }), buyer = maybeBuyer(body.buyer);
  if (buyer?.email) await quoteLimit(ctx, buyer.email, 'camp-quote:email');
  const may = await websiteRule(ctx, await bookSettings(pool, locationId));
  checkAges(children, await findSessions(pool, 's.id = any($1::uuid[])', [children.flatMap(child => child.sessionIds)]));
  return { status: 200, body: { ...await quoteCamp(pool, { locationId, children, buyer, today, channel: 'online', may }) } };
}

const childKey = (child: OrderChild) => createHash('sha256').update(`camp-child:${nameWords(`${child.first} ${child.last}`).join('')}`).digest('hex').slice(0, 32);
const DECLINES_PER_HOUR = 10;
/** Someone trying stolen cards shows up as declines. One location stops for a while, not both. */
async function assertMayPay({ pool, env, body, ip, deps }: Ctx, email: string, locationId: string, children: OrderChild[]): Promise<void> {
  await assertCaptcha(env, String(body.captchaToken || ''), ip, deps.fetch as Parameters<typeof assertCaptcha>[3]);
  await assertRateLimit(pool, env, { ip: email, endpoint: 'camp-pay:email', limit: 8 });
  await assertRateLimit(pool, env, { ip, endpoint: 'camp-pay:ip', limit: 12 });
  // For each child too, whatever email is typed. The name is not written there.
  for (const child of children) await assertRateLimit(pool, env, { ip: childKey(child), endpoint: 'camp-pay:child', limit: 6 });
  await assertRateLimit(pool, env, { ip: locationId, endpoint: 'camp-pay:location', limit: 60 });
  const declined = (await pool.query(`select count(*)::int as n from gn_orders where location_id = $1 and channel = 'online' and status = 'declined' and (held_until is null or held_until <= clock_timestamp()) and created_at > now() - interval '1 hour'`, [locationId])).rows[0];
  if (Number(declined.n) >= DECLINES_PER_HOUR) throw new CampRefusal(429, 'rate_limited', `Paying online is paused for a little while. ${NOTHING} Text us at ${PARTY_TEXT}.`);
}

async function pay(ctx: Ctx): Promise<Answer> {
  const { body, pool, env, deps, today } = ctx;
  noCards(body);
  const claimKey = campClaimKey(body.key), locationId = readLocation(body.locationId), buyer = readBuyer(body.buyer);
  const children = readChildren(body.children, today, { complete: true });
  // Asked before anything else: the spots may be gone, by this very payment, since the first press.
  const known = async (order: CampOrder): Promise<Answer> => {
    if (!(await isSamePress(pool, order, { channel: 'online', locationId, email: buyer.email, children }))) throw new CampRefusal(409, 'key_in_use', 'Refresh the page and start again.');
    return campAnswer(pool, order, deps);
  };
  const earlier = await readCampOrder(pool, claimKey);
  if (earlier) return known(earlier);
  if (body.agreed !== true) throw bad('must_agree', 'Read when you get money back and check the box.');
  for (const [index, child] of children.entries()) child.care = readCare((body.children as Record<string, unknown>[])[index].care, child);
  return samePress(pool, claimKey, known, async () => {
    const settings = await bookSettings(pool, locationId), may = await websiteRule(ctx, settings);
    checkAges(children, await findSessions(pool, 's.id = any($1::uuid[])', [children.flatMap(child => child.sessionIds)]));
    const waiver = body.waiver ? readWaiver(settings, body.waiver) : null;
    const opaqueData = readOpaqueData({ opaqueData: body.opaqueData });
    await assertMayPay(ctx, buyer.email, locationId, children);
    return chargeCamp(pool, env, deps, { claimKey, locationId, channel: 'online', buyer, children, waiver, today, expectedTotalCents: body.expectedTotalCents, opaqueData, recordedBy: 'Online', may });
  });
}

// ---------------------------------------------------------------------------
// The private page of one booking.
// ---------------------------------------------------------------------------

const gone = () => new CampRefusal(404, 'not_found', `This link does not work. Check that you have all of it, or text us at ${PARTY_TEXT}.`);

async function familyOrder(pool: SqlPool, code: string): Promise<CampOrder> {
  const order = /^[0-9a-f]{64}$/.test(code) ? await loadCampOrder(pool, 'family_code', code) : null;
  if (order?.status !== 'paid') throw gone();
  return order;
}

const ORDER_KIDS = `select c.*, c.id::text as id, c.birth_date::text as birth_date, c.no_allergies_on::text as no_allergies_on, c.kid_id::text as kid_id from gn_order_kids c`;
/** A no-school day or a night moves until 24 hours before. After that there is a credit. */
const canAsk = (place: Place, { today, now }: Pick<Ctx, 'today' | 'now'>) => place.status === 'on' && place.session.from > today && (!hasCredits(place.session.kind) || inTime(place.session, now, 0));

/** The settings of each location, the one of the payment first. */
async function bothPlaces(pool: SqlPool, first: GnLocation): Promise<Map<GnLocation, BookSettings>> {
  return new Map(await Promise.all([first, ...GN_LOCATIONS.filter(id => id !== first)].map(async id => [id, await bookSettings(pool, id)] as const)));
}
const waiverAt = (settings: BookSettings) => { const place = partyPlace(settings.locationId); return settings.waiver && { ...settings.waiver, locationId: settings.locationId, school: place.school, placeName: place.placeName }; };

async function familyPage(ctx: Ctx, order: CampOrder): Promise<Answer> {
  const { pool, today, now, deps } = ctx;
  const all = await bothPlaces(pool, order.locationId), settings = all.get(order.locationId)!, places = await orderPlaces(pool, order.id);
  const kids = (await pool.query(`${ORDER_KIDS} where c.order_id = $1 order by c.n`, [order.id])).rows;
  const base = await campConfirmation(pool, order, places, deps), who = await whoCounts(pool, order.id);
  // Any date of the same programs with room, on the website or not: staff look at it and call.
  const moving = [...new Set(places.filter(place => canAsk(place, ctx)).map(place => place.session.kind))];
  const dates = moving.length ? (await findSessions(pool, `s.location_id = $1 and s.kind = any($2::text[]) and s.status = 'on' and d.first_day::date > $3::date`, [order.locationId, moving, today])).filter(one => one.taken < one.spots) : [];
  const credits = (await findCredits(pool, 'c.order_item_id = any($1::uuid[])', [places.map(place => place.itemId)])).filter(credit => !credit.moneyBack || credit.state === 'used');
  const used = await usedWith(pool, credits), openFor = await creditDates(ctx, credits);
  const asked = new Map((await findSessions(pool, 's.id = any($1::uuid[])', [places.map(place => place.asked?.sessionId).filter(Boolean)])).map(session => [session.id, session]));
  const bookedOf = (kidId: string) => credits.filter(credit => used.has(credit.usedSpotId ?? '') && places.some(place => place.orderKidId === kidId && place.itemId === credit.itemId));
  // Each location is another company with its own waiver, so a signature counts only for the dates there.
  const papers = new Map(kids.map(kid => {
    const signed = signaturesOf(kid, order.locationId), at = [...new Set([...(places.some(place => place.orderKidId === kid.id && place.status === 'on') ? [order.locationId] : []), ...bookedOf(kid.id).map(credit => used.get(credit.usedSpotId!)!.locationId)])];
    return [String(kid.id), at.map(id => {
      const one = signed.find(signature => signature.at === id), place = partyPlace(id);
      return { locationId: id, school: place.school, placeName: place.placeName, state: one ? 'signed' as const : all.get(id)!.waiver ? 'needed' as const : 'at_desk' as const, signedOn: one ? chicagoToday(one.on) : null, signer: one?.signer ?? null };
    })] as const;
  }));
  const toSign = [...all.values()].filter(one => kids.some(kid => papers.get(String(kid.id))!.some(paper => paper.locationId === one.locationId && paper.state === 'needed')))
    .map(one => ({ ...waiverAt(one)!, children: kids.filter(kid => papers.get(String(kid.id))!.some(paper => paper.locationId === one.locationId && paper.state === 'needed')).map(kid => String(kid.first_name)) }));
  return {
    status: 200,
    body: {
      // `waiver` is the one to sign now, also for a page from before there could be two. `waivers` is all of them.
      ...base, today, waiver: toSign[0] ?? waiverAt(settings), waivers: toSign,
      children: kids.map(kid => {
        const mine = places.filter(place => place.orderKidId === kid.id), care = careOf(kid), paper = papers.get(String(kid.id))!, needed = paper.some(one => one.state === 'needed');
        const signed = signaturesOf(kid, order.locationId).find(one => !paper.length || paper.some(at => at.locationId === one.at));
        const booked = bookedOf(kid.id), comes = mine.some(place => place.status === 'on') || booked.length > 0;
        return {
          id: kid.id, first: kid.first_name, last: kid.last_name, ...pickupWords(who.get(kid.id)?.payer !== false), answers: care, version: careVersion(care), who: { pickup: who.get(kid.id)?.pickup ?? [], mayNot: who.get(kid.id)?.mayNot ?? [], emergency: who.get(kid.id)?.emergency ?? null }, missing: comes ? missingOf(care, { needed, signed: false }) : [],
          waiver: needed ? 'needed' : signed ? { signedOn: chicagoToday(signed.on), signer: signed.signer } : !comes && settings.waiver ? 'needed' : 'at_desk', waivers: paper,
          places: [...mine.map(place => {
            const to = place.asked?.sessionId ? asked.get(place.asked.sessionId) : null, credit = credits.find(one => one.itemId === place.itemId);
            const back = owedBack(place.session, now, settings.refundDays, { how: 'card', cents: place.paidCents, wentBackCents: place.wentBackCents, usedMove: place.usedMove });
            return {
              ...placeView(place), canAskToMove: canAsk(place, ctx), refund: place.status === 'on' ? { daysAhead: back.daysAhead, all: back.all, credit: back.credit, words: back.words, family: back.family } : null,
              credit: credit ? { id: credit.id, state: credit.state, words: creditWords(credit, used.get(credit.usedSpotId ?? '')) } : null,
              asked: place.asked ? { sessionId: to?.id ?? null, when: to ? placeWords(to) : null, note: place.asked.note, at: place.asked.at } : null,
            };
          }),
          // A date that was booked with a free credit. Nothing was paid for it, so it has no item, and it can be at the other location.
          ...booked.map(credit => {
            const session = used.get(credit.usedSpotId!)!, back = owedBack(session, now, settings.refundDays, { how: 'credit', cents: 0, wentBackCents: 0, usedMove: false });
            return {
              itemId: null, creditId: credit.id, sessionId: session.id, kind: session.kind, name: session.name, when: whenWords(session), from: session.from, to: session.to, start: session.days[0].start, end: session.days[0].end, status: 'on', paidCents: 0, wentBackCents: 0,
              withCredit: true, where: partyPlace(session.locationId).placeName, address: partyPlace(session.locationId).address, canAskToMove: false, refund: { daysAhead: back.daysAhead, all: false, credit: back.credit, words: back.words, family: back.family }, credit: null, asked: null,
            };
          })],
        };
      }),
      creditDates: openFor.map(creditDate),
      moveTo: dates.map(session => ({ sessionId: session.id, kind: session.kind, name: session.name, when: whenWords(session), words: signUpWords(session.taken, session.spots).words })),
    },
  };
}

/** The date each used credit pays for, by its spot. */
async function usedWith(pool: SqlPool, credits: Credit[]): Promise<Map<string, Session>> {
  const rows = (await pool.query(`select id::text as id, session_id::text as session_id from gn_spots where id = any($1::uuid[]) and status = 'on'`, [credits.map(credit => credit.usedSpotId).filter(Boolean)])).rows;
  const sessions = new Map((rows.length ? await findSessions(pool, 's.id = any($1::uuid[])', [rows.map(row => row.session_id)]) : []).map(session => [session.id, session]));
  return new Map(rows.map(row => [String(row.id), sessions.get(row.session_id)!]));
}
const creditWords = (credit: Credit, on: Session | undefined): string => (credit.state === 'used' ? `The free credit for this date is used${on ? `: ${placeWords(on)}` : ''}.` : `${credit.child.split(' ')[0]} has one free ${credit.program} date. It has no end date.`);
/** What the website books: the program is on at that location, the date is open, and it has not begun. A credit needs no card, so nothing about cards is asked. */
async function creditRule({ pool, today, now }: Pick<Ctx, 'pool' | 'today' | 'now'>): Promise<(session: Session) => boolean> {
  const all = new Map(await Promise.all(GN_LOCATIONS.map(async id => [id, await bookSettings(pool, id)] as const)));
  return session => { const settings = all.get(session.locationId)!; return settings.campsOn && settings.on[session.kind] && onWebsite(session, today, now); };
}
/** Dates at both locations for the credits nobody used yet. */
async function creditDates(ctx: Ctx, credits: Credit[]): Promise<Session[]> {
  const open = credits.filter(credit => credit.state === 'open'), kinds = [...new Set(open.map(credit => credit.kind))], from = new Set(open.map(credit => credit.fromSessionId));
  if (!kinds.length) return [];
  const may = await creditRule(ctx);
  return (await findSessions(ctx.pool, `s.kind = any($1::text[]) and s.status = 'on' and d.first_day::date > $2::date`, [kinds, ctx.today])).filter(session => may(session) && session.taken < session.spots && !from.has(session.id));
}

const CREDIT_NO = `We could not book this date online. Your free credit is still there. Text us at ${PARTY_TEXT}.`;
/** One press books one date, and the same press again changes nothing. Why a date is refused is said only when it says nothing about who is on a list. */
async function useCredit(ctx: Ctx, order: CampOrder, creditId: string): Promise<void> {
  const { pool, body } = ctx, sessionId = String(body.sessionId ?? '');
  const mine = isUuid(creditId) ? (await pool.query(`select 1 from gn_credits c join gn_order_items i on i.id = c.order_item_id where c.id = $1 and i.order_id = $2`, [creditId, order.id])).rowCount : 0;
  if (!mine) throw gone();
  if (!isUuid(sessionId)) throw bad('no_places', 'Choose a date.');
  const may = await creditRule(ctx);
  try {
    await withTx(pool, client => putOnWithCredit(client, { creditId, sessionId, by: 'Online', how: ' on the website', refuseDate: to => { if (!may(to)) throw new CampRefusal(409, 'not_open', 'This date cannot be booked any more. Your free credit is still there. Choose another date.'); } }));
  } catch (err) {
    if (!(err instanceof CrmError)) throw err;
    if (err.code === 'full') throw new CampRefusal(409, 'full', 'The last spot on this date was just taken. Your free credit is still there. Choose another date.');
    if (err.code === 'used' || err.code === 'changed') throw new CampRefusal(409, 'changed', 'This free credit was used already. Look at the dates on this page.');
    if (err instanceof CampRefusal) throw err;
    throw new CampRefusal(409, 'credit_no', CREDIT_NO);
  }
}

const CHANGED = 'Somebody changed this just now. Look again, then save.';
/**
 * The answers of one child, on this page and on the child the staff lists show. The child is locked
 * first, as everywhere. `version` is what the page showed: two parents can have it open, and the
 * older page would put its older answers back. An allergy is only taken back, or loses a word, when
 * the page asked and says so (`allergyGone`). A page from before all this sends no version. It may
 * save, but never so that a written allergy is gone.
 */
async function saveChild(ctx: Ctx, order: CampOrder, childId: string): Promise<void> {
  const { pool, body } = ctx;
  const seen = isUuid(childId) ? (await pool.query(`${ORDER_KIDS} where c.id = $1 and c.order_id = $2`, [childId, order.id])).rows[0] : null;
  if (!seen) throw gone();
  await withTx(pool, async client => {
    const kid = seen.kid_id ? await lockLiveKid(client, seen.kid_id) : null;
    await client.query(`select id from gn_order_kids where id = $1 for update`, [childId]);
    const row = (await client.query(`${ORDER_KIDS} where c.id = $1`, [childId])).rows[0], before = careOf(row);
    if (body.version !== undefined && body.version !== careVersion(before)) throw new CampRefusal(409, 'changed', CHANGED);
    const care: Care = readCare(isObject(body.care) ? body.care : body, { ref: childId, first: row.first_name, last: row.last_name }, { before, mustAnswer: false });
    // An answer that was given can be changed, and never emptied.
    if ((before.allergies || before.noAllergies) && !care.allergies && !care.noAllergies) throw bad('allergies_needed', `Tell us about allergies for ${row.first_name}, or choose “No allergies”.`, childId);
    if (before.emergencyPhone && (!care.emergencyPhone || !care.emergencyName)) throw bad('emergency_needed', `Type the name and phone number of an emergency contact for ${row.first_name}.`, childId);
    if (before.allergies && !saysAll(care.allergies, before.allergies)) {
      if (body.version === undefined) throw new CampRefusal(409, 'changed', `“${before.allergies}” is on file for ${row.first_name}. Reload this page and look again, then save. If it is not right any more, text us at ${PARTY_TEXT}.`);
      if (body.allergyGone !== true) throw new CampRefusal(409, 'allergy_on_file', `“${before.allergies}” is on file. Is that not right any more?`, { ref: childId, allergies: before.allergies });
    }
    await client.query(
      `update gn_order_kids set allergies = $2, no_allergies_on = $3, emergency_name = $4, emergency_phone = $5, pickup = $6::jsonb, may_not = $7::jsonb, medical_notes = $8 where id = $1`,
      [childId, care.allergies, care.noAllergies ? row.no_allergies_on ?? ctx.today : null, care.emergencyName, care.emergencyPhone, JSON.stringify(care.pickup), JSON.stringify(care.mayNot), care.medicalNotes]);
    if (kid) await keepOrHold(client, kid, row, { care, before, by: 'Online', buyerName: order.buyer.name, waivers: [] });
  });
}

/** Children of a booking who come to the other location with a free credit, and nobody signed for that location. */
const COMES_THERE = `not (c.waivers ? $2) and exists (select 1 from gn_order_items i join gn_credits g on g.order_item_id = i.id join gn_spots p on p.id = g.used_spot_id join gn_sessions s on s.id = p.session_id
   where i.order_kid_id = c.id and p.status = 'on' and s.location_id = $2)`;
/**
 * For one location: each one is another company with its own waiver. The page says which one, and a
 * page from before that is known by the version of the words it showed.
 */
async function sign(ctx: Ctx, order: CampOrder): Promise<void> {
  const { pool, body } = ctx, all = await bothPlaces(pool, order.locationId);
  const at = isGnLocation(body.locationId) ? body.locationId : [...all.values()].find(one => one.waiver && one.waiver.version === body.version)?.locationId ?? order.locationId, settings = all.get(at)!, here = at === order.locationId;
  if (!settings.waiver) throw new CampRefusal(409, 'no_waiver', 'You will sign the waiver at the front desk.');
  const signature = readWaiver({ waiver: waiverAt(settings) }, body)!;
  await withTx(pool, async client => {
    const rows = (await client.query(`${ORDER_KIDS} where c.order_id = $1 and ${here ? 'c.waiver_signed_at is null' : COMES_THERE} order by c.kid_id, c.n`, here ? [order.id] : [order.id, at])).rows;
    for (const { id, kid_id: kidId } of rows) {
      const kid = kidId ? await lockLiveKid(client, kidId) : null;
      // Read under the lock: the other parent may be saving the answers now.
      const row = (await client.query(`${ORDER_KIDS} where c.id = $1`, [id])).rows[0];
      const saved = (await client.query(here
        ? `update gn_order_kids set waiver_signed_at = now(), waiver_signer = $2, waiver_version = $3, waiver_text_hash = $4 where id = $1 and waiver_signed_at is null returning *`
        : `update gn_order_kids set waivers = waivers || jsonb_build_object($5::text, jsonb_build_object('at', now(), 'signer', $2::text, 'version', $3::text, 'hash', $4::text)) where id = $1 and not (waivers ? $5) returning *`,
        [row.id, signature.signer, signature.version, signature.hash, ...(here ? [] : [at])])).rows[0];
      if (saved && kid) await keepOrHold(client, kid, row, { care: careOf(row), before: careOf(row), by: 'Online', buyerName: order.buyer.name, waivers: signaturesOf(saved, order.locationId).filter(one => one.at === at) });
    }
  });
}

/** Only a question for staff. It holds no spot and moves nobody. */
async function askToMove(ctx: Ctx, order: CampOrder): Promise<void> {
  const { pool, body, today } = ctx;
  const place = (await orderPlaces(pool, order.id)).find(one => one.itemId === body.itemId);
  if (!place) throw gone();
  if (!canAsk(place, ctx)) throw new CampRefusal(409, 'not_open', `This date cannot be moved here any more. Text us at ${PARTY_TEXT}.`, { sessionIds: [place.session.id] });
  const note = readWords(body.note, 500, 'The note') || null;
  const to = body.sessionId ? await readSession(pool, String(body.sessionId)) : null;
  if (body.sessionId && (!to || to.locationId !== order.locationId || to.kind !== place.session.kind || to.status !== 'on' || to.from <= today || to.id === place.session.id)) throw new CampRefusal(409, 'not_open', 'Choose another date of the same program.', { sessionIds: [String(body.sessionId)] });
  if (!to && !note) throw bad('no_places', 'Choose another date, or write what you need.');
  await withTx(pool, async client => {
    await client.query(`update gn_order_items set move_asked_at = now(), move_asked_session = $2, move_asked_note = $3 where id = $1`, [place.itemId, to?.id ?? null, note]);
    await audit(client, {
      by: 'Online', action: 'gn_move_asked', entity: 'gn_spot', id: place.spotId, locationId: order.locationId, text: `The family asked to move from ${placeWords(place.session)}${to ? ` to ${placeWords(to)}` : ''}.${note ? ` ${note}` : ''}`,
      more: { orderId: order.id, itemId: place.itemId },
    });
  });
}

async function family(ctx: Ctx, parts: string[]): Promise<Answer> {
  const { pool, env, method, ip } = ctx;
  await assertRateLimit(pool, env, { ip, endpoint: 'camp-family:ip', limit: 120 });
  const [code, what, id] = parts, order = await familyOrder(pool, code);
  if (method === 'GET' && parts.length === 1) return familyPage(ctx, order);
  if (method !== 'POST') throw gone();
  noCards(ctx.body);
  if (what === 'children' && parts.length === 3) {
    try { await saveChild(ctx, order, id); } catch (err) {
      // The newest answers come with it, so the page can show them and keep what was typed.
      if (err instanceof CampRefusal && err.code === 'changed') throw new CampRefusal(409, 'changed', err.message, { ref: id, page: (await familyPage(ctx, order)).body });
      throw err;
    }
  }
  else if (what === 'credits' && parts.length === 3) {
    try { await useCredit(ctx, order, id); } catch (err) {
      // With the page as it is now: another date list, or the date the other parent chose.
      if (err instanceof CampRefusal && err.status === 409) throw new CampRefusal(409, err.code, err.message, { page: (await familyPage(ctx, order)).body });
      throw err;
    }
  }
  else if (what === 'waiver' && parts.length === 2) await sign(ctx, order);
  else if (what === 'move' && parts.length === 2) await askToMove(ctx, order);
  else throw gone();
  return familyPage(ctx, order);
}

/** An error of the private page is about words, not money. */
async function plainly(run: () => Promise<Answer>): Promise<Answer> {
  try { return await run(); } catch (err) {
    if (!(err instanceof CampRefusal)) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message }, ...err.more } };
  }
}

/** `now` is only for tests around midnight. */
export async function handleCampBook(input: Input, now = new Date()): Promise<Answer> {
  const { method, parts, pool, env } = input;
  const ctx: Ctx = { ...input, body: isObject(input.body) ? input.body : {}, today: chicagoToday(now), now, deps: input.deps ?? {}, ip: String(input.clientIp || '') };
  const path = parts.slice(3), route = `${method} ${path[0] ?? ''}`;
  if (path[0] === 'family' && path.length > 1) return plainly(() => family(ctx, path.slice(1)));
  if (path.length === 1) {
    if (route === 'GET switches') return switches(ctx);
    if (route === 'GET open') return plainly(() => open(ctx));
    if (route === 'GET prefill') return plainly(() => prefill(ctx));
    if (route === 'POST quote') return campAnswers(() => quote(ctx));
    if (route === 'POST pay') return withTags(pool, 'gn_orders', ctx.body, body => campAnswers(() => pay({ ...ctx, body })));
    if (route === 'GET pay-config') {
      return plainly(async () => {
        const locationId = readLocation(ctx.search.get('locationId')), on = await programsOn(pool, env, await bookSettings(pool, locationId), ctx.today, ctx.now);
        if (!KINDS.some(kind => on[kind])) return { status: 200, body: { ready: false, message: 'Booking on the website is closed right now.' } };
        return { status: 200, body: { ...await partyCardForm(pool, env, locationId, ctx.deps.fetch) } };
      });
    }
  }
  if (route === 'GET orders' && path.length === 2) {
    return campAnswers(async () => {
      const order = await readCampOrder(pool, campClaimKey(path[1]));
      if (!order || order.channel !== 'online') throw new CampRefusal(404, 'not_found', `There is no such payment. ${NOTHING}`);
      return campAnswer(pool, order, ctx.deps);
    });
  }
  throw new CampRefusal(404, 'not_found', 'Not found.');
}
