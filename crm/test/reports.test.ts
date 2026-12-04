/**
 * Reports hub (reports). DB-free and network-free.
 *
 * The pure reducers (bucketForAge, arAgingFromRows, streakFromDays,
 * attendanceFromRows, retentionFromRows) are checked directly, and the DB entry
 * points run against an injected in-memory pg mock so the aggregation is real:
 *   - AR aging buckets each open invoice by age (current / 1-30 / 31-60 / 61-90 /
 *     90+) and totals per bucket, per school, and overall;
 *   - attendance counts check-ins, builds a zero-filled per-day trend, and finds
 *     a member's longest and current consecutive-day streak;
 *   - retention rolls membership statuses into enrolled/cancelled + a retention %
 *     and surfaces the at-risk students (reusing at-risk's isAtRisk);
 *   - finance/admin only: a non-finance staff actor is 403, a guardian 403;
 *   - READ-ONLY: no insert/update/delete/charge/gateway SQL is ever issued.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bucketForAge,
  arAgingFromRows,
  arAging,
  arAgingCsv,
  streakFromDays,
  attendanceFromRows,
  attendanceAnalytics,
  retentionFromRows,
  retentionReport,
  isReportsPath,
  handleReports,
  AR_BUCKETS,
  type ReportScope,
  type ArRow,
  type CheckinRow,
  type MembershipRow,
  type AtRiskInput,
} from '../src/reports.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const SCOPE: ReportScope = { brand: 'all', locationId: null, locations: ['waunakee', 'eastmad'], label: 'All brands' };

function admin(): Actor {
  return { role: 'admin', sub: 'a1', email: 'mike@x.com', locationIds: [], familyIds: [], exp: 9_999_999_999, canFinance: true } as unknown as Actor;
}
function financeStaff(): Actor {
  return { role: 'staff', sub: 's1', email: 'fin@x.com', locationIds: ['waunakee', 'eastmad'], familyIds: [], exp: 9_999_999_999, canFinance: true } as unknown as Actor;
}
function plainStaff(): Actor {
  return { role: 'staff', sub: 's2', email: 'desk@x.com', locationIds: ['waunakee', 'eastmad'], familyIds: [], exp: 9_999_999_999, canFinance: false } as unknown as Actor;
}
function guardian(): Actor {
  return { role: 'guardian', sub: 'g1', email: 'parent@x.com', locationIds: [], familyIds: ['f1'], exp: 9_999_999_999 } as unknown as Actor;
}

/** Marks any write / charge / gateway SQL. */
function writeMarkers(seen: string[]): boolean {
  return seen.some(s => /\binsert\b|\bupdate\b|\bdelete\b|\bupsert\b|authorize|gateway|\bcharge\b|begin;?$|commit;?$/i.test(s));
}

type Row = Record<string, any>;
function mockPool(answer: (sql: string, params: unknown[]) => Row[]): { pool: SqlPool; seen: string[] } {
  const seen: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    seen.push(sql);
    const rows = answer(sql, params);
    return { rows, rowCount: rows.length };
  };
  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as SqlPool;
  return { pool, seen };
}

// ---------------------------------------------------------------------------
// AR aging
// ---------------------------------------------------------------------------

test('bucketForAge maps age days onto the five buckets', () => {
  assert.equal(bucketForAge(-5), 'current');
  assert.equal(bucketForAge(0), 'current');
  assert.equal(bucketForAge(1), '1-30');
  assert.equal(bucketForAge(30), '1-30');
  assert.equal(bucketForAge(31), '31-60');
  assert.equal(bucketForAge(60), '31-60');
  assert.equal(bucketForAge(61), '61-90');
  assert.equal(bucketForAge(90), '61-90');
  assert.equal(bucketForAge(91), '90+');
  assert.equal(bucketForAge(500), '90+');
});

test('arAgingFromRows buckets balances by age and totals per bucket, school, and overall', () => {
  const asOf = '2026-12-04';
  const rows: ArRow[] = [
    { locationId: 'waunakee', balanceCents: 10000, agedOn: '2026-12-10' }, // future due -> current
    { locationId: 'waunakee', balanceCents: 5000, agedOn: '2026-11-20' },  // 14 days -> 1-30
    { locationId: 'eastmad', balanceCents: 7000, agedOn: '2026-10-20' },   // 45 days -> 31-60
    { locationId: 'eastmad', balanceCents: 9000, agedOn: '2026-08-01' },   // 125 days -> 90+
    { locationId: 'waunakee', balanceCents: 0, agedOn: '2026-11-01' },     // zero balance ignored
    { locationId: 'waunakee', balanceCents: -300, agedOn: '2026-11-01' },  // credit ignored
  ];
  const r = arAgingFromRows(rows, asOf, SCOPE);

  assert.equal(r.totalCents, 31000);
  assert.equal(r.openCount, 4);
  const byBucket = Object.fromEntries(r.buckets.map(b => [b.bucket, b.balanceCents]));
  assert.equal(byBucket['current'], 10000);
  assert.equal(byBucket['1-30'], 5000);
  assert.equal(byBucket['31-60'], 7000);
  assert.equal(byBucket['61-90'], 0);
  assert.equal(byBucket['90+'], 9000);
  // Bucket totals reconcile to the overall total.
  assert.equal(r.buckets.reduce((s, b) => s + b.balanceCents, 0), r.totalCents);

  const wau = r.byLocation.find(l => l.locationId === 'waunakee')!;
  assert.equal(wau.balanceCents, 15000);
  assert.equal(wau.count, 2);
  assert.equal(wau.buckets['current'], 10000);
  const east = r.byLocation.find(l => l.locationId === 'eastmad')!;
  assert.equal(east.balanceCents, 16000);
  // Sorted most-owed first.
  assert.equal(r.byLocation[0].locationId, 'eastmad');

  const csv = arAgingCsv(r);
  assert.match(csv, /School,/);
  assert.match(csv, /All schools,/);
  assert.equal(AR_BUCKETS.length, 5);
});

test('arAging reads only open non-shadow invoices and never writes', async () => {
  const { pool, seen } = mockPool((sql) => {
    assert.match(sql, /from invoices/i);
    assert.match(sql, /status = 'open'/i);
    assert.match(sql, /shadow = false/i);
    return [
      { location_id: 'waunakee', total_cents: 12000, aged_on: '2026-11-01' },
      { location_id: 'eastmad', total_cents: 8000, aged_on: '2026-09-01' },
    ];
  });
  const r = await arAging(pool, { actor: admin(), asOf: '2026-12-04' });
  assert.equal(r.totalCents, 20000);
  assert.equal(r.openCount, 2);
  assert.equal(writeMarkers(seen), false);
});

test('arAging is finance/admin only', async () => {
  const { pool } = mockPool(() => []);
  await assert.rejects(() => arAging(pool, { actor: plainStaff() }), (e: unknown) => e instanceof CrmError && e.status === 403);
  await assert.rejects(() => arAging(pool, { actor: guardian() }), (e: unknown) => e instanceof CrmError && e.status === 403);
  // finance staff is allowed
  await assert.doesNotReject(() => arAging(pool, { actor: financeStaff() }));
});

// ---------------------------------------------------------------------------
// Attendance
// ---------------------------------------------------------------------------

test('streakFromDays finds the longest run and the current run ending at endOn', () => {
  // Mon-Tue-Wed, gap, Fri-Sat where Sat is endOn.
  const days = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-05', '2026-12-06'];
  const r = streakFromDays(days, '2026-12-06');
  assert.equal(r.longest, 3);
  assert.equal(r.current, 2);

  // No attendance on endOn -> current is 0 even with a long past run.
  assert.equal(streakFromDays(days, '2026-12-10').current, 0);
  // Empty.
  assert.deepEqual(streakFromDays([], '2026-12-06'), { longest: 0, current: 0 });
  // Duplicates collapse.
  assert.deepEqual(streakFromDays(['2026-12-06', '2026-12-06'], '2026-12-06'), { longest: 1, current: 1 });
});

test('attendanceFromRows computes counts, a zero-filled trend, and per-member streaks', () => {
  const rows: CheckinRow[] = [
    { memberId: 'm1', memberName: 'Avery Sample', locationId: 'waunakee', on: '2026-12-01' },
    { memberId: 'm1', memberName: 'Avery Sample', locationId: 'waunakee', on: '2026-12-02' },
    { memberId: 'm1', memberName: 'Avery Sample', locationId: 'waunakee', on: '2026-12-03' },
    { memberId: 'm2', memberName: 'Rowan Sample', locationId: 'eastmad', on: '2026-12-01' },
    { memberId: 'm2', memberName: 'Rowan Sample', locationId: 'eastmad', on: '2026-12-03' },
  ];
  const r = attendanceFromRows(rows, '2026-12-01', '2026-12-03', SCOPE);
  assert.equal(r.totalCheckins, 5);
  assert.equal(r.uniqueMembers, 2);
  assert.equal(r.activeDays, 3);
  // Trend is dense across the 3-day window.
  assert.equal(r.byDay.length, 3);
  assert.deepEqual(r.byDay.map(d => d.count), [2, 1, 2]);
  assert.equal(r.byDay[0].members, 2);

  const m1 = r.topStreaks.find(s => s.memberId === 'm1')!;
  assert.equal(m1.visits, 3);
  assert.equal(m1.longestStreak, 3);
  assert.equal(m1.currentStreak, 3);
  const m2 = r.topStreaks.find(s => s.memberId === 'm2')!;
  assert.equal(m2.longestStreak, 1);
  assert.equal(m2.currentStreak, 1);
  // Sorted by longest streak first.
  assert.equal(r.topStreaks[0].memberId, 'm1');

  const byLoc = Object.fromEntries(r.byLocation.map(l => [l.locationId, l.checkins]));
  assert.equal(byLoc['waunakee'], 3);
  assert.equal(byLoc['eastmad'], 2);
});

test('attendanceAnalytics reads only checkins and never writes', async () => {
  const { pool, seen } = mockPool((sql) => {
    assert.match(sql, /from checkins/i);
    return [
      { member_id: 'm1', location_id: 'waunakee', on: '2026-12-01', name: 'Avery Sample' },
      { member_id: 'm1', location_id: 'waunakee', on: '2026-12-02', name: 'Avery Sample' },
    ];
  });
  const r = await attendanceAnalytics(pool, { actor: financeStaff(), from: '2026-12-01', to: '2026-12-02' });
  assert.equal(r.totalCheckins, 2);
  assert.equal(r.topStreaks[0].currentStreak, 2);
  assert.equal(writeMarkers(seen), false);
});

test('attendanceAnalytics rejects a bad window and non-finance callers', async () => {
  const { pool } = mockPool(() => []);
  await assert.rejects(() => attendanceAnalytics(pool, { actor: financeStaff(), from: '2026-12-05', to: '2026-12-01' }), (e: unknown) => e instanceof CrmError && e.status === 400);
  await assert.rejects(() => attendanceAnalytics(pool, { actor: plainStaff(), from: '2026-12-01', to: '2026-12-05' }), (e: unknown) => e instanceof CrmError && e.status === 403);
});

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

test('retentionFromRows rolls statuses into enrolled/cancelled and surfaces at-risk members', () => {
  const memberships: MembershipRow[] = [
    { locationId: 'waunakee', status: 'active' },
    { locationId: 'waunakee', status: 'active' },
    { locationId: 'waunakee', status: 'hold' },
    { locationId: 'waunakee', status: 'cancelled' },
    { locationId: 'eastmad', status: 'active' },
    { locationId: 'eastmad', status: 'cancelled' },
  ];
  // isAtRisk: baseline >= 4 and recent <= baseline*0.5.
  const atRisk: AtRiskInput[] = [
    { memberId: 'm1', name: 'Avery', locationId: 'waunakee', recent: 1, baseline: 8 }, // at risk
    { memberId: 'm2', name: 'Rowan', locationId: 'eastmad', recent: 6, baseline: 8 },  // fine
    { memberId: 'm3', name: 'Parker', locationId: 'waunakee', recent: 0, baseline: 2 }, // baseline too low -> not at risk
  ];
  const r = retentionFromRows(memberships, atRisk, '2026-12-04', SCOPE);

  assert.equal(r.enrolled, 4); // 3 active + 1 hold
  assert.equal(r.cancelled, 2);
  assert.equal(r.total, 6);
  assert.equal(r.retentionPct, 66.7);
  assert.equal(r.attritionPct, 33.3);
  // Status rollup present and counted.
  const byStatus = Object.fromEntries(r.statuses.map(s => [s.status, s.count]));
  assert.equal(byStatus['active'], 3);
  assert.equal(byStatus['cancelled'], 2);
  assert.equal(byStatus['hold'], 1);

  assert.equal(r.atRiskCount, 1);
  assert.equal(r.atRisk[0].memberId, 'm1');

  const wau = r.byLocation.find(l => l.locationId === 'waunakee')!;
  assert.equal(wau.enrolled, 3);
  assert.equal(wau.cancelled, 1);
  assert.equal(wau.retentionPct, 75);
});

test('retentionReport reads memberships + checkins read-only and is finance-only', async () => {
  const { pool, seen } = mockPool((sql) => {
    if (/from memberships/i.test(sql)) {
      return [
        { location_id: 'waunakee', status: 'active' },
        { location_id: 'waunakee', status: 'cancelled' },
      ];
    }
    // checkins recent/baseline aggregate
    return [{ member_id: 'm1', location_id: 'waunakee', name: 'Avery Sample', recent: 1, baseline: 9 }];
  });
  const r = await retentionReport(pool, { actor: admin(), from: '2026-10-09', to: '2026-12-04' });
  assert.equal(r.enrolled, 1);
  assert.equal(r.cancelled, 1);
  assert.equal(r.atRiskCount, 1);
  assert.equal(writeMarkers(seen), false);

  await assert.rejects(() => retentionReport(pool, { actor: plainStaff() }), (e: unknown) => e instanceof CrmError && e.status === 403);
});

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

test('isReportsPath matches the three reports and their .csv variants only', () => {
  assert.equal(isReportsPath('GET', ['v1', 'reports', 'ar-aging']), true);
  assert.equal(isReportsPath('GET', ['v1', 'reports', 'attendance']), true);
  assert.equal(isReportsPath('GET', ['v1', 'reports', 'retention']), true);
  assert.equal(isReportsPath('GET', ['v1', 'reports', 'ar-aging.csv']), true);
  assert.equal(isReportsPath('GET', ['v1', 'reports', 'retention.csv']), true);
  assert.equal(isReportsPath('POST', ['v1', 'reports', 'ar-aging']), false);
  assert.equal(isReportsPath('GET', ['v1', 'reports', 'nope']), false);
  assert.equal(isReportsPath('GET', ['v1', 'reports']), false);
});

test('handleReports returns CSV for the .csv path and 401 without an actor', async () => {
  const { pool } = mockPool((sql) => {
    if (/from invoices/i.test(sql)) return [{ location_id: 'waunakee', total_cents: 12000, aged_on: '2026-09-01' }];
    return [];
  });
  const out = await handleReports({ parts: ['v1', 'reports', 'ar-aging.csv'], search: new URLSearchParams('asOf=2026-12-04'), actor: admin(), pool });
  assert.equal(out.status, 200);
  assert.equal(out.contentType, 'text/csv; charset=utf-8');
  assert.match(String(out.text), /School,/);

  await assert.rejects(
    () => handleReports({ parts: ['v1', 'reports', 'ar-aging'], search: new URLSearchParams(), actor: null, pool }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
});

test('handleReports json response carries the read-only off-posture', async () => {
  const { pool } = mockPool((sql) => {
    if (/from invoices/i.test(sql)) return [{ location_id: 'waunakee', total_cents: 5000, aged_on: '2026-12-04' }];
    return [];
  });
  const out = await handleReports({ parts: ['v1', 'reports', 'ar-aging'], search: new URLSearchParams(), actor: financeStaff(), pool });
  const body = out.body as { live: boolean; charged: boolean; readOnly: boolean };
  assert.equal(body.live, false);
  assert.equal(body.charged, false);
  assert.equal(body.readOnly, true);
});
