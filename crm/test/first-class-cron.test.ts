/** The Worker has two timers. The 15-minute one must never run the daily jobs, which include billing. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../worker/src/index.ts';
import { firstClassKit, type Kit } from './first-class-kit.ts';

let kit: Kit;
before(async () => { kit = await firstClassKit('crm_fc_cron'); });
after(() => kit.pool.end());

const crons = JSON.parse(readFileSync(new URL('../worker/wrangler.jsonc', import.meta.url), 'utf8').match(/"crons":\s*(\[[^\]]*\])/)![1]) as string[];
async function ring(cron: string) {
  const work: Array<Promise<unknown>> = [];
  await worker.scheduled({ cron, scheduledTime: Date.now() }, kit.env({ DATABASE_URL: 'postgres://crm:crm@127.0.0.1:5432/crm_fc_cron' }), { waitUntil: promise => { work.push(promise); } });
  await Promise.all(work);
}

test('each timer runs its own work, whatever its text in the settings file', async () => {
  assert.equal(crons.length, 2);
  await ring(crons[1]);
  assert.equal(await kit.count('job_runs'), 0, 'the 15-minute timer starts no daily job');
  await ring(crons[0]);
  assert.ok(await kit.count('job_runs') > 0, 'the daily timer still does');
});
