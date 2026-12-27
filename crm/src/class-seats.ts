/**
 * Open seats and the waitlist, at the schools that limit classes by membership.
 *
 * A student whose week is full is passed over when a seat opens, and keeps their place. So a class
 * can have an open seat and a waitlist. Whenever a student gets room in the week again, the classes
 * where they wait are filled, first come, first served. Every new booking fills its class first too
 * (settleWaitlist), so nobody gets ahead of a waiting student who could take the seat.
 *
 * Everything here does nothing where the switch is off.
 *
 * ONE LOCK ORDER, for everything that gives, frees, or puts back a seat:
 *   1. the school's row, without blocking a new row that points at it (for no key update)
 *   2. the class rows, by id, all of them at once, as a family booking two free classes does
 *   3. the students, by id, all of them at once (lockStudents)
 *   4. the leads of free first classes, by id
 *   5. the bookings
 * A second round of 2 or 3 in one transaction is only for rows it already holds.
 */
import { allowedByStaff, classAccessFor, decide, loadClasses, lockStudents, LVLUP_SQL } from './class-access.ts';
import { sessionSeatCapacity } from './eligibility.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';

/**
 * Call this first, before the seats of these classes or bookings are freed or put back. It locks
 * those classes, the classes later on where the same students wait in the same week, and everybody
 * who may move up. Returns the classes where they wait: give them to fillClasses() afterwards.
 */
export async function lockForRoom(db: Sql, from: { sessionIds?: string[]; bookingIds?: string[] }): Promise<string[]> {
  const sessions = from.sessionIds || [];
  const bookings = from.bookingIds || [];
  if (!sessions.length && !bookings.length) return [];
  const found = await db.query(
    `/* class-access */
     with freed as (
       select b.session_id, b.member_id from bookings b
        where b.id = any($2::uuid[])
           or (b.session_id = any($1::uuid[]) and (b.status <> 'cancelled' or b.cancelled_with_class is not null))
     ), theirs as (
       select s.id, s.location_id, date_trunc('week', s.starts_at at time zone 'America/Chicago') as week
         from class_sessions s where s.id = any($1::uuid[]) or s.id in (select session_id from freed)
     ), waits as (
       select distinct w.session_id as id
         from freed f join theirs t on t.id = f.session_id and t.location_id in ${LVLUP_SQL}
         join bookings w on w.member_id = f.member_id and w.status = 'waitlist'
         join class_sessions s on s.id = w.session_id and s.status = 'scheduled' and s.starts_at > now()
          and date_trunc('week', s.starts_at at time zone 'America/Chicago') = t.week
         join locations l on l.id = s.location_id and l.class_limits_on
     )
     select t.id::text as id, false as fill, l.class_limits_on as limited from theirs t join locations l on l.id = t.location_id
     union all select id::text, true, true from waits`,
    [sessions, bookings],
  );
  if (!found.rows.some(row => row.limited)) return [];
  const ids = [...new Set(found.rows.map(row => String(row.id)))];
  await db.query(`/* class-access */ select id from class_sessions where id = any($1::uuid[]) order by id for update`, [ids]);
  const people = await db.query(
    `/* class-access */ select distinct member_id::text as id from bookings
      where session_id = any($1::uuid[]) and member_id is not null and (status = 'waitlist' or cancelled_with_class is not null)`,
    [ids],
  );
  await lockStudents(db, people.rows.map(row => String(row.id)));
  return found.rows.filter(row => row.fill).map(row => String(row.id));
}

/** The students waiting for this class whose membership has no room for it now. They keep their place in line. */
export async function waitingPastLimit(db: Sql, sessionId: string): Promise<string[]> {
  const waiting = await db.query(`select member_id::text as id from bookings where session_id = $1 and status = 'waitlist' and member_id is not null`, [sessionId]);
  const ids = waiting.rows.map(row => String(row.id));
  const access = await classAccessFor(db, sessionId, ids, true);
  if (!access) return [];
  const allowed = await allowedByStaff(db, sessionId, ids);
  return ids.filter(id => !allowed.has(id) && access.students.has(id) && decide(access.students.get(id)!, access.cls).rule !== '');
}

/** Seats nobody has, in a class this transaction has locked. None in a canceled class. */
export async function openSeats(db: Sql, sessionId: string): Promise<number> {
  const row = (await db.query(
    `/* class-access */ select s.capacity, (select count(*)::int from bookings b where b.session_id = s.id and b.status = 'booked') as booked from class_sessions s where s.id = $1 and s.status = 'scheduled'`,
    [sessionId],
  )).rows[0];
  return row ? Math.max(0, sessionSeatCapacity(Number(row.capacity)) - Number(row.booked)) : 0;
}

/**
 * Gives the open seats of one locked class to the students waiting who may have one, first come,
 * first served. Returns who moved up: the student and the booking. Somebody whose booking is being changed right
 * now, as when a hold is saved, is passed over instead of waited for.
 */
export async function fillOpenSeats(db: Sql, sessionId: string): Promise<[memberId: string, bookingId: string][]> {
  const cls = (await loadClasses(db, [sessionId])).get(sessionId);
  if (!cls || cls.at <= Date.now()) return [];
  const open = await openSeats(db, sessionId);
  const waiting = open ? (await db.query(`/* class-access */ select id::text as id, member_id::text as member_id from bookings where session_id = $1 and status = 'waitlist' order by created_at, id`, [sessionId])).rows : [];
  if (!waiting.length) return [];
  const past = new Set(await waitingPastLimit(db, sessionId));
  const next = waiting.filter(row => !past.has(String(row.member_id))).slice(0, open).map(row => String(row.id));
  if (!next.length) return [];
  const moved = await db.query(
    `/* class-access */ update bookings set status = 'booked'
      where id in (select id from bookings where id = any($1::uuid[]) and status = 'waitlist' for update skip locked) returning id::text as id, member_id::text as member_id`,
    [next],
  );
  return moved.rows.map(row => [String(row.member_id), String(row.id)]);
}

/**
 * Before a booking: an open seat goes to the students already waiting for the class. Saved by
 * itself, so it holds also when the booking is then refused. Returns the students who moved up,
 * with their bookings.
 */
export async function settleWaitlist(pool: SqlPool, sessionId: string): Promise<Map<string, string>> {
  const waiting = await pool.query(
    `/* class-access */ select 1 from class_sessions s join locations l on l.id = s.location_id and l.class_limits_on
      where s.id = $1 and s.starts_at > now() and exists (select 1 from bookings b where b.session_id = s.id and b.status = 'waitlist')`,
    [sessionId],
  );
  if (!waiting.rowCount) return new Map();
  return withTx(pool, async db => {
    await db.query(`/* class-access */ select id from class_sessions where id = $1 for update`, [sessionId]);
    return new Map(await fillOpenSeats(db, sessionId));
  });
}

/** After students got room in the week: the classes lockForRoom() found, by time. */
export async function fillClasses(db: Sql, sessionIds: string[]): Promise<void> {
  if (!sessionIds.length) return;
  const classes = [...(await loadClasses(db, sessionIds)).values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  for (const cls of classes) await fillOpenSeats(db, cls.id);
}

/**
 * Staff cancel a missed class, so it no longer uses up one of the week's classes. Only where the
 * class's school limits classes, and never for a student who came. False: nothing was changed.
 */
export async function cancelMissed(db: Sql, bookingId: string, sessionId: string): Promise<boolean> {
  if (!(await loadClasses(db, [sessionId])).size) return false;
  const saved = await db.query(
    `/* class-access */
     update bookings b set status = 'cancelled'
      where b.id = $1 and b.status in ('released', 'no_show')
        and not exists (select 1 from attendance a where a.session_id = b.session_id and a.member_id = b.member_id and a.status::text in ('present', 'late'))
        and not exists (select 1 from checkins c where c.class_session_id = b.session_id and c.member_id = b.member_id)
      returning b.id`,
    [bookingId],
  );
  return Boolean(saved.rowCount);
}
