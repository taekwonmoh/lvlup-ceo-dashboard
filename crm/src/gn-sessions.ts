/**
 * Go Ninja camp weeks, no-school days, and Parent Night Out.
 *
 *   GET  /v1/goninja/sessions?side=goninja&from=&to=&kind=   the list
 *   GET  /v1/goninja/sessions/:id?on=                        one roster, also for printing
 *   POST /v1/goninja/sessions/:id/spots                      how many children fit
 *   POST /v1/goninja/sessions, /sessions/:id/cancel          add or cancel a date
 *   PATCH /v1/goninja/sessions/:id                           its name and its times
 *   GET, PUT /v1/goninja/switches                            owner only
 *
 * How many children fit is a number any staff login at the location can change, at any time.
 * Fewer than are signed up removes nobody. It closes sign-up. The date is locked while the
 * number is saved, so two people never overwrite each other and a new child never slips past.
 */
import { canSeeLocation, moneyReaches, type Actor } from './auth.ts';
import { readSide, sideSchools } from './brand-side.ts';
import {
  audit, GnRefusal, isDesk, isManager, myLocation, needCamps, needManager, needOwner, needPaid, notFound, notOn, readKey, readText, refuse, refuseCards, seesPaid, staffNames, versionSql, type Answer, type Ctx, type Db,
} from './gn-access.ts';
import { atLocation, loadKids, lockLiveKid, type KidView } from './gn-kids.ts';
import { findCredits, freeCredit } from './gn-credits.ts';
import { mayGivePart, spotPayments, stillPays, type Payment } from './gn-places.ts';
import { bookSettings, hasCredits, HIGHEST_CENTS, inTime, loadPrices, LOWEST_CENTS, MAX_AGE, owedBack, priceOf, stillBooks } from './gn-prices.ts';
import { paidFor } from './gn-spots.ts';
import { CLASS_SPAN_DAYS, clockWords, isDay, isGnLocation, isKind, isTime, isWeekly, KIND_NAMES, KINDS, MOST_CLASSES, MOST_SPOTS, ONE_CHILD_TWICE, plusDays, signUpWords, tidy, type GnLocation, type Kind } from './gn-words.ts';
import { isUuid, withTx, type Sql } from './query.ts';
import { isOwnerActor } from './staff-access.ts';
import { canFinish, loadVisits, stillHereSql, type Visit } from './gn-visits.ts';

export type Day = { on: string; start: string | null; end: string | null };
export type Session = { id: string; locationId: GnLocation; kind: Kind; name: string; spots: number; status: 'on' | 'canceled'; days: Day[]; from: string; to: string;
  /** Children on the list, and places kept by a payment that is being checked. Everything that asks how full a date is reads this number. */
  taken: number; checking: number; bookOpen: boolean; ownPriceCents: number | null; ownAfterSchoolCents: number | null;
  /** Its own ages on its first day. Null: the age of its program, and no oldest age. Before migration 305 always null. */
  minAge: number | null; maxAge: number | null;
};
export type SessionView = Omit<Session, 'ownPriceCents' | 'ownAfterSchoolCents'> & Partial<Pick<Session, 'ownPriceCents' | 'ownAfterSchoolCents'>> & {
  /** The full price, and what a family pays today. Null when nobody set a price. Not there for a login without payments at the location. */
  listCents?: number | null; priceCents?: number | null;
  left: number; signUp: string; words: string; missing: { allergies: number; pickup: number; waiver: number }; here: { in: number; pickedUp: number } | null;
  /** Came last evening and not picked up yet. The list of a night that is over stays open for them. */
  late: number;
  /** The website can still take a booking for it, by the clock in Wisconsin (stillBooks in gn-prices.ts). */
  notBegun: boolean;
};

// ---------------------------------------------------------------------------
// Reading.
// ---------------------------------------------------------------------------

/**
 * SQL about order `o`: its places count as taken. A payment on the website that was declined keeps
 * them for a moment too, the same moment whether a card was sent or not (see "What Pay says to a
 * stranger" in gn-orders.ts). Everything that asks whether a payment is being checked asks this.
 */
export const BEING_CHECKED = `(o.status = 'checking' or o.status = 'declined' and o.held_until > clock_timestamp())`;

// The ages are read through to_jsonb, so this also runs on a database from before migration 305.
const SESSION = `select s.id::text as id, s.location_id, s.kind, s.name, s.spots, s.status, s.book_open, s.price_cents, s.after_school_cents, d.days, d.first_day, d.last_day, c.checking,
    (to_jsonb(s)->>'min_age')::int as min_age, (to_jsonb(s)->>'max_age')::int as max_age,
    (select count(*)::int from gn_spots p where p.session_id = s.id and p.status = 'on') + c.checking as taken
  from gn_sessions s
  join lateral (select count(*)::int as checking from gn_order_items i join gn_orders o on o.id = i.order_id where i.session_id = s.id and ${BEING_CHECKED}) c on true
  join lateral (select min(x.on_day)::text as first_day, max(x.on_day)::text as last_day,
      jsonb_agg(jsonb_build_object('on', x.on_day::text, 'start', to_char(x.start_time, 'HH24:MI'), 'end', to_char(x.end_time, 'HH24:MI')) order by x.on_day) as days
    from gn_session_days x where x.session_id = s.id) d on d.first_day is not null`;

const sessionOf = (row: Record<string, any>): Session => ({
  id: String(row.id), locationId: row.location_id, kind: row.kind, name: String(row.name), spots: Number(row.spots), status: row.status,
  days: row.days, from: String(row.first_day), to: String(row.last_day), taken: Number(row.taken), checking: Number(row.checking), bookOpen: row.book_open === true,
  ownPriceCents: row.price_cents == null ? null : Number(row.price_cents), ownAfterSchoolCents: row.after_school_cents == null ? null : Number(row.after_school_cents),
  minAge: row.min_age == null ? null : Number(row.min_age), maxAge: row.max_age == null ? null : Number(row.max_age),
});

/** `where` is SQL from this folder about `s` and `d`, never something typed. */
export async function findSessions(db: Db, where: string, values: unknown[]): Promise<Session[]> {
  return (await db.query(`${SESSION} where ${where} order by d.first_day, s.location_id, s.name, s.id`, values)).rows.map(sessionOf);
}

export async function readSession(db: Db, id: string): Promise<Session | null> {
  const row = isUuid(id) ? (await db.query(`${SESSION} where s.id = $1`, [id])).rows[0] : null;
  return row ? sessionOf(row) : null;
}

/** A date of this login. Somebody else's is not there at all. */
export async function mySession(ctx: Ctx, id: string): Promise<Session> {
  const session = await readSession(ctx.pool, id);
  if (!session) throw notFound();
  needCamps(ctx, session.locationId);
  return session;
}

/** Locks first and reads after, so what is read already has the changes of whoever was ahead. */
export async function lockSession(client: Sql, id: string): Promise<Session> {
  await client.query(`select id from gn_sessions where id = $1 for update`, [id]);
  const session = await readSession(client, id);
  if (!session) throw notFound();
  return session;
}

/** Several dates, always in the same order, so two families never wait for each other. */
export async function lockSessions(client: Sql, ids: string[]): Promise<Map<string, Session>> {
  const unique = [...new Set(ids)];
  await client.query(`select id from gn_sessions where id = any($1::uuid[]) order by id for update`, [unique]);
  return new Map((await findSessions(client, 's.id = any($1::uuid[])', [unique])).map(session => [session.id, session]));
}

/** Nothing new happens on a date that was canceled or is over. */
export function assertLive(session: Session, today: string): void {
  if (session.status === 'canceled') throw refuse(409, 'canceled', 'This date was canceled. Nothing was saved.');
  if (session.to < today) throw refuse(409, 'over', 'This is over. Nothing was saved.');
}

export const missesAllergies = (kid: KidView) => !kid.allergies.length && !kid.noAllergiesOn;

/** What a date costs. Where this login has no payments, there is no price at all, and the page shows none. */
const pricesFor = (actor: Actor, session: Session, price: { listCents: number; cents: number } | null) => moneyReaches(actor, session.locationId)
  ? { listCents: price?.listCents ?? null, priceCents: price?.cents ?? null } : { listCents: undefined, priceCents: undefined, ownPriceCents: undefined, ownAfterSchoolCents: undefined };

/** What the page shows for each date: spots left, what is still missing, and who is here today. */
export async function sessionViews(db: Db, actor: Actor, sessions: Session[], today: string, now = new Date()): Promise<SessionView[]> {
  const ids = sessions.map(session => session.id);
  const spots = ids.length ? (await db.query(`select session_id::text as session_id, kid_id::text as kid_id from gn_spots where status = 'on' and session_id = any($1::uuid[])`, [ids])).rows : [];
  const { byKid } = await loadKids(db, actor, today, { kidIds: [...new Set(spots.map(spot => String(spot.kid_id)))] });
  const visits = ids.length ? (await db.query(
    // Children, not lines: one who was picked up and came back is here. One who was picked up and then taken off the list is not counted, as on the list.
    `select session_id::text as session_id, count(*) filter (where is_in)::int as "in", count(*) filter (where not is_in)::int as "pickedUp"
       from (select session_id, kid_id, bool_or(left_at is null) as is_in from gn_visits where session_id = any($1::uuid[]) and on_day = $2 and undone_at is null group by 1, 2) q
        where is_in or exists (select 1 from gn_spots p where p.session_id = q.session_id and p.kid_id = q.kid_id and p.status = 'on') group by 1`, [ids, today])).rows : [];
  const book = await loadPrices(db);
  const late = ids.length ? (await db.query(`select v.session_id::text as session_id, count(distinct v.kid_id)::int as n from gn_visits v where v.session_id = any($1::uuid[]) and ${stillHereSql('$2', '$3')} group by 1`, [ids, today, now])).rows : [];
  return sessions.map(session => {
    const price = priceOf(book, session, today, { inAfterSchool: false });
    const kids = spots.filter(spot => spot.session_id === session.id).map(spot => byKid.get(spot.kid_id)!);
    const day = session.status === 'on' && session.days.some(one => one.on === today);
    const visit = visits.find(row => row.session_id === session.id);
    return {
      ...session, ...pricesFor(actor, session, price), left: Math.max(0, session.spots - session.taken),
      // The website can still take a booking for it: a class until its first class starts, any other date until the day before.
      notBegun: stillBooks(session, today, now),
      ...signUpWords(session.taken, session.spots, { canceled: session.status === 'canceled', over: session.to < today }),
      missing: { allergies: kids.filter(missesAllergies).length, pickup: kids.filter(kid => !kid.pickup.length).length, waiver: kids.filter(kid => !kid.waivers[session.locationId]?.on).length },
      here: day ? { in: visit?.in ?? 0, pickedUp: visit?.pickedUp ?? 0 } : null,
      late: late.find(row => row.session_id === session.id)?.n ?? 0,
    };
  });
}

export async function sessionView(db: Db, actor: Actor, id: string, today: string): Promise<SessionView> {
  return (await sessionViews(db, actor, [(await readSession(db, id))!], today))[0];
}

/** The `session` key of a refusal, read after nothing was saved. */
export const withSession = (actor: Actor, id: string, today: string) => async (db: Db) => ({ session: await sessionView(db, actor, id, today) });

/** `booking`: GET /booking answers this login. The page asks for it only then. */
export const sessionMay = (actor: Actor) => ({ addDate: isManager(actor), addKid: isDesk(actor), spots: true, booking: isDesk(actor) });

export async function listSessions(ctx: Ctx): Promise<Answer> {
  const { pool, actor, sides, search, today, now } = ctx;
  const asked = search.get('locationId');
  // No side and no location is the Go Ninja side: there is nothing else on this path.
  const mine = asked && asked !== 'all' && readSide(search) !== 'goninja' ? [myLocation(actor, asked)] : sideSchools(actor, readSide(search) ?? 'goninja', asked);
  const places = mine.filter(id => sides.camps.includes(id));
  if (!places.length) throw notOn();
  const kinds = search.getAll('kind');
  if (!kinds.every(isKind)) throw refuse(400, 'bad_kind', 'Choose camps, Parent Night Out or Movement Academy.');
  const from = search.get('from') || today, to = search.get('to') || plusDays(isDay(from) ? from : today, 400);
  if (!isDay(from) || !isDay(to) || to < from || plusDays(from, 800) < to) throw refuse(400, 'bad_date', 'Choose up to two years.');
  const rows = (await pool.query(
    `${SESSION} where s.location_id = any($1::text[]) and s.kind = any($2::text[]) and d.first_day::date <= $4::date
        and (d.last_day::date >= $3::date or ($3::date = $5::date and exists (select 1 from gn_visits v where v.session_id = s.id and ${stillHereSql('$5', '$6')})))
      order by d.first_day, s.location_id, s.name, s.id limit 500`, [places, kinds.length ? kinds : [...KINDS], from, to, today, now])).rows.map(sessionOf);
  // `price`: where this login may set the price of a class while adding it. Nobody else is shown the box.
  return { status: 200, body: { today, may: { ...sessionMay(actor), price: isManager(actor) ? places.filter(id => moneyReaches(actor, id)) : [] }, sessions: await sessionViews(pool, actor, rows, today, now) } };
}

// ---------------------------------------------------------------------------
// How many children fit.
// ---------------------------------------------------------------------------

export type Change = { from: number; to: number; by: string; at: string };

export async function spotChanges(db: Db, sessionId: string, most: number): Promise<Change[]> {
  const rows = (await db.query(
    `select at, actor_email, detail->>'from' as "from", detail->>'to' as "to" from audit_log
      where entity_type = 'gn_session' and entity_id = $1 and action = 'gn_spots_changed' order by at desc, id limit $2`, [sessionId, most])).rows;
  const name = await staffNames(db, rows.map(row => row.actor_email));
  return rows.map(row => ({ from: Number(row.from), to: Number(row.to), by: name(row.actor_email), at: new Date(row.at).toISOString() }));
}

function readSpots(value: unknown): number {
  const count = typeof value === 'string' && /^\s*\d{1,4}\s*$/.test(value) ? Number(value) : value;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > MOST_SPOTS) throw refuse(400, 'bad_spots', `Type a whole number from 0 to ${MOST_SPOTS}.`);
  return count;
}

export async function changeSpots(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, body, today, now } = ctx;
  await mySession(ctx, id);
  const spots = readSpots(body.spots), was = readSpots(body.was);
  const changed = await withTx(pool, async client => {
    const session = await lockSession(client, id);
    assertLive(session, today);
    if (session.spots === spots) return false;
    if (session.spots !== was) {
      const [last] = await spotChanges(client, id, 1);
      const who = last && last.to === session.spots ? `${last.by} changed this from ${last.from} to ${last.to} at ${clockWords(new Date(last.at), now)}.` : `The number is ${session.spots} now.`;
      throw new GnRefusal(409, 'changed', `${who} Nothing was saved. Look at the number and save again.`, withSession(actor, id, today));
    }
    await client.query(`update gn_sessions set spots = $2, updated_by = $3, updated_at = clock_timestamp() where id = $1`, [id, spots, actor.email]);
    await audit(client, {
      by: actor.email, action: 'gn_spots_changed', entity: 'gn_session', id, locationId: session.locationId, text: `Changed the spots from ${session.spots} to ${spots}.`,
      more: { from: session.spots, to: spots, signedUp: session.taken },
    });
    return true;
  });
  return { status: 200, body: { session: await sessionView(pool, actor, id, today), change: changed ? (await spotChanges(pool, id, 1))[0] : null } };
}

// ---------------------------------------------------------------------------
// One roster.
// ---------------------------------------------------------------------------

export type RosterRow = {
  spotId: string; version: string; arrives: string | null; note: string; source: string; paid: { how: string; cents: number | null; note: string } | null; payment: Payment | null;
  /** What the family gets when the child is taken off now. Null when nobody paid, and for a login that does not see payments. */
  rule: { cents: number; credit: boolean; words: string } | null;
  kid: KidView;
};

export async function rosterRows(db: Db, actor: Actor, { today, now }: Pick<Ctx, 'today' | 'now'>, sessionId: string, on: string, spotId: string | null = null): Promise<RosterRow[]> {
  const spots = (await db.query(
    `select p.id::text as id, p.kid_id::text as kid_id, p.arrives, p.note, p.source, p.paid_how, p.paid_cents, p.paid_note, p.credit_id, p.used_move, p.order_item_id, ${versionSql('p.updated_at')} as version
       from gn_spots p where p.session_id = $1 and p.status = 'on' and ($2::uuid is null or p.id = $2)`, [sessionId, spotId])).rows;
  const { byKid } = await loadKids(db, actor, today, { kidIds: spots.map(spot => String(spot.kid_id)), twins: true });
  const visits = await loadVisits(db, { on, sessionId });
  const session = spots.length ? (await readSession(db, sessionId))! : null, money = !!session && seesPaid(actor, session.locationId);
  const payments = money ? await spotPayments(db, spots.filter(spot => spot.paid_how === 'card').map(spot => spot.id), now) : new Map<string, Payment>();
  const refundDays = money ? (await bookSettings(db, session!.locationId)).refundDays : 0;
  const rule = (spot: Record<string, any>) => { const paid = session && money && paidFor(spot, payments.get(spot.id) ?? null), back = paid && owedBack(session, now, refundDays, paid); return back ? { cents: back.cents, credit: back.credit, words: back.words } : null; };
  return spots.map(spot => ({
    spotId: spot.id, version: spot.version, arrives: spot.arrives ?? null, note: spot.note || '', source: spot.source,
    paid: money ? { how: spot.paid_how, cents: spot.paid_cents == null ? null : Number(spot.paid_cents), note: spot.paid_note || (spot.paid_how === 'card' ? 'Paid by card in the CRM' : spot.paid_how === 'credit' ? 'With a free credit. Nothing was charged' : '') } : null,
    payment: payments.get(spot.id) ?? null, rule: rule(spot),
    kid: { ...atLocation(byKid.get(spot.kid_id)!, session!.locationId), visit: visits.get(spot.kid_id) ?? null },
  })).sort((a, b) => a.kid.first.localeCompare(b.kid.first, 'en') || a.kid.last.localeCompare(b.kid.last, 'en') || a.spotId.localeCompare(b.spotId));
}

/**
 * SQL about a spot `p` on a date `s`: the child was taken off without money and without a credit, and
 * then we canceled the date. We canceled: everything goes back, so a person answers what this family
 * gets. A line that was closed because the child was on the list twice is not asked about, and neither
 * is one that went to another date.
 */
export const LEFT_WITH_NOTHING = `p.status = 'off' and s.status = 'canceled' and p.after_cancel_at is null and coalesce(p.refund_due_cents, 0) = 0 and p.paid_how in ('card', 'gymdesk', 'other')
   and p.off_reason is distinct from '${ONE_CHILD_TWICE}' and not exists (select 1 from gn_credits c where c.from_spot_id = p.id and c.ended_at is null)
   and not exists (select 1 from gn_spots x where x.moved_from = p.id or (x.order_item_id = p.order_item_id and x.status = 'on')) and (p.order_item_id is null or gn_item_left(p.order_item_id) > 0)`;

export async function roster(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, search, today, now } = ctx;
  const session = await mySession(ctx, id);
  const days = session.days.map(day => day.on), asked = search.get('on');
  if (asked && !days.includes(asked)) throw refuse(400, 'bad_date', 'This camp is not on that day.');
  const on = asked || days.find(day => day >= today) || days[days.length - 1];
  const off = (await pool.query(
    `select p.id::text as id, p.off_by, p.off_at, p.off_reason, p.refund_due_cents, coalesce(p.kept_back_cents, 0) as kept, p.order_item_id::text as item_id, p.paid_how, ${versionSql('p.updated_at')} as version,
            exists (select 1 from gn_credits c where c.used_spot_id = p.id and c.ended_at is null) as used_credit,
            not exists (select 1 from gn_spots x where (x.order_item_id = p.order_item_id and x.status = 'on') or x.moved_from = p.id) as last, coalesce(m.first_name, k.first_name) as first_name, coalesce(m.last_name, k.last_name) as last_name
       from gn_spots p join gn_kids k on k.id = p.kid_id left join members m on m.id = k.member_id where p.session_id = $1 and p.status = 'off' order by p.off_at desc, p.id`, [id])).rows;
  const name = await staffNames(pool, off.map(row => row.off_by));
  // How anybody paid, what is owed back, the free credits, and every button that moves a payment.
  const money = seesPaid(actor, session.locationId);
  const back = money ? await spotPayments(pool, off.filter(row => row.item_id).map(row => row.id), now) : new Map<string, Payment>();
  const owed = (row: Record<string, any>) => { const paid = back.get(row.id); return paid && row.refund_due_cents != null ? { dueCents: Number(row.refund_due_cents), wentBackCents: paid.wentBackCents, paymentRef: paid.paymentRef } : null; };
  const credits = new Map(money && off.length ? (await findCredits(pool, 'c.from_spot_id = any($1::uuid[])', [off.map(row => row.id)])).map(credit => [credit.fromSpotId, credit]) : []);
  // Taken off after the start, or before there was a rule: only an owner or a manager gives a credit then.
  // Taken off too late with a free credit: it was used up, and an owner or a manager gives that one back.
  const mayCredit = (row: Record<string, any>) => money && isManager(actor) && (row.used_credit === true || hasCredits(session.kind) && row.off_reason !== ONE_CHILD_TWICE && !credits.has(row.id) && !Number(row.refund_due_cents) && row.last === true) && (row.used_credit === true || (row.item_id ? back.has(row.id) && !back.get(row.id)!.ended : row.paid_how === 'gymdesk' || row.paid_how === 'other'));
  const kids = await rosterRows(pool, actor, ctx, id, on), live = session.status === 'on';
  return {
    status: 200,
    body: {
      session: await sessionView(pool, actor, id, today), on, canCheckIn: live && on === today,
      canPickUp: live && canFinish(kids.map(row => row.kid.visit as Visit | null).filter(visit => visit !== null), on, { today, now }),
      may: { spots: true, addKid: isDesk(actor), same: isDesk(actor), editDate: isManager(actor), facts: true, takeOffMayNot: isManager(actor), pickupNames: isDesk(actor), cancelDate: isManager(actor), paid: money, paidOther: isOwnerActor(actor), giveAllBack: money && isManager(actor), giveBackPart: money && await mayGivePart(pool, ctx.env, actor), website: isManager(actor) },
      // After the last day only a manager still gives another date. A paid no-school day or night moves until 24 hours before; then there is a credit.
      kids: kids.map(row => ({ ...row, canMove: money && live && (session.to >= today || isManager(actor)) && !(row.rule && hasCredits(session.kind) && (row.paid?.how === 'credit' || !inTime(session, now, 0))) })),
      off: off.map(row => ({ spotId: row.id, name: `${row.first_name} ${row.last_name}`.trim(), by: name(row.off_by), at: row.off_at ? new Date(row.off_at).toISOString() : null, reason: row.off_reason || '', refund: owed(row),
        version: row.version, itemId: money ? row.item_id ?? null : null, sessionId: id, kind: session.kind, credit: credits.get(row.id) ?? null, canGiveCredit: mayCredit(row), usedCredit: money && row.used_credit === true, /** Taken off too late from a no-school day or a night: the payment stays with it. */ canMoveBack: money && (!hasCredits(session.kind) || Number(row.refund_due_cents) > 0), canPutBack: money && !!row.item_id && credits.get(row.id)?.state !== 'used' && row.last === true && back.has(row.id) && stillPays(back.get(row.id)!, Number(row.kept)) && (session.status !== 'on' || session.to >= today || isManager(actor)),
      })),
      changes: await spotChanges(pool, id, 20),
    },
  };
}

// ---------------------------------------------------------------------------
// Add or cancel a date.
// ---------------------------------------------------------------------------

function checkTimes(start: unknown, end: unknown): void {
  if ((start && !isTime(start)) || (end && !isTime(end))) throw refuse(400, 'bad_time', 'Check the times. Nothing was saved.');
  if (end && (!start || end <= start)) throw refuse(400, 'bad_time', 'The end has to be after the start. Nothing was saved.');
}

/** A camp or a night: up to 10 days within two weeks. A weekly class: up to 16 meetings, the first and the last at most 20 weeks apart. */
function readDays(value: unknown, today: string, kind: Kind): Day[] {
  const most = isWeekly(kind) ? MOST_CLASSES : 10;
  if (!Array.isArray(value) || !value.length || value.length > most) throw refuse(400, 'bad_date', isWeekly(kind) ? `Choose 1 to ${most} classes. Nothing was saved.` : 'Choose 1 to 10 days. Nothing was saved.');
  const days = value.map(one => {
    const day = { on: one?.on, start: one?.start || null, end: one?.end || null } as Day;
    if (!isDay(day.on)) throw refuse(400, 'bad_date', 'Check the date. Nothing was saved.');
    if (day.on < today) throw refuse(400, 'bad_date', 'That date is in the past. Nothing was saved.');
    checkTimes(day.start, day.end);
    return day;
  }).sort((a, b) => a.on.localeCompare(b.on));
  if (new Set(days.map(day => day.on)).size !== days.length) throw refuse(400, 'bad_date', 'The same day is there twice. Nothing was saved.');
  if (isWeekly(kind)) {
    if (plusDays(days[0].on, CLASS_SPAN_DAYS) < days[days.length - 1].on) throw refuse(400, 'bad_date', 'The first and the last class have to be within 20 weeks. Nothing was saved.');
  } else if (plusDays(days[0].on, 13) < days[days.length - 1].on) throw refuse(400, 'bad_date', 'The days have to be within two weeks. Nothing was saved.');
  return days;
}

/** The ages of one class. Both empty is fine: then the age of the program counts. */
function readAges(body: Record<string, unknown>): { min: number | null; max: number | null } {
  const one = (value: unknown): number | null => {
    if (value == null || value === '') return null;
    const age = typeof value === 'string' && /^\s*\d{1,2}\s*$/.test(value) ? Number(value) : value;
    if (typeof age !== 'number' || !Number.isInteger(age) || age < 0 || age > MAX_AGE) throw refuse(400, 'bad_age', `Type the ages in years, 0 to ${MAX_AGE}. Nothing was saved.`);
    return age;
  };
  const min = one(body.minAge), max = one(body.maxAge);
  if (min != null && max != null && max < min) throw refuse(400, 'bad_age', 'The oldest age is below the youngest age. Nothing was saved.');
  return { min, max };
}

export async function addSession(ctx: Ctx): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  const locationId = myLocation(actor, body.locationId);
  needCamps(ctx, locationId);
  needManager(actor, 'add a date');
  refuseCards(body);
  const key = readKey(body.key);
  if (!isKind(body.kind)) throw refuse(400, 'bad_kind', 'Choose camps or Parent Night Out. Nothing was saved.');
  const kind = body.kind, name = tidy(readText(body.name, 80, 'The name')) || KIND_NAMES[kind], days = readDays(body.days, today, kind);
  // A weekly class is added whole: its ages, how many children fit, and its price. The other programs set these after.
  const weekly = isWeekly(kind), ages = weekly ? readAges(body) : { min: null, max: null };
  const spots = weekly && body.spots != null && body.spots !== '' ? readSpots(body.spots) : null;
  const price = weekly && body.priceCents != null && body.priceCents !== '' ? body.priceCents : null;
  if (price !== null) {
    needPaid(actor, locationId);
    if (typeof price !== 'number' || !Number.isInteger(price) || price < LOWEST_CENTS || price > HIGHEST_CENTS) throw refuse(400, 'bad_price', 'The price has to be from $1 to $5,000. Nothing was saved.');
  }
  // A class is small. Without its own number it would take the 40 of a camp, and the website would sell them.
  if (weekly && spots === null) throw refuse(400, 'bad_spots', 'Type how many children fit in this class. Nothing was saved.');
  const made = await withTx(pool, async client => {
    // One at a time for a location, so the same date is not added twice.
    await client.query(`select location_id from gn_settings where location_id = $1 for update`, [locationId]);
    const earlier = (await client.query(`select id::text as id, location_id, kind from gn_sessions where client_key = $1`, [key])).rows[0];
    if (earlier) {
      if (earlier.location_id !== locationId || earlier.kind !== kind) throw refuse(409, 'key_in_use', 'Refresh the page and start again. Nothing was saved.');
      return { id: String(earlier.id), status: 200 };
    }
    // Two classes can start on one day, at other times. Any other program has one date for a day.
    const there = (await client.query(
      `select s.id::text as id from gn_sessions s where s.location_id = $1 and s.kind = $2 and s.status = 'on'
          and exists (select 1 from gn_session_days d where d.session_id = s.id and d.on_day = $3 and d.on_day = (select min(x.on_day) from gn_session_days x where x.session_id = s.id)
                         and ($4::boolean is not true or d.start_time is not distinct from $5::time))`,
      [locationId, kind, days[0].on, weekly, days[0].start])).rows[0];
    if (there) throw new GnRefusal(409, 'date_exists', weekly ? 'A class that starts on that day at that time is already here. Nothing was added.' : `${KIND_NAMES[kind]} on that date is already here. Nothing was added.`, withSession(actor, String(there.id), today));
    const id = String((await client.query(
      `insert into gn_sessions (location_id, kind, name, client_key, created_by, updated_by) values ($1, $2, $3, $4, $5, $5) returning id`, [locationId, kind, name, key, actor.email])).rows[0].id);
    // Only a class writes these, so every other date is saved as before migration 305.
    if (weekly) await client.query(`update gn_sessions set min_age = $2, max_age = $3, spots = coalesce($4, spots), price_cents = $5 where id = $1`, [id, ages.min, ages.max, spots, price]);
    for (const day of days) await client.query(`insert into gn_session_days (session_id, on_day, start_time, end_time) values ($1, $2, $3, $4)`, [id, day.on, day.start, day.end]);
    await audit(client, { by: actor.email, action: 'gn_session_added', entity: 'gn_session', id, locationId, text: `Added ${name}, ${days[0].on}.` });
    return { id, status: 201 };
  });
  return { status: made.status, body: { session: await sessionView(pool, actor, made.id, today) } };
}

const timesOf = (days: Day[]) => days.map(day => [day?.on, day?.start || null, day?.end || null]);

/** The name and the times of a date that is there. The same times go on every day of it. `was` is what the person saw. */
export async function editSession(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  await mySession(ctx, id);
  needManager(actor, 'change a date');
  refuseCards(body);
  const name = tidy(readText(body.name, 80, 'The name'));
  if (!name) throw refuse(400, 'bad_name', 'Type a name for this date. Nothing was saved.');
  const start = body.start || null, end = body.end || null;
  checkTimes(start, end);
  const was = body.was as { name?: unknown; days?: Day[] } | undefined;
  // The ages of a class, when the page sent them. A page from before sends none, and they stay.
  const typedAges = 'minAge' in body || 'maxAge' in body ? readAges(body) : null;
  await withTx(pool, async client => {
    const session = await lockSession(client, id);
    assertLive(session, today);
    const next = session.days.map(day => ({ on: day.on, start, end })) as Day[];
    const same = (seen: unknown, days: Day[]) => JSON.stringify(seen) === JSON.stringify(timesOf(days));
    const ages = typedAges && isWeekly(session.kind) && (typedAges.min !== session.minAge || typedAges.max !== session.maxAge) ? typedAges : null;
    if (ages) {
      await client.query(`update gn_sessions set min_age = $2, max_age = $3, updated_by = $4, updated_at = clock_timestamp() where id = $1`, [id, ages.min, ages.max, actor.email]);
      await audit(client, { by: actor.email, action: 'gn_session_ages', entity: 'gn_session', id, locationId: session.locationId, text: 'Changed the ages of this class.', more: { from: { min: session.minAge, max: session.maxAge }, to: ages } });
    }
    if (session.name === name && same(timesOf(next), session.days)) return;
    if (tidy(was?.name) !== session.name || !Array.isArray(was?.days) || !same(timesOf(was.days), session.days)) {
      throw new GnRefusal(409, 'changed', 'Somebody else changed this date just now. Nothing was saved. Look again.', withSession(actor, id, today));
    }
    await client.query(`update gn_sessions set name = $2, updated_by = $3, updated_at = clock_timestamp() where id = $1`, [id, name, actor.email]);
    await client.query(`update gn_session_days set start_time = $2, end_time = $3 where session_id = $1`, [id, start, end]);
    await audit(client, {
      by: actor.email, action: 'gn_session_changed', entity: 'gn_session', id, locationId: session.locationId, text: 'Changed the name or the times of this date.',
      more: { from: { name: session.name, days: timesOf(session.days) }, to: { name, days: timesOf(next) } },
    });
  });
  return { status: 200, body: { session: await sessionView(pool, actor, id, today) } };
}

export async function cancelSession(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  await mySession(ctx, id);
  needManager(actor, 'cancel a date');
  refuseCards(body);
  const reason = readText(body.reason, 200, 'The reason');
  if (!reason || reason.length < 3) throw refuse(400, 'reason_required', 'Write why. Nothing was saved.');
  const creditsBack = await withTx(pool, async client => {
    const session = await lockSession(client, id);
    if (session.status === 'canceled') return 0;
    assertLive(session, today);
    if (session.checking) throw new GnRefusal(409, 'being_checked', 'A payment for this date is being checked. Nothing was saved. Look at it in Billing under Charges to check first.', withSession(actor, id, today));
    if (session.taken) throw new GnRefusal(409, 'has_kids', `${session.taken === 1 ? '1 kid is' : `${session.taken} kids are`} signed up. Take them off first.`, withSession(actor, id, today));
    await client.query(`update gn_sessions set status = 'canceled', updated_by = $2, updated_at = clock_timestamp() where id = $1`, [id, actor.email]);
    await audit(client, { by: actor.email, action: 'gn_session_canceled', entity: 'gn_session', id, locationId: session.locationId, text: `Canceled this date: ${reason}` });
    // We canceled: everything goes back, also for a child who was taken off earlier by the usual rule. A
    // credit that was used up then is there again. Who paid and has nothing is asked about (LEFT_WITH_NOTHING).
    const spent = (await client.query(
      `select c.id::text as id, c.kid_id::text as kid_id, p.id::text as spot_id from gn_spots p join gn_credits c on c.used_spot_id = p.id where p.session_id = $1 and p.status = 'off' and c.ended_at is null order by c.kid_id, c.id`, [id])).rows;
    for (const kidId of new Set(spent.map(row => row.kid_id))) await lockLiveKid(client, kidId);
    for (const row of spent) await freeCredit(client, { creditId: row.id, spotId: row.spot_id, session, by: actor.email });
    return spent.length;
  });
  // Whose payment it was is under Needs a look, for the logins that have payments here.
  const session = await sessionView(pool, actor, id, today);
  if (!seesPaid(actor, session.locationId)) return { status: 200, body: { session, creditsBack: 0, toLookAt: 0 } };
  const toLookAt = Number((await pool.query(`select count(*)::int as n from gn_spots p join gn_sessions s on s.id = p.session_id where s.id = $1 and ${LEFT_WITH_NOTHING}`, [id])).rows[0].n);
  return { status: 200, body: { session, creditsBack, toLookAt } };
}

// ---------------------------------------------------------------------------
// The switch for each location.
// ---------------------------------------------------------------------------

async function switchesNow(db: Db): Promise<Answer> {
  const sides = (await db.query(`select open_to from crm_sides`)).rows[0]?.open_to ?? 'off';
  const on = (await db.query(`select location_id from gn_settings where camps_on`)).rows.map(row => row.location_id);
  return { status: 200, body: { sides, camps: { goninjaW: on.includes('goninjaW'), goninjaV: on.includes('goninjaV') } } };
}

export async function switches(ctx: Ctx, method: string): Promise<Answer> {
  const { pool, actor, body } = ctx;
  needOwner(actor, 'turn this on or off');
  if (method === 'GET') return switchesNow(pool);
  const locationId = body.locationId;
  if (!isGnLocation(locationId) || !canSeeLocation(actor, locationId)) throw refuse(400, 'bad_location', 'Choose Waunakee or Verona. Nothing was saved.');
  if (typeof body.camps !== 'boolean') throw refuse(400, 'bad_switch', 'Choose on or off. Nothing was saved.');
  await withTx(pool, async client => {
    await client.query(`insert into gn_settings (location_id) values ($1) on conflict (location_id) do nothing`, [locationId]);
    const hit = await client.query(`update gn_settings set camps_on = $2, updated_by = $3, updated_at = clock_timestamp() where location_id = $1 and camps_on is distinct from $2`, [locationId, body.camps, actor.email]);
    if (hit.rowCount) await audit(client, { by: actor.email, action: 'gn_camps_switch', entity: 'gn_settings', id: null, locationId, text: body.camps ? 'Turned camps and Parent Night Out on.' : 'Turned camps and Parent Night Out off.' });
  });
  return switchesNow(pool);
}
