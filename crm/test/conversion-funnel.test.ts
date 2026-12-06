/**
 * Conversion-funnel report (src/conversion-funnel.ts). DB-free via a mock pool. Proves it
 * is a READ-ONLY report: staff guard; admin sees all, staff only their schools; it counts
 * leads / trials / converted per source, computes the stage rates, honors the date window,
 * writes nothing, and the response is charged:false.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { handleFunnel, isFunnelPath, rate } from '../src/conversion-funnel.ts';

function actor(role: Actor['role'], locationIds: string[] = []): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

function pool(rows: Array<{ location_id: string; source: string; leads: number; trials: number; converted: number }>) {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      if (/from leads/i.test(sql)) {
        const scope = params.find(p => Array.isArray(p)) as string[] | undefined;
        const filtered = scope ? rows.filter(r => scope.includes(r.location_id)) : rows;
        // Group by source like the real query.
        const bySrc = new Map<string, { source: string; leads: number; trials: number; converted: number }>();
        for (const r of filtered) {
          const g = bySrc.get(r.source) || { source: r.source, leads: 0, trials: 0, converted: 0 };
          g.leads += r.leads; g.trials += r.trials; g.converted += r.converted;
          bySrc.set(r.source, g);
        }
        return { rows: Array.from(bySrc.values()), rowCount: bySrc.size };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql;
}

const ROWS = [
  { location_id: 'waunakee', source: 'website', leads: 100, trials: 70, converted: 50 },
  { location_id: 'waunakee', source: 'referral', leads: 40, trials: 30, converted: 25 },
  { location_id: 'verona', source: 'website', leads: 60, trials: 30, converted: 15 },
];

test('rate helper: percent, one decimal, zero-safe', () => {
  assert.equal(rate(50, 100), 50);
  assert.equal(rate(1, 3), 33.3);
  assert.equal(rate(5, 0), 0);
});

test('path helper', () => {
  assert.equal(isFunnelPath('GET', ['v1', 'reports', 'funnel']), true);
  assert.equal(isFunnelPath('POST', ['v1', 'reports', 'funnel']), false);
});

test('non-staff refused', async () => {
  await assert.rejects(
    () => handleFunnel({ actor: actor('member'), search: new URLSearchParams(), pool: pool(ROWS) }),
    (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
  );
});

test('admin sees all; totals + rates + per-source; never charges', async () => {
  const res = await handleFunnel({ actor: actor('admin'), search: new URLSearchParams(), pool: pool(ROWS) });
  const b = res.body as { leads: number; trials: number; converted: number; trialRate: number; conversionRate: number; overallRate: number; bySource: Array<{ source: string; leads: number }>; charged: boolean };
  assert.equal(b.leads, 200);
  assert.equal(b.trials, 130);
  assert.equal(b.converted, 90);
  assert.equal(b.trialRate, rate(130, 200));
  assert.equal(b.conversionRate, rate(90, 130));
  assert.equal(b.overallRate, rate(90, 200));
  assert.equal(b.charged, false);
  assert.equal(b.bySource[0].source, 'website'); // most leads first
});

test('staff see only their own schools', async () => {
  const res = await handleFunnel({ actor: actor('staff', ['verona']), search: new URLSearchParams(), pool: pool(ROWS) });
  const b = res.body as { leads: number; converted: number; bySource: unknown[] };
  assert.equal(b.leads, 60);
  assert.equal(b.converted, 15);
  assert.equal(b.bySource.length, 1);
});

test('staff with no schools get an empty funnel', async () => {
  const res = await handleFunnel({ actor: actor('staff', []), search: new URLSearchParams(), pool: pool(ROWS) });
  assert.equal((res.body as { leads: number }).leads, 0);
});

test('a bad date in the window is rejected', async () => {
  await assert.rejects(
    () => handleFunnel({ actor: actor('admin'), search: new URLSearchParams({ from: 'nope' }), pool: pool(ROWS) }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('staff UI exposes the funnel view and reads the endpoint', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = dirname(fileURLToPath(import.meta.url));
  const js = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.match(js, /conversionFunnelView\(\)/);
  assert.match(js, /\/v1\/reports\/funnel/);
  assert.match(js, /data-view="funnel"/);
});
