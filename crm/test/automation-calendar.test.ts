/**
 * Calendar / date-anchored automation triggers. The evaluator (src/automation-calendar.ts)
 * is pure; the scan preview (src/automation-calendar-scan.ts) is DB-free via a mock pool.
 * Proves: birthday + anniversary fire on the matching month/day (anniversary only after a
 * year); membership_ending fires on the reminder offsets only; the scan is a staff read
 * that enrolls/charges nothing; and the four new triggers are in the catalog so they are
 * definable.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { calendarTriggerInputs, daysBetween, type CalendarSubject } from '../src/automation-calendar.ts';
import { handleCalendarScan, isCalendarScanPath } from '../src/automation-calendar-scan.ts';
import { TRIGGER_TYPES } from '../src/automations.ts';
import { AUTOMATION_CATALOG } from '../src/automation-catalog.ts';

function actor(role: Actor['role'], locationIds: string[] = []): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

const SUBJECTS: CalendarSubject[] = [
  { memberId: 'm1', familyId: 'f1', locationId: 'waunakee', firstName: 'Ada', birthDate: '2016-06-15', startedOn: '2023-06-15', endsOn: null },
  { memberId: 'm2', familyId: 'f2', locationId: 'waunakee', firstName: 'Ben', birthDate: '2015-01-01', startedOn: '2025-06-15', endsOn: '2026-07-15' },
  { memberId: 'm3', familyId: 'f3', locationId: 'verona', firstName: 'Cy', birthDate: null, startedOn: null, endsOn: '2026-06-22' },
];

test('daysBetween counts whole days', () => {
  assert.equal(daysBetween('2026-06-15', '2026-06-22'), 7);
  assert.equal(daysBetween('2026-06-22', '2026-06-15'), -7);
});

test('birthday + anniversary fire on month/day; anniversary needs a full year', () => {
  const events = calendarTriggerInputs('2026-06-15', SUBJECTS);
  const triggers = events.filter(e => e.memberId === 'm1').map(e => e.trigger).sort();
  // Ada: birthday today + anniversary (started 2023-06-15, ≥1 year).
  assert.deepEqual(triggers, ['anniversary', 'birthday']);
  // Ben started 2025-06-15 → first anniversary is 2026-06-15: one year has passed, so it fires.
  assert.ok(events.some(e => e.memberId === 'm2' && e.trigger === 'anniversary'));
});

test('a same-year start does not fire an anniversary', () => {
  const events = calendarTriggerInputs('2025-06-15', [
    { memberId: 'x', locationId: 'waunakee', startedOn: '2025-06-15' },
  ]);
  assert.equal(events.length, 0);
});

test('membership_ending fires only on the reminder offsets', () => {
  // 2026-06-15: m2 ends 2026-07-15 (30 days) → fires; m3 ends 2026-06-22 (7 days) → fires.
  const events = calendarTriggerInputs('2026-06-15', SUBJECTS);
  const ending = events.filter(e => e.trigger === 'membership_ending');
  assert.deepEqual(ending.map(e => e.memberId).sort(), ['m2', 'm3']);
  assert.equal(ending.find(e => e.memberId === 'm3')!.daysUntil, 7);
  // A date with no offset match yields none.
  const none = calendarTriggerInputs('2026-06-16', [SUBJECTS[2]]).filter(e => e.trigger === 'membership_ending');
  assert.equal(none.length, 0); // 6 days left, not an offset
});

test('the four new triggers are in the catalog (definable)', () => {
  for (const trig of ['birthday', 'anniversary', 'membership_ending', 'payment_failed']) {
    assert.ok((TRIGGER_TYPES as readonly string[]).includes(trig), `${trig} is a trigger type`);
    assert.ok(AUTOMATION_CATALOG.some(w => w.trigger === trig), `${trig} has a catalog workflow`);
  }
});

// ---- scan preview (mock pool) ----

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
  { member_id: 'm1', family_id: 'f1', location_id: 'waunakee', first_name: 'Ada', birth_date: '2016-06-15', started_on: '2023-06-15', ends_on: null },
  { member_id: 'm3', family_id: 'f3', location_id: 'verona', first_name: 'Cy', birth_date: null, started_on: null, ends_on: '2026-06-22' },
];

test('scan path + staff guard', async () => {
  assert.equal(isCalendarScanPath('GET', ['v1', 'automations', 'calendar-scan']), true);
  await assert.rejects(
    () => handleCalendarScan({ actor: actor('member'), search: new URLSearchParams(), pool: pool(ROWS) }),
    (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
  );
});

test('scan previews what would fire, scoped, and delivers/charges nothing', async () => {
  const res = await handleCalendarScan({ actor: actor('admin'), search: new URLSearchParams({ date: '2026-06-15' }), pool: pool(ROWS) });
  const b = res.body as { date: string; total: number; byTrigger: Record<string, { count: number; workflows: string[] }>; delivered: boolean; charged: boolean };
  assert.equal(b.delivered, false);
  assert.equal(b.charged, false);
  assert.equal(b.byTrigger.birthday.count, 1);       // Ada
  assert.equal(b.byTrigger.anniversary.count, 1);    // Ada
  assert.equal(b.byTrigger.membership_ending.count, 1); // Cy (7 days)
  assert.ok(b.byTrigger.birthday.workflows.length >= 1);

  // Staff see only their school.
  const verona = await handleCalendarScan({ actor: actor('staff', ['verona']), search: new URLSearchParams({ date: '2026-06-15' }), pool: pool(ROWS) });
  const vb = verona.body as { byTrigger: Record<string, { count: number }> };
  assert.equal(vb.byTrigger.birthday.count, 0);
  assert.equal(vb.byTrigger.membership_ending.count, 1);
});
