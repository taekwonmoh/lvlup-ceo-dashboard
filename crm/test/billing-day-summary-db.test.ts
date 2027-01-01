/**
 * The Today card's billing day: every live run, single charge, and retry, from the ledger
 * and the bills as they stand. Invented families, a fake card network, a pinned clock.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleBillingActions } from '../src/billing-actions.ts';
import { handleDailyRecurringBilling } from '../src/daily-recurring-billing.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_billing_day_summary_test'); });
after(async () => { await w.pool.end(); });
beforeEach(() => w.reset());

const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
const lead = { role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: true, platformRole: 'school_lead', exp: 9e9 } as any;

const call = async (method: string, path: string, body: Record<string, unknown> = {}, actor: typeof owner = owner) => {
  const url = new URL('http://x' + path);
  const parts = url.pathname.split('/').filter(Boolean);
  const ctx = { method, parts, search: url.searchParams, actor, body, pool: w.pool as any, env: ENV as any, deps: w.deps() };
  const handler = parts[3] === 'runs' || parts[3] === 'run' ? handleDailyRecurringBilling : handleBillingActions;
  return (await handler(ctx as any)).body as any;
};

const ledgerPaid = async (location?: string) => w.one(
  `select count(*)::int as n, coalesce(sum(amount_cents), 0)::int as cents from billing_charge_ledger
    where period_on = $1::date and status = 'charged' ${location ? 'and location_id = $2' : ''}`,
  location ? ['2027-01-01', location] : ['2027-01-01'],
);

test('the day summary matches the ledger after a stopped morning, a later run, a single charge, and a retry', async () => {
  const paid = await w.kid({ name: 'Paid' });
  const left = await w.kid({ name: 'Left' });
  const declined = await w.kid({ name: 'Declined' });
  const retry = await w.kid({ name: 'Retry' });
  const other = await w.kid({ name: 'Other', location: 'eastmad' });
  w.answers.set(declined.profile, ['decline']);
  w.answers.set(retry.profile, ['decline', 'approve']);
  const morning = await w.run({}, { budgetMs: 0 });
  assert.ok(morning.leftoverCount >= 1, 'the morning run left bills');
  assert.equal(morning.chargedCount, 0);
  const afterStop = await call('GET', '/v1/admin/billing/runs');
  assert.equal(afterStop.today.chargedCount, 0);
  assert.ok(afterStop.today.leftoverCount >= 1);
  assert.equal(afterStop.today.laterRuns, false);

  const ready = async (location: string) => {
    const preview = await call('GET', `/v1/admin/billing/preview?location=${location}`);
    const charges = preview.lines.filter((line: any) => line.action === 'charge' && !line.blockedBy);
    return { expectedCount: charges.length, expectedCents: charges.reduce((sum: number, line: any) => sum + line.totalCents, 0) };
  };
  // One leftover is charged by hand, then the rest of Waunakee, then East Madison.
  const one = await call('GET', '/v1/admin/billing/preview?location=waunakee');
  const leftLine = one.lines.find((row: any) => row.scheduleId === left.schedule);
  await call('POST', `/v1/admin/billing/schedules/${left.schedule}/decide`, { action: 'charge_now', confirm: true, expectedCents: leftLine.totalCents, gymdeskSeen: [] });
  await w.run({ triggeredBy: 'manual', dryRun: false, confirm: true, locationIds: ['waunakee'], actorEmail: owner.email, ...(await ready('waunakee')) });
  await w.run({ triggeredBy: 'manual', dryRun: false, confirm: true, locationIds: ['eastmad'], actorEmail: owner.email, ...(await ready('eastmad')) });
  const retryItem = await w.item(retry, '2027-01-01');
  if (retryItem?.status === 'declined') {
    await call('POST', `/v1/admin/billing/items/${retryItem.id}/retry`, { confirm: true, expectedCents: Number(retryItem.total_cents) });
  }

  const day = (await call('GET', '/v1/admin/billing/runs')).today;
  const paidNow = await ledgerPaid();
  assert.equal(day.runDate, '2027-01-01');
  assert.equal(day.laterRuns, true);
  assert.equal(day.chargedCount, paidNow.n);
  assert.equal(day.chargedCents, paidNow.cents);
  assert.equal(day.leftoverCount, 0, 'leftovers charged later are not waiting');
  assert.equal(await w.ledger(paid, '2027-01-01'), 'charged');
  assert.equal(await w.ledger(other, '2027-01-01'), 'charged');

  const attention = await call('GET', '/v1/admin/billing/attention');
  const todayFailed = [...attention.items, ...attention.waiting].filter((row: any) => row.dueOn === '2027-01-01' && (row.status === 'declined' || row.status === 'error'));
  assert.equal(day.declinedCount, todayFailed.filter((row: any) => row.status === 'declined').length);
  assert.equal(day.errorCount, todayFailed.filter((row: any) => row.status === 'error').length);
  assert.equal(day.declinedCount, 1);
  assert.equal((await w.item(retry, '2027-01-01')).status, 'charged');

  const lines = (await call('GET', '/v1/admin/billing/runs/today')).lines;
  assert.equal(lines.filter((line: any) => line.status === 'charged').length, day.chargedCount);
  assert.equal(lines.filter((line: any) => line.status === 'leftover').length, 0);
  assert.ok(lines.some((line: any) => line.memberNames.includes('Retry') && line.status === 'charged'));

  const waunakee = (await call('GET', '/v1/admin/billing/runs', {}, lead)).today;
  const schoolPaid = await ledgerPaid('waunakee');
  assert.equal(waunakee.chargedCount, schoolPaid.n);
  assert.equal(waunakee.schools.eastmad, undefined);
  assert.equal(waunakee.chargedCount, day.schools.waunakee.chargedCount);
});

test('a continuation run the same day is in the day total, and leftover drops to none', async () => {
  await w.kid({ name: 'One' });
  await w.kid({ name: 'Two' });
  const first = await w.run({}, { budgetMs: 0 });
  assert.equal(first.leftoverCount, 2);
  const paused = (await call('GET', '/v1/admin/billing/runs')).today;
  assert.equal(paused.chargedCount, 0);
  assert.equal(paused.leftoverCount, 2);
  assert.equal(paused.laterRuns, false);
  // A same-day continuation is another live cron run, the way the 5-minute timer finishes leftovers.
  await w.run({ triggeredBy: 'cron' });
  const done = (await call('GET', '/v1/admin/billing/runs')).today;
  const paid = await ledgerPaid();
  assert.equal(done.laterRuns, true);
  assert.equal(done.chargedCount, 2);
  assert.equal(done.chargedCount, paid.n);
  assert.equal(done.chargedCents, paid.cents);
  assert.equal(done.leftoverCount, 0);
});

test('before any run today the day summary is empty, and tomorrow is still the next run', async () => {
  await w.kid();
  const list = await call('GET', '/v1/admin/billing/runs');
  assert.equal(list.today, null);
  const empty = await call('GET', '/v1/admin/billing/runs/today');
  assert.deepEqual([empty.chargedCount, empty.leftoverCount, empty.lines], [0, 0, []]);
});
