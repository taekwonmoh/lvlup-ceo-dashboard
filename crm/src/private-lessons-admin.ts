/**
 * Staff private-lesson instructors and upcoming slots.
 *
 * Staff/admin only. Reads and writes instructor records. Slot rows stay on
 * events. Nothing here registers a member or charges a card.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { STUDIO_LOCATIONS } from './cross-brand-events.ts';
import {
  dayOf,
  hostLocationIdForSlot,
  intOrNull,
  isReservedPrivateLesson,
  minutesBetween,
  slugifyInstructor,
  timeOf,
} from './private-lessons.ts';
import { assertUuid, rethrowDb, type SqlPool } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { isOwnerActor } from './staff-access.ts';

const CANONICAL = new Set<string>(STUDIO_LOCATIONS);
const HTTP_SCHEME_OK = new RegExp('^https?:' + '//', 'i');
const IMAGE_PATH_OK = /^\/images\/[a-z0-9][a-z0-9._/-]{0,490}$/i;

export type InstructorInput = {
  slug?: unknown;
  displayName?: unknown;
  display_name?: unknown;
  title?: unknown;
  bio?: unknown;
  photoUrl?: unknown;
  photo_url?: unknown;
  bannerAccent?: unknown;
  banner_accent?: unknown;
  staffUserId?: unknown;
  staff_user_id?: unknown;
  locationIds?: unknown;
  location_ids?: unknown;
  defaultPriceCents?: unknown;
  default_price_cents?: unknown;
  defaultDurationMin?: unknown;
  default_duration_min?: unknown;
  matchPatterns?: unknown;
  match_patterns?: unknown;
  sortOrder?: unknown;
  sort_order?: unknown;
  active?: unknown;
};

function str(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function optionalText(value: unknown, max: number, code: string, label: string): string | null {
  if (value == null) return null;
  const text = str(value).trim();
  if (!text) return null;
  if (text.length > max) throw new CrmError(400, code, label + ' is too long.');
  if (/@/.test(text) || /\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/.test(text)) {
    throw new CrmError(400, code, 'Leave phone numbers and email addresses off the instructor.');
  }
  return text;
}

export function optionalInstructorPhoto(value: unknown): string | null {
  if (value == null) return null;
  const url = str(value).trim();
  if (!url) return null;
  if (url.length > 500) throw new CrmError(400, 'bad_photo', 'That photo reference is too long.');
  if (!HTTP_SCHEME_OK.test(url) && !IMAGE_PATH_OK.test(url)) {
    throw new CrmError(400, 'bad_photo', 'Use an https link or a /images/ path.');
  }
  return url;
}

function locationIdsOf(value: unknown, required: boolean): string[] | undefined {
  if (value === undefined) {
    if (required) throw new CrmError(400, 'bad_location', 'Pick at least one studio.');
    return undefined;
  }
  if (value == null || value === '') return [];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const ids = raw.map(item => str(item).trim()).filter(Boolean);
  for (const id of ids) {
    if (!CANONICAL.has(id)) throw new CrmError(400, 'bad_location', 'Pick a LVLUP or Go Ninja school.');
  }
  return [...new Set(ids)];
}

function patternsOf(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (value == null || value === '') return [];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  return raw.map(item => str(item).trim().toLowerCase()).filter(Boolean).slice(0, 12);
}

function optionalCents(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new CrmError(400, 'bad_price', 'Rate must be 0 or more.');
  return Math.round(n);
}

function optionalDuration(value: unknown, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new CrmError(400, 'bad_duration', 'Duration must be at least 1 minute.');
  return Math.round(n);
}

function optionalSort(value: unknown, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new CrmError(400, 'bad_sort', 'Sort order must be a number.');
  return Math.round(n);
}

function optionalBool(value: unknown, fallback?: boolean): boolean | undefined {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  throw new CrmError(400, 'bad_active', 'Active must be on or off.');
}

function optionalStaffUserId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value == null || value === '') return null;
  return assertUuid(str(value));
}

function displayNameOf(input: InstructorInput, required: boolean): string | undefined {
  const raw = input.displayName !== undefined ? input.displayName : input.display_name;
  if (raw === undefined) {
    if (required) throw new CrmError(400, 'bad_name', 'Add an instructor name.');
    return undefined;
  }
  const name = str(raw).trim();
  if (name.length < 2 || name.length > 80) throw new CrmError(400, 'bad_name', 'Add an instructor name.');
  if (/@/.test(name) || /\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/.test(name)) {
    throw new CrmError(400, 'bad_name', 'Leave phone numbers and email addresses off the instructor.');
  }
  return name;
}

export function instructorView(row: Record<string, unknown>, upcomingSlotCount = 0) {
  const locationIds = Array.isArray(row.location_ids) ? row.location_ids.map(id => String(id)) : [];
  return {
    id: String(row.id),
    slug: String(row.slug || ''),
    displayName: String(row.display_name || ''),
    title: row.title == null || String(row.title) === '' ? null : String(row.title),
    bio: row.bio == null || String(row.bio) === '' ? null : String(row.bio),
    photoUrl: row.photo_url == null || String(row.photo_url) === '' ? null : String(row.photo_url),
    bannerAccent: row.banner_accent == null || String(row.banner_accent) === '' ? null : String(row.banner_accent),
    staffUserId: row.staff_user_id == null || String(row.staff_user_id) === '' ? null : String(row.staff_user_id),
    locationIds,
    defaultPriceCents: intOrNull(row.default_price_cents),
    defaultDurationMin: intOrNull(row.default_duration_min) ?? 30,
    matchPatterns: Array.isArray(row.match_patterns) ? row.match_patterns.map(item => String(item)) : [],
    sortOrder: intOrNull(row.sort_order) ?? 100,
    active: row.active !== false,
    upcomingSlotCount,
  };
}

export function slotView(row: Record<string, unknown>, reserved?: boolean) {
  const name = String(row.name || '');
  const locationId = row.location_id == null || row.location_id === '' ? null : String(row.location_id);
  const capacity = intOrNull(row.capacity);
  const registered = intOrNull(row.registered) ?? 0;
  const startTime = timeOf(row.start_time);
  const endTime = timeOf(row.end_time);
  const durationMin = minutesBetween(startTime, endTime)
    ?? intOrNull(row.default_duration_min)
    ?? 30;
  const priceCents = intOrNull(row.member_price_cents) ?? intOrNull(row.price_cents) ?? intOrNull(row.default_price_cents);
  return {
    id: String(row.id),
    instructorId: row.instructor_id == null || row.instructor_id === '' ? null : String(row.instructor_id),
    name,
    locationId,
    hostLocationId: hostLocationIdForSlot(name, locationId),
    startsOn: dayOf(row.starts_on),
    startTime,
    endTime,
    durationMin,
    priceCents,
    capacity,
    registered,
    spotsLeft: capacity == null ? null : Math.max(0, capacity - registered),
    reserved: reserved ?? isReservedPrivateLesson(name),
    cancelled: row.cancelled_at != null && String(row.cancelled_at) !== '',
  };
}

async function upcomingCounts(pool: SqlPool, today: string): Promise<Map<string, number>> {
  const rows = await pool.query(
    `select instructor_id, count(*)::int as n
       from events
      where instructor_id is not null
        and cancelled_at is null
        and starts_on >= $1::date
      group by instructor_id`,
    [today],
  );
  const counts = new Map<string, number>();
  for (const row of rows.rows) counts.set(String(row.instructor_id), Number(row.n) || 0);
  return counts;
}

export async function listPrivateLessonInstructors(pool: SqlPool, today = chicagoToday()) {
  const rows = await pool.query(
    `select id, slug, display_name, title, bio, photo_url, banner_accent, staff_user_id,
            location_ids, default_price_cents, default_duration_min, match_patterns,
            sort_order, active
       from private_lesson_instructors
      order by sort_order, display_name`,
  );
  const counts = await upcomingCounts(pool, today);
  return rows.rows.map(row => instructorView(row, counts.get(String(row.id)) || 0));
}

/** A listing carries a price and shows on the website, so it needs an owner or a manager at every school it covers. */
function assertListingManager(actor: Actor, locationIds: string[]): void {
  const role = platformRoleOf(actor);
  if (role !== 'owner' && role !== 'school_lead' && role !== 'ops') throw new CrmError(403, 'forbidden', 'Only an owner or a manager can change instructor listings.');
  if (isOwnerActor(actor)) return;
  if (!locationIds.length || !locationIds.every(id => canSeeLocation(actor, id))) throw new CrmError(403, 'forbidden', 'That listing covers a school that is not on this login.');
}

export async function createPrivateLessonInstructor(pool: SqlPool, input: InstructorInput, actor: Actor) {
  const displayName = displayNameOf(input, true)!;
  const slugRaw = str(input.slug).trim().toLowerCase();
  const slug = slugRaw || slugifyInstructor(displayName);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new CrmError(400, 'bad_slug', 'Use a short slug like maya-moh.');
  }
  const locationIds = locationIdsOf(input.locationIds ?? input.location_ids, true) || [];
  assertListingManager(actor, locationIds);
  const photoUrl = optionalInstructorPhoto(input.photoUrl ?? input.photo_url);
  const title = optionalText(input.title, 80, 'bad_title', 'Title');
  const bio = optionalText(input.bio, 2000, 'bad_bio', 'Bio');
  const bannerAccent = optionalText(input.bannerAccent ?? input.banner_accent, 40, 'bad_accent', 'Banner accent');
  const staffUserId = optionalStaffUserId(input.staffUserId ?? input.staff_user_id) ?? null;
  const defaultPriceCents = optionalCents(input.defaultPriceCents ?? input.default_price_cents) ?? null;
  const defaultDurationMin = optionalDuration(input.defaultDurationMin ?? input.default_duration_min, 30)!;
  const matchPatterns = patternsOf(input.matchPatterns ?? input.match_patterns) || [displayName.toLowerCase()];
  const sortOrder = optionalSort(input.sortOrder ?? input.sort_order, 100)!;
  const active = optionalBool(input.active, true)!;

  const inserted = await pool.query(
    `insert into private_lesson_instructors (
        slug, display_name, title, bio, photo_url, banner_accent, staff_user_id,
        location_ids, default_price_cents, default_duration_min, match_patterns,
        sort_order, active
      ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      returning id, slug, display_name, title, bio, photo_url, banner_accent, staff_user_id,
                location_ids, default_price_cents, default_duration_min, match_patterns,
                sort_order, active`,
    [
      slug, displayName, title, bio, photoUrl, bannerAccent, staffUserId,
      locationIds, defaultPriceCents, defaultDurationMin, matchPatterns,
      sortOrder, active,
    ],
  );
  return instructorView(inserted.rows[0], 0);
}

export async function patchPrivateLessonInstructor(pool: SqlPool, idRaw: string, input: InstructorInput, actor: Actor) {
  const id = assertUuid(idRaw);
  const found = await pool.query(
    `select id, slug, display_name, title, bio, photo_url, banner_accent, staff_user_id,
            location_ids, default_price_cents, default_duration_min, match_patterns,
            sort_order, active
       from private_lesson_instructors where id = $1 limit 1`,
    [id],
  );
  if (!found.rowCount) throw new CrmError(404, 'not_found', 'Instructor not found.');
  const current = found.rows[0];

  const displayName = displayNameOf(input, false) ?? String(current.display_name);
  const title = input.title !== undefined ? optionalText(input.title, 80, 'bad_title', 'Title') : (current.title == null ? null : String(current.title));
  const bio = input.bio !== undefined ? optionalText(input.bio, 2000, 'bad_bio', 'Bio') : (current.bio == null ? null : String(current.bio));
  const photoUrl = (input.photoUrl !== undefined || input.photo_url !== undefined)
    ? optionalInstructorPhoto(input.photoUrl ?? input.photo_url)
    : (current.photo_url == null ? null : String(current.photo_url));
  const bannerAccent = (input.bannerAccent !== undefined || input.banner_accent !== undefined)
    ? optionalText(input.bannerAccent ?? input.banner_accent, 40, 'bad_accent', 'Banner accent')
    : (current.banner_accent == null ? null : String(current.banner_accent));
  const staffUserId = (input.staffUserId !== undefined || input.staff_user_id !== undefined)
    ? (optionalStaffUserId(input.staffUserId ?? input.staff_user_id) ?? null)
    : (current.staff_user_id == null ? null : String(current.staff_user_id));
  const locationIds = locationIdsOf(
    input.locationIds !== undefined ? input.locationIds : input.location_ids,
    false,
  ) ?? (Array.isArray(current.location_ids) ? current.location_ids.map(item => String(item)) : []);
  // The schools it covers now, and the ones it would cover.
  assertListingManager(actor, [...(Array.isArray(current.location_ids) ? current.location_ids.map(item => String(item)) : []), ...locationIds]);
  const defaultPriceCents = (input.defaultPriceCents !== undefined || input.default_price_cents !== undefined)
    ? (optionalCents(input.defaultPriceCents ?? input.default_price_cents) ?? null)
    : intOrNull(current.default_price_cents);
  const defaultDurationMin = optionalDuration(
    input.defaultDurationMin ?? input.default_duration_min,
    intOrNull(current.default_duration_min) ?? 30,
  )!;
  const matchPatterns = patternsOf(input.matchPatterns ?? input.match_patterns)
    ?? (Array.isArray(current.match_patterns) ? current.match_patterns.map(item => String(item)) : []);
  const sortOrder = optionalSort(input.sortOrder ?? input.sort_order, intOrNull(current.sort_order) ?? 100)!;
  const active = optionalBool(input.active, current.active !== false)!;

  const updated = await pool.query(
    `update private_lesson_instructors
        set display_name = $2,
            title = $3,
            bio = $4,
            photo_url = $5,
            banner_accent = $6,
            staff_user_id = $7,
            location_ids = $8,
            default_price_cents = $9,
            default_duration_min = $10,
            match_patterns = $11,
            sort_order = $12,
            active = $13,
            updated_at = now()
      where id = $1
      returning id, slug, display_name, title, bio, photo_url, banner_accent, staff_user_id,
                location_ids, default_price_cents, default_duration_min, match_patterns,
                sort_order, active`,
    [
      id, displayName, title, bio, photoUrl, bannerAccent, staffUserId,
      locationIds, defaultPriceCents, defaultDurationMin, matchPatterns,
      sortOrder, active,
    ],
  );
  return instructorView(updated.rows[0], 0);
}

export async function listPrivateLessonSlots(pool: SqlPool, today = chicagoToday()) {
  const rows = await pool.query(
    `select e.id, e.instructor_id, e.name, e.location_id, e.starts_on, e.start_time, e.end_time,
            e.capacity, e.registered, e.member_price_cents, e.price_cents, e.cancelled_at,
            i.default_duration_min, i.default_price_cents
       from events e
       left join private_lesson_instructors i on i.id = e.instructor_id
      where e.cancelled_at is null
        and e.starts_on >= $1::date
        and (e.instructor_id is not null or e.name ilike '%private lesson%')
      order by e.starts_on, e.start_time, e.name`,
    [today],
  );
  return rows.rows.map(row => slotView(row));
}

export function isPrivateLessonsAdminPath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'private-lessons';
}

export async function handlePrivateLessonsAdmin(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
}): Promise<{ status: number; body: unknown }> {
  const { method, parts, actor, pool } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  try {
    if (method === 'GET' && parts.length === 3 && parts[2] === 'instructors') {
      return { status: 200, body: { instructors: await listPrivateLessonInstructors(pool), charges: false } };
    }
    if (method === 'POST' && parts.length === 3 && parts[2] === 'instructors') {
      const instructor = await createPrivateLessonInstructor(pool, input.body as InstructorInput, actor);
      return { status: 201, body: { instructor, charges: false } };
    }
    if (method === 'PATCH' && parts.length === 4 && parts[2] === 'instructors') {
      const instructor = await patchPrivateLessonInstructor(pool, parts[3] || '', input.body as InstructorInput, actor);
      return { status: 200, body: { instructor, charges: false } };
    }
    if (method === 'GET' && parts.length === 3 && parts[2] === 'slots') {
      return { status: 200, body: { slots: await listPrivateLessonSlots(pool), charges: false } };
    }
    throw new CrmError(405, 'method_not_allowed', 'Use GET, POST, or PATCH.');
  } catch (err) {
    rethrowDb(err);
  }
}
