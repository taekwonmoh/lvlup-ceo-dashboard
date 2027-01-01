/**
 * An instructor's own private lessons in the staff CRM: their bio, picture and rate, and the lesson
 * times they add and take off. Switches: private_lesson_setup (staff set up, families see no change) or
 * private_lessons_online (families book in the app). Both off until the owner turns them on.
 *
 *   GET    /v1/private-lessons/desk?instructorId=&from=YYYY-MM-DD     the page: one instructor, one week, and what is blocked
 *   PATCH  /v1/private-lessons/desk/instructors/:id                    { title, bio, defaultPriceCents, defaultDurationMin }
 *   PUT    /v1/private-lessons/desk/instructors/:id/photo              the raw bytes of one picture
 *   DELETE /v1/private-lessons/desk/instructors/:id/photo
 *   POST   /v1/private-lessons/desk/slots                              { instructorId, locationId, day, startTime, durationMin, weeks }
 *   POST   /v1/private-lessons/desk/slots/:id/remove                   { booked: true } when a family already has it
 *   PUT    /v1/private-lessons/desk/settings                           { refundHours, moveDays }   owner
 *   GET    /v1/public/private-lessons/photos/:id                       the picture, for the families' app. No sign-in.
 *
 * Who an instructor is: the instructor record whose staff_user_id is the staff login with the email
 * Google verified for this sign-in. Never the name. An owner, or a manager of every school the
 * instructor teaches at, links the two on the Private Lessons page and may edit any of this.
 * An instructor edits only their own record and only these fields: not their name, their schools,
 * their link, or whether they are listed.
 *
 * The switch is turned on in the database, like the other switches. While it is off, GET answers
 * { on: false } and every write is refused, so nothing is different from before. Nothing here charges, refunds, or sends.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { clockLinks, instructorOffDays, offWords, postedShifts, readScheduleNow, scheduleCopy } from './private-lesson-schedule.ts';
import { CrmError } from './errors.ts';
import { normalizeMime, processImage } from './photo-bytes.ts';
import {
  blockWords, clockMinutes, clockText, findBlocks, lessonAddDays, lessonTimeOf, schoolBusy, shortClock, type Block, type LessonTime,
} from './private-lesson-conflicts.ts';
import { lessonRuleWords, lessonSettings, lessonStart } from './private-lesson-rules.ts';
import { isSetupOnlyTime, keepFamilyView, lessonDeskOn, lessonSwitches, markDeskTimes } from './private-lesson-setup.ts';
import { addPaymentTask } from './payment-tasks.ts';
import { isReservedPrivateLesson } from './private-lessons.ts';
import { assertUuid, isUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { isOwnerActor } from './staff-access.ts';

export const LESSON_PHOTO_MAX = 2 * 1024 * 1024;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAYS_AHEAD = 180;
const MAX_WEEKS = 12;
const EARLIEST = 5 * 60, LATEST = 22 * 60;
const SCHOOLS = new Set(['waunakee', 'eastmad', 'verona', 'deforest']);

type Instructor = {
  id: string; displayName: string; title: string | null; bio: string | null; photoUrl: string | null; locationIds: string[];
  defaultPriceCents: number | null; defaultDurationMin: number; active: boolean; staffUserId: string | null; hasUpload: boolean;
};

const COLUMNS = `i.id::text as id, i.display_name, i.title, i.bio, i.photo_url, i.location_ids, i.default_price_cents, i.default_duration_min, i.active,
  i.staff_user_id::text as staff_user_id, exists (select 1 from private_lesson_photos p where p.instructor_id = i.id) as has_upload`;

function instructorOf(row: Record<string, any>): Instructor {
  return {
    id: String(row.id), displayName: String(row.display_name || ''), title: row.title || null, bio: row.bio || null, photoUrl: row.photo_url || null,
    locationIds: Array.isArray(row.location_ids) ? row.location_ids.map(String) : [],
    defaultPriceCents: row.default_price_cents == null ? null : Number(row.default_price_cents), defaultDurationMin: Number(row.default_duration_min) || 30,
    active: row.active !== false, staffUserId: row.staff_user_id || null, hasUpload: row.has_upload === true,
  };
}

function staffOnly(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if ((actor.role !== 'admin' && actor.role !== 'staff') || actor.viewAs) throw new CrmError(403, 'forbidden', 'Staff only.');
  return actor;
}

/** An owner, or a manager at every school the instructor teaches at. The same rule as the instructor listing. */
export function managesInstructor(actor: Actor, locationIds: string[]): boolean {
  if (isOwnerActor(actor)) return true;
  const role = platformRoleOf(actor);
  if (role !== 'school_lead' && role !== 'ops') return false;
  return locationIds.length > 0 && locationIds.every(id => canSeeLocation(actor, id));
}

/**
 * The instructor record of whoever is signed in, or null. Joined on the staff login's own row, by the
 * email Google verified. A login that is turned off, or an email that was not verified, is nobody.
 */
export async function ownInstructor(db: Sql, actor: Actor): Promise<Instructor | null> {
  if (actor.emailVerified !== true || !actor.email) return null;
  const rows = (await db.query(
    `select ${COLUMNS} from private_lesson_instructors i join staff_users s on s.id = i.staff_user_id
      where s.active and lower(btrim(s.email)) = lower(btrim($1)) order by i.sort_order, i.display_name`, [actor.email])).rows;
  // Two records on one login would make "my own" a guess.
  return rows.length === 1 ? instructorOf(rows[0]) : null;
}

async function loadInstructor(db: Sql, id: string, lock = false): Promise<Instructor> {
  const row = (await db.query(`select ${COLUMNS} from private_lesson_instructors i where i.id = $1${lock ? ' for update of i' : ''}`, [assertUuid(id)])).rows[0];
  if (!row) throw new CrmError(404, 'not_found', 'Instructor not found.');
  return instructorOf(row);
}

/** Throws unless this login is that instructor, or manages them. */
async function assertMayEdit(db: Sql, actor: Actor, instructor: Instructor): Promise<'own' | 'manager'> {
  if (managesInstructor(actor, instructor.locationIds)) return 'manager';
  const mine = await ownInstructor(db, actor);
  if (mine && mine.id === instructor.id) return 'own';
  throw new CrmError(403, 'forbidden', 'You can only change your own private lessons.');
}

async function assertOn(db: Sql): Promise<void> {
  if (!(await lessonDeskOn(db))) throw new CrmError(409, 'lessons_off', 'Setting up private lessons is turned off. Nothing was changed.');
}

const mondayOf = (day: string) => {
  const date = new Date(day + 'T12:00:00Z');
  return lessonAddDays(day, -((date.getUTCDay() + 6) % 7));
};

type LessonRow = {
  id: string; instructorId: string | null; day: string; startTime: string | null; endTime: string | null; timeWords: string;
  locationId: string | null; hostLocationId: string | null; priceCents: number | null; state: 'open' | 'booked' | 'reserved';
  student: string | null; blocks: string[]; past: boolean;
};

const LESSONS = `select e.id::text as id, e.instructor_id::text as instructor_id, e.name, e.location_id, e.starts_on::text as day, e.start_time, e.end_time,
    coalesce(e.member_price_cents, e.price_cents, i.default_price_cents) as price_cents, i.default_duration_min, e.registered,
    (select count(*) from event_orders o where o.event_id = e.id and o.status = 'checking') as checking,
    (select btrim(concat_ws(' ', m.first_name, left(coalesce(m.last_name, ''), 1)))
       from event_registrations r join members m on m.id = r.member_id where r.event_id = e.id and r.status = 'registered' order by r.id limit 1) as student,
    (select count(*) from event_registrations r where r.event_id = e.id and r.status = 'registered') as signed_up
  from events e join private_lesson_instructors i on i.id = e.instructor_id
 where e.cancelled_at is null`;

async function lessonRows(db: Sql, where: string, values: unknown[], now: Date): Promise<LessonRow[]> {
  const rows = (await db.query(`${LESSONS} and ${where} order by e.starts_on, e.start_time, e.id`, values)).rows;
  const times = rows.map(row => lessonTimeOf(row));
  const known = times.flatMap((time, index) => (time ? [{ time, index }] : []));
  const found = await findBlocks(db, known.map(one => one.time), { today: chicagoToday(now) });
  const blocks = new Map<number, Block[]>(known.map((one, at) => [one.index, found[at]]));
  return rows.map((row, index) => {
    const time = times[index];
    const taken = Number(row.signed_up) > 0 || Number(row.checking) > 0 || Number(row.registered) > 0;
    return {
      id: String(row.id), instructorId: row.instructor_id || null, day: String(row.day || ''),
      startTime: time ? clockText(time.start) : null, endTime: time ? clockText(time.end) : null,
      timeWords: time ? `${shortClock(clockText(time.start))} to ${shortClock(clockText(time.end))}` : 'No time set',
      locationId: row.location_id || null, hostLocationId: time?.hostId ?? row.location_id ?? null,
      priceCents: row.price_cents == null ? null : Number(row.price_cents),
      state: taken ? 'booked' : isReservedPrivateLesson(row.name) ? 'reserved' : 'open',
      student: row.student || (isReservedPrivateLesson(row.name) ? String(row.name).replace(/^.*reserved for\s*/i, '').replace(/[()]/g, '').trim() || null : null),
      blocks: time ? (blocks.get(index) || []).map(blockWords) : ['This lesson has no clock time, so families cannot book it in the app.'],
      past: !!time && lessonStart(time).getTime() <= now.getTime(),
    };
  });
}

async function deskView(pool: SqlPool, actor: Actor, search: URLSearchParams, now: Date) {
  const switches = await lessonSwitches(pool);
  const on = switches.desk;
  const owner = isOwnerActor(actor);
  if (!on) return { on: false, charges: false };
  const mine = await ownInstructor(pool, actor);
  const all = (await pool.query(`select ${COLUMNS} from private_lesson_instructors i order by i.sort_order, i.display_name`)).rows.map(instructorOf);
  const managed = all.filter(one => managesInstructor(actor, one.locationIds));
  const mayOpen = [...(mine ? [mine] : []), ...managed.filter(one => one.id !== mine?.id)];
  const asked = search.get('instructorId') || '';
  const instructor = mayOpen.find(one => one.id === asked) || mayOpen[0] || null;
  const settings = await lessonSettings(pool);
  const today = chicagoToday(now);
  const typed = search.get('from') || '';
  const from = mondayOf(DAY.test(typed) ? typed : today);
  const days = Array.from({ length: 7 }, (_, n) => lessonAddDays(from, n));
  const base = {
    on: true,
    // False: staff are setting lessons up, and families do not see the new times or the new profile yet.
    booking: switches.online,
    canSetRule: owner, canManage: managed.length > 0, today, from, days, ...settings, rule: lessonRuleWords(settings),
    // Why this login has no page of its own, in words for the person reading it.
    link: mine ? 'linked' : actor.emailVerified !== true ? 'email_not_verified' : 'not_linked',
    instructors: mayOpen.map(one => ({ id: one.id, displayName: one.displayName, own: one.id === mine?.id, active: one.active })),
    charges: false,
  };
  if (!instructor) return { ...base, instructor: null, lessons: [], busy: [], blocked: [] };
  const lessons = await lessonRows(pool, `e.instructor_id = $1 and e.starts_on between $2::date and $3::date`, [instructor.id, from, days[6]], now);
  const busy = await schoolBusy(pool, instructor.locationIds, days, today);
  const addedHere = switches.setupKnown && lessons.length
    ? new Set((await pool.query(`select event_id::text as id from private_lesson_desk_times where event_id = any($1::uuid[])`, [lessons.map(row => row.id)])).rows.map(row => String(row.id)))
    : new Set<string>();
  const manage = managesInstructor(actor, instructor.locationIds);
  // The staff schedule: approved time off blocks the day; shifts are only shown.
  const copy = await scheduleCopy(pool, { now });
  const link = (await clockLinks(pool, [instructor.id], copy.staff)).get(instructor.id) || { id: null, how: 'none' as const };
  const off = link.id ? await instructorOffDays(pool, [instructor.id], days, { now }) : [];
  const shifts = link.id ? await postedShifts(link.id, days) : [];
  const person = copy.staff.find(one => one.id === link.id);
  // Everything from today on that the rule blocks, for every instructor this login may open. Booked ones first.
  const blocked = (await lessonRows(pool, `e.instructor_id = any($1::uuid[]) and e.starts_on >= $2::date`, [mayOpen.map(one => one.id), today], now))
    .filter(row => row.blocks.length && !row.past)
    .sort((a, b) => Number(b.state === 'booked') - Number(a.state === 'booked'))
    .map(row => ({ ...row, instructorName: mayOpen.find(one => one.id === row.instructorId)?.displayName || '' }));
  return {
    ...base,
    instructor: { ...instructor, own: instructor.id === mine?.id, manage },
    // added: put there on My lessons. While booking is off only those are taken off from this page.
    lessons: lessons.map(row => ({ ...row, added: addedHere.has(row.id) })),
    busy: busy.map(one => ({
      ...(one.info ? { info: true } : {}), locationId: one.hostId, day: one.day, startTime: clockText(one.start), endTime: one.end >= 24 * 60 ? null : clockText(one.end), kind: one.kind, title: one.title,
      allDay: one.allDay === true, openEnd: one.openEnd === true,
    })),
    blocked,
    schedule: {
      // picked: a manager chose the clock record. login, email: found from the staff login. none, many: not connected.
      linked: link.how, clockId: link.id, clockName: person?.name || null,
      readAt: copy.readAt, failedAt: copy.failedAt,
      off: off.map(one => ({ day: one.day, words: offWords(one.type) })),
      // Null: the shifts could not be read just now. They never block anything.
      shifts: shifts && shifts.map(one => ({ day: one.day, startTime: one.start, endTime: one.end, locationId: one.loc, role: one.role })),
      // Only a manager chooses who the instructor is on the staff schedule.
      people: manage ? copy.staff.map(one => ({ id: one.id, name: one.name, locationId: one.loc })).sort((a, b) => a.name.localeCompare(b.name)) : [],
    },
  };
}

function text(value: unknown, max: number, label: string): string | null {
  const words = String(value ?? '').trim();
  if (!words) return null;
  if (words.length > max) throw new CrmError(400, 'too_long', `${label} is too long. Keep it under ${max} letters.`);
  // Families read this. A phone number or an email address does not belong on it.
  if (/@/.test(words) || /\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/.test(words)) throw new CrmError(400, 'no_contact', `Leave phone numbers and email addresses out of the ${label.toLowerCase()}.`);
  return words;
}

async function saveProfile(pool: SqlPool, actor: Actor, id: string, body: Record<string, unknown>) {
  return withTx(pool, async client => {
    await assertOn(client);
    const instructor = await loadInstructor(client, id, true);
    const as = await assertMayEdit(client, actor, instructor);
    const next = { title: instructor.title, bio: instructor.bio, price: instructor.defaultPriceCents, length: instructor.defaultDurationMin };
    if (body.title !== undefined) next.title = text(body.title, 80, 'Title');
    if (body.bio !== undefined) next.bio = text(body.bio, 2000, 'Bio');
    if (body.defaultPriceCents !== undefined) {
      const cents = body.defaultPriceCents === null || body.defaultPriceCents === '' ? null : Number(body.defaultPriceCents);
      if (cents != null && (!Number.isInteger(cents) || cents < 0 || cents > 100000)) throw new CrmError(400, 'bad_price', 'Enter a rate from $0 to $1,000.');
      next.price = cents;
    }
    // The schools the instructor takes lessons at. Times at a school that is turned off are kept and only hidden.
    let schools = instructor.locationIds;
    if (body.locationIds !== undefined) {
      const asked = Array.isArray(body.locationIds) ? [...new Set(body.locationIds.map(String))] : [];
      if (asked.some(school => !SCHOOLS.has(school))) throw new CrmError(400, 'bad_location', 'Choose from Waunakee, East Madison, DeForest and Verona.');
      if (!asked.length) throw new CrmError(400, 'no_school', 'Keep at least one school. Nothing was changed.');
      // A school lead adds only a school of their own. The instructor, and an owner, choose any of the four.
      const added = asked.filter(school => !instructor.locationIds.includes(school));
      if (as === 'manager' && !isOwnerActor(actor) && added.some(school => !canSeeLocation(actor, school))) {
        throw new CrmError(403, 'forbidden', 'You can only add a school that is on your login.');
      }
      schools = [...SCHOOLS].filter(school => asked.includes(school));
    }
    if (body.defaultDurationMin !== undefined) {
      const mins = Number(body.defaultDurationMin);
      if (!Number.isInteger(mins) || mins < 15 || mins > 180 || mins % 5) throw new CrmError(400, 'bad_duration', 'A lesson is 15 to 180 minutes, in steps of 5.');
      next.length = mins;
    }
    // Setting up, with booking off: families keep seeing what they saw before this first change.
    await keepFamilyView(client, instructor.id);
    await client.query(
      `update private_lesson_instructors set title = $2, bio = $3, default_price_cents = $4, default_duration_min = $5, location_ids = $6, updated_at = now() where id = $1`,
      [instructor.id, next.title, next.bio, next.price, next.length, schools]);
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, detail) values ($1, 'private_lesson_profile_changed', 'private_lesson_instructor', $2, $3::jsonb)`,
      [actor.email, instructor.id, JSON.stringify({ as, rateFrom: instructor.defaultPriceCents, rateTo: next.price, lengthFrom: instructor.defaultDurationMin, lengthTo: next.length, schoolsFrom: instructor.locationIds, schoolsTo: schools })]);
    return { saved: true };
  });
}

/** A manager says who the instructor is on the staff schedule, or takes that back. Nothing is written to the schedule. */
async function saveClock(pool: SqlPool, actor: Actor, id: string, body: Record<string, unknown>, now: Date) {
  const picked = body.clockStaffId == null || body.clockStaffId === '' ? null : String(body.clockStaffId);
  const people = picked && await lessonDeskOn(pool) ? (await readScheduleNow(pool, now)).staff : [];
  return withTx(pool, async client => {
    await assertOn(client);
    const instructor = await loadInstructor(client, id, true);
    if (!managesInstructor(actor, instructor.locationIds)) throw new CrmError(403, 'forbidden', 'Only an owner or the school lead chooses this.');
    if (picked && !people.some(one => one.id === picked)) throw new CrmError(400, 'not_on_schedule', 'That person is not on the staff schedule. Nothing was changed.');
    await client.query(`update private_lesson_instructors set clock_staff_id = $2, updated_at = now() where id = $1`, [instructor.id, picked]);
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, detail) values ($1, 'private_lesson_clock_linked', 'private_lesson_instructor', $2, $3::jsonb)`,
      [actor.email, instructor.id, JSON.stringify({ clockStaffId: picked })]);
    return { saved: true };
  });
}

async function savePhoto(pool: SqlPool, actor: Actor, id: string, input: { rawBody?: Uint8Array; contentType?: string; origin: string }) {
  const mime = normalizeMime(String(input.contentType || ''));
  if (!mime || mime === 'image/heic' || mime === 'image/heif') throw new CrmError(400, 'bad_type', 'Use a JPEG, PNG, or WebP picture.');
  const tooLarge = () => new CrmError(400, 'too_large', 'Keep the picture under 2 MB.');
  const bytes = Buffer.from(input.rawBody || []);
  if (!bytes.length || bytes.length > LESSON_PHOTO_MAX) throw tooLarge();
  // Takes out where the picture was taken and the rest of the camera's notes. A file that is not a picture is refused.
  const clean = processImage(bytes, mime);
  if (!clean.ok) throw new CrmError(400, clean.code, clean.message);
  if (clean.bytes.length > LESSON_PHOTO_MAX) throw tooLarge();
  if (clean.contentType === 'image/heic') throw new CrmError(400, 'bad_type', 'Use a JPEG, PNG, or WebP picture.');
  return withTx(pool, async client => {
    await assertOn(client);
    const instructor = await loadInstructor(client, id, true);
    const as = await assertMayEdit(client, actor, instructor);
    const saved = (await client.query(
      `insert into private_lesson_photos (instructor_id, content_type, bytes, byte_size, width, height, updated_by) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (instructor_id) do update set content_type = excluded.content_type, bytes = excluded.bytes, byte_size = excluded.byte_size,
         width = excluded.width, height = excluded.height, version = private_lesson_photos.version + 1, updated_by = excluded.updated_by, updated_at = now()
       returning version`,
      [instructor.id, clean.contentType, clean.bytes, clean.bytes.length, clean.width, clean.height, actor.email || ''])).rows[0];
    const photoUrl = `${input.origin}/v1/public/private-lessons/photos/${instructor.id}?v=${saved.version}`;
    await keepFamilyView(client, instructor.id);
    await client.query(`update private_lesson_instructors set photo_url = $2, updated_at = now() where id = $1`, [instructor.id, photoUrl]);
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, detail) values ($1, 'private_lesson_photo_changed', 'private_lesson_instructor', $2, $3::jsonb)`,
      [actor.email, instructor.id, JSON.stringify({ as, bytes: clean.bytes.length })]);
    return { saved: true, photoUrl };
  });
}

async function removePhoto(pool: SqlPool, actor: Actor, id: string) {
  return withTx(pool, async client => {
    await assertOn(client);
    const instructor = await loadInstructor(client, id, true);
    const as = await assertMayEdit(client, actor, instructor);
    await keepFamilyView(client, instructor.id);
    const gone = await client.query(`delete from private_lesson_photos where instructor_id = $1`, [instructor.id]);
    // A picture a manager typed an address for is theirs to change on the Private Lessons page.
    if (gone.rowCount) await client.query(`update private_lesson_instructors set photo_url = null, updated_at = now() where id = $1`, [instructor.id]);
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, detail) values ($1, 'private_lesson_photo_removed', 'private_lesson_instructor', $2, $3::jsonb)`,
      [actor.email, instructor.id, JSON.stringify({ as })]);
    return { saved: true, photoUrl: gone.rowCount ? null : instructor.photoUrl };
  });
}

const SCHOOL_NAMES: Record<string, string> = { waunakee: 'Waunakee', eastmad: 'East Madison', verona: 'Verona', deforest: 'DeForest' };
const dayWords = (day: string) => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

async function addSlots(pool: SqlPool, actor: Actor, body: Record<string, unknown>, now: Date) {
  const day = String(body.day ?? '');
  const start = clockMinutes(body.startTime);
  const locationId = String(body.locationId ?? '');
  const weeks = body.weeks == null || body.weeks === '' ? 1 : Number(body.weeks);
  if (!DAY.test(day) || Number.isNaN(Date.parse(day + 'T12:00:00Z'))) throw new CrmError(400, 'bad_day', 'Choose a day.');
  if (start == null) throw new CrmError(400, 'bad_time', 'Choose a start time.');
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > MAX_WEEKS) throw new CrmError(400, 'bad_weeks', `Repeat for 1 to ${MAX_WEEKS} weeks.`);
  if (!SCHOOLS.has(locationId)) throw new CrmError(400, 'bad_location', 'Choose a LVLUP school.');
  // Time off approved a moment ago counts. Read before the locks are taken.
  if (await lessonDeskOn(pool)) await readScheduleNow(pool, now);
  return withTx(pool, async client => {
    await assertOn(client);
    // Locked, so two tabs cannot add the same time twice.
    const instructor = await loadInstructor(client, String(body.instructorId ?? ''), true);
    const as = await assertMayEdit(client, actor, instructor);
    if (!instructor.active) throw new CrmError(409, 'not_listed', 'This instructor is not listed for private lessons. A manager can turn the listing on.');
    if (!instructor.locationIds.includes(locationId)) throw new CrmError(403, 'wrong_school', `${instructor.displayName} is not taking lessons at ${SCHOOL_NAMES[locationId]}. Turn the school on first.`);
    const length = body.durationMin == null || body.durationMin === '' ? instructor.defaultDurationMin : Number(body.durationMin);
    if (!Number.isInteger(length) || length < 15 || length > 180 || length % 5) throw new CrmError(400, 'bad_duration', 'A lesson is 15 to 180 minutes, in steps of 5.');
    if (start < EARLIEST || start + length > LATEST) throw new CrmError(400, 'bad_time', 'Lessons are between 5:00 AM and 10:00 PM.');
    if (instructor.defaultPriceCents == null) throw new CrmError(409, 'no_rate', 'Set your rate first. Families see it before they book.');
    const today = chicagoToday(now);
    const times: LessonTime[] = Array.from({ length: weeks }, (_, n) => ({ id: null, instructorId: instructor.id, hostId: locationId, day: lessonAddDays(day, n * 7), start, end: start + length }));
    if (lessonStart(times[0]).getTime() <= now.getTime()) throw new CrmError(400, 'bad_day', 'That time has passed. Choose a later one.');
    if (times[0].day > lessonAddDays(today, DAYS_AHEAD)) throw new CrmError(400, 'bad_day', `Add lessons up to ${DAYS_AHEAD} days ahead.`);
    const blocks = await findBlocks(client, times, { adding: true, today, held: true });
    const added: Array<{ id: string; day: string }> = [];
    const skipped: Array<{ day: string; why: string }> = [];
    for (const [index, time] of times.entries()) {
      if (blocks[index].length) { skipped.push({ day: time.day, why: blockWords(blocks[index][0]) }); continue; }
      if (time.day > lessonAddDays(today, DAYS_AHEAD)) { skipped.push({ day: time.day, why: `It is more than ${DAYS_AHEAD} days ahead.` }); continue; }
      const row = (await client.query(
        `insert into events (location_id, name, event_type, brand, starts_on, ends_on, start_time, end_time, capacity, registered, published, instructor_id)
         values ($1, $2, 'other', 'lvlup', $3::date, $3::date, $4, $5, 1, 0, false, $6) returning id::text as id`,
        [locationId, `Private Lesson with ${instructor.displayName}`, time.day, clockText(time.start), clockText(time.end), instructor.id])).rows[0];
      added.push({ id: String(row.id), day: time.day });
    }
    // Families do not see these until booking in the app is on.
    await markDeskTimes(client, added.map(one => one.id), actor.email || '');
    // One time that cannot be added is a plain no. A repeat adds the weeks that are free and names the others.
    if (!added.length) throw new CrmError(409, 'lesson_blocked', `${weeks === 1 ? '' : 'None of those weeks are free. '}${skipped[0].why} Nothing was added.`);
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'private_lesson_times_added', 'private_lesson_instructor', $2, $3, $4::jsonb)`,
      [actor.email, instructor.id, locationId, JSON.stringify({ as, eventIds: added.map(one => one.id), startTime: clockText(start), minutes: length })]);
    return {
      added, skipped,
      message: `${added.length === 1 ? '1 lesson time was' : `${added.length} lesson times were`} added.`
        + (skipped.length ? ` Not added: ${skipped.map(one => `${dayWords(one.day)} (${one.why.replace(/\.$/, '')})`).join('; ')}.` : ''),
    };
  });
}

async function removeSlot(pool: SqlPool, actor: Actor, slotId: string, body: Record<string, unknown>, now: Date) {
  const id = assertUuid(slotId);
  return withTx(pool, async client => {
    await assertOn(client);
    const slot = (await client.query(
      `select e.id, e.name, e.instructor_id::text as instructor_id, e.location_id, e.starts_on::text as day, e.start_time, e.end_time, e.cancelled_at,
              (select default_duration_min from private_lesson_instructors where id = e.instructor_id) as default_duration_min
         from events e where e.id = $1 for update`, [id])).rows[0];
    if (!slot || !slot.instructor_id) throw new CrmError(404, 'not_found', 'That lesson time was not found.');
    const instructor = await loadInstructor(client, slot.instructor_id);
    const as = await assertMayEdit(client, actor, instructor);
    if (slot.cancelled_at) return { removed: true, already: true, message: 'That lesson time was already taken off.' };
    const time = lessonTimeOf(slot);
    if (time && lessonStart(time).getTime() <= now.getTime()) throw new CrmError(409, 'too_late', 'That lesson time has passed. Nothing was changed.');
    if ((await client.query(`select 1 from event_orders where event_id = $1 and status = 'checking' limit 1`, [id])).rowCount) {
      throw new CrmError(409, 'payment_being_checked', 'A family is paying for this lesson right now. Try again in a few minutes. Nothing was changed.');
    }
    const booked = (await client.query(
      `select r.id::text as id, r.member_id::text as member_id, btrim(concat_ws(' ', m.first_name, m.last_name)) as name, r.order_id is not null and r.payment_status = 'paid' as paid
         from event_registrations r left join members m on m.id = r.member_id where r.event_id = $1 and r.status = 'registered' order by r.id`, [id])).rows;
    // Setting up, with booking off: nothing a family can see is taken away from here.
    if (!(await lessonSwitches(client)).online) {
      if (booked.length) throw new CrmError(409, 'setup_only', 'This lesson is booked. Until families book in the app, a booked lesson is changed from its sign-up on the Private Lessons page. Nothing was changed.');
      if (!(await isSetupOnlyTime(client, id))) throw new CrmError(409, 'setup_only', 'Families can see this time today, so it is not taken off from here yet. A school lead can cancel it on the Private Lessons page. Nothing was changed.');
    }
    if (booked.length && body.booked !== true) {
      throw new CrmError(409, 'lesson_booked', `${booked[0].name || 'A student'} has booked this lesson. Canceling it gives the family the choice of a full refund or another time. Confirm to cancel it.`);
    }
    await client.query(`update events set cancelled_at = now() where id = $1`, [id]);
    const when = `${dayWords(String(slot.day))}${time ? `, ${shortClock(clockText(time.start))}` : ''}`;
    for (const one of booked) {
      // The family chooses in the app. Until they do, somebody at the school has this on a list.
      await addPaymentTask(client, {
        key: `lesson-canceled:${one.id}`, locationId: String(slot.location_id || instructor.locationIds[0] || 'waunakee'), memberId: one.member_id == null ? null : String(one.member_id),
        title: 'A booked private lesson was canceled',
        body: `${instructor.displayName}'s lesson with ${one.name || 'a student'} on ${when} was canceled by ${as === 'own' ? 'the instructor' : 'the school'}. Tell the family. `
          + `They choose a full refund or another time in the app, under their upcoming list.${one.paid ? ' It was paid online. Nothing was refunded.' : ''}`,
      });
    }
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'private_lesson_time_removed', 'event', $2, $3, $4::jsonb)`,
      [actor.email, id, slot.location_id, JSON.stringify({ as, instructorId: instructor.id, booked: booked.length })]);
    return {
      removed: true, already: false, booked: booked.length,
      message: booked.length ? 'The lesson was canceled. The family chooses a full refund or another time in the app, and the school has a note to tell them.' : 'The lesson time was taken off.',
    };
  });
}

function ownerOnly(actor: Actor): void {
  if (!isOwnerActor(actor)) throw new CrmError(403, 'owner_only', 'Only an owner can change this.');
}

async function saveSettings(pool: SqlPool, actor: Actor, body: Record<string, unknown>) {
  ownerOnly(actor);
  const hours = Number(body.refundHours), days = Number(body.moveDays);
  if (!Number.isInteger(hours) || hours < 0 || hours > 720) throw new CrmError(400, 'bad_hours', 'Hours before the lesson: 0 to 720.');
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new CrmError(400, 'bad_days', 'Days to move a lesson: 1 to 365.');
  return withTx(pool, async client => {
    await assertOn(client);
    await client.query(
      `insert into private_lesson_settings (id, refund_hours, move_days, updated_by) values (true, $1, $2, $3)
       on conflict (id) do update set refund_hours = excluded.refund_hours, move_days = excluded.move_days, updated_by = excluded.updated_by, updated_at = now()`,
      [hours, days, actor.email || '']);
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, detail) values ($1, 'private_lesson_rule_changed', 'private_lesson_settings', $2::jsonb)`,
      [actor.email, JSON.stringify({ refundHours: hours, moveDays: days })]);
    return { saved: true, refundHours: hours, moveDays: days };
  });
}

export function isLessonDeskPath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'private-lessons' && parts[2] === 'desk';
}

export const isLessonPhotoUpload = (method: string, parts: string[]): boolean =>
  method === 'PUT' && isLessonDeskPath(parts) && parts[3] === 'instructors' && parts[5] === 'photo' && parts.length === 6;

export const isLessonPhotoPath = (method: string, parts: string[]): boolean =>
  method === 'GET' && parts.length === 5 && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'private-lessons' && parts[3] === 'photos';

/** The picture families see. Only for an instructor who is listed. No sign-in, like any picture on the website. */
export async function handleLessonPhoto(pool: Sql, id: string): Promise<{ status: number; body: unknown; bytes?: Uint8Array; contentType?: string; headers?: Record<string, string> }> {
  const row = isUuid(id) ? (await pool.query(
    `select p.content_type, p.bytes from private_lesson_photos p join private_lesson_instructors i on i.id = p.instructor_id where p.instructor_id = $1 and i.active`, [id])).rows[0] : null;
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  return {
    status: 200, body: null, bytes: new Uint8Array(row.bytes), contentType: String(row.content_type),
    // The address changes with every new picture, so this one may be kept.
    headers: { 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' },
  };
}

export async function handleLessonDesk(input: {
  method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Record<string, unknown>;
  rawBody?: Uint8Array; contentType?: string; origin: string; pool: SqlPool; now?: Date;
}): Promise<{ status: number; body: unknown }> {
  const { method, parts, pool } = input;
  const actor = staffOnly(input.actor);
  const now = input.now || new Date();
  try {
    if (parts.length === 3 && method === 'GET') return { status: 200, body: await deskView(pool, actor, input.search, now) };
    if (parts[3] === 'settings' && parts.length === 4 && method === 'PUT') return { status: 200, body: await saveSettings(pool, actor, input.body) };
    if (parts[3] === 'instructors' && parts.length === 5 && method === 'PATCH') return { status: 200, body: await saveProfile(pool, actor, parts[4], input.body) };
    if (parts[3] === 'instructors' && parts.length === 6 && parts[5] === 'clock' && method === 'PUT') return { status: 200, body: await saveClock(pool, actor, parts[4], input.body, now) };
    if (parts[3] === 'instructors' && parts.length === 6 && parts[5] === 'photo') {
      if (method === 'PUT') return { status: 200, body: await savePhoto(pool, actor, parts[4], input) };
      if (method === 'DELETE') return { status: 200, body: await removePhoto(pool, actor, parts[4]) };
    }
    if (parts[3] === 'slots' && parts.length === 4 && method === 'POST') return { status: 201, body: await addSlots(pool, actor, input.body, now) };
    if (parts[3] === 'slots' && parts.length === 6 && parts[5] === 'remove' && method === 'POST') return { status: 200, body: await removeSlot(pool, actor, parts[4], input.body, now) };
    throw new CrmError(405, 'method_not_allowed', 'That is not something this page can do.');
  } catch (err) {
    rethrowDb(err);
  }
}
