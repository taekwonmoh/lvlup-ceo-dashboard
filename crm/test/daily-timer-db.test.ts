/** The two morning timers on a real database with a fake card network: each day is billed once. Invented people only. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { runDailyTimer } from '../src/daily-timer.ts';
import { ENV, makeWorld, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_daily_timer_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => { await w.reset(); });

const OLD = ['0 12 * * *'];
const BOTH = ['0 11 * * *', '0 12 * * *'];

/** The timers of one morning, each a few seconds late. Returns what the log said. */
async function morning(day: string, crons: string[], over: Record<string, unknown> = {}, pool: unknown = w.pool) {
  w.at(day);
  const said: string[] = [];
  const [log, error] = [console.log, console.error];
  console.log = console.error = (line: string) => { said.push(line); };
  try {
    for (const cron of crons) {
      const at = Date.parse(`${day}T${cron.split(' ')[1]}:00:00Z`);
      await runDailyTimer({ cron, scheduledTime: at }, pool as any, ENV as any, w.deps({ now: new Date(at + 4000), ...over }));
    }
  } finally { console.log = log; console.error = error; }
  return said.map(line => JSON.parse(line)).map(line => line.event === 'daily_job' ? `${line.job} ${line.status}` : `${line.event}${line.what ? ' ' + line.what : ''}`);
}
const paid = () => w.charges.map(charge => charge.at);
const billing = () => w.one(`select run_on::text as on, status, attempts from job_runs where job = 'billing'`);

test('in winter the 5 AM timer leaves no trace and 6 AM bills once', async () => {
  await w.kid({ dueOn: '2027-01-05' });
  assert.deepEqual(await morning('2027-01-05', [BOTH[0]]), ['daily_jobs_other_timer early']);
  assert.deepEqual([paid(), await billing()], [[], undefined]);
  await morning('2027-01-05', [BOTH[1]]);
  assert.deepEqual([paid(), await billing()], [['2027-01-05'], { on: '2027-01-05', status: 'done', attempts: 1 }]);
});

test('in summer 6 AM bills and the 7 AM timer does nothing, also when 6 AM left something', async () => {
  await w.kid({ dueOn: '2027-07-05' });
  const said = await morning('2027-07-05', BOTH);
  assert.deepEqual([said.at(-1), said.filter(line => line === 'billing done').length], ['daily_jobs_other_timer late', 1]);
  assert.deepEqual([paid(), (await billing()).attempts], [['2027-07-05'], 1]);
  // Out of time before the first charge: 7 AM still does nothing. The 5-minute timer continues it.
  await w.reset();
  await w.kid({ dueOn: '2027-07-05' });
  await morning('2027-07-05', BOTH, { budgetMs: 0 });
  assert.deepEqual([paid(), (await billing()).status, (await billing()).attempts], [[], 'partial', 1]);
});

test('over both clock changes a bill due each day is taken on its day, once', async () => {
  for (const days of [['2027-03-13', '2027-03-14', '2027-03-15'], ['2027-11-06', '2027-11-07', '2027-11-08']]) {
    await w.reset();
    for (const day of days) await w.kid({ dueOn: day });
    for (const day of days) await morning(day, BOTH);
    assert.deepEqual(paid(), days);
  }
});

test('a release with this code and only the old timer still bills every day', async () => {
  await w.kid({ dueOn: '2027-01-05' });
  await morning('2027-01-05', OLD);
  assert.deepEqual(paid(), ['2027-01-05']);
  await w.reset();
  await w.kid({ dueOn: '2027-07-05' });
  const said = await morning('2027-07-05', OLD);
  assert.deepEqual([said[0], paid()], ['daily_jobs_late', ['2027-07-05']]);
  // The same timer once more, by hand or a retry.
  assert.deepEqual(await morning('2027-07-05', OLD), ['daily_jobs_other_timer late']);
  assert.equal(w.charges.length, 1);
});

test('a 6 AM run that died before billing is finished at 7 AM', async () => {
  await w.kid({ dueOn: '2027-07-05' });
  await w.pool.query(`insert into job_runs (job, run_on) values ('transfers', '2027-07-05')`);
  await morning('2027-07-05', [BOTH[1]]);
  assert.deepEqual(paid(), ['2027-07-05']);
});

test('when it cannot be read whether billing started, the jobs run and still charge nobody twice', async () => {
  await w.kid({ dueOn: '2027-07-05' });
  const blind = { query: async (sql: string, params: any) => { if (/^select 1 from job_runs/.test(sql)) throw new Error('gone'); return w.pool.query(sql, params); }, connect: () => w.pool.connect() };
  await morning('2027-07-05', [BOTH[1]], {}, blind);
  assert.deepEqual(paid(), ['2027-07-05']);
  assert.ok((await morning('2027-07-05', [BOTH[1]], {}, blind)).slice(1).every(line => / already_done$/.test(line)));
  assert.equal(w.charges.length, 1);
});

test('two copies of the 6 AM timer at the same moment charge once', async () => {
  await w.kid({ dueOn: '2027-07-05' });
  await Promise.all([morning('2027-07-05', [BOTH[0]]), morning('2027-07-05', [BOTH[0]])]);
  assert.deepEqual([paid(), (await billing()).attempts], [['2027-07-05'], 1]);
});
