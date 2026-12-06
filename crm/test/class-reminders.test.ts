/**
 * Class-reminder scan (src/class-reminders.ts) + the payment_failed emit wiring. The
 * event builder is pure; the scan is DB-free via a mock pool. Proves: a reminder per
 * booked member of each upcoming class; staff guard + school scope; the window filter; it
 * writes/delivers nothing (charged:false); both new triggers are definable in the catalog;
 * and the webhook fires payment_failed in dry-run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { classReminderEvents, handleClassReminderScan, isClassReminderScanPath, type UpcomingClass } from '../src/class-reminders.ts';
import { TRIGGER_TYPES } from '../src/automations.ts';
import { AUTOMATION_CATALOG } from '../src/automation-catalog.ts';

const root = dirname(fileURLToPath(import.meta.url));

function actor(role: Actor['role'], locationIds: string[] = []): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

test('path helper', () => {
  assert.equal(isClassReminderScanPath('GET', ['v1', 'automations', 'class-reminders']), true);
  assert.equal(isClassReminderScanPath('POST', ['v1', 'automations', 'class-reminders']), false);
});

test('one reminder per booked member of each upcoming class', () => {
  const classes: UpcomingClass[] = [
    { sessionId: 's1', locationId: 'waunakee', startsAt: '2026-06-15T16:00:00Z', title: 'TKD', attendees: [{ memberId: 'm1', familyId: 'f1', firstName: 'Ada' }, { memberId: 'm2', familyId: 'f2', firstName: 'Ben' }] },
    { sessionId: 's2', locationId: 'waunakee', startsAt: '2026-06-15T17:00:00Z', title: 'Tigers', attendees: [] },
  ];
  const events = classReminderEvents(classes);
  assert.equal(events.length, 2);
  assert.equal(events[0].trigger, 'class_reminder');
  assert.deepEqual(events.map(e => e.memberId), ['m1', 'm2']);
});

test('both new triggers are definable in the catalog', () => {
  for (const trig of ['payment_failed', 'class_reminder']) {
    assert.ok((TRIGGER_TYPES as readonly string[]).includes(trig));
    assert.ok(AUTOMATION_CATALOG.some(w => w.trigger === trig));
  }
});

function pool(rows: Array<Record<string, unknown>>) {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      if (/from class_sessions s/i.test(sql)) {
        const scope = params.find(p => Array.isArray(p)) as string[] | undefined;
        const out = scope ? rows.filter(r => scope.includes(String(r.location_id))) : rows;
        return { rows: out, rowCount: out.length };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql;
}

const ROWS = [
  { session_id: 's1', location_id: 'waunakee', starts_at: '2026-06-15T16:00:00Z', title: 'TKD', member_id: 'm1', family_id: 'f1', first_name: 'Ada' },
  { session_id: 's1', location_id: 'waunakee', starts_at: '2026-06-15T16:00:00Z', title: 'TKD', member_id: 'm2', family_id: 'f2', first_name: 'Ben' },
  { session_id: 's9', location_id: 'verona', starts_at: '2026-06-15T18:00:00Z', title: 'V', member_id: 'm3', family_id: 'f3', first_name: 'Cy' },
];

test('non-staff refused', async () => {
  await assert.rejects(
    () => handleClassReminderScan({ actor: actor('member'), search: new URLSearchParams(), pool: pool(ROWS) }),
    (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
  );
});

test('scan previews reminders, scoped, delivering/charging nothing', async () => {
  const res = await handleClassReminderScan({ actor: actor('admin'), search: new URLSearchParams({ hoursAhead: '48', now: '2026-06-15T12:00:00Z' }), pool: pool(ROWS) });
  const b = res.body as { total: number; classes: Array<{ sessionId: string; reminders: number }>; delivered: boolean; charged: boolean };
  assert.equal(b.delivered, false);
  assert.equal(b.charged, false);
  assert.equal(b.total, 3);
  assert.equal(b.classes.find(c => c.sessionId === 's1')!.reminders, 2);

  // Staff see only their school.
  const verona = await handleClassReminderScan({ actor: actor('staff', ['verona']), search: new URLSearchParams({ now: '2026-06-15T12:00:00Z' }), pool: pool(ROWS) });
  assert.equal((verona.body as { total: number }).total, 1);
});

test('a bad hoursAhead is rejected', async () => {
  await assert.rejects(
    () => handleClassReminderScan({ actor: actor('admin'), search: new URLSearchParams({ hoursAhead: '999' }), pool: pool(ROWS) }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('the Authorize.net webhook fires payment_failed in dry-run on a reopen', () => {
  const js = readFileSync(join(root, '../src/authnet-webhook.ts'), 'utf8');
  assert.match(js, /fireDryRun\(client, \{ trigger: 'payment_failed'/);
  // Best-effort: wrapped so a failure never breaks reconciliation.
  assert.match(js, /catch \{ \/\* observability only; reconciliation stands \*\/ \}/);
});

test('migration 105 is additive, dev-only, never deploys', () => {
  const sql = readFileSync(join(root, '../migrations/105_class_reminder_trigger.sql'), 'utf8');
  assert.match(sql, /'class_reminder'/);
  assert.match(sql, /do NOT apply to the live DB/i);
  assert.match(sql, /do NOT deploy/i);
  assert.equal(/drop table/i.test(sql), false);
});
