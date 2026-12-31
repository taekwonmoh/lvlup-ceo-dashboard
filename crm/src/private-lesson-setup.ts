/**
 * Setting private lessons up before families book them in the app.
 *
 * Two switches in crm_feature_flags, both off until the owner turns them on:
 *   private_lesson_setup     My lessons works for staff. Families see no change.
 *   private_lessons_online   Families book and pay in the app. On, setup is on too.
 *
 * While setup is on and booking is off, two things keep what families see as it was:
 *   1. A lesson time added on My lessons (private_lesson_desk_times) is not shown to families and
 *      cannot be booked by them, on any route. It is shown and bookable once booking is on.
 *   2. An instructor's picture, bio, rate and schools are shown to families as they were before the
 *      first change on My lessons (private_lesson_family_view). With booking on, as they are now.
 *
 * Migration 313 adds the setup switch and both tables together. A database without it has no setup:
 * the row of the switch is how this file knows, and it reads neither table until then.
 */
import type { Sql } from './query.ts';

export type LessonSwitches = {
  /** Families book and pay in the app. */
  online: boolean;
  /** My lessons works for staff: the setup switch, or booking. */
  desk: boolean;
  /** Migration 313 is in this database. */
  setupKnown: boolean;
};

export async function lessonSwitches(db: Sql): Promise<LessonSwitches> {
  try {
    const rows = (await db.query(`select key, enabled from crm_feature_flags where key in ('private_lessons_online', 'private_lesson_setup')`)).rows;
    const online = rows.some(row => row.key === 'private_lessons_online' && row.enabled === true);
    const setup = rows.find(row => row.key === 'private_lesson_setup');
    return { online, desk: online || setup?.enabled === true, setupKnown: !!setup };
  } catch (err) {
    // A database from before the switch list: everything is off, as before.
    if ((err as { code?: string })?.code === '42P01') return { online: false, desk: false, setupKnown: false };
    throw err;
  }
}

/** My lessons works for staff. */
export const lessonDeskOn = async (db: Sql): Promise<boolean> => (await lessonSwitches(db)).desk;

/**
 * Out of these lesson times (or of all of them), the ones families may not see or book right now:
 * added on My lessons, while booking in the app is off. Empty once booking is on.
 */
export async function setupOnlyTimes(db: Sql, eventIds?: string[]): Promise<Set<string>> {
  const now = await lessonSwitches(db);
  if (now.online || !now.setupKnown) return new Set();
  const rows = eventIds
    ? (await db.query(`select event_id::text as id from private_lesson_desk_times where event_id = any($1::uuid[])`, [eventIds])).rows
    : (await db.query(`select event_id::text as id from private_lesson_desk_times`)).rows;
  return new Set(rows.map(row => String(row.id)));
}

export const isSetupOnlyTime = async (db: Sql, eventId: string): Promise<boolean> => (await setupOnlyTimes(db, [eventId])).has(eventId);

export type FamilyView = { title: string | null; bio: string | null; photo_url: string | null; location_ids: string[]; default_price_cents: number | null; default_duration_min: number };

/** What families are shown of each instructor that was changed on My lessons, while booking is off. Empty once it is on. */
export async function familyViews(db: Sql): Promise<Map<string, FamilyView>> {
  const now = await lessonSwitches(db);
  if (now.online || !now.setupKnown) return new Map();
  const rows = (await db.query(
    `select instructor_id::text as id, title, bio, photo_url, location_ids, default_price_cents, default_duration_min from private_lesson_family_view`)).rows;
  return new Map(rows.map(row => [String(row.id), row as unknown as FamilyView]));
}

/**
 * Before the first change to an instructor on My lessons while booking is off: keep what families
 * see now. Once for each instructor; a later change leaves the kept row alone.
 */
export async function keepFamilyView(client: Sql, instructorId: string): Promise<void> {
  const now = await lessonSwitches(client);
  if (now.online || !now.setupKnown) return;
  await client.query(
    `insert into private_lesson_family_view (instructor_id, title, bio, photo_url, location_ids, default_price_cents, default_duration_min)
     select id, title, bio, photo_url, location_ids, default_price_cents, default_duration_min from private_lesson_instructors where id = $1
     on conflict (instructor_id) do nothing`, [instructorId]);
}

/** A time that was just added on My lessons. */
export async function markDeskTimes(client: Sql, eventIds: string[], by: string): Promise<void> {
  if (!eventIds.length || !(await lessonSwitches(client)).setupKnown) return;
  await client.query(
    `insert into private_lesson_desk_times (event_id, added_by) select unnest($1::uuid[]), $2 on conflict (event_id) do nothing`, [eventIds, by]);
}
