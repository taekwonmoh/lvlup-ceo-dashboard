/**
 * Black belt progression. Time in rank, the degree reset, points-only scoring,
 * the 2027 grandfather rule, Legacy-only 3rd to 4th, and 5th degree and above.
 * DB-free. No network. Sample names only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addYears,
  evaluateBlackBelt,
  handleBlackBeltList,
  monthsBetween,
  syncBlackBeltClock,
  timeInRank,
  type BlackBeltInput,
} from '../src/black-belt-progression.ts';
import { degreeRequirementFor } from '../src/ranks.ts';
import type { Actor } from '../src/auth.ts';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

await import('../ui/cycles.js');
await import('../ui/rank-events.js');

type Gate = {
  status: string;
  eligible: boolean;
  tracked: boolean;
  points: number;
  priorPoints: number;
  pointsTarget: number | null;
  grandfathered: boolean;
  badge: string | null;
  missing: string[];
  timeInRank: { label: string; earliest: string | null; met: boolean | null; months: number };
};

const api = (globalThis as typeof globalThis & {
  CrmRankEvents: { blackBeltEligibility: (input: Record<string, unknown>) => Gate };
}).CrmRankEvents;

const root = dirname(fileURLToPath(import.meta.url));

function same(input: BlackBeltInput): Gate {
  const ts = evaluateBlackBelt(input);
  const js = api.blackBeltEligibility({
    canonicalId: input.canonicalId,
    asOf: input.asOf,
    rankStartDate: input.rankStartDate,
    testDate: input.testDate,
    progress: input.progress || {},
  });
  assert.equal(js.status, ts.status, input.canonicalId);
  assert.equal(js.eligible, ts.eligible);
  assert.equal(js.tracked, ts.tracked);
  assert.equal(js.points, ts.points);
  assert.equal(js.priorPoints, ts.priorPoints);
  assert.equal(js.pointsTarget, ts.pointsTarget);
  assert.equal(js.grandfathered, ts.grandfathered);
  assert.equal(js.badge, ts.badge);
  assert.equal(js.timeInRank.label, ts.timeInRank.label);
  assert.equal(js.timeInRank.earliest, ts.timeInRank.earliest);
  assert.equal(js.timeInRank.met, ts.timeInRank.met);
  assert.deepEqual(js.missing, ts.missing);
  return ts;
}

const champion = (date: string, req: string) => ({ date, req, division: 'champion', name: 'Sample meet' });

test('time in rank is counted from the belt award date', () => {
  assert.equal(monthsBetween('2026-03-18', '2026-12-18'), 9);
  assert.equal(addYears('2024-02-29', 1), '2025-02-28');
  const first = timeInRank('2026-03-18', '2026-12-18', 1);
  assert.equal(first.months, 9);
  assert.equal(first.label, '9 mo / 1 yr');
  assert.equal(first.met, false);
  assert.equal(first.earliest, '2027-03-18');
  const met = timeInRank('2025-12-18', '2026-12-18', 1);
  assert.equal(met.met, true);
  assert.equal(met.label, '✓ 1 yr met');
  assert.equal(timeInRank('2024-12-19', '2026-12-18', 2).met, false);
  assert.equal(timeInRank('2024-12-18', '2026-12-18', 2).met, true);
  assert.equal(timeInRank('2023-06-02', '2026-06-01', 3).met, false);
  assert.equal(timeInRank('2023-06-01', '2026-06-01', 3).met, true);
  assert.equal(timeInRank('2026-01-01', '2026-12-18', null).label, 'No minimum time in rank');

  const early = same({
    canonicalId: 'songahm.bb1',
    rankStartDate: '2026-03-18',
    asOf: '2026-12-18',
    progress: { midterms: [{ date: '2026-06-01', total: 36 }], tournaments: [champion('2026-08-01', 'tourB'), champion('2026-09-01', 'tourC')] },
  });
  assert.equal(early.timeInRank.label, '9 mo / 1 yr');
  assert.equal(early.eligible, false);
  assert.ok(early.missing.includes('1-year minimum time in rank'));
});

test('midterm points reset at the new degree and every score counts', () => {
  const reset = same({
    canonicalId: 'songahm.bb2',
    rankStartDate: '2026-06-01',
    asOf: '2027-01-15',
    progress: {
      midterms: [
        { date: '2025-01-01', total: 40 },
        { date: '2026-08-01', total: 5 },
        { date: '2026-11-01', total: 0 },
        { date: '2027-01-02', form: 4, weapons: 2, spar: 4 },
      ],
    },
  });
  assert.equal(reset.priorPoints, 40);
  assert.equal(reset.points, 15);
  assert.equal(reset.missing.some(line => /number of midterms|at least \d+ midterm/i.test(line)), false);

  const oneScore = same({
    canonicalId: 'songahm.bb1',
    rankStartDate: '2024-01-01',
    asOf: '2026-01-02',
    progress: {
      midterms: [{ date: '2025-06-01', total: 36 }],
      tournaments: [champion('2025-03-01', 'tourB'), champion('2025-04-01', 'tourC')],
    },
  });
  assert.equal(oneScore.points, 36);
  assert.equal(oneScore.eligible, true);
});

test('grandfather targets apply only to the current degree', () => {
  const held = same({
    canonicalId: 'songahm.bb2',
    rankStartDate: '2026-01-15',
    asOf: '2027-06-01',
    progress: { midterms: [{ date: '2026-06-01', total: 8 }] },
  });
  assert.equal(held.grandfathered, true);
  assert.equal(held.pointsTarget, 70);
  assert.equal(held.badge, 'Grandfathered: 70 pts');

  const third = same({
    canonicalId: 'songahm.bb3',
    rankStartDate: '2025-04-01',
    asOf: '2027-06-01',
    progress: { midterms: [{ date: '2026-02-01', total: 12 }] },
  });
  assert.equal(third.pointsTarget, 100);
  assert.equal(third.badge, 'Grandfathered: 100 pts');

  const noPointsYet = same({
    canonicalId: 'songahm.bb2',
    rankStartDate: '2026-06-01',
    asOf: '2027-06-01',
    progress: { midterms: [{ date: '2027-02-01', total: 80 }] },
  });
  assert.equal(noPointsYet.grandfathered, false);
  assert.equal(noPointsYet.pointsTarget, 75);
  assert.equal(noPointsYet.badge, null);

  const startedAfter = same({
    canonicalId: 'songahm.bb3',
    rankStartDate: '2027-01-01',
    asOf: '2027-06-01',
    progress: { midterms: [{ date: '2026-06-01', total: 90 }, { date: '2027-03-01', total: 10 }] },
  });
  assert.equal(startedAfter.points, 10);
  assert.equal(startedAfter.priorPoints, 90);
  assert.equal(startedAfter.grandfathered, false);
  assert.equal(startedAfter.pointsTarget, 115);

  const promoted = same({
    canonicalId: 'songahm.bb3',
    rankStartDate: '2026-12-18',
    asOf: '2026-12-18',
    progress: { midterms: [{ date: '2026-06-01', total: 80 }] },
  });
  assert.equal(promoted.points, 0);
  assert.equal(promoted.priorPoints, 80);
  assert.equal(promoted.grandfathered, false);
  assert.equal(promoted.pointsTarget, 115);

  const first = same({
    canonicalId: 'songahm.bb1',
    rankStartDate: '2025-01-01',
    asOf: '2026-06-01',
    progress: { midterms: [{ date: '2025-06-01', total: 4 }] },
  });
  assert.equal(first.grandfathered, true);
  assert.equal(first.pointsTarget, 36);
  assert.equal(first.badge, null);
});

test('3rd to 4th requires Legacy, and 5th degree and above is set with the instructor', () => {
  const base = {
    canonicalId: 'songahm.bb3',
    rankStartDate: '2022-01-01',
    asOf: '2026-01-01',
    progress: {
      midterms: [{ date: '2023-06-01', total: 100 }],
      tournaments: [
        champion('2024-07-01', 'tourAA'),
        champion('2024-03-01', 'tourC'),
        champion('2024-09-01', 'tourB'),
      ],
    },
  };
  const adp = same({ ...base, progress: { ...base.progress, team: 'adp' } });
  assert.equal(adp.eligible, false);
  assert.ok(adp.missing.includes('Legacy membership'));
  const named = same({ ...base, progress: { ...base.progress, team: 'athlete development' } });
  assert.equal(named.eligible, false);
  const legacy = same({ ...base, progress: { ...base.progress, team: 'legacy' } });
  assert.equal(legacy.eligible, true);
  const plan = same({ ...base, progress: { ...base.progress, plan: 'Legacy' } });
  assert.equal(plan.eligible, true);

  for (const canonicalId of ['songahm.bb4', 'songahm.bb5', 'songahm.bb9']) {
    const gate = same({
      canonicalId,
      rankStartDate: '2020-01-01',
      asOf: '2026-12-18',
      progress: { midterms: [{ date: '2024-01-01', total: 10 }] },
    });
    assert.equal(gate.status, 'set_with_instructor');
    assert.equal(gate.eligible, false);
    assert.deepEqual(gate.missing, []);
    assert.equal(gate.timeInRank.label, 'Set with instructor');
  }
});

test('red / black uses classes, stripes, and one recent ATA tournament', () => {
  const ready = same({
    canonicalId: 'songahm.red_black',
    rankStartDate: '2026-01-01',
    asOf: '2026-12-18',
    progress: {
      classes: 32,
      stripes: { blue: 1, black: true, silver: 1, gold: 1 },
      tournaments: [{ date: '2026-08-01', req: 'in_school', division: '', name: 'School' }],
    },
  });
  assert.equal(ready.eligible, true);
  assert.equal(ready.timeInRank.label, 'No minimum time in rank');

  const stale = same({
    canonicalId: 'songahm.red_black',
    rankStartDate: '2026-01-01',
    asOf: '2026-12-18',
    progress: {
      classes: 40,
      stripeCount: 4,
      tournaments: [{ date: '2026-05-01', req: 'ata', division: 'champion', name: 'Early' }],
    },
  });
  assert.equal(stale.eligible, false);
  assert.ok(stale.missing.some(line => line.includes('6 months')));

  const labels = degreeRequirementFor('songahm.bb2');
  const open = same({ canonicalId: 'songahm.bb2', rankStartDate: '2027-06-01', asOf: '2027-06-02', progress: {} });
  for (const label of labels?.tournaments || []) assert.ok(open.missing.includes(label), label);
  assert.equal(open.pointsTarget, labels?.midtermPoints);
});

test('the migration updates targets and does not widen a live project', () => {
  const sql = readFileSync(join(root, '../migrations/150_black_belt_progression.sql'), 'utf8');
  assert.match(sql, /midterm_points = 75/);
  assert.match(sql, /grandfather_midterm_points = 70/);
  assert.match(sql, /midterm_points = 115/);
  assert.match(sql, /grandfather_midterm_points = 100/);
  assert.match(sql, /team_gate = 'Legacy'/);
  assert.match(sql, /5th', '6th', '7th', '8th', '9th'/);
  assert.match(sql, /do not apply/i);
  assert.match(sql, /ywyvprxxtbosdfsydhrg/);
  assert.equal(sql.includes('delete from'), false);
  assert.equal(sql.toLowerCase().includes(['t', 'e', 'l', ':'].join('')), false);
  assert.equal(sql.toLowerCase().includes(['s', 'm', 's', ':'].join('')), false);
});

test('the staff list computes the current degree and stays staff-only', async () => {
  const staff: Actor = {
    role: 'staff', email: 'lead@example.com', locationIds: ['waunakee'], familyIds: [],
    memberId: null, canFinance: false, exp: 1,
  };
  const row = {
    member_id: '00000000-0000-4000-8000-0000000000b1',
    first_name: 'Ada',
    last_name: 'Sample',
    location_id: 'waunakee',
    bb_rank: '2nd',
    canonical_rank_id: 'songahm.bb2',
    rank_start_on: '2026-01-15',
    classes: 0,
    classes_since: 0,
    stripes: {},
    tour_b: 0,
    tour_c: 0,
    tour_aa: 0,
    registered: false,
    tournament: false,
    archived: false,
    midterms: [{ date: '2026-06-01', total: 28, form: null, weapons: null, spar: null }],
  };
  const pool = {
    query: async (sql: string) => {
      if (/legacy_progress/i.test(sql)) return { rows: [], rowCount: 0 };
      if (/black_belt_progress/i.test(sql)) return { rows: [row], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql;
  const list = await handleBlackBeltList({ actor: staff, pool });
  assert.equal(list.status, 200);
  const students = (list.body as { students: Array<{ progression: Gate; firstName: string }>; charges: boolean }).students;
  assert.equal(students.length, 1);
  assert.equal(students[0].firstName, 'Ada');
  assert.equal(students[0].progression.points, 28);
  assert.equal(students[0].progression.pointsTarget, 70);
  assert.equal(students[0].progression.grandfathered, true);
  assert.equal((list.body as { charges: boolean }).charges, false);
  const otherSchool = {
    query: async (sql: string) => {
      if (/legacy_progress/i.test(sql)) return { rows: [], rowCount: 0 };
      if (/black_belt_progress/i.test(sql)) return { rows: [{ ...row, location_id: 'verona' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql;
  const hidden = await handleBlackBeltList({ actor: staff, pool: otherSchool });
  assert.equal((hidden.body as { students: unknown[] }).students.length, 0);
  await assert.rejects(
    () => handleBlackBeltList({
      actor: { ...staff, role: 'member', memberId: row.member_id },
      pool,
    }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
});

test('a promotion moves the degree clock', async () => {
  const calls: string[] = [];
  const pool = {
    query: async (sql: string) => {
      calls.push(sql);
      return { rows: [], rowCount: 1 };
    },
  } as unknown as Sql;
  const memberId = '00000000-0000-4000-8000-0000000000b2';
  await syncBlackBeltClock(pool, memberId, 'songahm.yellow', '2026-12-18');
  assert.equal(calls.length, 0);
  await syncBlackBeltClock(pool, memberId, 'songahm.bb2', '2026-12-18');
  assert.match(calls[0], /rank_start_on/);
  assert.match(calls[0], /songahm\.bb2|\$2/);
});
