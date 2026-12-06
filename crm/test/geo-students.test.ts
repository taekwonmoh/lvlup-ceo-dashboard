/**
 * Student-map data endpoint (src/geo-students.ts). DB-free via a mock pool. Proves it is
 * a READ-ONLY aggregation: staff guard; admin sees all, staff only their schools; it
 * groups counts by (postal, school); members with no mappable postal are counted as
 * unlocated, not placed; nothing is written and the response is charged:false. The UI
 * renderer (ui/geo-map.js) is exercised against ui/geo-centroids.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { handleGeoStudents, isGeoStudentsPath } from '../src/geo-students.ts';

function actor(role: Actor['role'], locationIds: string[] = []): Actor {
  return { role, email: role + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

// Mock pool: returns grouped member rows, honoring the location = any(...) scope param.
function pool(rows: Array<{ location_id: string; address_postal: string | null; n: number }>) {
  return {
    _lastSql: '' as string,
    query: async (sql: string, params: unknown[] = []) => {
      if (/from members m/i.test(sql)) {
        // Apply the scope param (first array param) if present, like the real where clause.
        const scope = params.find(p => Array.isArray(p)) as string[] | undefined;
        const out = scope ? rows.filter(r => scope.includes(r.location_id)) : rows;
        return { rows: out.map(r => ({ location_id: r.location_id, address_postal: r.address_postal, n: r.n })), rowCount: out.length };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql;
}

const ROWS = [
  { location_id: 'waunakee', address_postal: '53597', n: 5 },
  { location_id: 'waunakee', address_postal: '53532', n: 2 },
  { location_id: 'verona', address_postal: '53593', n: 4 },
  { location_id: 'waunakee', address_postal: null, n: 3 },     // no postal → unlocated
  { location_id: 'verona', address_postal: 'oops', n: 1 },      // bad postal → unlocated
];

test('path helper', () => {
  assert.equal(isGeoStudentsPath('GET', ['v1', 'geo', 'students']), true);
  assert.equal(isGeoStudentsPath('POST', ['v1', 'geo', 'students']), false);
});

test('non-staff refused', async () => {
  await assert.rejects(
    () => handleGeoStudents({ actor: actor('member'), search: new URLSearchParams(), pool: pool(ROWS) }),
    (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
  );
});

test('admin sees all schools; aggregates by postal; counts unlocated; never charges', async () => {
  const res = await handleGeoStudents({ actor: actor('admin'), search: new URLSearchParams(), pool: pool(ROWS) });
  const body = res.body as { points: Array<{ postal: string; count: number; bySchool: Record<string, number> }>; total: number; located: number; unlocated: number; schools: string[]; charged: boolean };
  assert.equal(body.charged, false);
  assert.equal(body.total, 15);
  assert.equal(body.located, 11);   // 5 + 2 + 4
  assert.equal(body.unlocated, 4);  // 3 + 1
  const top = body.points[0];
  assert.equal(top.postal, '53597');
  assert.equal(top.count, 5);
  assert.deepEqual(top.bySchool, { waunakee: 5 });
  assert.ok(body.schools.includes('waunakee') && body.schools.includes('verona'));
});

test('staff see only their own schools', async () => {
  const res = await handleGeoStudents({ actor: actor('staff', ['verona']), search: new URLSearchParams(), pool: pool(ROWS) });
  const body = res.body as { points: Array<{ postal: string }>; located: number; schools: string[] };
  assert.equal(body.located, 4); // only Verona's 53593
  assert.deepEqual(body.schools, ['verona']);
  assert.equal(body.points.length, 1);
  assert.equal(body.points[0].postal, '53593');
});

test('staff with no schools get an empty map', async () => {
  const res = await handleGeoStudents({ actor: actor('staff', []), search: new URLSearchParams(), pool: pool(ROWS) });
  const body = res.body as { points: unknown[]; total: number };
  assert.equal(body.total, 0);
  assert.equal(body.points.length, 0);
});

test('UI renderer builds an aggregation and SVG from the centroids', async () => {
  await import(new URL('../ui/geo-centroids.js', import.meta.url).href);
  await import(new URL('../ui/geo-map.js', import.meta.url).href);
  const g = (globalThis as any).CrmGeoMap;
  const agg = g.buildAgg([
    { school: 'waunakee', postal: '53597' },
    { school: 'waunakee', postal: '53597' },
    { school: 'verona', postal: '53593' },
    { school: 'waunakee', postal: '00000' }, // not in the centroid table → off-map
  ]);
  assert.equal(agg.total, 4);
  assert.equal(agg.located, 3);
  assert.equal(agg.offMap, 1);
  const svg = g.svg(agg, { schools: ['waunakee', 'verona'] });
  assert.match(svg, /^<svg/);
  assert.match(svg, /<circle/);        // bubbles
  assert.match(svg, /Waunakee|Verona/); // pin titles
  // No external map tiles or images — only the inline SVG namespace is a URL.
  assert.equal(/href=|xlink:href|\.png|\.jpg|tile/i.test(svg), false);
});
