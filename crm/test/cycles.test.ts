/** The owner's 2027 cycles, and every place in the CRM that follows them. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import pg from 'pg';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';
import { migrate } from '../src/migrate.ts';
import { CYCLES, activeCycle } from '../src/cycles.ts';
import { curriculumForRank, cycleHasVideos, presentLesson } from '../src/curriculum.ts';
import { loadPortalRanks } from '../src/member-portal-rank.ts';
import { homeSummary } from '../src/home.ts';
import { signupTracker } from '../src/testing-participation.ts';
import { getMemberRank, projectedTestDate } from '../src/rank.ts';
import type { Actor } from '../src/auth.ts';
import { cycleStart, cycleWeekIndex, dueDate, periodKey, scheduledOn, type ProdTask } from '../src/productivity.ts';

await import('../ui/rank-events.js');
await import(new URL('../ui/studio-ops.js', import.meta.url).href);
type RankEvents = {
  effectiveProgressSince: (input: Record<string, unknown>) => { since: string | null; cycleApplied: boolean };
  cycleCardHtml: (esc: (v: unknown) => string, today?: string) => string;
};
const events = (globalThis as unknown as { CrmRankEvents: RankEvents }).CrmRankEvents;
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const NAME = 'crm_cycles';
let pool: pg.Pool;
before(async () => {
  bootstrapDatabase(NAME);
  grantCrmApp();
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/' + NAME });
  await migrate(pool);
});
after(() => pool.end());

test('2027 is the owner\'s five cycles', () => {
  assert.deepEqual(CYCLES.filter(row => row.year === 2027).map(row => [row.cycleNo, row.theme, row.startOn, row.testFrom, row.testOn]), [
    [1, 'Discipline', '2027-01-02', '2027-03-12', '2027-03-13'],
    [2, 'Belief', '2027-03-15', '2027-05-21', '2027-05-22'],
    [3, 'Communication', '2027-05-24', '2027-07-30', '2027-07-31'],
    [4, 'Respect', '2027-08-02', '2027-10-01', '2027-10-02'],
    [5, 'Self-Esteem', '2027-10-04', '2027-12-17', '2027-12-18'],
  ]);
  for (const row of CYCLES) assert.equal(new Date(row.testOn + 'T12:00:00Z').getUTCDay(), 6, row.id + ' ends on a Saturday');
  assert.deepEqual(CYCLES.filter(row => row.year === 2027).map(row => activeCycle(row.startOn).weeksInCycle), [10, 10, 10, 9, 11]);
  assert.equal(activeCycle('2026-08-24').weeksInCycle, 8, '2026 cycles 1 to 5 were 8 weeks');
});

test('every day gets one sensible answer', () => {
  const on = (day: string) => {
    const c = activeCycle(day);
    return [c.theme, c.phase, c.week, c.weeksInCycle, c.weeksRemaining, c.daysUntilTest];
  };
  assert.deepEqual(on('2026-12-17'), ['Honesty', 'training', 9, 9, 1, 1]);
  assert.deepEqual(on('2026-12-18'), ['Honesty', 'test', 9, 9, 1, 0]);
  assert.deepEqual(on('2026-12-19'), ['Honesty', 'test', 9, 9, 1, 0]);
  assert.deepEqual(on('2026-12-25'), ['Honesty', 'break', 9, 9, 0, null]);
  assert.deepEqual(on('2027-01-01'), ['Honesty', 'break', 9, 9, 0, null]);
  assert.equal(activeCycle('2027-01-01').daysUntilNextStart, 1);
  assert.equal(activeCycle('2027-01-01').nextTheme, 'Discipline');
  // Discipline starts on a Saturday. That weekend is part of week 1, and week 2 starts on Monday, Jan 11.
  assert.deepEqual(on('2027-01-02'), ['Discipline', 'training', 1, 10, 10, 69]);
  assert.deepEqual(on('2027-01-10'), ['Discipline', 'training', 1, 10, 10, 61]);
  assert.deepEqual(on('2027-01-11'), ['Discipline', 'training', 2, 10, 9, 60]);
  assert.deepEqual(on('2027-03-14'), ['Discipline', 'break', 10, 10, 0, null]);
  assert.deepEqual(on('2027-03-15'), ['Belief', 'training', 1, 10, 10, 67]);
  assert.deepEqual(on('2027-10-03'), ['Respect', 'break', 9, 9, 0, null]);
  assert.deepEqual(on('2027-12-18'), ['Self-Esteem', 'test', 11, 11, 1, 0]);
  assert.deepEqual(on('2027-12-19'), ['Self-Esteem', 'break', 11, 11, 0, null]);
  // The owner has only set the start of the next one.
  assert.deepEqual(on('2027-12-20'), [null, 'training', 1, null, null, null]);
  assert.equal(activeCycle('2025-06-01').phase, 'upcoming');
});

test('the videos follow the cycle, Discipline says coming soon, and Go Ninja has no cycle', () => {
  const pack = (asOf: string, program = 'songahm', rank = 'Yellow') => curriculumForRank({ program, rank, asOf })!;
  assert.equal(pack('2027-01-01').cycle?.theme, 'Honesty');
  assert.equal(pack('2027-01-01').comingSoon, false);
  assert.equal(pack('2027-01-02').cycle?.theme, 'Discipline');
  assert.equal(pack('2027-01-02').comingSoon, true);
  assert.equal(pack('2027-01-02').sections[0].lessons.some(row => row.vimeoId), false);
  const belief = pack('2027-03-15');
  assert.equal(belief.comingSoon, false);
  assert.ok(belief.sections[0].lessons.every(row => row.cycleNo === 2));
  assert.ok(belief.sections[0].lessons.some(row => row.vimeoId));
  const advanced = pack('2027-03-15', 'songahm', 'Red').sections[0].lessons.map(presentLesson);
  assert.deepEqual(advanced.filter(row => /Part \d/.test(row.title)).map(row => [row.title, row.clips[0].playerUrl]), [
    ['Choong Jung 2B — Part 1', 'https://www.youtube.com/embed/unjCsfC8aTQ'],
    ['Choong Jung 2B — Part 2', 'https://www.youtube.com/embed/lmJ5i690vN4'],
    ['Choong Jung 2B — Part 3', 'https://www.youtube.com/embed/6V3gNEmRKLY'],
  ]);
  assert.equal(pack('2027-12-20').comingSoon, true, 'no life skill picked yet');
  assert.deepEqual(pack('2027-12-20').sections[0].lessons, []);
  for (const row of CYCLES) assert.equal(row.videos, cycleHasVideos(row.cycleNo), row.id + ' video flag matches the catalog');
  const ninja = pack('2027-03-15', 'goninja', 'Ranger');
  assert.equal(ninja.cycle, null);
  assert.equal(ninja.sections[0].lessons.some(row => /Belief/.test(row.title)), false);
  assert.equal(homeSummary('goninja', '2027-03-15').cycle, null);
  assert.equal(homeSummary('waunakee', '2026-11-24', '2027-03-15').cycle?.theme, 'Belief');
});

test('color-belt attendance restarts when a 2027 cycle starts', () => {
  const since = (asOf: string, canonicalId = 'songahm.yellow') => events.effectiveProgressSince({ canonicalId, asOf }).since;
  assert.equal(since('2026-12-25'), null);
  assert.equal(since('2027-01-01'), null);
  assert.equal(since('2027-01-02'), '2027-01-02');
  assert.equal(since('2027-10-03'), '2027-08-02');
  assert.equal(since('2027-10-04'), '2027-10-04');
  assert.equal(since('2027-03-20', 'songahm.bb2'), null, 'degree black belts do not restart');
});

test('the staff card says where today is in plain words', () => {
  const now = (day: string) => /id="testing-cycle-now">(.*?)<\/p>/.exec(events.cycleCardHtml(String, day))![1].replace(/<[^>]+>/g, '');
  assert.equal(now('2026-12-25'), 'Now: The Honesty belt test is done (December 18-19, 2026). Discipline starts Saturday, January 2, 2027.');
  assert.equal(now('2027-03-11'), 'Now: Discipline, week 10 of 10. 1 day until the belt test (March 12-13, 2027).');
  assert.equal(now('2027-07-31'), 'Now: Communication, week 10 of 10. It is belt test time (July 30-31, 2027).');
  assert.equal(now('2027-12-19'), 'Now: The Self-Esteem belt test is done (December 17-18, 2027). The next cycle starts Monday, December 20, 2027.');
  assert.equal(now('2027-12-21'), 'Now: A new cycle started Monday, December 20, 2027. Its life skill and test days are not set yet.');
});

test('the sign-up countdown follows the list and stops when no test is on it', () => {
  assert.equal(signupTracker('2026-12-19').cycle?.id, '2026-c6');
  assert.equal(signupTracker('2026-12-20').cycle?.id, '2027-c1');
  assert.equal(signupTracker('2027-09-20').cycle?.testFrom, '2027-10-01');
  const studio = (globalThis as unknown as { CrmStudio: { testingHtml: (ctx: unknown) => string } }).CrmStudio;
  const page = (asOf: string) => studio.testingHtml({ asOf, esc: String, icon: () => '', ui: {}, store: {} });
  assert.match(page('2027-12-18'), /Sign-up countdown · Cycle 5 · Self-Esteem/);
  for (const day of ['2027-12-19', '2027-12-20', '2028-01-10']) {
    const none = signupTracker(day);
    assert.deepEqual([none.cycle, none.current, none.total.count, none.ramp], [null, null, 0, null], day);
    assert.ok(none.weeks.every(week => !week.open && !week.current), day);
    assert.match(page(day), /The next test days are not set yet\./);
    assert.doesNotMatch(page(day), /Self-Esteem|Test week/);
  }
  assert.doesNotMatch(page('2027-03-01').split('Ramp')[0], /Go Ninja/);
});

/** Only the belt part of member.js. The rest of that file needs a page. */
function belts() {
  const file = read('../ui/member.js');
  const box: Record<string, any> = {};
  vm.createContext(box);
  vm.runInContext(read('../ui/cycles.js'), box);
  const end = "})(typeof window !== 'undefined' ? window : this);";
  vm.runInContext(file.slice(0, file.indexOf(end) + end.length), box);
  return box.CrmBelts;
}

test('families see the next real belt test, on the server and on the page', () => {
  const page = belts();
  // [today, last promotion, first day of the test shown]
  const cases: Array<[string, string | null, string | null]> = [
    ['2027-01-09', null, '2027-03-12'],
    ['2027-01-10', null, '2027-03-12'],
    ['2027-02-22', '2026-12-19', '2027-03-12'],
    ['2027-03-12', '2026-12-19', '2027-03-12'],
    ['2027-03-13', '2026-12-19', '2027-03-12'],
    ['2027-03-13', '2027-03-12', '2027-05-21'], // promoted on the Friday
    ['2027-03-13', '2027-03-13', '2027-05-21'],
    ['2027-03-14', '2026-12-19', '2027-05-21'],
    ['2027-03-20', '2027-03-16', '2027-05-21'], // the promotion was typed in a few days late
    ['2027-05-10', '2027-05-08', '2027-07-30'], // promoted too close to the next test
    ['2027-08-01', null, '2027-10-01'],
    ['2027-10-23', null, '2027-12-17'],
    ['2027-12-18', '2027-12-17', null],
    ['2027-12-19', null, null],
    ['2028-01-10', null, null],
  ];
  for (const [today, promoted, expected] of cases) {
    const note = today + ' promoted ' + promoted;
    assert.equal(projectedTestDate('taekwondo', 0, promoted, today)?.date ?? null, expected, note);
    for (const stripes of [0, 3]) {
      const shown = page.stateFor({ role: 'student', programCode: 'songahm', rankId: 'white', stripes, lastPromotionOn: promoted }, { today });
      assert.equal(shown.projectedTestDate, expected, 'page ' + note);
    }
  }
  assert.equal(page.stateFor({ role: 'student', programCode: 'mini_tiger' }, { today: '2027-01-10' }).projectedTestDate, null, 'Mini Tigers have no belt test');
  assert.equal(page.stateFor({ role: 'student', programCode: 'songahm', rankKey: 'bb1' }, { today: '2027-01-10' }).projectedTestDate, null);
  assert.equal(page.stateFor({ role: 'student', programCode: 'goninja' }, { today: '2027-01-10' }).projectedTestDate, null);
});

test('the rank route uses the last belt promotion on file, not a Legacy level', async () => {
  const id = '00000000-0000-4000-8000-00000000c1c1';
  const staff = { role: 'staff', email: 'sample@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false } as unknown as Actor;
  await pool.query(`insert into families (id, display_name) values ($1, 'Sample family')`, [id]);
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $1, 'waunakee', 'Casey', 'Sample', 'active')`, [id]);
  for (const [rank, day] of [['songahm.white', '2026-08-22'], ['songahm.orange', '2026-10-17'], ['legacy.l1', '2026-12-01']]) {
    await pool.query(`insert into member_rank_events (member_id, rank_id, awarded_on, source) select $1, id, $2::date, 'staff' from ranks where canonical_id = $3`, [id, day, rank]);
  }
  assert.equal((await loadPortalRanks(pool as never, [id])).get(id)!.promotedOn, '2026-10-17');
  const body = (await getMemberRank(pool as never, staff, id)).body as Record<string, unknown>;
  assert.equal(body.projectedTestDate, projectedTestDate('taekwondo', 1, '2026-10-17')?.date ?? null);
});

test('the LVLUP cycle task list follows the cycle and the Go Ninja list keeps its own 8 weeks', () => {
  const box: Record<string, any> = {};
  vm.createContext(box);
  for (const file of ['cycles', 'task-pool-data', 'productivity']) vm.runInContext(read(`../ui/${file}.js`), box);
  const ui = box.CrmProductivity;
  const task = (brand: 'lvlup' | 'goninja', cycleWeek: number) => ({ id: 't', cadence: 'cycle', brand, cycleWeek } as unknown as ProdTask);
  const expect: Array<[string, 'lvlup' | 'goninja', number, string, string]> = [
    ['2026-12-25', 'lvlup', 8, '2026-10-19:w8', '2026-12-13'],
    ['2027-01-05', 'lvlup', 1, '2027-01-02:w1', '2027-01-10'],
    ['2027-01-05', 'lvlup', 0, '2027-01-02', '2027-03-14'],
    ['2027-12-21', 'lvlup', 0, '2027-12-20', '2028-02-13'],
    ['2026-12-25', 'goninja', 2, '2026-12-14:w2', '2026-12-27'],
    ['2027-02-08', 'goninja', 0, '2027-02-08', '2027-04-04'],
  ];
  for (const [day, brand, week, period, due] of expect) {
    const row = task(brand, week);
    assert.equal(periodKey(row, day), period);
    assert.equal(dueDate(row, day), due);
    assert.equal(ui.periodKey(row, day), period);
    assert.equal(ui.dueDate(row, day), due);
  }
  assert.equal(cycleWeekIndex('2027-12-17'), 11);
  assert.equal(cycleStart('2027-12-17'), '2027-10-04');
  assert.equal(ui.cycleWeekIndex('2027-12-17'), 11);
  assert.equal(ui.cycleWeekIndex('2026-12-25', 'goninja'), 2);
  assert.equal(scheduledOn(task('lvlup', 2), '2027-01-10'), false);
  assert.equal(scheduledOn(task('lvlup', 2), '2027-01-11'), true);
});

test('the pages load the list before anything that reads it, and nobody keeps a second copy', () => {
  for (const page of ['../index.html', '../preview/staff.html', '../preview/member.html']) {
    const html = read(page);
    assert.ok(html.indexOf('ui/cycles.js') > 0 && html.indexOf('ui/cycles.js') < html.indexOf('ui/rules.js'), page);
  }
  for (const file of ['../ui/rank-events.js', '../ui/rules.js', '../ui/studio-ops.js', '../src/cycles.ts', '../src/testing-participation.ts']) {
    assert.doesNotMatch(read(file), /'202[67]-(0[1-9]|1[0-2])-\d\d', '202[67]-/, file);
  }
});

test('migration 192 makes the tables match the list, twice over', async () => {
  const sql = read('../migrations/192_cycles_2027.sql');
  await pool.query(sql);
  await pool.query(sql);
  const cycles = await pool.query(`select cycle_no, theme, motto, start_on::text, test_from::text, test_on::text from curriculum_cycles order by start_on`);
  assert.deepEqual(cycles.rows, CYCLES.map(row => ({
    cycle_no: row.cycleNo, theme: row.theme, motto: row.motto, start_on: row.startOn, test_from: row.testFrom, test_on: row.testOn,
  })));
  const tests = await pool.query(`select id, test_on::text from testing_cycles where id = '2026-c6' or id like '2027-%' order by id`);
  assert.deepEqual(tests.rows, CYCLES.filter(row => row.year === 2027 || row.id === '2026-c6').map(row => ({ id: row.id, test_on: row.testOn })));
});
