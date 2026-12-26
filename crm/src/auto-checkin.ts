/**
 * Students with a reservation are checked in when their class starts, and staff say who did not come.
 *
 *   runAutoCheckins                             the 5 minute timer (worker/src/timers.ts)
 *   POST /v1/schedule/bookings/:id/came         { came: true | false } from the class list
 * Who will be left out in the coming days is in auto-checkin-ahead.ts.
 *
 * An automatic check-in writes the same one row a front desk check-in writes, with source
 * 'system', on the day of the class. After it, the same first check-in rule runs that the desk
 * runs (first-checkin-anchor.ts). Nothing here charges, sends, or starts an automation.
 *
 * Each booking is settled once (bookings.auto_checkin_at). That, the class row lock, and the
 * one-per-student-per-class key on checkins keep it to one check-in when two runs overlap, when a
 * run is late, and when the desk or the kiosk was first.
 */
import { ORDINARY_CLASS } from './attendance-days.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { BOOKED_AGAIN, markedAbsent } from './booking-again.ts';
import { chicagoToday } from './dates.ts';
import { visitRefusal, checkinEnabled, type DoorCheckinEnv } from './door-checkin.ts';
import { CrmError } from './errors.ts';
import { moveAnchorOffVisit, promoteFirstCheckinAnchor } from './first-checkin-anchor.ts';
import { staffOverrideRequested } from './hold-gate.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { platformRoleOf } from './scope.ts';
import type { WaiverEnforcementEnv } from './waiver-enforcement.ts';

type Env = DoorCheckinEnv & WaiverEnforcementEnv;

/** One run stops here and the next one, 5 minutes later, goes on. */
const MOST_PER_RUN = 200;

export const CLASS_DAY = `(s.starts_at at time zone 'America/Chicago')::date`;

/**
 * The seats the system settles, before asking about the time or the school's switch. Only a member's own
 * seat: a free class lead needs a person to say they came.
 */
export const SYSTEM_SEATS = `
  from bookings b
  join class_sessions s on s.id = b.session_id
  join locations l on l.id = s.location_id
  join members m on m.id = b.member_id
 where b.status = 'booked' and b.auto_checkin_at is null
   and b.kind = 'member' and b.member_id is not null and b.lead_id is null
   and s.status = 'scheduled'
   and ${ORDINARY_CLASS}
   and not exists (
     select 1 from class_closures c
      where c.closed_on = ${CLASS_DAY} and (c.location_id is null or c.location_id = s.location_id)
        and (c.template_id is null or c.template_id = s.template_id))`;

/** $1 is now. */
const READY = `${SYSTEM_SEATS}
   and s.starts_at <= $1::timestamptz and s.starts_at > $1::timestamptz - interval '24 hours'
   and l.auto_checkin_on and ${CLASS_DAY} >= l.auto_checkin_from`;

type Outcome = 'checked_in' | 'already' | 'refused' | 'skipped';
export type AutoCheckinRun = { checkedIn: number; already: number; refused: number; failed: number };

/** Someone settled it first: a check-in for this class, or a mark on the class list. */
async function settledByAPerson(db: Sql, sessionId: string, memberId: string): Promise<boolean> {
  return Boolean((await db.query(
    `select 1 where exists (select 1 from checkins where class_session_id = $1 and member_id = $2)
                 or exists (select 1 from attendance where session_id = $1 and member_id = $2)`,
    [sessionId, memberId],
  )).rowCount);
}

async function writeCheckin(db: Sql, row: Record<string, any>, source: 'system' | 'staff'): Promise<void> {
  await db.query(
    `insert into checkins (member_id, family_id, location_id, checked_in_at, checkin_on, source, class_session_id, program, dedupe_key)
     values ($1, $2, $3, $4, $5::date, $6, $7, $8, $9)
     on conflict (dedupe_key) do nothing`,
    [row.member_id, row.family_id, row.location_id, row.starts_at, row.on_day, source, row.session_id, row.program, `sess:${row.member_id}:${row.session_id}`],
  );
}

async function settle(pool: SqlPool, env: Env, due: { id: string; session_id: string; member_id: string }, now: string): Promise<Outcome> {
  return withTx(pool, async db => {
    await db.query(`set local lock_timeout = '3s'`);
    // Class row first, then the booking: the order every other booking path locks in.
    await db.query(`select 1 from class_sessions where id = $1 for share`, [due.session_id]);
    const mine = await db.query(`select 1 from bookings where id = $1 for update skip locked`, [due.id]);
    if (!mine.rowCount) return 'skipped';
    // Asked again now that both are held: it may have been canceled, moved, or settled meanwhile.
    const row = (await db.query(
      `select b.id, b.member_id, b.session_id, s.location_id, s.starts_at, s.program, ${CLASS_DAY}::text as on_day, m.family_id
              ${READY} and b.id = $2 and s.id = $3`,
      [now, due.id, due.session_id],
    )).rows[0];
    if (!row) return 'skipped';
    let outcome: Outcome = 'already';
    let why: string | null = null;
    if (!await settledByAPerson(db, row.session_id, row.member_id)) {
      // Staff said this student did not come. A newer seat, such as one from a GymDesk file, does not change that.
      why = await markedAbsent(db, row.session_id, row.member_id) ? BOOKED_AGAIN
        : (await visitRefusal(db, env, { memberId: row.member_id, locationId: row.location_id, on: row.on_day, staffOverride: false }))?.code ?? null;
      outcome = why ? 'refused' : 'checked_in';
      if (!why) await writeCheckin(db, row, 'system');
    }
    await db.query(`update bookings set auto_checkin_at = now(), auto_checkin_note = $2 where id = $1`, [row.id, why]);
    return outcome;
  });
}

/** The same step the desk takes after a new check-in. The visit is saved, so a hiccup here is not a failure. */
async function firstVisit(pool: SqlPool, memberId: string, env: Env): Promise<void> {
  try { await promoteFirstCheckinAnchor(pool, memberId, env); } catch { /* the next check-in fills it */ }
}

/** Check in everyone booked in a class that has started. Does nothing while check-in is off. */
export async function runAutoCheckins(pool: SqlPool, env: Env, now = new Date()): Promise<AutoCheckinRun> {
  const run: AutoCheckinRun = { checkedIn: 0, already: 0, refused: 0, failed: 0 };
  if (!checkinEnabled(env)) return run;
  const asOf = now.toISOString();
  const due = await pool.query(`select b.id, b.session_id, b.member_id ${READY} order by s.starts_at, b.id limit ${MOST_PER_RUN}`, [asOf]);
  for (const row of due.rows as Array<{ id: string; session_id: string; member_id: string }>) {
    try {
      const outcome = await settle(pool, env, row, asOf);
      if (outcome === 'checked_in') { run.checkedIn += 1; await firstVisit(pool, row.member_id, env); }
      else if (outcome === 'already') run.already += 1;
      else if (outcome === 'refused') run.refused += 1;
    } catch (err) {
      // One student must not hold up the class. The next run tries again.
      run.failed += 1;
      console.error(JSON.stringify({ event: 'auto_checkin_failed', booking: row.id, message: err instanceof Error ? err.message : 'failed' }));
    }
  }
  return run;
}

// ---------------------------------------------------------------------------
// The class list: "Did not come", and taking that back.
// ---------------------------------------------------------------------------

const nextDay = (day: string) => new Date(Date.parse(day + 'T12:00:00Z') + 86_400_000).toISOString().slice(0, 10);

/** Everyone on staff through the end of the next day. After that a school lead or an owner. */
export function canMarkCame(actor: Actor, classDay: string, today = chicagoToday()): boolean {
  return today <= nextDay(classDay) || ['owner', 'school_lead'].includes(platformRoleOf(actor));
}

export function isCamePath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts.length === 5 && parts[1] === 'schedule' && parts[2] === 'bookings' && parts[4] === 'came';
}

/**
 * Staff say whether a booked student came. Either way the automatic check-in leaves that student
 * alone for this class. "Did not come" takes the check-in away, so the class stops counting toward
 * belts. It sends nothing, charges nothing, gives no class credit back, and offers the seat to nobody.
 * Taking that back puts back what was there: the check-in when there was one, and nothing when there
 * was not. Where the automatic check-in is on for the class, the student is checked in either way.
 */
export async function markCame(pool: SqlPool, actor: Actor | null, bookingId: string, body: Record<string, unknown>, env: Env) {
  if (!checkinEnabled(env)) throw new CrmError(503, 'checkin_disabled', 'Door check-in is not enabled.');
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  assertUuid(bookingId);
  if (typeof body.came !== 'boolean') throw new CrmError(400, 'bad_field', 'Say if the student came or not.');
  const came = body.came;
  const { memberId, visited } = await withTx(pool, async db => {
    const session = (await db.query(
      `select s.id, s.location_id, s.starts_at, s.program, s.status, s.starts_at <= now() as started, ${CLASS_DAY}::text as on_day, ${ORDINARY_CLASS} as ordinary,
              coalesce(l.auto_checkin_on and ${CLASS_DAY} >= l.auto_checkin_from, false) as automatic
         from class_sessions s join bookings b on b.session_id = s.id join locations l on l.id = s.location_id where b.id = $1 for update of s`, [bookingId],
    )).rows[0];
    if (!session || !canSeeLocation(actor, String(session.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
    const booking = (await db.query(
      `select b.*, m.family_id from bookings b left join members m on m.id = b.member_id where b.id = $1 and b.session_id = $2 for update of b`, [bookingId, session.id],
    )).rows[0];
    if (!booking) throw new CrmError(409, 'moved', 'That reservation just changed. Open the class again.');
    if (booking.kind !== 'member' || !booking.member_id || !session.ordinary) throw new CrmError(409, 'not_a_class', 'This is only for students booked in a class.');
    if (session.status !== 'scheduled') throw new CrmError(409, 'class_canceled', 'That class was canceled.');
    if (!session.started) throw new CrmError(409, 'not_started', 'That class has not started yet.');
    if (booking.status !== 'booked' && booking.status !== 'no_show') throw new CrmError(409, 'not_booked', 'This student does not have a place in that class.');
    // Staff booked the student in again since. That newer reservation is the one to mark.
    if (booking.status === 'no_show' && (await db.query(
      `select 1 from bookings where session_id = $1 and member_id = $2 and id <> $3 and status in ('booked', 'waitlist')`, [session.id, booking.member_id, bookingId],
    )).rowCount) throw new CrmError(409, 'booked_again', 'This student has a newer reservation in this class. Open the class again and use that one.');
    if (!canMarkCame(actor, session.on_day)) throw new CrmError(403, 'too_late', 'This can be changed until the end of the day after class. A school lead can still change it.');
    const row = { ...session, session_id: session.id, member_id: booking.member_id, family_id: booking.family_id };
    const before = came && booking.status === 'no_show' ? await beforeDidNotCome(db, bookingId) : null;
    const undoOnly = !!before && !before.checkedIn && !session.automatic;
    let detail: { before: Before } | null = null;
    if (undoOnly) await restoreMark(db, row, before.mark);
    else if (came) await setCame(db, row, env, staffOverrideRequested(body), before?.mark ?? 'present');
    else {
      const was = await setDidNotCome(db, row);
      // A second tap changes nothing, and must not forget what the first one took away.
      if (booking.status === 'booked' || was.checkedIn || was.mark) detail = { before: { ...was, autoAt: booking.auto_checkin_at, autoNote: booking.auto_checkin_note } };
    }
    await db.query(
      `update bookings set status = $2, auto_checkin_at = case when $3 then $4::timestamptz else now() end, auto_checkin_note = $5 where id = $1`,
      [bookingId, came ? 'booked' : 'no_show', undoOnly, undoOnly ? before.autoAt : null, undoOnly ? before.autoNote : null],
    );
    await db.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail, at) values ($1, $2, 'booking', $3, $4, $5::jsonb, clock_timestamp())`,
      [actor.email, undoOnly ? 'class.mark_undone' : came ? 'class.came' : 'class.did_not_come', bookingId, session.location_id, detail && JSON.stringify(detail)],
    );
    return { memberId: String(booking.member_id), visited: came && (!undoOnly || !!before.mark) };
  }).catch(rethrowDb);
  if (visited) await firstVisit(pool, memberId, env);
  return { status: 200, body: { id: bookingId, memberId, came } };
}

/** What "Did not come" took away: a check-in, a mark on the class sheet, and what the automatic check-in had said. */
type Before = { checkedIn: boolean; mark: string | null; autoAt: string | null; autoNote: string | null };

/** Null when the seat was not marked by "Did not come" last, such as after a check-in was taken back on the list. */
async function beforeDidNotCome(db: Sql, bookingId: string): Promise<Before | null> {
  const last = (await db.query(
    `select detail->'before' as before from audit_log where entity_type = 'booking' and entity_id = $1
        and (action in ('class.came', 'class.mark_undone') or (action = 'class.did_not_come' and detail ? 'before')) order by at desc limit 1`, [bookingId],
  )).rows[0];
  return last?.before ?? null;
}

async function restoreMark(db: Sql, row: Record<string, any>, mark: string | null): Promise<void> {
  if (mark) await db.query(`update attendance set status = $3::attendance_status where session_id = $1 and member_id = $2 and status = 'absent'`, [row.session_id, row.member_id, mark]);
}

async function setCame(db: Sql, row: Record<string, any>, env: Env, staffOverride: boolean, mark: string): Promise<void> {
  const refused = await visitRefusal(db, env, { memberId: row.member_id, locationId: row.location_id, on: row.on_day, staffOverride });
  if (refused) throw refused;
  await restoreMark(db, row, mark);
  await writeCheckin(db, row, 'staff');
}

async function setDidNotCome(db: Sql, row: Record<string, any>): Promise<{ checkedIn: boolean; mark: string | null }> {
  const forClass = await db.query(`delete from checkins where class_session_id = $1 and member_id = $2`, [row.session_id, row.member_id]);
  const mark = (await db.query(`select status::text as status from attendance where session_id = $1 and member_id = $2 and status <> 'absent' for update`, [row.session_id, row.member_id])).rows[0]?.status ?? null;
  await db.query(`update attendance set status = 'absent' where session_id = $1 and member_id = $2 and status <> 'absent'`, [row.session_id, row.member_id]);
  // A door check-in names no class. It was for this one when the student had no other class there that day, it
  // came between an hour before class and the end of it, and no other class there started nearer to it. Someone
  // who missed this class and walked in to a later one was here, so that check-in stays.
  const atDoor = await db.query(
    `delete from checkins c
      where c.member_id = $2 and c.class_session_id is null and c.location_id = $3 and c.checkin_on = $4::date
        and exists (
          select 1 from class_sessions s where s.id = $1 and c.checked_in_at between s.starts_at - interval '60 minutes' and s.ends_at
             and not exists (
               select 1 from class_sessions n where n.location_id = s.location_id and n.id <> s.id and n.status = 'scheduled'
                  and n.starts_at between s.starts_at - interval '1 day' and s.starts_at + interval '1 day'
                  and abs(extract(epoch from n.starts_at - c.checked_in_at)) < abs(extract(epoch from s.starts_at - c.checked_in_at))))
        and not exists (select 1 from checkins o where o.member_id = $2 and o.class_session_id is not null and o.checkin_on = $4::date)
        and not exists (
          select 1 from bookings o join class_sessions s on s.id = o.session_id
           where o.member_id = $2 and o.session_id <> $1 and o.status = 'booked' and s.status = 'scheduled' and ${CLASS_DAY} = $4::date)`,
    [row.session_id, row.member_id, row.location_id, row.on_day],
  );
  await moveAnchorOffVisit(db, row.member_id, row.on_day);
  return { checkedIn: Boolean(forClass.rowCount || atDoor.rowCount), mark };
}
