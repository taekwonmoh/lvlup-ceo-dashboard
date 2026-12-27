/** The daily jobs start at 6:00 AM in Wisconsin all year, from two UTC timers. No database here. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { nextRun, TIMER_HOURS_UTC } from '../src/billing-next-run.ts';
import { dailyTimer, runDailyTimer } from '../src/daily-timer.ts';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const CRONS = TIMER_HOURS_UTC.map(hour => `0 ${hour} * * *`);
const [ELEVEN, TWELVE] = CRONS;
const wall = (at: Date) => at.toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(/\u202f/g, ' ');
/** The timer that goes off at this moment, with the code starting `late` ms after it. */
const fires = (iso: string, late = 0, over: Record<string, unknown> = {}) => {
  const at = Date.parse(iso);
  return dailyTimer({ cron: `0 ${new Date(at).getUTCHours()} * * *`, scheduledTime: at, ...over } as any, new Date(at + late));
};

const settings = (file: string) => new URL('../worker/' + file, import.meta.url);
/** The timers in a settings file that go off once a day. Lines that are only a comment do not count. */
const dailyCrons = (file: string) => {
  const text = readFileSync(settings(file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const list = JSON.parse(text.match(/"crons"\s*:\s*(\[[^\]]*\])/)?.[1] || '[]') as string[];
  return list.filter(cron => /^\d+ \d+ /.test(cron)).sort();
};

test('the timers that are set up are the ones the code expects', () => {
  for (const file of ['wrangler.jsonc', 'wrangler.production.jsonc.example']) assert.deepEqual(dailyCrons(file), CRONS, file);
});

// Git does not keep this file. It is only in the folder a release is made from.
const REAL = 'wrangler.production.jsonc';
test('the real production file has both daily timers and the one every 5 minutes', { skip: !existsSync(settings(REAL)) && 'not in this folder' }, () => {
  const say = 'Put "crons": ["0 11 * * *", "0 12 * * *", "*/5 * * * *"] in worker/' + REAL;
  assert.deepEqual(dailyCrons(REAL), CRONS, say);
  assert.ok(readFileSync(settings(REAL), 'utf8').replace(/^\s*\/\/.*$/gm, '').includes('"*/5 * * * *"'), say);
});

test('every day for three years exactly one timer runs the jobs, at 6:00 AM, however late the code starts', () => {
  const seen = { early: 0, late: 0 };
  for (let day = Date.parse('2026-12-26'); day < Date.parse('2029-12-31'); day += DAY) {
    for (const wait of [-2000, 0, 14 * MIN, 59 * MIN, 3 * 60 * MIN]) {
      const what = TIMER_HOURS_UTC.map(hour => {
        const at = new Date(day + hour * 60 * MIN);
        const answer = dailyTimer({ cron: `0 ${hour} * * *`, scheduledTime: at.getTime() }, new Date(at.getTime() + wait));
        // Without the time the timer was set for, the answer is the same.
        assert.equal(dailyTimer({ cron: `0 ${hour} * * *` }, new Date(at.getTime() + wait)), answer);
        if (answer === 'run') assert.match(wall(at), / 6:00 AM$/);
        return answer;
      });
      assert.ok(String(what) === 'early,run' || String(what) === 'run,late', `${new Date(day).toISOString()} ${what}`);
      seen[what[0] === 'early' ? 'early' : 'late'] += 1;
    }
  }
  assert.ok(seen.early > 1000 && seen.late > 1000);
});

test('the two clock-change Sundays', () => {
  // Summer time starts March 14, 2027, and ends November 7.
  assert.deepEqual(['2027-03-13T11:00Z', '2027-03-13T12:00Z', '2027-03-14T11:00Z', '2027-03-14T12:00Z'].map(at => fires(at)), ['early', 'run', 'run', 'late']);
  assert.deepEqual(['2027-11-06T11:00Z', '2027-11-06T12:00Z', '2027-11-07T11:00Z', '2027-11-07T12:00Z'].map(at => fires(at)), ['run', 'late', 'early', 'run']);
});

test('a time that is missing or makes no sense never loses the day, and never starts the jobs at 5 AM', () => {
  for (const scheduledTime of [undefined, null, NaN, Infinity, 0, -1, 1e20, 1_800_000_000, '2027-01-05', '2020-01-01T12:00Z', Date.parse('2027-01-04T12:00Z'), Date.parse('2027-01-05T09:00Z'), Date.parse('2030-01-01T11:00Z')]) {
    const say = String(scheduledTime);
    assert.equal(fires('2027-01-05T12:00Z', 5000, { scheduledTime }), 'run', say);
    assert.equal(fires('2027-01-05T11:00Z', 5000, { scheduledTime }), 'early', say);
    assert.equal(fires('2027-07-05T11:00Z', 5000, { scheduledTime }), 'run', say);
    assert.equal(fires('2027-07-05T12:00Z', 5000, { scheduledTime }), 'late', say);
  }
});

test('a timer that comes on another day does not start the jobs before 6 AM of that day', () => {
  // Set for Monday 6 AM, delivered Tuesday at 3 AM. At 9 AM it counts as Tuesday's.
  assert.equal(fires('2027-01-04T12:00Z', 21 * 60 * MIN), 'early');
  assert.equal(fires('2027-01-04T12:00Z', 27 * 60 * MIN), 'run');
});

test('only a timer that goes off once a day counts, whatever the time', () => {
  for (const at of ['2027-01-05T12:00Z', '2027-07-05T11:00Z', '2027-07-05T12:00Z']) {
    for (const cron of ['*/5 * * * *', '* * * * *', '0 * * * *', '0 */6 * * *', '0 12 * * 1', '0 12 1 * *', '', undefined, null]) assert.equal(fires(at, 0, { cron }), 'unknown', String(cron));
  }
});

test('the wrong timer, or one that is not known, never asks the database for anything before 7 AM', async () => {
  const pool = { query: () => assert.fail('asked the database'), connect: () => assert.fail('asked the database') } as any;
  const said: any[] = [];
  const [log, error] = [console.log, console.error];
  console.log = console.error = (line: string) => { said.push(JSON.parse(line)); };
  try {
    const at = (iso: string) => ({ scheduledTime: Date.parse(iso) });
    await runDailyTimer({ cron: ELEVEN, ...at('2027-01-05T11:00Z') }, pool, {} as any, { now: new Date('2027-01-05T11:00:03Z') });
    await runDailyTimer({ cron: '*/5 * * * *', ...at('2027-01-05T12:00Z') }, pool, {} as any, { now: new Date('2027-01-05T12:00:03Z') });
    await runDailyTimer({}, pool, {} as any, { now: new Date('2027-01-05T12:00:03Z') });
  } finally { console.log = log; console.error = error; }
  assert.deepEqual(said.map(line => [line.event, line.cron]), [['daily_jobs_other_timer', ELEVEN], ['unknown_timer', '*/5 * * * *'], ['unknown_timer', '']]);
});

test('the next run is 6:00 AM in Wisconsin, with its own date, all year', () => {
  const next = (iso: string) => nextRun(new Date(iso));
  assert.deepEqual(next('2027-01-04T11:59:59.999Z'), { on: '2027-01-04', at: '2027-01-04T12:00:00.000Z' });
  assert.deepEqual(next('2027-01-04T12:00Z'), { on: '2027-01-05', at: '2027-01-05T12:00:00.000Z' });
  // 9 PM in Wisconsin is already the next day in UTC.
  assert.equal(next('2027-01-05T03:00Z').on, '2027-01-05');
  assert.deepEqual(next('2027-07-04T10:59:59.999Z'), { on: '2027-07-04', at: '2027-07-04T11:00:00.000Z' });
  // Between the two timers in summer the run is over.
  for (const now of ['2027-07-04T11:00Z', '2027-07-04T11:30Z', '2027-07-04T12:00Z']) assert.deepEqual(next(now), { on: '2027-07-05', at: '2027-07-05T11:00:00.000Z' });
  // The Saturdays before, and the Sundays the clocks change.
  assert.deepEqual(next('2027-03-13T12:00Z'), { on: '2027-03-14', at: '2027-03-14T11:00:00.000Z' });
  assert.deepEqual(next('2027-03-14T11:00Z'), { on: '2027-03-15', at: '2027-03-15T11:00:00.000Z' });
  assert.deepEqual(next('2027-11-06T11:00Z'), { on: '2027-11-07', at: '2027-11-07T12:00:00.000Z' });
  assert.deepEqual(next('2027-11-07T11:30Z'), { on: '2027-11-07', at: '2027-11-07T12:00:00.000Z' });
  assert.deepEqual(next('2027-11-07T12:00Z'), { on: '2027-11-08', at: '2027-11-08T12:00:00.000Z' });
  for (let now = Date.parse('2026-12-31'); now < Date.parse('2028-01-02'); now += 20 * MIN) {
    const { on, at } = nextRun(new Date(now));
    const [, month, day] = on.split('-').map(Number);
    assert.match(wall(new Date(at)), new RegExp(`^${month}/${day}, 6:00 AM$`));
    assert.ok(Date.parse(at) > now && Date.parse(at) - now <= 25 * 60 * MIN);
    // The timer that goes off then does the work.
    assert.equal(fires(at), 'run');
  }
});
