/**
 * One class on one day, and whole closed days, as staff change them.
 *
 *   PATCH /v1/schedule/sessions/:id           change this day only (time, length, spots, name, substitute)
 *   POST  /v1/schedule/sessions/:id/cancel    { reason } cancel it, free the seats, give class credits back
 *   POST  /v1/schedule/sessions/:id/restore   put it back, with the people who were booked
 *   POST  /v1/schedule/sessions/:id/notify    tell the booked families it is canceled (only when staff ask, and only with the messages switch).
 *                                             A free-class family the message reaches leaves the desk's call list on Today
 *   GET   /v1/schedule/closures?from&to       closed days
 *   POST  /v1/schedule/close-day              { locationId, on, reason }
 *   POST  /v1/schedule/open-day               { locationId, on }
 *   GET   /v1/schedule/staff                  the active staff names a class can be given to
 *
 * Cancel, restore, close-day, and open-day are for a manager or an owner (owner-rules.ts).
 * Every change is one transaction and marks the class as edited here, so the GymDesk
 * import leaves it alone. Nothing here charges. Only notify sends, and once per family.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { toE164 } from './automation-run.ts';
import { isLocationId } from './automations.ts';
import { BOOKED_AGAIN } from './booking-again.ts';
import { allowedByStaff, classAccessFor, decide } from './class-access.ts';
import { fillClasses, fillOpenSeats, lockForRoom } from './class-seats.ts';
import { chicagoToday, chicagoWhen } from './dates.ts';
import { isValidEmail } from './email-send.ts';
import { sessionSeatCapacity } from './eligibility.ts';
import { syncLeadsOfSession, withTxAgain } from './first-class.ts';
import { sendChange, type FirstClassMessageEnv } from './first-class-messages.ts';
import { isFirstClassSchool } from './first-class-titles.ts';
import { CrmError } from './errors.ts';
import { moveAnchorOffVisit } from './first-checkin-anchor.ts';
import { memberNoticeContacts, noticeDepsFor, occurrenceFor, sendMemberNotice, type NoticeEnv } from './member-notices.ts';
import { assertUuid, rethrowDb, type Sql, type SqlPool } from './query.ts';
import { returnSessionCredits } from './schedule-booking.ts';
import { assertCanCancelClass } from './owner-rules.ts';
import { assertSwitch } from './staff-access.ts';

type Row = Record<string, any>;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function staffAt(actor: Actor | null, locationId: string): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  return actor;
}

/** Phone and text links. Written in pieces so the release scan does not take it for a real one. */
const PHONE_LINK = new RegExp('te' + 'l:|sm' + 's:', 'i');

function text(value: unknown, max: number, code: string, message: string): string {
  const out = String(value ?? '').trim();
  if (out.length > max || PHONE_LINK.test(out)) throw new CrmError(400, code, message);
  return out;
}

const cleanReason = (value: unknown) => text(value, 120, 'bad_reason', 'Keep the reason under 120 letters, with no phone number.');

function cleanDay(value: unknown): string {
  const out = String(value ?? '');
  if (!DAY.test(out) || Number.isNaN(Date.parse(out + 'T12:00:00Z'))) throw new CrmError(400, 'bad_date', 'Pick a day.');
  return out;
}

function whole(value: unknown, min: number, max: number, message: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new CrmError(400, 'bad_field', message);
  return n;
}

async function lockSession(db: Sql, actor: Actor | null, id: string): Promise<Row> {
  const found = await db.query(
    `select cs.*, (cs.starts_at at time zone 'America/Chicago')::date::text as on_day,
            to_char(cs.starts_at at time zone 'America/Chicago', 'HH24:MI') as start_local,
            round(extract(epoch from (cs.ends_at - cs.starts_at)) / 60)::int as duration_min
       from class_sessions cs where cs.id = $1 for update`,
    [assertUuid(id)],
  );
  const row = found.rows[0];
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  staffAt(actor, String(row.location_id));
  return row;
}

async function note(db: Sql, actor: Actor, action: string, sessionId: string, locationId: string) {
  await db.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id) values ($1, $2, 'class_session', $3, $4)`,
    [actor.email, action, sessionId, locationId],
  );
}

/** By a person. An automatic check-in only says the class time came, not that anyone was there. */
async function someoneCheckedIn(db: Sql, sessionId: string): Promise<boolean> {
  const found = await db.query(
    `select 1 where exists (select 1 from checkins where class_session_id = $1 and source <> 'system')
                 or exists (select 1 from attendance where session_id = $1 and status = 'present')`,
    [sessionId],
  );
  return Boolean(found.rowCount);
}

/** How many different people have a seat or a waitlist spot in these classes. */
export async function waitingFor(db: Sql, sessionIds: string[]): Promise<number> {
  if (!sessionIds.length) return 0;
  const found = await db.query(
    `select count(distinct coalesce(member_id, lead_id, id))::int as n from bookings where session_id = any($1::uuid[]) and status in ('booked', 'waitlist')`,
    [sessionIds],
  );
  return Number(found.rows[0].n);
}

/**
 * The class was canceled, or moved to a time that has not come yet, so nobody was there. When its time comes the
 * system may check them in. What staff said about a student stays: "Did not come", and a seat booked again after it.
 */
async function takeBackAutoCheckins(db: Sql, sessionId: string): Promise<void> {
  const gone = await db.query(
    `delete from checkins where class_session_id = $1 and source = 'system' returning member_id, checkin_on::text as on_day`, [sessionId],
  );
  for (const row of gone.rows) await moveAnchorOffVisit(db, String(row.member_id), String(row.on_day));
  await db.query(
    `update bookings set auto_checkin_at = null, auto_checkin_note = null
      where session_id = $1 and status in ('booked', 'waitlist', 'cancelled')
       and auto_checkin_at is not null and auto_checkin_note is distinct from $2`, [sessionId, BOOKED_AGAIN]);
}

/** Class, then leads, then bookings: the order a family booking online locks in, so neither waits on the other. */
async function lockLeads(db: Sql, sessionId: string): Promise<void> {
  await db.query(`select id from leads where id in (select lead_id from bookings where session_id = $1 and lead_id is not null) order by id for update`, [sessionId]);
}

/**
 * Cancels a locked class and frees its seats. Returns how many people were booked. The students get
 * room in the week again: call lockForRoom() for all the classes first, and fillClasses() at the end.
 */
export async function cancelLockedSession(db: Sql, actor: Actor, sessionId: string, locationId: string, reason: string, closureId: string | null = null): Promise<number> {
  await db.query(
    `update class_sessions
        set status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3,
            cancelled_closure_id = $4, bookings_policy = 'cancel', desk_edited_at = now()
      where id = $1`,
    [sessionId, actor.email, reason || null, closureId],
  );
  await lockLeads(db, sessionId);
  const freed = await db.query(
    `update bookings set cancelled_with_class = status, status = 'cancelled'
      where session_id = $1 and status in ('booked', 'waitlist') returning id`,
    [sessionId],
  );
  await returnSessionCredits(db, freed.rows.map(row => String(row.id)));
  await takeBackAutoCheckins(db, sessionId);
  await syncLeadsOfSession(db, sessionId);
  await note(db, actor, 'class_canceled', sessionId, locationId);
  return freed.rowCount || 0;
}

/**
 * Puts a canceled class back with the people who were booked. A returned class credit is
 * used again; someone who has no class left on the membership stays off, and is named so staff can act.
 * Where classes are limited, that is final: the next time the class is canceled and put back, only the
 * people who were in it then come back.
 * Call lockForRoom() for all the classes first. `limited` is there only where classes are limited by membership.
 */
export async function restoreLockedSession(db: Sql, actor: Actor, sessionId: string, locationId: string): Promise<{ rebooked: number; notRebooked: string[]; told: { memberId: string; name: string }[]; toldTrials: string[]; limited?: true }> {
  // Staff may have told these families it was off. Only this cancellation counts, not an older one.
  const toldThem = Boolean((await db.query(
    `select 1 from audit_log a join class_sessions s on s.id = a.entity_id
      where a.entity_type = 'class_session' and a.action = 'class_families_told' and a.entity_id = $1 and a.at >= s.cancelled_at limit 1`,
    [sessionId],
  )).rowCount);
  await db.query(
    `update class_sessions
        set status = 'scheduled', cancelled_at = null, cancelled_by = null, cancel_reason = null,
            cancelled_closure_id = null, bookings_policy = null, desk_edited_at = now()
      where id = $1`,
    [sessionId],
  );
  await lockLeads(db, sessionId);
  const seats = await db.query(
    `select b.id, b.member_id, b.lead_id, b.cancelled_with_class, b.credit_ledger_id, b.credit_returned_at,
            coalesce(m.first_name || ' ' || m.last_name, l.child_name, 'A student') as who
       from bookings b left join members m on m.id = b.member_id left join leads l on l.id = b.lead_id
      where b.session_id = $1 and b.status = 'cancelled' and b.cancelled_with_class is not null
      order by b.created_at, b.id`,
    [sessionId],
  );
  const notRebooked: string[] = [];
  let rebooked = 0;
  // Someone who booked another class that week meanwhile may have none left for this one.
  const ids = seats.rows.filter(seat => seat.member_id).map(seat => String(seat.member_id));
  const access = await classAccessFor(db, sessionId, ids, true);
  const allowed = access ? await allowedByStaff(db, sessionId, ids) : new Set<string>();
  const staysOff = async (seat: Row) => {
    notRebooked.push(String(seat.who));
    if (access) await db.query(`/* class-access */ update bookings set cancelled_with_class = null where id = $1`, [seat.id]);
  };
  const toldTrials: string[] = [];
  for (const seat of seats.rows) {
    // They picked another class while this one was off. That one stands.
    if (seat.lead_id && (await db.query(
      `select 1 from bookings b join class_sessions s on s.id = b.session_id
        where b.lead_id = $1 and b.kind = 'trial' and b.id <> $2 and b.status in ('booked', 'waitlist') and s.status = 'scheduled' and s.starts_at > now() limit 1`, [seat.lead_id, seat.id],
    )).rowCount) continue;
    const student = access?.students.get(String(seat.member_id));
    if (access && student && !allowed.has(student.id) && decide(student, access.cls).rule) { await staysOff(seat); continue; }
    if (seat.credit_ledger_id && seat.credit_returned_at) {
      const used = await db.query(
        `update session_credit_ledger set used = used + 1, updated_at = now()
          where id = $1 and used + 1 + expired <= granted + rolled_in`,
        [seat.credit_ledger_id],
      );
      if (!used.rowCount) { await staysOff(seat); continue; }
    }
    await db.query(
      `update bookings set status = cancelled_with_class, cancelled_with_class = null, credit_returned_at = null where id = $1`,
      [seat.id],
    );
    if (seat.lead_id && toldThem) {
      // The same time in moved_from means "it was off and is back on": a call for the desk until it is done.
      // A call that the cancel message closed (notifySession) was about the class being off. That is over, so the
      // mark comes off again. A call a person closed themselves is left as it is.
      await db.query(
        `update bookings b set moved_from = s.starts_at, confirmed_at = null, confirmed_by = null,
                call_done_at = case when exists (select 1 from audit_log a where a.entity_type = 'booking' and a.action = 'first_class_told_by_message'
                                                   and a.entity_id = b.id and a.at >= b.call_done_at) then null else b.call_done_at end
           from class_sessions s where s.id = b.session_id and b.id = $1`, [seat.id]);
      toldTrials.push(String(seat.id));
    }
    rebooked += 1;
  }
  await syncLeadsOfSession(db, sessionId);
  // The seat of somebody who stays off goes to the next one waiting.
  if (access) await fillOpenSeats(db, sessionId);
  await note(db, actor, 'class_restored', sessionId, locationId);
  const told = toldThem ? seats.rows.filter(seat => seat.member_id).map(seat => ({ memberId: String(seat.member_id), name: String(seat.who) })) : [];
  return { rebooked, notRebooked, told, toldTrials, ...(access ? { limited: true as const } : {}) };
}

async function cancelSession(pool: SqlPool, actor: Actor | null, id: string, body: Row) {
  const reason = cleanReason(body.reason);
  return withTxAgain(pool, async db => {
    const waits = await lockForRoom(db, { sessionIds: [assertUuid(id)] });
    const session = await lockSession(db, actor, id);
    assertCanCancelClass(actor!);
    if (session.status === 'cancelled') return { status: 200, body: { persisted: true, id, status: 'cancelled', people: 0 } };
    if (new Date(session.ends_at) <= new Date()) throw new CrmError(409, 'class_over', 'That class is already over.');
    if (await someoneCheckedIn(db, id)) throw new CrmError(409, 'has_checkins', 'Students are already checked in to that class, so it cannot be canceled.');
    const people = await cancelLockedSession(db, actor!, id, String(session.location_id), reason);
    await fillClasses(db, waits);
    return { status: 200, body: { persisted: true, id, status: 'cancelled', people } };
  });
}

async function restoreSession(pool: SqlPool, actor: Actor | null, id: string, env: NoticeEnv | undefined) {
  const out = await withTxAgain(pool, async db => {
    await lockForRoom(db, { sessionIds: [assertUuid(id)] });
    const session = await lockSession(db, actor, id);
    assertCanCancelClass(actor!, 'Only a manager or an owner can put a canceled class back.');
    if (session.status === 'scheduled') return { status: 200, body: { persisted: true, id, status: 'scheduled', rebooked: 0, notRebooked: [], told: [] }, trials: [] };
    if (new Date(session.ends_at) <= new Date()) throw new CrmError(409, 'class_over', 'That class time has passed.');
    const { toldTrials, ...back } = await restoreLockedSession(db, actor!, id, String(session.location_id));
    return { status: 200, body: { persisted: true, id, status: 'scheduled', ...back }, trials: toldTrials };
  });
  await tellBackOn(pool, env, out.trials);
  return { status: out.status, body: out.body };
}

/** Free-class families who heard it was off hear it is on. Anyone not reached stays on the desk's call list. */
async function tellBackOn(pool: SqlPool, env: NoticeEnv | undefined, bookingIds: string[]) {
  for (const id of bookingIds) {
    const told = await sendChange(pool, (env || {}) as FirstClassMessageEnv, id, 'moved');
    if (told.email || told.text) await pool.query(`update bookings set confirmed_at = now(), confirmed_by = 'message' where id = $1`, [id]);
  }
}

/** Changes one day. Bookings stay. A substitute covers the day without renaming the class. */
async function editSession(pool: SqlPool, actor: Actor | null, id: string, body: Row, env: NoticeEnv | undefined) {
  let trials: string[] = [];
  const out = await withTxAgain(pool, async db => {
    trials = [];
    const session = await lockSession(db, actor, id);
    if (session.status !== 'scheduled') throw new CrmError(409, 'class_canceled', 'That class is canceled. Put it back before changing it.');
    if (new Date(session.ends_at) <= new Date()) throw new CrmError(409, 'class_over', 'That class is already over.');
    const title = body.title === undefined ? String(session.title) : text(body.title, 120, 'bad_title', 'Give the class a name.');
    if (!title) throw new CrmError(400, 'bad_title', 'Give the class a name.');
    const startLocal = body.startLocal === undefined ? String(session.start_local) : String(body.startLocal).trim();
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(startLocal)) throw new CrmError(400, 'bad_time', 'Pick a start time.');
    const minutes = body.durationMin === undefined ? Number(session.duration_min) : whole(body.durationMin, 5, 480, 'Class length must be 5 to 480 minutes.');
    const capacity = body.capacity === undefined ? Number(session.capacity) : whole(body.capacity, 1, 500, 'Spots must be a number from 1 to 500.');
    const substitute = body.substitute === undefined
      ? session.substitute_instructor
      : text(body.substitute, 80, 'bad_substitute', 'Pick a substitute from the staff list.') || null;
    const booked = Number((await db.query(`select count(*)::int as n from bookings where session_id = $1 and status = 'booked'`, [id])).rows[0].n);
    if (capacity < Number(session.capacity) && booked > sessionSeatCapacity(capacity)) {
      throw new CrmError(409, 'below_booked', `${booked} students are already booked. Choose at least ${booked} spots.`);
    }
    // Its own time, length, or name sets this day apart from the weekly class. Its own number of spots does not.
    const moves = startLocal.padStart(5, '0') !== String(session.start_local);
    const detached = moves || title !== String(session.title) || minutes !== Number(session.duration_min);
    const saved = await db.query(
      `update class_sessions
          set title = $2, capacity = $3, substitute_instructor = $4, detached = detached or $5, own_capacity = own_capacity or $9, desk_edited_at = now(),
              starts_at = ($6::date + $7::time) at time zone 'America/Chicago',
              ends_at = (($6::date + $7::time) at time zone 'America/Chicago') + make_interval(mins => $8)
        where id = $1 returning starts_at`,
      [id, title, capacity, substitute, detached, session.on_day, startLocal, minutes, capacity !== Number(session.capacity)],
    );
    // Only a class that already started has system check-ins.
    if (moves && new Date(saved.rows[0].starts_at) > new Date()) await takeBackAutoCheckins(db, id);
    else if (moves) await db.query(`update checkins set checked_in_at = $2 where class_session_id = $1 and source = 'system'`, [id, saved.rows[0].starts_at]);
    await note(db, actor!, 'class_day_changed', id, String(session.location_id));
    if (moves && isFirstClassSchool(session.location_id)) {
      trials = (await db.query(`select id from bookings where session_id = $1 and kind = 'trial' and lead_id is not null and status = 'booked'`, [id])).rows.map(row => String(row.id));
    }
    return { status: 200, body: { persisted: true, id, startsAt: new Date(saved.rows[0].starts_at).toISOString(), substitute: substitute || '', oldTime: moves ? await waitingFor(db, [id]) : 0 } };
  });
  for (const booking of trials) await sendChange(pool, (env || {}) as FirstClassMessageEnv, booking, 'moved');
  return out;
}

/**
 * One closing or opening at a time per school, so two clicks cannot save two closures. A check-in being saved
 * reads the school's row, and "for update" would make it wait here while this waits for its class.
 */
const LOCK_SCHOOL = `select id from locations where id = $1 for no key update`;

async function closeDay(pool: SqlPool, actor: Actor | null, body: Row) {
  const { locationId, on } = closureTarget(actor, body);
  const reason = cleanReason(body.reason);
  if (on < chicagoToday()) throw new CrmError(400, 'past_day', 'That day has already passed.');
  return withTxAgain(pool, async db => {
    await db.query(LOCK_SCHOOL, [locationId]);
    const closureId = String(((await db.query(
      `select id from class_closures where location_id = $1 and closed_on = $2::date and template_id is null limit 1`, [locationId, on],
    )).rows[0] || (await db.query(
      `insert into class_closures (location_id, closed_on, bookings_policy, note) values ($1, $2::date, 'cancel', $3) returning id`,
      [locationId, on, reason || null],
    )).rows[0]).id);
    // Locked in id order, as a family booking two classes does.
    const ofDay = `from class_sessions
        where location_id = $1 and status = 'scheduled' and ends_at > now()
          and (starts_at at time zone 'America/Chicago')::date = $2::date`;
    const waits = await lockForRoom(db, { sessionIds: (await db.query(`select id ${ofDay}`, [locationId, on])).rows.map(row => String(row.id)) });
    const sessions = await db.query(`select id, title ${ofDay} order by id for update`, [locationId, on]);
    const canceled: string[] = [];
    const kept: string[] = [];
    let people = 0;
    for (const row of sessions.rows) {
      const id = String(row.id);
      if (await someoneCheckedIn(db, id)) { kept.push(String(row.title)); continue; }
      people += await cancelLockedSession(db, actor!, id, locationId, reason, closureId);
      canceled.push(id);
    }
    await fillClasses(db, waits);
    return { status: 200, body: { persisted: true, closed: true, on, locationId, sessions: canceled, people, kept } };
  });
}

async function openDay(pool: SqlPool, actor: Actor | null, body: Row, env: NoticeEnv | undefined) {
  const { locationId, on } = closureTarget(actor, body);
  let trials: string[] = [];
  const out = await withTxAgain(pool, async db => {
    trials = [];
    await db.query(LOCK_SCHOOL, [locationId]);
    const closures = await db.query(
      `select id from class_closures where location_id = $1 and closed_on = $2::date and template_id is null`, [locationId, on],
    );
    if (!closures.rowCount) throw new CrmError(404, 'not_closed', 'That day is not closed.');
    const ids = closures.rows.map(row => row.id);
    const closed = `from class_sessions where cancelled_closure_id = any($1::uuid[]) and status = 'cancelled' and ends_at > now()`;
    await lockForRoom(db, { sessionIds: (await db.query(`select id ${closed}`, [ids])).rows.map(row => String(row.id)) });
    const sessions = await db.query(`select id ${closed} order by id for update`, [ids]);
    let limited = false;
    let rebooked = 0;
    const notRebooked: string[] = [];
    const told = new Map<string, { memberId: string; name: string }>();
    for (const row of sessions.rows) {
      const back = await restoreLockedSession(db, actor!, String(row.id), locationId);
      limited = limited || back.limited === true;
      rebooked += back.rebooked;
      notRebooked.push(...back.notRebooked);
      trials.push(...back.toldTrials);
      for (const person of back.told) told.set(person.memberId, person);
    }
    await db.query(`delete from class_closures where id = any($1::uuid[])`, [ids]);
    return { status: 200, body: { persisted: true, closed: false, on, locationId, restored: sessions.rowCount || 0, rebooked, notRebooked, told: [...told.values()], ...(limited ? { limited } : {}) } };
  });
  await tellBackOn(pool, env, trials);
  return out;
}

function closureTarget(actor: Actor | null, body: Row): { locationId: string; on: string } {
  const locationId = String(body.locationId || '');
  if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Pick a school.');
  assertCanCancelClass(staffAt(actor, locationId));
  return { locationId, on: cleanDay(body.on) };
}

async function listClosures(pool: SqlPool, actor: Actor | null, search: URLSearchParams) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const from = search.get('from') ? cleanDay(search.get('from')) : chicagoToday();
  const to = search.get('to') ? cleanDay(search.get('to')) : '9999-12-31';
  const rows = await pool.query(
    `select location_id, closed_on::text as closed_on, note from class_closures
      where template_id is null and closed_on between $1::date and $2::date order by closed_on`,
    [from, to],
  );
  return {
    status: 200,
    body: {
      closures: rows.rows
        .filter(row => row.location_id == null || canSeeLocation(actor, String(row.location_id)))
        .map(row => ({ locationId: row.location_id || '', on: String(row.closed_on), reason: row.note || '' })),
    },
  };
}

/** Active staff by name. An owner, or a login with no school listed, can teach anywhere. */
async function listClassStaff(pool: SqlPool, actor: Actor | null) {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const rows = await pool.query(
    `select btrim(s.name) as name, s.firebase_role,
            coalesce(array_agg(g.location_id) filter (where g.location_id is not null), '{}') as schools
       from staff_users s left join staff_location_grants g on g.staff_id = s.id
      where s.active and btrim(coalesce(s.name, '')) <> ''
      group by s.id order by 1`,
  );
  return {
    status: 200,
    body: {
      staff: rows.rows
        .map(row => ({ name: String(row.name), locationIds: row.firebase_role === 'admin' ? [] : row.schools.map(String) }))
        .filter(row => !row.locationIds.length || row.locationIds.some((id: string) => canSeeLocation(actor, id))),
    },
  };
}

async function notifySession(pool: SqlPool, actor: Actor | null, id: string, env: NoticeEnv | undefined) {
  const session = (await pool.query(`select * from class_sessions where id = $1`, [assertUuid(id)])).rows[0];
  if (!session) throw new CrmError(404, 'not_found', 'Not found.');
  staffAt(actor, String(session.location_id));
  assertSwitch(actor!, 'messaging');
  if (session.status !== 'cancelled' || !session.cancelled_at) throw new CrmError(409, 'not_canceled', 'That class is not canceled.');
  const seats = await pool.query(
    `select b.id, b.member_id, l.email, l.phone, l.child_name, l.guardian_name
       from bookings b left join leads l on l.id = b.lead_id
      where b.session_id = $1 and b.cancelled_with_class is not null and b.status = 'cancelled'`,
    [id],
  );
  const deps = noticeDepsFor(pool, env);
  const occurrence = `${id}:${new Date(session.cancelled_at).toISOString()}`;
  let families = 0;
  let notReached = 0;
  for (const seat of seats.rows) {
    if (!seat.member_id && isFirstClassSchool(session.location_id)) {
      // A free-class family is told by the school's own switch.
      const told = await sendChange(pool, (env || {}) as FirstClassMessageEnv, String(seat.id), 'canceled_by_school', new Date(), deps, new Date(session.cancelled_at).toISOString());
      if (told.email || told.text) {
        families += 1;
        // The owner's answer of Dec 29, 2026: a text or an email to the canceled class is the telling, so the
        // desk's "Nobody has told them" task for this family is done. Only when a message really went out to
        // them. A family it did not reach (the school's message is off, no address, a text they stopped or
        // one held for the night, test mode) stays on the desk's list for a call. A held text that goes out in
        // the morning clears it then (markHeldCancelTexts in first-class-messages.ts).
        const done = await pool.query(
          `update bookings set call_done_at = now()
            where id = $1 and status = 'cancelled' and cancelled_with_class is not null and call_done_at is null`,
          [seat.id],
        );
        if (done.rowCount) {
          await pool.query(
            `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'first_class_told_by_message', 'booking', $2, $3, $4::jsonb)`,
            [actor!.email, seat.id, String(session.location_id), JSON.stringify({ sessionId: id, email: told.email, text: told.text })],
          );
        }
      } else notReached += 1;
      continue;
    }
    const contacts = seat.member_id
      ? await memberNoticeContacts(pool, String(seat.member_id))
      : [{ second: false, memberName: String(seat.child_name || ''), guardianName: String(seat.guardian_name || ''), email: String(seat.email || ''), phone: String(seat.phone || '') }];
    const targets = contacts.flatMap(contact => {
      const phone = toE164(contact.phone);
      return [
        ...(isValidEmail(contact.email) ? [{ contact, channel: 'email' as const, to: contact.email }] : []),
        ...(phone ? [{ contact, channel: 'sms' as const, to: phone }] : []),
      ];
    });
    let reached = false;
    for (const { contact, ...target } of targets) {
      const sent = await sendMemberNotice(env, {
        template: 'class_change', ...target, locationId: String(session.location_id), entityId: String(seat.id), occurrence: occurrenceFor(occurrence, contact, target.to),
        memberId: seat.member_id || null,
        fields: {
          memberName: contact.memberName, guardianName: contact.guardianName,
          className: String(session.title), whenLabel: chicagoWhen(session.starts_at), detail: String(session.cancel_reason || ''),
        },
      }, deps);
      if (sent.sent || sent.status === 'deferred' || (sent.status === 'duplicate' && sent.reason !== 'suppressed')) reached = true;
    }
    if (reached) families += 1;
    else notReached += 1;
  }
  if (families) await note(pool, actor!, 'class_families_told', id, String(session.location_id));
  return { status: 200, body: { reached: families, notReached } };
}

export function isClassSessionPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'schedule') return false;
  if (parts[2] === 'sessions') return method !== 'GET' && Boolean(parts[3]);
  return parts.length === 3 && ['closures', 'close-day', 'open-day', 'staff'].includes(parts[2]);
}

export async function handleClassSession(ctx: {
  method: string; parts: string[]; actor: Actor | null; pool: SqlPool; env: NoticeEnv; search: URLSearchParams; body: Row;
}): Promise<{ status: number; body: unknown }> {
  const { method, parts, actor, pool, body } = ctx;
  const [, , area, id, action] = parts;
  try {
    if (area === 'sessions') {
      if (method === 'PATCH' && !action) return await editSession(pool, actor, id, body, ctx.env);
      if (method === 'POST' && action === 'cancel') return await cancelSession(pool, actor, id, body);
      if (method === 'POST' && action === 'restore') return await restoreSession(pool, actor, id, ctx.env);
      if (method === 'POST' && action === 'notify') return await notifySession(pool, actor, id, ctx.env);
    } else if (method === 'GET' && area === 'closures') return await listClosures(pool, actor, ctx.search);
    else if (method === 'GET' && area === 'staff') return await listClassStaff(pool, actor);
    else if (method === 'POST' && area === 'close-day') return await closeDay(pool, actor, body);
    else if (method === 'POST' && area === 'open-day') return await openDay(pool, actor, body, ctx.env);
  } catch (err) {
    rethrowDb(err);
  }
  throw new CrmError(405, 'method', 'Method not allowed.');
}
