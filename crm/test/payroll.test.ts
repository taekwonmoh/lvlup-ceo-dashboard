/**
 * CRM payroll — timesheets → gross + CSV export (payroll).
 *
 * DB-free. The compute path runs on injected punches + rates (no DB touched);
 * the write paths run on an in-memory query mock. Proves:
 *   - hours summed from staff_time_punches × the effective rate = gross,
 *   - an effective-dated rate change applies per day (correctly),
 *   - admin/finance only (non-finance staff / member 403, unauth 401),
 *   - PAYROLL_ENABLED gated: compute + preview work while off, but a rate edit /
 *     a persisted run writes NOTHING,
 *   - NEVER pays / charges — no payout path, every response carries paid:false,
 *   - the CSV has the expected columns and a balanced TOTAL line.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import {
  computePayroll,
  exportPayrollCsv,
  getRates,
  handlePayroll,
  isPayrollPath,
  payrollForPeriod,
  persistRun,
  rateOnDay,
  setRate,
  visibleSchools,
  type PunchRow,
  type RateRow,
} from '../src/payroll.ts';

// --- Actors -----------------------------------------------------------------

function admin(): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function financeStaff(locs: string[] = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV']): Actor {
  return { role: 'staff', email: 'fin@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function plainStaff(locs: string[] = ['waunakee']): Actor {
  return { role: 'staff', email: 'desk@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function member(): Actor {
  return { role: 'member', email: 'kid@example.com', locationIds: [], familyIds: ['f1'], memberId: 'm1', canFinance: false, exp: 9999999999 };
}

// Deterministic staff uuids.
const ALICE = '00000000-0000-4000-8000-00000000a11c';
const BOB = '00000000-0000-4000-8000-00000000b0b0';

const WINDOW = { from: '2026-11-01', to: '2026-11-30' };
// A fixed "now" so an OPEN punch is deterministic in tests.
const NOW = Date.parse('2026-11-30T23:00:00Z');

/** A pool that fails loudly if any SQL is issued — the compute path must not query. */
function noDbPool(): SqlPool {
  return {
    query: async () => { throw new Error('payroll compute must not query the database'); },
    connect: async () => { throw new Error('no tx'); },
  } as unknown as SqlPool;
}

type Call = { sql: string; params: unknown[] };
/** A mock pool that records calls and returns canned rows per matched SQL fragment. */
function mockPool(handlers: Array<{ match: RegExp; rows: Record<string, unknown>[] }>, calls: Call[] = []): SqlPool {
  return {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params: params || [] });
      for (const h of handlers) if (h.match.test(sql)) return { rows: h.rows, rowCount: h.rows.length };
      return { rows: [], rowCount: 0 };
    },
    connect: async () => { throw new Error('payroll opens no transaction'); },
  } as unknown as SqlPool;
}

// A punch at a Chicago clock-in day.
function punch(staffId: string, day: string, hours: number, locationId = 'waunakee'): PunchRow {
  // Noon Chicago (18:00Z) so the Chicago calendar day is unambiguous.
  const start = Date.parse(`${day}T18:00:00Z`);
  const end = new Date(start + hours * 3600 * 1000).toISOString();
  return { staff_id: staffId, location_id: locationId, clock_in_at: new Date(start).toISOString(), clock_out_at: end };
}
function rate(staffId: string, effectiveOn: string, cents: number): RateRow {
  return { staff_id: staffId, hourly_rate_cents: cents, effective_on: effectiveOn };
}

// --- Pure math: rateOnDay / computePayroll ----------------------------------

test('rateOnDay picks the latest rate effective on or before the day', () => {
  const rates = [rate(ALICE, '2026-01-01', 2000), rate(ALICE, '2026-11-15', 2500)];
  assert.equal(rateOnDay(rates, '2026-11-10'), 2000);
  assert.equal(rateOnDay(rates, '2026-11-15'), 2500); // effective ON the day
  assert.equal(rateOnDay(rates, '2026-11-20'), 2500);
  assert.equal(rateOnDay([rate(ALICE, '2026-12-01', 3000)], '2026-11-01'), null); // not yet effective
});

test('hours summed from punches × a flat rate = gross', () => {
  // 2h + 3h + 5h = 10h at $25/hr = $250.00.
  const punches = [punch(ALICE, '2026-11-03', 2), punch(ALICE, '2026-11-04', 3), punch(ALICE, '2026-11-05', 5)];
  const rates = new Map([[ALICE, [rate(ALICE, '2026-01-01', 2500)]]]);
  const [row] = computePayroll(punches, rates, WINDOW, NOW);
  assert.equal(row.workedSeconds, 10 * 3600);
  assert.equal(row.grossCents, 25000);
  assert.equal(row.anyRateMissing, false);
});

test('an effective-dated rate change applies per worked day', () => {
  // 4h on Nov 10 at $20, 4h on Nov 20 at $30 → 80.00 + 120.00 = 200.00.
  const punches = [punch(ALICE, '2026-11-10', 4), punch(ALICE, '2026-11-20', 4)];
  const rates = new Map([[ALICE, [rate(ALICE, '2026-01-01', 2000), rate(ALICE, '2026-11-15', 3000)]]]);
  const [row] = computePayroll(punches, rates, WINDOW, NOW);
  assert.equal(row.workedSeconds, 8 * 3600);
  assert.equal(row.grossCents, 8000 + 12000);
});

test('a day with no effective rate contributes 0 gross and flags rateMissing', () => {
  const punches = [punch(ALICE, '2026-11-10', 4)];
  const rates = new Map([[ALICE, [rate(ALICE, '2026-12-01', 3000)]]]); // effective after the day
  const [row] = computePayroll(punches, rates, WINDOW, NOW);
  assert.equal(row.grossCents, 0);
  assert.equal(row.anyRateMissing, true);
});

test('punches outside the window are not counted', () => {
  const punches = [punch(ALICE, '2026-10-31', 4), punch(ALICE, '2026-11-02', 3), punch(ALICE, '2026-12-01', 9)];
  const rates = new Map([[ALICE, [rate(ALICE, '2026-01-01', 1000)]]]);
  const [row] = computePayroll(punches, rates, WINDOW, NOW);
  assert.equal(row.workedSeconds, 3 * 3600); // only Nov 2
});

// --- payrollForPeriod: injected data, finance read --------------------------

function periodBase(actor: Actor, extra: Record<string, unknown> = {}) {
  return {
    actor, from: WINDOW.from, to: WINDOW.to, asOf: new Date(NOW),
    punches: [punch(ALICE, '2026-11-03', 5), punch(BOB, '2026-11-04', 4, 'eastmad')],
    rates: [rate(ALICE, '2026-01-01', 2000), rate(BOB, '2026-01-01', 3000)],
    staffNames: new Map<string, string | null>([[ALICE, 'Alice A'], [BOB, 'Bob B']]),
    ...extra,
  };
}

test('payrollForPeriod computes per-staff lines + totals and never touches the DB', async () => {
  const run = await payrollForPeriod(noDbPool(), periodBase(admin()));
  assert.equal(run.lines.length, 2);
  const alice = run.lines.find(l => l.staffId === ALICE)!;
  const bob = run.lines.find(l => l.staffId === BOB)!;
  assert.equal(alice.grossCents, 5 * 2000); // 5h × $20
  assert.equal(bob.grossCents, 4 * 3000);   // 4h × $30
  assert.equal(run.totals.grossCents, 10000 + 12000);
  assert.equal(run.totals.workedSeconds, 9 * 3600);
  assert.equal(run.totals.staffCount, 2);
});

test('payrollForPeriod NEVER pays / charges and is read-only + straight-time', async () => {
  const run = await payrollForPeriod(noDbPool(), periodBase(admin()));
  assert.equal(run.paid, false);
  assert.equal(run.charged, false);
  assert.equal(run.readOnly, true);
  assert.equal(run.persisted, false);
  assert.equal(run.enabled, false);
  assert.equal(run.overtime.applied, false);
  assert.equal(run.overtime.rule, 'straight-time');
});

test('a location filter narrows the run to that school', async () => {
  const run = await payrollForPeriod(noDbPool(), periodBase(admin(), { locationId: 'eastmad' }));
  assert.equal(run.lines.length, 1);
  assert.equal(run.lines[0].staffId, BOB);
  assert.equal(run.locationId, 'eastmad');
});

test('a finance staffer who cannot see a school is scoped out of its punches', async () => {
  // Finance staffer only sees waunakee → Bob's eastmad punch drops out.
  const run = await payrollForPeriod(noDbPool(), periodBase(financeStaff(['waunakee'])));
  assert.equal(run.lines.length, 1);
  assert.equal(run.lines[0].staffId, ALICE);
  assert.deepEqual(run.schools, ['waunakee']);
});

test('requesting a school outside your access is a 404', async () => {
  await assert.rejects(
    payrollForPeriod(noDbPool(), periodBase(financeStaff(['waunakee']), { locationId: 'verona' })),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

// --- auth -------------------------------------------------------------------

test('payroll is finance/admin only: plain staff 403, member 403, unauth 401', async () => {
  await assert.rejects(payrollForPeriod(noDbPool(), periodBase(plainStaff())),
    (e: unknown) => e instanceof CrmError && e.status === 403);
  await assert.rejects(payrollForPeriod(noDbPool(), periodBase(member())),
    (e: unknown) => e instanceof CrmError && e.status === 403);
  await assert.rejects(payrollForPeriod(noDbPool(), { ...periodBase(admin()), actor: null }),
    (e: unknown) => e instanceof CrmError && e.status === 401);
});

test('visibleSchools: admin sees all six, finance staff only their grants', () => {
  assert.equal(visibleSchools(admin()).length, 6);
  assert.deepEqual(visibleSchools(financeStaff(['verona'])), ['verona']);
});

// --- bad input --------------------------------------------------------------

test('payrollForPeriod rejects a bad date and a reversed range', async () => {
  await assert.rejects(payrollForPeriod(noDbPool(), periodBase(admin(), { from: 'nope' })),
    (e: unknown) => e instanceof CrmError && e.status === 400);
  await assert.rejects(payrollForPeriod(noDbPool(), periodBase(admin(), { from: '2026-11-30', to: '2026-11-01' })),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_range');
});

// --- CSV export -------------------------------------------------------------

test('exportPayrollCsv emits the payroll columns and a balanced TOTAL line', async () => {
  const res = await exportPayrollCsv(noDbPool(), periodBase(admin()));
  assert.equal(res.status, 200);
  assert.equal(res.contentType, 'text/csv; charset=utf-8');
  const lines = res.text!.trim().split('\n');
  assert.deepEqual(lines[0].split(','), ['Staff', 'Staff ID', 'Worked Hours', 'Hourly Rate', 'Gross Pay', 'Rate On File']);
  // Data rows + TOTAL.
  const total = lines[lines.length - 1].split(',');
  assert.equal(total[0], 'TOTAL');
  // The TOTAL gross equals the sum of the per-staff gross columns ($100 + $120 = $220).
  const grossOf = (cells: string[]) => Math.round(parseFloat(cells[4]) * 100);
  const dataRows = lines.slice(1, -1).map(l => l.split(','));
  const sum = dataRows.reduce((s, r) => s + grossOf(r), 0);
  assert.equal(sum, 22000);
  assert.equal(grossOf(total), 22000);
  // The download never pays anyone.
  assert.equal((res.body as { paid: boolean }).paid, false);
});

// --- getRates (read) --------------------------------------------------------

test('getRates lists a staff member\'s effective-dated rates (finance read)', async () => {
  const calls: Call[] = [];
  const pool = mockPool([{ match: /from staff_pay_rates/i, rows: [
    { id: 'r1', staff_id: ALICE, hourly_rate_cents: 2000, effective_on: '2026-01-01', note: null, staff_name: 'Alice A', staff_email: 'a@x.com' },
    { id: 'r2', staff_id: ALICE, hourly_rate_cents: 2500, effective_on: '2026-11-15', note: 'raise', staff_name: 'Alice A', staff_email: 'a@x.com' },
  ] }], calls);
  const res = await getRates(pool, { actor: admin(), staffId: ALICE });
  const body = res.body as { rates: Array<{ hourlyRateCents: number }> };
  assert.equal(body.rates.length, 2);
  assert.equal(body.rates[1].hourlyRateCents, 2500);
  // Read-only: a single SELECT, no write verbs.
  assert.equal(calls.length, 1);
  assert.ok(/^\s*select/i.test(calls[0].sql));
  assert.ok(!/\b(insert|update|delete|drop|alter)\b/i.test(calls[0].sql));
});

test('getRates is finance only (plain staff 403)', async () => {
  await assert.rejects(getRates(noDbPool(), { actor: plainStaff() }),
    (e: unknown) => e instanceof CrmError && e.status === 403);
});

// --- setRate (gated write) --------------------------------------------------

test('setRate while PAYROLL_ENABLED is off previews but persists NOTHING', async () => {
  const calls: Call[] = [];
  const pool = mockPool([], calls);
  const res = await setRate(pool, { PAYROLL_ENABLED: '0' }, { actor: admin(), staffId: ALICE, hourlyRateCents: 2500, effectiveOn: '2026-11-01' });
  assert.equal(res.status, 503);
  assert.equal((res.body as { persisted: boolean }).persisted, false);
  assert.equal(calls.length, 0); // no SQL issued at all
});

test('setRate with the flag on upserts the rate', async () => {
  const calls: Call[] = [];
  const pool = mockPool([
    { match: /from staff_users s where s\.id/i, rows: [{ id: ALICE, email: 'alice@example.test' }] },
    { match: /insert into staff_pay_rates/i, rows: [{ id: 'new-rate', effective_on: '2026-11-01' }] },
  ], calls);
  const res = await setRate(pool, { PAYROLL_ENABLED: '1' }, { actor: admin(), staffId: ALICE, hourlyRateCents: 2500, effectiveOn: '2026-11-01' });
  assert.equal(res.status, 200);
  assert.equal((res.body as { persisted: boolean; paid: boolean }).persisted, true);
  assert.equal((res.body as { paid: boolean }).paid, false);
  assert.ok(calls.some(c => /insert into staff_pay_rates/i.test(c.sql)));
});

test('setRate rejects a negative / absurd / non-integer rate', async () => {
  const pool = mockPool([]);
  for (const bad of [-1, 2_000_000, 12.5]) {
    await assert.rejects(
      setRate(pool, { PAYROLL_ENABLED: '1' }, { actor: admin(), staffId: ALICE, hourlyRateCents: bad, effectiveOn: '2026-11-01' }),
      (e: unknown) => e instanceof CrmError && e.code === 'bad_rate',
    );
  }
});

test('setRate is finance only (plain staff 403, member 403)', async () => {
  await assert.rejects(setRate(noDbPool(), { PAYROLL_ENABLED: '1' }, { actor: plainStaff(), staffId: ALICE, hourlyRateCents: 2500, effectiveOn: '2026-11-01' }),
    (e: unknown) => e instanceof CrmError && e.status === 403);
  await assert.rejects(setRate(noDbPool(), { PAYROLL_ENABLED: '1' }, { actor: member(), staffId: ALICE, hourlyRateCents: 2500, effectiveOn: '2026-11-01' }),
    (e: unknown) => e instanceof CrmError && e.status === 403);
});

// --- persistRun (gated write) -----------------------------------------------

test('persistRun while off returns the preview and writes NO run row', async () => {
  const calls: Call[] = [];
  const pool = mockPool([], calls);
  const res = await persistRun(pool, { PAYROLL_ENABLED: '0' }, periodBase(admin()));
  assert.equal(res.status, 503);
  assert.equal((res.body as { persisted: boolean }).persisted, false);
  // Injected punches/rates mean the compute path issues no SQL, and the write is gated.
  assert.ok(!calls.some(c => /insert into payroll_runs/i.test(c.sql)));
});

test('persistRun with the flag on inserts one payroll_runs row and pays no one', async () => {
  const calls: Call[] = [];
  const pool = mockPool([
    { match: /from staff_users where lower\(email\)/i, rows: [{ id: ALICE }] },
    { match: /insert into payroll_runs/i, rows: [{ id: 'run-1' }] },
  ], calls);
  const res = await persistRun(pool, { PAYROLL_ENABLED: '1' }, periodBase(admin()));
  assert.equal(res.status, 201);
  assert.equal((res.body as { persisted: boolean; paid: boolean }).persisted, true);
  assert.equal((res.body as { paid: boolean }).paid, false);
  const insert = calls.find(c => /insert into payroll_runs/i.test(c.sql))!;
  assert.ok(insert);
  // No payout / charge verb anywhere in the SQL this feature runs.
  for (const c of calls) assert.ok(!/charge|payout|settle|transfer/i.test(c.sql));
});

// --- dispatcher -------------------------------------------------------------

test('isPayrollPath matches the payroll routes only', () => {
  assert.equal(isPayrollPath('GET', ['v1', 'payroll', 'rates']), true);
  assert.equal(isPayrollPath('PUT', ['v1', 'payroll', 'rates']), true);
  assert.equal(isPayrollPath('GET', ['v1', 'payroll', 'run']), true);
  assert.equal(isPayrollPath('POST', ['v1', 'payroll', 'run']), true);
  assert.equal(isPayrollPath('GET', ['v1', 'payroll', 'run.csv']), true);
  assert.equal(isPayrollPath('DELETE', ['v1', 'payroll', 'rates']), false);
  assert.equal(isPayrollPath('GET', ['v1', 'payroll']), false);
  assert.equal(isPayrollPath('GET', ['v1', 'payroll', 'other']), false);
});

test('handlePayroll rejects an unauthenticated caller (401)', async () => {
  await assert.rejects(
    handlePayroll({ method: 'GET', parts: ['v1', 'payroll', 'run'], search: new URLSearchParams('from=2026-11-01&to=2026-11-30'), actor: null, body: {}, pool: noDbPool(), env: {} }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
});

test('handlePayroll GET /run computes end to end for an admin', async () => {
  const calls: Call[] = [];
  const pool = mockPool([
    { match: /from staff_time_punches/i, rows: [
      { staff_id: ALICE, location_id: 'waunakee', clock_in_at: '2026-11-03T18:00:00Z', clock_out_at: '2026-11-03T23:00:00Z' },
    ] },
    { match: /from staff_pay_rates where staff_id = any/i, rows: [{ staff_id: ALICE, hourly_rate_cents: 2000, effective_on: '2026-01-01' }] },
    { match: /from staff_users where id = any/i, rows: [{ id: ALICE, name: 'Alice A' }] },
  ], calls);
  const res = await handlePayroll({ method: 'GET', parts: ['v1', 'payroll', 'run'], search: new URLSearchParams('from=2026-11-01&to=2026-11-30'), actor: admin(), body: {}, pool, env: {} });
  const body = res.body as { totals: { grossCents: number }; paid: boolean };
  assert.equal(body.totals.grossCents, 5 * 2000); // 5h × $20
  assert.equal(body.paid, false);
  // The SELECT only reads the punch table — no write.
  assert.ok(calls.some(c => /from staff_time_punches/i.test(c.sql)));
  for (const c of calls) assert.ok(!/\b(insert|update|delete)\b/i.test(c.sql));
});
