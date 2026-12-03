/**
 * Parallel-run QuickBooks reconciliation (par-qbo). DB-free and network-free.
 *
 * Two halves, both proven never-charge / never-sync / never-move-money:
 *   - The PURE tie-out (reconcileQboWindow): aggregate our would-be journal and the
 *     GymDesk-booked figures onto the shared category/account model and compute the
 *     per-line + total variance and the derived tie_out / variance / blocked status —
 *     across exact-match, within-tolerance, one-account-off, large-gap, and
 *     only-on-one-side cases.
 *   - The DB-backed handlers (prepareQboReconciliation / list / get / handleQboParallel)
 *     through an injected in-memory Postgres mock: a prepare UPSERTs the parent +
 *     REPLACES its line-variance children and is idempotent; reads/writes are
 *     finance-scoped; an unknown school is refused; a card/phone payload is rejected;
 *     the QBO-offline gate is enforced and NO sync/gateway SQL is ever issued — even
 *     with QBO_SYNC_ENABLED on in the test env.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_QBO_RECON_TOLERANCE,
  getQboReconciliation,
  handleQboParallel,
  isQboParallelPath,
  listQboReconciliations,
  prepareQboReconciliation,
  reconcileQboWindow,
  type GymdeskBookedLine,
  type QboParallelEnv,
} from '../src/qbo-parallel.ts';
import type { QboLedgerLine } from '../src/qbo-export.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const OFFLINE: QboParallelEnv = { QBO_ENABLED: '0', QBO_SYNC_ENABLED: '0' };

// ===========================================================================
// Part A — the pure tie-out (no DB, no env)
// ===========================================================================

const oline = (categoryId: string, locationId: string, grossCents: number, on = '2026-11-05'): QboLedgerLine => ({
  id: `${categoryId}-${locationId}-${grossCents}-${on}`,
  on,
  locationId,
  categoryId,
  count: 1,
  grossCents,
  refundCents: 0,
  creditCents: 0,
  method: 'card',
  memo: '',
});
const gline = (categoryId: string, locationId: string, bookedCents: number): GymdeskBookedLine => ({ categoryId, locationId, bookedCents });

test('isQboParallelPath matches the par-qbo routes only', () => {
  assert.equal(isQboParallelPath('POST', ['v1', 'parallel', 'qbo-reconciliation']), true);
  assert.equal(isQboParallelPath('GET', ['v1', 'parallel', 'qbo-reconciliation']), true);
  assert.equal(isQboParallelPath('GET', ['v1', 'parallel', 'qbo-reconciliation', 'abc']), true);
  // Wrong methods
  assert.equal(isQboParallelPath('PUT', ['v1', 'parallel', 'qbo-reconciliation']), false);
  assert.equal(isQboParallelPath('POST', ['v1', 'parallel', 'qbo-reconciliation', 'abc']), false);
  // Does not steal the par-shadow / par-reconcile routes or anything else
  assert.equal(isQboParallelPath('POST', ['v1', 'parallel', 'shadow-runs']), false);
  assert.equal(isQboParallelPath('GET', ['v1', 'parallel', 'reconciliation']), false);
  assert.equal(isQboParallelPath('POST', ['v1', 'parallel', 'signoff-prep']), false);
  assert.equal(isQboParallelPath('GET', ['v1', 'financials', 'quickbooks-export']), false);
});

test('reconcileQboWindow: exact tie-out is tie_out with zero variance and no line variances', () => {
  const r = reconcileQboWindow(
    [oline('tuition', 'waunakee', 22400), oline('events', 'waunakee', 6500)],
    [gline('tuition', 'waunakee', 22400), gline('events', 'waunakee', 6500)],
  );
  assert.equal(r.ourTotalCents, 28900);
  assert.equal(r.gymdeskTotalCents, 28900);
  assert.equal(r.varianceCents, 0);
  assert.equal(r.lineVarianceCount, 0);
  assert.deepEqual(r.lineVariances, []);
  assert.equal(r.status, 'tie_out');
});

test('reconcileQboWindow: a small gap is a variance by default but ties out under a looser tolerance', () => {
  const our = [oline('tuition', 'waunakee', 22400)];
  const theirs = [gline('tuition', 'waunakee', 22350)]; // $0.50 under
  const def = reconcileQboWindow(our, theirs);
  assert.equal(def.varianceCents, 50);
  assert.equal(def.lineVarianceCount, 1);
  assert.equal(def.status, 'variance');

  const loose = reconcileQboWindow(our, theirs, { perLineTolCents: 100, totalTolCents: 100, blockMinVarianceCents: 10000 });
  assert.equal(loose.varianceCents, 50);
  assert.equal(loose.lineVarianceCount, 0); // within per-line tolerance
  assert.equal(loose.status, 'tie_out');
  assert.deepEqual(DEFAULT_QBO_RECON_TOLERANCE, { perLineTolCents: 0, totalTolCents: 0, blockMinVarianceCents: 10000 });
});

test('reconcileQboWindow: a single off account is a variance with that one line flagged', () => {
  const r = reconcileQboWindow(
    [oline('tuition', 'waunakee', 22400), oline('events', 'waunakee', 6500)],
    [gline('tuition', 'waunakee', 22400), gline('events', 'waunakee', 6000)], // events $5 under
  );
  assert.equal(r.varianceCents, 500);
  assert.equal(r.lineVarianceCount, 1);
  assert.equal(r.lineVariances[0].categoryId, 'events');
  assert.equal(r.lineVariances[0].accountName, '4020 LVLUP Events');
  assert.equal(r.lineVariances[0].className, 'Waunakee');
  assert.equal(r.lineVariances[0].ourCents, 6500);
  assert.equal(r.lineVariances[0].gymdeskCents, 6000);
  assert.equal(r.lineVariances[0].varianceCents, 500);
  assert.match(r.lineVariances[0].note, /over GymDesk/);
  assert.equal(r.status, 'variance');
});

test('reconcileQboWindow: a large total gap (>= $100) is blocked', () => {
  const r = reconcileQboWindow(
    [oline('tuition', 'waunakee', 22400)],
    [gline('tuition', 'waunakee', 10000)], // $124 under
  );
  assert.equal(r.varianceCents, 12400);
  assert.equal(r.status, 'blocked');
  assert.equal(r.lineVarianceCount, 1);
});

test('reconcileQboWindow: a line present on only one side is a full variance with a directional note', () => {
  const r = reconcileQboWindow(
    [oline('retail', 'waunakee', 4500)], // only in our books
    [gline('gn_classes', 'goninjaW', 8900)], // only booked in GymDesk
  );
  assert.equal(r.ourTotalCents, 4500);
  assert.equal(r.gymdeskTotalCents, 8900);
  assert.equal(r.varianceCents, -4400);
  assert.equal(r.lineVarianceCount, 2);
  const retail = r.lineVariances.find(l => l.categoryId === 'retail')!;
  const classes = r.lineVariances.find(l => l.categoryId === 'gn_classes')!;
  assert.equal(retail.ourCents, 4500);
  assert.equal(retail.gymdeskCents, 0);
  assert.match(retail.note, /Only in our books/);
  assert.equal(classes.ourCents, 0);
  assert.equal(classes.gymdeskCents, 8900);
  assert.match(classes.note, /Only booked in GymDesk/);
  // |variance| 4400 < $100 floor but there ARE off lines -> variance.
  assert.equal(r.status, 'variance');
});

test('reconcileQboWindow: multiple ledger lines for the same (category, school) sum before comparison', () => {
  const r = reconcileQboWindow(
    [oline('tuition', 'waunakee', 22400), oline('tuition', 'waunakee', 15000)],
    [gline('tuition', 'waunakee', 37400)],
  );
  assert.equal(r.ourTotalCents, 37400);
  assert.equal(r.varianceCents, 0);
  assert.equal(r.status, 'tie_out');
});

test('reconcileQboWindow: an unknown category is ignored defensively on the our side', () => {
  const r = reconcileQboWindow(
    [oline('tuition', 'waunakee', 22400), oline('not_a_real_category', 'waunakee', 999999)],
    [gline('tuition', 'waunakee', 22400)],
  );
  assert.equal(r.ourTotalCents, 22400); // the bogus category did not count
  assert.equal(r.status, 'tie_out');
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
    return !/qbo_parallel_reconciliations|qbo_parallel_line_variances/.test(q);
  });
}
/** Any marker that would mean a charge, a gateway call, or a QBO sync. */
function syncOrChargeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s => /authorize|gateway|refundtransaction|submit|intuit|\bsync\b|\bcharge\b|qbo_sync/i.test(s));
}

function reconKey(window_start: string, window_end: string, loc: string | null) {
  return `${window_start}|${window_end}|${loc ?? '__all__'}`;
}

function makeMock() {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const recons: Row[] = [];
  const lineVars: Row[] = [];
  const seenSql: string[] = [];

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();

    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // --- upsert the parent reconciliation ---
    if (q.startsWith('insert into qbo_parallel_reconciliations')) {
      const [window_start, window_end, location_id, our, gym, variance, lineCount, status, prepared_by] = params as any[];
      const k = reconKey(String(window_start), String(window_end), location_id == null ? null : String(location_id));
      let row = recons.find(r => r._key === k);
      let updated: boolean;
      if (row) {
        Object.assign(row, {
          our_journal_cents: our, gymdesk_booked_cents: gym, variance_cents: variance,
          line_variance_count: lineCount, status, prepared_by, updated_at: '2026-12-02T13:00:00Z',
        });
        updated = true;
      } else {
        row = {
          _key: k, id: uuid(), window_start, window_end, location_id: location_id ?? null,
          our_journal_cents: our, gymdesk_booked_cents: gym, variance_cents: variance,
          line_variance_count: lineCount, status, prepared_by,
          created_at: '2026-12-02T12:00:00Z', updated_at: '2026-12-02T12:00:00Z',
        };
        recons.push(row);
        updated = false;
      }
      return { rows: [{ ...row, updated }], rowCount: 1 };
    }
    // --- replace children: delete ---
    if (q.startsWith('delete from qbo_parallel_line_variances')) {
      const rid = String(params[0]);
      for (let i = lineVars.length - 1; i >= 0; i--) if (String(lineVars[i].reconciliation_id) === rid) lineVars.splice(i, 1);
      return { rows: [], rowCount: 0 };
    }
    // --- insert a child line variance ---
    if (q.startsWith('insert into qbo_parallel_line_variances')) {
      const [reconciliation_id, category_id, account_name, class_name, our_cents, gymdesk_cents, variance_cents, note] = params as any[];
      lineVars.push({ id: uuid(), reconciliation_id, category_id, account_name, class_name, our_cents, gymdesk_cents, variance_cents, note });
      return { rows: [], rowCount: 1 };
    }
    // --- get one parent by id ---
    if (q.startsWith('select') && q.includes('from qbo_parallel_reconciliations where id =')) {
      const hit = recons.find(r => r.id === String(params[0]));
      return hit ? { rows: [hit], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    // --- list parents by scope ---
    if (q.startsWith('select') && q.includes('from qbo_parallel_reconciliations')) {
      const scoped = q.includes('location_id = $1');
      const loc = scoped ? String(params[0]) : null;
      const limit = Number(params[params.length - 1]);
      const rows = recons
        .filter(r => (scoped ? r.location_id === loc : r.location_id == null))
        .sort((a, b) => (a.window_end < b.window_end ? 1 : -1))
        .slice(0, limit);
      return { rows, rowCount: rows.length };
    }
    // --- get children for a parent ---
    if (q.startsWith('select') && q.includes('from qbo_parallel_line_variances where reconciliation_id =')) {
      const rid = String(params[0]);
      const rows = lineVars.filter(l => String(l.reconciliation_id) === rid);
      return { rows, rowCount: rows.length };
    }
    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, recons, lineVars, seenSql };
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

const SOURCE: QboLedgerLine[] = [oline('tuition', 'waunakee', 22400), oline('events', 'waunakee', 6500)];
function prepareInput(over: Record<string, unknown> = {}) {
  return {
    windowStart: '2026-11-01',
    windowEnd: '2026-11-30',
    location: 'waunakee',
    gymdeskLines: [gline('tuition', 'waunakee', 22400), gline('events', 'waunakee', 6000)],
    sourceLines: SOURCE,
    ...over,
  };
}

test('prepareQboReconciliation upserts the parent + replaces children, idempotently (never-charge/sync)', async () => {
  const mock = makeMock();
  const first = await prepareQboReconciliation(mock.pool, financeAdmin(), prepareInput(), OFFLINE);
  assert.equal(first.status, 201);
  let b = first.body as any;
  assert.equal(b.idempotent, false);
  assert.equal(b.ourJournalCents, 28900);
  assert.equal(b.gymdeskBookedCents, 28400);
  assert.equal(b.varianceCents, 500);
  assert.equal(b.lineVarianceCount, 1);
  assert.equal(b.status, 'variance');
  assert.equal(b.preparedBy, 'mike@lvlupma.com');
  assert.equal(b.synced, false);
  assert.equal(b.charged, false);
  assert.equal(mock.recons.length, 1);
  assert.equal(mock.lineVars.length, 1);
  assert.equal(mock.lineVars[0].category_id, 'events');

  // Re-run the SAME window with GymDesk now matching: upserts in place, children replaced.
  const second = await prepareQboReconciliation(
    mock.pool, financeAdmin(),
    prepareInput({ gymdeskLines: [gline('tuition', 'waunakee', 22400), gline('events', 'waunakee', 6500)] }),
    OFFLINE,
  );
  assert.equal(second.status, 200);
  b = second.body as any;
  assert.equal(b.idempotent, true);
  assert.equal(b.id, (first.body as any).id); // same row
  assert.equal(b.varianceCents, 0);
  assert.equal(b.status, 'tie_out');
  assert.equal(b.lineVarianceCount, 0);
  assert.equal(mock.recons.length, 1); // not duplicated
  assert.equal(mock.lineVars.length, 0); // children replaced (now none)

  // Never-charge / never-sync: only the two par-qbo tables are written, no sync markers.
  assert.equal(forbiddenWrites(mock.seenSql).length, 0);
  assert.equal(syncOrChargeMarkers(mock.seenSql), false);
});

test('prepareQboReconciliation validates window dates, order, and the GymDesk lines', async () => {
  const mock = makeMock();
  await assert.rejects(
    prepareQboReconciliation(mock.pool, financeAdmin(), prepareInput({ windowStart: 'nope' }), OFFLINE),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_date',
  );
  await assert.rejects(
    prepareQboReconciliation(mock.pool, financeAdmin(), prepareInput({ windowStart: '2026-11-30', windowEnd: '2026-11-01' }), OFFLINE),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_window',
  );
  await assert.rejects(
    prepareQboReconciliation(mock.pool, financeAdmin(), prepareInput({ gymdeskLines: [gline('not_real', 'waunakee', 100)] }), OFFLINE),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_category',
  );
  await assert.rejects(
    prepareQboReconciliation(mock.pool, financeAdmin(), prepareInput({ gymdeskLines: [{ categoryId: 'tuition', locationId: 'waunakee', bookedCents: -5 }] }), OFFLINE),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_amount',
  );
  // A scoped window refuses a GymDesk line for a different school.
  await assert.rejects(
    prepareQboReconciliation(mock.pool, financeAdmin(), prepareInput({ gymdeskLines: [gline('tuition', 'verona', 100)] }), OFFLINE),
    (e: unknown) => e instanceof CrmError && e.code === 'scope_mismatch',
  );
  assert.equal(mock.recons.length, 0);
});

test('prepareQboReconciliation refuses an unknown school and enforces finance scope', async () => {
  const mock = makeMock();
  // Unknown school as the window scope.
  await assert.rejects(
    prepareQboReconciliation(mock.pool, financeAdmin(), prepareInput({ location: 'eastmadison' }), OFFLINE),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
  // Plain (non-finance) staff refused.
  await assert.rejects(
    prepareQboReconciliation(mock.pool, plainStaff(), prepareInput(), OFFLINE),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  // Finance staff who cannot see the scoped school -> not found.
  await assert.rejects(
    prepareQboReconciliation(mock.pool, financeStaff(['verona']), prepareInput({ location: 'waunakee' }), OFFLINE),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  // An all-schools window needs full-school access.
  await assert.rejects(
    prepareQboReconciliation(mock.pool, financeStaff(['waunakee']), prepareInput({ location: undefined, gymdeskLines: [] }), OFFLINE),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  assert.equal(mock.recons.length, 0);
});

test('prepareQboReconciliation rejects a card / phone payload before any DB access', async () => {
  const mock = makeMock();
  await assert.rejects(
    prepareQboReconciliation(mock.pool, financeAdmin(), prepareInput({ cardNumber: '4111111111111111' }), OFFLINE),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  // A card hidden inside a GymDesk line is caught too (findCardPayload recurses).
  await assert.rejects(
    prepareQboReconciliation(mock.pool, financeAdmin(), prepareInput({ gymdeskLines: [{ categoryId: 'tuition', locationId: 'waunakee', bookedCents: 100, pan: '4242424242424242' }] }), OFFLINE),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  assert.equal(mock.recons.length, 0);
  assert.equal(mock.seenSql.length, 0);
});

test('prepareQboReconciliation enforces the QBO-offline gate but never has a sync path', async () => {
  // QBO_ENABLED on -> the whole feature refuses (this build never calls Intuit).
  const m1 = makeMock();
  await assert.rejects(
    prepareQboReconciliation(m1.pool, financeAdmin(), prepareInput(), { QBO_ENABLED: '1', QBO_SYNC_ENABLED: '0' }),
    (e: unknown) => e instanceof CrmError && e.code === 'qbo_network_disabled',
  );
  assert.equal(m1.seenSql.length, 0);

  // QBO_SYNC_ENABLED on (network off): the handler STILL works record-only and takes
  // no sync/charge path — the module simply has none.
  const m2 = makeMock();
  const res = await prepareQboReconciliation(m2.pool, financeAdmin(), prepareInput(), { QBO_ENABLED: '0', QBO_SYNC_ENABLED: '1' });
  assert.equal(res.status, 201);
  assert.equal(forbiddenWrites(m2.seenSql).length, 0);
  assert.equal(syncOrChargeMarkers(m2.seenSql), false);
});

test('getQboReconciliation returns the parent + its line variances, scope-gated', async () => {
  const mock = makeMock();
  const made = await prepareQboReconciliation(mock.pool, financeAdmin(), prepareInput(), OFFLINE);
  const id = (made.body as any).id;

  const got = await getQboReconciliation(mock.pool, financeAdmin(), id, OFFLINE);
  assert.equal(got.status, 200);
  const b = got.body as any;
  assert.equal(b.id, id);
  assert.equal(b.status, 'variance');
  assert.equal(b.lineVariances.length, 1);
  assert.equal(b.lineVariances[0].categoryId, 'events');
  assert.equal(b.lineVariances[0].varianceCents, 500);

  // Unknown id -> 404.
  await assert.rejects(
    getQboReconciliation(mock.pool, financeAdmin(), '00000000-0000-4000-8000-0000000000ff', OFFLINE),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  // A finance staff who cannot see the row's school -> 404 (not a leak).
  await assert.rejects(
    getQboReconciliation(mock.pool, financeStaff(['verona']), id, OFFLINE),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('listQboReconciliations lists the scope and enforces full-school access for all-schools', async () => {
  const mock = makeMock();
  await prepareQboReconciliation(mock.pool, financeAdmin(), prepareInput(), OFFLINE);

  const scoped = await listQboReconciliations(mock.pool, financeAdmin(), new URLSearchParams({ locationId: 'waunakee' }), OFFLINE);
  assert.equal(scoped.status, 200);
  assert.equal((scoped.body as any).reconciliations.length, 1);

  // Verona has nothing.
  const verona = await listQboReconciliations(mock.pool, financeAdmin(), new URLSearchParams({ locationId: 'verona' }), OFFLINE);
  assert.equal((verona.body as any).reconciliations.length, 0);

  // All-schools listing needs full-school access.
  await assert.rejects(
    listQboReconciliations(mock.pool, financeStaff(['waunakee']), new URLSearchParams(), OFFLINE),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  // Unknown school refused.
  await assert.rejects(
    listQboReconciliations(mock.pool, financeAdmin(), new URLSearchParams({ locationId: 'eastmadison' }), OFFLINE),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
});

function ctx(over: Partial<Parameters<typeof handleQboParallel>[0]> & { pool: SqlPool }) {
  return {
    method: 'POST',
    parts: ['v1', 'parallel', 'qbo-reconciliation'],
    search: new URLSearchParams(),
    actor: financeAdmin(),
    body: {},
    env: OFFLINE,
    ...over,
  } as Parameters<typeof handleQboParallel>[0];
}

test('handleQboParallel dispatches POST/GET/GET-:id and refuses an unauthenticated caller', async () => {
  const mock = makeMock();
  // Unauthenticated -> 401 before any DB access.
  await assert.rejects(
    handleQboParallel(ctx({ pool: mock.pool, actor: null })),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
  assert.equal(mock.seenSql.length, 0);

  // POST prepares (our-side defaults to the gated-off QBO sample ledger; a Nov window).
  const posted = await handleQboParallel(ctx({
    pool: mock.pool,
    body: { windowStart: '2026-11-01', windowEnd: '2026-11-30', locationId: 'waunakee', gymdeskLines: [] },
  }));
  assert.equal(posted.status, 201);
  const id = (posted.body as any).id;
  // GymDesk booked nothing against a full month of our Waunakee books -> a material
  // (> $100) gap, so the tie-out is BLOCKED.
  assert.equal((posted.body as any).status, 'blocked');
  assert.equal((posted.body as any).charged, false);
  assert.equal((posted.body as any).synced, false);

  // GET lists.
  const listed = await handleQboParallel(ctx({
    pool: mock.pool, method: 'GET', search: new URLSearchParams({ locationId: 'waunakee' }),
  }));
  assert.equal(listed.status, 200);
  assert.ok((listed.body as any).reconciliations.length >= 1);

  // GET /:id drills in.
  const one = await handleQboParallel(ctx({
    pool: mock.pool, method: 'GET', parts: ['v1', 'parallel', 'qbo-reconciliation', id],
  }));
  assert.equal(one.status, 200);
  assert.equal((one.body as any).id, id);

  // Never-charge / never-sync across the whole dispatch.
  assert.equal(forbiddenWrites(mock.seenSql).length, 0);
  assert.equal(syncOrChargeMarkers(mock.seenSql), false);
});

test('handleQboParallel rejects a card payload placed anywhere on the POST body', async () => {
  const mock = makeMock();
  await assert.rejects(
    handleQboParallel(ctx({
      pool: mock.pool,
      body: { windowStart: '2026-11-01', windowEnd: '2026-11-30', locationId: 'waunakee', gymdeskLines: [], cardNumber: '4111111111111111' },
    })),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  assert.equal(mock.recons.length, 0);
});
