/**
 * Parallel-run reconciliation (par-reconcile). DB-free and network-free.
 *
 * Two halves, both proven never-charge / never-move-money:
 *   - The PURE roll-up (rollupWindow): run count, total drift, unresolved count, and
 *     the derived go / hold / no_go recommendation across matched, unresolved
 *     amount-mismatch, resolved-but-accepted, needs_fix, and over-tolerance drift cases.
 *   - The DB-backed handlers (resolveDiscrepancy / prepareSignoff / getReconciliation /
 *     handleParallelReconcile) through an injected in-memory Postgres mock: a resolution
 *     UPSERTs + validates status/note and is idempotent; a prepared sign-off computes +
 *     upserts the roll-up; reads/writes are finance-scoped; an unknown school is refused;
 *     a card/phone payload is rejected. NOTHING here charges a card or touches a gateway.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RECON_THRESHOLDS,
  handleParallelReconcile,
  isParallelReconcilePath,
  prepareSignoff,
  resolveDiscrepancy,
  rollupWindow,
  type ReconDiscrepancy,
  type ReconResolution,
  type ReconRun,
} from '../src/parallel-reconcile.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

// ===========================================================================
// Part A — the pure roll-up (no DB, no env)
// ===========================================================================

test('isParallelReconcilePath matches the par-reconcile routes only', () => {
  assert.equal(isParallelReconcilePath('POST', ['v1', 'parallel', 'resolutions']), true);
  assert.equal(isParallelReconcilePath('GET', ['v1', 'parallel', 'reconciliation']), true);
  assert.equal(isParallelReconcilePath('POST', ['v1', 'parallel', 'signoff-prep']), true);
  // Wrong methods
  assert.equal(isParallelReconcilePath('GET', ['v1', 'parallel', 'resolutions']), false);
  assert.equal(isParallelReconcilePath('POST', ['v1', 'parallel', 'reconciliation']), false);
  assert.equal(isParallelReconcilePath('GET', ['v1', 'parallel', 'signoff-prep']), false);
  // Does not steal the par-shadow routes or anything else
  assert.equal(isParallelReconcilePath('POST', ['v1', 'parallel', 'shadow-runs']), false);
  assert.equal(isParallelReconcilePath('GET', ['v1', 'parallel', 'reconciliation', 'x']), false);
  assert.equal(isParallelReconcilePath('POST', ['v1', 'resolutions']), false);
});

const run = (driftCents: number): ReconRun => ({ driftCents });
const disc = (runId: string, memberId: string, kind: ReconDiscrepancy['kind']): ReconDiscrepancy => ({ runId, memberId, kind });
const reso = (runId: string, memberId: string, kind: ReconResolution['kind'], status: ReconResolution['status']): ReconResolution => ({ runId, memberId, kind, status });

test('rollupWindow: a clean window with zero drift and no discrepancies is GO', () => {
  const r = rollupWindow([run(0), run(0)], [], []);
  assert.equal(r.totalRuns, 2);
  assert.equal(r.totalDriftCents, 0);
  assert.equal(r.unresolvedCount, 0);
  assert.equal(r.needsFixCount, 0);
  assert.equal(r.recommendation, 'go');
});

test('rollupWindow: all discrepancies resolved (explained/accepted) and zero drift is GO', () => {
  const discrepancies = [disc('r1', 'A', 'would_only'), disc('r1', 'B', 'gymdesk_only'), disc('r2', 'C', 'amount_mismatch')];
  const resolutions = [
    reso('r1', 'A', 'would_only', 'explained'),
    reso('r1', 'B', 'gymdesk_only', 'accepted'),
    reso('r2', 'C', 'amount_mismatch', 'accepted'),
  ];
  const r = rollupWindow([run(0), run(0)], discrepancies, resolutions);
  assert.equal(r.unresolvedCount, 0);
  assert.equal(r.recommendation, 'go');
});

test('rollupWindow: an unresolved non-amount discrepancy is HOLD, not no_go', () => {
  const r = rollupWindow([run(0)], [disc('r1', 'A', 'would_only')], []);
  assert.equal(r.unresolvedCount, 1);
  assert.equal(r.recommendation, 'hold');
});

test('rollupWindow: an unresolved amount_mismatch forces NO_GO', () => {
  const r = rollupWindow([run(0)], [disc('r1', 'A', 'amount_mismatch')], []);
  assert.equal(r.unresolvedCount, 1);
  assert.equal(r.recommendation, 'no_go');
  // ... but resolving it (accepted) clears the no_go.
  const r2 = rollupWindow([run(0)], [disc('r1', 'A', 'amount_mismatch')], [reso('r1', 'A', 'amount_mismatch', 'accepted')]);
  assert.equal(r2.unresolvedCount, 0);
  assert.equal(r2.recommendation, 'go');
});

test('rollupWindow: a needs_fix disposition forces NO_GO even for a non-amount kind', () => {
  const r = rollupWindow([run(0)], [disc('r1', 'A', 'would_only')], [reso('r1', 'A', 'would_only', 'needs_fix')]);
  assert.equal(r.needsFixCount, 1);
  assert.equal(r.unresolvedCount, 1); // needs_fix is NOT a resolved status
  assert.equal(r.recommendation, 'no_go');
});

test('rollupWindow: open/investigating count as unresolved (HOLD), not resolved', () => {
  const discrepancies = [disc('r1', 'A', 'would_only'), disc('r1', 'B', 'gymdesk_only')];
  const resolutions = [reso('r1', 'A', 'would_only', 'open'), reso('r1', 'B', 'gymdesk_only', 'investigating')];
  const r = rollupWindow([run(0)], discrepancies, resolutions);
  assert.equal(r.unresolvedCount, 2);
  assert.equal(r.recommendation, 'hold');
});

test('rollupWindow: over-tolerance total drift (>= noGoMinDriftCents) is NO_GO even with everything resolved', () => {
  // Two runs summing to $100 drift, at the default no_go floor of 10000 cents.
  const r = rollupWindow([run(6000), run(4000)], [], []);
  assert.equal(r.totalDriftCents, 10000);
  assert.equal(r.unresolvedCount, 0);
  assert.equal(r.recommendation, 'no_go');
});

test('rollupWindow: small drift above goMaxDriftCents but below no_go floor is HOLD', () => {
  const r = rollupWindow([run(250)], [], []);
  assert.equal(r.totalDriftCents, 250);
  assert.equal(r.recommendation, 'hold');
});

test('rollupWindow: thresholds are configurable (a looser go tolerance passes the same window)', () => {
  const window = [run(250)];
  assert.equal(rollupWindow(window, [], []).recommendation, 'hold');
  assert.equal(
    rollupWindow(window, [], [], { goMaxDriftCents: 500, noGoMinDriftCents: 10000 }).recommendation,
    'go',
  );
  assert.deepEqual(DEFAULT_RECON_THRESHOLDS, { goMaxDriftCents: 0, noGoMinDriftCents: 10000 });
});

test('rollupWindow: drift is summed from non-negative rounded run drifts', () => {
  const r = rollupWindow([run(100), run(200), run(-50)], [], []);
  // negative drift clamps to 0 (drift is already an absolute value upstream)
  assert.equal(r.totalDriftCents, 300);
});

// ===========================================================================
// Part B — the handlers with an in-memory pg mock
// ===========================================================================

type Row = Record<string, any>;

/** SQL statements that WRITE a table other than this layer's two record-only tables. */
function forbiddenWrites(seenSql: string[]): string[] {
  return seenSql.filter(s => {
    const q = s.toLowerCase().trim();
    if (!/^(insert|update|delete)\b/.test(q)) return false;
    return !/shadow_discrepancy_resolutions|parallel_reconciliation_signoffs/.test(q);
  });
}

function resoKey(run_id: string, member_id: string, kind: string) {
  return `${run_id}|${member_id}|${kind}`;
}
function signoffKey(a: string, b: string, loc: string | null) {
  return `${a}|${b}|${loc ?? '__all__'}`;
}

function makeMock(seed?: { runs?: Row[]; discrepancies?: Row[] }) {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const runs: Row[] = seed?.runs ?? [];
  const shadowDiscrepancies: Row[] = seed?.discrepancies ?? [];
  const resolutions: Row[] = [];
  const signoffs: Row[] = [];
  const seenSql: string[] = [];
  const empty = { rows: [] as Row[], rowCount: 0 };

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();

    // --- shadow run scope lookup (resolveDiscrepancy) ---
    if (q.startsWith('select') && q.includes('from shadow_billing_runs where id =')) {
      const hit = runs.find(r => r.id === String(params[0]));
      return hit ? { rows: [hit], rowCount: 1 } : empty;
    }
    // --- window runs (loadWindow) ---
    if (q.startsWith('select') && q.includes('from shadow_billing_runs') && q.includes('run_on >=')) {
      const [start, end] = params as [string, string];
      const loc = q.includes('location_id = $3') ? String(params[2]) : null;
      const rows = runs.filter(r =>
        String(r.run_on) >= start && String(r.run_on) <= end &&
        (loc === null ? r.location_id == null : r.location_id === loc));
      return { rows, rowCount: rows.length };
    }
    // --- window discrepancies (loadWindow) ---
    if (q.startsWith('select') && q.includes('from shadow_billing_discrepancies where run_id = any')) {
      const ids = (params[0] as string[]).map(String);
      const rows = shadowDiscrepancies.filter(d => ids.includes(String(d.run_id)));
      return { rows, rowCount: rows.length };
    }
    // --- window resolutions (loadWindow) ---
    if (q.startsWith('select') && q.includes('from shadow_discrepancy_resolutions where run_id = any')) {
      const ids = (params[0] as string[]).map(String);
      const rows = resolutions.filter(r => ids.includes(String(r.run_id)));
      return { rows, rowCount: rows.length };
    }
    // --- upsert a resolution ---
    if (q.startsWith('insert into shadow_discrepancy_resolutions')) {
      const [run_id, member_id, kind, status, resolution_note, expected_cents, actor_staff_id, actor_email] = params as any[];
      const k = resoKey(String(run_id), String(member_id), String(kind));
      let row = resolutions.find(r => r._key === k);
      let updated: boolean;
      if (row) {
        Object.assign(row, { status, resolution_note, expected_cents, actor_staff_id, actor_email, updated_at: '2026-12-02T13:00:00Z' });
        updated = true;
      } else {
        row = {
          _key: k, id: uuid(), run_id, member_id, kind, status, resolution_note,
          expected_cents: expected_cents ?? null, actor_staff_id: actor_staff_id ?? null,
          actor_email, created_at: '2026-12-02T12:00:00Z', updated_at: '2026-12-02T12:00:00Z',
        };
        resolutions.push(row);
        updated = false;
      }
      return { rows: [{ ...row, updated }], rowCount: 1 };
    }
    // --- upsert a signoff ---
    if (q.startsWith('insert into parallel_reconciliation_signoffs')) {
      const [window_start, window_end, location_id, total_runs, total_drift_cents, unresolved_count, recommendation, prepared_by] = params as any[];
      const k = signoffKey(String(window_start), String(window_end), location_id == null ? null : String(location_id));
      let row = signoffs.find(r => r._key === k);
      let updated: boolean;
      if (row) {
        Object.assign(row, { total_runs, total_drift_cents, unresolved_count, recommendation, prepared_by, updated_at: '2026-12-02T13:00:00Z' });
        updated = true;
      } else {
        row = {
          _key: k, id: uuid(), window_start, window_end, location_id: location_id ?? null,
          total_runs, total_drift_cents, unresolved_count, recommendation, prepared_by,
          created_at: '2026-12-02T12:00:00Z', updated_at: '2026-12-02T12:00:00Z',
        };
        signoffs.push(row);
        updated = false;
      }
      return { rows: [{ ...row, updated }], rowCount: 1 };
    }
    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, runs, resolutions, signoffs, shadowDiscrepancies, seenSql };
}

function financeAdmin(locs = ['waunakee', 'verona']): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function financeStaff(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'fin@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function plainStaff(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'desk@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

const RUN_ID = '00000000-0000-4000-8000-0000000000aa';
function seededRun(over: Partial<Row> = {}): Row {
  return { id: RUN_ID, run_on: '2026-12-01', location_id: 'waunakee', drift_cents: 500, ...over };
}
function seededDisc(over: Partial<Row> = {}): Row {
  return { run_id: RUN_ID, member_id: 'B', kind: 'amount_mismatch', our_cents: 5000, gymdesk_cents: 5500, our_reason: 'would_charge', ...over };
}

function ctx(over: Partial<Parameters<typeof handleParallelReconcile>[0]> & { pool: SqlPool }) {
  return {
    method: 'POST',
    parts: ['v1', 'parallel', 'resolutions'],
    search: new URLSearchParams(),
    actor: financeAdmin(),
    body: {},
    ...over,
  } as Parameters<typeof handleParallelReconcile>[0];
}

const RESOLVE_BODY = () => ({ runId: RUN_ID, memberId: 'B', kind: 'amount_mismatch', status: 'accepted', resolutionNote: 'GymDesk pro-rated a mid-cycle join; we charge full. Expected ours.', expectedCents: 5000 });

test('POST /resolutions upserts a resolution: insert then update in place (idempotent)', async () => {
  const mock = makeMock({ runs: [seededRun()] });
  const first = await handleParallelReconcile(ctx({ pool: mock.pool, body: RESOLVE_BODY() }));
  assert.equal(first.status, 201);
  assert.equal((first.body as any).idempotent, false);
  assert.equal((first.body as any).status, 'accepted');
  assert.equal((first.body as any).expectedCents, 5000);
  assert.equal(mock.resolutions.length, 1);

  // Re-resolve the same (run, member, kind) with a new status: updates in place.
  const second = await handleParallelReconcile(ctx({ pool: mock.pool, body: { ...RESOLVE_BODY(), status: 'needs_fix', resolutionNote: 'Actually a bug: proration not implemented.' } }));
  assert.equal(second.status, 200);
  assert.equal((second.body as any).idempotent, true);
  assert.equal((second.body as any).id, (first.body as any).id); // same row
  assert.equal((second.body as any).status, 'needs_fix');
  assert.equal(mock.resolutions.length, 1); // not duplicated
  // Never-charge: no write to any table but the two reconciliation tables.
  assert.equal(forbiddenWrites(mock.seenSql).length, 0);
  assert.equal(mock.seenSql.some(s => /authorize|gateway|refundtransaction|submit|charge/i.test(s)), false);
});

test('POST /resolutions validates status, kind, and a required non-blank note', async () => {
  const mock = makeMock({ runs: [seededRun()] });
  await assert.rejects(
    handleParallelReconcile(ctx({ pool: mock.pool, body: { ...RESOLVE_BODY(), status: 'closed' } })),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_status',
  );
  await assert.rejects(
    handleParallelReconcile(ctx({ pool: mock.pool, body: { ...RESOLVE_BODY(), kind: 'weird' } })),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_kind',
  );
  await assert.rejects(
    handleParallelReconcile(ctx({ pool: mock.pool, body: { ...RESOLVE_BODY(), resolutionNote: '   ' } })),
    (e: unknown) => e instanceof CrmError && e.code === 'note_required',
  );
  await assert.rejects(
    handleParallelReconcile(ctx({ pool: mock.pool, body: { ...RESOLVE_BODY(), expectedCents: -5 } })),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_expected',
  );
  assert.equal(mock.resolutions.length, 0);
});

test('POST /resolutions refuses a card / phone payload before any DB access (never-charge)', async () => {
  const mock = makeMock({ runs: [seededRun()] });
  await assert.rejects(
    handleParallelReconcile(ctx({ pool: mock.pool, body: { ...RESOLVE_BODY(), cardNumber: '4111111111111111' } })),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  await assert.rejects(
    handleParallelReconcile(ctx({ pool: mock.pool, body: { ...RESOLVE_BODY(), expectedCents: '4242 4242 4242 4242' } })),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  assert.equal(mock.resolutions.length, 0);
  assert.equal(mock.seenSql.length, 0);
});

test('POST /resolutions is finance-scoped: plain staff refused; finance staff on the school allowed', async () => {
  const mock = makeMock({ runs: [seededRun()] });
  await assert.rejects(
    handleParallelReconcile(ctx({ pool: mock.pool, actor: plainStaff(), body: RESOLVE_BODY() })),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  const ok = await handleParallelReconcile(ctx({ pool: mock.pool, actor: financeStaff(['waunakee']), body: RESOLVE_BODY() }));
  assert.equal(ok.status, 201);
});

test('POST /resolutions 404s when the run is unknown or the actor cannot see its school', async () => {
  // Unknown run id.
  const mock = makeMock({ runs: [] });
  await assert.rejects(
    handleParallelReconcile(ctx({ pool: mock.pool, body: RESOLVE_BODY() })),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  // Finance staff who cannot see the run's school.
  const mock2 = makeMock({ runs: [seededRun()] });
  await assert.rejects(
    handleParallelReconcile(ctx({ pool: mock2.pool, actor: financeStaff(['verona']), body: RESOLVE_BODY() })),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  // An all-schools run needs full-school access.
  const mock3 = makeMock({ runs: [seededRun({ location_id: null })] });
  await assert.rejects(
    handleParallelReconcile(ctx({ pool: mock3.pool, actor: financeStaff(['waunakee']), body: RESOLVE_BODY() })),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  const ok = await handleParallelReconcile(ctx({ pool: mock3.pool, actor: financeAdmin(), body: RESOLVE_BODY() }));
  assert.equal(ok.status, 201);
});

test('GET /reconciliation lists open vs resolved and the recommendation for the window', async () => {
  const mock = makeMock({
    runs: [seededRun({ drift_cents: 500 })],
    discrepancies: [
      seededDisc({ member_id: 'B', kind: 'amount_mismatch' }),
      seededDisc({ member_id: 'C', kind: 'would_only', our_cents: 4000, gymdesk_cents: null }),
    ],
  });
  // Before resolving: an unresolved amount_mismatch -> no_go, both open.
  const before = await handleParallelReconcile(ctx({
    pool: mock.pool, method: 'GET', parts: ['v1', 'parallel', 'reconciliation'],
    search: new URLSearchParams({ windowStart: '2026-12-01', windowEnd: '2026-12-07', locationId: 'waunakee' }),
  }));
  assert.equal(before.status, 200);
  let body = before.body as any;
  assert.equal(body.rollup.totalRuns, 1);
  assert.equal(body.rollup.totalDriftCents, 500);
  assert.equal(body.rollup.unresolvedCount, 2);
  assert.equal(body.rollup.recommendation, 'no_go');
  assert.equal(body.open.length, 2);
  assert.equal(body.resolved.length, 0);

  // Resolve the amount_mismatch as accepted, the would_only as explained.
  await handleParallelReconcile(ctx({ pool: mock.pool, body: { runId: RUN_ID, memberId: 'B', kind: 'amount_mismatch', status: 'accepted', resolutionNote: 'ok' } }));
  await handleParallelReconcile(ctx({ pool: mock.pool, body: { runId: RUN_ID, memberId: 'C', kind: 'would_only', status: 'explained', resolutionNote: 'ok' } }));

  const after = await handleParallelReconcile(ctx({
    pool: mock.pool, method: 'GET', parts: ['v1', 'parallel', 'reconciliation'],
    search: new URLSearchParams({ windowStart: '2026-12-01', windowEnd: '2026-12-07', locationId: 'waunakee' }),
  }));
  body = after.body as any;
  assert.equal(body.rollup.unresolvedCount, 0);
  // Drift 500 > goMaxDriftCents 0 -> hold (not go), everything resolved.
  assert.equal(body.rollup.recommendation, 'hold');
  assert.equal(body.open.length, 0);
  assert.equal(body.resolved.length, 2);
});

test('GET /reconciliation validates the window dates and enforces scope', async () => {
  const mock = makeMock({ runs: [] });
  await assert.rejects(
    handleParallelReconcile(ctx({
      pool: mock.pool, method: 'GET', parts: ['v1', 'parallel', 'reconciliation'],
      search: new URLSearchParams({ windowStart: '2026-12-07', windowEnd: '2026-12-01', locationId: 'waunakee' }),
    })),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_window',
  );
  await assert.rejects(
    handleParallelReconcile(ctx({
      pool: mock.pool, method: 'GET', parts: ['v1', 'parallel', 'reconciliation'],
      search: new URLSearchParams({ windowStart: 'nope', windowEnd: '2026-12-01' }),
    })),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_date',
  );
  // All-schools window needs full-school access.
  await assert.rejects(
    handleParallelReconcile(ctx({
      pool: mock.pool, method: 'GET', parts: ['v1', 'parallel', 'reconciliation'], actor: financeStaff(['waunakee']),
      search: new URLSearchParams({ windowStart: '2026-12-01', windowEnd: '2026-12-07' }),
    })),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  // Unknown school refused.
  await assert.rejects(
    handleParallelReconcile(ctx({
      pool: mock.pool, method: 'GET', parts: ['v1', 'parallel', 'reconciliation'],
      search: new URLSearchParams({ windowStart: '2026-12-01', windowEnd: '2026-12-07', locationId: 'eastmadison' }),
    })),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
});

test('POST /signoff-prep computes the roll-up and upserts a prepared sign-off row (idempotent)', async () => {
  const mock = makeMock({
    runs: [seededRun({ drift_cents: 500 })],
    discrepancies: [seededDisc({ member_id: 'B', kind: 'amount_mismatch' })],
  });
  const body = { windowStart: '2026-12-01', windowEnd: '2026-12-07', locationId: 'waunakee' };
  const first = await handleParallelReconcile(ctx({ pool: mock.pool, parts: ['v1', 'parallel', 'signoff-prep'], body }));
  assert.equal(first.status, 201);
  let b = first.body as any;
  assert.equal(b.idempotent, false);
  assert.equal(b.totalRuns, 1);
  assert.equal(b.totalDriftCents, 500);
  assert.equal(b.unresolvedCount, 1);
  assert.equal(b.recommendation, 'no_go'); // unresolved amount_mismatch
  assert.equal(b.preparedBy, 'mike@lvlupma.com');
  assert.equal(mock.signoffs.length, 1);

  // Resolve it, then re-prepare the SAME window: the row updates in place.
  await handleParallelReconcile(ctx({ pool: mock.pool, body: { runId: RUN_ID, memberId: 'B', kind: 'amount_mismatch', status: 'accepted', resolutionNote: 'ok' } }));
  const second = await handleParallelReconcile(ctx({ pool: mock.pool, parts: ['v1', 'parallel', 'signoff-prep'], body }));
  assert.equal(second.status, 200);
  b = second.body as any;
  assert.equal(b.idempotent, true);
  assert.equal(b.id, (first.body as any).id); // same row
  assert.equal(b.unresolvedCount, 0);
  assert.equal(b.recommendation, 'hold'); // drift 500 > 0 but resolved
  assert.equal(mock.signoffs.length, 1); // not duplicated
  // Never-charge.
  assert.equal(forbiddenWrites(mock.seenSql).length, 0);
  assert.equal(mock.seenSql.some(s => /authorize|gateway|refundtransaction|submit/i.test(s)), false);
});

test('POST /signoff-prep is finance-scoped and rejects a card payload', async () => {
  const mock = makeMock({ runs: [seededRun()] });
  await assert.rejects(
    handleParallelReconcile(ctx({ pool: mock.pool, parts: ['v1', 'parallel', 'signoff-prep'], actor: plainStaff(), body: { windowStart: '2026-12-01', windowEnd: '2026-12-07', locationId: 'waunakee' } })),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    handleParallelReconcile(ctx({ pool: mock.pool, parts: ['v1', 'parallel', 'signoff-prep'], body: { windowStart: '2026-12-01', windowEnd: '2026-12-07', locationId: 'waunakee', cardNumber: '4111111111111111' } })),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  assert.equal(mock.signoffs.length, 0);
});

test('an unauthenticated caller is refused before any DB access', async () => {
  const mock = makeMock({ runs: [seededRun()] });
  await assert.rejects(
    handleParallelReconcile(ctx({ pool: mock.pool, actor: null, body: RESOLVE_BODY() })),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
  assert.equal(mock.seenSql.length, 0);
});

test('resolveDiscrepancy and prepareSignoff are callable directly and never charge', async () => {
  const mock = makeMock({ runs: [seededRun()], discrepancies: [seededDisc()] });
  const r1 = await resolveDiscrepancy(mock.pool, financeAdmin(), RESOLVE_BODY());
  assert.equal(r1.status, 201);
  const r2 = await prepareSignoff(mock.pool, financeAdmin(), { windowStart: '2026-12-01', windowEnd: '2026-12-07', locationId: 'waunakee' });
  assert.equal(r2.status, 201);
  assert.equal(forbiddenWrites(mock.seenSql).length, 0);
  assert.equal(mock.seenSql.some(s => /authorize|gateway|refundtransaction|submit/i.test(s)), false);
});
