/**
 * Rank-advancement events, tournament credits, the color-belt cycle reset,
 * and the private-lesson class credit. DB-free. No network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CYCLES } from '../src/cycles.ts';
import { DEGREE_REQUIREMENTS } from '../src/ranks.ts';
import { nextBelt } from '../src/journey.ts';
import { handleRankEvents, rankEventApplyEnabled } from '../src/rank-events.ts';
import { normalizeAdminEvent } from '../src/events-admin.ts';
import type { SqlPool } from '../src/query.ts';
import type { Actor } from '../src/auth.ts';
import { CrmError } from '../src/errors.ts';

await import('../ui/rank-events.js');
await import('../ui/class-scheduler.js');

type Engine = typeof globalThis & {
  CrmRankEvents: {
    nextCanonical: (id: string) => string | null;
    resetsOnTestingCycle: (id: string) => boolean;
    isDegreeBlackBelt: (id: string) => boolean;
    countsTournamentCredit: (id: string) => boolean;
    applyEvent: (input: Record<string, unknown>) => {
      ranks: Array<Record<string, string>>;
      tournaments: Array<Record<string, unknown>>;
      results: Array<{ memberId: string; rank: { reason: string; application: { toCanonicalId: string; progressSince: string } | null }; tournament: { reason: string; credit: Record<string, unknown> | null }; visitsKept: number }>;
    };
    promotionCredits: (visits: unknown[], options: Record<string, unknown>) => { credits: number; kept: number };
    effectiveProgressSince: (input: Record<string, unknown>) => { since: string | null; cycleApplied: boolean; reason: string };
    curriculumCycles: () => Array<{ cycleNo: number; theme: string; startOn: string; testOn: string }>;
    testingCycleSchedule: () => {
      statedPerYear: number;
      confirmed: boolean;
      confirmedStarts: string[];
      testingCycles: Array<{ cycleNo: number; label: string; startOn: string; testFriday: string; testSaturday: string }>;
      nextCycleStartOn: string;
      curriculumPerYear: number;
      curriculum: Array<{ cycleNo: number; theme: string; startOn: string; testOn: string }>;
      curriculumCycle6TestOn: string;
      participationCycle6TestOn: string;
    };
    cycleCardHtml: (esc: (value: string) => string) => string;
    privateLessonClasses: (setting: unknown) => { ok: boolean; value: number; placeholder: boolean };
    requirementFor: (id: string) => { tournaments: string[]; notes: string | null } | null;
    blackBeltEligibility: (input: Record<string, unknown>) => {
      eligible: boolean;
      points: number;
      priorPoints?: number;
      pointsTarget: number | null;
      missing: string[];
      status?: string;
      grandfathered?: boolean;
    };
    midtermScore: (row: Record<string, unknown>) => number;
    midtermPoints: (rows: Array<Record<string, unknown>>) => number;
    sampleBlackBeltProgress: (id: string) => { midterms: Array<Record<string, unknown>> };
    sortBlackBelts: (rows: Array<{ id: string; first: string; last: string; points: number }>, mode: string) => Array<{ id: string; points: number }>;
    canonicalForPerson: (person: Record<string, unknown>) => string | null;
  };
  CrmScheduler: {
    progressFor: (person: Record<string, unknown>, asOf: string) => { credits: number; belt: string; cycleResetOn: string | null };
  };
};

const api = (globalThis as Engine).CrmRankEvents;
const scheduler = (globalThis as Engine).CrmScheduler;

const staff: Actor = {
  role: 'staff', email: 'lead@example.com', locationIds: ['waunakee'], familyIds: [],
  memberId: null, canFinance: false, exp: 9999999999,
};
const guardian: Actor = {
  role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: ['fam1'],
  memberId: null, canFinance: false, exp: 9999999999,
};

const EVENT = '00000000-0000-4000-8000-0000000000e1';
const RILEY = '00000000-0000-4000-8000-0000000000a1';
const SKYLER = '00000000-0000-4000-8000-0000000000a2';

function visits() {
  return [
    { id: 'h1', date: '2026-06-01', weight: 1, status: 'present', program: 'songahm', membershipStartedOn: '2024-09-03', kind: 'class' },
    { id: 'h2', date: '2026-09-01', weight: 1, status: 'present', program: 'songahm', membershipStartedOn: '2024-09-03', kind: 'class' },
    { id: 'h3', date: '2026-12-20', weight: 1, status: 'present', program: 'songahm', membershipStartedOn: '2024-09-03', kind: 'class' },
    { id: 'p1', date: '2026-12-22', weight: 1, status: 'present', program: 'songahm', membershipStartedOn: '2024-09-03', kind: 'private' },
  ];
}

function student(extra: Record<string, unknown> = {}) {
  return {
    memberId: 'riley',
    canonicalId: 'songahm.yellow',
    rankStartedOn: '2025-06-16',
    attendance: 'attended',
    testingStatus: null,
    visits: visits(),
    ...extra,
  };
}

test('every ladder step matches nextBelt in ranks.ts', () => {
  const ids = ['mini_tiger', 'tiger', 'songahm'].flatMap(program => {
    const start = program === 'mini_tiger' ? 'mini_tiger.white' : program === 'tiger' ? 'tiger.white' : 'songahm.white';
    const out = [start];
    let cursor: string | null = start;
    while (cursor) {
      const next = api.nextCanonical(cursor);
      if (!next) break;
      out.push(next);
      cursor = next;
    }
    return out;
  });
  for (const id of ids) {
    const belt = nextBelt(id);
    assert.equal(api.nextCanonical(id), belt ? belt.rank.canonicalId : null, id);
  }
  assert.equal(api.nextCanonical('songahm.yellow'), 'songahm.camo_recommended');
  assert.equal(api.nextCanonical('mini_tiger.baron'), 'tiger.white');
  assert.equal(api.nextCanonical('tiger.baron'), 'songahm.white');
  assert.equal(api.nextCanonical('songahm.bb9'), null);
});

test('competition labels match DEGREE_REQUIREMENTS and add no new counts', () => {
  for (const row of DEGREE_REQUIREMENTS) {
    const got = api.requirementFor(row.canonicalId);
    assert.ok(got, row.canonicalId);
    assert.deepEqual(got.tournaments, row.tournaments);
    assert.equal(got.notes, row.notes);
  }
});

test('curriculum dates match cycles.ts and cycle 6 is kept', () => {
  const got = api.curriculumCycles();
  assert.equal(got.length, CYCLES.length);
  got.forEach((row, i) => {
    assert.equal(row.cycleNo, CYCLES[i].cycleNo);
    assert.equal(row.theme, CYCLES[i].theme);
    assert.equal(row.startOn, CYCLES[i].startOn);
    assert.equal(row.testOn, CYCLES[i].testOn);
  });
  const schedule = api.testingCycleSchedule();
  assert.equal(schedule.statedPerYear, 5);
  assert.equal(schedule.confirmed, true);
  assert.equal(schedule.curriculumPerYear, 6);
  assert.equal(schedule.curriculumCycle6TestOn, '2026-12-12');
  assert.equal(schedule.participationCycle6TestOn, '2026-12-14');
  assert.ok(schedule.curriculum.some(row => row.cycleNo === 6 && row.theme === 'Honesty' && row.testOn === '2026-12-12'));
  assert.ok(CYCLES.some(row => row.cycleNo === 6 && row.theme === 'Honesty' && row.startOn === '2026-10-19' && row.testOn === '2026-12-12'));
  assert.ok(CYCLES.some(row => row.cycleNo === 1 && row.theme === 'Discipline' && row.startOn === '2026-12-14'));
  for (const theme of ['Discipline', 'Belief', 'Communication', 'Respect', 'Self-Esteem', 'Honesty']) {
    assert.ok(CYCLES.some(row => row.theme === theme), theme);
  }
  assert.deepEqual(schedule.testingCycles.map(row => row.label), ['1/5', '2/5', '3/5', '4/5', '5/5']);
  assert.deepEqual(schedule.testingCycles.map(row => [row.startOn, row.testFriday, row.testSaturday]), [
    ['2026-12-21', '2027-03-12', '2027-03-13'],
    ['2027-03-15', '2027-05-21', '2027-05-22'],
    ['2027-05-24', '2027-07-30', '2027-07-31'],
    ['2027-08-02', '2027-10-08', '2027-10-09'],
    ['2027-10-11', '2027-12-17', '2027-12-18'],
  ]);
  assert.equal(schedule.nextCycleStartOn, '2027-12-20');
  assert.deepEqual(schedule.confirmedStarts, [
    '2026-12-21', '2027-03-15', '2027-05-24', '2027-08-02', '2027-10-11', '2027-12-20',
  ]);
  assert.equal(schedule.confirmedStarts.includes('2026-12-14'), false);
  const card = api.cycleCardHtml(value => String(value));
  assert.equal((card.match(/data-cycle="/g) || []).length, 5);
  assert.match(card, /1\/5/);
  assert.match(card, /5\/5/);
  assert.match(card, /Monday, December 21, 2026/);
  assert.match(card, /Friday-Saturday, March 12-13, 2027/);
  assert.match(card, /Monday, December 20, 2027/);
  assert.equal(card.includes('not confirmed'), false);
  // The life-skill theme is folded into each testing cycle, not a separate card.
  assert.match(card, /Discipline/); // cycle 1/5
  assert.match(card, /Self-Esteem/); // cycle 5/5
  assert.match(card, /Honesty/); // the next cycle after 5/5
  assert.equal(card.includes('Curriculum calendar'), false);
  assert.equal(card.includes('data-curriculum="'), false);
  assert.equal(card.includes('2026-12-14'), false);
  assert.equal(card.includes('Riley'), false);
  assert.equal(card.includes('@'), false);
});

test('an attended student ranks up one step and the promotion counter restarts', () => {
  const history = visits();
  const applied = api.applyEvent({
    event: { id: 'belt-test', date: '2026-12-12', rankAdvancement: true, tournament: false },
    students: [student({ visits: history })],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(applied.results[0].rank.reason, 'advanced');
  assert.equal(applied.results[0].rank.application?.toCanonicalId, 'songahm.camo_recommended');
  assert.equal(applied.results[0].rank.application?.progressSince, '2026-12-12');
  assert.equal(applied.results[0].visitsKept, history.length);
  assert.equal(history.length, 4, 'check-in rows are not deleted');
  const before = api.promotionCredits(history, { program: 'songahm', progressSince: null, privateLessonClasses: 1 });
  const after = api.promotionCredits(history, { program: 'songahm', progressSince: '2026-12-12', privateLessonClasses: 1 });
  assert.equal(before.kept, after.kept);
  assert.ok(before.credits > after.credits);
  assert.equal(after.credits, 2);
  assert.equal(applied.results[0].tournament.reason, 'not_tournament');
});

test('a registered student who did not attend is not ranked up', () => {
  const applied = api.applyEvent({
    event: { id: 'belt-test', date: '2026-12-12', rankAdvancement: true, tournament: false },
    students: [student({ attendance: 'registered', testingStatus: null })],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(applied.results[0].rank.reason, 'not_attended');
  assert.equal(applied.ranks.length, 0);
  assert.equal(applied.results[0].visitsKept, 4);
});

test('a belt-test fail or no-show is not promoted; a pass is', () => {
  const failed = api.applyEvent({
    event: { id: 'belt-test', date: '2026-12-12', rankAdvancement: true, tournament: false },
    students: [student({ attendance: 'attended', testingStatus: 'not_passed' })],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(failed.results[0].rank.reason, 'not_attended');
  const missed = api.applyEvent({
    event: { id: 'belt-test', date: '2026-12-12', rankAdvancement: true, tournament: false },
    students: [student({ attendance: 'registered', testingStatus: 'no_show' })],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(missed.results[0].rank.reason, 'not_attended');
  const passed = api.applyEvent({
    event: { id: 'belt-test', date: '2026-12-12', rankAdvancement: true, tournament: false },
    students: [student({ attendance: 'registered', testingStatus: 'passed' })],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(passed.results[0].rank.reason, 'advanced');
});

test('running the same rank advancement twice does not rank the student up twice', () => {
  const first = api.applyEvent({
    event: { id: 'belt-test', date: '2026-12-12', rankAdvancement: true, tournament: false },
    students: [student()],
    prior: { ranks: [], tournaments: [] },
  });
  const second = api.applyEvent({
    event: { id: 'belt-test', date: '2026-12-12', rankAdvancement: true, tournament: false },
    students: [student({ canonicalId: 'songahm.camo_recommended', rankStartedOn: '2026-12-12' })],
    prior: { ranks: first.ranks, tournaments: [] },
  });
  assert.equal(first.ranks.length, 1);
  assert.equal(second.results[0].rank.reason, 'already_applied');
  assert.equal(second.ranks.length, 1);
  assert.equal(second.ranks[0].toCanonicalId, 'songahm.camo_recommended');
});

test('a tournament credit does not rank up or reset attendance, and does not double-count', () => {
  const history = visits();
  const first = api.applyEvent({
    event: { id: 'invite', date: '2026-11-14', rankAdvancement: false, tournament: true },
    students: [student({
      memberId: 'skyler',
      canonicalId: 'songahm.bb1',
      rankStartedOn: '2026-01-15',
      attendance: 'checked_in',
      visits: history,
    })],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(first.ranks.length, 0);
  assert.equal(first.results[0].tournament.reason, 'recorded');
  assert.equal(first.tournaments[0].counted, true);
  assert.equal(first.tournaments[0].matchedRequirement, null);
  assert.equal(first.tournaments[0].classSet, false);
  assert.match(String(first.tournaments[0].note), /not matched/);
  const credits = api.promotionCredits(history, { program: 'songahm', progressSince: null, privateLessonClasses: 1 });
  assert.equal(credits.credits, 4);
  const second = api.applyEvent({
    event: { id: 'invite', date: '2026-11-14', rankAdvancement: false, tournament: true },
    students: [student({ memberId: 'skyler', canonicalId: 'songahm.bb1', rankStartedOn: '2026-01-15', attendance: 'checked_in' })],
    prior: { ranks: [], tournaments: first.tournaments },
  });
  assert.equal(second.results[0].tournament.reason, 'already_recorded');
  assert.equal(second.tournaments.length, 1);
});

test('a booked black belt and a tournament before rank start do not count', () => {
  const booked = api.applyEvent({
    event: { id: 'invite', date: '2026-11-14', rankAdvancement: false, tournament: true },
    students: [student({ memberId: 'skyler', canonicalId: 'songahm.bb1', rankStartedOn: '2026-01-15', attendance: 'booked' })],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(booked.tournaments.length, 0);
  const early = api.applyEvent({
    event: { id: 'invite', date: '2025-12-01', rankAdvancement: false, tournament: true },
    students: [student({ memberId: 'skyler', canonicalId: 'songahm.bb1', rankStartedOn: '2026-01-15', attendance: 'attended' })],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(early.tournaments.length, 1);
  assert.equal(early.tournaments[0].counted, false);
  assert.equal(early.results[0].tournament.reason, 'before_rank_start');
  const color = api.applyEvent({
    event: { id: 'invite', date: '2026-11-14', rankAdvancement: false, tournament: true },
    students: [student({ attendance: 'attended' })],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(color.results[0].tournament.reason, 'not_black_belt');
  assert.equal(color.ranks.length, 0);
});

test('both toggles can be on without one replacing the other', () => {
  const applied = api.applyEvent({
    event: { id: 'both', date: '2026-12-12', rankAdvancement: true, tournament: true },
    students: [
      student(),
      student({ memberId: 'skyler', canonicalId: 'songahm.bb1', rankStartedOn: '2026-01-15', attendance: 'attended' }),
    ],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(applied.ranks.length, 1);
  assert.equal(applied.ranks[0].memberId, 'riley');
  assert.equal(applied.ranks[0].toCanonicalId, 'songahm.camo_recommended');
  const skyler = applied.results.find(row => row.memberId === 'skyler');
  assert.equal(skyler?.rank.reason, 'not_eligible');
  assert.equal(skyler?.rank.application, null);
  assert.equal(applied.tournaments.length, 1);
  assert.equal(applied.tournaments[0].memberId, 'skyler');
});

test('a black belt who attended a rank-advancement event stays put until the members requirements are met', () => {
  const blocked = api.blackBeltEligibility({
    canonicalId: 'songahm.bb1',
    asOf: '2026-12-04',
    rankStartedOn: '2026-01-15',
    progress: { midterms: [{ date: '2025-10-18', total: 8, note: 'Older total-only row' }], tournaments: [] },
  });
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.points, 0);
  assert.equal(blocked.priorPoints, 8);
  assert.equal(blocked.pointsTarget, 36);
  assert.ok(blocked.missing.some(line => line.includes('36 midterm')));
  const event = api.applyEvent({
    event: { id: 'test-day', date: '2026-12-04', rankAdvancement: true, tournament: false },
    students: [student({
      memberId: 'skyler',
      canonicalId: 'songahm.bb1',
      rankStartedOn: '2026-01-15',
      attendance: 'attended',
      blackBelt: { midterms: [{ date: '2025-10-18', total: 8 }], tournaments: [] },
    })],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(event.ranks.length, 0);
  assert.equal(event.results[0].rank.reason, 'not_eligible');
});

test('midterm scores add up, legacy weapons key counts, and points carry forward', () => {
  assert.equal(api.midtermScore({ form: 4, weapons: 2, spar: 4 }), 10);
  assert.equal(api.midtermScore({ form: 3, cycle: 1, spar: 2 }), 6);
  assert.equal(api.midtermScore({ date: '2024-01-01', total: 7, note: 'older' }), 7);
  assert.equal(api.midtermPoints([
    { total: 8 },
    { form: 4, weapons: 1, spar: 3 },
  ]), 16);
  const ready = api.blackBeltEligibility({
    canonicalId: 'songahm.bb1',
    asOf: '2026-12-04',
    rankStartedOn: '2024-01-15',
    progress: {
      midterms: [{ total: 20 }, { form: 4, weapons: 2, spar: 4 }, { form: 2, cycle: 2, spar: 4 }],
      tournaments: [
        { date: '2025-03-01', req: 'tourB', division: 'champion', name: 'Regional' },
        { date: '2025-06-01', req: 'tourC', division: 'champion', name: 'In school' },
        { date: '2023-01-01', req: 'tourB', division: 'champion', name: 'Before rank' },
        { date: '2025-04-01', req: 'tourC', division: 'recreational', name: 'Rec' },
      ],
    },
  });
  assert.equal(ready.points, 38);
  assert.equal(ready.eligible, true);
  const promoted = api.applyEvent({
    event: { id: 'ready-test', date: '2026-12-04', rankAdvancement: true, tournament: false },
    students: [student({
      memberId: 'skyler',
      canonicalId: 'songahm.bb1',
      rankStartedOn: '2024-01-15',
      attendance: 'attended',
      blackBelt: {
        midterms: [{ total: 36 }],
        tournaments: [
          { date: '2025-03-01', req: 'tourB', division: 'champion' },
          { date: '2025-06-01', req: 'tourC', division: 'champion' },
        ],
      },
    })],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(promoted.results[0].rank.reason, 'advanced');
  assert.equal(promoted.ranks[0].toCanonicalId, 'songahm.bb2');
});

test('staff can sort sample black belts by running midterm points', () => {
  const rows = ['skyler', 'devon', 'sloane'].map(id => {
    const progress = api.sampleBlackBeltProgress(id);
    return {
      id,
      first: id === 'skyler' ? 'Skyler' : id === 'devon' ? 'Devon' : 'Sloane',
      last: 'Sample',
      points: api.midtermPoints(progress.midterms),
    };
  });
  assert.deepEqual(rows.map(row => [row.id, row.points]), [
    ['skyler', 8],
    ['devon', 12],
    ['sloane', 36],
  ]);
  assert.deepEqual(api.sortBlackBelts(rows, 'name').map(row => row.id), ['devon', 'skyler', 'sloane']);
  assert.deepEqual(api.sortBlackBelts(rows, 'points-desc').map(row => row.id), ['sloane', 'devon', 'skyler']);
  assert.deepEqual(api.sortBlackBelts(rows, 'points-asc').map(row => row.id), ['skyler', 'devon', 'sloane']);
});

test('a recreational tournament does not satisfy a Champion requirement', () => {
  const credit = api.applyEvent({
    event: { id: 'rec', date: '2026-11-14', rankAdvancement: false, tournament: true },
    students: [student({
      memberId: 'skyler',
      canonicalId: 'songahm.bb1',
      rankStartedOn: '2026-01-15',
      attendance: 'checked_in',
      tournamentReq: 'tourB',
      tournamentDivision: 'recreational',
    })],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(credit.results[0].rank.reason, 'not_rank_event');
  assert.equal(credit.tournaments[0].counted, false);
  assert.equal(credit.tournaments[0].matchedRequirement, null);
  assert.match(String(credit.tournaments[0].note), /Recreational/);
  const champion = api.applyEvent({
    event: { id: 'champ', date: '2026-11-14', rankAdvancement: false, tournament: true },
    students: [student({
      memberId: 'skyler',
      canonicalId: 'songahm.bb1',
      rankStartedOn: '2026-01-15',
      attendance: 'checked_in',
      tournamentReq: 'tourB',
      tournamentDivision: 'champion',
    })],
    prior: { ranks: [], tournaments: [] },
  });
  assert.equal(champion.ranks.length, 0);
  assert.equal(champion.tournaments[0].matchedRequirement, 'tourB');
  assert.equal(champion.tournaments[0].counted, true);
});

test('color belts reset on a confirmed cycle date; degree black belts do not', () => {
  assert.equal(api.resetsOnTestingCycle('songahm.yellow'), true);
  assert.equal(api.resetsOnTestingCycle('mini_tiger.white'), true);
  assert.equal(api.resetsOnTestingCycle('tiger.ara'), true);
  assert.equal(api.resetsOnTestingCycle('songahm.red_black'), true);
  assert.equal(api.resetsOnTestingCycle('songahm.bb1'), false);
  assert.equal(api.isDegreeBlackBelt('songahm.bb1'), true);
  assert.equal(api.isDegreeBlackBelt('songahm.red_black'), false);
  const five = ['2026-01-12', '2026-03-09', '2026-05-04', '2026-06-29', '2026-08-24'];
  const color = api.effectiveProgressSince({
    canonicalId: 'songahm.yellow',
    asOf: '2026-09-01',
    confirmedCycleStarts: five,
    rankEventSince: null,
  });
  assert.equal(color.since, '2026-08-24');
  assert.equal(color.cycleApplied, true);
  const black = api.effectiveProgressSince({
    canonicalId: 'songahm.bb1',
    asOf: '2026-09-01',
    confirmedCycleStarts: five,
    rankEventSince: '2026-01-15',
  });
  assert.equal(black.cycleApplied, false);
  assert.equal(black.since, '2026-01-15');
  const unconfirmed = api.effectiveProgressSince({
    canonicalId: 'mini_tiger.white',
    asOf: '2026-12-04',
    confirmedCycleStarts: null,
    rankEventSince: null,
  });
  assert.equal(unconfirmed.since, null);
  assert.equal(unconfirmed.reason, 'testing_dates_unconfirmed');
  const armed = api.effectiveProgressSince({
    canonicalId: 'songahm.yellow',
    asOf: '2027-03-16',
  });
  assert.equal(armed.since, '2027-03-15');
  assert.equal(armed.cycleApplied, true);
  assert.equal(armed.reason, 'confirmed_dates');
  const firstMonday = api.effectiveProgressSince({
    canonicalId: 'songahm.red_black',
    asOf: '2026-12-21',
  });
  assert.equal(firstMonday.since, '2026-12-21');
  assert.equal(firstMonday.cycleApplied, true);
  const beforeFirst = api.effectiveProgressSince({
    canonicalId: 'mini_tiger.white',
    asOf: '2026-12-04',
  });
  assert.equal(beforeFirst.cycleApplied, false);
  assert.equal(beforeFirst.since, null);
  assert.equal(beforeFirst.reason, 'confirmed_dates');
  const afterLastTest = api.effectiveProgressSince({
    canonicalId: 'tiger.white',
    asOf: '2027-12-19',
  });
  assert.equal(afterLastTest.since, '2027-10-11');
  const nextCycle = api.effectiveProgressSince({
    canonicalId: 'songahm.camo_recommended',
    asOf: '2027-12-20',
  });
  assert.equal(nextCycle.since, '2027-12-20');
  const degree = api.effectiveProgressSince({
    canonicalId: 'songahm.bb9',
    asOf: '2027-12-20',
    rankEventSince: '2024-01-01',
  });
  assert.equal(degree.cycleApplied, false);
  assert.equal(degree.since, '2024-01-01');
  assert.equal(api.resetsOnTestingCycle('goninja.white'), false);
  assert.equal(api.resetsOnTestingCycle('legacy.l1'), false);
  assert.equal(api.resetsOnTestingCycle('ata_instructor.red_collar'), false);
  const history = [
    { id: 'before', date: '2026-12-01', weight: 1, status: 'present', program: 'songahm', membershipStartedOn: '2024-09-03', kind: 'class' },
    { id: 'after', date: '2026-12-22', weight: 1, status: 'present', program: 'songahm', membershipStartedOn: '2024-09-03', kind: 'class' },
  ];
  const window = api.effectiveProgressSince({ canonicalId: 'songahm.yellow', asOf: '2026-12-22' });
  const counted = api.promotionCredits(history, { program: 'songahm', progressSince: window.since, privateLessonClasses: 1 });
  assert.equal(window.since, '2026-12-21');
  assert.equal(counted.credits, 1);
  assert.equal(counted.kept, history.length);
  assert.equal(history.length, 2);
  const yellow = scheduler.progressFor({ id: 'riley', role: 'student', belt: 'Yellow' }, '2026-12-21');
  assert.equal(yellow.cycleResetOn, '2026-12-21');
  assert.equal(yellow.credits, 0);
  const still = scheduler.progressFor({ id: 'riley', role: 'student', belt: 'Yellow' }, '2026-12-04');
  assert.equal(still.cycleResetOn, null);
  assert.equal(still.credits, 18);
  const blackBelt = scheduler.progressFor({ id: 'skyler', role: 'student', belt: 'Black' }, '2026-12-21');
  assert.equal(blackBelt.cycleResetOn, null);
  assert.equal(blackBelt.credits, 36);
  const ninja = scheduler.progressFor({ id: 'avery', role: 'student', belt: 'White' }, '2027-03-16');
  assert.equal(ninja.cycleResetOn, null);
  assert.equal(ninja.credits, 6);
});

test('a private lesson uses the staff class credit, placeholder 1', () => {
  const rows = [
    { date: '2026-12-01', weight: 1, status: 'present', program: 'songahm', membershipStartedOn: '2024-09-03', kind: 'class' },
    { date: '2026-12-02', weight: 1, status: 'present', program: 'songahm', membershipStartedOn: '2024-09-03', kind: 'private' },
  ];
  const placeholder = api.privateLessonClasses(null);
  assert.equal(placeholder.placeholder, true);
  assert.equal(placeholder.value, 1);
  const asOne = api.promotionCredits(rows, { program: 'songahm', progressSince: null, privateLessonClasses: placeholder.value });
  assert.equal(asOne.credits, 2);
  assert.equal(asOne.kept, 2);
  const asThree = api.promotionCredits(rows, { program: 'songahm', progressSince: null, privateLessonClasses: 3 });
  assert.equal(asThree.credits, 4);
  assert.equal(api.privateLessonClasses('').placeholder, true);
  assert.equal(api.privateLessonClasses(2).placeholder, false);
  assert.equal(api.privateLessonClasses(2).value, 2);
});

test('Riley without a reset still has 18 sample credits; a reset shows 0', () => {
  const before = scheduler.progressFor({ id: 'riley', role: 'student', belt: 'Yellow' }, '2026-12-04');
  assert.equal(before.credits, 18);
  const after = scheduler.progressFor({
    id: 'riley',
    role: 'student',
    belt: 'Camo - Recommended',
    progressSince: '2026-12-04',
    classesSinceReset: 0,
  }, '2026-12-04');
  assert.equal(after.credits, 0);
  assert.equal(after.belt, 'Camo - Recommended');
});

test('sample students map onto catalog ranks', () => {
  assert.equal(api.canonicalForPerson({ rankKey: 'yellow', programCode: 'songahm' }), 'songahm.yellow');
  assert.equal(api.canonicalForPerson({ rankKey: 'bb1', programCode: 'songahm' }), 'songahm.bb1');
  assert.equal(api.canonicalForPerson({ programCode: 'mini_tiger', belt: 'White', rankKey: '' }), 'mini_tiger.white');
  assert.equal(api.countsTournamentCredit('songahm.bb1'), true);
  assert.equal(api.countsTournamentCredit('songahm.yellow'), false);
});

test('the event form stores both flags independently', () => {
  const off = normalizeAdminEvent({
    name: 'December belt test',
    eventType: 'Belt test',
    locationId: 'waunakee',
    startsOn: '2026-12-12',
  });
  assert.equal(off.rankAdvancement, false);
  assert.equal(off.tournament, false);
  const both = normalizeAdminEvent({
    name: 'December belt test',
    eventType: 'Belt test',
    locationId: 'waunakee',
    startsOn: '2026-12-12',
    rankAdvancement: true,
    tournament: true,
  });
  assert.equal(both.rankAdvancement, true);
  assert.equal(both.tournament, true);
  const onlyTourney = normalizeAdminEvent({
    name: 'In-school tournament',
    eventType: 'Tournament',
    locationId: 'verona',
    startsOn: '2026-11-14',
    rankAdvancement: false,
    tournament: true,
  });
  assert.equal(onlyTourney.eventType, 'tournament');
  assert.equal(onlyTourney.rankAdvancement, false);
  assert.equal(onlyTourney.tournament, true);
});

test('apply flag defaults off and a preview writes nothing', async () => {
  assert.equal(rankEventApplyEnabled(undefined), false);
  assert.equal(rankEventApplyEnabled({ RANK_EVENT_APPLY_ENABLED: '0' }), false);
  let queries = 0;
  const pool = {
    query: async () => {
      queries += 1;
      return { rows: [], rowCount: 0 };
    },
  } as unknown as SqlPool;
  const res = await handleRankEvents({
    method: 'POST',
    parts: ['v1', 'rank-events', 'preview'],
    actor: staff,
    body: {
      event: { id: 'belt-test', date: '2026-12-12', rankAdvancement: true, tournament: false },
      students: [student()],
      prior: { ranks: [], tournaments: [] },
    },
    pool,
    env: {},
  });
  assert.equal(res.status, 200);
  const body = res.body as { persisted: boolean; charges: boolean; enabled: boolean; ranks: unknown[] };
  assert.equal(body.persisted, false);
  assert.equal(body.charges, false);
  assert.equal(body.enabled, false);
  assert.equal(body.ranks.length, 1);
  assert.equal(queries, 0);
});

test('a guardian cannot apply, and sample ids are not inserted even if the flag is on', async () => {
  const pool = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as SqlPool;
  await assert.rejects(
    handleRankEvents({
      method: 'POST', parts: ['v1', 'rank-events', 'preview'], actor: guardian,
      body: { event: { id: EVENT, date: '2026-12-12', rankAdvancement: true }, students: [] },
      pool, env: { RANK_EVENT_APPLY_ENABLED: '1' },
    }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
  let queries = 0;
  const recording = {
    query: async () => {
      queries += 1;
      return { rows: [], rowCount: 1 };
    },
  } as unknown as SqlPool;
  const sample = await handleRankEvents({
    method: 'POST',
    parts: ['v1', 'rank-events', 'preview'],
    actor: staff,
    body: {
      event: { id: 'belt-test', date: '2026-12-12', rankAdvancement: true, tournament: true },
      students: [student(), student({ memberId: 'skyler', canonicalId: 'songahm.bb1', rankStartedOn: '2026-01-15' })],
    },
    pool: recording,
    env: { RANK_EVENT_APPLY_ENABLED: '1' },
  });
  const sampleBody = sample.body as { persisted: boolean; reason: string };
  assert.equal(sampleBody.persisted, false);
  assert.equal(sampleBody.reason, 'sample_preview');
  assert.equal(queries, 0);
});

test('uuid members insert once per kind when the flag is on', async () => {
  const sql: string[] = [];
  const pool = {
    query: async (text: string) => {
      sql.push(text.replace(/\s+/g, ' ').trim().toLowerCase());
      return { rows: [], rowCount: 1 };
    },
  } as unknown as SqlPool;
  const res = await handleRankEvents({
    method: 'POST',
    parts: ['v1', 'rank-events', 'preview'],
    actor: staff,
    body: {
      event: { id: EVENT, date: '2026-12-12', rankAdvancement: true, tournament: true },
      students: [
        student({ memberId: RILEY }),
        student({ memberId: SKYLER, canonicalId: 'songahm.bb1', rankStartedOn: '2026-01-15' }),
      ],
    },
    pool,
    env: { RANK_EVENT_APPLY_ENABLED: '1' },
  });
  const body = res.body as { persisted: boolean; charges: boolean };
  assert.equal(body.persisted, true);
  assert.equal(body.charges, false);
  assert.equal(sql.length, 2);
  assert.ok(sql.every(row => row.includes('rank_event_applications') && row.includes('on conflict')));
  assert.equal(sql.filter(row => row.includes("'rank_advancement'")).length, 1);
  assert.equal(sql.filter(row => row.includes("'tournament'")).length, 1);
});

test('testing-cycle and private-lesson reads do not write', async () => {
  let queries = 0;
  const pool = {
    query: async () => {
      queries += 1;
      return { rows: [], rowCount: 0 };
    },
  } as unknown as SqlPool;
  const cycles = await handleRankEvents({
    method: 'GET', parts: ['v1', 'rank-events', 'testing-cycles'], actor: staff, body: {}, pool, env: {},
  });
  const schedule = (cycles.body as {
    schedule: { statedPerYear: number; confirmed: boolean; confirmedStarts: string[] };
    persisted: boolean;
    charges: boolean;
    writeEnabled: boolean;
  });
  assert.equal(schedule.schedule.statedPerYear, 5);
  assert.equal(schedule.schedule.confirmed, true);
  assert.equal(schedule.schedule.confirmedStarts[0], '2026-12-21');
  assert.equal(schedule.schedule.confirmedStarts.includes('2026-12-14'), false);
  assert.equal(schedule.persisted, false);
  assert.equal(schedule.charges, false);
  assert.equal(schedule.writeEnabled, false);
  assert.equal(rankEventApplyEnabled({}), false);
  const credit = await handleRankEvents({
    method: 'GET', parts: ['v1', 'rank-events', 'private-lesson'], actor: staff, body: {}, pool, env: {},
  });
  const creditBody = credit.body as { classesPerLesson: number; placeholder: boolean; persisted: boolean; writeEnabled: boolean };
  assert.equal(creditBody.classesPerLesson, 1);
  assert.equal(creditBody.placeholder, true);
  assert.equal(creditBody.writeEnabled, false);
  const patch = await handleRankEvents({
    method: 'PATCH', parts: ['v1', 'rank-events', 'private-lesson'], actor: staff,
    body: { classesPerLesson: 3 }, pool, env: {},
  });
  assert.equal(patch.status, 503);
  assert.equal(queries, 0);
});
