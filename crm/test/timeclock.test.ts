/**
 * CRM time clock (timeclock). DB-free and network-free.
 *
 * Exercises clock-in / clock-out, status, timesheet, and the admin/ops punch
 * correction through an injected in-memory pg mock that mutates its rows, so the
 * open-punch conflict, the gate, and the scope rules are real:
 *   - clock-in while the flag is OFF returns disabled and writes nothing.
 *   - (flag on) clock-in opens a punch; a second clock-in while one is open is
 *     refused; clock-out closes it; clock-out with none open is refused.
 *   - status computes today's and this-week's worked totals from the punches and
 *     is scoped to the actor's own staff id.
 *   - timesheet aggregates punches to hours by day; a plain staff member may read
 *     only their own; admin/ops may read any staff member or location.
 *   - correctPunch is admin/ops only and gated OFF.
 *   - NO charge / gateway / billing SQL is ever issued; writes carry charged:false.
 *
 * This is the CRM's OWN clock — it never reads the dashboard's ceo/timeclock.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clockIn,
  clockOut,
  status,
  timesheet,
  correctPunch,
  handleTimeclock,
  isTimeclockPath,
  chicagoDayOf,
  weekStartOf,
} from '../src/timeclock.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const ON = { TIMECLOCK_ENABLED: '1' };
const OFF = { TIMECLOCK_ENABLED: '0' };

// Deterministic "now" for worked-time math. 2026-12-03 is a Thursday; the Monday
// that starts its America/Chicago week is 2026-11-30.
const ASOF = '2026-12-03T20:00:00Z';
const CLOSE_TS = '2026-12-03T21:00:00Z';

const STAFF1 = '00000000-0000-4000-8000-000000000001';
const STAFF2 = '00000000-0000-4000-8000-000000000002';

type Row = Record<string, any>;

/** Any marker that would mean a charge, a gateway call, or a billing write. */
function chargeOrBillingMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /authorize|gateway|refundtransaction|intuit|\bcharge\b|into invoices|into charges|into memberships\b|billing/i.test(s));
}

function makeMock(seed: { staff?: Row[]; punches?: Row[] } = {}) {
  const staff: Row[] = (seed.staff ?? []).map(r => ({ ...r }));
  const punches: Row[] = (seed.punches ?? []).map(r => ({ ...r }));
  const seenSql: string[] = [];
  let seq = 0;
  const uuid = () => '00000000-0000-4000-9000-' + String(++seq).padStart(12, '0');

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();

    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // staff id by email
    if (q.includes('from staff_users where lower(email)')) {
      const row = staff.find(s => String(s.email).toLowerCase() === params[0]);
      return { rows: row ? [{ id: row.id }] : [], rowCount: row ? 1 : 0 };
    }

    // insert a new open punch
    if (q.startsWith('insert into staff_time_punches')) {
      const id = uuid();
      const row = {
        id, staff_id: params[0], location_id: params[1], source: params[2],
        location_verified: params[3], clock_in_at: ASOF, clock_out_at: null,
      };
      punches.push(row);
      return { rows: [{ id, clock_in_at: ASOF }], rowCount: 1 };
    }

    // close an open punch (clock-out)
    if (q.includes('set clock_out_at = now()')) {
      const row = punches.find(p => p.id === params[0] && p.clock_out_at == null);
      if (!row) return { rows: [], rowCount: 0 };
      row.clock_out_at = CLOSE_TS;
      return { rows: [{ clock_in_at: row.clock_in_at, clock_out_at: row.clock_out_at }], rowCount: 1 };
    }

    // correct a punch (admin/ops)
    if (q.includes('set clock_in_at = coalesce')) {
      const row = punches.find(p => p.id === params[0])!;
      if (params[1] != null) row.clock_in_at = params[1];
      if (params[2]) row.clock_out_at = params[3];
      return { rows: [{ ...row }], rowCount: 1 };
    }

    // the current open punch
    if (q.includes('from staff_time_punches') && q.includes('clock_out_at is null') && q.includes('order by clock_in_at desc')) {
      const rows = punches
        .filter(p => p.staff_id === params[0] && p.clock_out_at == null)
        .sort((a, b) => (a.clock_in_at < b.clock_in_at ? 1 : -1));
      return { rows: rows.length ? [{ ...rows[0] }] : [], rowCount: rows.length ? 1 : 0 };
    }

    // status recent window
    if (q.includes('from staff_time_punches') && q.includes('clock_in_at >= $2::date')) {
      const lb = Date.parse(String(params[1]) + 'T00:00:00Z');
      const rows = punches
        .filter(p => p.staff_id === params[0] && Date.parse(p.clock_in_at) >= lb)
        .sort((a, b) => (a.clock_in_at < b.clock_in_at ? -1 : 1));
      return { rows: rows.map(r => ({ ...r })), rowCount: rows.length };
    }

    // correctPunch load
    if (q.includes('from staff_time_punches where id = $1')) {
      const row = punches.find(p => p.id === params[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }

    // timesheet
    if (q.includes('($1::uuid is null or staff_id = $1::uuid)')) {
      const [staffFilter, locFilter] = params as [string | null, string | null];
      const rows = punches.filter(p =>
        (staffFilter == null || p.staff_id === staffFilter) &&
        (locFilter == null || p.location_id === locFilter));
      return { rows: rows.map(r => ({ ...r })), rowCount: rows.length };
    }

    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, staff, punches, seenSql };
}

function admin(): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: ['waunakee', 'verona'], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function ops(): Actor {
  return { role: 'staff', email: 'ops@lvlupma.com', locationIds: ['waunakee', 'verona'], familyIds: [], memberId: null, canFinance: false, platformRole: 'ops', exp: 9999999999 };
}
function lead(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'lead@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function guardian(): Actor {
  return { role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: ['f1'], memberId: null, canFinance: false, exp: 9999999999 };
}

const STAFF_SEED = [
  { id: STAFF1, email: 'lead@lvlupma.com' },
  { id: STAFF2, email: 'other@lvlupma.com' },
  { id: '00000000-0000-4000-8000-00000000000a', email: 'ops@lvlupma.com' },
];

// Punches: today (Dec 3) + this week (Dec 1) + out-of-week (Nov 20) for STAFF1,
// plus one for STAFF2 to prove scoping.
function punchSeed() {
  return [
    { id: '00000000-0000-4000-9000-000000000011', staff_id: STAFF1, location_id: 'waunakee', clock_in_at: '2026-12-03T14:00:00Z', clock_out_at: '2026-12-03T17:00:00Z', source: 'crm', location_verified: true },  // today, 3h
    { id: '00000000-0000-4000-9000-000000000012', staff_id: STAFF1, location_id: 'waunakee', clock_in_at: '2026-12-03T19:00:00Z', clock_out_at: null, source: 'crm', location_verified: false },                     // today, open -> 1h at ASOF
    { id: '00000000-0000-4000-9000-000000000013', staff_id: STAFF1, location_id: 'waunakee', clock_in_at: '2026-12-01T15:00:00Z', clock_out_at: '2026-12-01T18:00:00Z', source: 'crm', location_verified: true },  // Tue this week, 3h
    { id: '00000000-0000-4000-9000-000000000014', staff_id: STAFF1, location_id: 'waunakee', clock_in_at: '2026-11-20T15:00:00Z', clock_out_at: '2026-11-20T18:00:00Z', source: 'crm', location_verified: true },  // out of week
    { id: '00000000-0000-4000-9000-000000000021', staff_id: STAFF2, location_id: 'verona', clock_in_at: '2026-12-03T15:00:00Z', clock_out_at: '2026-12-03T18:00:00Z', source: 'crm', location_verified: true },    // other staff, 3h
  ];
}

// ===========================================================================
// Date helpers
// ===========================================================================

test('chicagoDayOf + weekStartOf: Dec 3 2026 (Thu) falls in the week starting Mon Nov 30', () => {
  assert.equal(chicagoDayOf('2026-12-03T20:00:00Z'), '2026-12-03');
  // 05:30 UTC on Dec 3 is still Dec 2 in Chicago.
  assert.equal(chicagoDayOf('2026-12-03T05:30:00Z'), '2026-12-02');
  assert.equal(weekStartOf('2026-12-03'), '2026-11-30');
  assert.equal(weekStartOf('2026-11-30'), '2026-11-30'); // a Monday is its own week start
});

// ===========================================================================
// isTimeclockPath
// ===========================================================================

test('isTimeclockPath matches the clock routes only', () => {
  assert.equal(isTimeclockPath('POST', ['v1', 'timeclock', 'clock-in']), true);
  assert.equal(isTimeclockPath('POST', ['v1', 'timeclock', 'clock-out']), true);
  assert.equal(isTimeclockPath('GET', ['v1', 'timeclock', 'status']), true);
  assert.equal(isTimeclockPath('GET', ['v1', 'timeclock', 'timesheet']), true);
  assert.equal(isTimeclockPath('POST', ['v1', 'timeclock', 'punches', 'abc', 'correct']), true);
  // wrong methods / junk
  assert.equal(isTimeclockPath('GET', ['v1', 'timeclock', 'clock-in']), false);
  assert.equal(isTimeclockPath('POST', ['v1', 'timeclock', 'status']), false);
  assert.equal(isTimeclockPath('POST', ['v1', 'timeclock', 'punches', 'abc', 'delete']), false);
  assert.equal(isTimeclockPath('GET', ['v1', 'timeclock']), false);
});

// ===========================================================================
// Gate — clock-in / clock-out / correct refuse while the flag is off
// ===========================================================================

test('clock-in while the flag is OFF is disabled and writes nothing', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: [] });
  const res = await clockIn(mock.pool, OFF, { actor: lead(), locationId: 'waunakee' });
  assert.equal(res.status, 503);
  assert.equal((res.body as any).error.code, 'timeclock_disabled');
  assert.equal(mock.punches.length, 0);
  assert.equal(chargeOrBillingMarkers(mock.seenSql), false);
});

test('clock-out while the flag is OFF is disabled and writes nothing', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  const openBefore = mock.punches.filter(p => p.clock_out_at == null).length;
  const res = await clockOut(mock.pool, OFF, { actor: lead() });
  assert.equal(res.status, 503);
  assert.equal(mock.punches.filter(p => p.clock_out_at == null).length, openBefore);
});

// ===========================================================================
// clock-in / clock-out
// ===========================================================================

test('clock-in (flag on) opens a punch for the actor at the location', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: [] });
  const res = await clockIn(mock.pool, ON, { actor: lead(), locationId: 'waunakee', locationVerified: true });
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.staffId, STAFF1);
  assert.equal(body.locationId, 'waunakee');
  assert.equal(body.open, true);
  assert.equal(body.locationVerified, true);
  assert.equal(body.charged, false);
  assert.equal(mock.punches.length, 1);
  assert.equal(mock.punches[0].staff_id, STAFF1);
  assert.equal(mock.punches[0].clock_out_at, null);
  assert.equal(chargeOrBillingMarkers(mock.seenSql), false);
});

test('a second clock-in while one is open is refused', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() }); // STAFF1 has an open punch (…012)
  await assert.rejects(
    () => clockIn(mock.pool, ON, { actor: lead(), locationId: 'waunakee' }),
    (e: unknown) => e instanceof CrmError && e.status === 409 && e.code === 'already_clocked_in',
  );
  // no new punch inserted
  assert.equal(mock.punches.filter(p => p.staff_id === STAFF1).length, 4);
});

test('clock-in refuses an unknown school and a school the actor cannot see', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: [] });
  await assert.rejects(
    () => clockIn(mock.pool, ON, { actor: lead(['waunakee']), locationId: 'eastmadison' }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
  await assert.rejects(
    () => clockIn(mock.pool, ON, { actor: lead(['waunakee']), locationId: 'verona' }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('clock-out (flag on) closes the actor open punch', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  const res = await clockOut(mock.pool, ON, { actor: lead() });
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.punchId, '00000000-0000-4000-9000-000000000012');
  assert.equal(body.open, false);
  assert.equal(body.clockOutAt, new Date(CLOSE_TS).toISOString());
  assert.equal(body.charged, false);
  // the open punch is now closed; none remain open for STAFF1
  assert.equal(mock.punches.filter(p => p.staff_id === STAFF1 && p.clock_out_at == null).length, 0);
});

test('clock-out with no open punch is refused', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  await assert.rejects(
    () => clockOut(mock.pool, ON, { actor: ops() }), // ops staff has no punches
    (e: unknown) => e instanceof CrmError && e.status === 409 && e.code === 'not_clocked_in',
  );
});

test('clock-in/out refuse a non-staff actor and a signed-out request', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: [] });
  await assert.rejects(
    () => clockIn(mock.pool, ON, { actor: guardian(), locationId: 'waunakee' }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    () => clockOut(mock.pool, ON, { actor: null }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
});

// ===========================================================================
// status
// ===========================================================================

test('status computes today + this-week worked totals and is scoped to the actor', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  const res = await status(mock.pool, { actor: lead(), asOf: ASOF });
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.staffId, STAFF1);
  assert.equal(body.clockedIn, true);
  assert.equal(body.since, new Date('2026-12-03T19:00:00Z').toISOString());
  assert.equal(body.locationId, 'waunakee');
  assert.equal(body.today, '2026-12-03');
  assert.equal(body.weekStart, '2026-11-30');
  // today = closed 3h (…011) + open 1h (…012 at ASOF) = 14400s, two punches
  assert.equal(body.todayWorkedSeconds, 14400);
  assert.equal(body.todayPunches.length, 2);
  // week = today 14400 + Tue 3h (…013) = 25200s; the Nov 20 punch is excluded
  assert.equal(body.weekWorkedSeconds, 25200);
  assert.equal(chargeOrBillingMarkers(mock.seenSql), false);
});

test('status for an account with no staff record returns an empty clocked-out view', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  const nobody: Actor = { role: 'staff', email: 'ghost@lvlupma.com', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
  const body = (await status(mock.pool, { actor: nobody, asOf: ASOF })).body as any;
  assert.equal(body.staffId, null);
  assert.equal(body.clockedIn, false);
  assert.equal(body.todayWorkedSeconds, 0);
  assert.equal(body.weekWorkedSeconds, 0);
  assert.deepEqual(body.todayPunches, []);
});

// ===========================================================================
// timesheet
// ===========================================================================

test('timesheet: a staff member reads their own, aggregated to hours by day', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  const body = (await timesheet(mock.pool, { actor: lead(), from: '2026-11-30', to: '2026-12-03', asOf: ASOF })).body as any;
  assert.equal(body.staffId, STAFF1);
  assert.equal(body.locationId, null);
  // Dec 1 (3h) and Dec 3 (3h closed + 1h open = 4h); the Nov 20 punch is outside the range.
  assert.deepEqual(body.days.map((d: any) => d.date), ['2026-12-01', '2026-12-03']);
  const dec1 = body.days.find((d: any) => d.date === '2026-12-01');
  const dec3 = body.days.find((d: any) => d.date === '2026-12-03');
  assert.equal(dec1.workedHours, 3);
  assert.equal(dec3.workedHours, 4);
  assert.equal(dec3.punchCount, 2);
  assert.equal(body.totalHours, 7);
  assert.equal(body.readOnly, true);
  assert.equal(chargeOrBillingMarkers(mock.seenSql), false);
});

test('timesheet: a plain staff member cannot read another staff member', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  await assert.rejects(
    () => timesheet(mock.pool, { actor: lead(), staffId: STAFF2, from: '2026-11-30', to: '2026-12-03' }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('timesheet: a plain staff member cannot read by location', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  await assert.rejects(
    () => timesheet(mock.pool, { actor: lead(), locationId: 'waunakee', from: '2026-11-30', to: '2026-12-03' }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('timesheet: admin reads another staff member, and ops reads by location', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  const byStaff = (await timesheet(mock.pool, { actor: admin(), staffId: STAFF2, from: '2026-11-30', to: '2026-12-03', asOf: ASOF })).body as any;
  assert.equal(byStaff.staffId, STAFF2);
  assert.equal(byStaff.totalHours, 3);

  const byLoc = (await timesheet(mock.pool, { actor: ops(), locationId: 'verona', from: '2026-11-30', to: '2026-12-03', asOf: ASOF })).body as any;
  assert.equal(byLoc.locationId, 'verona');
  assert.equal(byLoc.totalHours, 3); // only STAFF2's verona punch
});

test('timesheet: a bad date range is refused', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  await assert.rejects(
    () => timesheet(mock.pool, { actor: admin(), from: '2026-12-03', to: '2026-11-30' }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_range',
  );
  await assert.rejects(
    () => timesheet(mock.pool, { actor: admin(), from: 'nope', to: '2026-11-30' }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_date',
  );
});

// ===========================================================================
// correctPunch
// ===========================================================================

test('correctPunch: admin + flag on updates the punch times; nothing charges', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  const openId = '00000000-0000-4000-9000-000000000012';
  const res = await correctPunch(mock.pool, ON, { actor: admin(), punchId: openId, clockOutAt: '2026-12-03T20:30:00Z' });
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.equal(body.punchId, openId);
  assert.equal(body.open, false);
  assert.equal(body.clockOutAt, new Date('2026-12-03T20:30:00Z').toISOString());
  assert.equal(body.charged, false);
  assert.equal(mock.punches.find(p => p.id === openId)!.clock_out_at, '2026-12-03T20:30:00.000Z');
  assert.equal(chargeOrBillingMarkers(mock.seenSql), false);
});

test('correctPunch: a plain staff member is refused (admin/ops only)', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  await assert.rejects(
    () => correctPunch(mock.pool, ON, { actor: lead(), punchId: '00000000-0000-4000-9000-000000000011', clockOutAt: '2026-12-03T18:00:00Z' }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('correctPunch: gated OFF returns disabled and writes nothing even for an admin', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  const openId = '00000000-0000-4000-9000-000000000012';
  const res = await correctPunch(mock.pool, OFF, { actor: admin(), punchId: openId, clockOutAt: '2026-12-03T20:30:00Z' });
  assert.equal(res.status, 503);
  assert.equal((res.body as any).error.code, 'timeclock_disabled');
  assert.equal(mock.punches.find(p => p.id === openId)!.clock_out_at, null); // untouched
});

test('correctPunch: a clock-out before the clock-in is refused', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });
  await assert.rejects(
    () => correctPunch(mock.pool, ON, { actor: admin(), punchId: '00000000-0000-4000-9000-000000000011', clockOutAt: '2026-12-01T00:00:00Z' }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_range',
  );
});

// ===========================================================================
// handleTimeclock dispatch
// ===========================================================================

test('handleTimeclock dispatches the clock routes and refuses anon', async () => {
  const mock = makeMock({ staff: STAFF_SEED, punches: punchSeed() });

  const statusRes = await handleTimeclock({
    method: 'GET', parts: ['v1', 'timeclock', 'status'],
    search: new URLSearchParams(), actor: lead(), body: {}, pool: mock.pool, env: ON,
  });
  assert.equal(statusRes.status, 200);

  const sheetRes = await handleTimeclock({
    method: 'GET', parts: ['v1', 'timeclock', 'timesheet'],
    search: new URLSearchParams({ from: '2026-11-30', to: '2026-12-03' }), actor: lead(), body: {}, pool: mock.pool, env: ON,
  });
  assert.equal(sheetRes.status, 200);

  // clock-in disabled while off
  const inOff = await handleTimeclock({
    method: 'POST', parts: ['v1', 'timeclock', 'clock-in'],
    search: new URLSearchParams(), actor: ops(), body: { locationId: 'waunakee' }, pool: mock.pool, env: OFF,
  });
  assert.equal(inOff.status, 503);

  await assert.rejects(
    () => handleTimeclock({
      method: 'GET', parts: ['v1', 'timeclock', 'status'],
      search: new URLSearchParams(), actor: null, body: {}, pool: mock.pool, env: ON,
    }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
});
