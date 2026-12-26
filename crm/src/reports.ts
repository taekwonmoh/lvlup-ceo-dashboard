/**
 * Reports hub — READ-ONLY rolled-up reports (reports).
 *
 * One place for the three rolled-up views the CRM captured data for but never
 * surfaced together:
 *
 *   1. AR aging       — outstanding receivable (open, unpaid invoices) bucketed
 *                       by how long it has been owed: current / 1-30 / 31-60 /
 *                       61-90 / 90+ days, with per-bucket and per-location totals.
 *   2. Attendance     — door check-in counts + a per-day trend over a date range,
 *                       plus each member's longest and current consecutive-day
 *                       attendance streak.
 *   3. Retention      — a point-in-time membership-status rollup (active / hold /
 *                       past-due / cancelled …) with an attrition share, and the
 *                       at-risk students whose recent attendance dropped off their
 *                       own baseline (reuses at-risk's isAtRisk).
 *
 * It is strictly READ-ONLY: every query is a SELECT. Nothing here INSERTs,
 * UPDATEs, DELETEs, charges a card, calls a gateway, or enables anything, so it
 * needs NO feature flag (there is no live side effect to gate). Finance/admin
 * only (assertFinance) and location-scoped, matching the finance routes.
 *
 * The math lives in pure, DB-free helpers (bucketForAge, arAgingFromRows,
 * streakFromDays, attendanceFromRows, retentionFromRows) so the aggregation is
 * unit-tested without a database; the exported DB entry points only fetch the
 * rows those helpers reduce. CSVs reuse financials' toCsv. No new tables: it
 * reads shipped `invoices`, `checkins`, and `memberships` only.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { assertSwitch } from './staff-access.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { toCsv } from './financials.ts';
import { isAtRisk } from './at-risk.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { brandOf } from './productivity.ts';
import { locationLabel } from './tax.ts';
import { assertIsoDate } from './qbo-export.ts';
import type { SqlPool } from './query.ts';

/** Shared read-only posture echoed on every report payload. */
export const REPORTS_OFF = {
  live: false as const,
  charged: false as const,
  readOnly: true as const,
} as const;

export type ReportBrand = 'lvlup' | 'goninja';
export type ReportFormat = 'json' | 'csv';

export type ReportScope = {
  brand: ReportBrand | 'all';
  locationId: string | null;
  locations: string[];
  label: string;
};

function normalizeBrand(raw: unknown): ReportBrand | null {
  const b = (raw == null ? '' : String(raw)).trim().toLowerCase();
  if (b === '' || b === 'all') return null;
  if (b === 'lvlup' || b === 'goninja') return b;
  throw new CrmError(400, 'bad_brand', 'Brand must be lvlup, goninja, or all.');
}

function brandSchools(brand: ReportBrand): string[] {
  return LOCATION_IDS.filter(id => brandOf(id) === brand);
}

/**
 * Which schools a request may read. A single location is validated and
 * scope-checked (404 if the actor cannot see it). A brand (or all) is the set of
 * that brand's schools the actor can see. Throws 403 when none are visible —
 * the same posture the finance routes use.
 */
export function resolveReportScope(actor: Actor, input: { brand?: unknown; locationId?: unknown }): ReportScope {
  const brand = normalizeBrand(input.brand);
  const rawLoc = input.locationId == null ? '' : String(input.locationId).trim();

  if (rawLoc && rawLoc !== 'all') {
    if (!isLocationId(rawLoc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (brand && brandOf(rawLoc) !== brand) {
      throw new CrmError(400, 'brand_location_mismatch', 'That school is not in the chosen brand.');
    }
    if (!canSeeLocation(actor, rawLoc)) throw new CrmError(404, 'not_found', 'Not found.');
    return { brand: brand ?? (brandOf(rawLoc) as ReportBrand), locationId: rawLoc, locations: [rawLoc], label: locationLabel(rawLoc) };
  }

  const base = brand ? brandSchools(brand) : [...LOCATION_IDS];
  const locations = base.filter(id => canSeeLocation(actor, id));
  if (!locations.length) throw new CrmError(403, 'forbidden', 'That scope is outside your schools.');
  return {
    brand: brand ?? 'all',
    locationId: null,
    locations,
    label: brand === 'lvlup' ? 'LVLUP (all schools)' : brand === 'goninja' ? 'Go Ninja (all gyms)' : 'All brands',
  };
}

function assertWindow(from: string, to: string) {
  assertIsoDate(from);
  assertIsoDate(to);
  if (from > to) throw new CrmError(400, 'bad_range', 'The start date has to be on or before the end date.');
}

/** Whole days between two YYYY-MM-DD dates (UTC-anchored so DST never shifts it). */
export function daysBetweenIso(from: string, to: string): number {
  const a = Date.UTC(...(from.split('-').map(Number) as [number, number, number]));
  const b = Date.UTC(...(to.split('-').map(Number) as [number, number, number]));
  return Math.round((b - a) / 86400000);
}

// ---------------------------------------------------------------------------
// AR aging
// ---------------------------------------------------------------------------

export const AR_BUCKETS = ['current', '1-30', '31-60', '61-90', '90+'] as const;
export type ArBucket = typeof AR_BUCKETS[number];

export const AR_BUCKET_LABEL: Record<ArBucket, string> = {
  current: 'Current (not yet due)',
  '1-30': '1–30 days',
  '31-60': '31–60 days',
  '61-90': '61–90 days',
  '90+': '90+ days',
};

/** Age in days → bucket. 0 or negative (not yet due) is "current". */
export function bucketForAge(ageDays: number): ArBucket {
  if (ageDays <= 0) return 'current';
  if (ageDays <= 30) return '1-30';
  if (ageDays <= 60) return '31-60';
  if (ageDays <= 90) return '61-90';
  return '90+';
}

export type ArRow = { locationId: string; balanceCents: number; agedOn: string };

export type ArBucketTotal = { bucket: ArBucket; label: string; count: number; balanceCents: number };
export type ArLocationRow = {
  locationId: string;
  label: string;
  buckets: Record<ArBucket, number>;
  count: number;
  balanceCents: number;
};
export type ArAgingReport = {
  asOf: string;
  scope: ReportScope;
  buckets: ArBucketTotal[];
  byLocation: ArLocationRow[];
  totalCents: number;
  openCount: number;
};

function emptyBuckets(): Record<ArBucket, number> {
  return { current: 0, '1-30': 0, '31-60': 0, '61-90': 0, '90+': 0 };
}

/** Pure: bucket outstanding balances by age as of a date. Ignores non-positive balances. */
export function arAgingFromRows(rows: ArRow[], asOf: string, scope: ReportScope): ArAgingReport {
  const bucketCents = emptyBuckets();
  const bucketCount = emptyBuckets();
  const byLoc = new Map<string, ArLocationRow>();
  let totalCents = 0;
  let openCount = 0;

  for (const row of rows) {
    const cents = Math.round(Number(row.balanceCents) || 0);
    if (cents <= 0) continue;
    const bucket = bucketForAge(daysBetweenIso(row.agedOn, asOf));
    bucketCents[bucket] += cents;
    bucketCount[bucket] += 1;
    totalCents += cents;
    openCount += 1;

    let loc = byLoc.get(row.locationId);
    if (!loc) {
      loc = { locationId: row.locationId, label: locationLabel(row.locationId), buckets: emptyBuckets(), count: 0, balanceCents: 0 };
      byLoc.set(row.locationId, loc);
    }
    loc.buckets[bucket] += cents;
    loc.count += 1;
    loc.balanceCents += cents;
  }

  return {
    asOf,
    scope,
    buckets: AR_BUCKETS.map(b => ({ bucket: b, label: AR_BUCKET_LABEL[b], count: bucketCount[b], balanceCents: bucketCents[b] })),
    byLocation: [...byLoc.values()].sort((a, b) => b.balanceCents - a.balanceCents),
    totalCents,
    openCount,
  };
}

export function arAgingCsv(report: ArAgingReport): string {
  const cols = ['School', ...AR_BUCKETS.map(b => AR_BUCKET_LABEL[b]), 'Open Invoices', 'Total'];
  const money = (c: number) => (c / 100).toFixed(2);
  const rows: Array<Array<string | number>> = report.byLocation.map(loc => [
    loc.label,
    ...AR_BUCKETS.map(b => money(loc.buckets[b])),
    loc.count,
    money(loc.balanceCents),
  ]);
  rows.push([
    'All schools',
    ...report.buckets.map(b => money(b.balanceCents)),
    report.openCount,
    money(report.totalCents),
  ]);
  return toCsv(cols, rows);
}

/**
 * READ-ONLY AR aging. Outstanding = live (non-shadow) invoices still OPEN
 * (unpaid). The age is measured from the invoice's period_end, or its creation
 * date when there is no period, relative to asOf.
 */
export async function arAging(pool: SqlPool, input: { actor: Actor; asOf?: string; brand?: unknown; locationId?: unknown }): Promise<ArAgingReport> {
  assertSwitch(input.actor, 'reports');
  const scope = resolveReportScope(input.actor, input);
  const asOf = (input.asOf && String(input.asOf).trim()) || chicagoToday();
  assertIsoDate(asOf);

  const res = await pool.query(
    `select location_id,
            total_cents,
            coalesce(period_end, (created_at at time zone 'America/Chicago')::date)::text as aged_on
       from invoices
      where status = 'open'
        and shadow = false
        and location_id = any($1::text[])`,
    [scope.locations],
  );
  const rows: ArRow[] = res.rows.map(r => ({
    locationId: String(r.location_id),
    balanceCents: Number(r.total_cents) || 0,
    agedOn: String(r.aged_on).slice(0, 10),
  }));
  return arAgingFromRows(rows, asOf, scope);
}

// ---------------------------------------------------------------------------
// Attendance analytics
// ---------------------------------------------------------------------------

export type CheckinRow = { memberId: string; memberName?: string | null; locationId: string; on: string };

export type StreakResult = { longest: number; current: number };

/**
 * Pure: longest and current consecutive-CALENDAR-DAY streak from a member's
 * check-in days. "current" is a streak that runs up to and includes `endOn`
 * (the report's end date); a gap before endOn makes it 0. Duplicate days count
 * once.
 */
export function streakFromDays(days: Iterable<string>, endOn: string): StreakResult {
  const uniq = [...new Set(days)].sort();
  if (!uniq.length) return { longest: 0, current: 0 };
  let longest = 1;
  let run = 1;
  for (let i = 1; i < uniq.length; i++) {
    run = daysBetweenIso(uniq[i - 1], uniq[i]) === 1 ? run + 1 : 1;
    if (run > longest) longest = run;
  }
  // Current streak: walk back from endOn while each prior day is present.
  const present = new Set(uniq);
  let current = 0;
  if (present.has(endOn)) {
    current = 1;
    for (let cursor = addIso(endOn, -1); present.has(cursor); cursor = addIso(cursor, -1)) current++;
  }
  return { longest, current };
}

function addIso(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export type AttendanceDay = { on: string; count: number; members: number };
export type AttendanceMemberStreak = { memberId: string; name: string; locationId: string; label: string; visits: number; longestStreak: number; currentStreak: number };
export type AttendanceReport = {
  from: string;
  to: string;
  scope: ReportScope;
  totalCheckins: number;
  uniqueMembers: number;
  activeDays: number;
  avgPerDay: number;
  byDay: AttendanceDay[];
  byLocation: Array<{ locationId: string; label: string; checkins: number; members: number }>;
  topStreaks: AttendanceMemberStreak[];
};

/** Pure: roll check-in rows into counts, a per-day trend, and per-member streaks. */
export function attendanceFromRows(rows: CheckinRow[], from: string, to: string, scope: ReportScope): AttendanceReport {
  const dayMembers = new Map<string, Set<string>>();
  const dayCount = new Map<string, number>();
  const locCount = new Map<string, number>();
  const locMembers = new Map<string, Set<string>>();
  const perMember = new Map<string, { name: string; locationId: string; days: Set<string>; visits: number }>();
  const uniqueMembers = new Set<string>();

  for (const row of rows) {
    const on = row.on.slice(0, 10);
    dayCount.set(on, (dayCount.get(on) || 0) + 1);
    if (!dayMembers.has(on)) dayMembers.set(on, new Set());
    dayMembers.get(on)!.add(row.memberId);

    locCount.set(row.locationId, (locCount.get(row.locationId) || 0) + 1);
    if (!locMembers.has(row.locationId)) locMembers.set(row.locationId, new Set());
    locMembers.get(row.locationId)!.add(row.memberId);

    uniqueMembers.add(row.memberId);
    let m = perMember.get(row.memberId);
    if (!m) {
      m = { name: (row.memberName || '').trim() || row.memberId, locationId: row.locationId, days: new Set(), visits: 0 };
      perMember.set(row.memberId, m);
    }
    m.days.add(on);
    m.visits += 1;
  }

  // Dense per-day trend across the window (zero-filled), so a sparse day shows as 0.
  const byDay: AttendanceDay[] = [];
  for (let cursor = from; cursor <= to; cursor = addIso(cursor, 1)) {
    byDay.push({ on: cursor, count: dayCount.get(cursor) || 0, members: (dayMembers.get(cursor) || new Set()).size });
  }

  const topStreaks: AttendanceMemberStreak[] = [...perMember.entries()].map(([memberId, m]) => {
    const streak = streakFromDays(m.days, to);
    return {
      memberId, name: m.name, locationId: m.locationId, label: locationLabel(m.locationId),
      visits: m.visits, longestStreak: streak.longest, currentStreak: streak.current,
    };
  }).sort((a, b) => b.longestStreak - a.longestStreak || b.visits - a.visits).slice(0, 25);

  const totalCheckins = rows.length;
  const activeDays = [...dayCount.values()].length;
  const windowDays = daysBetweenIso(from, to) + 1;

  return {
    from, to, scope,
    totalCheckins,
    uniqueMembers: uniqueMembers.size,
    activeDays,
    avgPerDay: windowDays > 0 ? Math.round((totalCheckins / windowDays) * 10) / 10 : 0,
    byDay,
    byLocation: scope.locations
      .map(id => ({ locationId: id, label: locationLabel(id), checkins: locCount.get(id) || 0, members: (locMembers.get(id) || new Set()).size }))
      .filter(r => r.checkins > 0)
      .sort((a, b) => b.checkins - a.checkins),
    topStreaks,
  };
}

export function attendanceCsv(report: AttendanceReport): string {
  const cols = ['Date', 'Check-ins', 'Unique members'];
  const rows: Array<Array<string | number>> = report.byDay.map(d => [d.on, d.count, d.members]);
  return toCsv(cols, rows);
}

/** A tap at the door and the check-in for that day's class are one visit. The class one is counted. */
const NOT_THE_SAME_VISIT = `and (c.class_session_id is not null or not exists (
          select 1 from checkins k where k.member_id = c.member_id and k.location_id = c.location_id
             and k.checkin_on = c.checkin_on and k.class_session_id is not null))`;

/** READ-ONLY attendance analytics from live door check-ins over [from, to]. */
export async function attendanceAnalytics(pool: SqlPool, input: { actor: Actor; from: string; to: string; brand?: unknown; locationId?: unknown }): Promise<AttendanceReport> {
  assertSwitch(input.actor, 'reports');
  const scope = resolveReportScope(input.actor, input);
  const from = String(input.from || '').trim();
  const to = String(input.to || '').trim();
  assertWindow(from, to);

  const res = await pool.query(
    `select c.member_id,
            c.location_id,
            c.checkin_on::text as on,
            coalesce(nullif(trim(m.first_name || ' ' || m.last_name), ''), m.first_name, '') as name
       from checkins c
       left join members m on m.id = c.member_id
      where c.location_id = any($1::text[])
        and c.checkin_on >= $2::date
        and c.checkin_on <= $3::date
        ${NOT_THE_SAME_VISIT}`,
    [scope.locations, from, to],
  );
  const rows: CheckinRow[] = res.rows.map(r => ({
    memberId: String(r.member_id),
    memberName: r.name == null ? null : String(r.name),
    locationId: String(r.location_id),
    on: String(r.on).slice(0, 10),
  }));
  return attendanceFromRows(rows, from, to, scope);
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

export const ENROLLED_STATUSES = ['active', 'trial', 'hold', 'past_due', 'pending_cancel'] as const;
export const MEMBERSHIP_STATUSES = ['active', 'trial', 'hold', 'past_due', 'pending_cancel', 'cancelled'] as const;
export type MembershipStatus = typeof MEMBERSHIP_STATUSES[number];

export type MembershipRow = { locationId: string; status: string };
export type AtRiskInput = { memberId: string; name?: string | null; locationId: string; recent: number; baseline: number };

export type RetentionStatusRow = { status: string; count: number };
export type AtRiskMember = { memberId: string; name: string; locationId: string; label: string; recent: number; baseline: number };
export type RetentionReportResult = {
  asOf: string;
  scope: ReportScope;
  statuses: RetentionStatusRow[];
  enrolled: number;
  cancelled: number;
  total: number;
  retentionPct: number | null;
  attritionPct: number | null;
  byLocation: Array<{ locationId: string; label: string; enrolled: number; cancelled: number; retentionPct: number | null }>;
  atRisk: AtRiskMember[];
  atRiskCount: number;
};

/**
 * Pure: a point-in-time membership-status rollup plus the at-risk list. Retention
 * is still-enrolled ÷ (enrolled + cancelled); attrition is its complement. A
 * member is at risk when isAtRisk() flags their recent attendance against their
 * own baseline (reuses at-risk.ts — the one churn-signal rule).
 */
export function retentionFromRows(memberships: MembershipRow[], atRiskInputs: AtRiskInput[], asOf: string, scope: ReportScope): RetentionReportResult {
  const statusCount = new Map<string, number>();
  const locAgg = new Map<string, { enrolled: number; cancelled: number }>();
  const enrolledSet = new Set<string>(ENROLLED_STATUSES);
  let enrolled = 0;
  let cancelled = 0;

  for (const m of memberships) {
    const status = String(m.status);
    statusCount.set(status, (statusCount.get(status) || 0) + 1);
    let loc = locAgg.get(m.locationId);
    if (!loc) { loc = { enrolled: 0, cancelled: 0 }; locAgg.set(m.locationId, loc); }
    if (enrolledSet.has(status)) { enrolled++; loc.enrolled++; }
    else if (status === 'cancelled') { cancelled++; loc.cancelled++; }
  }

  const total = enrolled + cancelled;
  const retentionPct = total > 0 ? Math.round((enrolled / total) * 1000) / 10 : null;

  // Known statuses first (in enum order), then any unexpected status value.
  const orderedStatuses: RetentionStatusRow[] = [];
  for (const s of MEMBERSHIP_STATUSES) {
    if (statusCount.has(s)) orderedStatuses.push({ status: s, count: statusCount.get(s) || 0 });
  }
  for (const s of statusCount.keys()) {
    if (!MEMBERSHIP_STATUSES.includes(s as MembershipStatus)) orderedStatuses.push({ status: s, count: statusCount.get(s) || 0 });
  }

  const atRisk: AtRiskMember[] = atRiskInputs
    .filter(a => isAtRisk({ recent: a.recent, baseline: a.baseline }))
    .map(a => ({ memberId: a.memberId, name: (a.name || '').trim() || a.memberId, locationId: a.locationId, label: locationLabel(a.locationId), recent: a.recent, baseline: a.baseline }))
    .sort((a, b) => (a.recent / Math.max(1, a.baseline)) - (b.recent / Math.max(1, b.baseline)));

  return {
    asOf, scope,
    statuses: orderedStatuses,
    enrolled,
    cancelled,
    total,
    retentionPct,
    attritionPct: retentionPct == null ? null : Math.round((100 - retentionPct) * 10) / 10,
    byLocation: scope.locations.map(id => {
      const agg = locAgg.get(id) || { enrolled: 0, cancelled: 0 };
      const t = agg.enrolled + agg.cancelled;
      return { locationId: id, label: locationLabel(id), enrolled: agg.enrolled, cancelled: agg.cancelled, retentionPct: t > 0 ? Math.round((agg.enrolled / t) * 1000) / 10 : null };
    }).filter(r => r.enrolled + r.cancelled > 0),
    atRisk: atRisk.slice(0, 50),
    atRiskCount: atRisk.length,
  };
}

export function retentionCsv(report: RetentionReportResult): string {
  const cols = ['School', 'Enrolled', 'Cancelled', 'Retention %'];
  const rows: Array<Array<string | number>> = report.byLocation.map(r => [r.label, r.enrolled, r.cancelled, r.retentionPct == null ? '' : r.retentionPct]);
  rows.push(['All schools', report.enrolled, report.cancelled, report.retentionPct == null ? '' : report.retentionPct]);
  return toCsv(cols, rows);
}

/**
 * READ-ONLY retention rollup. Membership-status counts come from the memberships
 * table as of now; the at-risk list compares each member's recent check-ins (last
 * 14 days of the window) against their earlier baseline over the same window.
 */
export async function retentionReport(pool: SqlPool, input: { actor: Actor; from?: string; to?: string; brand?: unknown; locationId?: unknown }): Promise<RetentionReportResult> {
  assertSwitch(input.actor, 'reports');
  const scope = resolveReportScope(input.actor, input);
  const to = (input.to && String(input.to).trim()) || chicagoToday();
  const from = (input.from && String(input.from).trim()) || addIso(to, -56);
  assertWindow(from, to);
  const recentStart = addIso(to, -13); // last 14 days inclusive

  const ms = await pool.query(
    `select location_id, status::text as status
       from memberships
      where location_id = any($1::text[])`,
    [scope.locations],
  );
  const memberships: MembershipRow[] = ms.rows.map(r => ({ locationId: String(r.location_id), status: String(r.status) }));

  // Recent vs baseline check-in counts per member, over the window.
  const ci = await pool.query(
    `select c.member_id,
            c.location_id,
            coalesce(nullif(trim(m.first_name || ' ' || m.last_name), ''), m.first_name, '') as name,
            count(*) filter (where c.checkin_on >= $4::date) as recent,
            count(*) filter (where c.checkin_on < $4::date) as baseline
       from checkins c
       left join members m on m.id = c.member_id
      where c.location_id = any($1::text[])
        and c.checkin_on >= $2::date
        and c.checkin_on <= $3::date
        ${NOT_THE_SAME_VISIT}
      group by c.member_id, c.location_id, name`,
    [scope.locations, from, to, recentStart],
  );
  const atRiskInputs: AtRiskInput[] = ci.rows.map(r => ({
    memberId: String(r.member_id),
    name: r.name == null ? null : String(r.name),
    locationId: String(r.location_id),
    recent: Number(r.recent) || 0,
    baseline: Number(r.baseline) || 0,
  }));
  return retentionFromRows(memberships, atRiskInputs, to, scope);
}

// ---------------------------------------------------------------------------
// HTTP dispatch
// ---------------------------------------------------------------------------

export type ReportsDispatch = { status: number; body: unknown; text?: string; contentType?: string };

const REPORT_NAMES = new Set(['ar-aging', 'attendance', 'retention']);

export function isReportsPath(method: string, parts: string[]): boolean {
  if (method !== 'GET') return false;
  if (parts[0] !== 'v1' || parts[1] !== 'reports' || parts.length !== 3) return false;
  const name = parts[2].replace(/\.csv$/, '');
  return REPORT_NAMES.has(name);
}

export async function handleReports(ctx: {
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  pool: SqlPool;
}): Promise<ReportsDispatch> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const raw = ctx.parts[2];
  const name = raw.replace(/\.csv$/, '');
  const wantsCsv = /\.csv$/.test(raw) || (ctx.search.get('format') || '').toLowerCase() === 'csv';
  const common = {
    actor: ctx.actor,
    brand: ctx.search.get('brand') ?? undefined,
    locationId: ctx.search.get('location') ?? ctx.search.get('locationId') ?? undefined,
  };

  const csv = (filename: string, text: string): ReportsDispatch => ({
    status: 200,
    body: { ...REPORTS_OFF, format: 'csv', filename },
    text,
    contentType: 'text/csv; charset=utf-8',
  });

  if (name === 'ar-aging') {
    const report = await arAging(ctx.pool, { ...common, asOf: ctx.search.get('asOf') ?? undefined });
    if (wantsCsv) return csv(`ar-aging-${report.asOf}.csv`, arAgingCsv(report));
    return { status: 200, body: { ...REPORTS_OFF, report } };
  }
  if (name === 'attendance') {
    const to = ctx.search.get('to') || ctx.search.get('through') || chicagoToday();
    const from = ctx.search.get('from') || addIso(to, -29);
    const report = await attendanceAnalytics(ctx.pool, { ...common, from, to });
    if (wantsCsv) return csv(`attendance-${report.from}-to-${report.to}.csv`, attendanceCsv(report));
    return { status: 200, body: { ...REPORTS_OFF, report } };
  }
  // retention
  const report = await retentionReport(ctx.pool, {
    ...common,
    from: ctx.search.get('from') ?? undefined,
    to: ctx.search.get('to') ?? ctx.search.get('through') ?? undefined,
  });
  if (wantsCsv) return csv(`retention-${report.asOf}.csv`, retentionCsv(report));
  return { status: 200, body: { ...REPORTS_OFF, report } };
}
