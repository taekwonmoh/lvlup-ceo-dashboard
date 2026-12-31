/**
 * The staff schedule, read for private lessons. Switch: crm_feature_flags.private_lessons_online, off.
 *
 * Time off and shifts are entered once, on the staff schedule pages. They live in the Realtime Database
 * under ceo/timeclock. This file only reads them, with GET, and never writes there.
 *
 *   - ceo/timeclock is readable without a login, because the clock kiosk is not signed in
 *     (build-db-rules.py in the website repo). So the Worker needs no key and no new variable.
 *   - Only three fixed places are read: timeoff, staff, and one person's posted shifts of one week.
 *     PINs, punches and pay are never asked for.
 *   - Outside the Worker (tests, scripts) nothing is read unless a test hands in its own reader.
 *
 * Approved time off (paid or unpaid, whole days, every day from start to end) blocks that
 * instructor's lesson times. Pending and denied requests block nothing. Shifts block nothing: the
 * instructor's page shows them beside the lessons and that is all.
 *
 * Who an instructor is on the staff schedule, in this order, and never by name:
 *   1. the clock record a manager picked for the instructor (private_lesson_instructors.clock_staff_id),
 *   2. the clock record stored on the instructor's staff login (staff_users.clock_staff_id),
 *   3. the one clock record with the same email as the instructor's staff login.
 * Anyone else is "not connected": no time off is applied, and the staff page says so.
 *
 * When the schedule cannot be read, the last copy that was read is used (private_lesson_schedule_copy).
 * So somebody known to be off stays blocked and nobody else's lessons come down. Time off approved
 * while it cannot be read is not known; the staff page says since when. If it has never been read,
 * no time off is applied and the staff page says that too.
 */
import type { Sql } from './query.ts';

export const SCHEDULE_HOST = 'lvlup-members-app-default-rtdb.firebaseio.com';
const ROOT = '/ceo/timeclock/';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const KEY = /^[A-Za-z0-9_-]{1,80}$/;
/** A listing uses a copy this fresh. Adding, booking and moving always read again. */
const FRESH_MS = 60_000;
const HELD_MS = 30_000;
const WAIT_MS = 4000;

export type ScheduleReader = (path: string) => Promise<unknown>;
export type OffRow = { empId: string; start: string; end: string; type: 'pto' | 'unpaid' };
export type ClockPerson = { id: string; name: string; email: string; loc: string };
export type Shift = { day: string; start: string; end: string; loc: string; role: string };
export type ScheduleCopy = {
  off: OffRow[];
  staff: ClockPerson[];
  /** When it was last read, or null for never. */
  readAt: string | null;
  /** Since when it cannot be read, or null when the last try worked. */
  failedAt: string | null;
};
export type ClockLink = { id: string | null; how: 'picked' | 'login' | 'email' | 'none' | 'many' };

let handed: ScheduleReader | null | undefined;

/** Tests hand in their own reader, or null for "cannot be reached". `undefined` puts the usual one back. */
export function setScheduleReader(reader: ScheduleReader | null | undefined): void { handed = reader; }

async function live(path: string): Promise<unknown> {
  const response = await fetch(`https://${SCHEDULE_HOST}${ROOT}${path}.json`, { method: 'GET', signal: AbortSignal.timeout(WAIT_MS) });
  if (!response.ok) throw new Error('schedule_read_failed');
  return response.json();
}

function reader(): ScheduleReader | null {
  if (handed !== undefined) return handed;
  // Only the Worker itself reads the real schedule. A test or a script on a laptop never does.
  const agent = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent;
  return agent === 'Cloudflare-Workers' ? live : null;
}

const low = (value: unknown) => String(value ?? '').trim().toLowerCase();
const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
const realDay = (day: string) => DAY.test(day) && !Number.isNaN(Date.parse(day + 'T12:00:00Z'));

/** ceo/timeclock/timeoff as the approved rows only. The same reading as the schedule pages: every day from start to end. */
export function approvedOff(value: unknown): OffRow[] {
  const out: OffRow[] = [];
  for (const raw of Object.values(record(value))) {
    const row = record(raw);
    const start = String(row.start ?? '');
    const end = String(row.end || row.start || '');
    if (row.status !== 'approved' || !KEY.test(String(row.empId ?? '')) || !realDay(start) || !realDay(end) || end < start) continue;
    out.push({ empId: String(row.empId), start, end, type: row.type === 'pto' ? 'pto' : 'unpaid' });
  }
  return out;
}

/** ceo/timeclock/staff as id, name, email and home school. Nothing else of the record is kept. */
export function clockPeople(value: unknown): ClockPerson[] {
  return Object.entries(record(value)).filter(([id]) => KEY.test(id)).map(([id, raw]) => {
    const row = record(raw);
    return { id, name: String(row.name ?? '').slice(0, 80), email: low(row.email).slice(0, 200), loc: String(row.loc ?? '').slice(0, 20) };
  });
}

function copyOf(row: Record<string, unknown> | undefined): ScheduleCopy {
  const when = (value: unknown) => (value == null ? null : new Date(value as string).toISOString());
  return {
    off: Array.isArray(row?.time_off) ? row!.time_off as OffRow[] : [],
    staff: Array.isArray(row?.staff) ? row!.staff as ClockPerson[] : [],
    readAt: when(row?.read_at), failedAt: when(row?.failed_at),
  };
}

/**
 * Approved time off and who is on the clock.
 *   fresh   read the schedule now. Used just before adding, booking or moving, outside any transaction.
 *   held    inside a transaction that holds row locks: the copy that was read a moment ago. It only
 *           reads again when nobody did that in the last half minute, so locks do not wait on the network.
 *   neither a listing: a copy up to a minute old.
 * A read that fails gives the last copy back, with `failedAt` set, and is not tried again for that long.
 */
export async function scheduleCopy(db: Sql, opts: { fresh?: boolean; held?: boolean; now?: Date } = {}): Promise<ScheduleCopy> {
  const now = opts.now || new Date();
  const row = (await db.query(`select time_off, staff, read_at, failed_at, tried_at from private_lesson_schedule_copy where id`)).rows[0];
  const kept = copyOf(row);
  const since = (value: unknown) => { const ms = value == null ? NaN : now.getTime() - new Date(value as string).getTime(); return ms >= 0 ? ms : Infinity; };
  const tried = Math.min(since(row?.read_at), since(row?.tried_at));
  if (!opts.fresh && tried < (opts.held ? HELD_MS : FRESH_MS)) return kept;
  const read = reader();
  let got: { off: OffRow[]; staff: ClockPerson[] } | null = null;
  if (read) {
    try {
      const [off, staff] = await Promise.all([read('timeoff'), read('staff')]);
      got = { off: approvedOff(off), staff: clockPeople(staff) };
    } catch { got = null; }
  }
  const at = now.toISOString();
  if (!got) {
    const failedAt = kept.failedAt || at;
    await db.query(
      `insert into private_lesson_schedule_copy (id, failed_at, tried_at) values (true, $1, $2)
       on conflict (id) do update set failed_at = excluded.failed_at, tried_at = excluded.tried_at`, [failedAt, at]);
    return { ...kept, failedAt };
  }
  await db.query(
    `insert into private_lesson_schedule_copy (id, time_off, staff, read_at, tried_at, failed_at) values (true, $1::jsonb, $2::jsonb, $3, $3, null)
     on conflict (id) do update set time_off = excluded.time_off, staff = excluded.staff, read_at = excluded.read_at, tried_at = excluded.tried_at, failed_at = null`,
    [JSON.stringify(got.off), JSON.stringify(got.staff), at]);
  return { ...got, readAt: at, failedAt: null };
}

/**
 * Read the schedule now, before a transaction that adds, books or moves a lesson opens. Inside it the
 * copy this leaves is used (`held`), so no row lock waits on the network.
 */
export async function readScheduleNow(db: Sql, now?: Date): Promise<ScheduleCopy> {
  return scheduleCopy(db, { fresh: true, now });
}

/** The clock record of an instructor. Never by name. */
export function clockLink(who: { picked?: unknown; login?: unknown; email?: unknown }, staff: ClockPerson[]): ClockLink {
  if (KEY.test(String(who.picked ?? ''))) return { id: String(who.picked), how: 'picked' };
  if (KEY.test(String(who.login ?? ''))) return { id: String(who.login), how: 'login' };
  const email = low(who.email);
  const same = email ? staff.filter(one => one.email === email) : [];
  return same.length === 1 ? { id: same[0].id, how: 'email' } : { id: null, how: same.length > 1 ? 'many' : 'none' };
}

export async function clockLinks(db: Sql, instructorIds: string[], staff: ClockPerson[]): Promise<Map<string, ClockLink>> {
  const out = new Map<string, ClockLink>();
  if (!instructorIds.length) return out;
  const rows = (await db.query(
    `select i.id::text as id, i.clock_staff_id as picked, u.clock_staff_id as login, u.email
       from private_lesson_instructors i left join staff_users u on u.id = i.staff_user_id and u.active
      where i.id = any($1::uuid[])`, [instructorIds])).rows;
  for (const row of rows) out.set(String(row.id), clockLink(row, staff));
  return out;
}

export type OffDay = { instructorId: string; day: string; type: 'pto' | 'unpaid' | 'both' };

/** The days, out of these, that each instructor has approved time off. */
export async function instructorOffDays(db: Sql, instructorIds: string[], days: string[], opts: { fresh?: boolean; held?: boolean; now?: Date } = {}): Promise<OffDay[]> {
  if (!instructorIds.length || !days.length) return [];
  const copy = await scheduleCopy(db, opts);
  if (!copy.off.length) return [];
  const links = await clockLinks(db, instructorIds, copy.staff);
  const out: OffDay[] = [];
  for (const [instructorId, link] of links) {
    if (!link.id) continue;
    const mine = copy.off.filter(row => row.empId === link.id);
    for (const day of days) {
      const hits = mine.filter(row => day >= row.start && day <= row.end);
      if (!hits.length) continue;
      const paid = hits.some(row => row.type === 'pto'), unpaid = hits.some(row => row.type !== 'pto');
      out.push({ instructorId, day, type: paid && unpaid ? 'both' : paid ? 'pto' : 'unpaid' });
    }
  }
  return out;
}

export const offWords = (type: OffDay['type']) => (type === 'pto' ? 'PTO' : type === 'unpaid' ? 'Unpaid' : 'Time off');

/**
 * What staff see of one person's week: the posted schedule only, never the plan. For the page, not
 * for any rule. Null when it cannot be read.
 */
export async function postedShifts(clockId: string, days: string[]): Promise<Shift[] | null> {
  const read = reader();
  if (!read || !KEY.test(clockId) || !days.every(realDay)) return null;
  const monday = (day: string) => {
    const date = new Date(day + 'T12:00:00Z');
    return new Date(date.getTime() - ((date.getUTCDay() + 6) % 7) * 86400000).toISOString().slice(0, 10);
  };
  const out: Shift[] = [];
  try {
    for (const week of [...new Set(days.map(monday))]) {
      // A list of "day|start|end|school|role". The database gives a list back as a list or as numbered keys.
      const list = await read(`schedulePublished/${week}/snap/${clockId}`);
      for (const text of Array.isArray(list) ? list : Object.values(record(list))) {
        const at = String(text ?? '').split('|');
        if (days.includes(at[0])) out.push({ day: at[0], start: at[1] || '', end: at[2] || '', loc: at[3] || '', role: (at[4] || '').slice(0, 60) });
      }
    }
  } catch { return null; }
  return out.sort((a, b) => a.day.localeCompare(b.day) || a.start.localeCompare(b.start));
}
