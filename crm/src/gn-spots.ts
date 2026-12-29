/**
 * Children on a Go Ninja camp week, no-school day, or Parent Night Out.
 *
 *   POST  /v1/goninja/sessions/:id/kids   add a child by hand
 *   GET   /v1/goninja/kids/spots          the camps and nights of one student, for the student's page
 *   PATCH /v1/goninja/spots/:id           how they get here, how it was paid, a note
 *   POST  /v1/goninja/spots/:id/remove    take a child off, and say what goes back
 *   POST  /v1/goninja/spots/:id/move      to another date of the same program and location
 *   POST  /v1/goninja/spots/:id/back      a paid child who was taken off: on this date again, or on another one
 *
 * No money moves here. "Paid" is a note for the desk and never CRM income, except "card": that is
 * a payment in the CRM, and it cannot be changed by hand. What is owed back is written down, and
 * staff press the ordinary refund.
 * A no-school day or a night that is taken off in its last 24 hours gives a free credit (gn-credits.ts).
 * Payments can be missing on a login at a location. It can still take a child off by the usual rule,
 * and the answer says nothing about money. Moving a payment, and giving more than the rule, need them.
 * Locks are always in this order: the date, the child, the spot, the visit, the payment.
 */
import { type Actor } from './auth.ts';
import {
  audit, GnRefusal, isManager, needCamps, needDesk, needManager, needOwner, needPaid, notFound, readKey, readText, refuse, refuseCards, seesPaid, versionSql, type Answer, type Ctx, type Db,
} from './gn-access.ts';
import { decide, kidOfStudent, loadKids, lockLiveKid, mayUseKid, mayUseStudent, newKid, readFacts, sameChild, saveFacts, type Found, type KidRow, type OnList } from './gn-kids.ts';
import { assertLive, findSessions, lockSession, lockSessions, mySession, rosterRows, sessionView, withSession, type RosterRow, type Session } from './gn-sessions.ts';
import { closeCredit, findCredits, freeCredit, makeCredit } from './gn-credits.ts';
import { assertNothingWaiting, assertStillPaid, lockItem, moveDifference, refundAnswer, spotPayments, withGiveBack } from './gn-places.ts';
import { bookSettings, daysUntil, hasCredits, inTime, owedBack, type OwedBack, type PaidFor } from './gn-prices.ts';
import { stillHereSql } from './gn-visits.ts';
import { isWeekly, KIND_NAMES, maybeOneName, placeWords, plusDays, signUpWords, tidy, whenWords } from './gn-words.ts';
import { dollars } from './party-words.ts';
import { isUuid, withTx, type Sql } from './query.ts';

/** One line of a list, as it is now. */
export const row = async (db: Db, actor: Actor, at: Pick<Ctx, 'today' | 'now'>, session: string, spotId: string): Promise<RosterRow | null> => (await rosterRows(db, actor, at, session, at.today, spotId))[0] ?? null;

// ---------------------------------------------------------------------------
// How it was paid: words only.
// ---------------------------------------------------------------------------

/** Column and new value, only what was sent. */
function readSpot(actor: Actor, body: Record<string, unknown>): Map<string, unknown> {
  const set = new Map<string, unknown>();
  if (body.arrives !== undefined) set.set('arrives', readText(body.arrives, 80, 'How they get here'));
  if (body.note !== undefined) set.set('note', readText(body.note, 500, 'The note'));
  if (body.paidNote !== undefined) set.set('paid_note', readText(body.paidNote, 200, 'The payment note'));
  if (body.paidCents !== undefined) {
    const cents = body.paidCents === null || body.paidCents === '' ? null : Number(body.paidCents);
    if (cents !== null && (!Number.isInteger(cents) || cents < 0 || cents > 500_000)) throw refuse(400, 'bad_amount', 'Check the amount that was paid. Nothing was saved.');
    set.set('paid_cents', cents);
  }
  if (body.paidHow !== undefined) {
    if (!['not_paid', 'gymdesk', 'other', 'card'].includes(String(body.paidHow))) throw refuse(400, 'bad_pay', 'Choose how it was paid. Nothing was saved.');
    set.set('paid_how', body.paidHow);
  }
  return set;
}

/** Cash and checks are for the two owners only, so only they can write "paid another way", and they say how. */
function assertPaid(actor: Actor, now: { paid_how: string; paid_cents: unknown; paid_note: unknown }, before: { paid_how: string; paid_cents: unknown; paid_note: unknown } | null): void {
  const same = before && before.paid_how === now.paid_how && (before.paid_cents ?? null) === (now.paid_cents ?? null) && (before.paid_note ?? null) === (now.paid_note ?? null);
  if (same) return;
  if (before?.paid_how === 'card') throw refuse(409, 'paid_by_card', 'This was paid by card here, so how it was paid cannot be changed. Nothing was saved.');
  if (now.paid_how === 'card') throw refuse(400, 'bad_pay', 'To take a card, use Book for a family. Nothing was saved.');
  if (now.paid_how === 'other' || before?.paid_how === 'other') needOwner(actor, 'write that this was paid another way');
  if (now.paid_how === 'other' && String(now.paid_note ?? '').length < 3) throw refuse(400, 'note_required', 'Write how it was paid. Nothing was saved.');
  if (now.paid_how === 'not_paid' && now.paid_cents) throw refuse(400, 'bad_pay', 'Choose how it was paid, or leave the amount empty. Nothing was saved.');
}

// ---------------------------------------------------------------------------
// Adding a child.
// ---------------------------------------------------------------------------

/** The child to add, locked: one we have, a student, or a new one. Children we have are the ones this login can see. */
async function childToAdd(ctx: Ctx, client: Sql, session: Session, input: { kidId: string; memberId: string }): Promise<KidRow> {
  if (input.kidId) {
    const kid = await lockLiveKid(client, input.kidId);
    if (!kid) throw notFound();
    return kid;
  }
  return kidOfStudent(client, input.memberId, session.locationId, ctx.actor.email);
}

/** The ones with an allergy or a "may not pick up" are left open: that is not put away in passing, so the list asks. */
async function withoutWarning(client: Sql, actor: Actor, today: string, twins: Found[]): Promise<Found[]> {
  const { byKid, byMember } = await loadKids(client, actor, today, { kidIds: twins.map(twin => twin.kidId).filter(Boolean) as string[], memberIds: twins.filter(twin => !twin.kidId).map(twin => twin.memberId!) });
  return twins.filter(twin => { const kid = twin.kidId ? byKid.get(twin.kidId) : byMember.get(twin.memberId!); return !kid?.allergies.length && !kid?.mayNot.length; });
}
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export async function addKid(ctx: Ctx, sessionId: string): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  const place = (await mySession(ctx, sessionId)).locationId;
  needDesk(actor, 'add a child');
  refuseCards(body);
  const key = readKey(body.key);
  const facts = isObject(body.facts) ? body.facts : {};
  const typed = isObject(body.new) ? body.new : null;
  const kidId = typed ? '' : String(body.kidId ?? ''), memberId = typed || kidId ? '' : String(body.memberId ?? '');
  const spot = readSpot(actor, body);
  // "Not paid yet" is what every new sign-up starts with. Anything else is written where the login has the money side.
  if ((spot.get('paid_how') ?? 'not_paid') !== 'not_paid' || spot.get('paid_cents') != null || spot.get('paid_note')) needPaid(actor, place);
  assertPaid(actor, { paid_how: String(spot.get('paid_how') ?? 'not_paid'), paid_cents: spot.get('paid_cents'), paid_note: spot.get('paid_note') }, null);
  if (kidId) await mayUseKid(ctx, kidId);
  else if (memberId) await mayUseStudent(ctx, memberId);
  else if (!typed) throw refuse(400, 'bad_child', 'Choose a child, or type a new one. Nothing was saved.');

  const made = await withTx(pool, async client => {
    const session = await lockSession(client, sessionId);
    const earlier = (await client.query(`select id::text as id, session_id::text as session_id, status from gn_spots where client_key = $1`, [key])).rows[0];
    if (earlier) {
      if (earlier.session_id !== sessionId || earlier.status !== 'on') throw refuse(409, 'key_in_use', 'Refresh the page and start again. Nothing was saved.');
      return { id: String(earlier.id), status: 200 };
    }
    assertLive(session, today);
    let child: KidRow;
    const isOther = typed?.sameChildOk === true || body.sameChildOk === true;
    if (typed) {
      const twins = await sameChild(client, actor, today, typed);
      if (twins.length && !isOther) throw new GnRefusal(409, 'same_child', `${twins[0].first} ${twins[0].last} with this parent is already in the CRM. Use that child.`, async () => ({ kids: twins }));
      assertRoom(session, ctx);
      child = (await lockLiveKid(client, await newKid(client, actor, session.locationId, typed, facts, today)))!;
      // The desk said it is another child, so no page asks again.
      for (const twin of await withoutWarning(client, actor, today, twins)) await decide(client, actor, { kidId: String(child.id), memberId: '' }, { kidId: twin.kidId ?? '', memberId: twin.memberId ?? '' }, false);
    } else {
      child = await childToAdd(ctx, client, session, { kidId, memberId });
      const there = (await client.query(`select 1 from gn_spots where session_id = $1 and kid_id = $2 and status = 'on'`, [sessionId, child.id])).rows[0];
      if (there) throw refuse(409, 'already_on', `${await firstName(client, child)} is already on this list.`);
      const { first_name: first, last_name: last } = (await client.query(`select coalesce(m.first_name, k.first_name) as first_name, coalesce(m.last_name, k.last_name) as last_name from gn_kids k left join members m on m.id = k.member_id where k.id = $1`, [child.id])).rows[0];
      const twins = await sameOnList(client, actor, today, sessionId, String(child.id), `${first} ${last}`);
      if (twins.length && !isOther) throw new GnRefusal(409, 'same_on_list', `${twins[0].first} ${twins[0].last} is already on this list. Is it the same child?`, async () => ({ kids: twins }));
      for (const twin of await withoutWarning(client, actor, today, twins)) await decide(client, actor, { kidId: String(child.id), memberId: '' }, { kidId: twin.kidId!, memberId: '' }, false);
      assertRoom(session, ctx);
      const said = readFacts(actor, { waiverAt: session.locationId, ...facts }, today);
      if (said.size) await saveFacts(client, actor, child, body.version ?? facts.version, said, today);
    }
    const columns = [...spot.keys()];
    const id = String((await client.query(
      `insert into gn_spots (session_id, kid_id, client_key, created_by, updated_by, staff_changed_at${columns.map(column => ', ' + column).join('')})
       values ($1, $2, $3, $4, $4, clock_timestamp()${columns.map((_, i) => `, $${i + 5}`).join('')}) returning id`, [sessionId, child.id, key, actor.email, ...spot.values()])).rows[0].id);
    await audit(client, { by: actor.email, action: 'gn_spot_added', entity: 'gn_spot', id, locationId: session.locationId, text: `Added to ${session.name}, ${session.from}.`, more: { sessionId, kidId: String(child.id) } });
    return { id, status: 201 };
  });
  return { status: made.status, body: { row: await row(pool, actor, ctx, sessionId, made.id), session: await sessionView(pool, actor, sessionId, today) } };
}

/** Children on this list with the same name, when nobody said yet that it is another child. */
async function sameOnList(client: Sql, actor: Actor, today: string, sessionId: string, kidId: string, name: string): Promise<OnList[]> {
  const rows = (await client.query(
    `select k.id::text as id from gn_spots p join gn_kids k on k.id = p.kid_id, gn_kids me
      where p.session_id = $1 and p.status = 'on' and me.id = $2 and k.id <> me.id and not (k.not_same && array[me.id, me.member_id]) and not (me.not_same && array[k.id, k.member_id]) and not (k.member_id is not null and me.member_id is not null)`, [sessionId, kidId])).rows;
  const { byKid } = await loadKids(client, actor, today, { kidIds: rows.map(row => String(row.id)) });
  return [...byKid.values()].filter(kid => maybeOneName(`${kid.first} ${kid.last}`, name))
    .map(kid => ({ kidId: kid.kidId, memberId: kid.memberId, first: kid.first, last: kid.last, age: kid.age, parentName: kid.parents[0]?.name || '', school: '', allergies: kid.allergies.map(item => item.text), noAllergiesOn: kid.noAllergiesOn, mayNot: kid.mayNot }));
}

/** Holds for owners too: raise the number first. */
function assertRoom(session: Session, ctx: Ctx): void {
  if (session.taken < session.spots) return;
  const { words } = signUpWords(session.taken, session.spots);
  const text = session.taken === session.spots ? `All ${session.spots} spots are taken. Nobody was added.` : `${words} Nobody was added.`;
  throw new GnRefusal(409, 'full', text, withSession(ctx.actor, session.id, ctx.today));
}

const firstName = async (db: Db, kid: KidRow): Promise<string> =>
  String((kid.member_id ? (await db.query(`select first_name from members where id = $1`, [kid.member_id])).rows[0]?.first_name : null) || kid.first_name);

// ---------------------------------------------------------------------------
// Changing and taking off.
// ---------------------------------------------------------------------------

export async function whereIsSpot(ctx: Ctx, spotId: string): Promise<string> {
  const spot = isUuid(spotId) ? (await ctx.pool.query(`select p.session_id::text as session_id, s.location_id from gn_spots p join gn_sessions s on s.id = p.session_id where p.id = $1`, [spotId])).rows[0] : null;
  if (!spot) throw notFound();
  needCamps(ctx, String(spot.location_id));
  return String(spot.session_id);
}

/** The date, the child, and the spot, locked, when the spot is still what the person saw. */
export async function lockSpot(ctx: Ctx, client: Sql, sessionId: string, spotId: string, other: string | null = null, status: 'on' | 'off' = 'on'): Promise<{ session: Session; other: Session | null; spot: Record<string, any>; kid: KidRow; first: string }> {
  const sessions = await lockSessions(client, other ? [sessionId, other] : [sessionId]);
  const session = sessions.get(sessionId);
  if (!session) throw notFound();
  const kid = (await lockLiveKid(client, String((await client.query(`select kid_id from gn_spots where id = $1`, [spotId])).rows[0].kid_id)))!;
  await client.query(`select id from gn_spots where id = $1 for update`, [spotId]);
  const spot = (await client.query(`select p.*, ${versionSql('p.updated_at')} as version from gn_spots p where p.id = $1`, [spotId])).rows[0];
  if (spot.version !== ctx.body.version || spot.status !== status) {
    throw new GnRefusal(409, 'changed', 'Somebody else changed this just now. Nothing was saved. Look again.',
      async db => ({ row: await row(db, ctx.actor, ctx, sessionId, spotId), session: await sessionView(db, ctx.actor, sessionId, ctx.today) }));
  }
  return { session, other: other ? sessions.get(other) ?? null : null, spot, kid, first: await firstName(client, kid) };
}

const LABELS: Record<string, string> = { arrives: 'how they get here', note: 'the note', paid_how: 'how it was paid', paid_cents: 'how it was paid', paid_note: 'how it was paid' };

export async function changeSpot(ctx: Ctx, spotId: string): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  const sessionId = await whereIsSpot(ctx, spotId);
  needDesk(actor, 'change this');
  refuseCards(body);
  const typed = readSpot(actor, body);
  await withTx(pool, async client => {
    const { session, spot } = await lockSpot(ctx, client, sessionId, spotId);
    // Also when it is what is on file already, so a guess is never answered.
    if ([...typed.keys()].some(column => column.startsWith('paid_'))) needPaid(actor, session.locationId);
    const changed = [...typed].filter(([column, value]) => (spot[column] ?? null) !== (value ?? null));
    if (!changed.length) return;
    const next = { ...spot, ...Object.fromEntries(changed) } as { paid_how: string; paid_cents: unknown; paid_note: unknown };
    assertPaid(actor, next, spot as typeof next);
    await client.query(
      `update gn_spots set ${changed.map(([column], i) => `${column} = $${i + 3}`).join(', ')}, staff_changed_at = clock_timestamp(), updated_by = $2, updated_at = clock_timestamp() where id = $1`,
      [spotId, actor.email, ...changed.map(([, value]) => value)]);
    await audit(client, {
      by: actor.email, action: 'gn_spot_changed', entity: 'gn_spot', id: spotId, locationId: session.locationId, text: `Changed ${[...new Set(changed.map(([column]) => LABELS[column]))].join(', ')}.`,
      more: { sessionId, changes: Object.fromEntries(changed.map(([column, value]) => [column, { from: spot[column] ?? null, to: value ?? null }])) },
    });
  });
  return { status: 200, body: { row: await row(pool, actor, ctx, sessionId, spotId), session: await sessionView(pool, actor, sessionId, today) } };
}

/**
 * What a window said when it was opened. The clock goes on, and somebody else may give money back or
 * change the date meanwhile, so what goes back can be another thing now. Then nothing is saved, and the
 * page shows what holds now. Under the locks. A page from before this sends nothing.
 */
const stale = (ctx: Ctx, sessionId: string, spotId: string, words: string) => new GnRefusal(409, 'changed', `${words} Nothing was saved. Look again.`,
  async db => ({ row: await row(db, ctx.actor, ctx, sessionId, spotId), session: await sessionView(db, ctx.actor, sessionId, ctx.today) }));
function assertSaw(ctx: Ctx, at: { sessionId: string; spotId: string }, due: OwedBack | null): void {
  const { saw } = ctx.body;
  if (!isObject(saw) || (Number(saw.cents ?? 0) === (due?.cents ?? 0) && (saw.credit === true) === (due?.credit === true))) return;
  throw stale(ctx, at.sessionId, at.spotId, `What the family gets is not what this window said. Now: ${due?.words || 'Nobody paid for this.'}`);
}
/** The same for a move: what had gone back, whether there is a refund after it, and the date the family asks for. */
function assertSawMove(ctx: Ctx, at: { sessionId: string; spotId: string }, now: { wentBackCents: number; late: boolean; askedAt: string | null }): void {
  const { saw } = ctx.body;
  if (!isObject(saw)) return;
  if (typeof saw.wentBackCents === 'number' && saw.wentBackCents !== now.wentBackCents) throw stale(ctx, at.sessionId, at.spotId, 'What went back for this child changed meanwhile.');
  if (typeof saw.late === 'boolean' && saw.late !== now.late) throw stale(ctx, at.sessionId, at.spotId, now.late ? 'It is too late for a refund now, so there is none after this move either.' : 'There is still a refund for this date now.');
  if (saw.askedAt !== undefined && (saw.askedAt ?? null) !== now.askedAt) throw stale(ctx, at.sessionId, at.spotId, 'The family wrote something else about moving meanwhile.');
}

export async function removeSpot(ctx: Ctx, spotId: string): Promise<Answer> {
  const { pool, actor, body, today, now } = ctx;
  const sessionId = await whereIsSpot(ctx, spotId);
  needDesk(actor, 'take a child off');
  refuseCards(body);
  const reason = readText(body.reason, 200, 'The reason');
  if (!reason || reason.length < 3) throw refuse(400, 'reason_required', 'Write why. Nothing was saved.');
  const giveBack = body.giveBack ?? 'rule';
  if (giveBack !== 'rule' && giveBack !== 'all' && giveBack !== 'credit') throw refuse(400, 'bad_refund', 'Choose what goes back. Nothing was saved.');
  if (giveBack === 'all') needManager(actor, 'give everything back');
  if (giveBack === 'credit') needManager(actor, 'give a free credit');
  const at = (await mySession(ctx, sessionId)).locationId, money = seesPaid(actor, at);
  if (giveBack !== 'rule') needPaid(actor, at);
  await withTx(pool, async client => {
    const { session, spot, kid, first } = await lockSpot(ctx, client, sessionId, spotId);
    await assertNotHere(client, spot, sessionId, today, now, first);
    if (spot.order_item_id) await lockItem(client, String(spot.order_item_id));
    if (giveBack === 'credit' && !hasCredits(session.kind)) throw refuse(400, 'bad_refund', isWeekly(session.kind) ? `${KIND_NAMES[session.kind]} has no credits. Nothing was saved.` : 'Summer Camp has no credits. The family can move to another week. Nothing was saved.');
    const paid = spot.order_item_id ? (await spotPayments(client, [spotId], now)).get(spotId)! : null;
    const { refundDays } = await bookSettings(client, session.locationId), terms = paidFor(spot, paid);
    const due = terms ? owedBack(session, now, refundDays, terms, giveBack) : null;
    // Without payments the window said nothing about money, so there is nothing to compare, and nothing to tell.
    if (money) assertSaw(ctx, { sessionId, spotId }, due);
    // Never a credit and money: no refund is on its way, and until this is saved none can start.
    if (due?.credit && paid) await assertNothingWaiting(client, paid.itemId);
    await client.query(
      `update gn_spots set status = 'off', off_by = $2, off_at = clock_timestamp(), off_reason = $3, refund_due_cents = $4, staff_changed_at = clock_timestamp(), updated_by = $2, updated_at = clock_timestamp() where id = $1`,
      [spotId, actor.email, reason, paid && due ? due.cents : null]);
    if (paid) await client.query(`update gn_order_items set move_asked_at = null, move_asked_session = null, move_asked_note = null where id = $1`, [paid.itemId]);
    if (due?.credit) {
      if (spot.credit_id) await freeCredit(client, { creditId: String(spot.credit_id), spotId, session, by: actor.email });
      else await makeCredit(client, { spotId, kidId: String(kid.id), session, itemId: paid?.itemId ?? null, why: reason, by: actor.email });
    }
    const said = !due ? '' : due.credit ? spot.credit_id ? ' The free credit is there again.' : ' The family has a free credit.' : due.cents ? ` ${dollars(due.cents)} is to be refunded.` : paid ? ' No money goes back.' : '';
    await audit(client, {
      by: actor.email, action: 'gn_spot_removed', entity: 'gn_spot', id: spotId, locationId: session.locationId, text: `Taken off ${session.name}, ${session.from}: ${reason}${said}`,
      more: { sessionId, kidId: String(spot.kid_id), ...(due ? { daysAhead: due.daysAhead, refundDueCents: due.cents, credit: due.credit, byRule: giveBack === 'rule', itemId: paid?.itemId ?? null } : {}) },
    });
  });
  if (!money) return { status: 200, body: { session: await sessionView(pool, actor, sessionId, today), refund: null, credit: null } };
  const credit = (await findCredits(pool, 'c.used_spot_id is null and (c.from_spot_id = $1 or c.id = (select p.credit_id from gn_spots p where p.id = $1))', [spotId]))[0] ?? null;
  return { status: 200, body: { session: await sessionView(pool, actor, sessionId, today), refund: await refundAnswer(pool, ctx.env, actor, spotId), credit } };
}

/** How a spot was paid, for the rule. Null when nobody paid. */
export function paidFor(spot: Record<string, any>, paid: { cents: number; wentBackCents: number; ended: boolean } | null): PaidFor | null {
  const how = spot.credit_id ? 'credit' as const : spot.order_item_id ? 'card' as const : spot.paid_how === 'gymdesk' || spot.paid_how === 'other' ? 'elsewhere' as const : null;
  return how && { how, cents: paid?.cents ?? 0, wentBackCents: paid?.wentBackCents ?? 0, ended: paid?.ended, usedMove: spot.used_move === true };
}

/**
 * The first date is over. The family was told it may move to another date, so a manager still can:
 * to one that has not begun, and without a refund later, as after every late move.
 */
function assertLater(actor: Actor, to: Session, today: string): void {
  if (!isManager(actor)) throw refuse(403, 'forbidden', 'This camp is over. Only an owner or a manager can give another date now. Nothing was changed.');
  if (to.from <= today) throw refuse(409, 'over', 'Choose a date that has not begun. Nothing was changed.');
}

/** A child who is here now has to be picked up first. A night can end after midnight, so last evening counts too. */
async function assertNotHere(client: Sql, spot: Record<string, any>, sessionId: string, today: string, now: Ctx['now'], first: string): Promise<void> {
  const here = (await client.query(`select 1 from gn_visits v where v.kid_id = $1 and v.session_id = $2 and (v.on_day = $3 and v.undone_at is null and v.left_at is null or ${stillHereSql('$3', '$4')})`, [spot.kid_id, sessionId, today, now])).rows[0];
  if (here) throw refuse(409, 'still_here', `${first} is here now. Press Picked up first.`);
}

/** What was paid goes along. A difference in price is written down for staff, and nobody is charged or given money for it. */
export async function moveSpot(ctx: Ctx, spotId: string): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  const sessionId = await whereIsSpot(ctx, spotId);
  needDesk(actor, 'move a child');
  needPaid(actor, (await mySession(ctx, sessionId)).locationId);
  refuseCards(body);
  const note = readText(body.note, 200, 'The note');
  const target = await mySession(ctx, String(body.sessionId ?? ''));
  const moved = await withTx(pool, async client => {
    const { session: from, other, spot, kid, first } = await lockSpot(ctx, client, sessionId, spotId, target.id);
    const to = other!;
    if (to.id === from.id) throw refuse(400, 'same_date', `${first} is on this date already. Nothing was changed.`);
    if (to.locationId !== from.locationId) throw refuse(409, 'other_location', 'Choose a date at the same location. Each location has its own bank account. Nothing was changed.');
    if (to.kind !== from.kind) throw refuse(409, 'other_program', 'Choose a date of the same program. Nothing was changed.');
    if (from.status === 'canceled' || from.to >= today) assertLive(from, today); else assertLater(actor, to, today);
    assertLive(to, today);
    await assertNotHere(client, spot, from.id, today, ctx.now, first);
    const terms = paidFor(spot, null);
    if (terms && hasCredits(from.kind)) {
      // The new date would have its own refund, so a late move would undo the 24 hours.
      if (terms.how === 'credit') throw refuse(409, 'use_credit', `${first} is here with a free credit. Take ${first} off, and use the credit for the other date. Nothing was changed.`);
      if (!inTime(from, ctx.now, 0)) throw refuse(409, 'use_credit', `It starts in less than 24 hours, or it began, so the payment does not move. Take ${first} off instead. Before the start the family gets a free credit, and it is good for the other date. Nothing was changed.`);
    }
    if ((await client.query(`select 1 from gn_spots where session_id = $1 and kid_id = $2 and status = 'on'`, [to.id, kid.id])).rowCount) throw refuse(409, 'already_on', `${first} is already on that date. Nothing was changed.`);
    assertRoom(to, ctx);
    const item = spot.order_item_id ? (await client.query(`select * from gn_order_items where id = $1 for update`, [spot.order_item_id])).rows[0] : null;
    if (item) await assertNothingWaiting(client, String(item.id));
    const difference = item ? await moveDifference(client, item, to, spot) : null;
    // Summer Camp: too late for a refund and moved instead, so there is none later either.
    const paid = item ? (await spotPayments(client, [spotId], ctx.now)).get(spotId)! : null, usedMove = paid?.late === true;
    if (paid) assertSawMove(ctx, { sessionId, spotId }, { wentBackCents: paid.wentBackCents, late: usedMove, askedAt: paid.asked?.at ?? null });
    await client.query(
      `update gn_spots set status = 'off', off_by = $2, off_at = clock_timestamp(), off_reason = $3, staff_changed_at = clock_timestamp(), updated_by = $2, updated_at = clock_timestamp() where id = $1`, [spotId, actor.email, `Moved to ${placeWords(to)}`]);
    const id = String((await client.query(
      `insert into gn_spots (session_id, kid_id, arrives, paid_how, paid_cents, paid_note, note, order_item_id, kept_back_cents, kept_price_cents, used_move, moved_from, moved_difference_cents, created_by, updated_by, staff_changed_at)
       select $2, p.kid_id, p.arrives, p.paid_how, p.paid_cents, p.paid_note, p.note, p.order_item_id, p.kept_back_cents, p.kept_price_cents, $3, p.id, $4, $5, $5, clock_timestamp() from gn_spots p where p.id = $1 returning id`, [spotId, to.id, usedMove, difference?.cents ?? null, actor.email])).rows[0].id);
    if (item) await client.query(`update gn_order_items set move_asked_at = null, move_asked_session = null, move_asked_note = null where id = $1`, [item.id]);
    await audit(client, {
      by: actor.email, action: 'gn_spot_moved', entity: 'gn_spot', id, locationId: from.locationId, text: `Moved from ${placeWords(from)} to ${placeWords(to)}.${difference ? ` ${difference.words}` : ''}${note ? ` ${note}` : ''}`,
      more: { fromSpotId: spotId, fromSessionId: from.id, sessionId: to.id, kidId: String(kid.id), differenceCents: difference?.cents ?? (item ? 0 : null), usedMove },
    });
    return { id, difference };
  });
  return { status: 200, body: { row: await row(pool, actor, ctx, target.id, moved.id), session: await sessionView(pool, actor, target.id, today), from: await sessionView(pool, actor, sessionId, today), difference: await withGiveBack(pool, ctx.env, actor, moved.difference) } };
}

/**
 * A child who paid by card and was taken off, on the list again: on the same date, or on another
 * one. The payment is the same one, and what was owed back is not owed any more. Not after money
 * went back, or while a refund is on its way: then the family books again.
 */
export async function putBack(ctx: Ctx, spotId: string): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  const sessionId = await whereIsSpot(ctx, spotId);
  needDesk(actor, 'put a child back');
  needPaid(actor, (await mySession(ctx, sessionId)).locationId);
  refuseCards(body);
  const note = readText(body.note, 200, 'The note'), target = await mySession(ctx, String(body.sessionId ?? sessionId));
  const made = await withTx(pool, async client => {
    const { session: from, other, spot, kid, first } = await lockSpot(ctx, client, sessionId, spotId, target.id, 'off');
    const to = other!, moving = to.id !== from.id;
    if (!spot.order_item_id) throw refuse(409, 'not_paid', 'Nobody paid for this by card here. Use Add a child. Nothing was changed.');
    if (to.locationId !== from.locationId) throw refuse(409, 'other_location', 'Choose a date at the same location. Each location has its own bank account. Nothing was changed.');
    if (to.kind !== from.kind) throw refuse(409, 'other_program', 'Choose a date of the same program. Nothing was changed.');
    if (from.to < today && from.status === 'on') assertLater(actor, to, today);
    assertLive(to, today);
    const item = (await client.query(`select * from gn_order_items where id = $1 for update`, [spot.order_item_id])).rows[0];
    if ((await client.query(`select 1 from gn_spots where (order_item_id = $1 and status = 'on') or moved_from = $2`, [item.id, spotId])).rowCount) throw refuse(409, 'changed', `${first} is on a list for this payment already. Nothing was changed.`);
    const credit = (await client.query(`select id::text as id, used_spot_id from gn_credits where from_spot_id = $1 and ended_at is null for update`, [spotId])).rows[0];
    if (credit?.used_spot_id) {
      const there = (await client.query(`select 1 from gn_spots where id = $1 and status = 'on'`, [credit.used_spot_id])).rowCount;
      throw refuse(409, 'credit_used', `${there ? `${first} is on another date with the free credit from this one. Take ${first} off there first.` : `The free credit from this date was used up on another date. An owner or a manager can give it back there first, under Taken off the list.`} Nothing was changed.`);
    }
    if (moving && credit) throw refuse(409, 'use_credit', `${first} has a free credit from this date. Use the credit for the other date. Nothing was changed.`);
    if (moving && hasCredits(from.kind) && !Number(spot.refund_due_cents ?? 0)) throw refuse(409, 'use_credit', 'This was taken off too late to move the payment. An owner or a manager can give a free credit for another date. Nothing was changed.');
    await assertStillPaid(client, String(item.id), Number(spot.kept_back_cents ?? 0));
    if (credit) await closeCredit(client, { creditId: credit.id, locationId: from.locationId, why: 'Put back on the same date.', by: actor.email });
    if ((await client.query(`select 1 from gn_spots where session_id = $1 and kid_id = $2 and status = 'on'`, [to.id, kid.id])).rowCount) throw refuse(409, 'already_on', `${first} is already on that date. Nothing was changed.`);
    assertRoom(to, ctx);
    // On the same date again nothing changes, except that what was given back since is not open any more.
    const was = moving ? null : (await spotPayments(client, [spotId], ctx.now)).get(spotId)?.difference ?? null;
    const difference = moving ? await moveDifference(client, item, to, spot) : null, differenceCents = difference?.cents ?? (was ? (was.cents < 0 ? -was.openCents : was.cents) : 0);
    const { refundDays } = await bookSettings(client, from.locationId);
    // Taken off in time and moved instead of refunded, or we canceled: then the new date has its own refund rule.
    const tooLate = isWeekly(from.kind) ? !inTime({ ...from, status: 'on' }, ctx.now, refundDays) : daysUntil(from, today) < refundDays;
    const usedMove = !hasCredits(from.kind) && from.status !== 'canceled' && (spot.used_move === true || moving && !Number(spot.refund_due_cents ?? 0) && tooLate);
    await client.query(
      `update gn_spots set refund_due_cents = null, off_reason = off_reason || $3, staff_changed_at = clock_timestamp(), updated_by = $2, updated_at = clock_timestamp() where id = $1`,
      [spotId, actor.email, moving ? `. Later put on ${placeWords(to)}` : '. Put back later']);
    const id = String((await client.query(
      `insert into gn_spots (session_id, kid_id, arrives, paid_how, paid_cents, paid_note, note, order_item_id, kept_back_cents, kept_price_cents, used_move, moved_from, moved_difference_cents, created_by, updated_by, staff_changed_at)
       select $2, $6, p.arrives, p.paid_how, p.paid_cents, p.paid_note, p.note, p.order_item_id, p.kept_back_cents, p.kept_price_cents, $3, p.id, $4, $5, $5, clock_timestamp() from gn_spots p where p.id = $1 returning id`, [spotId, to.id, usedMove, differenceCents || null, actor.email, kid.id])).rows[0].id);
    await audit(client, {
      by: actor.email, action: 'gn_spot_put_back', entity: 'gn_spot', id, locationId: from.locationId, text: `Put back on ${placeWords(to)}${moving ? `, after ${placeWords(from)}` : ''}.${Number(spot.refund_due_cents) ? ` ${dollars(Number(spot.refund_due_cents))} is not owed any more.` : ''}${difference ? ` ${difference.words}` : ''}${note ? ` ${note}` : ''}`,
      more: { fromSpotId: spotId, sessionId: to.id, kidId: String(kid.id), itemId: String(item.id), refundDueCents: Number(spot.refund_due_cents ?? 0), differenceCents, usedMove },
    });
    return { id, difference };
  });
  return { status: 200, body: { row: await row(pool, actor, ctx, target.id, made.id), session: await sessionView(pool, actor, target.id, today), from: await sessionView(pool, actor, sessionId, today), difference: await withGiveBack(pool, ctx.env, actor, made.difference) } };
}

/** Every camp and night of one student from the last 60 days on. Only at locations of this login. */
export async function studentSpots(ctx: Ctx): Promise<Answer> {
  const { pool, actor, sides, search, today, now } = ctx;
  needDesk(actor, 'see this');
  const memberId = tidy(search.get('memberId'));
  await mayUseStudent(ctx, memberId);
  const spots = (await pool.query(
    `select p.id::text as id, p.session_id::text as session_id, p.paid_how, p.paid_cents, p.credit_id, s.location_id from gn_spots p join gn_kids k on k.id = p.kid_id join gn_sessions s on s.id = p.session_id
      where k.member_id = $1 and p.status = 'on' and s.location_id = any($2::text[]) and exists (select 1 from gn_session_days d where d.session_id = s.id and d.on_day >= $3::date)`, [memberId, sides.camps, plusDays(today, -60)])).rows;
  const sessions = spots.length ? await findSessions(pool, 's.id = any($1::uuid[])', [spots.map(spot => spot.session_id)]) : [];
  const payments = new Map((await Promise.all([...new Set(spots.map(spot => spot.location_id))].map(place => spotPayments(pool, spots.filter(spot => spot.location_id === place && spot.paid_how === 'card' && seesPaid(actor, place)).map(spot => spot.id), now)))).flatMap(found => [...found]));
  return {
    status: 200,
    body: {
      today,
      credits: await findCredits(pool, 'c.used_spot_id is null and c.location_id = any($2::text[]) and c.kid_id = (select k.id from gn_kids k where k.member_id = $1)', [memberId, sides.camps.filter(id => seesPaid(actor, id))]),
      spots: sessions.map(session => {
        const money = seesPaid(actor, session.locationId), spot = spots.find(one => one.session_id === session.id)!, payment = payments.get(spot.id) ?? null, words = payment?.refund.words ?? (spot.credit_id ? owedBack(session, now, 0, paidFor(spot, null)!).words : null);
        return {
          spotId: spot.id, sessionId: session.id, locationId: session.locationId, kind: session.kind, program: KIND_NAMES[session.kind], name: session.name, when: whenWords(session), from: session.from, to: session.to, over: session.to < today,
          paid: money ? { how: spot.paid_how, cents: spot.paid_cents == null ? null : Number(spot.paid_cents) } : null, refund: money && session.to >= today ? words : null, askedToMove: !!payment?.asked,
        };
      }),
    },
  };
}
