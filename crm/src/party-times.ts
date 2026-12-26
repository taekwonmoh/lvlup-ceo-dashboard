/**
 * Go Ninja party times: the switch for each location, the open times, and taking one.
 *
 *   open              can be booked
 *   closed, paying    a payment for it is being checked
 *   closed, booked    a CRM party has it
 *   closed, gymdesk   a GymDesk party, or a time GymDesk held, has it
 *   closed, staff     the desk closed it
 *   inactive          removed, never shown
 *
 * Every writer locks in the same order: the payment (party_orders), then the times in id
 * order, then the party, then its guests. Adding or opening a time locks the location first.
 * Nothing here writes 'held': the Worker from before 210 opens held times again by itself.
 */
import { hasOwnMerchantLogin, merchantCredentials } from './authorize.ts';
import { merchantAccountFor } from './billing.ts';
import type { CollectEnv } from './billing-collect.ts';
import { CrmError } from './errors.ts';
import type { PublicGuardEnv } from './public-guard.ts';
import { isUuid, type Sql } from './query.ts';
import { acceptEnvironment, loadAcceptPublicConfig, type VaultEnv } from './staff-payment-vault.ts';
import { clock, isPartyLocation, PARTY_EMAIL, PARTY_MINUTES, PARTY_PACKAGE } from './party-words.ts';

export type PartyEnv = CollectEnv & VaultEnv & PublicGuardEnv & { PARTY_BOOKING_ENABLED?: string; STAFF_REFUNDS_ENABLED?: string };
type Db = Pick<Sql, 'query'>;
const refuse = (code: string, message: string) => new CrmError(409, code, message);
export const NOTHING = 'Nothing was charged.';

export const LIVE = `status not in ('cancelled', 'canceled')`;
const day = (at: string) => `to_char(${at} at time zone 'America/Chicago', 'YYYY-MM-DD')`;
const hour = (at: string) => `to_char(${at} at time zone 'America/Chicago', 'HH24:MI')`;
/** SQL columns for the day, start, and end of a row that has starts_at and ends_at. */
export const whenSql = (alias: string) => `${day(`${alias}.starts_at`)} as date, ${hour(`${alias}.starts_at`)} as time, ${hour(`${alias}.ends_at`)} as "end"`;

// ---------------------------------------------------------------------------
// The switch, the money rules, and the price.
// ---------------------------------------------------------------------------

export type PartySettings = {
  locationId: string; bookingOn: boolean; minDaysOnline: number; lateDays: number; lateFeeCents: number;
  fullRefundDays: number; cancelFeeCents: number; waiver: { version: string; text: string } | null;
};

export async function partySettings(db: Db, locationId: string): Promise<PartySettings> {
  const row = (await db.query(`select * from party_settings where location_id = $1`, [locationId])).rows[0];
  const number = (value: unknown, usual: number) => (value == null ? usual : Number(value));
  return {
    locationId, bookingOn: row?.booking_on === true, minDaysOnline: number(row?.min_days_online, 14), lateDays: number(row?.late_days, 14),
    lateFeeCents: number(row?.late_fee_cents, 5000), fullRefundDays: number(row?.full_refund_days, 21), cancelFeeCents: number(row?.cancel_fee_cents, 10000),
    waiver: row?.waiver_text ? { version: String(row.waiver_version), text: String(row.waiver_text) } : null,
  };
}

export type PartyPrice = { packageId: string; cents: number };
/** The one active price. Null when there is none, or more than one, so none is ever guessed. */
export async function partyPrice(db: Db, locationId: string): Promise<PartyPrice | null> {
  const rows = (await db.query(`select id, price_cents from party_packages where location_id = $1 and active and name = $2`, [locationId, PARTY_PACKAGE])).rows;
  return rows.length === 1 && Number(rows[0].price_cents) > 0 ? { packageId: String(rows[0].id), cents: Number(rows[0].price_cents) } : null;
}

/** This location's own card account is connected and cards are charged at all. */
export const takesCards = (env: PartyEnv | undefined, locationId: string): boolean =>
  env?.BILLING_CHARGES_ENABLED === '1' && hasOwnMerchantLogin(env, merchantAccountFor(locationId).merchantLocationId);

export type Booking = { on: boolean; settings: PartySettings; price: PartyPrice | null };
/** Families can book here on the website, now. */
export async function publicBooking(db: Db, env: PartyEnv | undefined, locationId: string): Promise<Booking> {
  const settings = await partySettings(db, locationId);
  const price = settings.bookingOn ? await partyPrice(db, locationId) : null;
  return { on: env?.PARTY_BOOKING_ENABLED === '1' && settings.bookingOn && takesCards(env, locationId) && !!price, settings, price };
}

export type CardForm = { ready: true; environment: 'sandbox' | 'live'; apiLoginId: string; clientKey: string } | { ready: false; message: string };
/**
 * What the browser's card form needs. It has to belong to the account the charge goes to, and
 * to the same side of Authorize.net: a live charge never takes a card read by the test form.
 */
export async function partyCardForm(db: Sql, env: PartyEnv, locationId: string, fetchImpl?: typeof fetch): Promise<CardForm> {
  const off = { ready: false as const, message: 'Cards cannot be taken for this location right now.' };
  if (!takesCards(env, locationId)) return off;
  const { merchantLocationId } = merchantAccountFor(locationId);
  const paused = (await db.query(`select 1 from merchant_accounts where location_id = $1 and billing_paused`, [merchantLocationId])).rows[0];
  const form = paused ? null : await loadAcceptPublicConfig(db, env, locationId, { fetch: fetchImpl });
  if (!form?.clientKeyConfigured || form.apiLoginId !== merchantCredentials(env, merchantLocationId).apiLoginId || form.environment !== acceptEnvironment(env)) return off;
  return { ready: true, environment: form.environment, apiLoginId: form.apiLoginId, clientKey: form.clientKey };
}

/** Why booking cannot be turned on here, or null. The same rules a family meets. */
export async function whyNotOn(db: Sql, env: PartyEnv, locationId: string, fetchImpl?: typeof fetch): Promise<CrmError | null> {
  if (env.PARTY_BOOKING_ENABLED !== '1') return refuse('not_released', 'Party booking is not turned on for the CRM yet, so this was not turned on.');
  if (!(await partyCardForm(db, env, locationId, fetchImpl)).ready) {
    return refuse('no_card_account', 'This location cannot take cards online right now, so this was not turned on. Its own Authorize.net account has to be connected, and payments must not be paused.');
  }
  if (!(await partyPrice(db, locationId))) return refuse('no_price', 'This location has no party price, so this was not turned on.');
  if (!(await openTimeCount(db, locationId))) return refuse('no_times', 'No party times are open here, so this was not turned on. Add times first.');
  return null;
}

export async function openTimeCount(db: Db, locationId: string): Promise<number> {
  return Number((await db.query(`select count(*)::int as n from party_slots where location_id = $1 and status = 'open' and starts_at > now()`, [locationId])).rows[0].n);
}

// ---------------------------------------------------------------------------
// One time.
// ---------------------------------------------------------------------------

export type Slot = {
  id: string; locationId: string; date: string; time: string; end: string; status: string; reason: string | null; note: string | null;
  past: boolean; daysAhead: number; hasParty: boolean; paying: boolean; ref: string | null;
};

const SLOT = `select s.id, s.location_id, ${whenSql('s')}, s.status, s.closed_reason, s.closed_note, s.gymdesk_ref, s.starts_at <= now() as past,
    (s.starts_at at time zone 'America/Chicago')::date - (now() at time zone 'America/Chicago')::date as days_ahead,
    exists (select 1 from party_bookings b where b.slot_id = s.id and b.${LIVE}) as has_party,
    exists (select 1 from party_orders o where o.slot_id = s.id and o.status = 'checking') as paying
  from party_slots s`;

const slotOf = (row: Record<string, any>): Slot => ({
  id: String(row.id), locationId: String(row.location_id), date: String(row.date), time: String(row.time), end: String(row.end), status: String(row.status),
  reason: row.closed_reason ?? null, note: row.closed_note ?? null, past: row.past === true, daysAhead: Number(row.days_ahead),
  hasParty: row.has_party === true, paying: row.paying === true, ref: row.gymdesk_ref ?? null,
});

export async function readSlot(db: Db, slotId: unknown): Promise<Slot | null> {
  if (!isUuid(String(slotId ?? ''))) return null;
  const row = (await db.query(`${SLOT} where s.id = $1`, [slotId])).rows[0];
  return row ? slotOf(row) : null;
}

/** Locks first and reads after, so what is read already has the changes of whoever was ahead. */
export async function lockSlots(client: Sql, ids: string[]): Promise<Map<string, Slot>> {
  const unique = [...new Set(ids)];
  await client.query(`select id from party_slots where id = any($1::uuid[]) order by id for update`, [unique]);
  return new Map((await client.query(`${SLOT} where s.id = any($1::uuid[])`, [unique])).rows.map(row => [String(row.id), slotOf(row)]));
}

export const isFree = (slot: Slot | null | undefined): slot is Slot => !!slot && slot.status === 'open' && !slot.past && !slot.hasParty && !slot.paying;

export const slotTaken = () => refuse('slot_taken', `Someone just booked that time. ${NOTHING} Please choose another time.`);
export const tooSoon = (days: number) => refuse('too_soon', `Parties booked here have to be at least ${days} days away. ${NOTHING} For a sooner date, call or text us.`);

/** Close or open one locked time. */
export async function setSlot(client: Sql, slotId: string, to: { status: 'open' | 'closed'; reason?: 'staff' | 'gymdesk' | 'paying' | 'booked'; note?: string | null; by?: string | null }): Promise<void> {
  await client.query(
    `update party_slots set status = $2, closed_reason = $3, closed_note = $4, updated_by = coalesce($5, updated_by), held_at = null, updated_at = now() where id = $1`,
    [slotId, to.status, to.status === 'closed' ? to.reason : null, to.note ?? null, to.by ?? null]);
}

/**
 * Take a time for one press of Pay, inside the transaction that also saves the gateway claim.
 * `save` writes the party_orders row. 'exists' is the same press arriving twice.
 */
export async function takeTime(client: Sql, slotId: string, order: { claimKey: string; email: string; minDays: number }, save: () => Promise<void>): Promise<'taken' | 'exists'> {
  const slot = (await lockSlots(client, [slotId])).get(slotId);
  if ((await client.query(`select 1 from party_orders where claim_key = $1`, [order.claimKey])).rowCount) return 'exists';
  if (!isFree(slot)) throw slotTaken();
  if (slot.daysAhead < order.minDays) throw tooSoon(order.minDays);
  // The desk types the school's own address for a caller who has none, so that one is not a person.
  if (order.email !== PARTY_EMAIL && (await client.query(
    `select 1 from party_orders where location_id = $1 and lower(buyer_email) = lower($2) and status = 'checking' limit 1`, [slot.locationId, order.email])).rowCount) {
    throw refuse('payment_being_checked', 'An earlier payment of yours is still being checked. Do not pay again. Call us and we will tell you if it went through.');
  }
  await save();
  await setSlot(client, slotId, { status: 'closed', reason: 'paying' });
  return 'taken';
}

/** After a clear no from the bank. Only a time that a payment was keeping is opened again. */
export async function giveBack(client: Sql, slotId: string): Promise<void> {
  const slot = (await lockSlots(client, [slotId])).get(slotId);
  if (slot && slot.status === 'closed' && slot.reason === 'paying' && !slot.hasParty) await setSlot(client, slotId, { status: 'open' });
}

// ---------------------------------------------------------------------------
// Staff: adding, closing, and opening times.
// ---------------------------------------------------------------------------

const LENGTH = `interval '${PARTY_MINUTES} minutes'`;
/** A sample time that 210 put away. No person removed it, so it blocks nothing. */
const SAMPLE = `(s.status = 'inactive' and s.updated_by is null and s.created_by is null)`;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function readDay(value: unknown): string {
  const text = String(value ?? '');
  const at = DAY.test(text) ? new Date(text + 'T12:00:00Z') : null;
  if (!at || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== text) throw new CrmError(400, 'bad_date', 'Choose a date.');
  return text;
}
function readTime(value: unknown): string {
  if (!TIME.test(String(value ?? ''))) throw new CrmError(400, 'bad_time', 'Choose a start time.');
  // It has to end before midnight, or the day on the board would be wrong.
  if (String(value) > '22:00') throw new CrmError(400, 'bad_time', 'A party has to end before midnight.');
  return String(value);
}

export async function lockLocation(client: Sql, locationId: string): Promise<void> {
  if (!isPartyLocation(locationId)) throw new CrmError(400, 'bad_location', 'Choose Go Ninja Waunakee or Go Ninja Verona.');
  await client.query(`select id from locations where id = $1 for no key update`, [locationId]);
}

/**
 * SQL: nobody else can be at the school at this time. It is open, sold, being paid for, or
 * GymDesk has something there that nobody looked at yet. A time that is only closed is not.
 */
export const takenSql = (alias: string) => `(${alias}.status not in ('closed', 'inactive') or ${alias}.closed_reason = 'paying' or (${alias}.status = 'closed' and ${alias}.closed_reason = 'gymdesk' and ${alias}.import_batch like '%:hold')
    or exists (select 1 from party_bookings tb where tb.slot_id = ${alias}.id and tb.${LIVE}) or exists (select 1 from party_orders po where po.slot_id = ${alias}.id and po.status = 'checking'))`;

type Close = { time: string; open: boolean; hold: boolean };
/** The first taken time that is too close to this start, or null. */
async function tooClose(client: Sql, locationId: string, startsAt: string, exceptId: string | null = null): Promise<Close | null> {
  const row = (await client.query(
    `select ${hour('s.starts_at')} as time, s.status = 'open' as open, coalesce(s.import_batch like '%:hold', false) and s.closed_reason is not distinct from 'gymdesk' as hold
       from party_slots s where s.location_id = $1 and s.id is distinct from $3::uuid and ${takenSql('s')}
        and s.starts_at < $2::timestamptz + ${LENGTH} and s.ends_at > $2::timestamptz order by s.starts_at limit 1`, [locationId, startsAt, exceptId])).rows[0];
  return row ? { time: String(row.time), open: row.open === true, hold: row.hold === true } : null;
}
function overlaps(other: Close) {
  const at = clock(other.time);
  if (other.hold) return refuse('gymdesk_hold', `GymDesk has something at ${at}, and that is too close to that one. Look it up in GymDesk. If nothing is there, choose ${at} on the board and press "Nothing is there". Nothing was changed.`);
  return refuse('overlaps', `Another party time, ${at}, is too close to that one. A party is 1 hour 45 minutes. Nothing was changed.${other.open ? ` To have this one instead, close ${at} first.` : ''}`);
}
const inPast = () => new CrmError(400, 'in_past', 'That time has passed. Nothing was changed.');

export async function addTime(client: Sql, input: { locationId: string; date: unknown; time: unknown; by: string }): Promise<Slot> {
  const [date, time] = [readDay(input.date), readTime(input.time)];
  await lockLocation(client, input.locationId);
  const at = `(($2::date + $3::time) at time zone 'America/Chicago')`;
  const found = (await client.query(
    `select ${at} <= now() as past, exists (select 1 from party_slots s where s.location_id = $1 and s.status <> 'inactive' and s.starts_at = ${at}) as same,
            ${at}::text as starts_at`,
    [input.locationId, date, time])).rows[0];
  if (found.past) throw inPast();
  if (found.same) throw refuse('time_exists', 'That time is already on the board. Nothing was changed.');
  const crosses = await tooClose(client, input.locationId, found.starts_at);
  if (crosses) throw overlaps(crosses);
  const made = await client.query(
    `insert into party_slots (location_id, starts_at, ends_at, status, created_by, updated_by) values ($1, ${at}, ${at} + ${LENGTH}, 'open', $4, $4) returning id`,
    [input.locationId, date, time, input.by]);
  return (await readSlot(client, made.rows[0].id))!;
}

/** `nextToClosed`: days that get this time although a closed time crosses it, so staff can look why it was closed. */
export type WeeklyAnswer = { added: number; nextToClosed: string[]; skipped: Array<{ date: string; why: 'exists' | 'closed' | 'overlaps' }> };
/** The same start on one day of the week. Local time for each date, so 1:00 PM stays 1:00 PM all year. */
export async function addWeekly(client: Sql, input: { locationId: string; weekday: unknown; time: unknown; from: unknown; to: unknown; preview: boolean; by: string }): Promise<WeeklyAnswer> {
  const [from, to, time] = [readDay(input.from), readDay(input.to), readTime(input.time)];
  const weekday = Number(input.weekday);
  if (input.weekday == null || !Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new CrmError(400, 'bad_weekday', 'Choose a day of the week.');
  if (to < from) throw new CrmError(400, 'bad_date', 'The last day is before the first day.');
  await lockLocation(client, input.locationId);
  const dates = (await client.query(
    `with days as (
       select d.day, ((d.day + $3::time) at time zone 'America/Chicago') as starts
         from (select $1::date + n as day from generate_series(0, least($2::date, (now() at time zone 'America/Chicago')::date + 400) - $1::date) n) d
        where extract(dow from d.day) = $4)
     select to_char(day, 'YYYY-MM-DD') as day, $2::date > (now() at time zone 'America/Chicago')::date + 400 as too_far,
            (select case when s.status = 'inactive' or (s.status = 'closed' and coalesce(s.closed_reason, 'staff') = 'staff') then 'closed' else 'exists' end
               from party_slots s where s.location_id = $5 and s.starts_at = days.starts and not ${SAMPLE} order by s.status = 'inactive' limit 1) as same,
            exists (select 1 from party_slots s where s.location_id = $5 and ${takenSql('s')} and s.starts_at < days.starts + ${LENGTH} and s.ends_at > days.starts) as crosses,
            exists (select 1 from party_slots s where s.location_id = $5 and s.status = 'closed' and s.starts_at < days.starts + ${LENGTH} and s.ends_at > days.starts) as by_closed
       from days where starts > now() order by day`,
    [from, to, time, weekday, input.locationId])).rows;
  if (dates.some(row => row.too_far)) throw new CrmError(400, 'too_far', 'Add times for up to 400 days from today.');
  const why = (row: Record<string, any>) => row.same as 'exists' | 'closed' | null ?? (row.crosses ? 'overlaps' as const : null);
  const adding = dates.filter(row => !why(row)).map(row => String(row.day));
  if (!input.preview && adding.length) {
    await client.query(
      `insert into party_slots (location_id, starts_at, ends_at, status, created_by, updated_by)
       select $1, (d.day + $3::time) at time zone 'America/Chicago', ((d.day + $3::time) at time zone 'America/Chicago') + ${LENGTH}, 'open', $4, $4
         from unnest($2::date[]) d(day)`, [input.locationId, adding, time, input.by]);
  }
  return { added: adding.length, nextToClosed: dates.filter(row => !why(row) && row.by_closed).map(row => String(row.day)), skipped: dates.filter(why).map(row => ({ date: String(row.day), why: why(row)! })) };
}

const hasParty = () => refuse('has_party', 'A party has that time. Nothing was changed.');
const beingChecked = () => refuse('being_checked', 'A payment for that time is being checked. Nothing was changed.');

export async function closeTime(client: Sql, slotId: string, note: unknown, by: string): Promise<Slot> {
  const slot = (await lockSlots(client, [slotId])).get(slotId);
  if (!slot || slot.status === 'inactive') throw new CrmError(404, 'not_found', 'That time was not found.');
  if (slot.hasParty) throw hasParty();
  if (slot.paying) throw beingChecked();
  // A double tap closes once.
  // GymDesk had something there, and a manager looked: from now on it is only closed.
  if (slot.status === 'open' || slot.reason === 'gymdesk') await setSlot(client, slotId, { status: 'closed', reason: 'staff', note: String(note ?? '').trim().slice(0, 200) || null, by });
  return (await readSlot(client, slotId))!;
}

/** A taken time that is too close to this one. */
export async function overlapsOther(client: Sql, slotId: string): Promise<Close | null> {
  const me = (await client.query(`select location_id, starts_at::text as starts_at from party_slots where id = $1`, [slotId])).rows[0];
  return me ? tooClose(client, String(me.location_id), String(me.starts_at), slotId) : null;
}

export async function openTime(client: Sql, slotId: string, locationId: string, by: string): Promise<Slot> {
  await lockLocation(client, locationId);
  const slot = (await lockSlots(client, [slotId])).get(slotId);
  if (!slot || slot.status === 'inactive') throw new CrmError(404, 'not_found', 'That time was not found.');
  if (slot.hasParty) throw hasParty();
  if (slot.paying || slot.reason === 'paying') throw beingChecked();
  if (slot.past) throw inPast();
  if (slot.status === 'open') return slot;
  const crosses = await overlapsOther(client, slotId);
  if (crosses) throw overlaps(crosses);
  await setSlot(client, slotId, { status: 'open', by });
  return (await readSlot(client, slotId))!;
}
