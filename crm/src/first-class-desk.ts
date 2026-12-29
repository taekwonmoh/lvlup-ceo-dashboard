/**
 * Free first classes at the front desk: today's list, "Here" and "Did not come", the calls to
 * make, and booking by phone or for somebody standing there. The rules for booking itself are
 * in first-class.ts.
 *
 * Tasks are read from the bookings, so they cannot be out of step with them.
 */
import { phone10 } from './ads-leads.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { chicagoToday, chicagoWhen, dayLabel } from './dates.ts';
import { sessionSeatCapacity } from './eligibility.ts';
import { CrmError } from './errors.ts';
import {
  addNote, ageFits, ageNumber, cancelBooking, cleanName, comingTrials, familyLeads, fillSpots, lockBooking, lockClasses, lockFamily, lockWithClass, notMigrated, openClasses, putInClass, sameChild, syncLead,
  withTxAgain, CONSENT_WORDS, type HeldClass, type OpenClass, type Typed,
} from './first-class.ts';
import { afterFirstClassBooked, reportFirstClassOutcome, type FollowupEnv } from './first-class-followups.ts';
import { firstClassLabel, isFirstClassProgram, isFirstClassSchool } from './first-class-titles.ts';
import { joinName, splitName } from './names.ts';
import { ageOn, keepBirthDate, readBirthDate } from './lead-birth.ts';
import { normalizeDeliveryAddress } from './parked-access.ts';
import { assertUuid, isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { canEnroll, platformRoleOf } from './scope.ts';

type Row = Record<string, any>;
const HERE_FROM_MIN = 120;
const HERE_DAYS = 14;
const UNMARKED_DAYS = 7;

/** Staff of that school. Another school's booking looks like it is not there. */
function staffAt(actor: Actor | null, locationId: string): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  return actor;
}
/** A coach marks who came. Phone numbers, booking, and canceling are for the desk. */
export function worksTheDesk(actor: Actor): boolean {
  return canEnroll(platformRoleOf(actor));
}
export function deskAt(actor: Actor | null, locationId: string): Actor {
  const staff = staffAt(actor, locationId);
  if (!worksTheDesk(staff)) throw new CrmError(403, 'forbidden', 'The front desk or a school lead does this.');
  return staff;
}

async function audit(db: Sql, actor: Actor, action: string, bookingId: string, locationId: string, detail: Row = {}): Promise<void> {
  await db.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'booking', $3, $4, $5::jsonb)`,
    [actor.email || null, action, bookingId, locationId, JSON.stringify(detail)],
  );
}

type Booking = {
  id: string; leadId: string; locationId: string; sessionId: string; status: string; startsAt: Date; endsAt: Date; classStatus: string;
  name: string; first: string; stage: string; converted: boolean; attended: boolean;
};

async function loadBooking(db: Sql, id: string): Promise<Booking> {
  const row = (await db.query(
    `select b.id, b.lead_id, b.status, b.session_id, s.location_id, s.starts_at, s.ends_at, s.status as class_status, l.child_name, l.first_name, l.pipeline_status, l.converted_member_id,
            exists (select 1 from attendance a where a.session_id = b.session_id and a.lead_id = b.lead_id and a.status in ('present', 'late')) as attended
       from bookings b join class_sessions s on s.id = b.session_id join leads l on l.id = b.lead_id
      where b.id = $1 and b.kind = 'trial'`,
    [assertUuid(id)],
  )).rows[0];
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  const name = String(row.child_name || row.first_name || 'This student').trim();
  return {
    id: String(row.id), leadId: String(row.lead_id), locationId: String(row.location_id), sessionId: String(row.session_id), status: String(row.status),
    startsAt: new Date(row.starts_at), endsAt: new Date(row.ends_at), classStatus: String(row.class_status), name, first: String(row.first_name || splitName(name).firstName),
    stage: String(row.pipeline_status), converted: !!row.converted_member_id || row.pipeline_status === 'converted', attended: row.attended === true,
  };
}

/** Checks the login first, then locks, so somebody else's booking is never waited on. */
async function lockedFor(db: Sql, actor: Actor | null, id: string, check: typeof staffAt): Promise<{ staff: Actor; booking: Booking }> {
  const staff = check(actor, (await loadBooking(db, id)).locationId);
  await lockBooking(db, id);
  return { staff, booking: await loadBooking(db, id) };
}

/** This lead and any other lead here for the same child: the same email and first name. The intro credit reads them as one. */
async function leadsOfChild(db: Sql, leadId: string): Promise<string[]> {
  return (await db.query(
    `select o.id from leads me join leads o on o.id = me.id or (o.location_id = me.location_id and lower(btrim(o.email)) = nullif(lower(btrim(me.email)), '')
            and lower(split_part(btrim(coalesce(o.first_name, o.child_name)), ' ', 1)) = nullif(lower(split_part(btrim(coalesce(me.first_name, me.child_name)), ' ', 1)), ''))
      where me.id = $1`, [leadId],
  )).rows.map(row => String(row.id));
}

/**
 * The oldest class this child was booked in that has started and nobody marked. It would count
 * as the intro class, so a child who is here today would lose the same-day credit to it.
 */
async function unmarkedBefore(db: Sql, leadId: string, now: Date, before: { day?: string; notClass?: string }): Promise<{ id: string; startsAt: Date } | null> {
  const row = (await db.query(
    `select b.id, s.starts_at from bookings b join class_sessions s on s.id = b.session_id join leads l on l.id = b.lead_id
      where b.lead_id = any($1::uuid[]) and b.kind = 'trial' and b.status = 'booked' and s.status = 'scheduled' and s.starts_at <= $2::timestamptz and l.converted_member_id is null
        and s.location_id = (select location_id from leads where id = $3) and ($4::date is null or (s.starts_at at time zone 'America/Chicago')::date < $4::date) and ($5::uuid is null or s.id <> $5)
        and not exists (select 1 from attendance a where a.session_id = s.id and a.lead_id = b.lead_id and a.status in ('present', 'late'))
      order by s.starts_at limit 1`,
    [await leadsOfChild(db, leadId), now.toISOString(), leadId, before.day || null, before.notClass || null],
  )).rows[0];
  return row ? { id: String(row.id), startsAt: new Date(row.starts_at) } : null;
}

/** The button names the class it was drawn for. The family may have moved since. */
function assertNotMoved(booking: Booking, shown: unknown) {
  if (shown === undefined || shown === null || shown === '') return;
  const at = new Date(String(shown));
  if (Number.isNaN(at.getTime()) || at.getTime() === booking.startsAt.getTime()) return;
  throw new CrmError(409, 'moved', `This family moved to ${chicagoWhen(booking.startsAt)}. The list is updated.`);
}

export type Mark = 'here' | 'absent' | 'undo';

export async function markFirstClass(pool: SqlPool, actor: Actor | null, id: string, mark: Mark, body: Row, now: Date, env: FollowupEnv = {}, reportedBy: 'staff' | 'bot' = 'staff', deps?: import('./outbound.ts').OutboundDeps): Promise<Row> {
  const result = await withTx(pool, async db => {
    const { staff, booking } = await lockedFor(db, actor, id, staffAt);
    assertNotMoved(booking, body.startsAt);
    if (mark === 'undo') {
      if (!booking.attended && booking.status !== 'no_show') return { ok: true, mark: '' };
      if (booking.converted) throw new CrmError(409, 'enrolled', `${booking.first} is already enrolled. Nothing was changed.`);
      await db.query(`delete from attendance where session_id = $1 and lead_id = $2`, [booking.sessionId, booking.leadId]);
      await db.query(`update bookings set status = 'booked', call_done_at = null, calls_done = 0 where id = $1`, [id]);
      await syncLead(db, booking.leadId, { undo: true });
      await audit(db, staff, 'first_class_undo', id, booking.locationId);
      return { ok: true, mark: '' as const };
    }
    if (booking.classStatus !== 'scheduled' || booking.status === 'cancelled' || booking.status === 'late_cancel') {
      throw new CrmError(409, 'canceled', 'That class was canceled. The list is updated.');
    }
    if (mark === 'here') {
      if (booking.attended) return { ok: true, mark: 'here' };
      if (now.getTime() < booking.startsAt.getTime() - HERE_FROM_MIN * 60_000) throw new CrmError(409, 'too_early', `That class is ${chicagoWhen(booking.startsAt)}. Mark it when they get here.`);
      if (booking.converted) throw new CrmError(409, 'enrolled', `${booking.first} is already enrolled. Nothing was changed.`);
      // A class nobody marked is asked about before the next one is booked or marked, whatever its age, so "yes, they came" has to work.
      if (booking.status !== 'booked' && now.getTime() > booking.startsAt.getTime() + HERE_DAYS * 86_400_000 && !(await laterClass(db, booking))) throw new CrmError(409, 'too_late', 'That class was more than two weeks ago.');
      const older = await unmarkedBefore(db, booking.leadId, now, { day: chicagoToday(booking.startsAt) });
      if (older) throw markFirst({ ...older, first: booking.first });
      await db.query(
        `insert into attendance (session_id, lead_id, location_id, attended_on, status, source, recorded_by)
         values ($1, $2, $3, $4::date, 'present', 'staff', (select id from staff_users where lower(email) = lower($5) limit 1))
         on conflict do nothing`,
        [booking.sessionId, booking.leadId, booking.locationId, chicagoToday(booking.startsAt), staff.email || ''],
      );
      await db.query(
        `update bookings set status = 'booked', calls_done = 0, desk_edited_at = now(), confirmed_at = coalesce(confirmed_at, now()), confirmed_by = coalesce(confirmed_by, $2) where id = $1`,
        [id, staff.email || null],
      );
    } else {
      if (booking.status === 'no_show') return { ok: true, mark: 'absent' };
      if (now < booking.startsAt) throw new CrmError(409, 'not_started', 'That class has not started yet.');
      if (booking.converted) throw new CrmError(409, 'enrolled', `${booking.first} is already enrolled. Nothing was changed.`);
      await db.query(`delete from attendance where session_id = $1 and lead_id = $2`, [booking.sessionId, booking.leadId]);
      await db.query(`update bookings set status = 'no_show', call_done_at = null, calls_done = 0, desk_edited_at = now() where id = $1`, [id]);
    }
    await syncLead(db, booking.leadId, { undo: mark === 'absent' });
    await audit(db, staff, mark === 'here' ? 'first_class_here' : 'first_class_absent', id, booking.locationId, { classOn: chicagoToday(booking.startsAt) });
    return { ok: true, mark };
  });
  await reportFirstClassOutcome(pool, env, id, mark, now, reportedBy, deps);
  return result;
}

/** A class marked "Did not come" long ago can still be corrected when the child has a newer one, because the first class decides the intro credit. */
async function laterClass(db: Sql, booking: Booking): Promise<boolean> {
  return !!(await db.query(
    `select 1 from bookings b join class_sessions s on s.id = b.session_id
      where b.lead_id = any($1::uuid[]) and b.id <> $2 and b.kind = 'trial' and b.status = 'booked' and s.status = 'scheduled' and s.starts_at > $3::timestamptz limit 1`,
    [await leadsOfChild(db, booking.leadId), booking.id, booking.startsAt.toISOString()],
  )).rowCount;
}

/**
 * The calls after a first class, counted in days: a family that came is called the next day, then on
 * day 3 and day 7. One that did not come, or never picked a time, is called right away, then on day 3
 * and day 7. A family that books again or joins drops off by itself. Nothing is sent to anybody.
 */
export const CALLS_AFTER_CAME = [1, 3, 7];
export const CALLS_AFTER_MISSED = [0, 3, 7];
const NO_MORE_CALLS = 9;
const FOLLOW_UP_DAYS = 14;
/** How many calls are due by the day in `today` (a date), counted from the day in `from`. */
const callsDue = (days: number[], from: string, today: string) => `(select count(*)::int from unnest(array[${days.join(', ')}]) d where ${today} >= ${from} + d)`;
const classDay = `(s.starts_at at time zone 'America/Chicago')::date`;
const CAME = `exists (select 1 from attendance a where a.session_id = s.id and a.lead_id = b.lead_id and a.status in ('present', 'late'))`;

/** Closes "call or text to confirm", for everybody booked in the same press. */
export async function confirmFirstClass(pool: SqlPool, actor: Actor | null, id: string): Promise<Row> {
  return withTx(pool, async db => {
    const { staff, booking } = await lockedFor(db, actor, id, deskAt);
    await db.query(
      `update bookings b set confirmed_at = now(), confirmed_by = $2
         from class_sessions s, bookings me
        where s.id = b.session_id and me.id = $1 and b.status = 'booked' and b.confirmed_at is null
          and (b.id = me.id or (b.first_class_request_id = me.first_class_request_id and s.location_id = $3 and b.family_changed_at is null and me.family_changed_at is null and b.call_reason is null and me.call_reason is null))`,
      [id, staff.email || 'staff', booking.locationId],
    );
    await audit(db, staff, 'first_class_confirmed', id, booking.locationId);
    return { ok: true };
  });
}

/** "Done" on a call. The next one comes on its day. `stop` ends the calls: the family said no, or asked for that. */
export async function calledFirstClass(pool: SqlPool, actor: Actor | null, id: string, body: Row, now: Date): Promise<Row> {
  return withTx(pool, async db => {
    const { staff, booking } = await lockedFor(db, actor, id, deskAt);
    const days = booking.attended ? CALLS_AFTER_CAME : CALLS_AFTER_MISSED;
    await db.query(
      `update bookings b set call_done_at = now(), calls_done = case when $2 then ${NO_MORE_CALLS} else greatest(b.calls_done, ${callsDue(days, classDay, '$3::date')}, 1) end
         from class_sessions s where s.id = b.session_id and b.id = $1`, [id, body.stop === true, chicagoToday(now)],
    );
    await audit(db, staff, body.stop === true ? 'first_class_no_more_calls' : 'first_class_called', id, booking.locationId);
    return { ok: true };
  });
}

/** Moves a booked class, or books a new time for somebody who canceled or did not come. */
export async function moveFirstClass(pool: SqlPool, actor: Actor | null, id: string, body: Row, now: Date): Promise<Row> {
  const classId = String(body.classId ?? '').toLowerCase();
  if (!isUuid(classId)) throw new CrmError(400, 'bad_class', 'Pick a time.');
  return withTxAgain(pool, async db => {
    const staff = deskAt(actor, (await loadBooking(db, id)).locationId);
    const target = (await lockWithClass(db, id, [classId])).get(classId);
    const booking = await loadBooking(db, id);
    assertNotMoved(booking, body.startsAt);
    if (booking.converted) throw new CrmError(409, 'enrolled', `${booking.first} is already enrolled. Nothing was changed.`);
    if (booking.stage === 'lost') throw new CrmError(409, 'closed', 'That lead is closed. Open it again first.');
    const row = usable(target, booking.locationId, now);
    if (booking.sessionId === classId && booking.status === 'booked') return { ok: true, bookingId: id };
    if (booking.attended) throw new CrmError(409, 'attended', `${booking.first} already came to this class. Book another one from the lead.`);
    // A class they missed stays on record as missed. The new time is a new booking.
    const missed = booking.status === 'no_show';
    if (missed && booking.sessionId === classId) throw markedAbsent(booking.first);
    if (!missed && booking.status === 'booked' && booking.startsAt <= now) throw markFirst(booking);
    await assertSeat(db, row, booking.leadId, body.overFull === true);
    let bookingId = id;
    if (missed) {
      await db.query(`update bookings set call_done_at = now() where id = $1`, [id]);
      bookingId = await addBooking(db, booking.leadId, classId, staff);
    } else {
      await putInClass(db, id, classId);
      await db.query(`update bookings set confirmed_at = now(), confirmed_by = $2, family_changed_at = null where id = $1`, [id, staff.email || 'staff']);
    }
    await syncLead(db, booking.leadId);
    if (booking.status === 'booked') await fillSpots(db, [booking.sessionId], now);
    await audit(db, staff, 'first_class_moved', bookingId, booking.locationId, { to: row.startsAt });
    return { ok: true, bookingId, moved: !missed, leadId: booking.leadId };
  }).then(async out => {
    if (out.leadId) await afterFirstClassBooked(pool, String(out.leadId));
    return out;
  });
}

export async function cancelFirstClass(pool: SqlPool, actor: Actor | null, id: string, body: Row, now: Date): Promise<Row> {
  return withTxAgain(pool, async db => {
    const staff = deskAt(actor, (await loadBooking(db, id)).locationId);
    await lockWithClass(db, id);
    const booking = await loadBooking(db, id);
    assertNotMoved(booking, body.startsAt);
    if (booking.status === 'cancelled') return { ok: true, changed: false };
    if (booking.attended || booking.status === 'no_show') throw new CrmError(409, 'marked', `${booking.first} is already marked for this class. Undo that first.`);
    await cancelBooking(db, id, false);
    // Staff just talked to them, so they are not on the call list.
    await db.query(`update bookings set call_done_at = now() where id = $1`, [id]);
    await syncLead(db, booking.leadId);
    if (booking.status === 'booked') await fillSpots(db, [booking.sessionId], now);
    await audit(db, staff, 'first_class_canceled', id, booking.locationId);
    return { ok: true, changed: booking.startsAt > now };
  });
}

/**
 * A made-up booking. Frees the place, closes the lead, and ends its private link. `also` takes
 * more of them off in the same press. Answers with the other coming website bookings that share
 * the visitor, email, or phone (`same`), or were made within the same hour.
 */
export async function notRealFirstClass(pool: SqlPool, actor: Actor | null, id: string, body: Row, now: Date): Promise<Row> {
  const ids = [...new Set([id, ...(Array.isArray(body.also) ? body.also.map(String).filter(isUuid).slice(0, 60) : [])])];
  return withTxAgain(pool, async db => {
    const first = await loadBooking(db, id);
    const staff = deskAt(actor, first.locationId);
    const leads = (await db.query(
      `select distinct b.lead_id from bookings b join class_sessions s on s.id = b.session_id where b.kind = 'trial' and s.location_id = $2 and (b.id = $3 or (b.id = any($1::uuid[]) and b.first_class_request_id is not null))`,
      [ids, first.locationId, id],
    )).rows.map(row => String(row.lead_id)).sort();
    await lockClasses(db, (await comingTrials(db, leads, now)).map(row => row.sessionId));
    await db.query(`select id from leads where id = any($1::uuid[]) order by id for update`, [leads]);
    let removed = 0;
    for (const bookingId of ids) {
      const booking = await loadBooking(db, bookingId).catch(() => null);
      if (!booking || !leads.includes(booking.leadId)) continue;
      if (booking.converted || booking.attended) {
        if (bookingId === id) throw new CrmError(409, 'marked', `${booking.first} already came to a class. Nothing was changed.`);
        continue;
      }
      const left = (await comingTrials(db, [booking.leadId], now, true)).filter(row => row.status === 'booked').map(row => row.sessionId);
      await db.query(
        `update bookings set status = 'cancelled', desk_edited_at = now(), call_done_at = now(), family_changed_at = null, call_reason = null
          where lead_id = $1 and kind = 'trial' and status in ('booked', 'waitlist')`,
        [booking.leadId],
      );
      await db.query(`update leads set pipeline_status = 'lost', status = 'cold', trial_on = null where id = $1`, [booking.leadId]);
      await fillSpots(db, left, now);
      await audit(db, staff, 'first_class_not_real', bookingId, booking.locationId);
      removed += 1;
    }
    const others = (await db.query(
      `select b.id, l.child_name, s.starts_at, coalesce(lower(l.email) = lower(ml.email), false) or coalesce(nullif(right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10), '') = right(regexp_replace(ml.phone, '[^0-9]', '', 'g'), 10), false)
              or coalesce(r.visitor = mr.visitor, false) as same
         from bookings me join leads ml on ml.id = me.lead_id left join first_class_requests mr on mr.id = me.first_class_request_id
         join bookings b on b.kind = 'trial' and b.status = 'booked' join first_class_requests r on r.id = b.first_class_request_id
         join class_sessions s on s.id = b.session_id and s.location_id = $2 and s.starts_at > $3::timestamptz join leads l on l.id = b.lead_id and l.pipeline_status <> 'lost'
        where me.id = $1 and (lower(l.email) = lower(ml.email) or nullif(right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10), '') = right(regexp_replace(ml.phone, '[^0-9]', '', 'g'), 10)
            or r.visitor = mr.visitor or b.created_at between me.created_at - interval '1 hour' and me.created_at + interval '1 hour')
        order by 4 desc, s.starts_at limit 60`,
      [id, first.locationId, now.toISOString()],
    )).rows;
    return { ok: true, removed, others: others.map(row => ({ bookingId: String(row.id), name: String(row.child_name || ''), when: chicagoWhen(row.starts_at), same: row.same === true })) };
  });
}

const markedAbsent = (first: string) => new CrmError(409, 'marked_absent', `${first} is marked as did not come to that class. Press Undo there if they came, or pick another time.`);

const usable = (row: HeldClass | undefined, locationId: string, now: Date) => {
  if (!row || row.locationId !== locationId || !row.open) throw new CrmError(409, 'class_closed', 'That class is not open for first classes. Pick another time.');
  if (new Date(row.endsAt) <= now) throw new CrmError(409, 'class_closed', 'That class is over. Pick another time.');
  return row;
};

async function assertSeat(db: Sql, row: OpenClass, leadId: string, overFull: boolean): Promise<void> {
  if ((await db.query(`select 1 from bookings where session_id = $1 and lead_id = $2 and status in ('booked', 'waitlist')`, [row.id, leadId])).rowCount) {
    throw new CrmError(409, 'already_booked', 'They are already booked in that class.');
  }
  const seats = sessionSeatCapacity(row.capacity);
  if (row.taken >= seats && !overFull) throw new CrmError(409, 'full', `This class is full, ${row.taken} of ${seats}.`);
}

async function addBooking(db: Sql, leadId: string, classId: string, staff: Actor): Promise<string> {
  return String((await db.query(
    `insert into bookings (session_id, kind, lead_id, status, booked_at, confirmed_at, confirmed_by, desk_edited_at) values ($1, 'trial', $2, 'booked', now(), now(), $3, now()) returning id`,
    [classId, leadId, staff.email || 'staff'],
  )).rows[0].id);
}

const markFirst = (booking: { id: string; first: string; startsAt: Date }) => new CrmError(
  409, 'mark_first', `Did ${booking.first} come on ${dayLabel(chicagoToday(booking.startsAt))}? Mark that class first.`,
  { bookingId: booking.id, startsAt: booking.startsAt.toISOString(), first: booking.first, day: dayLabel(chicagoToday(booking.startsAt)) },
);

const text = (value: unknown, max = 80) => (typeof value === 'string' ? value : value == null ? '' : String(value)).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);

/**
 * The lead for a phone call or a walk-in: the one picked, the one already here, or a new one ('').
 * `save` writes on the lead, and runs only after the classes are locked: class, then lead, then
 * booking is the order everywhere, so this and a class being canceled never wait on each other.
 */
async function deskLead(db: Sql, staff: Actor, locationId: string, body: Row): Promise<{ id: string; save: () => Promise<string> }> {
  if (body.leadId) {
    const row = (await db.query(`select id, location_id, pipeline_status, converted_member_id, email, phone from leads where id = $1`, [assertUuid(String(body.leadId))])).rows[0];
    if (!row || String(row.location_id) !== locationId) throw new CrmError(404, 'not_found', 'Not found.');
    if (row.converted_member_id || row.pipeline_status === 'converted') throw new CrmError(409, 'enrolled', 'That student is already enrolled.');
    await lockFamily(db, locationId, { email: String(row.email || ''), phone: String(row.phone || '') });
    return { id: String(row.id), save: async () => {
      // Booking a closed lead opens it again.
      await db.query(`update leads set pipeline_status = 'new' where id = $1 and pipeline_status = 'lost'`, [row.id]);
      return String(row.id);
    } };
  }
  const g = (body.parent && typeof body.parent === 'object' ? body.parent : {}) as Row;
  const s = (body.student && typeof body.student === 'object' ? body.student : {}) as Row;
  const child = { first: cleanName(s.first) || '', last: s.last ? cleanName(s.last) : '' };
  const parent = { first: cleanName(g.first) || '', last: g.last ? cleanName(g.last) : '', email: text(g.email, 200).toLowerCase(), phone: '' };
  if (!child.first || child.last === null) throw new CrmError(400, 'bad_student', 'Enter the student’s name.');
  if (!parent.first || parent.last === null) throw new CrmError(400, 'bad_guardian', 'Enter the parent’s name. An adult student goes in both places.');
  if (parent.email && !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[a-z]{2,}$/.test(parent.email)) throw new CrmError(400, 'bad_email', 'That email does not look right.');
  if (text(g.phone, 40)) {
    parent.phone = normalizeDeliveryAddress(text(g.phone, 40));
    if (!/^\+1\d{10}$/.test(parent.phone)) throw new CrmError(400, 'bad_phone', 'Enter a 10-digit phone number.');
  }
  if (!parent.email && !parent.phone) throw new CrmError(400, 'no_contact', 'Enter a phone number or an email, so somebody can call them back.');
  // A date of birth gives the age. A lead with only an age still works.
  const birthDate = readBirthDate(s.birthDate);
  const years = birthDate ? ageOn(birthDate) : text(s.age, 3) ? ageNumber(s.age) : null;
  if (!birthDate && text(s.age, 3) && years == null) throw new CrmError(400, 'bad_age', 'Enter the age as a number.');
  await lockFamily(db, locationId, parent);
  const twin = (await familyLeads(db, locationId, parent)).find(row => row.first && sameChild(row, { first: child.first, last: child.last || '' }));
  return { id: twin?.id || '', save: async () => {
    if (twin) {
      await db.query(
        `update leads set email = coalesce(nullif(email, ''), nullif($2, '')), phone = coalesce(nullif(phone, ''), nullif($3, '')), last_name = coalesce(last_name, nullif($4, '')),
                child_age = coalesce(nullif(child_age, ''), nullif($5, '')) where id = $1`,
        [twin.id, parent.email, parent.phone, child.last || '', years == null ? '' : String(years)],
      );
      if (body.note) await addNote(db, twin.id, text(body.note, 500));
      await keepBirthDate(db, twin.id, birthDate);
      return twin.id;
    }
    const leadId = String((await db.query(
      `insert into leads (location_id, guardian_name, email, phone, child_name, child_age, source, status, pipeline_status, first_name, last_name, guardian_first_name, guardian_last_name)
       values ($1, $2, nullif($3, ''), nullif($4, ''), $5, $6, 'desk', 'new', 'new', $7, nullif($8, ''), $9, nullif($10, '')) returning id`,
      [locationId, joinName(parent.first, parent.last), parent.email, parent.phone, joinName(child.first, child.last), years == null ? null : String(years), child.first, child.last || '', parent.first, parent.last || ''],
    )).rows[0].id);
    if (body.note) await addNote(db, leadId, text(body.note, 500));
    await db.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id) values ($1, 'lead_added', 'lead', $2, $3)`, [staff.email || null, leadId, locationId],
    );
    await keepBirthDate(db, leadId, birthDate);
    return leadId;
  } };
}

/** Books by phone, at the desk, or for a walk-in. `here` marks them at the same time. */
export async function bookAtDesk(pool: SqlPool, actor: Actor | null, body: Row, now: Date, env: FollowupEnv = {}): Promise<Row> {
  const classId = String(body.classId ?? '').toLowerCase();
  if (!isUuid(classId)) throw new CrmError(400, 'bad_class', 'Pick a time.');
  const found = (await pool.query(`select location_id from class_sessions where id = $1`, [classId])).rows[0];
  if (!found) throw new CrmError(404, 'not_found', 'Not found.');
  const locationId = String(found.location_id);
  const staff = deskAt(actor, locationId);
  const saved = await withTxAgain(pool, async db => {
    const who = await deskLead(db, staff, locationId, body);
    const coming = who.id ? (await comingTrials(db, [who.id], now)).map(item => item.sessionId) : [];
    const row = usable((await lockClasses(db, [classId, ...coming])).get(classId), locationId, now);
    const leadId = await who.save();
    const lead = (await db.query(`select child_name, first_name, child_age, email, phone from leads where id = $1 for update`, [leadId])).rows[0];
    const first = String(lead.first_name || splitName(lead.child_name).firstName || 'This student');
    const live = (await db.query(
      `select b.id, b.session_id, b.status, s.starts_at,
              exists (select 1 from attendance a where a.session_id = s.id and a.lead_id = b.lead_id and a.status in ('present', 'late')) as attended
         from bookings b join class_sessions s on s.id = b.session_id
        where b.lead_id = $1 and b.kind = 'trial' and b.status in ('booked', 'waitlist') and s.status = 'scheduled' order by s.starts_at for update of b`,
      [leadId],
    )).rows;
    const old = await unmarkedBefore(db, leadId, now, { notClass: classId });
    if (old) throw markFirst({ ...old, first });
    if ((await db.query(`select 1 from bookings where lead_id = $1 and session_id = $2 and kind = 'trial' and status = 'no_show'`, [leadId, classId])).rowCount) throw markedAbsent(first);
    const years = ageNumber(lead.child_age);
    if (years != null && !ageFits(years, row) && body.anyAge !== true) {
      throw new CrmError(409, 'wrong_age', `${firstClassLabel(row.program, row.ageMin, row.ageMax)}. ${first} is ${lead.child_age}.`);
    }
    const same = live.find(item => String(item.session_id) === classId);
    const next = live.find(item => new Date(item.starts_at) > now && !item.attended && String(item.session_id) !== classId);
    let bookingId: string;
    let kind: 'booked' | 'moved' | 'same' = 'booked';
    if (same?.status === 'booked') { bookingId = String(same.id); kind = 'same'; }
    else {
      if (!same) await assertSeat(db, row, leadId, body.overFull === true);
      else if (row.taken >= sessionSeatCapacity(row.capacity) && body.overFull !== true) throw new CrmError(409, 'full', `This class is full, ${row.taken} of ${sessionSeatCapacity(row.capacity)}.`);
      const move = same || next;
      if (move) {
        bookingId = String(move.id);
        kind = same ? 'booked' : 'moved';
        await putInClass(db, bookingId, classId);
        await db.query(`update bookings set confirmed_at = now(), confirmed_by = $2, family_changed_at = null where id = $1`, [bookingId, staff.email || 'staff']);
      } else bookingId = await addBooking(db, leadId, classId, staff);
    }
    // They have a new time, so nobody needs to call them about the old one.
    await db.query(`update bookings set call_done_at = now() where lead_id = $1 and id <> $2 and status in ('cancelled', 'no_show') and call_done_at is null`, [leadId, bookingId]);
    if (body.requestId && isUuid(String(body.requestId))) {
      await db.query(`update first_class_requests set handled_at = now(), handled_by = $2 where id = $1 and location_id = $3 and handled_at is null`, [String(body.requestId), staff.email || 'staff', locationId]);
    }
    await syncLead(db, leadId);
    if (kind === 'moved' && next?.status === 'booked') await fillSpots(db, [String(next.session_id)], now);
    await audit(db, staff, kind === 'moved' ? 'first_class_moved' : 'first_class_booked', bookingId, locationId, { at: row.startsAt });
    return { bookingId, leadId, kind, name: String(lead.child_name || first), when: chicagoWhen(row.startsAt), startsAt: row.startsAt };
  });
  await afterFirstClassBooked(pool, saved.leadId);
  const mark = body.here === true ? (await markFirstClass(pool, actor, saved.bookingId, 'here', {}, now, env, 'staff', undefined)).mark : '';
  return { ok: true, ...saved, mark };
}

export async function closeRequest(pool: SqlPool, actor: Actor | null, id: string, body: Row, now: Date): Promise<Row> {
  const row = (await pool.query(`select location_id from first_class_requests where id = $1`, [assertUuid(id)])).rows[0];
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  const staff = deskAt(actor, String(row.location_id));
  await pool.query(
    `update first_class_requests r set handled_at = coalesce(handled_at, now()), handled_by = coalesce(handled_by, $2),
            calls_done = case when $3 then ${NO_MORE_CALLS} else greatest(calls_done, ${callsDue(CALLS_AFTER_MISSED, `(r.created_at at time zone 'America/Chicago')::date`, '$4::date')}, 1) end
      where id = $1`, [id, staff.email || 'staff', body.stop === true, chicagoToday(now)],
  );
  return { ok: true };
}

/**
 * Staff say whether the email or phone typed online belongs to this family. The lead had a blank
 * there, and anybody who knows the other one could have typed it. Yes saves it on the lead. No
 * drops it: nothing more is sent to it.
 */
export async function saveTypedContact(pool: SqlPool, actor: Actor | null, id: string, body: Row): Promise<Row> {
  const leadId = assertUuid(String(body.leadId ?? ''));
  if (typeof body.theirs !== 'boolean') throw new CrmError(400, 'bad_answer', 'Press Yes or No.');
  const found = (await pool.query(`select location_id from first_class_requests where id = $1`, [assertUuid(id)])).rows[0];
  if (!found) throw new CrmError(404, 'not_found', 'Not found.');
  const staff = deskAt(actor, String(found.location_id));
  return withTxAgain(pool, async db => {
    const row = (await db.query(`select typed, created_at from first_class_requests where id = $1 for update`, [id])).rows[0];
    const typed = row.typed as Typed | null;
    if (!typed?.held?.includes(leadId)) return { ok: true, saved: false };
    if (body.theirs) {
      await db.query(
        `update leads set email = coalesce(nullif(btrim(email), ''), $2), phone = coalesce(nullif(btrim(phone), ''), $3) where id = $1`, [leadId, typed.email, typed.phone],
      );
      // The yes to texts was for the phone typed with it, so it counts only when that is the phone on the lead.
      if (typed.texts) {
        await db.query(
          `update leads set text_consent_at = $2, text_consent_words = $3 where id = $1 and text_consent_at is null and right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $4`,
          [leadId, row.created_at, CONSENT_WORDS, phone10(typed.phone)],
        );
      }
    }
    // The same family may have pressed more than once. One answer is enough.
    await db.query(
      `update first_class_requests set typed = jsonb_set(typed, '{held}', (typed->'held') - $1::text) where typed->'held' ? $1::text and typed->>'email' = $2 and typed->>'phone' = $3`,
      [leadId, typed.email, typed.phone],
    );
    await db.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id) values ($1, $2, 'lead', $3, $4)`,
      [staff.email || null, body.theirs ? 'first_class_contact_saved' : 'first_class_contact_refused', leadId, String(found.location_id)],
    );
    return { ok: true, saved: body.theirs };
  });
}

/** Coming first classes for the staff picker. Full ones are listed and say so. */
export async function openForStaff(pool: SqlPool, actor: Actor | null, locationId: string, leadId: string, now: Date): Promise<Row> {
  deskAt(actor, locationId);
  let years: number | null = null;
  let missed: string[] = [];
  if (leadId) {
    const lead = (await pool.query(`select child_age, location_id from leads where id = $1`, [assertUuid(leadId)])).rows[0];
    if (!lead || String(lead.location_id) !== locationId) throw new CrmError(404, 'not_found', 'Not found.');
    years = ageNumber(lead.child_age);
    // The class they just missed is still running, and is not a new time.
    missed = (await pool.query(`select session_id from bookings where lead_id = $1 and kind = 'trial' and status = 'no_show'`, [leadId])).rows.map(row => String(row.session_id));
  }
  const rows = isFirstClassSchool(locationId) ? (await openClasses(pool, locationId, now, true)).filter(row => !missed.includes(row.id)) : [];
  return {
    locationId, age: years,
    classes: rows.filter(row => new Date(row.endsAt) > now).map(row => ({
      id: row.id, program: row.program, startsAt: row.startsAt, when: chicagoWhen(row.startsAt), label: firstClassLabel(row.program, row.ageMin, row.ageMax), ageMin: row.ageMin, ageMax: row.ageMax,
      taken: row.taken, spots: sessionSeatCapacity(row.capacity), full: row.taken >= sessionSeatCapacity(row.capacity), fits: years == null || ageFits(years, row),
    })),
  };
}

/**
 * "Book a trial" with only a date, for a lead that has a real class coming: moves it to that
 * day's first class. False when there is no class to move, so the date alone is kept as before.
 */
export async function moveBookedClass(pool: SqlPool, actor: Actor, leadId: string, locationId: string, on: string, now = new Date()): Promise<boolean> {
  if (!isFirstClassSchool(locationId)) return false;
  const live = (await pool.query(
    `select b.id from bookings b join class_sessions s on s.id = b.session_id
      where b.lead_id = $1 and b.kind = 'trial' and b.status = 'booked' and s.status = 'scheduled' and s.starts_at > $2::timestamptz order by s.starts_at limit 1`, [leadId, now.toISOString()],
  )).rows[0];
  if (!live) return false;
  const lead = (await pool.query(`select child_age from leads where id = $1`, [leadId])).rows[0];
  const years = ageNumber(lead?.child_age);
  const that = (await openClasses(pool, locationId, now, true)).filter(row => chicagoToday(new Date(row.startsAt)) === on && (years == null || ageFits(years, row)));
  if (that.length !== 1) throw new CrmError(409, 'pick_class', that.length ? 'There is more than one first class that day. Pick the class.' : 'There is no first class that day. Pick a class from the list.');
  await moveFirstClass(pool, actor, String(live.id), { classId: that[0].id }, now);
  return true;
}

export type LeadClass = { bookingId: string; startsAt: string; when: string; mark: string };

/** The newest first class of each lead, for the pipeline. Canceled ones are left out. */
export async function classOfLeads(db: Sql, leadIds: string[]): Promise<Map<string, LeadClass>> {
  if (!leadIds.length) return new Map();
  const rows = (await db.query(
    `select distinct on (b.lead_id) b.lead_id, b.id, b.status, s.starts_at,
            exists (select 1 from attendance a where a.session_id = b.session_id and a.lead_id = b.lead_id and a.status in ('present', 'late')) as attended
       from bookings b join class_sessions s on s.id = b.session_id
      where b.lead_id = any($1::uuid[]) and b.kind = 'trial' and b.status in ('booked', 'no_show') and s.status = 'scheduled' and s.location_id in ('waunakee', 'eastmad', 'verona', 'deforest')
      order by b.lead_id, s.starts_at desc`, [leadIds],
  )).rows;
  return new Map(rows.map(row => [String(row.lead_id), { bookingId: String(row.id), startsAt: new Date(row.starts_at).toISOString(), when: chicagoWhen(row.starts_at), mark: markOf(row) }]));
}

// --- the desk list -------------------------------------------------------------------

async function introFollowUps(pool: SqlPool, schools: string[] | null): Promise<Row[]> {
  try {
    const rows = (await pool.query(
      `select location_id, child_name, status from public_enroll_checkouts
        where intro_follow_up = true and status in ('charged', 'reconcile')
          and ($1::text[] is null or location_id = any($1))
        order by updated_at desc limit 50`,
      [schools],
    )).rows;
    return rows.map(row => ({ school: String(row.location_id), childName: String(row.child_name), status: String(row.status), reconcile: row.status === 'reconcile' }));
  } catch (err) {
    if (notMigrated(err)) return [];
    throw err;
  }
}

export function schoolsFor(actor: Actor, locationId: string): string[] | null {
  if (locationId && locationId !== 'all') {
    if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
    return [locationId];
  }
  return actor.role === 'admin' && !actor.locationIds.length ? null : actor.locationIds;
}

/** They have a class again, after this one or still to come. */
const LATER_CLASS = `select 1 from bookings n join class_sessions ns on ns.id = n.session_id where n.lead_id = b.lead_id and n.id <> b.id and n.status = 'booked' and (ns.starts_at > s.starts_at or ns.starts_at > now())`;
const LIST = `select b.id, b.status, b.lead_id, b.session_id, b.first_class_request_id, b.confirmed_at, b.family_changed_at, b.moved_from, b.call_done_at, b.call_reason, b.cancelled_with_class, b.source, b.created_at,
       s.location_id, s.starts_at, s.ends_at, s.trial_program, s.age_min, s.age_max, s.title, s.status as class_status,
       l.child_name, l.first_name, l.child_age, l.guardian_name, l.email, l.phone, l.note, l.pipeline_status, l.converted_member_id, l.text_consent_at,
       case when q.typed->'held' ? l.id::text then q.typed end as held,
       (select a.id from attendance a where a.session_id = b.session_id and a.lead_id = b.lead_id and a.status in ('present', 'late') limit 1) is not null as attended,
       b.calls_done, b.status = 'no_show' and b.call_done_at is null and not exists (${LATER_CLASS}) as on_call_list,
       exists (select 1 from lead_waivers w where w.lead_id = l.id and coalesce(w.signature_data, '') <> '') as waiver
  from bookings b join class_sessions s on s.id = b.session_id join leads l on l.id = b.lead_id left join first_class_requests q on q.id = b.first_class_request_id
 where b.kind = 'trial' and s.location_id in ('waunakee', 'eastmad', 'verona', 'deforest') and l.pipeline_status <> 'lost' and ($1::text[] is null or s.location_id = any($1::text[]))`;

const markOf = (row: Row) => (row.attended ? 'here' : row.status === 'no_show' ? 'absent' : '');

/** What was typed online for a blank on the lead, until staff say whose it is. Null when there is nothing to ask. */
function typedContact(typed: Typed | null, lead: Row, requestId: string): Row | null {
  if (!typed) return null;
  const email = String(lead.email || '').trim() ? '' : typed.email;
  const phone = String(lead.phone || '').trim() ? '' : typed.phone;
  return email || phone ? { requestId, by: joinName(typed.parent?.first || '', typed.parent?.last || ''), email, phone } : null;
}

/** What people write between the parts of a phone number: a space, a dot, a slash, or any kind of dash. A date has two digits in the middle, so it stays. */
const GAP = '[\\s./_\\u00b7\\u2022\\u2010-\\u2015\\u2212-]*';
const PHONE_IN_NOTE = new RegExp(`(?<!\\d)(?:\\+?1${GAP})?(?:\\(?\\d{3}\\)?${GAP})?\\d{3}${GAP}\\d{4}(?!\\d)`, 'g');
/** A family may type a phone or an email in the note. A coach reads the rest of it. */
export function noteForCoach(note: string): string {
  return note.replace(/[^\s@,;:()<>]+@[^\s@,;()<>]+\.[a-z]{2,}/gi, '(email hidden)').replace(PHONE_IN_NOTE, '(phone hidden)');
}

/** One line about a booking. A coach gets no phone, email, or parent contact. */
function view(row: Row, contact: boolean, flags: string[] = []): Row {
  const name = String(row.child_name || row.first_name || '').trim();
  return {
    bookingId: String(row.id), leadId: String(row.lead_id), sessionId: String(row.session_id), locationId: String(row.location_id),
    name, first: String(row.first_name || splitName(name).firstName), age: String(row.child_age || ''), program: firstClassLabel(row.trial_program, null, null),
    startsAt: new Date(row.starts_at).toISOString(), when: chicagoWhen(row.starts_at), mark: markOf(row), waiver: row.waiver === true, note: contact ? String(row.note || '') : noteForCoach(String(row.note || '')),
    enrolled: !!row.converted_member_id, flags, onCallList: row.on_call_list === true,
    ...(contact ? {
      parent: String(row.guardian_name || ''), phone: String(row.phone || ''), email: String(row.email || ''), texts: !!row.text_consent_at || !!row.held?.texts,
      typed: typedContact(row.held || null, row, String(row.first_class_request_id || '')),
    } : {}),
  };
}

const MOVED = 'Moved by the family';
const MEMBER = 'May already be a member';
const ENROLLED = 'Already enrolled';
/** Things worth knowing before the class. Only staff see these; the website never says a family is known. */
async function flagsFor(db: Sql, rows: Row[], now: Date): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(rows.map(row => [String(row.id), []]));
  if (!rows.length) return out;
  const leads = [...new Set(rows.map(row => String(row.lead_id)))];
  const others = (await db.query(
    `select b.id, b.lead_id, s.starts_at, exists (select 1 from attendance a where a.session_id = s.id and a.lead_id = b.lead_id and a.status in ('present', 'late')) as attended
       from bookings b join class_sessions s on s.id = b.session_id where b.lead_id = any($1::uuid[]) and b.kind = 'trial' and b.status = 'booked' and s.status = 'scheduled' order by s.starts_at`,
    [leads],
  )).rows;
  const members = (await db.query(
    `select distinct l.id from leads l join guardians g
        on (coalesce(l.email, '') <> '' and lower(g.email) = lower(l.email))
        or (length(regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g')) >= 10
            and right(regexp_replace(coalesce(g.phone, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10))
      join guardian_families gf on gf.guardian_id = g.id
      join members m on m.family_id = gf.family_id and lower(btrim(m.first_name)) = lower(btrim(coalesce(l.first_name, split_part(btrim(l.child_name), ' ', 1))))
     where l.id = any($1::uuid[])`,
    [leads],
  )).rows.map(row => String(row.id));
  // Somebody booked with the same phone or email but not both. It may be the other parent, a new phone, or a stranger.
  const twins = (await db.query(
    `select me.id as lead_id, me.first_name as my_first, me.last_name as my_last, me.child_name as my_name, o.first_name, o.last_name, o.child_name,
            (select min(s.starts_at) from bookings b join class_sessions s on s.id = b.session_id where b.lead_id = o.id and b.kind = 'trial' and b.status = 'booked' and s.status = 'scheduled' and s.starts_at > $2::timestamptz) as next_at
       from leads me join leads o on o.location_id = me.location_id and o.id <> me.id and o.converted_member_id is null and o.pipeline_status not in ('lost', 'converted')
        and (lower(btrim(o.email)) = nullif(lower(btrim(me.email)), '')
          or (length(regexp_replace(me.phone, '[^0-9]', '', 'g')) >= 10 and right(regexp_replace(o.phone, '[^0-9]', '', 'g'), 10) = right(regexp_replace(me.phone, '[^0-9]', '', 'g'), 10)))
      where me.id = any($1::uuid[])`,
    [leads, now.toISOString()],
  )).rows.filter(row => {
    const who = (first: unknown, last: unknown, whole: unknown) => (first ? { first: String(first), last: String(last || '') } : { first: String(whole || ''), last: '' });
    return sameChild(who(row.my_first, row.my_last, row.my_name), who(row.first_name, row.last_name, row.child_name));
  });
  for (const row of rows) {
    const list = out.get(String(row.id))!;
    for (const twin of twins.filter(item => String(item.lead_id) === String(row.lead_id))) {
      list.push(twin.next_at ? `Also booked ${chicagoWhen(twin.next_at)} with another phone or email. Same child?` : 'Another lead has this name and the same phone or email. Same child?');
    }
    if (members.includes(String(row.lead_id)) && !row.converted_member_id) list.push(MEMBER);
    for (const other of others.filter(item => String(item.lead_id) === String(row.lead_id) && String(item.id) !== String(row.id))) {
      if (other.attended) list.push(`First class before: ${dayLabel(chicagoToday(new Date(other.starts_at)))}`);
      // Somebody who did not come and was booked again is not two children.
      else if (row.status === 'no_show' && new Date(other.starts_at) > new Date(row.starts_at)) list.push(`Booked again for ${chicagoWhen(other.starts_at)}`);
      else if (new Date(other.starts_at) > now) list.push(`Also booked ${chicagoWhen(other.starts_at)}. Same child?`);
    }
    if (row.family_changed_at && row.status === 'booked') list.push(MOVED);
    if (!row.phone && !row.held?.phone) list.push('No phone');
  }
  return out;
}

/** Everything the Today page shows about first classes. An older database answers with nothing. */
export async function firstClassDesk(pool: SqlPool, actor: Actor | null, locationId: string, now: Date): Promise<Row> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const schools = schoolsFor(actor, locationId);
  const desk = worksTheDesk(actor);
  const today = chicagoToday(now);
  const empty = { today: [], unmarked: [], tasks: [], introFollowUps: [], canBook: desk, asOf: now.toISOString() };
  try {
    const bookings = async (where: string, params: unknown[] = []) => (await pool.query(`${LIST} and ${where} order by s.starts_at, l.child_name, b.id limit 300`, [schools, ...params])).rows;
    // The lists do not wait on each other, so they are asked together.
    const [day, unmarked] = await Promise.all([bookings(`(s.starts_at at time zone 'America/Chicago')::date = $2::date and s.status = 'scheduled' and b.status in ('booked', 'no_show')`, [today]), bookings(
      `s.status = 'scheduled' and b.status = 'booked' and l.converted_member_id is null and (s.starts_at at time zone 'America/Chicago')::date < $2::date
       and not exists (select 1 from attendance a where a.session_id = s.id and a.lead_id = l.id)
       -- While GymDesk still runs a school, its classes are marked there.
       and (((s.starts_at at time zone 'America/Chicago')::date >= $2::date - ${UNMARKED_DAYS} and (b.source is null or exists (select 1 from first_class_settings f where f.location_id = s.location_id and f.booking_on)))
         -- Whatever its age, when they have a class today or later: the intro credit goes by the first one.
         or exists (select 1 from bookings n join class_sessions ns on ns.id = n.session_id
                     where n.lead_id = l.id and n.kind = 'trial' and n.status = 'booked' and ns.status = 'scheduled' and (ns.starts_at at time zone 'America/Chicago')::date >= $2::date))`, [today])]);
    const flags = desk ? await flagsFor(pool, [...day, ...unmarked], now) : new Map<string, string[]>();
    const line = (row: Row) => view(row, desk, flags.get(String(row.id)) || []);
    const { followupsAreOn, listFollowupHolds } = await import('./first-class-followups.ts');
    const followupsOn = desk ? await followupsAreOn(pool) : false;
    const [tasks, holds, intro] = await Promise.all([
      desk ? deskTasks(pool, schools, bookings, now) : [],
      followupsOn ? listFollowupHolds(pool, schools) : [],
      desk ? introFollowUps(pool, schools) : [],
    ]);
    return { ...empty, today: day.map(line), unmarked: unmarked.map(line), tasks, followupsOn, holds, introFollowUps: intro };
  } catch (err) {
    if (notMigrated(err)) return empty;
    throw err;
  }
}

/** Which call this is, counted by the day, so a call nobody made is not asked for twice. */
const callOn = (days: number[], from: string, today: string): number =>
  Math.max(1, days.filter(day => Date.parse(today) >= Date.parse(from) + day * 86_400_000).length);

async function deskTasks(pool: SqlPool, schools: string[] | null, bookings: (where: string, params?: unknown[]) => Promise<Row[]>, now: Date): Promise<Row[]> {
  const out: Row[] = [];
  const at = now.toISOString();
  const today = chicagoToday(now);
  // From the website only: a class staff booked, or one brought in from GymDesk, needs no first call.
  const toConfirm = await bookings(
    `b.status = 'booked' and s.status = 'scheduled' and b.confirmed_at is null and s.starts_at > $2::timestamptz - interval '2 hours'
     and (b.first_class_request_id is not null or b.family_changed_at is not null or b.call_reason is not null or b.moved_from = s.starts_at)
     and not exists (select 1 from attendance a where a.session_id = s.id and a.lead_id = l.id)`, [at]);
  const seen = new Map<string, Row>();
  const flags = await flagsFor(pool, toConfirm, now);
  for (const row of toConfirm) {
    const moved = !!row.family_changed_at;
    const reason = moved ? '' : String(row.call_reason || '');
    const backOn = !moved && !reason && row.moved_from && new Date(row.moved_from).getTime() === new Date(row.starts_at).getTime();
    const key = moved || reason || backOn ? `m:${row.id}` : `r:${row.first_class_request_id}`;
    // They joined before the class. There is nothing to confirm, and the desk is asked about the spot below.
    if (row.converted_member_id && key.startsWith('r:')) continue;
    const person = view(row, true, [...(row.converted_member_id ? [ENROLLED] : []), ...(flags.get(String(row.id)) || []).filter(flag => flag !== MOVED)]);
    if (seen.has(key)) { seen.get(key)!.people.push(person); continue; }
    const task = { kind: moved ? 'moved' : reason || (backOn ? 'back_on' : 'new'), id: String(row.id), locationId: String(row.location_id), at: new Date(moved ? row.family_changed_at : row.created_at).toISOString(), people: [person] };
    seen.set(key, task);
    out.push(task);
  }
  // Enrolled, and still in a small class that another family could have. The desk cancels it, or says they are coming.
  const enrolled = await bookings(
    `b.status = 'booked' and s.status = 'scheduled' and l.converted_member_id is not null and b.call_done_at is null and s.starts_at > $2::timestamptz
     and not exists (select 1 from attendance a where a.session_id = s.id and a.lead_id = l.id)`, [at]);
  for (const row of enrolled) {
    if (seen.has(`m:${row.id}`)) continue;
    out.push({ kind: 'enrolled', id: String(row.id), locationId: String(row.location_id), at: new Date(row.created_at).toISOString(), people: [view(row, true)] });
  }
  // Nobody should ask a family to join when the child already did, another way.
  const joined = async (rows: Row[]) => { const found = await flagsFor(pool, rows, now); return (row: Row) => (found.get(String(row.id)) || []).filter(flag => flag === MEMBER); };
  const calls = await bookings(
    `b.call_done_at is null and l.converted_member_id is null and s.starts_at > $2::timestamptz - interval '30 days'
     and ((b.status = 'no_show' and (b.source is null or b.desk_edited_at is not null)) or (b.status = 'cancelled' and (b.family_changed_at is not null or b.cancelled_with_class is not null)))
     and not exists (select 1 from bookings n join class_sessions ns on ns.id = n.session_id where n.lead_id = l.id and n.id <> b.id and n.status = 'booked' and (ns.starts_at > s.starts_at or ns.starts_at > $2::timestamptz))`, [at]);
  const calledFlags = await joined(calls);
  for (const row of calls) {
    out.push({
      ...(row.status === 'no_show' ? { call: 1, calls: CALLS_AFTER_MISSED.length } : {}),
      kind: row.status === 'no_show' ? 'missed' : row.cancelled_with_class ? 'school_canceled' : 'canceled', id: String(row.id), locationId: String(row.location_id),
      at: new Date(row.family_changed_at || row.starts_at).toISOString(), people: [view(row, true, calledFlags(row))],
    });
  }
  // Families who came and have not joined, and families staff already called once. Only for classes since the
  // school began to book here: GymDesk made the calls before that.
  const followUps = await bookings(
    `l.converted_member_id is null and s.status = 'scheduled' and ${classDay} > $2::date - ${FOLLOW_UP_DAYS}
     and exists (select 1 from first_class_settings f where f.location_id = s.location_id and f.booking_on and s.starts_at >= f.booking_on_at)
     and not exists (select 1 from bookings n join class_sessions ns on ns.id = n.session_id
                      where n.lead_id = b.lead_id and n.id <> b.id and n.kind = 'trial' and (ns.starts_at, n.id) > (s.starts_at, b.id))
     and case when ${CAME} then ${callsDue(CALLS_AFTER_CAME, classDay, '$2::date')} > b.calls_done
              else b.status = 'no_show' and b.calls_done > 0 and ${callsDue(CALLS_AFTER_MISSED, classDay, '$2::date')} > b.calls_done end`, [today]);
  const followFlags = await joined(followUps);
  for (const row of followUps) {
    const days = row.attended ? CALLS_AFTER_CAME : CALLS_AFTER_MISSED;
    out.push({
      kind: row.attended ? 'came' : 'missed', id: String(row.id), locationId: String(row.location_id), at: new Date(row.starts_at).toISOString(),
      call: callOn(days, chicagoToday(new Date(row.starts_at)), today), calls: days.length, people: [view(row, true, followFlags(row))],
    });
  }
  const asked = (await pool.query(
    `select r.id, r.kind, r.location_id, r.asked_for, r.created_at, r.typed, r.handled_at,
            (select json_agg(json_build_object('leadId', l.id, 'name', l.child_name, 'age', l.child_age, 'parent', l.guardian_name, 'phone', l.phone, 'email', l.email, 'note', l.note) order by x.at)
               from unnest(r.lead_ids) with ordinality as x(lead_id, at) join leads l on l.id = x.lead_id and l.pipeline_status not in ('lost', 'converted')) as people
       from first_class_requests r
      where (r.handled_at is null or (r.calls_done > 0 and r.created_at > $2::timestamptz - interval '${FOLLOW_UP_DAYS} days'
               and ${callsDue(CALLS_AFTER_MISSED, `(r.created_at at time zone 'America/Chicago')::date`, `$3::date`)} > r.calls_done)) and r.kind in ('ask', 'unfinished') and ($1::text[] is null or r.location_id = any($1::text[]))
        and (r.kind = 'ask' or r.created_at < $2::timestamptz - interval '15 minutes') and r.created_at > $2::timestamptz - interval '30 days'
        and not exists (select 1 from bookings b where b.lead_id = any(r.lead_ids) and b.status = 'booked' and b.created_at > r.created_at)
      order by r.created_at limit 100`,
    [schools, at, today],
  )).rows;
  for (const row of asked) {
    if (!row.people?.length) continue;
    out.push({
      kind: row.kind, id: String(row.id), requestId: String(row.id), call: row.handled_at ? callOn(CALLS_AFTER_MISSED, chicagoToday(new Date(row.created_at)), today) : 1, calls: CALLS_AFTER_MISSED.length, locationId: String(row.location_id), at: new Date(row.created_at).toISOString(), askedFor: String(row.asked_for || ''),
      people: row.people.map((p: Row) => ({
        leadId: String(p.leadId), name: String(p.name || ''), first: splitName(p.name).firstName, age: String(p.age || ''), parent: String(p.parent || ''), phone: String(p.phone || ''), email: String(p.email || ''), note: String(p.note || ''),
        typed: typedContact(row.typed?.held?.includes(String(p.leadId)) ? row.typed : null, p, String(row.id)),
      })),
    });
  }
  return out;
}

// --- the mark on a class series ----------------------------------------------------------

/** Members booked in the coming classes of a weekly class. */
async function membersBooked(db: Sql, templateId: string): Promise<number> {
  return Number((await db.query(
    `select count(distinct b.member_id)::int as n from bookings b join class_sessions s on s.id = b.session_id
      where s.template_id = $1 and s.starts_at > now() and s.status = 'scheduled' and b.member_id is not null and b.status in ('booked', 'waitlist')`, [templateId],
  )).rows[0].n);
}

/** Marks a weekly class as a free first class, or takes the mark off. Its coming classes follow. */
export async function setSeriesMark(pool: SqlPool, actor: Actor | null, templateId: string, body: Row): Promise<Row> {
  return withTx(pool, async db => {
    const row = (await db.query(`select id, location_id, capacity, trial_open from class_templates where id = $1 for update`, [assertUuid(templateId)])).rows[0];
    if (!row) throw new CrmError(404, 'not_found', 'Not found.');
    const locationId = String(row.location_id);
    const staff = staffAt(actor, locationId);
    // The same people who may change the class schedule.
    if (!['owner', 'school_lead', 'ops'].includes(platformRoleOf(staff))) throw new CrmError(403, 'forbidden', 'A school lead or the owner changes the schedule.');
    if (!isFirstClassSchool(locationId)) throw new CrmError(409, 'not_here', 'Free first classes are for the LVLUP schools.');
    const on = body.on === true;
    const age = (value: unknown, message: string) => {
      if (value === '' || value == null) return null;
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 99) throw new CrmError(400, 'bad_age', message);
      return n;
    };
    const ageMin = on ? age(body.ageMin, 'Youngest age must be a number.') : null;
    const ageMax = on ? age(body.ageMax, 'Oldest age must be a number, or blank for no top age.') : null;
    if (on) {
      if (!isFirstClassProgram(body.program)) throw new CrmError(400, 'bad_program', 'Pick the class type.');
      if (ageMin == null) throw new CrmError(400, 'bad_age', 'Enter the youngest age.');
      if (ageMax != null && ageMax < ageMin) throw new CrmError(400, 'bad_age', 'The oldest age is younger than the youngest.');
    }
    // Members do not see or book a first class. A regular class that has members in it is marked only when staff say so.
    const inIt = on && row.trial_open !== true && body.membersBooked !== true ? await membersBooked(db, templateId) : 0;
    if (inIt) {
      throw new CrmError(409, 'members_booked', `${inIt === 1 ? '1 student who is a member is' : `${inIt} students who are members are`} booked in this class, and members do not see or book a free first class. Make a separate first class next to the regular one.`);
    }
    const values = [templateId, on, on ? body.program : null, ageMin, ageMax];
    // Turning the mark off leaves the ages: the class may need them for its own students.
    await db.query(`update class_templates set trial_open = $2, trial_program = $3, age_min = case when $2 then $4 else age_min end, age_max = case when $2 then $5 else age_max end where id = $1`, values);
    const coming = await db.query(
      `update class_sessions set trial_open = $2, trial_program = $3, age_min = case when $2 then $4 else age_min end, age_max = case when $2 then $5 else age_max end
        where template_id = $1 and starts_at > now() returning id`, values);
    const booked = Number((await db.query(
      `select count(distinct b.lead_id)::int as n from bookings b where b.session_id = any($1::uuid[]) and b.kind = 'trial' and b.status = 'booked'`, [coming.rows.map(item => item.id)],
    )).rows[0].n);
    await db.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'class_template', $3, $4, $5::jsonb)`,
      [staff.email || null, on ? 'first_class_marked' : 'first_class_unmarked', templateId, locationId, JSON.stringify({ program: values[2], ageMin, ageMax })],
    );
    return { ok: true, on, program: on ? body.program : null, ageMin, ageMax, spots: Number(row.capacity), booked, classes: coming.rowCount || 0 };
  });
}

export async function readSeriesMark(pool: SqlPool, actor: Actor | null, templateId: string): Promise<Row> {
  const row = (await pool.query(`select location_id, trial_open, trial_program, age_min, age_max, capacity from class_templates where id = $1`, [assertUuid(templateId)])).rows[0];
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  staffAt(actor, String(row.location_id));
  return { on: row.trial_open === true, program: row.trial_program, ageMin: row.age_min, ageMax: row.age_max, spots: Number(row.capacity), membersBooked: await membersBooked(pool, templateId), here: isFirstClassSchool(row.location_id) };
}
