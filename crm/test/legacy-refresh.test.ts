import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRank } from '../src/ranks.ts';
import { resolveGymdeskBelt } from '../src/rank-refresh.ts';
import { legacyGroups } from '../src/legacy-path.ts';
import {
  fetchLegacyStudents,
  legacyStudentsUrl,
  matchLegacy,
  parseLegacyStudents,
  planLegacy,
  presentLegacyRoster,
} from '../src/legacy-refresh.ts';

const root = dirname(fileURLToPath(import.meta.url));
const ADA = '00000000-0000-4000-8000-0000000000c1';
const BEN = '00000000-0000-4000-8000-0000000000c2';

test('portal job titles and Level N resolve on the Legacy ladder', () => {
  assert.equal(resolveRank('legacy', 'Level 1 - Connector')?.rank?.canonicalId, 'legacy.l1');
  assert.equal(resolveRank('legacy', 'Level 3 - Warm-Up Leader')?.rank?.canonicalId, 'legacy.l3');
  assert.equal(resolveGymdeskBelt('legacy', 'Greeter')?.canonicalId, 'legacy.l2');
  assert.equal(resolveGymdeskBelt('legacy', 'Line Leader')?.canonicalId, 'legacy.l3');
  assert.equal(resolveGymdeskBelt('legacy', 'Level 5 - Warm-Up Leader')?.canonicalId, 'legacy.l5');
  assert.equal(resolveGymdeskBelt('legacy', 'Class Teacher')?.canonicalId, 'legacy.l9');
});

test('a finished level 9 wears the black collar and a bare record stays unassigned', () => {
  const nodes = parseLegacyStudents({
    stu_ada: {
      name: 'Ada Example',
      gymdesk_member_id: '42',
      level: 9,
      levelDates: { '9': '2026-10-01', '1': '2026-01-02' },
    },
    stu_open: { name: 'Ben Sample', school: 'verona' },
    stu_old: { name: 'Cam Sample', collarLevel: 1 },
  });
  const ada = nodes.find(node => node.sourceKey === 'stu_ada');
  const open = nodes.find(node => node.sourceKey === 'stu_open');
  const old = nodes.find(node => node.sourceKey === 'stu_old');
  assert.equal(ada?.collarKey, 'black');
  assert.equal(ada?.locationId, 'waunakee');
  assert.equal(ada?.levelDates['1'], '2026-01-02');
  assert.equal(open?.level, null);
  assert.equal(open?.collarKey, null);
  assert.equal(open?.locationId, 'verona');
  assert.equal(old?.level, null);
  assert.equal(old?.collarKey, 'rb');
});

test('id match wins, a unique name matches, and two nodes for one member are not linked', () => {
  const nodes = parseLegacyStudents({
    by_id: { name: 'Ada Example', gymdesk_member_id: '42', level: 2 },
    by_name: { name: 'Ben Sample', school: 'verona', level: 4 },
    twin_a: { name: 'Cam Sample', level: 1 },
    twin_b: { name: 'Cam Sample', level: 1 },
  });
  const people = [
    { id: ADA, firstName: 'Ada', lastName: 'Other', locationId: 'waunakee', status: 'active', gymdeskId: '42' },
    { id: BEN, firstName: 'Ben', lastName: 'Sample', locationId: 'verona', status: 'active', gymdeskId: '' },
    { id: '00000000-0000-4000-8000-0000000000c3', firstName: 'Cam', lastName: 'Sample', locationId: 'waunakee', status: 'active', gymdeskId: '' },
    { id: '00000000-0000-4000-8000-0000000000c4', firstName: 'Cam', lastName: 'Sample', locationId: 'waunakee', status: 'active', gymdeskId: '' },
  ];
  const { links, review } = matchLegacy(nodes, people);
  assert.deepEqual(links.map(link => link.node.sourceKey), ['by_id', 'by_name']);
  assert.equal(review.filter(row => row.reason === 'ambiguous').length, 2);
  const plan = planLegacy(nodes, people);
  assert.equal(plan.progress.length, 2);
  assert.equal(plan.review.length, 2);
});

test('the roster groups level 9 first and black collar first, with Unassigned', () => {
  const body = presentLegacyRoster([
    { id: ADA, name: 'Ada Example', school: 'waunakee', status: 'active', level: 9, collarKey: 'black' },
    { id: BEN, name: 'Ben Sample', school: 'verona', status: 'active', level: 1, collarKey: 'red' },
    { id: '00000000-0000-4000-8000-0000000000c3', name: 'Cam Sample', school: 'waunakee', status: 'active', level: null, collarKey: null },
  ], 'all');
  assert.equal(body.levels[0].level, 9);
  assert.equal(body.levels[0].count, 1);
  assert.equal(body.levels[body.levels.length - 1].job, 'Unassigned');
  assert.equal(body.levels[body.levels.length - 1].count, 1);
  assert.equal(body.collars[0].name, 'Black Collar');
  assert.equal(body.collars[1].name, 'Black/Red/Black Collar');
  assert.equal(body.collars[2].name, 'Red/Black Collar');
  assert.equal(body.collars[3].name, 'Red Collar');
  assert.equal(body.collars[body.collars.length - 1].name, 'Unassigned');
  assert.equal(presentLegacyRoster([
    { id: BEN, name: 'Ben Sample', school: 'verona', status: 'active', level: 1, collarKey: 'red' },
  ], 'waunakee').levels[8].count, 0);
  const grouped = legacyGroups([{ level: 9, collarKey: 'black' }]);
  assert.equal(grouped.collars[0].rows.length, 1);
});

test('the Legacy reader accepts only the members database and only GET', async () => {
  assert.throws(() => legacyStudentsUrl('https://example.test/legacy/students.json'));
  const url = legacyStudentsUrl('https://lvlup-members-app-default-rtdb.firebaseio.com');
  assert.equal(url.pathname, '/legacy/students.json');
  let method = '';
  const payload = await fetchLegacyStudents({
    databaseUrl: 'https://lvlup-members-app-default-rtdb.firebaseio.com',
    fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
      method = init?.method || '';
      return new Response(JSON.stringify({ stu_ada: { name: 'Ada Example', level: 1 } }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(method, 'GET');
  assert.equal(parseLegacyStudents(payload)[0].level, 1);
  const sql = readFileSync(join(root, '../migrations/143_legacy_progress.sql'), 'utf8');
  assert.match(sql, /legacy_progress/);
  assert.match(sql, /legacy_link_review/);
  assert.equal(/\bdelete\s+from\b/i.test(sql), false);
});
