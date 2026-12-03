/**
 * Persisted shadow-billing runs (par-shadow). DB-free and network-free.
 *
 * Two halves, both proven never-charge:
 *   - The PURE roll-up (summarizeShadowReport / combineSummaries /
 *     discrepanciesFromReport / shadowReportsForScope): the counts, the rolled-up
 *     would-charge vs GymDesk-actual dollar totals, and the drift the run row stores.
 *   - The ROUTE (handleShadowRuns / persistShadowRun) through an injected in-memory
 *     Postgres mock: compute a day's comparison from the provided members + GymDesk
 *     payments and UPSERT one run + its discrepancy children; a re-run REPLACES (no
 *     duplicate); reads/runs are finance-scoped; an unknown school is refused; and a
 *     card/phone payload is rejected. NOTHING here charges a card or touches a gateway.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  combineSummaries,
  discrepanciesFromReport,
  handleShadowRuns,
  isShadowBillingPath,
  persistShadowRun,
  shadowReportsForScope,
  summarizeShadowReport,
  type GymdeskPayment,
  type ShadowMember,
  type ShadowReport,
} from '../src/shadow-billing.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

// ===========================================================================
// Part A — the pure roll-up (no DB, no env)
// ===========================================================================

test('isShadowBillingPath matches the par-shadow routes only', () => {
  assert.equal(isShadowBillingPath('POST', ['v1', 'parallel', 'shadow-runs']), true);
  assert.equal(isShadowBillingPath('GET', ['v1', 'parallel', 'shadow-runs']), true);
  assert.equal(isShadowBillingPath('GET', ['v1', 'parallel', 'shadow-runs', 'abc']), true);
  assert.equal(isShadowBillingPath('POST', ['v1', 'parallel', 'shadow-runs', 'abc']), false);
  assert.equal(isShadowBillingPath('DELETE', ['v1', 'parallel', 'shadow-runs']), false);
  assert.equal(isShadowBillingPath('GET', ['v1', 'parallel', 'reconcile']), false);
  assert.equal(isShadowBillingPath('GET', ['v1', 'shadow-runs']), false);
});

function reportWithAllBuckets(): ShadowReport {
  return {
    on: '2026-12-01',
    merchantLocationId: 'waunakee',
    assumedBiller: 'lvlup',
    matched: [{ memberId: 'A', amountCents: 6000 }],
    amountMismatch: [{ memberId: 'B', ourCents: 5000, gymdeskCents: 5500 }],
    wouldOnly: [{ memberId: 'C', amountCents: 4000 }],
    gymdeskOnly: [{ memberId: 'D', amountCents: 3000, ourReason: 'skipped_hold' }],
    skipped: [],
    doubleChargeRisk: [],
  };
}

test('summarizeShadowReport rolls up counts, totals, and absolute drift', () => {
  const s = summarizeShadowReport(reportWithAllBuckets());
  assert.equal(s.matchedCount, 1);
  assert.equal(s.amountMismatchCount, 1);
  assert.equal(s.wouldOnlyCount, 1);
  assert.equal(s.gymdeskOnlyCount, 1);
  // our = matched 6000 + mismatch-ours 5000 + would-only 4000 = 15000
  assert.equal(s.ourChargeCents, 15000);
  // gymdesk = matched 6000 + mismatch-gymdesk 5500 + gymdesk-only 3000 = 14500
  assert.equal(s.gymdeskChargeCents, 14500);
  assert.equal(s.driftCents, 500);
});

test('summarizeShadowReport: a perfectly matched day has zero drift', () => {
  const s = summarizeShadowReport({
    on: '2026-12-01', merchantLocationId: 'verona', assumedBiller: 'lvlup',
    matched: [{ memberId: 'A', amountCents: 6000 }, { memberId: 'B', amountCents: 5000 }],
    amountMismatch: [], wouldOnly: [], gymdeskOnly: [], skipped: [], doubleChargeRisk: [],
  });
  assert.equal(s.matchedCount, 2);
  assert.equal(s.ourChargeCents, 11000);
  assert.equal(s.gymdeskChargeCents, 11000);
  assert.equal(s.driftCents, 0);
});

test('combineSummaries recomputes drift from the combined totals, not a sum of drifts', () => {
  // Report 1: we over-charge by 100. Report 2: we under-charge by 100. Net drift 0,
  // even though |100| + |100| = 200.
  const r1: ShadowReport = {
    on: '2026-12-01', merchantLocationId: 'waunakee', assumedBiller: 'lvlup',
    matched: [], amountMismatch: [{ memberId: 'A', ourCents: 1100, gymdeskCents: 1000 }],
    wouldOnly: [], gymdeskOnly: [], skipped: [], doubleChargeRisk: [],
  };
  const r2: ShadowReport = {
    on: '2026-12-01', merchantLocationId: 'verona', assumedBiller: 'lvlup',
    matched: [], amountMismatch: [{ memberId: 'B', ourCents: 1000, gymdeskCents: 1100 }],
    wouldOnly: [], gymdeskOnly: [], skipped: [], doubleChargeRisk: [],
  };
  const combined = combineSummaries([r1, r2].map(summarizeShadowReport));
  assert.equal(combined.amountMismatchCount, 2);
  assert.equal(combined.ourChargeCents, 2100);
  assert.equal(combined.gymdeskChargeCents, 2100);
  assert.equal(combined.driftCents, 0);
});

test('discrepanciesFromReport yields one row per member-level mismatch, typed by kind', () => {
  const rows = discrepanciesFromReport(reportWithAllBuckets());
  assert.equal(rows.length, 3); // matched is NOT a discrepancy
  const mismatch = rows.find(r => r.kind === 'amount_mismatch')!;
  assert.deepEqual(mismatch, { memberId: 'B', gymdeskRef: 'B', kind: 'amount_mismatch', ourCents: 5000, gymdeskCents: 5500, ourReason: 'would_charge' });
  const wouldOnly = rows.find(r => r.kind === 'would_only')!;
  assert.deepEqual(wouldOnly, { memberId: 'C', gymdeskRef: null, kind: 'would_only', ourCents: 4000, gymdeskCents: null, ourReason: 'would_charge' });
  const gymdeskOnly = rows.find(r => r.kind === 'gymdesk_only')!;
  assert.deepEqual(gymdeskOnly, { memberId: 'D', gymdeskRef: 'D', kind: 'gymdesk_only', ourCents: null, gymdeskCents: 3000, ourReason: 'skipped_hold' });
});

// A member the new engine WOULD charge for `amountCents` on `on`.
function billingMember(id: string, loc: string, amountCents: number): ShadowMember {
  return {
    memberId: id, locationId: loc, status: 'active', biller: 'lvlup',
    nextBillOn: '2026-12-01', paidThroughOn: null, amountCents, discountBps: 0,
    prepaid: false, hold: null,
  };
}
function approvedPayment(id: string, loc: string, amountCents: number): GymdeskPayment {
  return { memberId: id, on: '2026-12-01', amountCents, status: 'approved', locationId: loc };
}

test('shadowReportsForScope: a specific location compares only that school; all-schools spans merchants', () => {
  const members = [billingMember('A', 'waunakee', 6000), billingMember('E', 'verona', 7000)];
  const payments = [approvedPayment('A', 'waunakee', 6000), approvedPayment('E', 'verona', 6500)];

  const scoped = shadowReportsForScope({ on: '2026-12-01', locationId: 'waunakee', members, payments });
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].merchantLocationId, 'waunakee');
  assert.equal(scoped[0].matched.length, 1); // only A

  const all = shadowReportsForScope({ on: '2026-12-01', locationId: null, members, payments });
  assert.equal(all.length, 2); // waunakee + verona merchants
  const summary = combineSummaries(all.map(summarizeShadowReport));
  assert.equal(summary.matchedCount, 1); // A matches
  assert.equal(summary.amountMismatchCount, 1); // E mismatches (7000 vs 6500)
  assert.equal(summary.driftCents, 500);
});

// ===========================================================================
// Part B — the route (handleShadowRuns) with an in-memory pg mock
// ===========================================================================

type Row = Record<string, any>;

/** SQL statements that touch any table other than the two shadow tables (ignores tx control). */
function touchedNonShadowTables(seenSql: string[]): string[] {
  return seenSql.filter(s => {
    const q = s.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return false;
    return !/shadow_billing_runs|shadow_billing_discrepancies/.test(q);
  });
}

function keyOf(run_on: string, location_id: string | null, source_label: string) {
  return `${run_on}|${location_id ?? '__all__'}|${source_label}`;
}

function makeMock() {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const runs: Row[] = [];
  const discrepancies: Row[] = [];
  const seenSql: string[] = [];
  const empty = { rows: [] as Row[], rowCount: 0 };

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return empty;

    if (q.startsWith('insert into shadow_billing_runs')) {
      const [run_on, location_id, matched_count, amount_mismatch_count, would_only_count,
        gymdesk_only_count, our_charge_cents, gymdesk_charge_cents, drift_cents,
        source_label, actor_email] = params as any[];
      const k = keyOf(String(run_on), location_id == null ? null : String(location_id), String(source_label));
      let row = runs.find(r => r._key === k);
      let updated: boolean;
      if (row) {
        Object.assign(row, {
          matched_count, amount_mismatch_count, would_only_count, gymdesk_only_count,
          our_charge_cents, gymdesk_charge_cents, drift_cents, actor_email, created_at: '2026-12-01T12:00:00Z',
        });
        updated = true;
      } else {
        row = {
          _key: k, id: uuid(), run_on, location_id: location_id ?? null, matched_count,
          amount_mismatch_count, would_only_count, gymdesk_only_count, our_charge_cents,
          gymdesk_charge_cents, drift_cents, source_label, actor_email, created_at: '2026-12-01T12:00:00Z',
        };
        runs.push(row);
        updated = false;
      }
      return { rows: [{ ...row, updated }], rowCount: 1 };
    }
    if (q.startsWith('delete from shadow_billing_discrepancies')) {
      const runId = String(params[0]);
      for (let i = discrepancies.length - 1; i >= 0; i--) {
        if (discrepancies[i].run_id === runId) discrepancies.splice(i, 1);
      }
      return empty;
    }
    if (q.startsWith('insert into shadow_billing_discrepancies')) {
      const [run_id, member_id, gymdesk_ref, kind, our_cents, gymdesk_cents, our_reason] = params as any[];
      discrepancies.push({ run_id, member_id, gymdesk_ref, kind, our_cents, gymdesk_cents, our_reason });
      return empty;
    }
    if (q.startsWith('select') && q.includes('from shadow_billing_runs where id =')) {
      const hit = runs.find(r => r.id === String(params[0]));
      return hit ? { rows: [hit], rowCount: 1 } : empty;
    }
    if (q.startsWith('select') && q.includes('from shadow_billing_runs')) {
      let rows = runs.slice();
      if (q.includes('where location_id = $1')) rows = rows.filter(r => r.location_id === String(params[0]));
      rows = rows.sort((a, b) => (a.run_on < b.run_on ? 1 : -1));
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith('select') && q.includes('from shadow_billing_discrepancies where run_id =')) {
      const rows = discrepancies.filter(r => r.run_id === String(params[0]));
      return { rows, rowCount: rows.length };
    }
    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, runs, discrepancies, seenSql };
}

function financeActor(locs = ['waunakee', 'verona']): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function financeStaffActor(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'fin@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function plainStaffActor(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'desk@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

function ctx(over: Partial<Parameters<typeof handleShadowRuns>[0]> & { pool: SqlPool }) {
  return {
    method: 'POST',
    parts: ['v1', 'parallel', 'shadow-runs'],
    search: new URLSearchParams(),
    actor: financeActor(),
    body: {},
    ...over,
  } as Parameters<typeof handleShadowRuns>[0];
}

const RUN_BODY = () => ({
  runOn: '2026-12-01',
  sourceLabel: 'gymdesk-export-2026-12-01.csv',
  members: [
    billingMember('A', 'waunakee', 6000),
    billingMember('B', 'waunakee', 5000),
    billingMember('C', 'waunakee', 4000),
  ],
  payments: [
    approvedPayment('A', 'waunakee', 6000), // matched
    approvedPayment('B', 'waunakee', 5500), // amount mismatch
    approvedPayment('D', 'waunakee', 3000), // gymdesk only
    // C has no payment → would-only
  ],
});

test('POST persists a scoped run: one row, its discrepancy children, and the rolled-up drift', async () => {
  const mock = makeMock();
  const res = await handleShadowRuns(ctx({ pool: mock.pool, body: { ...RUN_BODY(), locationId: 'waunakee' } }));
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.idempotent, false);
  assert.equal(body.locationId, 'waunakee');
  assert.equal(body.summary.matchedCount, 1);
  assert.equal(body.summary.amountMismatchCount, 1);
  assert.equal(body.summary.wouldOnlyCount, 1);
  assert.equal(body.summary.gymdeskOnlyCount, 1);
  // our = 6000 + 5000 + 4000 = 15000; gymdesk = 6000 + 5500 + 3000 = 14500; drift 500
  assert.equal(body.summary.ourChargeCents, 15000);
  assert.equal(body.summary.gymdeskChargeCents, 14500);
  assert.equal(body.summary.driftCents, 500);
  // One run row, three discrepancy children (A matched is not a discrepancy).
  assert.equal(mock.runs.length, 1);
  assert.equal(mock.discrepancies.length, 3);
  assert.equal(body.discrepancyCount, 3);
  // Never-charge: every statement touches ONLY the two shadow tables, and no
  // gateway/authorize/submit marker ever appears.
  assert.equal(touchedNonShadowTables(mock.seenSql).length, 0);
  assert.equal(mock.seenSql.some(s => /authorize|gateway|refundtransaction|submit/i.test(s)), false);
});

test('POST is idempotent on a re-run: UPSERTs in place and REPLACES the children (no dup)', async () => {
  const mock = makeMock();
  const first = await handleShadowRuns(ctx({ pool: mock.pool, body: { ...RUN_BODY(), locationId: 'waunakee' } }));
  assert.equal(first.status, 201);
  assert.equal((first.body as any).idempotent, false);

  // Re-run the same day/scope/source, but C now also pays (so C becomes matched,
  // dropping a would-only). The run row is replaced and children recomputed.
  const body2 = { ...RUN_BODY(), locationId: 'waunakee' };
  body2.payments = [...body2.payments, approvedPayment('C', 'waunakee', 4000)];
  const second = await handleShadowRuns(ctx({ pool: mock.pool, body: body2 }));
  assert.equal(second.status, 200);
  assert.equal((second.body as any).idempotent, true);
  assert.equal((second.body as any).id, (first.body as any).id); // same run row
  assert.equal(mock.runs.length, 1); // not duplicated
  assert.equal((second.body as any).summary.matchedCount, 2); // A + C now
  assert.equal((second.body as any).summary.wouldOnlyCount, 0);
  assert.equal(mock.discrepancies.length, 2); // children replaced: mismatch(B) + gymdesk-only(D)
});

test('POST rejects a card / phone payload before any DB access (never-charge)', async () => {
  const mock = makeMock();
  const withCard = { ...RUN_BODY(), locationId: 'waunakee', cardNumber: '4111111111111111' };
  await assert.rejects(
    handleShadowRuns(ctx({ pool: mock.pool, body: withCard })),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  // A bare 16-digit run anywhere in the body is caught too.
  await assert.rejects(
    handleShadowRuns(ctx({ pool: mock.pool, body: { ...RUN_BODY(), locationId: 'waunakee', note: '4242 4242 4242 4242' } })),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  assert.equal(mock.runs.length, 0);
  assert.equal(mock.seenSql.length, 0);
});

test('POST enforces the finance scope (plain staff refused; finance staff allowed)', async () => {
  const mock = makeMock();
  await assert.rejects(
    handleShadowRuns(ctx({ pool: mock.pool, actor: plainStaffActor(), body: { ...RUN_BODY(), locationId: 'waunakee' } })),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  assert.equal(mock.runs.length, 0);
  // A finance staff who can see the school may run it.
  const ok = await handleShadowRuns(ctx({ pool: mock.pool, actor: financeStaffActor(['waunakee']), body: { ...RUN_BODY(), locationId: 'waunakee' } }));
  assert.equal(ok.status, 201);
});

test('POST: an all-schools run needs full-school access; a scoped staff is refused', async () => {
  const mock = makeMock();
  // Finance staff limited to waunakee cannot roll up all schools.
  await assert.rejects(
    handleShadowRuns(ctx({ pool: mock.pool, actor: financeStaffActor(['waunakee']), body: { ...RUN_BODY(), locationId: null } })),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  // Admin can.
  const ok = await handleShadowRuns(ctx({ pool: mock.pool, actor: financeActor(), body: { ...RUN_BODY() } }));
  assert.equal(ok.status, 201);
  assert.equal((ok.body as any).locationId, null);
});

test('POST refuses an unknown scope school and an unknown member school', async () => {
  const mock = makeMock();
  await assert.rejects(
    handleShadowRuns(ctx({ pool: mock.pool, body: { ...RUN_BODY(), locationId: 'eastmadison' } })),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
  await assert.rejects(
    handleShadowRuns(ctx({
      pool: mock.pool,
      body: { runOn: '2026-12-01', sourceLabel: 'x', members: [billingMember('A', 'eastmadison', 6000)], payments: [] },
    })),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
  assert.equal(mock.runs.length, 0);
});

test('POST requires a sourceLabel', async () => {
  const mock = makeMock();
  await assert.rejects(
    handleShadowRuns(ctx({ pool: mock.pool, body: { runOn: '2026-12-01', locationId: 'waunakee', members: [], payments: [] } })),
    (e: unknown) => e instanceof CrmError && e.code === 'source_required',
  );
});

test('GET lists recent runs the actor may see; a scoped staff never sees an all-schools run', async () => {
  const mock = makeMock();
  await handleShadowRuns(ctx({ pool: mock.pool, body: { ...RUN_BODY(), locationId: 'waunakee' } }));
  await handleShadowRuns(ctx({ pool: mock.pool, actor: financeActor(), body: { ...RUN_BODY() } })); // all-schools

  const asAdmin = await handleShadowRuns(ctx({ pool: mock.pool, method: 'GET', actor: financeActor(), body: {} }));
  assert.equal(asAdmin.status, 200);
  assert.equal((asAdmin.body as any).runs.length, 2);

  // Finance staff limited to waunakee: sees the scoped run, not the all-schools one.
  const asStaff = await handleShadowRuns(ctx({ pool: mock.pool, method: 'GET', actor: financeStaffActor(['waunakee']), body: {} }));
  assert.equal((asStaff.body as any).runs.length, 1);
  assert.equal((asStaff.body as any).runs[0].locationId, 'waunakee');
});

test('GET /:id returns one run with its member-level discrepancies; finance-scoped', async () => {
  const mock = makeMock();
  const created = await handleShadowRuns(ctx({ pool: mock.pool, body: { ...RUN_BODY(), locationId: 'waunakee' } }));
  const id = (created.body as any).id;

  const got = await handleShadowRuns(ctx({ pool: mock.pool, method: 'GET', parts: ['v1', 'parallel', 'shadow-runs', id], body: {} }));
  assert.equal(got.status, 200);
  const body = got.body as any;
  assert.equal(body.id, id);
  assert.equal(body.discrepancies.length, 3);
  assert.deepEqual(body.discrepancies.map((d: any) => d.kind).sort(), ['amount_mismatch', 'gymdesk_only', 'would_only']);

  // Plain staff is refused.
  await assert.rejects(
    handleShadowRuns(ctx({ pool: mock.pool, method: 'GET', parts: ['v1', 'parallel', 'shadow-runs', id], actor: plainStaffActor(), body: {} })),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  // A finance staff who cannot see the run's school is 404'd.
  await assert.rejects(
    handleShadowRuns(ctx({ pool: mock.pool, method: 'GET', parts: ['v1', 'parallel', 'shadow-runs', id], actor: financeStaffActor(['verona']), body: {} })),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('an unauthenticated caller is refused before any DB access', async () => {
  const mock = makeMock();
  await assert.rejects(
    handleShadowRuns(ctx({ pool: mock.pool, actor: null, body: { ...RUN_BODY(), locationId: 'waunakee' } })),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
  assert.equal(mock.seenSql.length, 0);
});

test('persistShadowRun is callable directly and never charges', async () => {
  const mock = makeMock();
  const res = await persistShadowRun(mock.pool, financeActor(), { ...RUN_BODY(), locationId: 'waunakee' });
  assert.equal(res.status, 201);
  assert.equal(touchedNonShadowTables(mock.seenSql).length, 0);
  assert.equal(mock.seenSql.some(s => /authorize|gateway|refundtransaction|submit/i.test(s)), false);
});
