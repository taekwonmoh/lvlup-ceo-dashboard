/**
 * Data-retention policy + a READ-ONLY "past retention window" report (leg-retention).
 * The go-live PROOF that the business holds a retention posture: for each class of
 * data the CRM stores (liability waivers, financial records, member/guardian PII,
 * communications & consent logs, raw check-ins, internal review/parallel-run records)
 * the policy (crm/docs/data-retention.md) names a retention period and a disposition
 * method, and this module REPORTS how many records are past their window — the
 * candidates a future, separately-reviewed step could dispose of.
 *
 * NON-DESTRUCTIVE BY CONSTRUCTION. This module builds NO purge/delete/anonymize
 * execution. It only READS: it classifies ages against the schedule and COUNTS
 * candidates. It issues ONLY select/count queries, writes NO data-class table, charges
 * NO card, calls NO gateway, flips NO gate, and adds NO feature flag. The disposition
 * of real records is explicitly OUT OF SCOPE and left to a future, owner-gated step.
 *
 * `RETENTION_SCHEDULE` is the single source of truth (it matches the doc).
 * `classifyRetention` is pure (now + records + a class entry in, a within/past split
 * out). `getRetentionReport` runs plain SELECT count(*) queries, finance-scoped.
 * `recordRetentionSnapshot` writes ONLY its own additive attestation table
 * (retention_review_snapshots, migration 050) — a counts-only review record, never a
 * deletion, never PII.
 */
import { assertFinance, canSeeLocation, platformRoleOf, seesAllSchools, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql, type SqlPool } from './query.ts';

// --- the policy (single source of truth, mirrors crm/docs/data-retention.md) ---

/**
 * What happens to a record once it is past its retention window. This module REPORTS
 * candidates only — it never performs any of these. `retain` means kept for the life
 * of the business (e.g. a consent/opt-out record honored indefinitely): such a class
 * never produces a candidate.
 */
export type Disposition = 'purge' | 'anonymize' | 'retain';

export type RetentionClass = {
  /** Stable key used in the API, the schedule, and the snapshot. */
  key: string;
  /** Human label for the report / doc. */
  label: string;
  /**
   * How long the record is kept, in days, measured from `tsColumn`. `null` means
   * retained indefinitely (never a disposition candidate).
   */
  retentionDays: number | null;
  /** How a past-window record would eventually be disposed of (future, gated step). */
  disposition: Disposition;
  /** The table the class lives in (a fixed allowlist, never user input). */
  table: string;
  /** The governing timestamp/date column the retention clock runs from. */
  tsColumn: string;
  /** The location column when the class is location-scoped, else null. */
  locationColumn: string | null;
  /**
   * Optional filter so only the eligible rows are considered (e.g. members PII only
   * applies once a member has LEFT). Column + an allowlisted set of values.
   */
  statusFilter?: { column: string; values: string[] };
  /** One-line legal basis / rationale, shown in the report and the doc. */
  rationale: string;
};

/**
 * The retention schedule. Keep in lockstep with crm/docs/data-retention.md. Periods
 * are deliberately conservative floors; the disposition is what a FUTURE owner-gated
 * step would do, not anything this build performs.
 *
 * Firebase (the shared `lvlup-members-app` project) holds some of the same classes
 * (waivers, check-ins, PII) and is covered by the same schedule — see the doc.
 */
export const RETENTION_SCHEDULE: readonly RetentionClass[] = [
  {
    key: 'liability_waivers',
    label: 'Liability waivers / signed documents',
    // Long floor: a minor's personal-injury claim can toll until age of majority plus
    // the statute of limitations, so a waiver signed for a young child may need to be
    // kept ~21 years. Nothing is purged before that; this is a safe floor.
    retentionDays: 7700,
    disposition: 'purge',
    table: 'waiver_signatures',
    tsColumn: 'signed_at',
    locationColumn: null,
    rationale: 'Liability defense; minors toll until age of majority + statute of limitations — never purge a minor\'s waiver early.',
  },
  {
    key: 'financial_receipts',
    label: 'Financial records — receipts',
    retentionDays: 2555, // 7 years
    disposition: 'purge',
    table: 'receipts',
    tsColumn: 'occurred_on',
    locationColumn: 'location_id',
    rationale: 'Tax/accounting records retained 7 years (IRS period of limitations floor).',
  },
  {
    key: 'financial_adjustments',
    label: 'Financial records — account adjustments / refunds / credits',
    retentionDays: 2555, // 7 years
    disposition: 'purge',
    table: 'account_adjustments',
    tsColumn: 'created_at',
    locationColumn: 'location_id',
    rationale: 'Ledger/refund records retained 7 years alongside receipts for tax/audit.',
  },
  {
    key: 'member_pii',
    label: 'Member PII after a member leaves',
    retentionDays: 1095, // 3 years after leaving
    disposition: 'anonymize',
    table: 'members',
    tsColumn: 'created_at',
    locationColumn: 'location_id',
    // Only members who have LEFT are eligible; an active member is never a candidate.
    statusFilter: { column: 'status', values: ['cancelled', 'inactive'] },
    rationale: 'Personal data minimized after a member leaves; anonymize to keep aggregate history. (No left-on column yet — age is measured from created_at as a conservative proxy; see doc.)',
  },
  {
    key: 'consent_suppressions',
    label: 'Communications consent — opt-out / suppression list',
    // Kept for the life of the business to honor the opt-out; never a candidate.
    retentionDays: null,
    disposition: 'retain',
    table: 'message_suppressions',
    tsColumn: 'updated_at',
    locationColumn: null,
    rationale: 'STOP/unsubscribe records retained indefinitely to honor the opt-out (TCPA/CAN-SPAM).',
  },
  {
    key: 'communications_log',
    label: 'Communications send logs',
    retentionDays: 730, // 2 years
    disposition: 'purge',
    table: 'communication_log',
    tsColumn: 'created_at',
    locationColumn: null,
    rationale: 'Marketing/automation send logs kept 2 years for deliverability/audit, then purged.',
  },
  {
    key: 'raw_checkins',
    label: 'Raw check-ins / attendance',
    retentionDays: 730, // 2 years
    disposition: 'anonymize',
    table: 'checkins',
    tsColumn: 'checked_in_at',
    locationColumn: 'location_id',
    rationale: 'Attendance detail kept 2 years for operations, then anonymized (keep counts, drop who).',
  },
  {
    key: 'internal_review',
    label: 'Internal review / parallel-run records',
    retentionDays: 365, // 1 year
    disposition: 'purge',
    table: 'shadow_billing_runs',
    tsColumn: 'created_at',
    locationColumn: 'location_id',
    rationale: 'Cutover shadow/reconciliation records are working artifacts — purge 1 year after the cutover window.',
  },
] as const;

const SCHEDULE_BY_KEY = new Map(RETENTION_SCHEDULE.map(c => [c.key, c]));

// --- pure classifier -------------------------------------------------------

/** One record to age. `timestamp` is its governing date/timestamp, or null/absent. */
export type RetentionRecord = { id?: string; timestamp?: string | Date | null };

export type RetentionSplit = {
  class: string;
  disposition: Disposition;
  retentionDays: number | null;
  /** Records older than this are past window; null when the class is retained forever. */
  cutoff: string | null;
  withinWindow: RetentionRecord[];
  /** Past the window — eligible for disposition by a future, gated step. */
  pastWindow: RetentionRecord[];
  /** No usable timestamp — surfaced on its own, never counted as past window. */
  unknown: RetentionRecord[];
  counts: { total: number; withinWindow: number; pastWindow: number; unknown: number };
};

const DAY_MS = 86_400_000;

function toMillis(value: string | Date | null | undefined): number | null {
  if (value == null) return null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isNaN(t) ? null : t;
  }
  const s = String(value).trim();
  if (s === '') return null;
  // Bare 'YYYY-MM-DD' (a date column) parses as UTC midnight, which is what we want.
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

/**
 * PURE. Split `records` of one data class into within-window vs past-window by age
 * against the class's retention period. A record is PAST only when it is strictly
 * older than the window (age > retentionDays): a record exactly at the window edge is
 * still WITHIN. A record with no usable timestamp goes to `unknown` and is NEVER
 * treated as past (we never flag a record we cannot date). A class with
 * `retentionDays === null` is retained indefinitely, so nothing is ever past window.
 *
 * It only classifies — it disposes of nothing.
 */
export function classifyRetention(
  now: string | Date,
  records: RetentionRecord[],
  entry: RetentionClass,
): RetentionSplit {
  const nowMs = toMillis(now);
  if (nowMs == null) throw new CrmError(400, 'bad_clock', 'A valid clock is required.');

  const withinWindow: RetentionRecord[] = [];
  const pastWindow: RetentionRecord[] = [];
  const unknown: RetentionRecord[] = [];

  const indefinite = entry.retentionDays == null;
  const cutoffMs = indefinite ? null : nowMs - entry.retentionDays! * DAY_MS;

  for (const rec of records) {
    const ms = toMillis(rec.timestamp);
    if (ms == null) {
      unknown.push(rec);
    } else if (indefinite || ms >= (cutoffMs as number)) {
      // At or after the cutoff (age <= retention) => still within window.
      withinWindow.push(rec);
    } else {
      pastWindow.push(rec);
    }
  }

  return {
    class: entry.key,
    disposition: entry.disposition,
    retentionDays: entry.retentionDays,
    cutoff: cutoffMs == null ? null : new Date(cutoffMs).toISOString(),
    withinWindow,
    pastWindow,
    unknown,
    counts: {
      total: records.length,
      withinWindow: withinWindow.length,
      pastWindow: pastWindow.length,
      unknown: unknown.length,
    },
  };
}

/** The cutoff timestamp (records strictly older are past window) for a class, or null
 *  when the class is retained indefinitely. Exported so the DB handler and tests share
 *  one definition with the pure classifier. */
export function retentionCutoff(now: string | Date, entry: RetentionClass): string | null {
  const nowMs = toMillis(now);
  if (nowMs == null) throw new CrmError(400, 'bad_clock', 'A valid clock is required.');
  if (entry.retentionDays == null) return null;
  return new Date(nowMs - entry.retentionDays * DAY_MS).toISOString();
}

// --- read-only DB handler --------------------------------------------------

type DispatchResult = { status: number; body: unknown };

/** The counts the report / snapshot surfaces for one class. No PII, just tallies. */
export type RetentionClassCount = {
  class: string;
  label: string;
  disposition: Disposition;
  retentionDays: number | null;
  rationale: string;
  locationScoped: boolean;
  cutoff: string | null;
  included: boolean;
  /** Why a class was not counted in this scope (e.g. a scoped view can't bound a
   *  non-location class to one school). */
  skippedReason?: string;
  counts: { total: number; pastWindow: number; unknown: number; withinWindow: number };
};

export type RetentionReport = {
  generatedAt: string;
  /** This report only reads and counts; it disposes of nothing. */
  readOnly: true;
  destructive: false;
  live: false;
  scope: { locationId: string | null };
  classes: RetentionClassCount[];
  totals: { candidates: number; classesReported: number };
};

/** Normalize an optional location filter, enforcing visibility. Omitted → all schools,
 *  which needs full-school access (counts are company-compliance data). */
function readLocationScope(actor: Actor, raw: unknown): string | null {
  const loc = raw == null || String(raw).trim() === '' ? null : String(raw).trim();
  if (loc !== null) {
    if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, loc)) throw new CrmError(404, 'not_found', 'Not found.');
  } else if (!seesAllSchools(platformRoleOf(actor))) {
    throw new CrmError(403, 'forbidden', 'An all-schools retention view needs full-school access.');
  }
  return loc;
}

function selectClasses(filter: unknown): RetentionClass[] {
  if (filter == null || String(filter).trim() === '') return [...RETENTION_SCHEDULE];
  const key = String(filter).trim();
  const entry = SCHEDULE_BY_KEY.get(key);
  if (!entry) throw new CrmError(400, 'bad_class', 'Unknown data class.');
  return [entry];
}

/**
 * Count, for one class, how many records are past the retention window — a single
 * read-only aggregate query. Table/column names come from the fixed schedule, never
 * from user input, so there is no injection surface. When the class is retained
 * indefinitely it issues a plain total count (candidates are 0 by definition).
 *
 * READ-ONLY: only `select count(*)`. It never deletes, updates, or anonymizes.
 */
async function countClass(
  client: Sql,
  entry: RetentionClass,
  now: string | Date,
  location: string | null,
): Promise<{ total: number; pastWindow: number; unknown: number; cutoff: string | null }> {
  const cutoff = retentionCutoff(now, entry);
  const conds: string[] = [];
  const params: unknown[] = [];

  if (entry.statusFilter) {
    const placeholders = entry.statusFilter.values.map(v => {
      params.push(v);
      return `$${params.length}`;
    });
    conds.push(`${entry.statusFilter.column} in (${placeholders.join(', ')})`);
  }
  if (location !== null && entry.locationColumn) {
    params.push(location);
    conds.push(`${entry.locationColumn} = $${params.length}`);
  }
  const where = conds.length ? `where ${conds.join(' and ')}` : '';

  if (cutoff === null) {
    // Retained indefinitely — count the total only, candidates are 0.
    const res = await client.query(
      `select count(*)::bigint as total,
              count(*) filter (where ${entry.tsColumn} is null)::bigint as unknown_ts
         from ${entry.table} ${where}`,
      params,
    );
    const row = res.rows[0] ?? {};
    return { total: Number(row.total ?? 0), pastWindow: 0, unknown: Number(row.unknown_ts ?? 0), cutoff };
  }

  params.push(cutoff);
  const cutoffParam = `$${params.length}`;
  const res = await client.query(
    `select count(*)::bigint as total,
            count(*) filter (where ${entry.tsColumn} is null)::bigint as unknown_ts,
            count(*) filter (where ${entry.tsColumn} is not null and ${entry.tsColumn} < ${cutoffParam})::bigint as past_window
       from ${entry.table} ${where}`,
    params,
  );
  const row = res.rows[0] ?? {};
  return {
    total: Number(row.total ?? 0),
    pastWindow: Number(row.past_window ?? 0),
    unknown: Number(row.unknown_ts ?? 0),
    cutoff,
  };
}

/**
 * GET /v1/retention/report — the data-retention candidate report. Finance-scoped
 * (compliance data; an all-schools view needs full-school access). For each data class
 * it COUNTS records past the retention window — read-only aggregate counts, never a
 * dump of PII and never a disposition. A scoped (single-school) view counts only the
 * location-scoped classes bounded to that school; classes that cannot be bounded to one
 * school (consent, comms logs) are surfaced but skipped with a reason.
 */
export async function getRetentionReport(
  pool: SqlPool,
  actor: Actor,
  opts: { class?: unknown; location?: unknown },
  clock: { now?: string } = {},
): Promise<DispatchResult> {
  assertFinance(actor);
  if (findCardPayload(opts as Record<string, unknown>)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. The retention report never charges.');
  }
  const location = readLocationScope(actor, opts.location);
  const now = clock.now || new Date().toISOString();
  const entries = selectClasses(opts.class);

  const classes: RetentionClassCount[] = [];
  let candidates = 0;
  let classesReported = 0;

  for (const entry of entries) {
    const locationScoped = entry.locationColumn !== null;
    if (location !== null && !locationScoped) {
      // A single-school view cannot bound a company-wide class to one school.
      classes.push({
        class: entry.key,
        label: entry.label,
        disposition: entry.disposition,
        retentionDays: entry.retentionDays,
        rationale: entry.rationale,
        locationScoped,
        cutoff: retentionCutoff(now, entry),
        included: false,
        skippedReason: 'Not location-scoped; view at the all-schools level.',
        counts: { total: 0, pastWindow: 0, unknown: 0, withinWindow: 0 },
      });
      continue;
    }
    const c = await countClass(pool, entry, now, location);
    candidates += c.pastWindow;
    classesReported += 1;
    classes.push({
      class: entry.key,
      label: entry.label,
      disposition: entry.disposition,
      retentionDays: entry.retentionDays,
      rationale: entry.rationale,
      locationScoped,
      cutoff: c.cutoff,
      included: true,
      counts: {
        total: c.total,
        pastWindow: c.pastWindow,
        unknown: c.unknown,
        withinWindow: c.total - c.pastWindow - c.unknown,
      },
    });
  }

  const report: RetentionReport = {
    generatedAt: now,
    readOnly: true,
    destructive: false,
    live: false,
    scope: { locationId: location },
    classes,
    totals: { candidates, classesReported },
  };
  return { status: 200, body: report };
}

/**
 * POST /v1/retention/snapshot — recompute the candidate counts for a scope and UPSERT
 * a point-in-time attestation into `retention_review_snapshots`, so the cutover /
 * owner's sign-off can cite "as of <date>, N records past their retention window, by
 * class". Finance-scoped. It writes ONLY that additive, counts-only review table — no
 * data-class row, no deletion, no charge, no gate — and rejects a card/phone payload up
 * front. Keyed on (taken_on, scope) so re-attesting the same scope the same day
 * replaces rather than duplicates.
 */
export async function recordRetentionSnapshot(
  pool: SqlPool,
  actor: Actor,
  body: Record<string, unknown>,
  clock: { now?: string; takenOn?: string } = {},
): Promise<DispatchResult> {
  assertFinance(actor);
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A retention snapshot never charges.');
  }
  const location = readLocationScope(actor, body.location ?? body.locationId);
  const now = clock.now || new Date().toISOString();
  const takenOn = clock.takenOn || now.slice(0, 10);

  const report = (await getRetentionReport(pool, actor, { location }, clock)).body as RetentionReport;
  // Counts-only payload: { "<class>": { total, pastWindow, unknown, disposition } }.
  const classCounts: Record<string, unknown> = {};
  for (const c of report.classes) {
    if (!c.included) continue;
    classCounts[c.class] = {
      total: c.counts.total,
      pastWindow: c.counts.pastWindow,
      unknown: c.counts.unknown,
      disposition: c.disposition,
    };
  }

  let row: Record<string, any> | null = null;
  let updated = false;
  try {
    const up = await pool.query(
      `insert into retention_review_snapshots
         (taken_on, scope_location, class_counts, candidates, classes_reported, prepared_by)
       values ($1::date, $2, $3::jsonb, $4, $5, $6)
       on conflict (taken_on, coalesce(scope_location, '__all__'))
         do update set class_counts = excluded.class_counts,
                       candidates = excluded.candidates,
                       classes_reported = excluded.classes_reported,
                       prepared_by = excluded.prepared_by,
                       updated_at = now()
       returning id, taken_on, scope_location, class_counts, candidates, classes_reported,
                 prepared_by, created_at, updated_at, (xmax <> 0) as updated`,
      [takenOn, location, JSON.stringify(classCounts), report.totals.candidates, report.totals.classesReported, actor.email],
    );
    row = up.rows[0];
    updated = Boolean(row?.updated);
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: updated ? 200 : 201,
    body: {
      id: String(row!.id),
      takenOn: String(row!.taken_on),
      scope: { locationId: row!.scope_location ? String(row!.scope_location) : null },
      classCounts: row!.class_counts ?? {},
      candidates: Number(row!.candidates),
      classesReported: Number(row!.classes_reported),
      preparedBy: row!.prepared_by == null ? null : String(row!.prepared_by),
      createdAt: row!.created_at ? String(row!.created_at) : null,
      updatedAt: row!.updated_at ? String(row!.updated_at) : null,
      idempotent: updated,
      report,
      destructive: false as const,
      charged: false as const,
      live: false as const,
    },
  };
}

/**
 * Matches the leg-retention routes:
 *   GET  /v1/retention/report    — the past-retention-window candidate report (finance)
 *   POST /v1/retention/snapshot  — record a point-in-time attestation (finance)
 * Reads and records only — it disposes of nothing.
 */
export function isRetentionPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'retention') return false;
  if (parts.length === 3 && parts[2] === 'report') return method === 'GET';
  if (parts.length === 3 && parts[2] === 'snapshot') return method === 'POST';
  return false;
}

/** Dispatch the leg-retention routes. Returns a `{ status, body }` result. */
export async function handleRetention(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (ctx.parts.length === 3 && ctx.parts[2] === 'snapshot') {
    return recordRetentionSnapshot(ctx.pool, ctx.actor, ctx.body);
  }
  return getRetentionReport(ctx.pool, ctx.actor, {
    class: ctx.search.get('class'),
    location: ctx.search.get('locationId') ?? ctx.search.get('location'),
  });
}
