/**
 * Events importer: carry FUTURE events from the current dashboard's Firebase
 * `ceo/events` node into the CRM `events` table.
 *
 * Preview / no-charge. This copies event RECORDS only. It never registers a
 * member, never charges a card, and never publishes an event (imported rows land
 * with published=false). It is idempotent on the Firebase event key, recorded as
 * an `external_ids` crosswalk (system `firebase_events`): a re-run updates changed
 * fields and inserts nothing new, and it never deletes.
 *
 * `parseCeoEvents` is pure: it takes a parsed `ceo/events` JSON snapshot (an object
 * keyed by event id — I cannot read live Firebase here, it is auth-gated) and an
 * `asOf` day, keeps only future events, and routes the rest to `skipped` with a
 * typed reason. It never throws on a malformed row.
 */
import { normalizeEventType, STUDIO_LOCATIONS, type PortalEventType } from './cross-brand-events.ts';
import { brandForLocation, type EventKind } from './events.ts';
import { locationIdFromName } from './gymdesk.ts';
import { assertStaff, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { SqlPool, Sql } from './query.ts';

/** The crosswalk system that makes a re-run idempotent on the Firebase key. */
export const FIREBASE_EVENTS_SYSTEM = 'firebase_events';

export type EventSkipReason = 'past' | 'no_title' | 'no_date' | 'bad_location';

export type NormalizedEvent = {
  /** The Firebase `ceo/events/{key}` key — the idempotency anchor. */
  externalId: string;
  title: string;
  /** Null for a company-wide event with no `loc`. */
  locationId: string | null;
  /** Null when there is no location to derive a brand from. */
  brand: 'lvlup' | 'goninja' | null;
  /** Portal-facing kind (may be summer_camp / pno). */
  kind: PortalEventType;
  /** The value written to events.event_type (base check-constraint set). */
  dbKind: EventKind;
  startsOn: string;
  endsOn: string | null;
  description: string | null;
  capacity: number | null;
  memberPriceCents: number | null;
  nonMemberPriceCents: number | null;
  priceCents: number | null;
};

export type SkippedEvent = {
  key: string;
  reason: EventSkipReason;
  title: string | null;
};

export type ParseResult = {
  events: NormalizedEvent[];
  skipped: SkippedEvent[];
};

export type ImportOutcome = 'imported' | 'updated' | 'unchanged' | 'skipped';

export type EventImportRow = {
  key: string;
  outcome: ImportOutcome;
  eventId?: string;
  reason?: EventSkipReason;
};

export type ImportResult = {
  imported: number;
  updated: number;
  unchanged: number;
  skipped: number;
  rows: EventImportRow[];
  /** Always false: this importer never registers or charges. */
  charges: boolean;
};

/**
 * The Portal kind is richer than the base events.event_type CHECK (which has no
 * summer_camp / pno). Fold those onto the nearest base kind for the column.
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

/**
 * Map a raw `loc`/`location` to a canonical id. Accepts a canonical id already
 * (including the camelCase goninjaW / goninjaV), a lowercased canonical id, and a
 * school name via the shared gymdesk alias map (east madison / eastmadison →
 * eastmad, never `eastmadison`). Returns '' when it cannot be placed.
 */
export function normalizeLocationId(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (CANONICAL.has(raw)) return raw;
  const lower = raw.toLowerCase();
  // A lowercased canonical id (e.g. "goninjaw" for goninjaW).
  for (const id of CANONICAL) {
    if (id.toLowerCase() === lower) return id;
  }
  const byName = locationIdFromName(raw);
  if (byName) return byName;
  // A couple of common hyphen/space variants the gymdesk map omits.
  const collapsed = lower.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (collapsed !== lower) {
    const retry = locationIdFromName(collapsed);
    if (retry) return retry;
  }
  return '';
}

/** Parse a Firebase date value (day string, ISO datetime, or epoch ms/s) to YYYY-MM-DD. */
export function toDay(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  const text = String(value).trim();
  const dayMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (dayMatch) return `${dayMatch[1]}-${dayMatch[2]}-${dayMatch[3]}`;
  if (/^\d{10,}$/.test(text)) return toDay(Number(text));
  const parsed = Date.parse(text);
  if (!Number.isNaN(parsed)) return new Date(parsed).toISOString().slice(0, 10);
  return null;
}

function firstString(...values: unknown[]): string {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function firstDay(...values: unknown[]): string | null {
  for (const v of values) {
    const day = toDay(v);
    if (day) return day;
  }
  return null;
}

function cents(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

type RawCeoEvent = Record<string, unknown>;

/**
 * Normalize one Firebase `ceo/events` row. Returns a NormalizedEvent or a typed
 * skip reason. Future-only filtering is applied by the caller so `parseCeoEvents`
 * can report `past` distinctly.
 */
function normalizeOne(key: string, raw: RawCeoEvent): NormalizedEvent | { reason: EventSkipReason; title: string | null } {
  // The live dashboard (`ceo/events`) stores the title in `event`; `name`/`title`
  // are only used by a couple of hand-entered rows. Read `event` first.
  const title = firstString(raw.event, raw.name, raw.title);
  if (!title) return { reason: 'no_title', title: null };

  const startsOn = firstDay(raw.date, raw.startDate, raw.start);
  if (!startsOn) return { reason: 'no_date', title };
  const endsOn = firstDay(raw.end, raw.endDate);

  // A missing/blank `loc` is a legitimate COMPANY-WIDE event (gala, PNO, an
  // invitational, the belt-testing blocks) — it imports with a null location and
  // null brand. Only a loc that IS present but cannot be placed is `bad_location`.
  const rawLoc = raw.loc ?? raw.location ?? raw.locationId ?? raw.school;
  const hasLoc = String(rawLoc ?? '').trim() !== '';
  const locationId = hasLoc ? normalizeLocationId(rawLoc) : null;
  if (hasLoc && !locationId) return { reason: 'bad_location', title };

  const kind = normalizeEventType(firstString(raw.type, raw.kind, raw.eventType));
  const description = firstString(raw.description, raw.blurb, raw.notes) || null;
  const capacity = (() => {
    const n = Number(raw.capacity ?? raw.cap);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  })();
  const memberPriceCents = cents(raw.memberPriceCents ?? raw.memberPrice);
  const nonMemberPriceCents = cents(raw.nonMemberPriceCents ?? raw.nonMemberPrice ?? raw.price ?? raw.priceCents);
  const priceCents = nonMemberPriceCents ?? cents(raw.priceCents ?? raw.price) ?? memberPriceCents;

  return {
    externalId: key,
    title,
    locationId,
    brand: locationId ? brandForLocation(locationId) : null,
    kind,
    dbKind: DB_KIND[kind],
    startsOn,
    endsOn,
    description,
    capacity,
    memberPriceCents,
    nonMemberPriceCents,
    priceCents,
  };
}

/**
 * Pure: read a parsed `ceo/events` snapshot and split into future events (kept,
 * normalized) and skipped rows with a typed reason. Never throws.
 */
export function parseCeoEvents(snapshot: unknown, asOf: string): ParseResult {
  const events: NormalizedEvent[] = [];
  const skipped: SkippedEvent[] = [];
  const asOfDay = toDay(asOf) || asOf;
  if (!snapshot || typeof snapshot !== 'object') return { events, skipped };

  for (const [key, value] of Object.entries(snapshot as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') {
      skipped.push({ key, reason: 'no_title', title: null });
      continue;
    }
    const result = normalizeOne(key, value as RawCeoEvent);
    if ('reason' in result) {
      skipped.push({ key, reason: result.reason, title: result.title });
      continue;
    }
    // Future-only: the later of start / end must be on or after asOf.
    const lastDay = result.endsOn && result.endsOn > result.startsOn ? result.endsOn : result.startsOn;
    if (lastDay < asOfDay) {
      skipped.push({ key, reason: 'past', title: result.title });
      continue;
    }
    events.push(result);
  }
  return { events, skipped };
}

/** The events columns this importer owns, for the idempotent change comparison. */
type StoredEvent = {
  location_id: string | null;
  name: string | null;
  event_type: string | null;
  starts_on: string | null;
  ends_on: string | null;
  capacity: number | null;
  price_cents: number | null;
  description: string | null;
  brand: string | null;
  member_price_cents: number | null;
  non_member_price_cents: number | null;
};

function sameDay(a: string | null, b: string | null): boolean {
  return toDay(a) === toDay(b);
}

function changed(stored: StoredEvent, e: NormalizedEvent): boolean {
  return (
    stored.location_id !== e.locationId ||
    stored.name !== e.title ||
    stored.event_type !== e.dbKind ||
    !sameDay(stored.starts_on, e.startsOn) ||
    !sameDay(stored.ends_on, e.endsOn) ||
    (stored.capacity ?? null) !== e.capacity ||
    (stored.price_cents ?? null) !== e.priceCents ||
    (stored.description ?? null) !== e.description ||
    stored.brand !== e.brand ||
    (stored.member_price_cents ?? null) !== e.memberPriceCents ||
    (stored.non_member_price_cents ?? null) !== e.nonMemberPriceCents
  );
}

async function findEventId(db: Sql, externalId: string): Promise<string | null> {
  const found = await db.query(
    `select entity_id from external_ids
     where system = $1 and entity_type = 'event' and value = $2
     limit 1`,
    [FIREBASE_EVENTS_SYSTEM, externalId],
  );
  return found.rows[0]?.entity_id ?? null;
}

/**
 * UPSERT the future events into the CRM `events` table, keyed on the Firebase
 * event key via `external_ids` (system `firebase_events`). Idempotent: a re-run
 * updates only changed rows and inserts nothing new; it never deletes. Imported
 * rows are published=false (preview). No registration or charge path is touched.
 */
export async function importFutureEvents(
  pool: SqlPool,
  snapshot: unknown,
  opts: { asOf: string },
): Promise<ImportResult> {
  const { events, skipped } = parseCeoEvents(snapshot, opts.asOf);
  const rows: EventImportRow[] = [];
  let imported = 0;
  let updated = 0;
  let unchanged = 0;

  for (const e of events) {
    const existingId = await findEventId(pool, e.externalId);
    if (existingId) {
      const current = await pool.query(
        `select location_id, name, event_type, starts_on, ends_on, capacity, price_cents,
                description, brand, member_price_cents, non_member_price_cents
         from events where id = $1 limit 1`,
        [existingId],
      );
      const stored = current.rows[0] as StoredEvent | undefined;
      if (stored && !changed(stored, e)) {
        unchanged++;
        rows.push({ key: e.externalId, outcome: 'unchanged', eventId: existingId });
        continue;
      }
      await pool.query(
        `update events set
           location_id = $2, name = $3, event_type = $4, starts_on = $5, ends_on = $6,
           capacity = $7, price_cents = $8, description = $9, brand = $10,
           member_price_cents = $11, non_member_price_cents = $12
         where id = $1`,
        [
          existingId, e.locationId, e.title, e.dbKind, e.startsOn, e.endsOn,
          e.capacity, e.priceCents, e.description, e.brand,
          e.memberPriceCents, e.nonMemberPriceCents,
        ],
      );
      updated++;
      rows.push({ key: e.externalId, outcome: 'updated', eventId: existingId });
      continue;
    }

    const inserted = await pool.query(
      `insert into events
         (location_id, name, event_type, starts_on, ends_on, capacity, price_cents,
          description, brand, member_price_cents, non_member_price_cents, published, registered)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, false, 0)
       returning id`,
      [
        e.locationId, e.title, e.dbKind, e.startsOn, e.endsOn, e.capacity, e.priceCents,
        e.description, e.brand, e.memberPriceCents, e.nonMemberPriceCents,
      ],
    );
    const eventId = inserted.rows[0].id as string;
    await pool.query(
      `insert into external_ids (entity_type, entity_id, system, value)
       values ('event', $1, $2, $3)
       on conflict (system, entity_type, value) do nothing`,
      [eventId, FIREBASE_EVENTS_SYSTEM, e.externalId],
    );
    imported++;
    rows.push({ key: e.externalId, outcome: 'imported', eventId });
  }

  for (const s of skipped) {
    rows.push({ key: s.key, outcome: 'skipped', reason: s.reason });
  }

  return {
    imported,
    updated,
    unchanged,
    skipped: skipped.length,
    rows,
    charges: false,
  };
}

/** POST /v1/platform/events/import */
export function isEventsImportPath(method: string, parts: string[]): boolean {
  return (
    method === 'POST' &&
    parts[0] === 'v1' &&
    parts[1] === 'platform' &&
    parts[2] === 'events' &&
    parts[3] === 'import' &&
    parts.length === 4
  );
}

/**
 * Staff/admin-scoped route. Takes a `ceo/events` snapshot JSON (object keyed by
 * event id) under `events` or `snapshot`, or the body itself as the snapshot, and
 * runs `importFutureEvents`. Reads/writes event records only — never a charge or a
 * registration.
 */
export async function handleEventsImport(input: {
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  asOf?: string;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);

  const body = input.body || {};
  const snapshot = (body.events ?? body.snapshot ?? body.ceoEvents ?? body) as unknown;
  const asOf = toDay(input.asOf ?? body.asOf) || new Date().toISOString().slice(0, 10);

  const result = await importFutureEvents(input.pool, snapshot, { asOf });
  return {
    status: 200,
    body: {
      ...result,
      asOf,
      system: FIREBASE_EVENTS_SYSTEM,
      persisted: true,
      charges: false,
    },
  };
}
