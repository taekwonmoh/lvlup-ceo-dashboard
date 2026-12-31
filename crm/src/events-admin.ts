/**
 * Staff Add / Edit / Delete Event — the persisting counterpart to the preview
 * create path in `cross-brand-events.ts`, modeled on the current dashboard's
 * Events form (index.html). It writes event RECORDS to the CRM `events` table.
 *
 * Gated / preview / never-charges:
 *   - Staff/admin only (assertStaff), at the event's own school. Publishing is
 *     limited to a school lead, operations, or an admin.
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
import { lessonBlockMarkKnown } from './private-lesson-conflicts.ts';
import { eventPrices, OFFER_CENTS_SQL } from './event-open.ts';
import { asDay } from './dates.ts';
import { CrmError } from './errors.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { platformRoleOf } from './scope.ts';
import { assertUuid, isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import {
  normalizeEventType,
  STUDIO_LOCATIONS,
  sampleStudioEvents,
  sortStaffEvents,
  type PortalEventType,
} from './cross-brand-events.ts';
import { brandForLocation, type EventKind } from './events.ts';
import { assertEventSlug, slugifyEvent, uniqueEventSlug, publicEventUrl } from './event-links.ts';
import { goNinjaSelling, hasNoEventPage, isPrivateBooking, staffLink } from './event-share.ts';
import { normalizeCustomFields, readCustomFields, type CustomField } from './event-custom-fields.ts';

export type EventsAdminEnv = { EVENTS_WRITE_ENABLED?: string };

/** Persisting writes run only when the flag is exactly '1'. */
export function eventsWriteEnabled(env: EventsAdminEnv | undefined): boolean {
  return env?.EVENTS_WRITE_ENABLED === '1';
}

/**
 * What events.event_type stores for each kind the staff form offers. A summer camp is
 * stored as 'camp', which the camp sign-up pages read and which reads back as a summer
 * camp. The importer uses the same mapping.
 */
const DB_KIND: Record<PortalEventType, EventKind> = {
  summer_camp: 'camp',
  pno: 'pno',
  belt_test: 'belt_test',
  clinic: 'clinic',
  tournament: 'tournament',
  party: 'party',
  seminar: 'seminar',
  other: 'other',
};

const CANONICAL = new Set<string>(STUDIO_LOCATIONS);
// Built from parts so this module never carries a literal tel/sms substring.
const HTTP_SCHEME_OK = new RegExp('^https?:' + '//', 'i');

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
  description?: unknown;
  blurb?: unknown;
  featured?: unknown;
  hiddenFromStudents?: unknown;
  /** False: this event does not block private lessons. Left out: the saved value stays. */
  blocksLessons?: unknown;
  photoUrl?: unknown;
  capacity?: unknown;
  priceCents?: unknown;
  memberPriceCents?: unknown;
  nonMemberPriceCents?: unknown;
  purpose?: unknown;
  tiers?: unknown;
  customFields?: unknown;
  spotsDisplay?: unknown;
  rankAdvancement?: unknown;
  rank_advancement?: unknown;
  tournament?: unknown;
  allSchools?: unknown;
  all_schools?: unknown;
  showInLvlupMemberPortal?: unknown;
  audience?: unknown;
  published?: unknown;
};

/** Public availability DISPLAY mode. Cosmetic only — real capacity still enforces. */
export type SpotsDisplay = 'precise' | 'half' | 'limited' | 'none';
const SPOTS_DISPLAY_MODES: SpotsDisplay[] = ['precise', 'half', 'limited', 'none'];

/** One named price tier (migration 073 event_price_tiers). amount in whole cents. */
export type AdminTier = {
  /** The saved option this row edits. Absent for a new one. */
  id?: string;
  name: string;
  amountCents: number;
  memberOnly: boolean;
  capacity: number | null;
  sort: number;
  active: boolean;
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
  featured: boolean;
  hiddenFromStudents: boolean;
  photoUrl: string | null;
  capacity: number | null;
  priceCents: number | null;
  memberPriceCents: number | null;
  nonMemberPriceCents: number | null;
  purpose: string | null;
  spotsDisplay: SpotsDisplay;
  /** Checked-in students advance one rank and promotion attendance restarts. */
  rankAdvancement: boolean;
  /** Checked-in black belts record one tournament credit. Does not change rank. */
  tournament: boolean;
  /** Base public slug (slugifyEvent); the handler finalizes it unique at persist. */
  slug: string;
  tiers: AdminTier[];
  /** SmartPages registration form field schema (display/validation only). */
  customFields: CustomField[];
  /** True when members at every school of this brand can see and register. */
  allSchools: boolean;
  /** False when the writer omitted allSchools / all_schools (PATCH keeps the stored value). */
  allSchoolsSpecified: boolean;
  /** Null = the database picks the default for this school and type. */
  lvlupPortal: boolean | null;
  /** Who may sign up on the public link. Null when the form did not say: a new event is open, an edit keeps what was saved. */
  audience: 'public' | 'members' | null;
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

/** Optional photo reference: an http(s) url or a storage path. */
function optionalPhoto(value: unknown): string | null {
  const url = str(value).trim();
  if (!url) return null;
  if (url.length > 400) throw new CrmError(400, 'bad_photo', 'That photo reference is too long.');
  if (!HTTP_SCHEME_OK.test(url) && !/^[a-z0-9][a-z0-9._/-]{0,399}$/i.test(url)) {
    throw new CrmError(400, 'bad_photo', 'Use an https link or a storage path.');
  }
  return url;
}

function boolFlag(value: unknown, code: string, label: string): boolean {
  if (value == null || value === '') return false;
  if (typeof value === 'boolean') return value;
  throw new CrmError(400, code, label + ' must be on or off.');
}

/** Undefined when the field is omitted so PATCH can keep the stored value. */
export function readAllSchoolsFlag(input: { allSchools?: unknown; all_schools?: unknown }): boolean | undefined {
  const value = input.allSchools !== undefined ? input.allSchools : input.all_schools;
  if (value === undefined) return undefined;
  if (value == null || value === '') return false;
  if (typeof value === 'boolean') return value;
  throw new CrmError(400, 'bad_all_schools', 'Who can see and register must be this location only or all LVLUP schools.');
}

function readAudience(value: unknown): 'public' | 'members' | null {
  if (value == null || value === '') return null;
  if (value === 'public' || value === 'members') return value;
  throw new CrmError(400, 'bad_audience', 'Members only must be on or off.');
}

function nonNegInt(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

const MAX_TIERS = 12;

/** Validate + normalize the optional price-tier list. Amounts must be >= 0. */
export function normalizeTiers(value: unknown): AdminTier[] {
  if (value == null || value === '') return [];
  if (!Array.isArray(value)) throw new CrmError(400, 'bad_tiers', 'Price tiers must be a list.');
  if (value.length > MAX_TIERS) throw new CrmError(400, 'bad_tiers', `At most ${MAX_TIERS} price tiers.`);
  return value.map((raw, i) => {
    const t = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const name = str(t.name).trim();
    if (name.length < 1 || name.length > 60) throw new CrmError(400, 'bad_tier_name', 'Each tier needs a short name.');
    if (/@/.test(name) || /\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/.test(name)) {
      throw new CrmError(400, 'bad_tier_name', 'Leave contact details off a tier name.');
    }
    const typed = t.amountCents ?? t.amount_cents;
    if (typed == null || str(typed).trim() === '') throw new CrmError(400, 'bad_tier_amount', `Add a price for "${name}". Enter 0 if it is free.`);
    const amount = Number(typed);
    if (!Number.isFinite(amount) || amount < 0) throw new CrmError(400, 'bad_tier_amount', 'A tier price must be 0 or more.');
    const cap = t.capacity == null || t.capacity === '' ? null : nonNegInt(t.capacity);
    return {
      ...(isUuid(str(t.id)) ? { id: str(t.id) } : {}),
      name,
      amountCents: Math.round(amount),
      memberOnly: boolFlag(t.memberOnly ?? t.member_only, 'bad_tier_flag', 'Member-only'),
      capacity: cap,
      sort: Number.isFinite(Number(t.sort)) ? Math.round(Number(t.sort)) : i,
      active: t.active == null ? true : boolFlag(t.active, 'bad_tier_flag', 'Tier active'),
    };
  });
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
  // A 0 for guests is free for guests only. As the general price it would let members in free too.
  const priceCents = nonNegInt(input.priceCents) ?? (nonMemberPriceCents || null);
  const purposeRaw = str(input.purpose).trim();
  const purpose = ['leads', 'profit', 'retention'].includes(purposeRaw) ? purposeRaw : null;
  const spotsRaw = str(input.spotsDisplay).trim().toLowerCase();
  if (spotsRaw && !SPOTS_DISPLAY_MODES.includes(spotsRaw as SpotsDisplay)) {
    throw new CrmError(400, 'bad_spots_display', 'Pick an availability display option.');
  }
  const spotsDisplay = (spotsRaw || 'precise') as SpotsDisplay;
  const allSchoolsFlag = readAllSchoolsFlag(input);
  // A company-wide host (null location) is all-schools when reading. New writes
  // still store the explicit flag; omitted means this location only.
  const allSchools = allSchoolsFlag === true || locationId == null;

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
    featured: boolFlag(input.featured, 'bad_featured', 'Featured'),
    hiddenFromStudents: boolFlag(input.hiddenFromStudents, 'bad_hidden', 'Hide from students'),
    photoUrl: optionalPhoto(input.photoUrl),
    capacity,
    priceCents,
    memberPriceCents,
    nonMemberPriceCents,
    purpose,
    spotsDisplay,
    rankAdvancement: boolFlag(input.rankAdvancement ?? input.rank_advancement, 'bad_rank_advancement', 'Rank advancement'),
    tournament: boolFlag(input.tournament, 'bad_tournament', 'Tournament'),
    slug: slugifyEvent(name, startsOn),
    tiers: normalizeTiers(input.tiers),
    customFields: normalizeCustomFields(input.customFields),
    allSchools,
    allSchoolsSpecified: allSchoolsFlag !== undefined,
    lvlupPortal: input.showInLvlupMemberPortal == null ? null : boolFlag(input.showInLvlupMemberPortal, 'bad_portal', 'Show in the LVLUP member app'),
    audience: readAudience(input.audience),
  };
}

const pageRow = (event: AdminEvent) => ({ location_id: event.locationId, event_type: event.eventType, name: event.name });

/** The event as it is returned to the client (preview or persisted). No slug given means it is not saved, so this is the one it would get. */
export function adminEventView(event: AdminEvent, id: string | null, persisted: boolean, slug?: string | null, published = false, selling = new Set<string>()) {
  const closed = hasNoEventPage(selling, pageRow(event));
  const finalSlug = slug === undefined ? (closed ? null : event.slug) : slug;
  return {
    id,
    name: event.name,
    slug: finalSlug,
    // The shareable, no-login public booking URL for this event.
    publicUrl: finalSlug && !closed ? publicEventUrl(event.brand || 'lvlup', finalSlug) : '',
    locationId: event.locationId,
    brand: event.brand,
    eventType: event.eventType,
    portalKind: event.portalKind,
    startsOn: event.startsOn,
    endsOn: event.endsOn,
    startTime: event.startTime,
    endTime: event.endTime,
    description: event.description,
    featured: event.featured,
    hiddenFromStudents: event.hiddenFromStudents,
    photoUrl: event.photoUrl,
    capacity: event.capacity,
    priceCents: event.priceCents,
    memberPriceCents: event.memberPriceCents,
    nonMemberPriceCents: event.nonMemberPriceCents,
    purpose: event.purpose,
    spotsDisplay: event.spotsDisplay,
    rankAdvancement: event.rankAdvancement,
    tournament: event.tournament,
    tiers: event.tiers,
    customFields: event.customFields,
    allSchools: event.allSchools || event.locationId == null,
    audience: event.audience || 'public',
    // A new event is a draft. Only the publish action changes this.
    published,
    persisted,
    charges: false,
  };
}

const INSERT_COLUMNS = [
  'location_id', 'name', 'event_type', 'purpose', 'starts_on', 'ends_on',
  'start_time', 'end_time', 'description', 'brand', 'capacity', 'price_cents',
  'member_price_cents', 'non_member_price_cents', 'photo_url',
  'featured', 'hidden_from_students', 'spots_display', 'rank_advancement', 'tournament',
  'audience', 'custom_fields', 'all_schools', 'show_in_lvlup_member_portal', 'slug',
] as const;

function writeParams(event: AdminEvent, slug: string | null): unknown[] {
  return [
    event.locationId, event.name, event.eventType, event.purpose, event.startsOn, event.endsOn,
    event.startTime, event.endTime, event.description, event.brand, event.capacity, event.priceCents,
    event.memberPriceCents, event.nonMemberPriceCents, event.photoUrl,
    event.featured, event.hiddenFromStudents, event.spotsDisplay, event.rankAdvancement, event.tournament,
    event.audience, JSON.stringify(event.customFields), event.allSchools, event.lvlupPortal, slug,
  ];
}

type StoredEvent = {
  locationId: string | null; name: string; allSchools: boolean; purpose: string | null; customFields: CustomField[];
  lvlupPortal: boolean; published: boolean; slug: string | null; cancelled: boolean; instructorId: string | null;
  audience: 'public' | 'members' | null; eventType: string; day: string;
  /** Families may have the link: the event is published, or once was. */
  linkShared: boolean;
};

async function storedEvent(db: Sql, id: string): Promise<StoredEvent> {
  const row = (await db.query(
    `select all_schools, location_id, name, purpose, custom_fields, show_in_lvlup_member_portal, published, slug, cancelled_at, instructor_id,
            audience, event_type, starts_on::text as day,
            exists (select 1 from audit_log where entity_type = 'event' and entity_id = events.id and action = 'event_published') as was_published
       from events where id = $1 for update`,
    [id],
  )).rows[0];
  if (!row) throw new CrmError(404, 'not_found', 'Event not found.');
  return {
    locationId: row.location_id == null ? null : String(row.location_id),
    name: str(row.name),
    allSchools: row.all_schools === true || row.location_id == null,
    purpose: row.purpose == null ? null : String(row.purpose),
    customFields: readCustomFields(row.custom_fields),
    lvlupPortal: row.show_in_lvlup_member_portal === true,
    published: row.published === true,
    slug: row.slug == null ? null : String(row.slug),
    cancelled: row.cancelled_at != null,
    instructorId: row.instructor_id == null ? null : String(row.instructor_id),
    audience: row.audience === 'members' || row.audience === 'public' ? row.audience : null,
    eventType: str(row.event_type), day: str(row.day),
    linkShared: row.published === true || row.was_published === true,
  };
}

function assertEventSchool(actor: Actor, locationId: string | null): void {
  if (locationId && !canSeeLocation(actor, locationId)) {
    throw new CrmError(403, 'wrong_school', 'You can only change events at your school.');
  }
}

const PUBLISHERS = new Set(['owner', 'school_lead', 'ops']);

/** A link for an event that has none. An odd name, like "Phone-free night", still gets one. */
function linkFor(client: Sql, id: string, name: string, day: string): Promise<string> {
  let base = slugifyEvent(name, day);
  try { assertEventSlug(base); } catch { base = slugifyEvent('event', day); }
  return resolveUniqueSlug(client, base, id);
}

/** The one way an event reaches families, and where it gets its link. Birthday and private bookings carry a family's name, so they never do. */
async function setPublished(pool: SqlPool, actor: Actor, id: string, published: unknown) {
  if (typeof published !== 'boolean') throw new CrmError(400, 'bad_published', 'Pick draft or published.');
  if (!PUBLISHERS.has(platformRoleOf(actor))) {
    throw new CrmError(403, 'forbidden', 'A school lead, operations, or an admin publishes events.');
  }
  return withTx(pool, async client => {
    const event = await storedEvent(client, id);
    assertEventSchool(actor, event.locationId);
    if (published && event.cancelled) throw new CrmError(409, 'cancelled', 'This event was canceled.');
    if (published && isPrivateBooking({ instructor_id: event.instructorId, name: event.name })) {
      throw new CrmError(409, 'private_booking', 'This is a private booking, so it stays off the family list.');
    }
    const row = { location_id: event.locationId, event_type: event.eventType, name: event.name };
    const selling = await goNinjaSelling(client, [row]);
    const slug = event.slug || (published && !hasNoEventPage(selling, row) ? await linkFor(client, id, event.name, event.day) : null);
    await client.query('update events set published = $2, slug = $3 where id = $1', [id, published, slug]);
    // From here on its link never changes, also while it is a draft again. The edit reads this row.
    if (published !== event.published) {
      await client.query(
        `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'event_published', 'event', $2, $3, $4::jsonb)`,
        [actor.email, id, event.locationId, JSON.stringify({ published, slug })]);
    }
    return { status: 200, body: { id, published, slug, ...staffLink(selling, { ...row, slug, published }), persisted: true, charges: false } };
  });
}

/** Staff say a blank price is free on purpose. Only what is blank is filled in: a price somebody set stays. */
async function setFree(pool: SqlPool, actor: Actor, id: string) {
  return withTx(pool, async client => {
    const event = await storedEvent(client, id);
    assertEventSchool(actor, event.locationId);
    const have = (await client.query(
      `select price_cents, member_price_cents, non_member_price_cents,
              exists (select 1 from event_price_tiers where event_id = events.id and active) as options, ${OFFER_CENTS_SQL}
         from events where id = $1`, [id])).rows[0];
    const prices = eventPrices(have);
    if (have.options || prices.member || prices.guest) throw new CrmError(409, 'has_price', 'This event has a price now. Open it and look at the prices. Nothing was changed.');
    await client.query(
      `update events set price_cents = coalesce(price_cents, 0), member_price_cents = coalesce(member_price_cents, 0), non_member_price_cents = coalesce(non_member_price_cents, 0) where id = $1`, [id]);
    if (prices.member == null || prices.guest == null) {
      await client.query(
        `insert into audit_log (actor_email, action, entity_type, entity_id, location_id) values ($1, 'event_marked_free', 'event', $2, $3)`, [actor.email, id, event.locationId]);
    }
    return { status: 200, body: { id, free: true, persisted: true, charges: false } };
  });
}

function adminEventListRow(selling: Set<string>, row: Record<string, unknown>) {
  const allSchools = row.all_schools === true || row.location_id == null;
  // A date column arrives as a Date. The screens compare and print plain days.
  return { ...row, ...staffLink(selling, row), starts_on: asDay(row.starts_on), ends_on: asDay(row.ends_on), all_schools: row.all_schools === true, allSchools };
}

/**
 * A public slug unique across events. Reuses uniqueEventSlug: reads the existing
 * slugs that collide with the base and appends -2/-3/... when taken by another row.
 */
async function resolveUniqueSlug(pool: Sql, base: string, selfId: string): Promise<string> {
  const found = await pool.query(
    'select id, slug from events where slug = $1 or slug like $2',
    [base, base + '-%'],
  );
  const taken = new Map<string, string>();
  for (const row of found.rows) {
    if (row.slug) taken.set(String(row.slug), String(row.id));
  }
  return uniqueEventSlug(base, taken, selfId);
}

/**
 * Save an event's price tiers. One that is still there keeps its id, because its limit and the
 * sign-ups that paid for it are counted by that id. One that was taken out is only switched off.
 */
async function saveTiers(pool: Sql, eventId: string, tiers: AdminTier[]): Promise<void> {
  const have = (await pool.query('select id, name from event_price_tiers where event_id = $1 order by active desc, created_at', [eventId])).rows
    .map(row => ({ id: String(row.id), name: str(row.name).trim().toLowerCase() }));
  const kept = new Set<string>();
  for (const t of tiers) {
    const match = have.find(row => row.id === t.id && !kept.has(row.id))
      || have.find(row => row.name === t.name.toLowerCase() && !kept.has(row.id) && !tiers.some(other => other.id === row.id));
    const values = [t.name, t.amountCents, t.memberOnly, t.capacity, t.sort, t.active];
    if (match) {
      kept.add(match.id);
      await pool.query(
        `update event_price_tiers set name = $2, amount_cents = $3, member_only = $4, capacity = $5, sort = $6, active = $7 where id = $1`,
        [match.id, ...values],
      );
    } else {
      await pool.query(
        `insert into event_price_tiers (event_id, name, amount_cents, member_only, capacity, sort, active)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [eventId, ...values],
      );
    }
  }
  const gone = have.filter(row => !kept.has(row.id)).map(row => row.id);
  if (gone.length) await pool.query('update event_price_tiers set active = false where id = any($1::uuid[])', [gone]);
}

/** INSERT a new events row. published=false, registered=0 (preview / no booking). */
async function insertEvent(pool: Sql, event: AdminEvent, slug: string | null): Promise<string> {
  const placeholders = INSERT_COLUMNS.map((_, i) => '$' + (i + 1)).join(', ');
  const inserted = await pool.query(
    `insert into events (${INSERT_COLUMNS.join(', ')}, published, registered)
     values (${placeholders}, false, 0)
     returning id`,
    writeParams(event, slug),
  );
  return inserted.rows[0].id as string;
}

/**
 * "Does not block private lessons", when the form sent it. Not one of the mapped columns: an edit that
 * leaves it out, and a database without migration 314, keep what is stored.
 */
async function saveLessonBlock(db: Sql, id: string, value: unknown): Promise<void> {
  if (value === undefined || value === null) return;
  const blocks = boolFlag(value, 'bad_blocks_lessons', 'Blocks private lessons');
  if (await lessonBlockMarkKnown(db)) await db.query(`update events set blocks_lessons = $2 where id = $1`, [id, blocks]);
}

/** UPDATE every mapped column on an existing events row, keyed on its id. */
async function updateEvent(pool: Sql, id: string, event: AdminEvent, slug: string | null): Promise<void> {
  const sets = INSERT_COLUMNS.map((col, i) => `${col} = $${i + 2}`).join(', ');
  await pool.query(
    `update events set ${sets} where id = $1`,
    [id, ...writeParams(event, slug)],
  );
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
                member_price_cents, non_member_price_cents, photo_url,
                featured, hidden_from_students, spots_display, rank_advancement, tournament, slug, published, registered, custom_fields, all_schools,
                audience, cancelled_at, instructor_id
         from events order by starts_on nulls last, name`,
        [],
      );
      const selling = await goNinjaSelling(pool, rows.rows);
      return { status: 200, body: { events: rows.rows.map(row => adminEventListRow(selling, row)), persisted: true, charges: false } };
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
      rankAdvancement: false,
      tournament: false,
      published: row.published,
      allSchools: !row.locationId,
    }));
    return { status: 200, body: { events: sample, persisted: false, charges: false } };
  }

  // POST /v1/events/admin — create.
  if (method === 'POST' && parts.length === 3) {
    const event = normalizeAdminEvent(input.body as AdminEventInput);
    if (!enabled) {
      return { status: 200, body: { event: adminEventView(event, null, false), persisted: false, charges: false } };
    }
    assertEventSchool(actor, event.locationId);
    const { id, slug, selling } = await withTx(pool, async client => {
      const selling = await goNinjaSelling(client, [pageRow(event)]);
      const slug = hasNoEventPage(selling, pageRow(event)) ? null : await linkFor(client, '__new__', event.name, event.startsOn);
      const id = await insertEvent(client, event, slug);
      await saveLessonBlock(client, id, (input.body as AdminEventInput).blocksLessons);
      await saveTiers(client, id, event.tiers);
      return { id, slug, selling };
    });
    return { status: 201, body: { event: adminEventView(event, id, true, slug, false, selling), persisted: true, charges: false } };
  }

  // PATCH /v1/events/admin/:id — edit (full re-validate, keyed on id).
  if (method === 'PATCH' && parts.length === 4) {
    const id = assertUuid(str(parts[3]));
    const form = input.body as AdminEventInput;
    if (form.published !== undefined && form.name === undefined && form.title === undefined) {
      if (!enabled) return { status: 200, body: { id, persisted: false, charges: false } };
      return setPublished(pool, actor, id, form.published);
    }
    if (input.body.free === true && form.name === undefined && form.title === undefined) {
      return enabled ? setFree(pool, actor, id) : { status: 200, body: { id, persisted: false, charges: false } };
    }
    const event = normalizeAdminEvent(form);
    if (!enabled) {
      return { status: 200, body: { event: adminEventView(event, id, false), persisted: false, charges: false } };
    }
    assertEventSchool(actor, event.locationId);
    return withTx(pool, async client => {
      const stored = await storedEvent(client, id);
      assertEventSchool(actor, stored.locationId);
      // A field the form did not send keeps its saved value.
      if (!event.allSchoolsSpecified) event.allSchools = stored.allSchools;
      if (form.purpose === undefined) event.purpose = stored.purpose;
      if (form.customFields === undefined) event.customFields = stored.customFields;
      if (event.lvlupPortal == null) event.lvlupPortal = stored.lvlupPortal;
      event.audience ??= stored.audience;
      if (stored.published && isPrivateBooking({ instructor_id: stored.instructorId, name: event.name })) {
        throw new CrmError(409, 'private_booking', 'A private lesson or a birthday party cannot be published. Change this event to a draft first. Nothing was saved.');
      }
      // A link families may already have must keep working, also while the event is back to a draft.
      // Until it is published the link follows the name and the day.
      const selling = await goNinjaSelling(client, [pageRow(event)]);
      const slug = stored.slug && stored.linkShared ? stored.slug
        : hasNoEventPage(selling, { ...pageRow(event), instructor_id: stored.instructorId }) ? null : await linkFor(client, id, event.name, event.startsOn);
      await updateEvent(client, id, event, slug);
      await saveLessonBlock(client, id, form.blocksLessons);
      if (form.tiers !== undefined) await saveTiers(client, id, event.tiers);
      return { status: 200, body: { event: adminEventView(event, id, true, slug, stored.published, selling), persisted: true, charges: false } };
    });
  }

  // DELETE /v1/events/admin/:id — delete the event record.
  if (method === 'DELETE' && parts.length === 4) {
    const id = assertUuid(str(parts[3]));
    if (!enabled) {
      return { status: 200, body: { id, deleted: false, persisted: false, charges: false } };
    }
    await withTx(pool, async client => {
      assertEventSchool(actor, (await storedEvent(client, id)).locationId);
      try {
        await client.query('delete from events where id = $1', [id]);
      } catch (err) {
        if ((err as { code?: string }).code !== '23503') throw err;
        throw new CrmError(409, 'has_signups', 'People are signed up for this event, so it was not deleted. Change it to a draft to hide it from families.');
      }
    });
    return { status: 200, body: { id, deleted: true, persisted: true, charges: false } };
  }

  throw new CrmError(405, 'method_not_allowed', 'Use GET, POST, PATCH, or DELETE.');
}
