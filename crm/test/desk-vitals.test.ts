import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deskVitals, deskVitalsEnabled, isDeskVitalsPath } from '../src/desk-vitals.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';

const admin: Actor = {
  role: 'admin', email: 'owner@example.com', locationIds: [], familyIds: [],
  memberId: null, canFinance: true, exp: 9_999_999_999,
};

function pool(rows: Record<string, number>[]) {
  const seen: string[] = [];
  const db = {
    query: async (sql: string) => {
      seen.push(sql);
      const row = rows.shift() || {};
      return { rows: [row], rowCount: 1 };
    },
  };
  return { db: db as unknown as SqlPool, seen };
}

test('vitals flag is on only for the exact string 1', () => {
  assert.equal(deskVitalsEnabled(undefined), false);
  assert.equal(deskVitalsEnabled({ CRM_VITALS_ENABLED: '0' }), false);
  assert.equal(deskVitalsEnabled({ CRM_VITALS_ENABLED: '1' }), true);
  assert.equal(isDeskVitalsPath('GET', ['v1', 'desk', 'vitals']), true);
  assert.equal(isDeskVitalsPath('POST', ['v1', 'desk', 'vitals']), false);
});

test('while the flag is off the route does not read invoices', async () => {
  const { db, seen } = pool([]);
  const res = await deskVitals(db, admin, { CRM_VITALS_ENABLED: '0' }, '2026-12-12');
  assert.equal((res.body as { enabled: boolean }).enabled, false);
  assert.equal((res.body as { source: string }).source, 'sample');
  assert.equal(seen.length, 0);
});

test('revenue and headcount come from invoices and memberships', async () => {
  const { db, seen } = pool([{ cents: 12000 }, { cents: 8000 }, { headcount: 42 }]);
  const res = await deskVitals(db, admin, { CRM_VITALS_ENABLED: '1' }, '2026-12-12');
  const body = res.body as { enabled: boolean; source: string; revenueCents: number; priorRevenueCents: number; headcount: number; charges: boolean };
  assert.equal(body.enabled, true);
  assert.equal(body.source, 'crm');
  assert.equal(body.revenueCents, 12000);
  assert.equal(body.priorRevenueCents, 8000);
  // Invoices only here: all of it is revenue, so the total is the same.
  assert.deepEqual((res.body as { collected: unknown }).collected, { taxCents: 0, feeCents: 0, totalCents: 12000, refundedCents: 0 });
  assert.equal(body.headcount, 42);
  assert.equal(body.charges, false);
  assert.ok(seen.some(sql => sql.includes('from invoice_lines')));
  assert.ok(seen.some(sql => sql.includes('from memberships')));
  assert.ok(seen.every(sql => !/insert|update|delete/i.test(sql)));
});

test('a login without the revenue switch still gets headcount and not revenue', async () => {
  const desk: Actor = {
    ...admin,
    role: 'staff',
    canFinance: false,
    locationIds: ['verona'],
    access: {
      revenue: false, billing: true, payroll: false, reports: false,
      pos: true, events: true, messaging: true, settings: false,
    },
  };
  const { db, seen } = pool([{ headcount: 7 }]);
  const res = await deskVitals(db, desk, { CRM_VITALS_ENABLED: '1' }, '2026-12-12');
  const body = res.body as { revenueCents: number | null; headcount: number };
  assert.equal(body.revenueCents, null);
  assert.equal((res.body as { collected: unknown }).collected, null);
  assert.equal(body.headcount, 7);
  assert.equal(seen.some(sql => sql.includes('from invoice_lines')), false);
});
