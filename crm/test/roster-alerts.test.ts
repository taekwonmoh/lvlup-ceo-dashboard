/**
 * Attendance-roster alerts (src/roster-alerts.ts). The evaluator is pure; the handler is
 * DB-free via a mock pool. Proves the flag logic (past-due, expired by status or date,
 * birthday on month/day, pinned note); staff guard + school scope; only members who need
 * attention are returned; it writes nothing and is charged:false.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { rosterAlerts, handleRosterAlerts, isRosterAlertsPath } from '../src/roster-alerts.ts';

function actor(role: Actor['role'], locationIds: string[] = []): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

test('path helper', () => {
  assert.equal(isRosterAlertsPath('GET', ['v1', 'roster', 'alerts']), true);
  assert.equal(isRosterAlertsPath('POST', ['v1', 'roster', 'alerts']), false);
});

test('evaluator flags past-due, expired (status + date), birthday, pinned note', () => {
  const today = '2026-06-15';
  assert.deepEqual(rosterAlerts({ membershipStatus: 'past_due' }, today).map(a => a.kind), ['past_due']);
  assert.deepEqual(rosterAlerts({ membershipStatus: 'cancelled' }, today).map(a => a.kind), ['expired']);
  assert.deepEqual(rosterAlerts({ memberStatus: 'inactive' }, today).map(a => a.kind), ['expired']);
  assert.deepEqual(rosterAlerts({ endsOn: '2026-06-01' }, today).map(a => a.kind), ['expired']); // ended before today
  assert.deepEqual(rosterAlerts({ birthDate: '2015-06-15' }, today).map(a => a.kind), ['birthday']);
  assert.deepEqual(rosterAlerts({ pinnedNotes: 2 }, today).map(a => a.kind), ['needs_note']);
  // None for a healthy member.
  assert.deepEqual(rosterAlerts({ membershipStatus: 'active', birthDate: '2015-01-01', endsOn: '2027-01-01' }, today), []);
  // A future end date is not expired.
  assert.deepEqual(rosterAlerts({ endsOn: '2026-12-01' }, today), []);
});

function pool(rows: Array<Record<string, unknown>>) {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      if (/from members m/i.test(sql)) {
        const scope = params.find(p => Array.isArray(p)) as string[] | undefined;
        const out = scope ? rows.filter(r => scope.includes(String(r.location_id))) : rows;
        return { rows: out, rowCount: out.length };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql;
}

const ROWS = [
  { id: 'm1', first_name: 'Ada', location_id: 'waunakee', birth_date: '2016-06-15', member_status: 'active', pinned_notes: 0, membership_status: 'active', ends_on: null },
  { id: 'm2', first_name: 'Ben', location_id: 'waunakee', birth_date: '2015-01-01', member_status: 'active', pinned_notes: 1, membership_status: 'past_due', ends_on: null },
  { id: 'm3', first_name: 'Cy', location_id: 'verona', birth_date: '2014-01-01', member_status: 'active', pinned_notes: 0, membership_status: 'active', ends_on: null }, // no alerts
];

test('non-staff refused', async () => {
  await assert.rejects(
    () => handleRosterAlerts({ actor: actor('member'), search: new URLSearchParams(), pool: pool(ROWS) }),
    (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
  );
});

test('handler returns only members needing attention; admin sees all; never charges', async () => {
  const res = await handleRosterAlerts({ actor: actor('admin'), search: new URLSearchParams({ school: 'waunakee', date: '2026-06-15' }), pool: pool(ROWS) });
  const b = res.body as { members: Array<{ memberId: string; alerts: Array<{ kind: string }> }>; charged: boolean };
  assert.equal(b.charged, false);
  // Ada (birthday today) + Ben (past_due + note); Cy has none and m3 is verona anyway.
  const ids = b.members.map(m => m.memberId).sort();
  assert.deepEqual(ids, ['m1', 'm2']);
  const ben = b.members.find(m => m.memberId === 'm2')!;
  assert.deepEqual(ben.alerts.map(a => a.kind).sort(), ['needs_note', 'past_due']);
});

test('staff see only their school', async () => {
  // Pin the day. Cy's birthday is January 1, and an unpinned "today" would flag Verona on that date.
  const res = await handleRosterAlerts({ actor: actor('staff', ['verona']), search: new URLSearchParams({ date: '2026-06-15' }), pool: pool(ROWS) });
  const b = res.body as { members: unknown[] };
  assert.equal(b.members.length, 0); // only Cy in verona, and Cy has no alerts on this day
});

test('a January 1 birthday is flagged on that day, and only at that school', async () => {
  const res = await handleRosterAlerts({ actor: actor('staff', ['verona']), search: new URLSearchParams({ date: '2027-01-01' }), pool: pool(ROWS) });
  const b = res.body as { members: Array<{ memberId: string; alerts: Array<{ kind: string }> }> };
  assert.deepEqual(b.members.map(m => [m.memberId, m.alerts.map(a => a.kind)]), [['m3', ['birthday']]]);
});

test('floor-desk roster surfaces alert badges', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = dirname(fileURLToPath(import.meta.url));
  const js = readFileSync(join(root, '../ui/floor-desk.js'), 'utf8');
  assert.match(js, /alertBadges\(ctx, row\.personId\)/);
  assert.match(js, /roster-alerts/);
});
