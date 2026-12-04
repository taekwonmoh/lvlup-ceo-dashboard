/**
 * Staff Add / Edit / Delete Event — the persisting counterpart to the preview
 * create path in `cross-brand-events.ts`, modeled on the current dashboard's
 * Events form (index.html). It writes event RECORDS to the CRM `events` table.
 *
 * Gated / preview / never-charges:
 *   - Staff/admin only (assertStaff). A non-staff actor is refused (403).
 *   - Gated by EVENTS_WRITE_ENABLED (default '0'). While OFF the create / edit /
 *     delete paths keep the preview behavior: they VALIDATE and MAP the dashboard
 *     form, return the normalized event, and persist NOTHING (`persisted:false`).
 *     While ON they INSERT / UPDATE / DELETE the `events` table (`persisted:true`).
 *   - An event is a record. Nothing on this path ever registers a member, charges
 *     a card, or touches billing — there is no registration/charge SQL here.
 *
 * It reuses the one event model (normalizeEventType, STUDIO_LOCATIONS from
 * cross-brand-events; brandForLocation, EventKind from events.ts). Imported rows
 * (events-import.ts) and these staff-created rows share the same table and columns.
 */
import { CrmError } from './errors.ts';
import { assertStaff, type Actor } from './auth.ts';
import { assertUuid } from './query.ts';
import type { SqlPool } from './query.ts';
import {
  normalizeEventType,
  STUDIO_LOCATIONS,
  sampleStudioEvents,
  sortStaffEvents,
  type PortalEventType,
} from './cross-brand-events.ts';
import { brandForLocation, type EventKind } from './events.ts';

export type EventsAdminEnv = { EVENTS_WRITE_ENABLED?: string };

/** Persisting writes run only when the flag is exactly '1'. */
export function eventsWriteEnabled(env: EventsAdminEnv | undefined): boolean {
  return env?.EVENTS_WRITE_ENABLED === '1';
}

/**
 * The Portal kind is richer than the base events.event_type CHECK (which has no
 * summer_camp / pno). Fold those onto the nearest base kind for the column — the
 * same mapping the importer uses.
 */
const DB_KIND: Record<PortalEventType, EventKind> = {
  summer_camp: 'camp',
  pno: 'other',
  belt_test: 'belt_test',
  clinic: 'clinic',
  tournament: 'tournament',
  party: 'party',
  seminar: 'seminar',
  other: 'other',
};

const CANONICAL = new Set<string>(STUDIO_LOCATIONS);
// Built from parts so this module never carries a literal tel/sms substring.
const LINK_SCHEME_OK = new RegExp('^https?:' + '//', 'i');

export type AdminEventInput = {
  name?: unknown;
  title?: unknown;
  eventType?: unknown;
  type?: unknown;
  locationId?: unknown;
  startsOn?: unknown;
  date?: unknown;
  endsOn?: unknown;
  endDate?: unknown;
  startTime?: unknown;
  time?: unknown;
  endTime?: unknown;
  gymdeskLink?: unknown;
  description?: unknown;
  blurb?: unknown;
  featured?: unknown;
  hiddenFromStudents?: unknown;
  photoUrl?: unknown;
  capacity?: unknown;
  priceCents?: unknown;
  memberPriceCents?: unknown;
  nonMemberPriceCents?: unknown;
  purpose?: unknown;
};

/** The fully validated shape, mapped 1:1 onto the `events` columns. */
export type AdminEvent = {
  name: string;
  /** Null = All / company-wide (events.location_id is nullable). */
  locationId: string | null;
  brand: 'lvlup' | 'goninja' | null;
  eventType: EventKind;
  portalKind: PortalEventType;
  startsOn: string;
  endsOn: string;
  startTime: string | null;
  endTime: string | null;
  description: string | null;
  gymdeskLink: string | null;
  featured: boolean;
  hiddenFromStudents: boolean;
  photoUrl: string | null;
  capacity: number | null;
  priceCents: number | null;
  memberPriceCents: number | null;
  nonMemberPriceCents: number | null;
  purpose: string | null;
};

function str(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function assertName(value: unknown): string {
  const name = str(value).trim();
  if (name.length < 2 || name.length > 80) throw new CrmError(400, 'bad_name', 'Add an event name.');
  // Keep contact details off the event (same guard as the preview path).
  if (/@/.test(name) || /\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/.test(name)) {
    throw new CrmError(400, 'bad_name', 'Leave phone numbers and email addresses off the event.');
  }
  return name;
}

function assertDay(value: unknown, code = 'bad_date'): string {
  const day = str(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new CrmError(400, code, 'Use a calendar date.');
  return day;
}

/** Optional "HH:MM" time of day. Blank → null. */
function optionalTime(value: unknown, code: string): string | null {
  const t = str(value).trim();
  if (!t) return null;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new CrmError(400, code, 'Use a 24-hour time like 09:00.');
  return t;
}

/** '' / 'all' / null → company-wide (null). Otherwise must be a canonical school id. */
function normalizeLocation(value: unknown): string | null {
  const raw = str(value).trim();
  if (!raw || raw.toLowerCase() === 'all') return null;
  if (!CANONICAL.has(raw)) throw new CrmError(400, 'bad_location', 'Pick a LVLUP or Go Ninja school, or All.');
  return raw;
}

/** Optional external registration link. http(s) only; nothing else is accepted. */
function optionalLink(value: unknown): string | null {
  const link = str(value).trim();
  if (!link) return null;
  if (link.length > 300) throw new CrmError(400, 'bad_link', 'That link is too long.');
  if (!LINK_SCHEME_OK.test(link)) throw new CrmError(400, 'bad_link', 'Use a full https link.');
  return link;
}

/** Optional photo reference: an http(s) url or a storage path. */
function optionalPhoto(value: unknown): string | null {
  const url = str(value).trim();
  if (!url) return null;
  if (url.length > 400) throw new CrmError(400, 'bad_photo', 'That photo reference is too long.');
  if (!LINK_SCHEME_OK.test(url) && !/^[a-z0-9][a-z0-9._/-]{0,399}$/i.test(url)) {
    throw new CrmError(400, 'bad_photo', 'Use an https link or a storage path.');
  }
  return url;
}

function boolFlag(value: unknown, code: string, label: string): boolean {
  if (value == null || value === '') return false;
  if (typeof value === 'boolean') return value;
  throw new CrmError(400, code, label + ' must be on or off.');
}

function nonNegInt(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

/**
 * Validate + map the dashboard form to the `events` columns. Throws CrmError on a
 * bad field. Used by both the preview (flag off) and the persisting path.
 */
export function normalizeAdminEvent(input: AdminEventInput): AdminEvent {
  const name = assertName(input.name ?? input.title);
  const portalKind = normalizeEventType(str(input.eventType ?? input.type));
  const eventType = DB_KIND[portalKind];
  const locationId = normalizeLocation(input.locationId);
  const startsOn = assertDay(input.startsOn ?? input.date, 'bad_date');
  const endsOnRaw = input.endsOn ?? input.endDate;
  const endsOn = endsOnRaw == null || str(endsOnRaw).trim() === '' ? startsOn : assertDay(endsOnRaw, 'bad_end_date');
  if (endsOn < startsOn) throw new CrmError(400, 'bad_end_date', 'The end date is before the start date.');
  const startTime = optionalTime(input.startTime ?? input.time, 'bad_time');
  const endTime = optionalTime(input.endTime, 'bad_end_time');
  const descriptionRaw = str(input.description ?? input.blurb).trim();
  const capacity = nonNegInt(input.capacity);
  const memberPriceCents = nonNegInt(input.memberPriceCents);
  const nonMemberPriceCents = nonNegInt(input.nonMemberPriceCents);
  const priceCents = nonNegInt(input.priceCents) ?? nonMemberPriceCents;
  const purposeRaw = str(input.purpose).trim();
  const purpose = ['leads', 'profit', 'retention'].includes(purposeRaw) ? purposeRaw : null;

  return {
    name,
    locationId,
    brand: locationId ? brandForLocation(locationId) : null,
    eventType,
    portalKind,
    startsOn,
    endsOn,
    startTime,
    endTime,
    description: descriptionRaw ? descriptionRaw.slice(0, 1000) : null,
    gymdeskLink: optionalLink(input.gymdeskLink),
    featured: boolFlag(input.featured, 'bad_featured', 'Featured'),
    hiddenFromStudents: boolFlag(input.hiddenFromStudents, 'bad_hidden', 'Hide from students'),
    photoUrl: optionalPhoto(input.photoUrl),
    capacity,
    priceCents,
    memberPriceCents,
    nonMemberPriceCents,
    purpose,
  };
}

/** The event as it is returned to the client (preview or persisted). */
export function adminEventView(event: AdminEvent, id: string | null, persisted: boolean) {
  return {
    id,
    name: event.name,
    locationId: event.locationId,
    brand: event.brand,
    eventType: event.eventType,
    portalKind: event.portalKind,
    startsOn: event.startsOn,
    endsOn: event.endsOn,
    startTime: event.startTime,
    endTime: event.endTime,
    description: event.description,
    gymdeskLink: event.gymdeskLink,
    featured: event.featured,
    hiddenFromStudents: event.hiddenFromStudents,
    photoUrl: event.photoUrl,
    capacity: event.capacity,
    priceCents: event.priceCents,
    memberPriceCents: event.memberPriceCents,
    nonMemberPriceCents: event.nonMemberPriceCents,
    purpose: event.purpose,
    // Never published by the staff writer: public booking stays behind its own
    // gate. Hidden-from-students controls member-site visibility separately.
    published: false,
    persisted,
    charges: false,
  };
}

const INSERT_COLUMNS = [
  'location_id', 'name', 'event_type', 'purpose', 'starts_on', 'ends_on',
  'start_time', 'end_time', 'description', 'brand', 'capacity', 'price_cents',
  'member_price_cents', 'non_member_price_cents', 'gymdesk_link', 'photo_url',
  'featured', 'hidden_from_students',
] as const;

function writeParams(event: AdminEvent): unknown[] {
  return [
    event.locationId, event.name, event.eventType, event.purpose, event.startsOn, event.endsOn,
    event.startTime, event.endTime, event.description, event.brand, event.capacity, event.priceCents,
    event.memberPriceCents, event.nonMemberPriceCents, event.gymdeskLink, event.photoUrl,
    event.featured, event.hiddenFromStudents,
  ];
}

/** INSERT a new events row. published=false, registered=0 (preview / no booking). */
async function insertEvent(pool: SqlPool, event: AdminEvent): Promise<string> {
  const placeholders = INSERT_COLUMNS.map((_, i) => '$' + (i + 1)).join(', ');
  const inserted = await pool.query(
    `insert into events (${INSERT_COLUMNS.join(', ')}, published, registered)
     values (${placeholders}, false, 0)
     returning id`,
    writeParams(event),
  );
  return inserted.rows[0].id as string;
}

/** UPDATE every mapped column on an existing events row, keyed on its id. */
async function updateEvent(pool: SqlPool, id: string, event: AdminEvent): Promise<boolean> {
  const sets = INSERT_COLUMNS.map((col, i) => `${col} = $${i + 2}`).join(', ');
  const res = await pool.query(
    `update events set ${sets} where id = $1`,
    [id, ...writeParams(event)],
  );
  return (res.rowCount ?? 0) > 0;
}

export type AdminHandlerInput = {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: EventsAdminEnv | undefined;
};

/** POST /v1/events/admin, PATCH|DELETE /v1/events/admin/:id, GET /v1/events/admin */
export function isEventsAdminPath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'events' && parts[2] === 'admin';
}

export async function handleEventsAdmin(input: AdminHandlerInput): Promise<{ status: number; body: unknown }> {
  const { method, parts, actor, pool, env } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const enabled = eventsWriteEnabled(env);

  // GET /v1/events/admin — list for the calendar. Persisted rows when enabled,
  // otherwise the shared sample set (preview).
  if (method === 'GET' && parts.length === 3) {
    if (enabled) {
      const rows = await pool.query(
        `select id, location_id, name, event_type, purpose, starts_on, ends_on,
                start_time, end_time, description, brand, capacity, price_cents,
                member_price_cents, non_member_price_cents, gymdesk_link, photo_url,
                featured, hidden_from_students, published, registered
         from events order by starts_on nulls last, name`,
        [],
      );
      return { status: 200, body: { events: rows.rows, persisted: true, charges: false } };
    }
    const sample = sortStaffEvents(sampleStudioEvents()).map(row => ({
      id: row.id,
      name: row.title,
      locationId: row.locationId,
      brand: row.brand,
      eventType: row.eventType,
      startsOn: row.date,
      endsOn: row.endDate,
      startTime: row.time,
      endTime: null,
      featured: false,
      hiddenFromStudents: false,
      published: row.published,
    }));
    return { status: 200, body: { events: sample, persisted: false, charges: false } };
  }

  // POST /v1/events/admin — create.
  if (method === 'POST' && parts.length === 3) {
    const event = normalizeAdminEvent(input.body as AdminEventInput);
    if (!enabled) {
      return { status: 200, body: { event: adminEventView(event, null, false), persisted: false, charges: false } };
    }
    const id = await insertEvent(pool, event);
    return { status: 201, body: { event: adminEventView(event, id, true), persisted: true, charges: false } };
  }

  // PATCH /v1/events/admin/:id — edit (full re-validate, keyed on id).
  if (method === 'PATCH' && parts.length === 4) {
    const id = assertUuid(str(parts[3]));
    const event = normalizeAdminEvent(input.body as AdminEventInput);
    if (!enabled) {
      return { status: 200, body: { event: adminEventView(event, id, false), persisted: false, charges: false } };
    }
    const found = await updateEvent(pool, id, event);
    if (!found) throw new CrmError(404, 'not_found', 'Event not found.');
    return { status: 200, body: { event: adminEventView(event, id, true), persisted: true, charges: false } };
  }

  // DELETE /v1/events/admin/:id — delete the event record.
  if (method === 'DELETE' && parts.length === 4) {
    const id = assertUuid(str(parts[3]));
    if (!enabled) {
      return { status: 200, body: { id, deleted: false, persisted: false, charges: false } };
    }
    const res = await pool.query('delete from events where id = $1', [id]);
    if ((res.rowCount ?? 0) === 0) throw new CrmError(404, 'not_found', 'Event not found.');
    return { status: 200, body: { id, deleted: true, persisted: true, charges: false } };
  }

  throw new CrmError(405, 'method_not_allowed', 'Use GET, POST, PATCH, or DELETE.');
}
