/**
 * Data-retention report (leg-retention). DB-free and network-free.
 *
 * Two halves, both proven NON-DESTRUCTIVE (never delete / update / anonymize / charge):
 *   - The PURE classifier (classifyRetention): split a class's records into
 *     within_window vs past_window by age, with the exact-edge record staying within,
 *     a missing-timestamp record handled safely (never past), an indefinite-retention
 *     class producing no candidates, and the disposition surfaced.
 *   - The DB-backed handlers (getRetentionReport / recordRetentionSnapshot /
 *     handleRetention) through an injected in-memory pg mock: finance-scoped; an
 *     unknown location/class refused; a non-finance actor refused; an all-schools view
 *     needs full-school access; a card/phone payload rejected; the snapshot UPSERT
 *     idempotent; and the report issues ONLY select/count SQL — NO delete / update /
 *     truncate / anonymize / charge SQL is ever issued.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RETENTION_SCHEDULE,
  classifyRetention,
  getRetentionReport,
  handleRetention,
  isRetentionPath,
  recordRetentionSnapshot,
  retentionCutoff,
  type RetentionClass,
  type RetentionRecord,
} from '../src/retention-report.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const NOW = '2026-12-02T12:00:00Z';
const CLOCK = { now: NOW };
const DAY_MS = 86_400_000;

function entry(key: string): RetentionClass {
  const e = RETENTION_SCHEDULE.find(c => c.key === key);
  if (!e) throw new Error('no such class ' + key);
  return e;
}
/** An ISO timestamp `days` days before NOW. */
function ago(days: number): string {
  return new Date(Date.parse(NOW) - days * DAY_MS).toISOString();
}

// ===========================================================================
// Part A — the pure classifier (no DB, no env)
// ===========================================================================

test('isRetentionPath matches the leg-retention routes only', () => {
  assert.equal(isRetentionPath('GET', ['v1', 'retention', 'report']), true);
  assert.equal(isRetentionPath('POST', ['v1', 'retention', 'snapshot']), true);
  // Wrong methods / shapes
  assert.equal(isRetentionPath('POST', ['v1', 'retention', 'report']), false);
  assert.equal(isRetentionPath('GET', ['v1', 'retention', 'snapshot']), false);
  assert.equal(isRetentionPath('GET', ['v1', 'retention']), false);
  assert.equal(isRetentionPath('GET', ['v1', 'retention', 'xyz']), false);
  assert.equal(isRetentionPath('GET', ['v1', 'waivers', 'coverage']), false);
});

test('the shipped schedule covers every required data class', () => {
  const keys = new Set(RETENTION_SCHEDULE.map(c => c.key));
  for (const k of [
    'liability_waivers', 'financial_receipts', 'financial_adjustments',
    'member_pii', 'consent_suppressions', 'communications_log',
    'raw_checkins', 'internal_review',
  ]) {
    assert.ok(keys.has(k), 'missing class ' + k);
  }
  // Every entry is well-formed and disposition is one of the three allowed values.
  for (const c of RETENTION_SCHEDULE) {
    assert.ok(c.table && c.tsColumn && c.label && c.rationale);
    assert.ok(['purge', 'anonymize', 'retain'].includes(c.disposition));
    assert.ok(c.retentionDays === null || (Number.isInteger(c.retentionDays) && c.retentionDays > 0));
  }
});

test('classifyRetention: splits within vs past by age and surfaces the disposition', () => {
  const e = entry('financial_receipts'); // 2555 days, purge
  const records: RetentionRecord[] = [
    { id: 'fresh', timestamp: ago(10) },
    { id: 'old1', timestamp: ago(3000) },
    { id: 'old2', timestamp: ago(2600) },
  ];
  const split = classifyRetention(NOW, records, e);
  assert.equal(split.class, 'financial_receipts');
  assert.equal(split.disposition, 'purge');
  assert.equal(split.retentionDays, 2555);
  assert.deepEqual(split.pastWindow.map(r => r.id).sort(), ['old1', 'old2']);
  assert.deepEqual(split.withinWindow.map(r => r.id), ['fresh']);
  assert.deepEqual(split.counts, { total: 3, withinWindow: 1, pastWindow: 2, unknown: 0 });
});

test('classifyRetention: a record exactly at the window edge is still within', () => {
  const e = entry('internal_review'); // 365 days
  // Exactly 365 days old (age == retention) -> within; one ms older -> past.
  const atEdge = new Date(Date.parse(NOW) - 365 * DAY_MS).toISOString();
  const justOlder = new Date(Date.parse(NOW) - 365 * DAY_MS - 1).toISOString();
  const split = classifyRetention(NOW, [
    { id: 'edge', timestamp: atEdge },
    { id: 'older', timestamp: justOlder },
  ], e);
  assert.deepEqual(split.withinWindow.map(r => r.id), ['edge']);
  assert.deepEqual(split.pastWindow.map(r => r.id), ['older']);
});

test('classifyRetention: a record with no timestamp is unknown, never past', () => {
  const e = entry('raw_checkins');
  const split = classifyRetention(NOW, [
    { id: 'n1', timestamp: null },
    { id: 'n2' },
    { id: 'n3', timestamp: '' },
    { id: 'old', timestamp: ago(1000) },
  ], e);
  assert.deepEqual(split.unknown.map(r => r.id).sort(), ['n1', 'n2', 'n3']);
  assert.deepEqual(split.pastWindow.map(r => r.id), ['old']);
  assert.equal(split.counts.unknown, 3);
  assert.equal(split.counts.pastWindow, 1);
});

test('classifyRetention: an indefinite-retention class never yields a candidate', () => {
  const e = entry('consent_suppressions'); // retentionDays null, retain
  assert.equal(e.retentionDays, null);
  assert.equal(e.disposition, 'retain');
  const split = classifyRetention(NOW, [
    { id: 'ancient', timestamp: ago(100000) },
    { id: 'new', timestamp: ago(1) },
  ], e);
  assert.equal(split.cutoff, null);
  assert.equal(split.counts.pastWindow, 0);
  assert.equal(split.counts.withinWindow, 2);
});

test('classifyRetention: accepts a bare YYYY-MM-DD date column', () => {
  const e = entry('financial_receipts');
  const split = classifyRetention(NOW, [
    { id: 'd_old', timestamp: '2015-01-01' },
    { id: 'd_new', timestamp: '2026-11-01' },
  ], e);
  assert.deepEqual(split.pastWindow.map(r => r.id), ['d_old']);
  assert.deepEqual(split.withinWindow.map(r => r.id), ['d_new']);
});

test('retentionCutoff: matches the classifier and is null for indefinite classes', () => {
  assert.equal(retentionCutoff(NOW, entry('consent_suppressions')), null);
  const cut = retentionCutoff(NOW, entry('internal_review'));
  assert.equal(cut, new Date(Date.parse(NOW) - 365 * DAY_MS).toISOString());
});

// ===========================================================================
// Part B — the DB-backed handlers through an in-memory pg mock
// ===========================================================================

type Row = Record<string, any>;

/** SQL that WRITES any table other than this layer's own snapshot table. */
function forbiddenWrites(seenSql: string[]): string[] {
  return seenSql.filter(s => {
    const q = s.toLowerCase().trim();
    if (!/^(insert|update|delete|truncate)\b/.test(q)) return false;
    return !/retention_review_snapshots/.test(q);
  });
}
/** Any marker that would mean a destructive op, a charge, or a gateway call. */
function destructiveOrChargeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /\b(delete|truncate|anonymize)\b|update (members|receipts|checkins|waiver_signatures|account_adjustments|communication_log|message_suppressions)|authorize|gateway|\bcharge\b/i.test(s));
}

/**
 * Mock that answers the per-class count(*) queries from an in-memory table of rows.
 * Each row carries `_table` so the mock knows which class it belongs to. It parses the
 * count SQL to apply the location/status/cutoff filters the handler built.
 */
function makeMock(rowsByTable: Record<string, Row[]> = {}) {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const snapshots: Row[] = [];
  const seenSql: string[] = [];

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase();

    if (q.startsWith('insert into retention_review_snapshots')) {
      const [taken_on, scope_location, class_counts, candidates, classes_reported, prepared_by] = params as any[];
      const key = `${taken_on}|${scope_location ?? '__all__'}`;
      let row = snapshots.find(r => r._key === key);
      let updated: boolean;
      if (row) {
        Object.assign(row, { class_counts: JSON.parse(class_counts), candidates, classes_reported, prepared_by, updated_at: '2026-12-02T13:00:00Z' });
        updated = true;
      } else {
        row = {
          _key: key, id: uuid(), taken_on, scope_location: scope_location ?? null,
          class_counts: JSON.parse(class_counts), candidates, classes_reported, prepared_by,
          created_at: '2026-12-02T12:00:00Z', updated_at: '2026-12-02T12:00:00Z',
        };
        snapshots.push(row);
        updated = false;
      }
      return { rows: [{ ...row, updated }], rowCount: 1 };
    }

    if (q.startsWith('select count(*)')) {
      // Which class table is being counted?
      const e = RETENTION_SCHEDULE.find(c => q.includes(`from ${c.table} `));
      if (!e) throw new Error('count against unknown table: ' + sql);
      let rows = rowsByTable[e.table] ?? [];
      // The handler appends params in order: status values (if any), location (if
      // scoped+given), then cutoff (if finite). Rebuild the filters from the entry.
      let p = 0;
      if (e.statusFilter) {
        const vals = e.statusFilter.values.map(() => params[p++]);
        rows = rows.filter(r => vals.includes(r[e.statusFilter!.column]));
      }
      // Location param is present only when the SQL references the location column.
      const hasLoc = e.locationColumn && q.includes(`${e.locationColumn} = $`);
      if (hasLoc) {
        const loc = params[p++];
        rows = rows.filter(r => r[e.locationColumn!] === loc);
      }
      const total = rows.length;
      const unknown_ts = rows.filter(r => r[e.tsColumn] == null || r[e.tsColumn] === '').length;
      let past_window = 0;
      if (q.includes('past_window')) {
        const cutoff = params[p++] as string;
        past_window = rows.filter(r => {
          const v = r[e.tsColumn];
          if (v == null || v === '') return false;
          return Date.parse(String(v)) < Date.parse(cutoff);
        }).length;
      }
      return { rows: [{ total, unknown_ts, past_window }], rowCount: 1 };
    }
    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, snapshots, seenSql };
}

function financeAdmin(locs = ['waunakee', 'verona', 'goninjaW']): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function financeStaff(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'fin@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999, platformRole: 'school_lead' };
}
function plainStaff(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'desk@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

/** A small, mixed corpus across several class tables. */
function corpus(): Record<string, Row[]> {
  return {
    receipts: [
      { location_id: 'waunakee', occurred_on: '2015-01-01' }, // past 7y
      { location_id: 'waunakee', occurred_on: '2026-11-01' }, // within
      { location_id: 'verona', occurred_on: '2010-06-01' },   // past 7y
    ],
    members: [
      { location_id: 'waunakee', status: 'cancelled', created_at: ago(2000) }, // past 3y, eligible
      { location_id: 'waunakee', status: 'active', created_at: ago(5000) },    // active -> excluded
      { location_id: 'verona', status: 'inactive', created_at: ago(10) },      // within
    ],
    checkins: [
      { location_id: 'waunakee', checked_in_at: ago(1000) }, // past 2y
      { location_id: 'waunakee', checked_in_at: ago(5) },    // within
    ],
    shadow_billing_runs: [
      { location_id: 'waunakee', created_at: ago(400) }, // past 1y
    ],
    account_adjustments: [
      { location_id: 'verona', created_at: ago(3000) }, // past 7y
    ],
    waiver_signatures: [
      { signed_at: ago(100) }, // within the long window
    ],
    communication_log: [
      { created_at: ago(900) }, // past 2y
      { created_at: ago(1) },   // within
    ],
    message_suppressions: [
      { updated_at: ago(100000) }, // indefinite -> never a candidate
    ],
  };
}

test('getRetentionReport: company-wide report counts past-window candidates per class', async () => {
  const mock = makeMock(corpus());
  const res = await getRetentionReport(mock.pool, financeAdmin(), {}, CLOCK);
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.deepEqual(body.scope, { locationId: null });
  assert.equal(body.readOnly, true);
  assert.equal(body.destructive, false);
  assert.equal(body.live, false);

  const byClass = Object.fromEntries(body.classes.map((c: any) => [c.class, c]));
  assert.equal(byClass.financial_receipts.counts.pastWindow, 2);
  assert.equal(byClass.financial_adjustments.counts.pastWindow, 1);
  assert.equal(byClass.member_pii.counts.pastWindow, 1);        // only the cancelled old one
  assert.equal(byClass.member_pii.counts.total, 2);             // active member filtered out of the table scan
  assert.equal(byClass.raw_checkins.counts.pastWindow, 1);
  assert.equal(byClass.internal_review.counts.pastWindow, 1);
  assert.equal(byClass.liability_waivers.counts.pastWindow, 0); // within the long window
  assert.equal(byClass.consent_suppressions.counts.pastWindow, 0); // indefinite
  assert.equal(byClass.communications_log.counts.pastWindow, 1);

  // candidates total = 2 + 1 + 1 + 1 + 1 + 0 + 0 + 1
  assert.equal(body.totals.candidates, 7);
  assert.equal(body.totals.classesReported, RETENTION_SCHEDULE.length);

  // READ-ONLY: never a write, never a destructive/charge marker.
  assert.deepEqual(forbiddenWrites(mock.seenSql), []);
  assert.equal(destructiveOrChargeMarkers(mock.seenSql), false);
  // Every data query is a count(*).
  assert.ok(mock.seenSql.every(s => s.toLowerCase().trim().startsWith('select count(*)')));
});

test('getRetentionReport: a class filter narrows to one class', async () => {
  const mock = makeMock(corpus());
  const res = await getRetentionReport(mock.pool, financeAdmin(), { class: 'financial_receipts' }, CLOCK);
  const body = res.body as any;
  assert.equal(body.classes.length, 1);
  assert.equal(body.classes[0].class, 'financial_receipts');
  assert.equal(body.classes[0].counts.pastWindow, 2);
  assert.equal(body.totals.candidates, 2);
});

test('getRetentionReport: a location filter scopes location-scoped classes and skips company-wide ones', async () => {
  const mock = makeMock(corpus());
  const res = await getRetentionReport(mock.pool, financeAdmin(), { location: 'waunakee' }, CLOCK);
  const body = res.body as any;
  assert.deepEqual(body.scope, { locationId: 'waunakee' });
  const byClass = Object.fromEntries(body.classes.map((c: any) => [c.class, c]));
  // receipts scoped to waunakee: only the 2015 one is past there.
  assert.equal(byClass.financial_receipts.counts.pastWindow, 1);
  assert.equal(byClass.financial_receipts.included, true);
  // verona adjustment is not at waunakee -> 0 here.
  assert.equal(byClass.financial_adjustments.counts.pastWindow, 0);
  // Non-location-scoped classes are surfaced but skipped.
  assert.equal(byClass.consent_suppressions.included, false);
  assert.ok(byClass.consent_suppressions.skippedReason);
  assert.equal(byClass.communications_log.included, false);
  assert.equal(byClass.liability_waivers.included, false);
});

test('getRetentionReport: an unknown location is refused', async () => {
  const mock = makeMock(corpus());
  await assert.rejects(
    () => getRetentionReport(mock.pool, financeAdmin(), { location: 'eastmadison' }, CLOCK),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
});

test('getRetentionReport: an unknown class is refused', async () => {
  const mock = makeMock(corpus());
  await assert.rejects(
    () => getRetentionReport(mock.pool, financeAdmin(), { class: 'nope' }, CLOCK),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_class',
  );
});

test('getRetentionReport: a scoped finance staff cannot read another school', async () => {
  const mock = makeMock(corpus());
  await assert.rejects(
    () => getRetentionReport(mock.pool, financeStaff(['waunakee']), { location: 'verona' }, CLOCK),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('getRetentionReport: an all-schools view needs full-school access', async () => {
  const mock = makeMock(corpus());
  await assert.rejects(
    () => getRetentionReport(mock.pool, financeStaff(['waunakee']), {}, CLOCK),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('getRetentionReport: a non-finance actor is refused', async () => {
  const mock = makeMock(corpus());
  await assert.rejects(
    () => getRetentionReport(mock.pool, plainStaff(), { location: 'waunakee' }, CLOCK),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('getRetentionReport: a posted card/phone payload is rejected before any read', async () => {
  const mock = makeMock(corpus());
  await assert.rejects(
    () => getRetentionReport(mock.pool, financeAdmin(), { cardNumber: '4111111111111111' } as any, CLOCK),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  assert.deepEqual(forbiddenWrites(mock.seenSql), []);
});

test('recordRetentionSnapshot: UPSERTs a counts-only attestation and is idempotent', async () => {
  const mock = makeMock(corpus());
  const first = await recordRetentionSnapshot(mock.pool, financeAdmin(), {}, CLOCK);
  assert.equal(first.status, 201);
  const b1 = first.body as any;
  assert.equal(b1.candidates, 7);
  assert.equal(b1.classesReported, RETENTION_SCHEDULE.length);
  assert.deepEqual(b1.scope, { locationId: null });
  assert.equal(b1.idempotent, false);
  assert.equal(b1.destructive, false);
  assert.equal(b1.charged, false);
  assert.equal(b1.live, false);
  // Counts-only: the stored payload carries tallies, not ids/PII.
  assert.equal(b1.classCounts.financial_receipts.pastWindow, 2);
  assert.ok(!('id' in b1.classCounts.financial_receipts));

  // Re-attesting the same scope the same day updates in place (200), one row.
  const second = await recordRetentionSnapshot(mock.pool, financeAdmin(), {}, CLOCK);
  assert.equal(second.status, 200);
  const b2 = second.body as any;
  assert.equal(b2.idempotent, true);
  assert.equal(b2.id, b1.id);
  assert.equal(mock.snapshots.length, 1);

  // Only its own table is ever written; nothing destructive.
  assert.deepEqual(forbiddenWrites(mock.seenSql), []);
  assert.equal(destructiveOrChargeMarkers(mock.seenSql), false);
});

test('recordRetentionSnapshot: a card payload is rejected before any write', async () => {
  const mock = makeMock(corpus());
  await assert.rejects(
    () => recordRetentionSnapshot(mock.pool, financeAdmin(), { payment: { pan: '4111111111111111' } }, CLOCK),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  assert.equal(mock.snapshots.length, 0);
});

test('handleRetention: dispatches GET report and POST snapshot; refuses anon', async () => {
  const mock = makeMock(corpus());
  const get = await handleRetention({
    method: 'GET', parts: ['v1', 'retention', 'report'],
    search: new URLSearchParams({ class: 'financial_receipts' }), actor: financeAdmin(), body: {}, pool: mock.pool,
  });
  assert.equal(get.status, 200);
  assert.equal((get.body as any).classes[0].class, 'financial_receipts');

  const post = await handleRetention({
    method: 'POST', parts: ['v1', 'retention', 'snapshot'],
    search: new URLSearchParams(), actor: financeAdmin(), body: {}, pool: mock.pool,
  });
  assert.equal(post.status, 201);

  await assert.rejects(
    () => handleRetention({ method: 'GET', parts: ['v1', 'retention', 'report'], search: new URLSearchParams(), actor: null, body: {}, pool: mock.pool }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
});
