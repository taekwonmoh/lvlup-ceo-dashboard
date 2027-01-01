/**
 * A billing day that pauses for time continues on the next tick until nobody is left.
 * Invented families, a fake card network, no live Authorize.net.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { continueBillingToday } from '../src/daily-jobs.ts';
import { CHARGE_CAP } from '../src/daily-recurring-billing.ts';
import { runTimer, AUTO_CHECKIN_CRON } from '../worker/src/timers.ts';
import { ENV, makeWorld, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_billing_continue_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => { await w.reset(); });

const kids = async (n: number, over: { location?: string; decline?: boolean } = {}) => {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const kid = await w.kid({ location: over.location, name: `Kid${i}` });
    if (over.decline) w.answers.set(kid.profile, ['decline']);
    out.push(kid);
  }
  return out;
};
const chargedOnce = () => {
  const seen = new Map<string, number>();
  for (const charge of w.charges) seen.set(charge.profile, (seen.get(charge.profile) || 0) + 1);
  return [...seen.values()].every(n => n === 1) && seen.size === w.charges.length;
};
const billing = () => w.one(`select status, attempts, detail from job_runs where job = 'billing'`);

test('a large run that pauses for the charge cap continues until leftover is 0, and nobody is charged twice', async () => {
  const all = await kids(12);
  const first = await w.run({}, { chargeCap: 5 });
  assert.deepEqual([first.chargedCount, first.leftoverCount, /out_of_time/.test(first.errorSummary || '')], [5, 7, true]);
  assert.equal(w.charges.length, 5);
  await w.pool.query(`insert into job_runs (job, run_on, status, detail) values ('billing', '2027-01-01', 'partial', $1::jsonb)`, [JSON.stringify({ leftoverCount: 7, errorSummary: first.errorSummary })]);

  const second = await continueBillingToday(w.pool as any, ENV as any, w.deps({ chargeCap: 5 }));
  assert.equal(second?.detail.chargedCount, 5);
  assert.equal(w.charges.length, 10);

  const third = await continueBillingToday(w.pool as any, ENV as any, w.deps({ chargeCap: 5 }));
  assert.equal(third?.detail.chargedCount, 2);
  assert.equal(third?.detail.leftoverCount, 0);
  assert.equal(w.charges.length, 12);
  assert.equal(chargedOnce(), true);
  for (const kid of all) assert.equal(await w.ledger(kid, '2027-01-01'), 'charged');

  const again = await continueBillingToday(w.pool as any, ENV as any, w.deps({ chargeCap: 5 }));
  assert.equal(again, null);
  assert.equal(w.charges.length, 12);
  assert.equal((await billing()).status, 'done');
});

test('the 5-minute timer continues leftovers and still does not start a day whose billing never began', async () => {
  await kids(4);
  await runTimer({ cron: AUTO_CHECKIN_CRON }, w.pool as any, ENV as any, w.deps());
  assert.equal(w.charges.length, 0, 'no morning run yet, so the 5-minute timer charges nobody');

  const first = await w.run({}, { chargeCap: 2 });
  assert.equal(first.leftoverCount, 2);
  await w.pool.query(`insert into job_runs (job, run_on, status) values ('billing', '2027-01-01', 'partial')`);
  await runTimer({ cron: AUTO_CHECKIN_CRON }, w.pool as any, ENV as any, w.deps());
  assert.equal(w.charges.length, 4);
  assert.equal(chargedOnce(), true);
});

test('declines still stop a school, and a continuation does not charge the bills that stop left', async () => {
  await kids(11, { decline: true });
  const east = await w.kid({ location: 'eastmad' });
  const first = await w.run();
  assert.deepEqual([first.declinedCount, first.leftoverCount, first.chargedCount], [8, 3, 1]);
  assert.equal(await w.ledger(east, '2027-01-01'), 'charged');
  await w.pool.query(`insert into job_runs (job, run_on, status, detail) values ('billing', '2027-01-01', 'partial', '{}'::jsonb)`);
  w.answers.clear();
  const next = await continueBillingToday(w.pool as any, ENV as any, w.deps());
  assert.equal(next, null, 'a decline stop is not a pause for time');
  assert.equal(w.charges.length, 9);
});

test('a continuation that then hits eight declines stops that school and still finishes the others', async () => {
  await kids(11, { decline: true });
  const eastKids = await kids(4, { location: 'eastmad' });
  const first = await w.run({}, { budgetMs: 0 });
  assert.equal(first.chargedCount, 0);
  await w.pool.query(`insert into job_runs (job, run_on, status) values ('billing', '2027-01-01', 'partial')`);
  let guard = 0;
  while (await continueBillingToday(w.pool as any, ENV as any, w.deps()) && guard++ < 5) { /* until nothing more to continue */ }
  for (const kid of eastKids) assert.equal(await w.ledger(kid, '2027-01-01'), 'charged');
  assert.equal((await w.one(`select count(*)::int as n from recurring_billing_items where location_id = 'waunakee'`)).n, 8);
  assert.equal(chargedOnce(), true);
  assert.equal(await continueBillingToday(w.pool as any, ENV as any, w.deps()), null);
});

test('the daily limit still waits until tomorrow, and a continuation does not take those bills', async () => {
  await kids(3);
  await w.pool.query(`update merchant_accounts set billing_day_cap_cents = 20000 where location_id = 'waunakee'`);
  const first = await w.run();
  assert.deepEqual([first.leftoverCount, first.chargedCount], [1, 2]);
  await w.pool.query(`insert into job_runs (job, run_on, status) values ('billing', '2027-01-01', 'partial')`);
  assert.equal(await continueBillingToday(w.pool as any, ENV as any, w.deps()), null);
  assert.equal(w.charges.length, 2);
});

test('an owner request with waitUntil answers before the charges finish, and the same run still charges each bill once', async () => {
  const all = await kids(4);
  const pending: Promise<unknown>[] = [];
  const look = await w.call(w.login(), 'GET', '/v1/admin/billing/preview?location=waunakee');
  const started = Date.now();
  const answer = await dispatchWait(look.body.totals, pending);
  const startedBody = answer.body as { id: string; running: boolean };
  assert.equal(answer.status, 202);
  assert.equal(startedBody.running, true);
  assert.ok(Date.now() - started < 2000, 'the owner is not left waiting on the charges');
  assert.equal(w.charges.length, 0, 'the answer goes out before the first charge');
  await Promise.all(pending);
  assert.equal(w.charges.length, 4);
  assert.equal(chargedOnce(), true);
  for (const kid of all) assert.equal(await w.ledger(kid, '2027-01-01'), 'charged');
  const done = await w.call(w.login(), 'GET', `/v1/admin/billing/runs/${startedBody.id}`);
  assert.equal(done.body.running, false);
  assert.equal(done.body.chargedCount, 4);
});

async function dispatchWait(totals: { readyCount?: number; chargeCount: number; readyCents?: number; totalCents: number }, pending: Promise<unknown>[]) {
  const { handleDailyRecurringBilling } = await import('../src/daily-recurring-billing.ts');
  return await handleDailyRecurringBilling({
    method: 'POST', parts: ['v1', 'admin', 'billing', 'run'], search: new URLSearchParams(),
    actor: { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any,
    body: { dryRun: false, confirm: true, locationId: 'waunakee', expectedCount: totals.readyCount ?? totals.chargeCount, expectedCents: totals.readyCents ?? totals.totalCents },
    pool: w.pool as any, env: ENV as any, deps: w.deps(),
    waitUntil: promise => { pending.push(promise); },
  });
}

test('an owner run that pauses is continued the same way, and a second continuation charges nobody twice', async () => {
  const all = await kids(6);
  const paused = await w.run({ triggeredBy: 'manual', dryRun: false, confirm: true, locationIds: ['waunakee'] }, { chargeCap: 2 });
  assert.equal(paused.leftoverCount, 4);
  assert.equal((await billing())?.status, 'partial');
  await continueBillingToday(w.pool as any, ENV as any, w.deps({ chargeCap: 10 }));
  assert.equal(w.charges.length, 6);
  assert.equal(chargedOnce(), true);
  for (const kid of all) assert.equal(await w.ledger(kid, '2027-01-01'), 'charged');
  assert.equal(await continueBillingToday(w.pool as any, ENV as any, w.deps()), null);
  assert.equal(CHARGE_CAP, 450);
});

test('a 400-payment day with a 2.7 s gateway finishes in one run under the budget', { timeout: 480_000 }, async () => {
  const all = await kids(400);
  const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const slow = (async (env: unknown, body: unknown) => {
    await delay(2700);
    return (w.deps().attemptCharge as any)(env, body);
  }) as any;
  const started = Date.now();
  const run = await w.run({}, { attemptCharge: slow, chargeConcurrency: 5 });
  const elapsed = Date.now() - started;
  const sequential = 400 * 2700;
  console.log(JSON.stringify({ event: 'billing_timing', payments: 400, gatewayMs: 2700, concurrency: 5, elapsedMs: elapsed, sequentialMs: sequential, charged: run.chargedCount, leftover: run.leftoverCount }));
  assert.equal(run.chargedCount, 400);
  assert.equal(run.leftoverCount, 0);
  assert.equal(w.charges.length, 400);
  assert.equal(chargedOnce(), true);
  assert.ok(elapsed < 10 * 60_000, `finished in ${elapsed} ms, sequential would be ${sequential} ms`);
  assert.ok(elapsed < sequential / 3, `concurrency should beat sequential: ${elapsed} vs ${sequential}`);
  for (const kid of all) assert.equal(await w.ledger(kid, '2027-01-01'), 'charged');
});
