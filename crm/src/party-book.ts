/**
 * Booking a Go Ninja birthday party on the website. No login.
 *
 *   GET  /v1/public/party-booking/open-times?locationId=
 *   GET  /v1/public/party-booking/pay-config?locationId=
 *   POST /v1/public/party-booking/quote      { slotId }
 *   POST /v1/public/party-booking/pay        charge once and book
 *   GET  /v1/public/party-booking/orders/:key
 *   and the guest and host pages, in party-guests.ts
 *
 * The browser names a time, people, and a card token. The price, the fee, the location, and its
 * Authorize.net account are read here. `key` is one press of Pay: the same key never charges
 * twice, and an answer nobody knows is "being checked", never paid and never tried again.
 * Every other path under this base is an old one and answers 410.
 */
import { findCardPayload } from './card-guard.ts';
import { CrmError } from './errors.ts';
import { cleanEmail, cleanName } from './events-public.ts';
import { withTags } from './order-source.ts';
import { handleGuestPath } from './party-guests.ts';
import { chargeParty, partyAnswer, partyClaimKey, quoteParty, readPartyOrder, samePress, type Answer, type PartyDeps, type PartyHost, type PartyOrder } from './party-orders.ts';
import { isFree, NOTHING, partyCardForm, publicBooking, readSlot, slotTaken, tooSoon, whenSql, type Booking, type PartyEnv, type Slot } from './party-times.ts';
import { EXTRA_CHILD_CENTS, INCLUDED_CHILDREN, isPartyLocation, MAX_CHILDREN, PARTY_EMAIL, PARTY_PHONE, PARTY_TEXT, partyPlace, type Child, type PartyDetails } from './party-words.ts';
import { watchUnfinished } from './party-unfinished.ts';
import { assertCaptcha, assertRateLimit } from './public-guard.ts';
import type { SqlPool } from './query.ts';
import { readOpaqueData } from './staff-payment-vault.ts';

const bad = (code: string, message: string) => new CrmError(400, code, message);

// ---------------------------------------------------------------------------
// What somebody typed. The desk uses the same checks.
// ---------------------------------------------------------------------------

/** Every refusal on the way to paying says that nothing was charged. */
export async function sayNothingCharged<T>(run: () => Promise<T> | T): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof CrmError) || err.code === 'payment_being_checked' || /charged/i.test(err.message)) throw err;
    throw new CrmError(err.status, err.code, `${err.message} ${NOTHING}`, err.details);
  }
}

export function readPhone(value: unknown): string {
  const digits = String(value ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (digits.length !== 10) throw bad('bad_phone', 'Enter a 10-digit phone number.');
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

const named = (value: unknown, code: string, label: string): string => {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!text || text.length > 40 || /[@<>]|\d{4}/.test(text)) throw bad(code, `Enter the ${label}.`);
  return text;
};

export function readChildName(child: unknown, who: string): { first: string; last: string } {
  const row = (child && typeof child === 'object' ? child : {}) as Record<string, unknown>;
  return { first: named(row.first, 'bad_child', `first name of ${who}`), last: named(row.last, 'bad_child', `last name of ${who}`) };
}

export function readChild(child: unknown, who: string): Child {
  const name = readChildName(child, who);
  const age = Number((child as Record<string, unknown>).age);
  if (!Number.isInteger(age) || age < 4 || age > 17) throw bad('bad_age', `The age of ${who} has to be 4 to 17.`);
  return { ...name, age };
}

export const readHost = (body: Record<string, unknown>): PartyHost => {
  const host = (body.host && typeof body.host === 'object' ? body.host : {}) as Record<string, unknown>;
  return { name: cleanName(host.name, 'Your name'), email: cleanEmail(host.email), phone: readPhone(host.phone) };
};

/** A card number inside a sentence. The last digit of a real one fits the others, so two phone numbers in a row do not count. */
function hasCardNumber(text: string): boolean {
  return (text.match(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g) || []).some(found => {
    const digits = [...found.replace(/\D/g, '')].reverse().map(Number);
    return digits.reduce((sum, digit, index) => sum + (index % 2 ? (digit * 2 > 9 ? digit * 2 - 9 : digit * 2) : digit), 0) % 10 === 0;
  });
}

export function readWords(value: unknown, most: number, label: string): string {
  const text = String(value ?? '').trim();
  if (text.length > most) throw bad('too_long', `${label} can be up to ${most} letters.`);
  if (hasCardNumber(text)) throw bad('card_not_allowed', `Card numbers are not accepted here. Take it out of ${label.toLowerCase()}.`);
  return text;
}

export function readExpected(value: unknown): number {
  const count = Number(value);
  if (value == null || value === '' || !Number.isInteger(count) || count < 1 || count > MAX_CHILDREN) throw bad('bad_children', `Say how many children you expect, 1 to ${MAX_CHILDREN}.`);
  return count;
}

export const readDetails = (body: Record<string, unknown>, agreedAt: string | null): PartyDetails => ({
  child: readChild(body.child, 'the birthday child'),
  secondChild: body.secondChild ? readChild(body.secondChild, 'the second birthday child') : null,
  allergies: readWords(body.allergies, 500, 'Allergies'), notes: readWords(body.notes, 1000, 'Notes'),
  childrenExpected: readExpected(body.childrenExpected), agreedAt,
});

/** A card number typed into any box is refused before anything is saved. A phone number is not one. */
export function refuseCardNumbers(body: Record<string, unknown>): void {
  if (findCardPayload({ ...body, host: body.host && typeof body.host === 'object' ? { ...body.host, phone: null } : null })) {
    throw bad('card_not_allowed', `Card numbers are not accepted here. ${NOTHING}`);
  }
}

// ---------------------------------------------------------------------------
// Paths.
// ---------------------------------------------------------------------------

export function readLocation(value: unknown): string {
  if (!isPartyLocation(value)) throw bad('bad_location', 'Choose Go Ninja Waunakee or Go Ninja Verona.');
  return value;
}

async function openTimes(pool: SqlPool, env: PartyEnv, locationId: string): Promise<Answer> {
  const { on, settings, price } = await publicBooking(pool, env, locationId);
  if (!on) return { status: 200, body: { on: false, locationId } };
  const times = (await pool.query(
    `select s.id as "slotId", ${whenSql('s')} from party_slots s
      where s.location_id = $1 and s.status = 'open' and s.starts_at > now()
        and (s.starts_at at time zone 'America/Chicago')::date - (now() at time zone 'America/Chicago')::date >= $2
        and not exists (select 1 from party_bookings b where b.slot_id = s.id and b.status not in ('cancelled', 'canceled'))
        and not exists (select 1 from party_orders o where o.slot_id = s.id and o.status = 'checking')
      order by s.starts_at limit 1000`, [locationId, settings.minDaysOnline])).rows;
  return {
    status: 200,
    body: {
      on: true, locationId, school: partyPlace(locationId).school, priceCents: price!.cents, lateFeeCents: settings.lateFeeCents,
      includedChildren: INCLUDED_CHILDREN, maxChildren: MAX_CHILDREN, extraChildCents: EXTRA_CHILD_CENTS, minDaysAhead: settings.minDaysOnline, times,
    },
  };
}

/** The time a family picked, still free, and its location's switch. */
async function pickedTime(pool: SqlPool, env: PartyEnv, slotId: unknown): Promise<{ slot: Slot; booking: Booking }> {
  const slot = await readSlot(pool, slotId);
  if (!slot || !isPartyLocation(slot.locationId)) throw slotTaken();
  const booking = await publicBooking(pool, env, slot.locationId);
  if (!booking.on) throw new CrmError(409, 'booking_off', `Booking on the website is closed right now. ${NOTHING} Call ${PARTY_PHONE} or text ${PARTY_TEXT}.`);
  return { slot, booking };
}

function assertFree(slot: Slot, minDays: number): void {
  if (!isFree(slot)) throw slotTaken();
  if (slot.daysAhead < minDays) throw tooSoon(minDays);
}

const DECLINES_PER_HOUR = 10;

/** Someone trying stolen cards shows up as declines. One location stops for a while, not both. */
async function assertMayPay(pool: SqlPool, env: PartyEnv, input: { email: string; ip: string; locationId: string; captcha: string; fetch?: typeof fetch }): Promise<void> {
  await assertCaptcha(env, input.captcha, input.ip, input.fetch as Parameters<typeof assertCaptcha>[3]);
  await assertRateLimit(pool, env, { ip: input.email, endpoint: 'party-pay:email', limit: 5 });
  await assertRateLimit(pool, env, { ip: input.ip, endpoint: 'party-pay:ip', limit: 8 });
  await assertRateLimit(pool, env, { ip: input.locationId, endpoint: 'party-pay:location', limit: 60 });
  const declined = (await pool.query(
    `select count(*)::int as n from party_orders where location_id = $1 and channel = 'online' and status = 'declined' and created_at > now() - interval '1 hour'`, [input.locationId])).rows[0];
  if (Number(declined.n) >= DECLINES_PER_HOUR) throw new CrmError(429, 'rate_limited', `Paying online is paused for a little while. ${NOTHING} Call ${PARTY_PHONE}.`);
}

type Input = { method: string; parts: string[]; search: URLSearchParams; body: Record<string, unknown>; pool: SqlPool; env: PartyEnv; clientIp?: string; deps?: PartyDeps };

async function pay(input: Input): Promise<Answer> {
  const { body, pool, env, deps = {} } = input;
  refuseCardNumbers(body);
  const claimKey = partyClaimKey(body.key);
  const host = readHost(body);
  if (body.agreed !== true) throw bad('must_agree', 'Read the party rules and check the box.');
  const details = readDetails(body, new Date().toISOString());
  // Asked before anything else: the time may be gone, by this very payment, since the first press.
  const known = async (order: PartyOrder): Promise<Answer> => {
    if (order.channel !== 'online' || order.slotId !== String(body.slotId) || order.buyerEmail !== host.email) throw new CrmError(409, 'key_in_use', 'Refresh the page and start again.');
    return partyAnswer(pool, order, (await publicBooking(pool, env, order.locationId)).settings, deps);
  };
  const earlier = await readPartyOrder(pool, claimKey);
  if (earlier) return known(earlier);
  return samePress(pool, claimKey, known, async () => {
    const { slot, booking } = await pickedTime(pool, env, body.slotId);
    const opaqueData = readOpaqueData({ opaqueData: body.opaqueData });
    await assertMayPay(pool, env, { email: host.email, ip: String(input.clientIp || ''), locationId: slot.locationId, captcha: String(body.captchaToken || ''), fetch: deps.fetch });
    assertFree(slot, booking.settings.minDaysOnline);
    return chargeParty(pool, env, deps, {
      claimKey, slot, settings: booking.settings, price: booking.price!, channel: 'online', host, details,
      expectedTotalCents: body.expectedTotalCents, opaqueData, minDays: booking.settings.minDaysOnline, recordedBy: 'Online',
    });
  });
}

const OUT_OF_DATE = `This page is out of date. Nothing was booked or charged. Email ${PARTY_EMAIL}.`;
/** Paths older pages used. They could book a party without payment, so they do nothing now. */
export const partyMoved = (): Answer => ({ status: 410, body: { error: { code: 'moved', message: OUT_OF_DATE } } });

export async function handlePartyBook(input: Input): Promise<Answer> {
  const { method, parts, search, pool, env, deps = {} } = input;
  const [what, id] = [parts[3], parts[4]];
  if (method === 'GET' && parts.length === 4 && what === 'open-times') return openTimes(pool, env, readLocation(search.get('locationId')));
  if (method === 'GET' && parts.length === 4 && what === 'pay-config') {
    const locationId = readLocation(search.get('locationId'));
    if (!(await publicBooking(pool, env, locationId)).on) return { status: 200, body: { ready: false, message: 'Booking on the website is closed right now.' } };
    return { status: 200, body: { ...await partyCardForm(pool, env, locationId, deps.fetch) } };
  }
  if (method === 'POST' && parts.length === 4 && what === 'quote') {
    return sayNothingCharged(async () => {
      await assertRateLimit(pool, env, { ip: String(input.clientIp || ''), endpoint: 'party-quote:ip', limit: 30 });
      const { slot, booking } = await pickedTime(pool, env, input.body.slotId);
      assertFree(slot, booking.settings.minDaysOnline);
      return { status: 200, body: { ...await quoteParty(pool, slot, booking.settings, booking.price!) } };
    });
  }
  if (method === 'POST' && parts.length === 4 && what === 'pay') {
    return withTags(pool, 'party_orders', input.body, body => watchUnfinished(pool, env, { body, ip: String(input.clientIp || ''), host: () => readHost(body) }, () => sayNothingCharged(() => pay({ ...input, body }))));
  }
  if (method === 'GET' && parts.length === 5 && what === 'orders') {
    const order = await readPartyOrder(pool, partyClaimKey(id));
    if (!order || order.channel !== 'online') throw new CrmError(404, 'not_found', `There is no such payment. ${NOTHING}`);
    return partyAnswer(pool, order, (await publicBooking(pool, env, order.locationId)).settings, deps);
  }
  return await handleGuestPath({ method, parts, body: input.body, pool, env, ip: String(input.clientIp || '') }) ?? partyMoved();
}
