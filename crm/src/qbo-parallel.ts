/**
 * Parallel-run QuickBooks reconciliation (par-qbo). The QBO TIE-OUT layer of the
 * parallel run: prove the new (gated-off) billing engine's BOOKS tie out to
 * GymDesk's over a window, per category / account / school, before the live flip.
 *
 * It PRODUCES / COMPARES export records only. For a window it maps the new engine's
 * would-be QuickBooks journal (the QBO ledger / catalog from qbo-export.ts) onto the
 * shared category/account model, lines it up against the GymDesk-booked figures a
 * finance reviewer supplies, and records the per-line + total variance and a derived
 * tie_out / variance / blocked status. A reconciliation row is a COMPUTED books-match
 * input to the owner's separate par-signoff.
 *
 * NEVER-SYNC / NEVER-CHARGE / NEVER-MOVE-MONEY INVARIANT: this module imports no
 * submitter, builds no processor or Intuit body, and touches ONLY its own two tables
 * (qbo_parallel_reconciliations, qbo_parallel_line_variances, migration 048) plus
 * read-only reuse of the qbo-export catalog/ledger. Every handler runs under
 * assertQboOffline(env) so the QBO sync path (QBO_SYNC_ENABLED / QBO_ENABLED, both
 * "0") can never fire, and every write rejects a card/phone payload up front via
 * findCardPayload. There is NO new feature flag — the route reuses the existing QBO
 * gates and keeps working read-only with them off.
 */
import { assertFinance, canSeeLocation, platformRoleOf, seesAllSchools, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { CrmError } from './errors.ts';
import { findCardPayload } from './charge-gate.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { assertQboOffline, type QboEnv } from './qbo.ts';
import {
  QBO_CATEGORY_IDS,
  defaultCatalog,
  formatDollars,
  type QboLedgerLine,
  type QboMapRow,
} from './qbo-export.ts';

export type QboTieOutStatus = 'tie_out' | 'variance' | 'blocked';

/**
 * Tolerance rule for the tie-out status (all integer cents, all compared on the
 * absolute value):
 *   - perLineTolCents: a line whose |our - gymdesk| is at-or-below this is treated as
 *     in agreement (not counted as a variance line).
 *   - totalTolCents: a window whose |total variance| is at-or-below this (and with no
 *     line off beyond perLineTolCents) ties out.
 *   - blockMinVarianceCents: a window whose |total variance| is at-or-above this is a
 *     hard "blocked" — the books are materially off and cannot be signed off.
 */
export type QboReconTolerance = {
  perLineTolCents: number;
  totalTolCents: number;
  blockMinVarianceCents: number;
};

/** Exact tie-out required by default; any gap below $100 is a variance, $100+ blocks. */
export const DEFAULT_QBO_RECON_TOLERANCE: QboReconTolerance = {
  perLineTolCents: 0,
  totalTolCents: 0,
  blockMinVarianceCents: 10000,
};

/** The GymDesk-booked figure for one category at one school, integer cents. */
export type GymdeskBookedLine = { categoryId: string; locationId: string; bookedCents: number };

/** One category/account/school line that differs between our books and GymDesk. */
export type QboLineVariance = {
  categoryId: string | null;
  accountName: string;
  className: string | null;
  ourCents: number;
  gymdeskCents: number;
  varianceCents: number;
  note: string;
};

export type QboReconResult = {
  ourTotalCents: number;
  gymdeskTotalCents: number;
  /** Signed: our_journal_cents - gymdesk_booked_cents. */
  varianceCents: number;
  lineVariances: QboLineVariance[];
  lineVarianceCount: number;
  status: QboTieOutStatus;
};

type BookKey = string;
function bookKey(categoryId: string, locationId: string): BookKey {
  return `${categoryId}|${locationId}`;
}

function lineNote(ourCents: number, gymdeskCents: number): string {
  const v = ourCents - gymdeskCents;
  if (gymdeskCents === 0 && ourCents > 0) {
    return `Only in our books ($${formatDollars(ourCents)}); GymDesk booked nothing here.`;
  }
  if (ourCents === 0 && gymdeskCents > 0) {
    return `Only booked in GymDesk ($${formatDollars(gymdeskCents)}); our engine books nothing here.`;
  }
  const dir = v > 0 ? 'over' : 'under';
  return `Our books ${dir} GymDesk by $${formatDollars(Math.abs(v))}.`;
}

/**
 * PURE QBO tie-out. Aggregate our would-be journal (ledger lines → gross revenue per
 * category per school) and the GymDesk-booked figures onto the shared QBO catalog,
 * then compute every per-line variance, the total variance, and the derived status.
 *
 * Our side uses each ledger line's GROSS revenue (what credits the category's QBO
 * income account); refunds / fees / credits net out at the company level and are left
 * to a later account-level pass (the child table's nullable category_id allows it).
 * Both sides key on (categoryId, locationId); a key present on only one side is a full
 * variance for that account.
 *
 * Status (precedence first, "blocked" dominates):
 *   1. |total variance| >= blockMinVarianceCents              -> blocked
 *   2. else |total variance| <= totalTolCents AND no line off
 *      beyond perLineTolCents                                 -> tie_out
 *   3. else                                                   -> variance
 */
export function reconcileQboWindow(
  ourLines: QboLedgerLine[],
  gymdeskLines: GymdeskBookedLine[],
  tolerance: QboReconTolerance = DEFAULT_QBO_RECON_TOLERANCE,
): QboReconResult {
  const catalog = defaultCatalog();
  const categoryById = new Map<string, QboMapRow>(catalog.categories.map(r => [r.id, r]));
  const schoolById = new Map<string, QboMapRow>(catalog.schools.map(r => [r.id, r]));
  const known = new Set(QBO_CATEGORY_IDS);

  // Aggregate both sides to (category, school) book lines.
  const ours = new Map<BookKey, { categoryId: string; locationId: string; cents: number }>();
  const addOur = (categoryId: string, locationId: string, cents: number) => {
    if (!known.has(categoryId)) return; // defensive: unknown category is not a QBO income line
    const k = bookKey(categoryId, locationId);
    const prev = ours.get(k);
    if (prev) prev.cents += cents;
    else ours.set(k, { categoryId, locationId, cents });
  };
  for (const line of ourLines) addOur(line.categoryId, line.locationId, Math.round(line.grossCents || 0));

  const theirs = new Map<BookKey, { categoryId: string; locationId: string; cents: number }>();
  for (const line of gymdeskLines) {
    if (!known.has(line.categoryId)) continue;
    const k = bookKey(line.categoryId, line.locationId);
    const prev = theirs.get(k);
    if (prev) prev.cents += Math.round(line.bookedCents || 0);
    else theirs.set(k, { categoryId: line.categoryId, locationId: line.locationId, cents: Math.round(line.bookedCents || 0) });
  }

  // Union of keys, deterministically ordered by catalog sort order.
  const keys = new Set<BookKey>([...ours.keys(), ...theirs.keys()]);
  const rows = [...keys].map(k => {
    const our = ours.get(k);
    const their = theirs.get(k);
    const categoryId = (our ?? their)!.categoryId;
    const locationId = (our ?? their)!.locationId;
    const ourCents = our?.cents ?? 0;
    const gymdeskCents = their?.cents ?? 0;
    return { categoryId, locationId, ourCents, gymdeskCents };
  });
  rows.sort((a, b) => {
    const ca = categoryById.get(a.categoryId)?.sortOrder ?? 9999;
    const cb = categoryById.get(b.categoryId)?.sortOrder ?? 9999;
    if (ca !== cb) return ca - cb;
    const sa = schoolById.get(a.locationId)?.sortOrder ?? 9999;
    const sb = schoolById.get(b.locationId)?.sortOrder ?? 9999;
    if (sa !== sb) return sa - sb;
    return a.locationId < b.locationId ? -1 : a.locationId > b.locationId ? 1 : 0;
  });

  const lineVariances: QboLineVariance[] = [];
  for (const row of rows) {
    const variance = row.ourCents - row.gymdeskCents;
    if (Math.abs(variance) <= tolerance.perLineTolCents) continue;
    lineVariances.push({
      categoryId: row.categoryId,
      accountName: categoryById.get(row.categoryId)?.accountName ?? row.categoryId,
      className: schoolById.get(row.locationId)?.className ?? row.locationId,
      ourCents: row.ourCents,
      gymdeskCents: row.gymdeskCents,
      varianceCents: variance,
      note: lineNote(row.ourCents, row.gymdeskCents),
    });
  }

  const ourTotalCents = [...ours.values()].reduce((s, r) => s + r.cents, 0);
  const gymdeskTotalCents = [...theirs.values()].reduce((s, r) => s + r.cents, 0);
  const varianceCents = ourTotalCents - gymdeskTotalCents;

  let status: QboTieOutStatus;
  if (Math.abs(varianceCents) >= tolerance.blockMinVarianceCents) {
    status = 'blocked';
  } else if (Math.abs(varianceCents) <= tolerance.totalTolCents && lineVariances.length === 0) {
    status = 'tie_out';
  } else {
    status = 'variance';
  }

  return { ourTotalCents, gymdeskTotalCents, varianceCents, lineVariances, lineVarianceCount: lineVariances.length, status };
}

/** Our-side ledger scoped to a window (+ optional school). */
export function ourLedgerForWindow(
  lines: QboLedgerLine[],
  windowStart: string,
  windowEnd: string,
  location: string | null,
): QboLedgerLine[] {
  return lines.filter(l =>
    l.on >= windowStart && l.on <= windowEnd && (location === null || l.locationId === location));
}

// ===========================================================================
// DB-backed handlers. Everything below RECORDS a tie-out / its line variances or
// READS them — nothing charges, calls a gateway, or syncs to QuickBooks. Finance-
// scoped and gated offline via assertQboOffline(env).
// ===========================================================================

export type QboParallelEnv = QboEnv & { QBO_SYNC_ENABLED?: string };

type DispatchResult = { status: number; body: unknown };

type ReconScopeRow = { id: string; location_id: string | null };

function canSeeScope(actor: Actor, locationId: string | null): boolean {
  if (locationId === null) return seesAllSchools(platformRoleOf(actor));
  return canSeeLocation(actor, locationId);
}

function readDate(value: unknown, field: string): string {
  const s = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new CrmError(400, 'bad_date', `${field} must be YYYY-MM-DD.`);
  return s;
}

/** Normalize an optional location scope, enforcing finance visibility (same rule as
 *  par-reconcile). Omitted → all-schools, which needs full-school access. */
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

/** Parse + validate the supplied GymDesk-booked figures, enforcing scope. */
function readGymdeskLines(actor: Actor, raw: unknown, location: string | null): GymdeskBookedLine[] {
  if (!Array.isArray(raw)) throw new CrmError(400, 'bad_gymdesk', 'gymdeskLines must be an array.');
  if (raw.length > 500) throw new CrmError(400, 'too_many_lines', 'Send at most 500 GymDesk lines.');
  const out: GymdeskBookedLine[] = [];
  for (const item of raw) {
    const row = item as Record<string, unknown>;
    const categoryId = String(row?.categoryId ?? '').trim();
    if (!(QBO_CATEGORY_IDS as readonly string[]).includes(categoryId)) {
      throw new CrmError(400, 'bad_category', 'Unknown QuickBooks category.');
    }
    const locationId = String(row?.locationId ?? '').trim();
    if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (location !== null && locationId !== location) {
      throw new CrmError(400, 'scope_mismatch', 'A scoped window only reconciles its own school.');
    }
    if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
    const bookedCents = Number(row?.bookedCents);
    if (!Number.isInteger(bookedCents) || bookedCents < 0) {
      throw new CrmError(400, 'bad_amount', 'bookedCents must be a non-negative integer.');
    }
    out.push({ categoryId, locationId, bookedCents });
  }
  return out;
}

export type PrepareQboInput = {
  windowStart: unknown;
  windowEnd: unknown;
  location?: unknown;
  gymdeskLines: unknown;
  /** Our-side ledger source; defaults to the gated-off engine's QBO ledger. */
  sourceLines?: QboLedgerLine[];
  tolerance?: QboReconTolerance;
};

/**
 * POST /v1/parallel/qbo-reconciliation — derive our would-be journal for the window,
 * reconcile it against the supplied GymDesk-booked figures, and UPSERT the tie-out
 * parent + REPLACE its line-variance children in one transaction. A PREPARED
 * books-match input to the owner's par-signoff. Finance-scoped, offline-gated; it
 * never syncs to QuickBooks and never charges.
 */
export async function prepareQboReconciliation(
  pool: SqlPool,
  actor: Actor,
  input: PrepareQboInput,
  env: QboParallelEnv,
): Promise<DispatchResult> {
  assertFinance(actor);
  assertQboOffline(env); // QBO stays offline: no Intuit call, no sync, ever.
  if (findCardPayload(input as Record<string, unknown>)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Reconciliation never charges.');
  }

  const windowStart = readDate(input.windowStart, 'windowStart');
  const windowEnd = readDate(input.windowEnd, 'windowEnd');
  if (windowEnd < windowStart) throw new CrmError(400, 'bad_window', 'windowEnd must be on or after windowStart.');
  const location = readScope(actor, input.location);
  const gymdeskLines = readGymdeskLines(actor, input.gymdeskLines, location);

  // Comparing GymDesk with made-up sales would save a difference that is not real.
  if (!input.sourceLines) throw new CrmError(409, 'not_ready', 'Comparing with GymDesk is not ready yet. Nothing was saved.');
  const ourLines = ourLedgerForWindow(input.sourceLines, windowStart, windowEnd, location);
  const result = reconcileQboWindow(ourLines, gymdeskLines, input.tolerance ?? DEFAULT_QBO_RECON_TOLERANCE);

  let row: Record<string, any> | null = null;
  let updated = false;
  try {
    await withTx(pool, async (client: Sql) => {
      const up = await client.query(
        `insert into qbo_parallel_reconciliations
           (window_start, window_end, location_id, our_journal_cents, gymdesk_booked_cents,
            variance_cents, line_variance_count, status, prepared_by)
         values ($1::date, $2::date, $3, $4, $5, $6, $7, $8, $9)
         on conflict (window_start, window_end, coalesce(location_id, '__all__'))
           do update set our_journal_cents = excluded.our_journal_cents,
                         gymdesk_booked_cents = excluded.gymdesk_booked_cents,
                         variance_cents = excluded.variance_cents,
                         line_variance_count = excluded.line_variance_count,
                         status = excluded.status,
                         prepared_by = excluded.prepared_by,
                         updated_at = now()
         returning id, window_start, window_end, location_id, our_journal_cents,
                   gymdesk_booked_cents, variance_cents, line_variance_count, status,
                   prepared_by, created_at, updated_at, (xmax <> 0) as updated`,
        [windowStart, windowEnd, location, result.ourTotalCents, result.gymdeskTotalCents,
          result.varianceCents, result.lineVarianceCount, result.status, actor.email],
      );
      row = up.rows[0];
      updated = Boolean(row?.updated);
      const reconId = String(row!.id);
      // Replace the child line variances for this tie-out.
      await client.query(`delete from qbo_parallel_line_variances where reconciliation_id = $1`, [reconId]);
      for (const lv of result.lineVariances) {
        await client.query(
          `insert into qbo_parallel_line_variances
             (reconciliation_id, category_id, account_name, class_name, our_cents, gymdesk_cents, variance_cents, note)
           values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [reconId, lv.categoryId, lv.accountName, lv.className, lv.ourCents, lv.gymdeskCents, lv.varianceCents, lv.note],
        );
      }
    });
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
      ourJournalCents: Number(row!.our_journal_cents),
      gymdeskBookedCents: Number(row!.gymdesk_booked_cents),
      varianceCents: Number(row!.variance_cents),
      lineVarianceCount: Number(row!.line_variance_count),
      status: String(row!.status),
      preparedBy: row!.prepared_by == null ? null : String(row!.prepared_by),
      lineVariances: result.lineVariances,
      createdAt: row!.created_at ? String(row!.created_at) : null,
      updatedAt: row!.updated_at ? String(row!.updated_at) : null,
      idempotent: updated,
      synced: false as const,
      charged: false as const,
    },
  };
}

function publicRecon(row: Record<string, any>) {
  return {
    id: String(row.id),
    windowStart: String(row.window_start),
    windowEnd: String(row.window_end),
    locationId: row.location_id ? String(row.location_id) : null,
    ourJournalCents: Number(row.our_journal_cents),
    gymdeskBookedCents: Number(row.gymdesk_booked_cents),
    varianceCents: Number(row.variance_cents),
    lineVarianceCount: Number(row.line_variance_count),
    status: String(row.status),
    preparedBy: row.prepared_by == null ? null : String(row.prepared_by),
    createdAt: row.created_at ? String(row.created_at) : null,
    updatedAt: row.updated_at ? String(row.updated_at) : null,
  };
}

/**
 * GET /v1/parallel/qbo-reconciliation — recent tie-outs for the scope. A location
 * filter lists that school's tie-outs; omitted lists the all-schools tie-outs (needs
 * full-school access). Finance-scoped, read-only.
 */
export async function listQboReconciliations(
  pool: SqlPool,
  actor: Actor,
  search: URLSearchParams,
  env: QboParallelEnv,
): Promise<DispatchResult> {
  assertFinance(actor);
  assertQboOffline(env); // QBO stays offline: records are read-only, nothing syncs.
  const location = readScope(actor, search.get('locationId'));
  const limitRaw = Number(search.get('limit') ?? '50');
  const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.floor(limitRaw))) : 50;

  const where = location ? 'location_id = $1' : 'location_id is null';
  const params = location ? [location, limit] : [limit];
  const r = await pool.query(
    `select id, window_start, window_end, location_id, our_journal_cents, gymdesk_booked_cents,
            variance_cents, line_variance_count, status, prepared_by, created_at, updated_at
     from qbo_parallel_reconciliations
     where ${where}
     order by window_end desc, created_at desc
     limit ${location ? '$2' : '$1'}`,
    params,
  );
  return { status: 200, body: { locationId: location, reconciliations: r.rows.map(publicRecon) } };
}

/**
 * GET /v1/parallel/qbo-reconciliation/:id — one tie-out and its line variances, so
 * finance can see exactly which accounts are off. Finance-scoped, read-only.
 */
export async function getQboReconciliation(
  pool: SqlPool,
  actor: Actor,
  id: string,
  env: QboParallelEnv,
): Promise<DispatchResult> {
  assertFinance(actor);
  assertQboOffline(env); // QBO stays offline: records are read-only, nothing syncs.
  const reconId = assertUuid(String(id ?? '').trim());
  const r = await pool.query(
    `select id, window_start, window_end, location_id, our_journal_cents, gymdesk_booked_cents,
            variance_cents, line_variance_count, status, prepared_by, created_at, updated_at
     from qbo_parallel_reconciliations where id = $1`,
    [reconId],
  );
  if (!r.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = r.rows[0] as Record<string, any> & ReconScopeRow;
  if (!canSeeScope(actor, row.location_id ? String(row.location_id) : null)) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  const lv = await pool.query(
    `select category_id, account_name, class_name, our_cents, gymdesk_cents, variance_cents, note
     from qbo_parallel_line_variances where reconciliation_id = $1
     order by id`,
    [reconId],
  );
  return {
    status: 200,
    body: {
      ...publicRecon(row),
      lineVariances: lv.rows.map(x => ({
        categoryId: x.category_id == null ? null : String(x.category_id),
        accountName: String(x.account_name),
        className: x.class_name == null ? null : String(x.class_name),
        ourCents: Number(x.our_cents),
        gymdeskCents: Number(x.gymdesk_cents),
        varianceCents: Number(x.variance_cents),
        note: x.note == null ? null : String(x.note),
      })),
    },
  };
}

/**
 * Matches the par-qbo routes:
 *   POST /v1/parallel/qbo-reconciliation       — prepare a window tie-out (finance)
 *   GET  /v1/parallel/qbo-reconciliation       — list recent tie-outs (finance)
 *   GET  /v1/parallel/qbo-reconciliation/:id   — one tie-out + line variances (finance)
 * Records and reads only — it never charges and never syncs to QuickBooks.
 */
export function isQboParallelPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'parallel' || parts[2] !== 'qbo-reconciliation') return false;
  if (parts.length === 3) return method === 'POST' || method === 'GET';
  if (parts.length === 4) return method === 'GET';
  return false;
}

/** Dispatch the par-qbo routes. Returns a `{ status, body }` DispatchResult. */
export async function handleQboParallel(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: QboParallelEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (ctx.parts.length === 4) return getQboReconciliation(ctx.pool, ctx.actor, ctx.parts[3], ctx.env);
  if (ctx.method === 'GET') return listQboReconciliations(ctx.pool, ctx.actor, ctx.search, ctx.env);
  // Spread the raw body so findCardPayload in prepare scans every field the caller
  // sent (a card hidden anywhere is rejected), then map the known inputs over it.
  return prepareQboReconciliation(
    ctx.pool,
    ctx.actor,
    {
      ...ctx.body,
      windowStart: ctx.body.windowStart,
      windowEnd: ctx.body.windowEnd,
      location: ctx.body.locationId,
      gymdeskLines: ctx.body.gymdeskLines,
      sourceLines: undefined,
    },
    ctx.env,
  );
}
