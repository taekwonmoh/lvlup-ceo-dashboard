/**
 * When a private lesson time is blocked. Switch: crm_feature_flags.private_lessons_online, off.
 *
 * The rule, in one place:
 *   A lesson is blocked when, at the school that hosts it and on the same day, its time overlaps
 *     1. a class that is on the class calendar and not called off,
 *     2. a weekly class on a date the calendar does not reach yet (by its weekday and time), or
 *     3. a published event that is not canceled (see below),
 *   or when the same instructor has another lesson then (at any school) that is already taken,
 *   or when the instructor has approved time off that day on the staff schedule (private-lesson-schedule.ts),
 *   or when the instructor is not taking lessons at the school the time is listed at (location_ids).
 *
 *   Events: one with a start and an end time blocks that time. One with only a start time blocks from
 *   then to the end of the day. One with no time blocks the whole day. Every day from its first to its
 *   last counts. An event for all schools (all_schools, or no school of its own) blocks every school of
 *   its brand. An event that is not published blocks nothing. An event marked "does not block private
 *   lessons" (events.blocks_lessons = false, migration 314) blocks nothing either: staff still see it
 *   on My lessons, as information.
 *   Adding a time is stricter about the instructor: any other lesson time of theirs that overlaps
 *   stops it, taken or not.
 *
 *   Overlap is "starts before the other ends and ends after the other starts". A lesson that ends at
 *   5:00 and a class that starts at 5:00 do not overlap.
 *   The host school of "(at Waunakee)" in the name is Waunakee, whatever school the time belongs to.
 *   A class that was called off (status cancelled, or a closure on that day) blocks nothing.
 *   A class whose time was changed for one day blocks at its new time, because the dated class is read.
 *   A lesson with no clock time cannot be checked and is treated as blocked for booking online.
 *
 * Nothing here writes. A blocked time is never deleted: it is hidden from families and refused at
 * booking, and staff see it with the reason.
 */
import { CrmError } from './errors.ts';
import { seatsTaken } from './event-seats.ts';
import { hostLocationIdForSlot, isReservedPrivateLesson } from './private-lessons.ts';
import { instructorOffDays, offWords } from './private-lesson-schedule.ts';
import type { Sql } from './query.ts';

export type LessonTime = {
  /** The event row, or null for a time that is not saved yet. */
  id: string | null;
  instructorId: string | null;
  /** The school whose rooms it uses. */
  hostId: string | null;
  /** The school the time is listed at: the one the instructor has to be taking lessons at. */
  schoolId?: string | null;
  day: string;
  /** Minutes after midnight, Chicago wall time. */
  start: number;
  end: number;
};

export type Block = {
  kind: 'class' | 'event' | 'lesson' | 'time_off' | 'school_off' | 'no_time';
  title: string;
  start: string;
  end: string;
  /** The whole day, or from `start` to the end of the day. */
  allDay?: boolean;
  openEnd?: boolean;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A weekly class with nothing on the calendar for this long has stopped. The same count extend-classes.ts uses. */
const QUIET_DAYS = 14;

/** "16:30", "16:30:00", "4:30 PM" as minutes after midnight. Null when it is not a time. */
export function clockMinutes(value: unknown): number | null {
  const match = /^\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap])?\.?m?\.?\s*$/i.exec(String(value ?? ''));
  if (!match) return null;
  let hours = Number(match[1]);
  const mins = Number(match[2]);
  const half = (match[3] || '').toLowerCase();
  if (half && (hours < 1 || hours > 12)) return null;
  if (half === 'p' && hours < 12) hours += 12;
  if (half === 'a' && hours === 12) hours = 0;
  if (hours > 23 || mins > 59) return null;
  return hours * 60 + mins;
}

export const clockText = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** Touching ends are fine. */
export function overlaps(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end;
}

/** One lesson row as a time on a day. Null when it has no day or no clock time. */
export function lessonTimeOf(row: Record<string, unknown>): LessonTime | null {
  const raw = row.day ?? row.starts_on;
  // A date column comes back as text here, or as a Date at midnight in the server's own zone.
  const day = raw instanceof Date
    ? `${raw.getFullYear()}-${String(raw.getMonth() + 1).padStart(2, '0')}-${String(raw.getDate()).padStart(2, '0')}`
    : String(raw ?? '').slice(0, 10);
  const start = clockMinutes(row.start_time);
  if (!DAY.test(day) || start == null) return null;
  const typed = clockMinutes(row.end_time);
  const length = Number(row.default_duration_min) > 0 ? Number(row.default_duration_min) : 30;
  const end = typed != null && typed > start ? typed : Math.min(start + length, 24 * 60);
  return {
    id: row.id == null ? null : String(row.id),
    instructorId: row.instructor_id == null || row.instructor_id === '' ? null : String(row.instructor_id),
    hostId: hostLocationIdForSlot(row.name, row.location_id),
    schoolId: row.location_id == null || row.location_id === '' ? null : String(row.location_id),
    day, start, end,
  };
}

const dayNumber = (day: string) => Math.round(Date.parse(day + 'T12:00:00Z') / 86400000);
const addDays = (day: string, n: number) => new Date(Date.parse(day + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);

/** A weekly class runs on this date, by its weekday, its week of the month, and its first and last day. */
function runsOn(row: Record<string, unknown>, day: string): boolean {
  const date = new Date(day + 'T12:00:00Z');
  if (!(row.weekdays as number[] || []).map(Number).includes(date.getUTCDay())) return false;
  if (row.starts_on && day < String(row.starts_on)) return false;
  if (row.ends_on && day > String(row.ends_on)) return false;
  const nth = row.week_of_month == null ? null : Number(row.week_of_month);
  return !nth || Math.floor((date.getUTCDate() - 1) / 7) + 1 === nth;
}

export type Busy = {
  hostId: string; day: string; start: number; end: number; kind: 'class' | 'event'; title: string; allDay?: boolean; openEnd?: boolean;
  /** An event marked as not blocking private lessons. It is there to be seen and stops nothing. */
  info?: boolean;
};

let markKnown = false;
/** Migration 314 is in this database: events can be marked as not blocking lessons. Asked until it is, then remembered. */
export async function lessonBlockMarkKnown(db: Sql): Promise<boolean> {
  if (markKnown) return true;
  try {
    markKnown = (await db.query(
      `select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'events' and column_name = 'blocks_lessons'`)).rows.length > 0;
  } catch { /* a database that cannot be asked has no mark */ }
  return markKnown;
}
/** For a test that takes the column away again. */
export function forgetLessonBlockMark(): void { markKnown = false; }

const NINJA = ['goninjaW', 'goninjaV'];
const brandOf = (hostId: string) => (NINJA.includes(hostId) ? 'goninja' : 'lvlup');

/** Everything on a school's own schedule on these days that a lesson may not overlap: rules 1, 2 and 3.
 * An event marked as not blocking is in the list with `info`, for the page that draws the week. findBlocks leaves it out. */
export async function schoolBusy(db: Sql, hosts: string[], days: string[], today: string): Promise<Busy[]> {
  const out: Busy[] = [];
  if (!hosts.length || !days.length) return out;
  const sorted = [...days].sort();
  const first = sorted[0], last = sorted[sorted.length - 1];

  // 1. The classes on the calendar. One that was called off is not 'scheduled'.
  const classes = (await db.query(
    `select s.location_id, s.title,
            (s.starts_at at time zone 'America/Chicago')::date::text as day,
            to_char(s.starts_at at time zone 'America/Chicago', 'HH24:MI') as start_time,
            to_char(s.ends_at at time zone 'America/Chicago', 'HH24:MI') as end_time,
            (s.ends_at at time zone 'America/Chicago')::date > (s.starts_at at time zone 'America/Chicago')::date as past_midnight
       from class_sessions s
      where s.status = 'scheduled'
        and s.location_id = any($1::text[])
        and s.starts_at >= ($2::date - 1) and s.starts_at < ($3::date + 2)
        and (s.starts_at at time zone 'America/Chicago')::date = any($4::date[])`,
    [hosts, first, last, sorted])).rows;
  for (const row of classes) {
    const start = clockMinutes(row.start_time);
    const end = row.past_midnight === true ? 24 * 60 : clockMinutes(row.end_time);
    if (start == null || end == null) continue;
    out.push({ hostId: String(row.location_id), day: String(row.day), start, end, kind: 'class', title: String(row.title || 'Class') });
  }

  // 2. Weekly classes on dates the calendar does not reach yet.
  const weekly = (await db.query(
    `select t.id::text as id, t.location_id, t.title, coalesce(t.weekdays, array[t.weekday])::int[] as weekdays, t.week_of_month,
            t.starts_on::text as starts_on, t.ends_on::text as ends_on, to_char(t.start_local, 'HH24:MI') as start_time, t.duration_min, c.last::text as last
       from class_templates t
       join lateral (select max(s.occurrence_on) as last from class_sessions s where s.template_id = t.id) c on c.last is not null
      where t.active and t.location_id = any($1::text[]) and c.last < $2::date and c.last >= ($3::date - ${QUIET_DAYS})`,
    [hosts, last, today])).rows;
  if (weekly.length) {
    const ahead = sorted.filter(day => weekly.some(row => day > String(row.last)));
    const closed = ahead.length ? (await db.query(
      `select closed_on::text as day, location_id, template_id::text as template_id from class_closures where closed_on = any($1::date[])`, [ahead])).rows : [];
    for (const row of weekly) {
      const start = clockMinutes(row.start_time);
      if (start == null) continue;
      const end = Math.min(start + (Number(row.duration_min) || 0), 24 * 60);
      for (const day of ahead) {
        if (day <= String(row.last) || !runsOn(row, day)) continue;
        const shut = closed.some(one => one.day === day && (one.template_id ? one.template_id === row.id : one.location_id == null || one.location_id === row.location_id));
        if (!shut) out.push({ hostId: String(row.location_id), day, start, end, kind: 'class', title: String(row.title || 'Class') });
      }
    }
  }

  // 3. Published events. A private lesson is not an event. One for all schools counts at every school of its brand.
  const events = (await db.query(
    `select e.location_id, e.brand, (e.all_schools or e.location_id is null) as everywhere, e.name, ${await lessonBlockMarkKnown(db) ? 'e.blocks_lessons' : 'true'} as blocks,
            e.starts_on::text as first, coalesce(e.ends_on, e.starts_on)::text as last, e.start_time, e.end_time
       from events e
      where e.cancelled_at is null and e.published
        and (e.location_id = any($1::text[]) or ((e.all_schools or e.location_id is null) and e.brand = any($4::text[])))
        and e.instructor_id is null and e.name not ilike '%private lesson%'
        and e.starts_on <= $3::date and coalesce(e.ends_on, e.starts_on) >= $2::date`,
    [hosts, first, last, [...new Set(hosts.map(brandOf))]])).rows;
  for (const row of events) {
    const from = clockMinutes(row.start_time), to = clockMinutes(row.end_time);
    // No start: the whole day. A start with no end after it: from then to the end of the day.
    const start = from ?? 0;
    const openEnd = from != null && (to == null || to <= from);
    const end = from != null && to != null && to > from ? to : 24 * 60;
    const at = row.everywhere === true ? hosts.filter(host => brandOf(host) === String(row.brand) || host === row.location_id) : [String(row.location_id)];
    for (const day of sorted) {
      if (day < String(row.first) || day > String(row.last)) continue;
      for (const hostId of at) out.push({ hostId, day, start, end, kind: 'event', title: String(row.name || 'Event'), ...(from == null ? { allDay: true } : openEnd ? { openEnd: true } : {}), ...(row.blocks === false ? { info: true } : {}) });
    }
  }
  return out;
}

/**
 * What blocks each of these times, in the order they were given. An empty list is a free time.
 * `adding`: every other lesson time of the instructor counts, not only the taken ones.
 * `today` is only for "this weekly class still runs".
 * `held`: the caller holds row locks and read the staff schedule just before (readScheduleNow). A listing uses a copy up to a minute old.
 */
export async function findBlocks(db: Sql, times: LessonTime[], opts: { adding?: boolean; today: string; held?: boolean }): Promise<Block[][]> {
  const out: Block[][] = times.map(() => []);
  if (!times.length) return out;
  const hosts = [...new Set(times.map(time => time.hostId).filter((id): id is string => !!id))];
  const days = [...new Set(times.map(time => time.day))].sort();
  const instructors = [...new Set(times.map(time => time.instructorId).filter((id): id is string => !!id))];
  const add = (index: number, block: Block) => { out[index].push(block); };
  for (const busy of await schoolBusy(db, hosts, days, opts.today)) {
    if (busy.info) continue;
    times.forEach((time, index) => {
      if (time.hostId === busy.hostId && time.day === busy.day && overlaps(time, busy)) add(index, { kind: busy.kind, title: busy.title, start: clockText(busy.start), end: clockText(busy.end), ...(busy.allDay ? { allDay: true } : {}), ...(busy.openEnd ? { openEnd: true } : {}) });
    });
  }

  // The same instructor, at any school.
  if (instructors.length) {
    const others = (await db.query(
      `select e.id::text as id, e.instructor_id::text as instructor_id, e.name, e.location_id, e.starts_on::text as day, e.start_time, e.end_time, i.default_duration_min,
              greatest(coalesce(e.registered, 0),
                (select count(*) from event_registrations r where r.event_id = e.id and r.status = 'registered')
                + (select coalesce(sum(o.seats), 0) from event_orders o where o.event_id = e.id and o.status = 'checking')) as taken
         from events e left join private_lesson_instructors i on i.id = e.instructor_id
        where e.cancelled_at is null and e.instructor_id = any($1::uuid[]) and e.starts_on = any($2::date[])`,
      [instructors, days])).rows;
    for (const row of others) {
      const other = lessonTimeOf(row);
      if (!other) continue;
      const taken = Number(row.taken) > 0 || isReservedPrivateLesson(row.name);
      if (!opts.adding && !taken) continue;
      times.forEach((time, index) => {
        if (time.instructorId !== other.instructorId || time.id === other.id || time.day !== other.day || !overlaps(time, other)) return;
        add(index, { kind: 'lesson', title: taken ? 'Another lesson that is booked' : 'Another lesson time', start: clockText(other.start), end: clockText(other.end) });
      });
    }
    // A school the instructor turned off. The times there are kept, and come back when it is turned on again.
    const listed = new Map<string, string[]>((await db.query(
      `select id::text as id, location_ids from private_lesson_instructors where id = any($1::uuid[])`, [instructors])).rows
      .map(row => [String(row.id), Array.isArray(row.location_ids) ? row.location_ids.map(String) : []]));
    times.forEach((time, index) => {
      const at = time.instructorId ? listed.get(time.instructorId) : null;
      if (at && time.schoolId && !at.includes(time.schoolId)) add(index, { kind: 'school_off', title: time.schoolId, start: '00:00', end: '24:00', allDay: true });
    });
    // Approved time off on the staff schedule: the whole day.
    for (const off of await instructorOffDays(db, instructors, days, { held: opts.held })) {
      times.forEach((time, index) => {
        if (time.instructorId === off.instructorId && time.day === off.day) add(index, { kind: 'time_off', title: offWords(off.type), start: '00:00', end: '24:00', allDay: true });
      });
    }
  }
  return out;
}

/** The first reason in words a person can act on. */
export function blockWords(block: Block): string {
  const when = `${shortClock(block.start)} to ${shortClock(block.end)}`;
  if (block.kind === 'class') return `${block.title} is on the class schedule from ${when}.`;
  if (block.kind === 'school_off') return 'The instructor is not taking lessons at this school right now.';
  if (block.kind === 'time_off') return `The instructor has approved time off that day (${block.title}).`;
  if (block.kind === 'event' && block.allDay) return `${block.title} is at the school all day.`;
  if (block.kind === 'event' && block.openEnd) return `${block.title} is at the school from ${shortClock(block.start)} on.`;
  if (block.kind === 'event') return `${block.title} is at the school from ${when}.`;
  if (block.kind === 'lesson') return `The instructor has another lesson from ${when}.`;
  return 'This lesson has no clock time.';
}

export function shortClock(text: string): string {
  const minutes = clockMinutes(text);
  if (minutes == null) return String(text || '');
  const hours = Math.floor(minutes / 60), mins = minutes % 60;
  return `${hours % 12 || 12}:${String(mins).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`;
}

const NOTHING = 'Nothing was charged.';

/**
 * Inside the booking's own transaction, after the lesson row is locked: the switch is on, nobody has
 * the lesson, and nothing blocks it. The instructor's row is locked too, so two overlapping times of
 * one instructor cannot both be taken at the same moment. One student for each lesson, whatever the
 * row's capacity says. The caller reads the staff schedule first, before its transaction opens
 * (readScheduleNow), so time off approved a moment ago counts and no lock waits on that read.
 */
export async function assertLessonFree(client: Sql, eventId: string, today: string, opts: { moving?: boolean } = {}): Promise<void> {
  const none = opts.moving ? 'Nothing was changed.' : NOTHING;
  const on = (await client.query(`select enabled from crm_feature_flags where key = 'private_lessons_online'`)).rows[0]?.enabled === true;
  if (!on) throw new CrmError(409, 'call_school', `Call the school to book and pay for this lesson. ${none}`);
  const row = (await client.query(
    `select e.id, e.instructor_id, e.name, e.location_id, e.starts_on::text as day, e.start_time, e.end_time, e.registered, e.cancelled_at,
            (select default_duration_min from private_lesson_instructors where id = e.instructor_id) as default_duration_min
       from events e where e.id = $1`, [eventId])).rows[0];
  if (!row) throw new CrmError(404, 'not_found', 'That lesson time was not found.');
  if (row.cancelled_at) throw new CrmError(409, 'cancelled', `That lesson time was canceled. ${none}`);
  if (isReservedPrivateLesson(row.name)) throw new CrmError(409, 'reserved', `That lesson time is reserved. ${none}`);
  if (row.instructor_id) await client.query(`select 1 from private_lesson_instructors where id = $1 for update`, [row.instructor_id]);
  if (await seatsTaken(client, eventId, row.registered) > 0) {
    throw new CrmError(409, 'lesson_taken', `Someone just booked this time. Choose another one. ${none}`);
  }
  const time = lessonTimeOf(row);
  if (!time) throw new CrmError(409, 'lesson_blocked', `This time cannot be booked online. Choose another one, or call the school. ${none}`);
  const blocks = (await findBlocks(client, [time], { today, held: true }))[0];
  if (blocks.length) throw new CrmError(409, 'lesson_blocked', `This time is not open any more. Choose another one. ${none}`);
}

export const lessonDayNumber = dayNumber;
export const lessonAddDays = addDays;
