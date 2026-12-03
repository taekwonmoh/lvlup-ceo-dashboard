/**
 * Parallel-run reconciliation (par-reconcile). The review layer over the persisted
 * shadow-billing runs (par-shadow, src/shadow-billing.ts + migration 046): drive
 * each member-level discrepancy to a RESOLUTION, then roll the whole parallel-run
 * window up into a PREPARED go/no-go recommendation for the owner's sign-off.
 *
 * NEVER-CHARGE / NEVER-RECONCILE-MONEY INVARIANT: this module has no gateway/charge
 * code path at all. It imports no submitter, builds no processor body, and touches
 * ONLY its own two tables (shadow_discrepancy_resolutions,
 * parallel_reconciliation_signoffs, migration 047) plus read-only queries against
 * the par-shadow tables. A resolution is a human disposition of a disagreement; a
 * sign-off row is a COMPUTED recommendation — neither moves money. Defense in depth:
 * every write handler rejects a card/phone payload up front via findCardPayload.
 */
import { assertFinance, canSeeLocation, platformRoleOf, seesAllSchools, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { CrmError } from './errors.ts';
import { findCardPayload } from './charge-gate.ts';
import { assertUuid, rethrowDb, type SqlPool } from './query.ts';

export const DISCREPANCY_KINDS = ['amount_mismatch', 'would_only', 'gymdesk_only'] as const;
export type DiscrepancyKind = (typeof DISCREPANCY_KINDS)[number];

export const RESOLUTION_STATUSES = ['open', 'investigating', 'explained', 'accepted', 'needs_fix'] as const;
export type ResolutionStatus = (typeof RESOLUTION_STATUSES)[number];

/** Statuses that count a discrepancy as RESOLVED (cleared) for the roll-up. */
const RESOLVED_STATUSES: ReadonlySet<ResolutionStatus> = new Set(['explained', 'accepted']);

export function isResolutionStatus(value: unknown): value is ResolutionStatus {
  return typeof value === 'string' && (RESOLUTION_STATUSES as readonly string[]).includes(value);
}
export function isDiscrepancyKind(value: unknown): value is DiscrepancyKind {
  return typeof value === 'string' && (DISCREPANCY_KINDS as readonly string[]).includes(value);
}

export type Recommendation = 'go' | 'hold' | 'no_go';

export type ReconThresholds = {
  /** At-or-below this window drift is clean enough for a 'go'. Default 0 cents. */
  goMaxDriftCents: number;
  /** At-or-above this window drift is a hard 'no_go'. Default $100 (10000 cents). */
  noGoMinDriftCents: number;
};

export const DEFAULT_RECON_THRESHOLDS: ReconThresholds = {
  goMaxDriftCents: 0,
  noGoMinDriftCents: 10000,
};

// --- Lean shapes the pure roll-up works over (decoupled from the DB rows). ------
export type ReconRun = { driftCents: number };
export type ReconDiscrepancy = { runId: string; memberId: string; kind: DiscrepancyKind };
export type ReconResolution = { runId: string; memberId: string; kind: DiscrepancyKind; status: ResolutionStatus };

export type WindowRollup = {
  totalRuns: number;
  totalDriftCents: number;
  unresolvedCount: number;
  needsFixCount: number;
  recommendation: Recommendation;
};

function resolutionKey(runId: string, memberId: string, kind: DiscrepancyKind): string {
  return `${runId}|${memberId}|${kind}`;
}

/**
 * PURE roll-up of a parallel-run window. Given the window's shadow runs, their
 * member-level discrepancies, and any resolutions keyed by (run, member, kind),
 * compute the run count, total drift, how many discrepancies are still unresolved,
 * and the derived go/hold/no_go recommendation.
 *
 * A discrepancy is RESOLVED only when its resolution status is 'explained' or
 * 'accepted'; no resolution, or 'open'/'investigating'/'needs_fix', is unresolved.
 *
 * Recommendation (precedence first, no_go dominates):
 *   1. any discrepancy left 'needs_fix'                       -> no_go
 *   2. any unresolved 'amount_mismatch' (wrong dollar amount) -> no_go
 *   3. totalDriftCents >= noGoMinDriftCents                   -> no_go
 *   4. else any unresolved discrepancy at all                 -> hold
 *   5. else totalDriftCents >  goMaxDriftCents                -> hold
 *   6. else                                                   -> go
 */
export function rollupWindow(
  runs: ReconRun[],
  discrepancies: ReconDiscrepancy[],
  resolutions: ReconResolution[],
  thresholds: ReconThresholds = DEFAULT_RECON_THRESHOLDS,
): WindowRollup {
  const totalRuns = runs.length;
  const totalDriftCents = runs.reduce((acc, r) => acc + Math.max(0, Math.round(r.driftCents || 0)), 0);

  const statusByKey = new Map<string, ResolutionStatus>();
  for (const r of resolutions) statusByKey.set(resolutionKey(r.runId, r.memberId, r.kind), r.status);

  let unresolvedCount = 0;
  let needsFixCount = 0;
  let unresolvedAmountMismatch = 0;
  for (const d of discrepancies) {
    const status = statusByKey.get(resolutionKey(d.runId, d.memberId, d.kind)) ?? 'open';
    if (status === 'needs_fix') needsFixCount++;
    if (!RESOLVED_STATUSES.has(status)) {
      unresolvedCount++;
      if (d.kind === 'amount_mismatch') unresolvedAmountMismatch++;
    }
  }

  let recommendation: Recommendation;
  if (needsFixCount > 0 || unresolvedAmountMismatch > 0 || totalDriftCents >= thresholds.noGoMinDriftCents) {
    recommendation = 'no_go';
  } else if (unresolvedCount > 0 || totalDriftCents > thresholds.goMaxDriftCents) {
    recommendation = 'hold';
  } else {
    recommendation = 'go';
  }

  return { totalRuns, totalDriftCents, unresolvedCount, needsFixCount, recommendation };
}

// ===========================================================================
// DB-backed handlers. Everything below RECORDS a resolution / a prepared roll-up
// or READS the window — nothing charges, calls the gateway, or writes a
// billing/membership table. Finance-scoped.
// ===========================================================================

type DispatchResult = { status: number; body: unknown };

type ShadowRunScopeRow = {
  id: string;
  run_on: string;
  location_id: string | null;
  drift_cents: number | string;
};

/** Whether an actor may see a run/window of the given scope (same rule as par-shadow). */
function canSeeScope(actor: Actor, locationId: string | null): boolean {
  if (locationId === null) return seesAllSchools(platformRoleOf(actor));
  return canSeeLocation(actor, locationId);
}

/** Validate + normalize a YYYY-MM-DD date. */
function readDate(value: unknown, field: string): string {
  const s = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new CrmError(400, 'bad_date', `${field} must be YYYY-MM-DD.`);
  return s;
}

/** Normalize an optional location scope, enforcing finance visibility. */
function readScope(actor: Actor, raw: unknown): string | null {
  const loc = raw == null || String(raw).trim() === '' ? null : String(raw).trim();
  if (loc !== null) {
    if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, loc)) throw new CrmError(404, 'not_found', 'Not found.');
  } else if (!seesAllSchools(platformRoleOf(actor))) {
    throw new CrmError(403, 'forbidden', 'An all-schools window needs full-school access.');
  }
  return loc;
}

/**
 * Upsert a human resolution for one shadow discrepancy. Keyed to the discrepancy's
 * STABLE identity (run_id + member_id + kind), so it survives par-shadow
 * regenerating the child rows on a re-run. Finance-scoped to the run's school.
 * Records ONLY shadow_discrepancy_resolutions — never a billing/membership table.
 */
export async function resolveDiscrepancy(
  pool: SqlPool,
  actor: Actor,
  body: Record<string, unknown>,
): Promise<DispatchResult> {
  assertFinance(actor);
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Reconciliation never charges.');
  }

  const runId = assertUuid(String(body.runId ?? '').trim());
  const memberId = String(body.memberId ?? '').trim();
  if (!memberId) throw new CrmError(400, 'member_required', 'memberId is required.');
  if (memberId.length > 200) throw new CrmError(400, 'member_too_long', 'memberId is too long.');
  const kind = String(body.kind ?? '').trim();
  if (!isDiscrepancyKind(kind)) throw new CrmError(400, 'bad_kind', 'Unknown discrepancy kind.');
  const status = String(body.status ?? '').trim();
  if (!isResolutionStatus(status)) throw new CrmError(400, 'bad_status', 'Unknown resolution status.');
  const note = String(body.resolutionNote ?? '').trim();
  if (!note) throw new CrmError(400, 'note_required', 'A resolution_note is required.');
  if (note.length > 2000) throw new CrmError(400, 'note_too_long', 'resolution_note is too long.');

  let expectedCents: number | null = null;
  if (body.expectedCents != null && String(body.expectedCents).trim() !== '') {
    const n = Number(body.expectedCents);
    if (!Number.isInteger(n) || n < 0) throw new CrmError(400, 'bad_expected', 'expectedCents must be a non-negative integer.');
    expectedCents = n;
  }

  // The run must exist and be visible to this finance actor.
  const run = await pool.query(
    `select id, run_on, location_id, drift_cents from shadow_billing_runs where id = $1`,
    [runId],
  );
  if (!run.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const runRow = run.rows[0] as ShadowRunScopeRow;
  if (!canSeeScope(actor, runRow.location_id ? String(runRow.location_id) : null)) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }

  let row: Record<string, any> | null = null;
  let updated = false;
  try {
    const r = await pool.query(
      `insert into shadow_discrepancy_resolutions
         (run_id, member_id, kind, status, resolution_note, expected_cents, actor_staff_id, actor_email)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (run_id, member_id, kind)
         do update set status = excluded.status,
                       resolution_note = excluded.resolution_note,
                       expected_cents = excluded.expected_cents,
                       actor_staff_id = excluded.actor_staff_id,
                       actor_email = excluded.actor_email,
                       updated_at = now()
       returning id, run_id, member_id, kind, status, resolution_note, expected_cents,
                 actor_staff_id, actor_email, created_at, updated_at, (xmax <> 0) as updated`,
      [runId, memberId, kind, status, note, expectedCents, actor.memberId ?? null, actor.email],
    );
    row = r.rows[0];
    updated = Boolean(row?.updated);
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: updated ? 200 : 201,
    body: {
      id: String(row!.id),
      runId: String(row!.run_id),
      memberId: String(row!.member_id),
      kind: String(row!.kind),
      status: String(row!.status),
      resolutionNote: String(row!.resolution_note),
      expectedCents: row!.expected_cents == null ? null : Number(row!.expected_cents),
      actorEmail: row!.actor_email == null ? null : String(row!.actor_email),
      createdAt: row!.created_at ? String(row!.created_at) : null,
      updatedAt: row!.updated_at ? String(row!.updated_at) : null,
      idempotent: updated,
    },
  };
}

type WindowData = {
  runs: ShadowRunScopeRow[];
  discrepancies: ReconDiscrepancy[];
  resolutions: ReconResolution[];
  detail: {
    runId: string;
    memberId: string;
    kind: DiscrepancyKind;
    ourCents: number | null;
    gymdeskCents: number | null;
    ourReason: string | null;
    status: ResolutionStatus;
    resolved: boolean;
  }[];
};

/**
 * Read a window+scope's shadow runs, their member-level discrepancies, and any
 * resolutions. Read-only against the par-shadow tables + this module's resolutions.
 * A scoped window reads that school's scoped runs (location_id = loc); an
 * all-schools window reads the all-schools runs (location_id is null) — never both.
 */
async function loadWindow(
  pool: SqlPool,
  windowStart: string,
  windowEnd: string,
  location: string | null,
): Promise<WindowData> {
  const where = location ? 'location_id = $3' : 'location_id is null';
  const params = location ? [windowStart, windowEnd, location] : [windowStart, windowEnd];
  const runR = await pool.query(
    `select id, run_on, location_id, drift_cents from shadow_billing_runs
     where run_on >= $1 and run_on <= $2 and ${where}
     order by run_on`,
    params,
  );
  const runs = runR.rows as ShadowRunScopeRow[];
  const runIds = runs.map(r => String(r.id));

  let discRows: Record<string, any>[] = [];
  let resRows: Record<string, any>[] = [];
  if (runIds.length) {
    const d = await pool.query(
      `select run_id, member_id, kind, our_cents, gymdesk_cents, our_reason
       from shadow_billing_discrepancies where run_id = any($1)
       order by kind, member_id`,
      [runIds],
    );
    discRows = d.rows;
    const res = await pool.query(
      `select run_id, member_id, kind, status from shadow_discrepancy_resolutions where run_id = any($1)`,
      [runIds],
    );
    resRows = res.rows;
  }

  const resolutions: ReconResolution[] = resRows
    .filter(x => isDiscrepancyKind(x.kind) && isResolutionStatus(x.status))
    .map(x => ({ runId: String(x.run_id), memberId: String(x.member_id), kind: x.kind as DiscrepancyKind, status: x.status as ResolutionStatus }));
  const statusByKey = new Map<string, ResolutionStatus>();
  for (const r of resolutions) statusByKey.set(resolutionKey(r.runId, r.memberId, r.kind), r.status);

  const discrepancies: ReconDiscrepancy[] = [];
  const detail: WindowData['detail'] = [];
  for (const x of discRows) {
    if (!isDiscrepancyKind(x.kind)) continue;
    const runId = String(x.run_id);
    const memberId = String(x.member_id);
    const kind = x.kind as DiscrepancyKind;
    discrepancies.push({ runId, memberId, kind });
    const status = statusByKey.get(resolutionKey(runId, memberId, kind)) ?? 'open';
    detail.push({
      runId,
      memberId,
      kind,
      ourCents: x.our_cents == null ? null : Number(x.our_cents),
      gymdeskCents: x.gymdesk_cents == null ? null : Number(x.gymdesk_cents),
      ourReason: x.our_reason == null ? null : String(x.our_reason),
      status,
      resolved: RESOLVED_STATUSES.has(status),
    });
  }

  return { runs, discrepancies, resolutions, detail };
}

/**
 * GET /v1/parallel/reconciliation — the window's open vs resolved discrepancies and
 * the current recommendation, so staff see what is left before sign-off. Finance.
 */
async function getReconciliation(pool: SqlPool, actor: Actor, search: URLSearchParams): Promise<DispatchResult> {
  assertFinance(actor);
  const windowStart = readDate(search.get('windowStart'), 'windowStart');
  const windowEnd = readDate(search.get('windowEnd'), 'windowEnd');
  if (windowEnd < windowStart) throw new CrmError(400, 'bad_window', 'windowEnd must be on or after windowStart.');
  const location = readScope(actor, search.get('locationId'));

  const w = await loadWindow(pool, windowStart, windowEnd, location);
  const rollup = rollupWindow(w.runs.map(r => ({ driftCents: Number(r.drift_cents) })), w.discrepancies, w.resolutions);

  return {
    status: 200,
    body: {
      windowStart,
      windowEnd,
      locationId: location,
      rollup,
      open: w.detail.filter(d => !d.resolved),
      resolved: w.detail.filter(d => d.resolved),
    },
  };
}

/**
 * POST /v1/parallel/signoff-prep — read the window, compute the roll-up, and UPSERT
 * a parallel_reconciliation_signoffs row. A PREPARED recommendation for the owner's
 * par-signoff; it changes nothing live and never charges. Finance-scoped.
 */
export async function prepareSignoff(
  pool: SqlPool,
  actor: Actor,
  body: Record<string, unknown>,
): Promise<DispatchResult> {
  assertFinance(actor);
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Reconciliation never charges.');
  }
  const windowStart = readDate(body.windowStart, 'windowStart');
  const windowEnd = readDate(body.windowEnd, 'windowEnd');
  if (windowEnd < windowStart) throw new CrmError(400, 'bad_window', 'windowEnd must be on or after windowStart.');
  const location = readScope(actor, body.locationId);

  const w = await loadWindow(pool, windowStart, windowEnd, location);
  const rollup = rollupWindow(w.runs.map(r => ({ driftCents: Number(r.drift_cents) })), w.discrepancies, w.resolutions);

  let row: Record<string, any> | null = null;
  let updated = false;
  try {
    const r = await pool.query(
      `insert into parallel_reconciliation_signoffs
         (window_start, window_end, location_id, total_runs, total_drift_cents,
          unresolved_count, recommendation, prepared_by)
       values ($1::date, $2::date, $3, $4, $5, $6, $7, $8)
       on conflict (window_start, window_end, coalesce(location_id, '__all__'))
         do update set total_runs = excluded.total_runs,
                       total_drift_cents = excluded.total_drift_cents,
                       unresolved_count = excluded.unresolved_count,
                       recommendation = excluded.recommendation,
                       prepared_by = excluded.prepared_by,
                       updated_at = now()
       returning id, window_start, window_end, location_id, total_runs, total_drift_cents,
                 unresolved_count, recommendation, prepared_by, created_at, updated_at,
                 (xmax <> 0) as updated`,
      [windowStart, windowEnd, location, rollup.totalRuns, rollup.totalDriftCents,
        rollup.unresolvedCount, rollup.recommendation, actor.email],
    );
    row = r.rows[0];
    updated = Boolean(row?.updated);
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: updated ? 200 : 201,
    body: {
      id: String(row!.id),
      windowStart: String(row!.window_start),
      windowEnd: String(row!.window_end),
      locationId: row!.location_id ? String(row!.location_id) : null,
      totalRuns: Number(row!.total_runs),
      totalDriftCents: Number(row!.total_drift_cents),
      unresolvedCount: Number(row!.unresolved_count),
      needsFixCount: rollup.needsFixCount,
      recommendation: String(row!.recommendation),
      preparedBy: row!.prepared_by == null ? null : String(row!.prepared_by),
      createdAt: row!.created_at ? String(row!.created_at) : null,
      updatedAt: row!.updated_at ? String(row!.updated_at) : null,
      idempotent: updated,
    },
  };
}

/**
 * Matches the par-reconcile routes:
 *   POST /v1/parallel/resolutions     — upsert a discrepancy resolution (finance)
 *   GET  /v1/parallel/reconciliation  — window's open/resolved + recommendation (finance)
 *   POST /v1/parallel/signoff-prep    — compute + upsert a prepared roll-up (finance)
 * Records and reads only — it never charges.
 */
export function isParallelReconcilePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'parallel' || parts.length !== 3) return false;
  if (parts[2] === 'resolutions') return method === 'POST';
  if (parts[2] === 'reconciliation') return method === 'GET';
  if (parts[2] === 'signoff-prep') return method === 'POST';
  return false;
}

/** Dispatch the par-reconcile routes. Returns a `{ status, body }` DispatchResult. */
export async function handleParallelReconcile(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (ctx.parts[2] === 'resolutions') return resolveDiscrepancy(ctx.pool, ctx.actor, ctx.body);
  if (ctx.parts[2] === 'reconciliation') return getReconciliation(ctx.pool, ctx.actor, ctx.search);
  return prepareSignoff(ctx.pool, ctx.actor, ctx.body);
}
