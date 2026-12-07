/**
 * Public enrollment plan read (src/public-enroll.ts) for the join pages. DB-free via a mock
 * pool. Proves: the path helper; a bad/missing school is refused; it returns the active-plan
 * catalog (reusing conversion-enroll.listPlans) scoped to the school; and it never charges or
 * writes. It does NOT define prices — it reflects whatever rows the catalog holds.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import { handlePublicEnrollPlans, isPublicEnrollPlansPath } from '../src/public-enroll.ts';

function search(q: Record<string, string>) { return new URLSearchParams(q); }

/** Mock pool: the plans/locations join returns two active plans for the school. */
function pool(rows: Array<Record<string, unknown>>) {
  return {
    query: async (sql: string) => {
      if (/from plans p\s+join locations l/i.test(sql)) return { rows, rowCount: rows.length };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as SqlPool;
}

const PLAN_ROWS = [
  { id: 'p1', location_id: 'waunakee', name: 'FLEX — Unlimited', program: 'taekwondo', amount_cents: 21900, interval: 'every_4_weeks', brand: 'lvlup' },
  { id: 'p2', location_id: 'waunakee', name: 'Mini Tigers', program: 'mini_tiger', amount_cents: 11900, interval: 'monthly', brand: 'lvlup' },
];

test('path helper', () => {
  assert.equal(isPublicEnrollPlansPath('GET', ['v1', 'public', 'enroll', 'plans']), true);
  assert.equal(isPublicEnrollPlansPath('POST', ['v1', 'public', 'enroll', 'plans']), false);
  assert.equal(isPublicEnrollPlansPath('GET', ['v1', 'public', 'enroll']), false);
});

test('a missing or unknown school is refused', async () => {
  await assert.rejects(
    () => handlePublicEnrollPlans({ search: search({}), pool: pool([]) }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
  await assert.rejects(
    () => handlePublicEnrollPlans({ search: search({ school: 'nowhere' }), pool: pool([]) }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
});

test('returns the active-plan catalog for the school, and never charges', async () => {
  const res = await handlePublicEnrollPlans({ search: search({ school: 'waunakee' }), pool: pool(PLAN_ROWS) });
  const body = res.body as { school: string; plans: Array<{ name: string }>; terms: unknown[]; charged: boolean };
  assert.equal(res.status, 200);
  assert.equal(body.school, 'waunakee');
  assert.equal(body.plans.length, 2);
  assert.ok(Array.isArray(body.terms));
  assert.equal(body.charged, false);
});

test('an empty catalog is a clean empty list (page shows no plans), not an error', async () => {
  const res = await handlePublicEnrollPlans({ search: search({ school: 'deforest' }), pool: pool([]) });
  const body = res.body as { plans: unknown[]; charged: boolean };
  assert.deepEqual(body.plans, []);
  assert.equal(body.charged, false);
});
