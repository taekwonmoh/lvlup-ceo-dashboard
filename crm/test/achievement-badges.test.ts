/** The badge rules by themselves: no database. Every date is made up. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addYears, BADGES, GROUPS, badgeOf, classDays, decide, isAwarded, nextUp, weekOf, weekStreaks, type Facts } from '../src/achievement-badges.ts';

const none: Facts = { classes: [], promotions: [], blackBeltOn: null, tournaments: [], events: [], camps: [], referrals: [], startedOn: null };
const keys = (facts: Partial<Facts>, today: string) => decide({ ...none, ...facts }, today).earned.map(one => one.key);
/** `count` class days, one every `step` days from `from`. */
const days = (from: string, count: number, step = 1) => Array.from({ length: count }, (_, i) => ({ on: new Date(Date.parse(from + 'T00:00:00Z') + i * step * 86400000).toISOString().slice(0, 10) }));

test('the list: every key once, every group known, four badges an instructor gives', () => {
  assert.equal(new Set(BADGES.map(badge => badge.key)).size, BADGES.length);
  for (const badge of BADGES) {
    assert.ok(GROUPS.some(group => group.key === badge.group), badge.key);
    assert.match(badge.key, /^[a-z0-9_]{2,40}$/);
    assert.equal(!!badge.stat, !!badge.need, badge.key);
  }
  assert.deepEqual(BADGES.filter(isAwarded).map(badge => badge.key), ['respect', 'leadership', 'perseverance', 'helping_hand']);
  assert.equal(badgeOf('nope'), null);
  assert.equal(isAwarded(badgeOf('classes_25')), false);
});

test('classes: a session counts once, a visit with no session once a day, and not on a day that has a session', () => {
  assert.deepEqual(classDays([
    { on: '2026-03-02', sessionId: 'a' }, { on: '2026-03-02', sessionId: 'a' },   // the roster mark and the door check-in of one class
    { on: '2026-03-02', sessionId: 'b' },                                          // a second class that day
    { on: '2026-03-02' },                                                          // the GymDesk row of that same day
    { on: '2026-03-04' }, { on: '2026-03-04' },                                    // two history rows, one day
    { on: 'not a day' }, { on: null },
  ]), ['2026-03-02', '2026-03-02', '2026-03-04']);
});

test('class badges come on the day of the 1st, 25th, 50th class, and never before', () => {
  assert.deepEqual(keys({}, '2026-06-01'), []);
  assert.deepEqual(keys({ classes: days('2026-01-05', 1) }, '2026-06-01'), ['first_class']);
  assert.ok(!keys({ classes: days('2026-01-05', 24, 3) }, '2026-12-01').includes('classes_25'));
  const out = decide({ ...none, classes: days('2026-01-05', 50, 3) }, '2026-12-01');
  assert.equal(out.stats.classes, 50);
  assert.equal(out.earned.find(one => one.key === 'first_class')!.earnedOn, '2026-01-05');
  assert.equal(out.earned.find(one => one.key === 'classes_25')!.earnedOn, '2026-03-18');
  assert.equal(out.earned.find(one => one.key === 'classes_50')!.earnedOn, '2026-06-01');
  assert.ok(!out.earned.some(one => one.key === 'classes_100'));
});

test('a class dated after today does not count', () => {
  assert.equal(decide({ ...none, classes: [{ on: '2026-01-05' }, { on: '2026-09-09' }] }, '2026-06-01').stats.classes, 1);
});

test('weeks start on Monday', () => {
  assert.equal(weekOf('2026-03-02'), '2026-03-02');
  assert.equal(weekOf('2026-03-08'), '2026-03-02');
  assert.equal(weekOf('2026-03-09'), '2026-03-09');
});

test('streaks: one week off does not break it, two do', () => {
  // Mondays. Four weeks, one off, two more: a run of 6. Then two off, and a new run of 1.
  const run = ['2026-03-02', '2026-03-09', '2026-03-16', '2026-03-23', '2026-04-06', '2026-04-13', '2026-05-04'];
  const all = weekStreaks(run, '2026-05-05');
  assert.equal(all.best, 6);
  assert.equal(all.current, 1);
  assert.equal(all.reached[4], '2026-03-23');
  assert.equal(all.reached[6], '2026-04-13');
  // Strict: every missed week ends it.
  assert.equal(weekStreaks(run, '2026-05-05', 0).best, 4);
  // Two classes in one week are one week.
  assert.equal(weekStreaks(['2026-03-02', '2026-03-04', '2026-03-09'], '2026-03-10').best, 2);
  // The run a student is on ends once two whole weeks went by with no class.
  assert.equal(weekStreaks(run.slice(0, 4), '2026-04-05').current, 4);
  assert.equal(weekStreaks(run.slice(0, 4), '2026-04-12').current, 4);
  assert.equal(weekStreaks(run.slice(0, 4), '2026-04-13').current, 0);
  assert.deepEqual(weekStreaks([], '2026-04-13'), { best: 0, current: 0, reached: {} });
});

test('a streak badge is kept after the streak ends', () => {
  const out = decide({ ...none, classes: days('2026-01-05', 4, 7) }, '2026-12-01');
  assert.ok(out.earned.some(one => one.key === 'streak_4' && one.earnedOn === '2026-01-26'));
  assert.equal(out.stats.streak, 0);
  assert.equal(out.stats.bestStreak, 4);
});

test('belts, tournaments, events, camps and friends each count their own list', () => {
  const out = decide({
    ...none, promotions: ['2025-03-01', '2025-06-01', '2025-09-01', '2025-12-01', '2026-03-01'], blackBeltOn: '2026-03-01',
    tournaments: ['2025-10-10'], events: ['2025-11-11'], camps: ['2026-07-07'], referrals: ['2026-02-02'],
  }, '2026-06-01');
  assert.deepEqual(out.earned.map(one => [one.key, one.earnedOn]), [
    ['first_belt', '2025-03-01'], ['belts_5', '2026-03-01'], ['black_belt', '2026-03-01'],
    ['tournament_1', '2025-10-10'], ['event_1', '2025-11-11'], ['referral_1', '2026-02-02'],
  ]);
  assert.equal(out.stats.camps, 0, 'the camp is next month');
});

test('years count from the first day on file, or the first class when that is earlier', () => {
  assert.equal(addYears('2024-02-29', 1), '2025-02-28');
  const out = decide({ ...none, startedOn: '2023-06-15', classes: [{ on: '2023-05-01' }] }, '2026-05-01');
  assert.equal(out.stats.firstDay, '2023-05-01');
  assert.equal(out.stats.years, 3);
  assert.deepEqual(out.earned.filter(one => one.key.startsWith('years')).map(one => [one.key, one.earnedOn]), [['years_1', '2024-05-01'], ['years_3', '2026-05-01']]);
  assert.equal(decide({ ...none, startedOn: '2023-06-15' }, '2026-06-14').stats.years, 2);
  assert.equal(decide(none, '2026-06-14').stats.years, 0);
});

test('next: one badge for each number, with how far along, and never one an instructor gives', () => {
  const next = nextUp({ classes: 31, streak: 2, promotions: 1, years: 0 }, new Set(['first_class', 'classes_25', 'first_belt']));
  assert.deepEqual(next.find(one => one.key === 'classes_50'), { key: 'classes_50', have: 31, need: 50 });
  assert.ok(!next.some(one => one.key === 'classes_100'));
  assert.deepEqual(next.find(one => one.key === 'streak_4'), { key: 'streak_4', have: 2, need: 4 });
  assert.deepEqual(next.find(one => one.key === 'belts_5'), { key: 'belts_5', have: 1, need: 5 });
  assert.ok(!next.some(one => ['respect', 'leadership', 'perseverance', 'helping_hand'].includes(one.key)));
  // Nothing on file yet: everything starts at zero.
  assert.ok(nextUp(null, new Set()).every(one => one.have === 0));
});
