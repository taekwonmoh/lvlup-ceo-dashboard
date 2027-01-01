/** The Worker has two daily timers and a 5-minute one. The 5-minute one checks students in and sends free class messages. It must never start the daily jobs. It continues billing only after a pause for time. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runTimer } from '../worker/src/timers.ts';
import { firstClassKit, type Kit } from './first-class-kit.ts';

let kit: Kit;
before(async () => { kit = await firstClassKit('crm_fc_cron'); });
after(() => kit.pool.end());

const crons = JSON.parse(readFileSync(new URL('../worker/wrangler.jsonc', import.meta.url), 'utf8').match(/"crons":\s*(\[[^\]]*\])/)![1]) as string[];
const ring = (cron: string) => runTimer({ cron }, kit.pool as never, kit.env(), { now: new Date('2027-01-05T12:00:05Z') });

test('each timer runs its own work, whatever its text in the settings file', async () => {
  assert.deepEqual(crons, ['0 11 * * *', '0 12 * * *', '*/5 * * * *']);
  // At 6 AM on a winter morning, when the daily jobs are due.
  await ring(crons[2]);
  assert.equal(await kit.count('job_runs'), 0, 'the 5-minute timer starts no daily job');
  await ring(crons[0]);
  assert.equal(await kit.count('job_runs'), 0, 'and neither does the timer of the other season');
  await ring(crons[1]);
  assert.ok(await kit.count('job_runs') > 0, 'the daily timer still does');
});

test('the 5-minute timer looks for both kinds of work, and one going wrong does not stop the other', async () => {
  const asked: string[] = [];
  const broken = { query: async (sql: string, params?: unknown[]) => {
    asked.push(sql);
    if (!asked.some(sql => sql.includes('first_class_settings'))) throw new Error('made up failure');
    return (kit.pool as any).query(sql, params);
  }, connect: () => kit.pool.connect() };
  const error = console.error;
  const said: string[] = [];
  console.error = (line: string) => { said.push(line); };
  try { await runTimer({ cron: crons[2] }, broken as never, kit.env({ CHECKIN_ENABLED: '1' })); } finally { console.error = error; }
  assert.ok(said.some(line => line.includes('auto_checkin') && line.includes('made up failure')), JSON.stringify(said));
  assert.ok(asked.some(sql => sql.includes('first_class_settings')), 'the free class messages were still looked for');
});
