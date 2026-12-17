import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MIDTERM_MATCH_CONFIG, type MidtermMatchConfig } from '../src/midterm-match-config.ts';
import {
  applyMidterms,
  fetchStudentsPayload,
  matchBlackBelts,
  midtermEntryHash,
  midtermReport,
  parseStudentsPayload,
  planMidterms,
  studentsUrl,
  type CrmMidtermPerson,
  type MidtermNode,
} from '../src/midterm-refresh.ts';
import type { SqlPool } from '../src/query.ts';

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
    bad_school: { firstName: 'Fay', lastName: 'Sample', school: 'Not a school', bb: { rank: '1st', midterms: [] } },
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
  assert.equal(reasons.no_school, 'unmatched');
  assert.equal(review.find(row => row.sourceKey === 'no_school')?.locationId, 'waunakee');
  assert.equal(reasons.bad_school, 'no_school');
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
  const withCrm = planMidterms(nodes, people, [
    { sourceKey: 'stu_ada', entryHash: kept.entry.entryHash, superseded: false },
    { sourceKey: 'stu_ada', entryHash: 'b'.repeat(64), superseded: false, source: 'crm' },
    { sourceKey: 'crm-testing:00000000-0000-4000-8000-0000000000aa', entryHash: 'c'.repeat(64), superseded: false, source: 'crm' },
    { sourceKey: 'stu_ada', entryHash: 'a'.repeat(64), superseded: false },
  ]);
  assert.deepEqual(withCrm.supersede.map(row => row.entryHash), ['a'.repeat(64)]);
  const crmLeft = planMidterms(nodes, people, [
    { sourceKey: 'stu_ada', entryHash: kept.entry.entryHash, superseded: true, source: 'crm' },
  ]);
  assert.equal(crmLeft.restores.length, 0);
  assert.equal(crmLeft.supersede.length, 0);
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

const HEATHER = '00000000-0000-4000-8000-0000000000c1';
const MARIO = '00000000-0000-4000-8000-0000000000c2';
const EM = '00000000-0000-4000-8000-0000000000c3';
const ANDREW = '00000000-0000-4000-8000-0000000000c4';

test('the checked-in match list is names and schools only', () => {
  assert.equal(MIDTERM_MATCH_CONFIG.defaultSchool, 'waunakee');
  assert.deepEqual(MIDTERM_MATCH_CONFIG.schoolOverrides, [
    { name: 'Heather Lee Nilles', school: 'verona' },
    { name: 'Mario Sanchez', school: 'verona' },
  ]);
  assert.deepEqual(MIDTERM_MATCH_CONFIG.firstNameAliases, [
    { tracker: 'Emily', member: 'Em', last: 'Smith' },
    { tracker: 'Andy', member: 'Andrew', last: 'Roszkowski' },
  ]);
  const blob = JSON.stringify(MIDTERM_MATCH_CONFIG);
  assert.equal(blob.includes('@'), false);
  assert.equal(/\d{3,}/.test(blob), false);
});

test('a blank school is Waunakee, name overrides win, and first-name aliases match', () => {
  const nodes = parseStudentsPayload({
    blank: { name: 'Ada Example', bb: { rank: '1st', midterms: [] } },
    heather: { name: 'Heather Lee Nilles', bb: { rank: '1st', midterms: [] } },
    mario: { name: 'Mario Sanchez', school: 'Waunakee', bb: { rank: '2nd', midterms: [] } },
    emily: { name: 'Emily Smith', bb: { rank: '1st', midterms: [] } },
    andy: { name: 'Andy Roszkowski', school: 'Verona', bb: { rank: '3rd', midterms: [] } },
    emily_other: { name: 'Emily Smith', school: 'Verona', bb: { rank: '1st', midterms: [] } },
    both_spellings: { name: 'Andy Roszkowski', school: 'East Madison', bb: { rank: '1st', midterms: [] } },
  });
  assert.equal(nodes.find(node => node.sourceKey === 'blank')?.schoolMissing, true);
  assert.equal(nodes.find(node => node.sourceKey === 'blank')?.locationId, '');
  const people = [
    person({ id: ADA, firstName: 'Ada', lastName: 'Example' }),
    person({ id: HEATHER, firstName: 'Heather Lee', lastName: 'Nilles', locationId: 'verona' }),
    person({ id: '00000000-0000-4000-8000-0000000000c5', firstName: 'Heather Lee', lastName: 'Nilles' }),
    person({ id: MARIO, firstName: 'Mario', lastName: 'Sanchez', locationId: 'verona' }),
    person({ id: '00000000-0000-4000-8000-0000000000c6', firstName: 'Mario', lastName: 'Sanchez' }),
    person({ id: EM, firstName: 'Em', lastName: 'Smith' }),
    person({ id: ANDREW, firstName: 'Andrew', lastName: 'Roszkowski', locationId: 'verona' }),
    person({ id: '00000000-0000-4000-8000-0000000000c7', firstName: 'Em', lastName: 'Jones', locationId: 'verona' }),
    person({ id: '00000000-0000-4000-8000-0000000000c8', firstName: 'Andy', lastName: 'Roszkowski', locationId: 'eastmad' }),
    person({ id: '00000000-0000-4000-8000-0000000000c9', firstName: 'Andrew', lastName: 'Roszkowski', locationId: 'eastmad' }),
  ];
  const { links, review } = matchBlackBelts(nodes, people);
  const linked = Object.fromEntries(links.map(link => [link.node.sourceKey, link.memberId]));
  assert.equal(linked.blank, ADA);
  assert.equal(linked.heather, HEATHER);
  assert.equal(linked.mario, MARIO);
  assert.equal(linked.emily, EM);
  assert.equal(linked.andy, ANDREW);
  assert.equal(linked.emily_other, undefined);
  assert.equal(review.find(row => row.sourceKey === 'emily_other')?.reason, 'unmatched');
  assert.equal(review.find(row => row.sourceKey === 'both_spellings')?.reason, 'ambiguous');
  assert.equal(review.find(row => row.sourceKey === 'both_spellings')?.candidateCount, 2);
});

test('a passed-in match config changes the default school, the override, and the alias', () => {
  const config: MidtermMatchConfig = {
    defaultSchool: 'eastmad',
    schoolOverrides: [{ name: 'Pat Sample', school: 'deforest' }],
    firstNameAliases: [{ tracker: 'Sam', member: 'Samuel', last: 'Sample' }],
  };
  const nodes = parseStudentsPayload({
    blank: { name: 'Pat Other', bb: { rank: '1st' } },
    forced: { name: 'Pat Sample', school: 'waunakee', bb: { rank: '1st' } },
    nick: { name: 'Sam Sample', school: 'eastmad', bb: { rank: '1st' } },
  });
  const people = [
    person({ id: ADA, firstName: 'Pat', lastName: 'Other', locationId: 'eastmad' }),
    person({ id: BEN, firstName: 'Pat', lastName: 'Sample', locationId: 'deforest' }),
    person({ id: '00000000-0000-4000-8000-0000000000d1', firstName: 'Samuel', lastName: 'Sample', locationId: 'eastmad' }),
  ];
  const { links } = matchBlackBelts(nodes, people, config);
  const linked = Object.fromEntries(links.map(link => [link.node.sourceKey, link.memberId]));
  assert.equal(linked.blank, ADA);
  assert.equal(linked.forced, BEN);
  assert.equal(linked.nick, '00000000-0000-4000-8000-0000000000d1');
});

test('archived tracker nodes are skipped_archived and stay out of the review table', async () => {
  const nodes = parseStudentsPayload({
    live: { name: 'Ada Example', school: 'waunakee', bb: { rank: '1st', midterms: [] } },
    former: { name: 'Quinn Former', bb: { rank: '1st', archived: true, midterms: [] } },
    gone: {
      name: 'Zoe Example',
      school: 'verona',
      gymdesk_member_id: '99',
      bb: { rank: '2nd', archived: true, midterms: [] },
    },
    bad: { name: 'Fay Sample', school: 'Not a school', bb: { rank: '1st', midterms: [] } },
  });
  const people = [
    person({ id: ADA, firstName: 'Ada', lastName: 'Example' }),
    person({ id: BEN, firstName: 'Zoe', lastName: 'Example', locationId: 'verona', gymdeskId: '99' }),
  ];
  const plan = planMidterms(nodes, people, []);
  assert.equal(plan.linked, 1);
  assert.equal(plan.progress[0].sourceKey, 'live');
  assert.deepEqual(plan.skipped.map(row => row.sourceKey), ['former', 'gone']);
  assert.equal(plan.skipped.every(row => row.reason === 'skipped_archived'), true);
  assert.equal(plan.skipped.find(row => row.sourceKey === 'former')?.locationId, 'waunakee');
  assert.deepEqual(plan.review.map(row => row.reason), ['no_school']);
  assert.equal(plan.review.some(row => row.sourceKey === 'former' || row.sourceKey === 'gone'), false);
  assert.equal(plan.nodes, plan.linked + plan.review.length + plan.skipped.length);
  const report = midtermReport(plan, false);
  assert.equal(report.dryRun, true);
  assert.equal(report.written, false);
  assert.equal(report.skippedArchived, 2);
  assert.equal(report.reasons.skipped_archived, 2);
  assert.equal(report.unmatchedActive, 0);
  assert.equal(report.reasons.no_school, 1);
  assert.deepEqual(report.review.map(row => row.reason), ['no_school']);
  assert.deepEqual(report.skipped.map(row => row.reason), ['skipped_archived', 'skipped_archived']);

  const calls: { sql: string; params: unknown[] }[] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params: params || [] });
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const pool = {
    query: client.query,
    connect: async () => client,
  } as unknown as SqlPool;
  await applyMidterms(pool, plan);
  const reviewInserts = calls.filter(call => /insert into black_belt_link_review/i.test(call.sql));
  assert.equal(reviewInserts.length, 1);
  assert.equal(reviewInserts[0].params[1], 'no_school');
  assert.equal(calls.some(call => call.params.includes('skipped_archived')), false);
  assert.equal(calls.some(call => /superseded_at = now\(\)/i.test(call.sql) && !/source = 'firebase'/i.test(call.sql)), false);
  const cleared = calls.find(call => /update black_belt_link_review/i.test(call.sql));
  assert.ok(cleared);
  const clearedKeys = cleared?.params[0] as string[];
  assert.equal(clearedKeys.includes('live'), true);
  assert.equal(clearedKeys.includes('former'), true);
  assert.equal(clearedKeys.includes('gone'), true);
  assert.equal(clearedKeys.includes('bad'), false);
});

test('a fixture dry-run reports skipped_archived apart from the review reasons', () => {
  const nodes = parseStudentsPayload({
    bb_blank: { name: 'Ada Example', bb: { rank: '1st', midterms: [{ date: '2024-06-01', total: 8 }] } },
    bb_heather: { name: 'Heather Lee Nilles', bb: { rank: '2nd', midterms: [] } },
    bb_mario: { name: 'Mario Sanchez', school: 'Waunakee', bb: { rank: '1st', midterms: [] } },
    bb_emily: { name: 'Emily Smith', bb: { rank: '1st', midterms: [] } },
    bb_andy: { name: 'Andy Roszkowski', school: 'Verona', bb: { rank: '3rd', midterms: [] } },
    bb_former: { name: 'Quinn Former', bb: { rank: '1st', archived: true, midterms: [] } },
    bb_archived_id: { name: 'Zoe Example', gymdesk_member_id: '99', bb: { rank: '2nd', archived: true, midterms: [] } },
    bb_unmatched: { name: 'Dee Sample', bb: { rank: '1st', midterms: [] } },
    bb_bad_school: { name: 'Fay Sample', school: 'Not a school', bb: { rank: '1st', midterms: [] } },
    bb_ambiguous: { name: 'Cam Sample', school: 'waunakee', bb: { rank: '4d', midterms: [] } },
  });
  const people = [
    person({ id: ADA, firstName: 'Ada', lastName: 'Example' }),
    person({ id: HEATHER, firstName: 'Heather Lee', lastName: 'Nilles', locationId: 'verona' }),
    person({ id: '00000000-0000-4000-8000-0000000000c5', firstName: 'Heather Lee', lastName: 'Nilles' }),
    person({ id: MARIO, firstName: 'Mario', lastName: 'Sanchez', locationId: 'verona' }),
    person({ id: '00000000-0000-4000-8000-0000000000c6', firstName: 'Mario', lastName: 'Sanchez' }),
    person({ id: EM, firstName: 'Em', lastName: 'Smith' }),
    person({ id: ANDREW, firstName: 'Andrew', lastName: 'Roszkowski', locationId: 'verona' }),
    person({ id: BEN, firstName: 'Zoe', lastName: 'Example', gymdeskId: '99' }),
    person({ id: '00000000-0000-4000-8000-0000000000b3', firstName: 'Cam', lastName: 'Sample' }),
    person({ id: '00000000-0000-4000-8000-0000000000b4', firstName: 'Cam', lastName: 'Sample' }),
  ];
  const report = midtermReport(planMidterms(nodes, people, []), false);
  assert.equal(report.dryRun, true);
  assert.equal(report.linked, 5);
  assert.equal(report.inserts, 1);
  assert.deepEqual(report.reasons, {
    unmatched: 1,
    ambiguous: 1,
    no_school: 1,
    no_name: 0,
    unknown_rank: 0,
    skipped_archived: 2,
  });
  assert.deepEqual(report.skipped, [
    { sourceKey: 'bb_archived_id', reason: 'skipped_archived', locationId: 'waunakee' },
    { sourceKey: 'bb_former', reason: 'skipped_archived', locationId: 'waunakee' },
  ]);
  assert.deepEqual(report.review.map(row => row.reason), ['ambiguous', 'no_school', 'unmatched']);
});
