import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchStudentsPayload,
  matchBlackBelts,
  midtermEntryHash,
  parseStudentsPayload,
  planMidterms,
  studentsUrl,
  type CrmMidtermPerson,
  type MidtermNode,
} from '../src/midterm-refresh.ts';

const ADA = '00000000-0000-4000-8000-0000000000b1';
const BEN = '00000000-0000-4000-8000-0000000000b2';

function person(partial: Partial<CrmMidtermPerson> & Pick<CrmMidtermPerson, 'id' | 'firstName' | 'lastName'>): CrmMidtermPerson {
  return {
    locationId: 'waunakee',
    status: 'active',
    gymdeskId: '',
    ...partial,
  };
}

test('a split midterm and a legacy total both hash stably', () => {
  const nodes = parseStudentsPayload({
    stu_ada: {
      firstName: 'Ada',
      lastName: 'Example',
      school: 'East Madison',
      gymdesk_member_id: '42',
      bb: {
        rank: '1st',
        rankStartDate: '2024-01-15',
        classes: 12,
        stripes: { blue: 1, black: 0, silver: 0, gold: 0 },
        midterms: [
          { date: '2024-06-01', form: 3, weapons: 1, spar: 2 },
          { date: '2023-01-01', total: 8, note: 'older cycle' },
          { date: '2022-01-01', total: 6, cycle: 1 },
        ],
      },
    },
  });
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].locationId, 'eastmad');
  assert.equal(nodes[0].canonicalRankId, 'songahm.bb1');
  assert.equal(nodes[0].entries.length, 3);
  assert.equal(nodes[0].entries[0].total, 6);
  assert.equal(nodes[0].entries[0].form, 3);
  assert.equal(nodes[0].entries[1].total, 8);
  assert.equal(nodes[0].entries[1].form, null);
  assert.equal(nodes[0].entries[2].weapons, 1);
  assert.equal(nodes[0].entries[2].total, 6);
  const again = midtermEntryHash(nodes[0].sourceKey, nodes[0].entries[0]);
  assert.equal(again, nodes[0].entries[0].entryHash);
});

test('id match wins, a unique name matches, and ambiguous or unknown names stay on the review list', () => {
  const nodes = parseStudentsPayload({
    by_id: { firstName: 'Ada', lastName: 'Example', school: 'waunakee', gymdesk_member_id: '42', bb: { rank: 'red-black', midterms: [] } },
    by_name: { firstName: 'Ben', lastName: 'Sample', school: 'verona', bb: { rank: '2nd', midterms: [] } },
    two: { firstName: 'Cam', lastName: 'Sample', school: 'waunakee', bb: { rank: '3rd', midterms: [] } },
    none: { firstName: 'Dee', lastName: 'Sample', school: 'waunakee', bb: { rank: '4d', midterms: [] } },
    no_school: { firstName: 'Eve', lastName: 'Sample', bb: { rank: '1st', midterms: [] } },
  });
  const people = [
    person({ id: ADA, firstName: 'Ada', lastName: 'Other', gymdeskId: '42' }),
    person({ id: BEN, firstName: 'Ben', lastName: 'Sample', locationId: 'verona' }),
    person({ id: '00000000-0000-4000-8000-0000000000b3', firstName: 'Cam', lastName: 'Sample' }),
    person({ id: '00000000-0000-4000-8000-0000000000b4', firstName: 'Cam', lastName: 'Sample' }),
  ];
  const { links, review } = matchBlackBelts(nodes, people);
  assert.deepEqual(links.map(link => link.node.sourceKey), ['by_id', 'by_name']);
  assert.equal(links[0].memberId, ADA);
  const reasons = Object.fromEntries(review.map(row => [row.sourceKey, row.reason]));
  assert.equal(reasons.two, 'ambiguous');
  assert.equal(reasons.none, 'unmatched');
  assert.equal(reasons.no_school, 'no_school');
  assert.equal(links.some(link => link.node.sourceKey === 'two'), false);
});

test('two nodes for one member are not linked', () => {
  const nodes: MidtermNode[] = parseStudentsPayload({
    first: { gymdesk_member_id: '42', bb: { rank: '1st' } },
    second: { gymdesk_member_id: '42', bb: { rank: '1st' } },
  });
  const { links, review } = matchBlackBelts(nodes, [person({ id: ADA, firstName: 'Ada', lastName: 'Example', gymdeskId: '42' })]);
  assert.equal(links.length, 0);
  assert.equal(review.length, 2);
  assert.equal(review.every(row => row.reason === 'ambiguous'), true);
});

test('a second pull inserts only a new hash and supersedes a hash that left', () => {
  const nodes = parseStudentsPayload({
    stu_ada: {
      firstName: 'Ada', lastName: 'Example', school: 'waunakee', gymdesk_member_id: '42',
      bb: {
        rank: '1st',
        midterms: [
          { date: '2024-06-01', form: 4, weapons: 2, spar: 4 },
          { date: '2025-06-01', total: 7 },
        ],
      },
    },
  });
  const people = [person({ id: ADA, firstName: 'Ada', lastName: 'Example', gymdeskId: '42' })];
  const first = planMidterms(nodes, people, []);
  assert.equal(first.inserts.length, 2);
  assert.equal(first.supersede.length, 0);
  const kept = first.inserts[0];
  const second = planMidterms(nodes, people, [
    { sourceKey: 'stu_ada', entryHash: kept.entry.entryHash, superseded: false },
    { sourceKey: 'stu_ada', entryHash: 'a'.repeat(64), superseded: false },
  ]);
  assert.equal(second.inserts.length, 1);
  assert.equal(second.supersede.length, 1);
  assert.equal(second.supersede[0].entryHash, 'a'.repeat(64));
  const restored = planMidterms(nodes, people, [
    { sourceKey: 'stu_ada', entryHash: kept.entry.entryHash, superseded: true },
  ]);
  assert.equal(restored.restores.length, 1);
  assert.equal(restored.inserts.length, 1);
});

test('the Firebase reader accepts only the members database and only GET', async () => {
  assert.throws(() => studentsUrl('https://example.test/students.json'));
  const url = studentsUrl('https://lvlup-members-app-default-rtdb.firebaseio.com', 'tok');
  assert.equal(url.hostname, 'lvlup-members-app-default-rtdb.firebaseio.com');
  assert.equal(url.pathname, '/students.json');
  let method = '';
  let called = '';
  const payload = await fetchStudentsPayload({
    databaseUrl: 'https://lvlup-members-app-default-rtdb.firebaseio.com/students.json',
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      called = String(input);
      method = init?.method || '';
      return new Response(JSON.stringify({ stu_ada: { bb: { rank: '1st' } } }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(method, 'GET');
  assert.equal(called.includes('example.test'), false);
  assert.equal(parseStudentsPayload(payload)[0].bbRank, '1st');
});
