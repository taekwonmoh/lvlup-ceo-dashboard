/**
 * Children on a Go Ninja camp week, no-school day, or Parent Night Out.
 *
 *   POST  /v1/goninja/sessions/:id/kids   add a child by hand
 *   PATCH /v1/goninja/spots/:id           how they get here, how it was paid, a note
 *   POST  /v1/goninja/spots/:id/remove    take a child off
 *
 * No money moves here. "Paid" is a note for the desk and never CRM income.
 * Locks are always in this order: the date, the child, the spot, the visit.
 */
import { type Actor } from './auth.ts';
import {
  audit, GnRefusal, needCamps, needDesk, needOwner, needPaid, notFound, readKey, readText, refuse, refuseCards, versionSql, type Answer, type Ctx, type Db,
} from './gn-access.ts';
import { decide, kidOfStudent, loadKids, lockLiveKid, mayUseKid, mayUseStudent, newKid, readFacts, sameChild, saveFacts, type Found, type KidRow, type OnList } from './gn-kids.ts';
import { assertLive, lockSession, mySession, rosterRows, sessionView, withSession, type RosterRow, type Session } from './gn-sessions.ts';
import { stillHereSql } from './gn-visits.ts';
import { maybeOneName, signUpWords } from './gn-words.ts';
import { isUuid, withTx, type Sql } from './query.ts';

const row = async (db: Db, actor: Actor, today: string, session: string, spotId: string): Promise<RosterRow | null> => (await rosterRows(db, actor, today, session, today, spotId))[0] ?? null;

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
    if (!['not_paid', 'gymdesk', 'other'].includes(String(body.paidHow))) throw refuse(400, 'bad_pay', 'Choose how it was paid. Nothing was saved.');
    set.set('paid_how', body.paidHow);
  }
  return set;
}

/** Cash and checks are for the two owners only, so only they can write "paid another way", and they say how. */
function assertPaid(actor: Actor, now: { paid_how: string; paid_cents: unknown; paid_note: unknown }, before: { paid_how: string; paid_cents: unknown; paid_note: unknown } | null): void {
  const same = before && before.paid_how === now.paid_how && (before.paid_cents ?? null) === (now.paid_cents ?? null) && (before.paid_note ?? null) === (now.paid_note ?? null);
  if (same) return;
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
      const said = readFacts(actor, facts, today);
      if (said.size) await saveFacts(client, actor, child, body.version ?? facts.version, said, today);
    }
    const columns = [...spot.keys()];
    const id = String((await client.query(
      `insert into gn_spots (session_id, kid_id, client_key, created_by, updated_by, staff_changed_at${columns.map(column => ', ' + column).join('')})
       values ($1, $2, $3, $4, $4, clock_timestamp()${columns.map((_, i) => `, $${i + 5}`).join('')}) returning id`, [sessionId, child.id, key, actor.email, ...spot.values()])).rows[0].id);
    await audit(client, { by: actor.email, action: 'gn_spot_added', entity: 'gn_spot', id, locationId: session.locationId, text: `Added to ${session.name}, ${session.from}.`, more: { sessionId, kidId: String(child.id) } });
    return { id, status: 201 };
  });
  return { status: made.status, body: { row: await row(pool, actor, today, sessionId, made.id), session: await sessionView(pool, actor, sessionId, today) } };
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

async function whereIsSpot(ctx: Ctx, spotId: string): Promise<string> {
  const spot = isUuid(spotId) ? (await ctx.pool.query(`select p.session_id::text as session_id, s.location_id from gn_spots p join gn_sessions s on s.id = p.session_id where p.id = $1`, [spotId])).rows[0] : null;
  if (!spot) throw notFound();
  needCamps(ctx, String(spot.location_id));
  return String(spot.session_id);
}

/** The date, the child, and the spot, locked, when the spot is still what the person saw. */
async function lockSpot(ctx: Ctx, client: Sql, sessionId: string, spotId: string): Promise<{ session: Session; spot: Record<string, any>; first: string }> {
  const session = await lockSession(client, sessionId);
  const kid = (await lockLiveKid(client, String((await client.query(`select kid_id from gn_spots where id = $1`, [spotId])).rows[0].kid_id)))!;
  await client.query(`select id from gn_spots where id = $1 for update`, [spotId]);
  const spot = (await client.query(`select p.*, ${versionSql('p.updated_at')} as version from gn_spots p where p.id = $1`, [spotId])).rows[0];
  if (spot.version !== ctx.body.version || spot.status !== 'on') {
    throw new GnRefusal(409, 'changed', 'Somebody else changed this just now. Nothing was saved. Look again.',
      async db => ({ row: await row(db, ctx.actor, ctx.today, sessionId, spotId), session: await sessionView(db, ctx.actor, sessionId, ctx.today) }));
  }
  return { session, spot, first: await firstName(client, kid) };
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
  return { status: 200, body: { row: await row(pool, actor, today, sessionId, spotId), session: await sessionView(pool, actor, sessionId, today) } };
}

export async function removeSpot(ctx: Ctx, spotId: string): Promise<Answer> {
  const { pool, actor, body, today, now } = ctx;
  const sessionId = await whereIsSpot(ctx, spotId);
  needDesk(actor, 'take a child off');
  refuseCards(body);
  const reason = readText(body.reason, 200, 'The reason');
  if (!reason || reason.length < 3) throw refuse(400, 'reason_required', 'Write why. Nothing was saved.');
  await withTx(pool, async client => {
    const { session, spot, first } = await lockSpot(ctx, client, sessionId, spotId);
    // Also after midnight, while a child from last evening waits for a parent.
    const here = (await client.query(`select 1 from gn_visits v where v.kid_id = $1 and v.session_id = $2 and ((v.on_day = $3 and v.undone_at is null and v.left_at is null) or (${stillHereSql('$3', '$4')}))`, [spot.kid_id, sessionId, today, now])).rows[0];
    if (here) throw refuse(409, 'still_here', `${first} is here now. Press Picked up first.`);
    await client.query(
      `update gn_spots set status = 'off', off_by = $2, off_at = clock_timestamp(), off_reason = $3, staff_changed_at = clock_timestamp(), updated_by = $2, updated_at = clock_timestamp() where id = $1`, [spotId, actor.email, reason]);
    await audit(client, { by: actor.email, action: 'gn_spot_removed', entity: 'gn_spot', id: spotId, locationId: session.locationId, text: `Taken off ${session.name}, ${session.from}: ${reason}`, more: { sessionId, kidId: String(spot.kid_id) } });
  });
  return { status: 200, body: { session: await sessionView(pool, actor, sessionId, today) } };
}
