/** Problems found while walking the merged release, on a real local database. Invented people, no network. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import { moveBillingDay } from '../src/billing-schedule.ts';
import { chicagoToday } from '../src/dates.ts';
import { deskToday } from '../src/desk-live.ts';
import { handlePaymentMethods } from '../src/flexible-payments.ts';
import { loadMember } from '../src/household.ts';
import { loadPaidPayment, saveOutsideMoneyBack } from '../src/money-back.ts';
import { withTx } from '../src/query.ts';
import { syncJourney } from '../src/scrapbook.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_release_money_test'); });
after(async () => { await w.pool.end(); });
beforeEach(() => w.reset());

const TODAY = chicagoToday();
const plus = (days: number) => new Date(Date.parse(TODAY) + days * 86400000).toISOString().slice(0, 10);
const owner: Actor = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };

async function back(kid: Kid, type: 'return' | 'chargeback' | 'refund', cents: number | null, n: number) {
  const transactionId = String((await w.item(kid, '2027-01-01')).gateway_transaction_id);
  const paid = (await loadPaidPayment(w.pool as any, { transactionId }))!;
  return withTx(w.pool as any, client => saveOutsideMoneyBack(client, paid, { claimKey: `back-${kid.member}-${n}`, type, transactionId: `7000000000${n}`, on: '2027-01-05', reason: 'Test', amountCents: cents }));
}

test('a dispute over part of a month asks for that part only, and the desk can close it with that part', async () => {
  const kid = await w.kid();
  await w.run();
  assert.equal(await back(kid, 'chargeback', 4000, 1), 4000);
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, item.amount_cents, item.fee_cents, item.total_cents], ['declined', 4000, 0, 4000]);
  assert.equal((await w.one(`select amount_cents from billing_charge_ledger where membership_id = $1`, [kid.membership])).amount_cents, 4000);
  await w.deskPaid(kid.family, '2027-01-08', 4000);
  await w.at('2027-01-08').run();
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
  assert.equal(w.charges.length, 1, 'the card was charged only the first time');
});

test('after a refund of part, a returned payment asks for the rest and not the whole month', async () => {
  const kid = await w.kid({ bank: true });
  await w.run();
  assert.equal(await back(kid, 'refund', 3000, 1), 3000);
  assert.equal((await w.item(kid, '2027-01-01')).status, 'charged', 'a refund is a choice');
  await back(kid, 'return', null, 2);
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, item.reason, item.total_cents], ['declined', 'payment_returned', 7000]);
});

test('a one-time price or skip goes along when staff move that payment to another day', async () => {
  const change = (kid: Kid, due: string, row: Record<string, unknown>) => w.pool.query(
    `insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, new_due_on, skip) values ($1, $2, 10000, $3, $4, $5)`,
    [kid.membership, due, row.cents ?? null, row.day ?? null, row.skip === true]);
  const open = async (kid: Kid) => (await w.rows(`select due_on::text as due, new_amount_cents as cents, new_due_on::text as day, skip from scheduled_payment_overrides where membership_id = $1 and undone_at is null`, [kid.membership]));
  const move = (kid: Kid) => withTx(w.pool as any, client => moveBillingDay(client, { scheduleId: kid.schedule, to: '2027-01-15' }));
  const [half, skipped, later, both] = [await w.kid({ dueOn: '2027-01-05' }), await w.kid({ dueOn: '2027-01-05' }), await w.kid({ dueOn: '2027-01-05' }), await w.kid({ dueOn: '2027-01-05' })];
  await change(half, '2027-01-05', { cents: 5000, day: '2027-01-09' });
  await change(skipped, '2027-01-05', { skip: true });
  await change(later, '2027-01-05', { day: '2027-01-09' });
  await change(both, '2027-01-05', { cents: 5000 });
  await change(both, '2027-01-15', { skip: true });
  for (const kid of [half, skipped, later]) await move(kid);
  assert.deepEqual(await open(half), [{ due: '2027-01-15', cents: 5000, day: null, skip: false }]);
  assert.deepEqual(await open(skipped), [{ due: '2027-01-15', cents: null, day: null, skip: true }]);
  assert.deepEqual(await open(later), [], 'the new day replaces the one-time day');
  await assert.rejects(move(both), (err: any) => err.code === 'one_time_change');
  assert.equal(await w.nextBill(both), '2027-01-05', 'nothing was changed');
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [both.membership]);
  await w.at('2027-01-15').run();
  assert.deepEqual(w.charges.map(row => [row.profile, row.cents]).sort(), [[half.profile, 5000], [later.profile, 10000]].sort());
});

test('a hold and a saved card say who really charges the student', async () => {
  const kid = await w.kid({ dueOn: plus(5) });
  const hold = async () => (await w.call(w.login(), 'POST', '/v1/members/pipeline/hold', { memberId: kid.member, reason: 'injury', resumeOn: plus(20) })).body;
  const resume = async () => (await w.call(w.login(), 'POST', '/v1/members/pipeline/resume', { memberId: kid.member })).body;
  const cards = async () => (await handlePaymentMethods({
    method: 'GET', parts: ['v1', 'payment-methods'], search: new URLSearchParams({ memberId: kid.member }), actor: owner, body: {}, pool: w.pool as any, env: ENV as any,
  })).body as any;
  // The school has no first billing day yet, so GymDesk charges.
  await w.pool.query(`update merchant_accounts set billing_start_on = null`);
  const held = await hold();
  assert.equal(held.gymdeskCharges, true);
  assert.ok(held.nextBillOn > plus(20), held.nextBillOn);
  assert.equal((await resume()).gymdeskCharges, true);
  assert.equal((await cards()).gymdeskDrafts, true);
  // A membership made here is unknown to GymDesk.
  await w.pool.query(`update imported_billing_schedules set source = 'crm' where id = $1`, [kid.schedule]);
  assert.equal((await hold()).gymdeskCharges, false);
  assert.equal((await resume()).gymdeskCharges, false);
  assert.deepEqual([(await cards()).gymdeskDrafts, (await cards()).tuitionDrafted], [false, false]);
});

test('trial conversion counts the trials who joined, not everybody who signed up', async () => {
  const day = TODAY.slice(0, 8) + '01';
  await w.pool.query('delete from leads');
  for (const status of ['trial_booked', 'trial_attended', 'trial_attended', 'converted']) {
    await w.pool.query(`insert into leads (location_id, guardian_name, trial_on, pipeline_status) values ('waunakee', 'Pat Sample', $1, $2)`, [day, status]);
  }
  for (let i = 0; i < 6; i += 1) await w.kid({ started: day });
  const month = ((await deskToday(w.pool as any, owner, new URLSearchParams())) as any).body.months.find((row: any) => row.key === TODAY.slice(0, 7));
  assert.deepEqual([month.trials, month.conversionPct], [4, 25]);
});

test('an event is on the journey after its day, and a canceled signup is not', async () => {
  const kid = await w.kid();
  const event = async (name: string, on: string) => (await w.one(`insert into events (location_id, name, event_type, starts_on, published) values ('waunakee', $1, 'camp', $2, true) returning id`, [name, on])).id;
  const signup = async (id: string) => (await w.one(`insert into event_registrations (event_id, member_id, family_id) values ($1, $2, $3) returning id`, [id, kid.member, kid.family])).id;
  const done = await signup(await event('Movie Night', plus(-3)));
  const called = await signup(await event('Lock-In', plus(-2)));
  const ahead = await event('Winter Camp', plus(9));
  await signup(ahead);
  const titles = async () => {
    await syncJourney(w.pool as any, await loadMember(w.pool as any, kid.member) as any);
    return (await w.rows(`select title from journey_milestones where member_id = $1 and source = 'event_registrations' and deleted_at is null order by 1`, [kid.member])).map(row => row.title);
  };
  assert.deepEqual(await titles(), ['Lock-In', 'Movie Night']);
  await w.pool.query(`update event_registrations set status = 'cancelled' where id = any($1::uuid[])`, [[done, called]]);
  // The family wrote on one of them, so it is theirs now.
  await w.pool.query(`update journey_milestones set member_edited = true, notes = 'So fun' where source_id = $1`, [done]);
  assert.deepEqual(await titles(), ['Movie Night']);
  await w.pool.query(`update events set starts_on = $2 where id = $1`, [ahead, TODAY]);
  assert.deepEqual(await titles(), ['Movie Night', 'Winter Camp']);
});
