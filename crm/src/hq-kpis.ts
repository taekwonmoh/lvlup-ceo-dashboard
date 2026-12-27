/**
 * HQ Home owner dashboard — READ-ONLY per-brand KPI summary (hq-kpis).
 *
 * The real backend for the owner's HQ Home mock (crm/src/home.ts is the fixture
 * design spec; this is the live, actor-scoped aggregation that replaces it). It
 * reads these things the mock shows and returns them per brand:
 *
 *   1. Revenue by category, current month, per brand. The owner's categories:
 *        LVLUP   : tuition, events, merchandise, private_lessons
 *        Go Ninja: afterschool, summer_camp, misc_events, mvmt_academy, merch,
 *                  birthday_parties
 *   2. Today's class slate / who's-teaching-where (class_sessions + templates).
 *   3. Upcoming events (next ~30 days) with fill % = registered ÷ capacity.
 *   4. Birthdays-in-class: students whose birthday lands on a day their school
 *      holds a class they're enrolled in, over a short look-ahead window — the
 *      celebrate-in-class heads-up, NOT a generic birthday feed (see below).
 *
 * It is strictly READ-ONLY: it SELECTs from shipped tables and never INSERTs,
 * UPDATEs, DELETEs, charges a card, calls a gateway, or enables anything. Because
 * it is read-only staff data it needs NO feature flag (documented here and on the
 * route); nothing it does has a live side effect to gate.
 *
 * ---------------------------------------------------------------------------
 * Revenue source → bucket mapping
 * ---------------------------------------------------------------------------
 * The one recorded-revenue ledger with both a location and a date is
 * `invoice_lines` joined to `invoices` (migration 001). We count lines on
 * NON-shadow invoices whose status is 'open' or 'paid' (billed revenue); 'draft',
 * 'void', and 'uncollectible' are not revenue and are excluded, and shadow /
 * parallel-run invoices (shadow=true) are excluded. The invoice month is taken
 * from created_at in America/Chicago. Brand is derived from the invoice's
 * location via brandForLocation() (the canonical rule), never trusted from a
 * free-text column.
 *
 * `invoice_lines.kind` (the line_kind enum) maps onto the owner's brand buckets:
 *
 *   line_kind                                   LVLUP bucket      Go Ninja bucket
 *   tuition, proration, notice_tuition,
 *   prepaid, upgrade, hold_fee  (membership)  → tuition           mvmt_academy
 *   retail                      (pro shop)    → merchandise       merch
 *   party                       (party line)  → events            birthday_parties
 *   refund_credit + any future/unmapped kind  → events*           misc_events*
 *
 *   (* = the brand's catch-all bucket, per the spec: a revenue source that does
 *    not map to a named bucket lands in the catch-all. LVLUP's catch-all is
 *    `events`; Go Ninja's is `misc_events`. refund_credit is a credit, so it
 *    nets DOWN the catch-all.)
 *
 * Buckets with NO contributing source in the data are returned as `null`, not a
 * fabricated figure:
 *   LVLUP    : private_lessons  (no line_kind records a private lesson sale)
 *   Go Ninja : afterschool, summer_camp  (afterschool has no ledger line; camp
 *              registrations are PREVIEW / no-charge — migration 061 pins
 *              charged=false — so no settled camp revenue exists to report)
 * A bucket that HAS a source but no rows this month is a derived 0, not null.
 *
 * Deliberately NOT used as realized revenue: `pro_shop_orders` (preview only,
 * charged=false by DB CHECK) and `camp_registrations` (preview_authorized, never
 * settled). The merch signal is the `retail` invoice line, not the preview order.
 * The `events` table's registered×price is a PROJECTION, not collected revenue,
 * so it feeds the fill-% KPI only, never a revenue bucket.
 */
import { assertStaff, canSeeLocation, moneyPart, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { addSums, collectedOf, collectedRevenue, NO_MONEY, readSums, summaryKind, type Collected, type MoneySums } from './collected-revenue.ts';
import { brandForLocation } from './events.ts';
import { chicagoToday } from './dates.ts';
import { canSeeRevenue } from './desk-vitals.ts';
import { CrmError } from './errors.ts';
import type { SqlPool } from './query.ts';

export type Brand = 'lvlup' | 'goninja';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------------------
// Buckets and the kind → bucket mapping (see the file header).
// ---------------------------------------------------------------------------

export const LVLUP_BUCKETS = ['tuition', 'events', 'merchandise', 'private_lessons'] as const;
export const GONINJA_BUCKETS = ['afterschool', 'summer_camp', 'misc_events', 'mvmt_academy', 'merch', 'birthday_parties'] as const;

export type LvlupBucket = typeof LVLUP_BUCKETS[number];
export type GoninjaBucket = typeof GONINJA_BUCKETS[number];

/** Membership-tuition line kinds, shared by both brands. */
const MEMBERSHIP_KINDS = ['tuition', 'proration', 'notice_tuition', 'prepaid', 'upgrade', 'hold_fee'];

type BrandMapping = {
  /** All buckets for this brand, in display order. */
  buckets: readonly string[];
  /** kind → bucket. A kind not here falls to catchAll. */
  kindTo: Record<string, string>;
  /** Where an unmapped / refund_credit line lands. */
  catchAll: string;
  /** Buckets with no contributing source → always null. */
  nullBuckets: readonly string[];
};

function membershipMap(target: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kind of MEMBERSHIP_KINDS) out[kind] = target;
  return out;
}

const MAPPING: Record<Brand, BrandMapping> = {
  lvlup: {
    buckets: LVLUP_BUCKETS,
    kindTo: { ...membershipMap('tuition'), retail: 'merchandise', party: 'events', private_lessons: 'private_lessons' },
    catchAll: 'events',
    nullBuckets: ['private_lessons'],
  },
  goninja: {
    buckets: GONINJA_BUCKETS,
    kindTo: {
      ...membershipMap('mvmt_academy'), retail: 'merch', party: 'birthday_parties',
      gn_classes: 'mvmt_academy', gn_retail: 'merch', gn_parties: 'birthday_parties',
      gn_after_school: 'afterschool', gn_summer_camp: 'summer_camp',
    },
    catchAll: 'misc_events',
    nullBuckets: ['afterschool', 'summer_camp'],
  },
};

// ---------------------------------------------------------------------------
// Options + scope.
// ---------------------------------------------------------------------------

export type HqSummaryOptions = {
  actor: Actor | null;
  /** The "as of" day (America/Chicago). Defaults to today. Drives the revenue month, today's slate, and the 30-day event window. */
  asOf?: string;
  /** The HQ location switch: one canonical school id, or several. Omitted ⇒ admin sees all, other staff see their granted schools. */
  locationScope?: string | string[] | null;
  /** Birthdays-in-class look-ahead (days, incl. asOf). Default 7, clamped 1..31. */
  birthdayWindowDays?: number;
};

function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

/**
 * Resolve the location filter, strictly inside the actor's scope.
 *   returns null  → no filter (admin, every school)
 *   returns [...] → restrict to these canonical ids (never empty when a scope was asked for)
 * A named school must be canonical (else 400) and visible to the actor (else 404).
 */
function resolveScope(actor: Actor, locationScope: string | string[] | null | undefined): string[] | null {
  const raw = locationScope == null ? [] : Array.isArray(locationScope) ? locationScope : [locationScope];
  const named = raw.map(s => String(s || '').trim()).filter(Boolean);
  if (named.length) {
    const unique = [...new Set(named)];
    for (const loc of unique) {
      if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
      if (!canSeeLocation(actor, loc)) throw new CrmError(404, 'not_found', 'Not found.');
    }
    return unique;
  }
  if (actor.role === 'admin') return null;
  return actor.locationIds.slice();
}

/** Brands present in the resolved scope (both when the scope is the whole org). */
function brandsInScope(scope: string[] | null): Brand[] {
  if (scope === null) return ['lvlup', 'goninja'];
  const set = new Set<Brand>();
  for (const loc of scope) set.add(brandForLocation(loc));
  // Keep a stable display order.
  return (['lvlup', 'goninja'] as Brand[]).filter(b => set.has(b));
}

// ---------------------------------------------------------------------------
// Month + day helpers (America/Chicago calendar math, no Date tz surprises).
// ---------------------------------------------------------------------------

function monthWindow(asOf: string): { start: string; nextStart: string } {
  const [y, m] = asOf.split('-').map(Number);
  const start = `${y}-${String(m).padStart(2, '0')}-01`;
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const nextStart = `${ny}-${String(nm).padStart(2, '0')}-01`;
  return { start, nextStart };
}

function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function asDay(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value);
  const m = text.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function asInstant(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

// ---------------------------------------------------------------------------
// Revenue — current month, per brand, bucketed.
// ---------------------------------------------------------------------------

type RevenueCell = { locationId: string; kind: string } & MoneySums;

/** `collected` is for the brand as a whole: what families paid, with sales tax and card fees. */
type BrandRevenue = { byCategory: Record<string, number | null>; totalCents: number; collected: Collected };

function emptyBuckets(brand: Brand): Record<string, number | null> {
  const map = MAPPING[brand];
  const out: Record<string, number | null> = {};
  for (const bucket of map.buckets) {
    out[bucket] = map.nullBuckets.includes(bucket) ? null : 0;
  }
  return out;
}

function foldRevenue(rows: RevenueCell[], brands: Brand[]): Record<string, BrandRevenue> {
  const buckets: Record<Brand, Record<string, number | null>> = {
    lvlup: emptyBuckets('lvlup'),
    goninja: emptyBuckets('goninja'),
  };
  const sums: Record<Brand, MoneySums> = { lvlup: NO_MONEY, goninja: NO_MONEY };
  for (const row of rows) {
    const brand = brandForLocation(row.locationId);
    if (!brands.includes(brand)) continue;
    const map = MAPPING[brand];
    const bucket = map.kindTo[row.kind] ?? map.catchAll;
    const prior = buckets[brand][bucket];
    // A null bucket has no figure until a payment in that category comes in.
    buckets[brand][bucket] = (prior ?? 0) + row.cents;
    sums[brand] = addSums(sums[brand], row);
  }
  const out: Record<string, BrandRevenue> = {};
  for (const brand of brands) {
    // Every row went into one bucket, so this is the buckets added up.
    out[brand] = { byCategory: buckets[brand], totalCents: sums[brand].cents, collected: collectedOf(sums[brand]) };
  }
  return out;
}

async function loadRevenue(pool: SqlPool, scope: string[] | null, asOf: string): Promise<RevenueCell[]> {
  const { start, nextStart } = monthWindow(asOf);
  const r = await pool.query(
    `select i.location_id, il.kind, coalesce(sum(il.amount_cents), 0)::bigint as cents
     from invoice_lines il
     join invoices i on i.id = il.invoice_id
     where i.shadow = false
       and i.status in ('open', 'paid')
       and ($1::text[] is null or i.location_id = any ($1::text[]))
       and (i.created_at at time zone 'America/Chicago')::date >= $2::date
       and (i.created_at at time zone 'America/Chicago')::date < $3::date
     group by i.location_id, il.kind`,
    [scope, start, nextStart],
  );
  const collected = await collectedRevenue(pool, scope, start, nextStart);
  return [
    ...r.rows.map(row => ({ locationId: String(row.location_id ?? ''), kind: String(row.kind), ...readSums(row) })),
    ...collected.map(({ category, ...row }) => ({ ...row, kind: summaryKind(category) })),
  ].filter(row => isLocationId(row.locationId));
}

// ---------------------------------------------------------------------------
// Today's class slate / who's-teaching-where.
// ---------------------------------------------------------------------------

export type ClassSlot = {
  id: string;
  locationId: string;
  brand: Brand;
  title: string;
  instructor: string | null;
  startsAt: string | null;
  endsAt: string | null;
  capacity: number | null;
  status: string;
};

async function loadClassesToday(pool: SqlPool, scope: string[] | null, asOf: string): Promise<ClassSlot[]> {
  const r = await pool.query(
    `select cs.id, cs.location_id, cs.title, cs.starts_at, cs.ends_at, cs.capacity, cs.status,
            coalesce(cs.substitute_instructor, ct.instructor) as instructor
     from class_sessions cs
     left join class_templates ct on ct.id = cs.template_id
     where cs.status = 'scheduled'
       and ($1::text[] is null or cs.location_id = any ($1::text[]))
       and (cs.starts_at at time zone 'America/Chicago')::date = $2::date
     order by cs.starts_at, cs.title`,
    [scope, asOf],
  );
  return r.rows
    .filter(row => row.location_id != null && isLocationId(String(row.location_id)))
    .map(row => ({
      id: String(row.id),
      locationId: String(row.location_id),
      brand: brandForLocation(String(row.location_id)),
      title: String(row.title ?? ''),
      instructor: row.instructor == null || String(row.instructor).trim() === '' ? null : String(row.instructor),
      startsAt: asInstant(row.starts_at),
      endsAt: asInstant(row.ends_at),
      capacity: row.capacity == null ? null : Number(row.capacity),
      status: String(row.status),
    }));
}

// ---------------------------------------------------------------------------
// Upcoming events (next ~30 days) with fill %.
// ---------------------------------------------------------------------------

export type UpcomingEvent = {
  id: string;
  locationId: string | null;
  brand: Brand | null;
  name: string;
  eventType: string;
  startsOn: string | null;
  endsOn: string | null;
  capacity: number | null;
  registered: number;
  /** registered ÷ capacity, 0..1 rounded to 3 dp. null when capacity is null/0 (unbounded). */
  fill: number | null;
};

const EVENT_WINDOW_DAYS = 30;

async function loadUpcomingEvents(pool: SqlPool, scope: string[] | null, asOf: string): Promise<UpcomingEvent[]> {
  const through = addDays(asOf, EVENT_WINDOW_DAYS);
  const r = await pool.query(
    `select id, location_id, name, event_type, starts_on, ends_on, capacity, registered
     from events
     where starts_on is not null
       and starts_on >= $2::date and starts_on <= $3::date
       and ($1::text[] is null or location_id = any ($1::text[]))
     order by starts_on, name`,
    [scope, asOf, through],
  );
  return r.rows.map(row => {
    const loc = row.location_id == null ? null : String(row.location_id);
    const capacity = row.capacity == null ? null : Number(row.capacity);
    const registered = Math.max(0, Number(row.registered) || 0);
    const fill = capacity == null || capacity === 0 ? null : Math.round(Math.min(1, registered / capacity) * 1000) / 1000;
    return {
      id: String(row.id),
      locationId: loc,
      brand: loc && isLocationId(loc) ? brandForLocation(loc) : null,
      name: String(row.name ?? ''),
      eventType: String(row.event_type ?? 'other'),
      startsOn: asDay(row.starts_on),
      endsOn: asDay(row.ends_on),
      capacity,
      registered,
      fill,
    };
  });
}

// ---------------------------------------------------------------------------
// Birthdays that land on a class day (the celebrate-in-class heads-up).
// ---------------------------------------------------------------------------
//
// The owner does NOT want a generic "upcoming birthdays" feed. This surfaces
// ONLY the students whose birthday falls on a date the studio actually holds a
// class they attend — so an instructor gets a heads-up to celebrate the kid who
// is in the room that day.
//
// v1 match (birthday ∩ class-day): a member appears for date D in the window
// when ALL hold —
//   - the member is active (members.status='active') with an active membership
//     (memberships.status='active'), and has a birth_date;
//   - D's month+day equals the member's birth month+day (a leap-day birthday
//     only matches an actual Feb 29 in the window);
//   - the member's SCHOOL holds an active class template on D's weekday whose
//     program is one the member is enrolled in (plans.program via the active
//     membership). class_templates.weekday is the getUTCDay() convention
//     (0=Sunday … 6=Saturday), same as the rest of the scheduler.
// The weekly timetable only decides who is on the list. It does not know about holidays
// or who is coming, so the "In class today" badge needs `inClass`: a booking in a class
// that is still on that day, or a check-in that day.

export type BirthdayClass = { title: string; program: string; startLocal: string | null };

export type BirthdayInClass = {
  memberId: string;
  name: string;
  locationId: string;
  brand: Brand;
  /** The class/birthday date inside the window (YYYY-MM-DD). */
  date: string;
  /** 0=Sunday … 6=Saturday (getUTCDay convention; matches class_templates.weekday). */
  weekday: number;
  /** Age the student turns on that date, or null when the birth year is unreadable. */
  turnsAge: number | null;
  /** The matching class template(s) that meet that day, for the "which class" line. */
  classes: BirthdayClass[];
  /**
   * True only when the student is booked into a class that is really on that day, or is
   * already checked in. The weekly timetable alone does not know about closed days.
   */
  inClass: boolean;
};

/** Default heads-up window: today plus the next 6 days. Clamped to 1..31. */
export const BIRTHDAY_WINDOW_DAYS = 7;

function clampWindow(days: number | undefined): number {
  if (days == null || !Number.isFinite(days)) return BIRTHDAY_WINDOW_DAYS;
  return Math.max(1, Math.min(31, Math.trunc(days)));
}

function weekdayOf(iso: string): number {
  return new Date(iso + 'T12:00:00Z').getUTCDay();
}

type BirthdayMember = {
  id: string;
  firstName: string;
  lastName: string;
  preferredName: string | null;
  locationId: string;
  /** YYYY-MM-DD. */
  birthDate: string;
  programs: string[];
};

type BirthdayTemplate = {
  locationId: string;
  program: string;
  weekday: number;
  title: string;
  startLocal: string | null;
};

async function loadActiveMembersWithPrograms(pool: SqlPool, scope: string[] | null): Promise<BirthdayMember[]> {
  const r = await pool.query(
    `select m.id, m.first_name, m.last_name, m.preferred_name, m.location_id,
            to_char(m.birth_date, 'YYYY-MM-DD') as birth_date,
            array_agg(distinct pl.program::text) as programs
     from members m
     join membership_members mm on mm.member_id = m.id
     join memberships ms on ms.id = mm.membership_id
     join plans pl on pl.id = ms.plan_id
     where m.status = 'active'
       and ms.status = 'active'
       and m.birth_date is not null
       and ($1::text[] is null or m.location_id = any ($1::text[]))
     group by m.id, m.first_name, m.last_name, m.preferred_name, m.location_id, m.birth_date`,
    [scope],
  );
  return r.rows
    .filter(row => row.location_id != null && isLocationId(String(row.location_id)))
    .map(row => ({
      id: String(row.id),
      firstName: String(row.first_name ?? ''),
      lastName: String(row.last_name ?? ''),
      preferredName: row.preferred_name == null || String(row.preferred_name).trim() === '' ? null : String(row.preferred_name),
      locationId: String(row.location_id),
      birthDate: asDay(row.birth_date) ?? '',
      programs: Array.isArray(row.programs) ? row.programs.map((p: unknown) => String(p)).filter(Boolean) : [],
    }))
    .filter(row => DATE_RE.test(row.birthDate));
}

async function loadActiveTemplates(pool: SqlPool, scope: string[] | null): Promise<BirthdayTemplate[]> {
  const r = await pool.query(
    `select location_id, program::text as program, weekday, title,
            to_char(start_local, 'HH24:MI') as start_local
     from class_templates
     where active = true
       and ($1::text[] is null or location_id = any ($1::text[]))`,
    [scope],
  );
  return r.rows
    .filter(row => row.location_id != null && isLocationId(String(row.location_id)))
    .map(row => ({
      locationId: String(row.location_id),
      program: String(row.program ?? ''),
      weekday: Number(row.weekday),
      title: String(row.title ?? ''),
      startLocal: row.start_local == null || String(row.start_local).trim() === '' ? null : String(row.start_local),
    }));
}

function memberName(m: BirthdayMember): string {
  const first = m.preferredName || m.firstName;
  return [first, m.lastName].map(s => String(s).trim()).filter(Boolean).join(' ') || m.firstName || 'Student';
}

/**
 * Pure intersection: the birthdays that coincide with a class day in
 * [asOf, asOf + windowDays - 1]. Exported so it can be unit-tested without a DB.
 * Each member appears at most once (a month+day recurs at most once in <=31 days).
 */
export function birthdaysInClass(
  members: BirthdayMember[],
  templates: BirthdayTemplate[],
  asOf: string,
  windowDays: number,
): BirthdayInClass[] {
  const span = clampWindow(windowDays);
  const out: BirthdayInClass[] = [];
  for (let i = 0; i < span; i++) {
    const date = addDays(asOf, i);
    const monthDay = date.slice(5); // MM-DD
    const dow = weekdayOf(date);
    for (const m of members) {
      if (m.birthDate.slice(5) !== monthDay) continue;
      const classes = templates
        .filter(t => t.locationId === m.locationId && t.weekday === dow && m.programs.includes(t.program))
        .map(t => ({ title: t.title, program: t.program, startLocal: t.startLocal }))
        .sort((a, b) =>
          (a.startLocal ?? '').localeCompare(b.startLocal ?? '') || a.title.localeCompare(b.title));
      if (!classes.length) continue;
      const birthYear = Number(m.birthDate.slice(0, 4));
      const turnsAge = Number.isFinite(birthYear) ? Number(date.slice(0, 4)) - birthYear : null;
      out.push({
        memberId: m.id,
        name: memberName(m),
        locationId: m.locationId,
        brand: brandForLocation(m.locationId),
        date,
        weekday: dow,
        turnsAge,
        classes,
        inClass: false, // loadBirthdaysInClass fills this in from bookings and check-ins
      });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
}

async function loadBirthdaysInClass(pool: SqlPool, scope: string[] | null, asOf: string, windowDays: number): Promise<BirthdayInClass[]> {
  const [members, templates] = await Promise.all([
    loadActiveMembersWithPrograms(pool, scope),
    loadActiveTemplates(pool, scope),
  ]);
  const rows = birthdaysInClass(members, templates, asOf, windowDays);
  if (!rows.length) return rows;
  const attending = await loadAttending(pool, rows.map(row => row.memberId), asOf, addDays(asOf, clampWindow(windowDays) - 1));
  return rows.map(row => ({ ...row, inClass: attending.has(row.memberId + '|' + row.date) }));
}

/** The days these students are booked into a class that is still on, or checked in. */
async function loadAttending(pool: SqlPool, memberIds: string[], from: string, through: string): Promise<Set<string>> {
  const r = await pool.query(
    `select b.member_id, to_char(cs.starts_at at time zone 'America/Chicago', 'YYYY-MM-DD') as day
     from bookings b join class_sessions cs on cs.id = b.session_id
     where b.member_id = any ($1::uuid[])
       and b.status = 'booked'
       and cs.status = 'scheduled'
       and (cs.starts_at at time zone 'America/Chicago')::date between $2::date and $3::date
     union
     select a.member_id, to_char(a.attended_on, 'YYYY-MM-DD') as day
     from attendance a
     where a.member_id = any ($1::uuid[])
       and a.status in ('present', 'late')
       and a.attended_on between $2::date and $3::date`,
    [memberIds, from, through],
  );
  return new Set(r.rows.map(row => String(row.member_id) + '|' + String(row.day)));
}

// ---------------------------------------------------------------------------
// hqSummary — the one read-only aggregation.
// ---------------------------------------------------------------------------

export type HqSummary = {
  asOf: string;
  scope: string[] | null;
  brands: Brand[];
  revenueMonth: { from: string; through: string };
  revenue: Record<string, BrandRevenue>;
  classesToday: ClassSlot[];
  upcomingEvents: UpcomingEvent[];
  /** Students whose birthday coincides with a class day in the look-ahead window. */
  birthdaysInClass: BirthdayInClass[];
  readOnly: true;
  live: false;
};

export async function hqSummary(pool: SqlPool, opts: HqSummaryOptions): Promise<HqSummary> {
  const actor = requireStaff(opts.actor);
  const asOf = opts.asOf && DATE_RE.test(opts.asOf) ? opts.asOf : chicagoToday();
  const scope = resolveScope(actor, opts.locationScope);
  const brands = brandsInScope(scope);
  const birthdayWindow = clampWindow(opts.birthdayWindowDays);
  // The money side can reach fewer of these schools than the classes and events do.
  const money = actor ? moneyPart(actor, scope) : scope;

  const [revenueRows, classesToday, upcomingEvents, birthdays] = await Promise.all([
    money?.length === 0 ? Promise.resolve([]) : loadRevenue(pool, money, asOf),
    loadClassesToday(pool, scope, asOf),
    loadUpcomingEvents(pool, scope, asOf),
    loadBirthdaysInClass(pool, scope, asOf, birthdayWindow),
  ]);

  const { start, nextStart } = monthWindow(asOf);
  return {
    asOf,
    scope,
    brands,
    revenueMonth: { from: start, through: addDays(nextStart, -1) },
    revenue: foldRevenue(revenueRows, brands),
    classesToday,
    upcomingEvents,
    birthdaysInClass: birthdays,
    readOnly: true,
    live: false,
  };
}

// ---------------------------------------------------------------------------
// Route — GET /v1/hq/summary (staff-scoped, read-only, no flag).
// ---------------------------------------------------------------------------

export function isHqSummaryPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'hq' && parts[2] === 'summary';
}

export async function handleHqSummary(ctx: {
  search: URLSearchParams;
  actor: Actor | null;
  pool: SqlPool;
}): Promise<{ status: number; body: unknown }> {
  const asOf = ctx.search.get('asOf') || undefined;
  // Accept either ?locationId=waunakee (the switch) or repeated ?location=…; both are optional.
  const locationScope =
    ctx.search.getAll('locationId').concat(ctx.search.getAll('location')).filter(Boolean);
  const birthdayDaysRaw = ctx.search.get('birthdayDays');
  const birthdayWindowDays = birthdayDaysRaw != null && /^\d+$/.test(birthdayDaysRaw)
    ? Number(birthdayDaysRaw)
    : undefined;
  const body = await hqSummary(ctx.pool, {
    actor: ctx.actor,
    asOf,
    locationScope: locationScope.length ? locationScope : null,
    birthdayWindowDays,
  });
  const noMoneyHere = !!ctx.actor?.moneySchools && !moneyPart(ctx.actor, body.scope)?.length;
  if (noMoneyHere || (ctx.actor && !canSeeRevenue(ctx.actor))) {
    return {
      status: 200,
      body: { ...body, revenue: {}, revenueHidden: true },
    };
  }
  return { status: 200, body: ctx.actor?.moneySchools ? { ...body, revenueSchools: moneyPart(ctx.actor, body.scope) } : body };
}
