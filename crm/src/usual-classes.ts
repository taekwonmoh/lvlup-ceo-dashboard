/**
 * The classes each student usually comes to, so a family can book the week in one tap.
 *
 * Usual means the same weekday, the same start time, and the same class name on two or more
 * different days in the last five weeks. It is only a suggestion: nothing here books anything.
 */
import type { Actor } from './auth.ts';
import { assertBookingWindow, loadSchoolBookingSettings, sessionWindowFromRow } from './booking-settings.ts';
import { addDays } from './class-access.ts';
import { chicagoToday } from './dates.ts';
import { holdBlocksVisit, membershipFrozenOn } from './hold-gate.ts';
import type { Sql } from './query.ts';

export const USUAL_DAYS_BACK = 35;
export const USUAL_DAYS_AHEAD = 21;
export const USUAL_TIMES = 2;

export type UsualMember = { id: string; locationId: string; status?: string | null };
/** `full` is sent so the page can offer the waitlist. A full class is never picked for the family. */
export type UsualClass = { memberId: string; sessionId: string; full?: true };

const chicago = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hourCycle: 'h23', weekday: 'short', hour: '2-digit', minute: '2-digit' });

/** One word for "the same class": small letters, one space between words, every dash alike. */
export const classNameKey = (title: unknown): string =>
  String(title ?? '').replace(/\u00a0/g, ' ').replace(/[\u2010-\u2014\u2212]/g, '-').toLowerCase().replace(/\s+/g, ' ').trim();

const slot = (weekday: string, time: string, title: unknown) => `${weekday}|${time}|${classNameKey(title)}`;
function slotOf(at: Date, title: unknown): string {
  const part = Object.fromEntries(chicago.formatToParts(at).map(row => [row.type, row.value]));
  return slot(part.weekday, `${part.hour}:${part.minute}`, title);
}

/** Which of these classes are usual for which of these students. `sessions` are rows of class_sessions with a booked_count. */
export async function usualClasses(
  db: Sql,
  actor: Actor,
  members: UsualMember[],
  sessions: Record<string, unknown>[],
  mayTake: (memberId: string, sessionId: string) => boolean,
  now = new Date(),
): Promise<UsualClass[]> {
  const today = chicagoToday(now);
  const last = now.getTime() + USUAL_DAYS_AHEAD * 24 * 60 * 60 * 1000;
  const ahead = sessions.filter(row => {
    const at = new Date(row.starts_at as string | Date).getTime();
    return row.status === 'scheduled' && at > now.getTime() && at <= last;
  });
  const people = members.filter(member => ahead.some(row => String(row.location_id) === member.locationId));
  if (!people.length) return [];

  const ids = people.map(member => member.id);
  const history = await db.query(
    `/* usual-classes */
     select seen.member_id::text as member_id, seen.weekday, seen.at_time, seen.title, seen.day::text as day
       from (
         select b.member_id, s.location_id, to_char(s.starts_at at time zone 'America/Chicago', 'Dy') as weekday,
                to_char(s.starts_at at time zone 'America/Chicago', 'HH24:MI') as at_time, s.title,
                (s.starts_at at time zone 'America/Chicago')::date as day
           from bookings b join class_sessions s on s.id = b.session_id
          where b.member_id = any($1::uuid[]) and s.starts_at <= $4::timestamptz
            and (b.status in ('booked', 'no_show', 'released') or b.cancelled_with_class is not null)
         union all
         select c.member_id, s.location_id, to_char(s.starts_at at time zone 'America/Chicago', 'Dy'),
                to_char(s.starts_at at time zone 'America/Chicago', 'HH24:MI'), s.title,
                (s.starts_at at time zone 'America/Chicago')::date
           from checkins c join class_sessions s on s.id = c.class_session_id
          where c.member_id = any($1::uuid[]) and s.starts_at <= $4::timestamptz
         union all
         select i.member_id, i.location_id, to_char(i.booked_on, 'Dy'), to_char(i.class_time, 'HH24:MI'), i.class_name, i.booked_on
           from imported_bookings i
          where i.member_id = any($1::uuid[]) and i.class_time is not null and i.kind = 'member' and i.status !~* 'cancel'
       ) seen
       join members m on m.id = seen.member_id and m.location_id = seen.location_id
      where seen.day between $2::date and $3::date`,
    [ids, addDays(today, -USUAL_DAYS_BACK), today, now.toISOString()],
  );
  const days = new Map<string, Set<string>>();
  for (const row of history.rows) {
    const key = `${row.member_id}|${slot(String(row.weekday), String(row.at_time), row.title)}`;
    days.set(key, (days.get(key) || new Set()).add(String(row.day)));
  }

  let found = ahead.flatMap(row => {
    const key = slotOf(new Date(row.starts_at as string | Date), row.title);
    return people
      .filter(member => member.locationId === String(row.location_id) && (days.get(`${member.id}|${key}`)?.size || 0) >= USUAL_TIMES)
      .filter(member => mayTake(member.id, String(row.id)))
      .map(member => ({ member, row, sessionId: String(row.id) }));
  });
  if (!found.length) return [];

  // Booked already, or given up: a class somebody canceled for this student is never offered again. One the
  // school called off, with every seat in it, is no choice of the family, so that one can come back.
  const taken = await db.query(
    `/* usual-classes-taken */
     select member_id::text as member_id, session_id::text as session_id from bookings
      where member_id = any($1::uuid[]) and session_id = any($2::uuid[])
        and (status in ('booked', 'waitlist') or (status in ('cancelled', 'late_cancel') and cancelled_with_class is null))`,
    [ids, [...new Set(found.map(one => one.sessionId))]],
  );
  const booked = new Set(taken.rows.map(row => `${row.member_id}|${row.session_id}`));
  found = found.filter(one => !booked.has(`${one.member.id}|${one.sessionId}`));

  const rules = new Map<string, Awaited<ReturnType<typeof loadSchoolBookingSettings>>>();
  for (const school of new Set(found.map(one => one.member.locationId))) rules.set(school, await loadSchoolBookingSettings(db, school));
  found = found.filter(one => {
    try { assertBookingWindow(rules.get(one.member.locationId)!, sessionWindowFromRow(one.row), now, actor); return true; } catch { return false; }
  });

  // Nobody is offered a class on a day they are on hold.
  const holds = found.length ? await db.query(
    `/* usual-classes-holds */
     select distinct mm.member_id::text as member_id
       from holds h join membership_members mm on mm.membership_id = h.membership_id
      where mm.member_id = any($1::uuid[]) and h.status in ('active', 'approved') and (h.end_on is null or h.end_on >= $2::date)`,
    [ids, today],
  ) : { rows: [] };
  const onHold = new Set(holds.rows.map(row => String(row.member_id)));
  const out: UsualClass[] = [];
  for (const one of found) {
    if (onHold.has(one.member.id)) {
      const day = chicagoToday(new Date(one.row.starts_at as string | Date));
      if (holdBlocksVisit(await membershipFrozenOn(db, one.member.id, day, one.member.locationId), false)) continue;
    }
    const full = Number(one.row.booked_count || 0) >= Number(one.row.capacity || 0);
    out.push({ memberId: one.member.id, sessionId: one.sessionId, ...(full ? { full: true as const } : {}) });
  }
  return out;
}
