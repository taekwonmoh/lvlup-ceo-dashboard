/**
 * Past due, Still to come, and the sales tax report on a real local database: one rule each, and the
 * same number on every page. Invented families only. No network.
 */
import { randomUUID } from 'node:crypto';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { salesTaxReport } from '../src/accounting-export.ts';
import { liveFinancialsSummary } from '../src/financials-live.ts';
import { listFailedPayments, handleFailedPayments } from '../src/failed-payments.ts';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { applyDueTransfers } from '../src/membership-lifecycle.ts';
import { stillToCome } from '../src/still-to-come.ts';
import { handleTuitionCredits } from '../src/tuition-credit-routes.ts';
import { unpaidGymdeskFailures } from '../src/gymdesk-unpaid.ts';
import { chicagoToday } from '../src/dates.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
let ref = 0;
const TODAY = chicagoToday();
const person = (over: Record<string, unknown> = {}) => ({ role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9, ...over }) as any;
const owner = person();
const ALL = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];

before(async () => { w = await makeWorld('crm_owner_money_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate billing_dunning, scheduled_payment_overrides, imported_shop_orders, imported_pro_shop_sales, holds, membership_transfers, tuition_credits, tuition_credit_events, scheduled_cancellations cascade');
});

const add = async (table: string, row: Record<string, unknown>) => {
  const names = Object.keys(row);
  await w.pool.query(`insert into ${table} (${names.join(', ')}) values (${names.map((_, i) => '$' + (i + 1)).join(', ')})`, Object.values(row));
};
const order = (over: Record<string, unknown>) => add('imported_shop_orders', { location_id: 'waunakee', gymdesk_ref: `or:${++ref}`, sold_on: '2026-11-12', amount_cents: 2000, tax_cents: 110, total_cents: 2110, status: 'paid', ...over });
const payment = (over: Record<string, unknown>) => add('imported_payments', { location_id: 'waunakee', gymdesk_member_id: '501', gymdesk_ref: `pay:${++ref}`, paid_on: '2026-11-10', status: 'paid', kind: 'membership', amount_cents: 10000, ...over });
const NOW = () => new Date(w.today() + 'T18:00:00Z');
const failed = () => listFailedPayments(w.pool as any, {} as any, ALL, NOW());

test('a declined bill is past due once, and paying it two days later takes it off', async () => {
  const kid = await w.kid({ name: 'Late' });
  w.answers.set(kid.profile, ['decline', 'decline']);
  await w.run();
  const one = await failed();
  assert.deepEqual([one.pastDue.cents, one.pastDue.count, one.pastDue.families, one.pastDue.bySchool.waunakee.cents], [10000, 1, 1, 10000]);
  // The second try is about the same bill.
  await w.at('2027-01-04').run();
  assert.deepEqual([(await failed()).pastDue.cents, (await failed()).pastDue.count], [10000, 1]);
  // The page and the number are the same list.
  const page = await failed();
  assert.equal(page.payments.reduce((sum, row) => sum + row.owedCents, 0), page.pastDue.cents);
  assert.equal(page.cards.reduce((sum, card) => sum + card.owedCents, 0), page.pastDue.cents);
  await w.at('2027-01-06').deskPaid(kid.family, '2027-01-06', 10000);
  assert.equal((await failed()).pastDue.cents, 0);
  await w.at('2027-01-07').run();
  assert.deepEqual([(await failed()).pastDue.cents, (await failed()).families], [0, 0]);
});

test('an old GymDesk follow-up that was paid since stays on the list and is not owed', async () => {
  const kid = await w.kid({ name: 'Old', dueOn: '2027-01-20' });
  await add('billing_dunning', { location_id: 'waunakee', member_id: kid.member, membership_id: kid.membership, invoice_number: 'inv-old', attempt: 1, last_attempt_on: '2026-12-20', membership_status: 'active', amount_cents: 5000, status: 'open', first_failed_on: '2026-12-20', decline_reason: 'Declined.' });
  assert.equal((await failed()).pastDue.cents, 5000);
  await w.gymdeskPaid(kid, '2026-12-22', 5000);
  const after = await failed();
  assert.deepEqual([after.pastDue.cents, after.payments.length], [0, 1]);
  assert.match(after.payments[0].note || '', /came in since/);
});

test('a GymDesk failure is on its own line, and is gone when a later payment covers it', async () => {
  const kid = await w.kid({ name: 'Gym', dueOn: '2027-01-20' });
  await w.gymdeskPaid(kid, '2026-12-10', 10000, { status: 'failed' });
  await w.gymdeskPaid(kid, '2026-12-12', 10000, { status: 'failed' });
  // Two people with no GymDesk number are two people.
  await payment({ gymdesk_member_id: '', billed_to: 'First Person', status: 'failed', paid_on: '2026-12-11', amount_cents: 3000 });
  await payment({ gymdesk_member_id: '', billed_to: 'Second Person', status: 'failed', paid_on: '2026-12-11', amount_cents: 3000 });
  const list = await unpaidGymdeskFailures(w.pool as any, ALL, '2027-01-01');
  assert.deepEqual(list.map(row => [row.memberName, row.amountCents]).sort(), [['First Person', 3000], ['Gym Sample', 10000], ['Second Person', 3000]]);
  await w.gymdeskPaid(kid, '2026-12-14', 10000);
  assert.deepEqual((await unpaidGymdeskFailures(w.pool as any, ALL, '2027-01-01')).map(row => row.memberName), ['First Person', 'Second Person']);
  assert.equal((await failed()).pastDue.cents, 0);
});

test('a GymDesk failure stays on the list when somebody else pays, or the next month is paid', async () => {
  const names = async (day = '2026-12-25') => (await unpaidGymdeskFailures(w.pool as any, ALL, day)).map(row => row.memberName).sort();
  // GymDesk calls everybody it has no number for the same thing.
  await payment({ gymdesk_member_id: 'no-number', billed_to: 'First Person', status: 'failed', paid_on: '2026-12-10', amount_cents: 3000 });
  await payment({ gymdesk_member_id: 'no-number', billed_to: 'Other Person', paid_on: '2026-12-20', amount_cents: 20000 });
  assert.deepEqual(await names(), ['First Person']);
  await payment({ gymdesk_member_id: 'no-number', billed_to: 'first person ', paid_on: '2026-12-21', amount_cents: 3000 });
  assert.deepEqual(await names(), []);
  const kid = await w.kid({ name: 'Owes', dueOn: '2027-01-10' });
  const mine = { gymdesk_member_id: kid.gymdesk, member_id: kid.member };
  await payment({ ...mine, status: 'failed', paid_on: '2026-11-10', scheduled_on: '2026-11-10', invoice_ref: 'NOV' });
  await payment({ ...mine, paid_on: '2026-12-10', scheduled_on: '2026-12-10', invoice_ref: 'DEC' });
  assert.deepEqual(await names(), ['Owes Sample']);
  // A month the CRM billed is another month too.
  await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = '2026-12-24' where id = $1`, [kid.schedule]);
  for (const school of ['waunakee']) await w.startOn(school, '2026-12-20');
  await w.at('2026-12-24').run();
  assert.equal(w.charges.length, 1);
  assert.deepEqual(await names(), ['Owes Sample']);
  await payment({ ...mine, paid_on: '2026-12-22', scheduled_on: '2026-11-10', invoice_ref: 'NOV' });
  assert.deepEqual(await names(), []);
  // With nothing to compare, about the same amount soon after is the payment, and a month later is not.
  const plain = await w.kid({ name: 'Plain', dueOn: '2027-01-20' });
  await payment({ gymdesk_member_id: plain.gymdesk, member_id: plain.member, status: 'failed', paid_on: '2026-11-05' });
  await payment({ gymdesk_member_id: plain.gymdesk, member_id: plain.member, paid_on: '2026-12-05' });
  assert.deepEqual(await names(), ['Plain Sample']);
  await payment({ gymdesk_member_id: plain.gymdesk, member_id: plain.member, paid_on: '2026-11-09' });
  assert.deepEqual(await names(), []);
});

test('still to come is what the daily run will bill by the end of the month, and a hold adds nothing', async () => {
  await w.kid({ name: 'Soon', dueOn: '2027-01-15' });
  await w.kid({ name: 'Next', dueOn: '2027-02-02' });
  await w.kid({ name: 'Cash', dueOn: '2027-01-20', cents: 8000, cash: true });
  const held = await w.kid({ name: 'Away', dueOn: '2027-01-18' });
  await w.kid({ name: 'Far', dueOn: '2027-01-25', location: 'eastmad', cents: 9000 });
  const ask = () => stillToCome(w.pool as any, ALL, '2027-01-02');
  assert.deepEqual([(await ask()).cents, (await ask()).count], [37000, 4]);
  await add('holds', { membership_id: held.membership, start_on: '2027-01-02', end_on: '2027-02-28', reason: 'travel', status: 'active' });
  const now = await ask();
  assert.deepEqual([now.cents, now.count, now.unsureCount, now.bySchool.waunakee.cents, now.bySchool.eastmad.cents, now.from, now.through], [27000, 3, 0, 18000, 9000, '2027-01-02', '2027-01-31']);
});

/** Past due and Still to come on a day, the way Billing shows them. */
const both = async (day: string) => {
  w.at(day);
  const list = await failed();
  const coming = await stillToCome(w.pool as any, ALL, day, list.payments);
  assert.deepEqual(coming, await stillToCome(w.pool as any, ALL, day), 'the same with and without the list the page has');
  return { pastDue: list.pastDue.cents, coming: coming.cents, count: coming.count, before: coming.beforeCount, unsure: coming.unsureCount };
};

test('a bill due today with no saved card is in one number, before the morning run and after it', async () => {
  await w.kid({ name: 'Cardless', dueOn: '2027-01-10', card: false });
  assert.deepEqual(await both('2027-01-09'), { pastDue: 0, coming: 10000, count: 1, before: 0, unsure: 0 });
  assert.deepEqual(await both('2027-01-10'), { pastDue: 10000, coming: 0, count: 0, before: 0, unsure: 0 });
  await w.at('2027-01-10').run();
  assert.deepEqual(await both('2027-01-10'), { pastDue: 10000, coming: 0, count: 0, before: 0, unsure: 0 });
});

test('an unpaid bill is in exactly one number on every day, from before it is due until long after', async () => {
  await w.kid({ name: 'Cash', dueOn: '2027-01-12', cents: 10000, cash: true });
  await w.kid({ name: 'Missed', dueOn: '2027-01-14', cents: 9000 });
  for (let n = 5; n <= 31; n += 1) {
    const day = `2027-01-${String(n).padStart(2, '0')}`;
    const now = await both(day);
    assert.equal(now.pastDue + now.coming, 19000, day);
    if (n > 12) assert.ok(now.pastDue || now.before, day);
  }
  assert.deepEqual(await both('2027-01-15'), { pastDue: 0, coming: 19000, count: 2, before: 2, unsure: 0 });
  // The last days of a month are not lost on the first of the next one.
  await w.kid({ name: 'Late', dueOn: '2027-01-30', cents: 7000, cash: true });
  const now = await stillToCome(w.pool as any, ALL, '2027-02-01');
  assert.deepEqual([now.bills.filter(bill => bill.before).map(bill => bill.name), now.beforeCents], [['Late Sample'], 7000]);
});

test('a bill the daily limit left over waits in Still to come, and one that GymDesk may have taken is only counted', async () => {
  await w.pool.query(`update merchant_accounts set billing_day_cap_cents = 15000 where location_id = 'waunakee'`);
  await w.kid({ name: 'First', dueOn: '2027-01-10' });
  await w.kid({ name: 'Second', dueOn: '2027-01-10' });
  await w.at('2027-01-10').run();
  assert.equal(w.charges.length, 1);
  assert.deepEqual(await both('2027-01-11'), { pastDue: 0, coming: 10000, count: 1, before: 1, unsure: 0 });
  // Before a school started here, GymDesk billed.
  await w.pool.query(`update merchant_accounts set billing_start_on = '2027-01-20' where location_id = 'waunakee'`);
  assert.deepEqual(await both('2027-01-11'), { pastDue: 0, coming: 0, count: 0, before: 0, unsure: 0 });
});

test('a change set for later is counted at its new price and school, and the run charges the same', async () => {
  const day = (n: number) => new Date(Date.parse(TODAY) + n * 86400000).toISOString().slice(0, 10);
  // The transfer route asks for a later day than today, and Still to come is about one month. So a day in the middle of a month a few months ahead.
  const month = day(100).slice(0, 7);
  const on = (n: number) => `${month}-${String(n).padStart(2, '0')}`;
  for (const school of ['waunakee', 'eastmad']) await w.startOn(school, on(1));
  const [up, move, weekly] = [await w.kid({ name: 'Up', dueOn: on(20) }), await w.kid({ name: 'Move', dueOn: on(21) }), await w.kid({ name: 'Weekly', dueOn: on(10), cadence: 'weekly', cents: 2000 })];
  const early = await w.kid({ name: 'Early', dueOn: on(12) });
  const change = async (kid: any, school: string, name: string, cents: number, interval = 'monthly') => {
    const res = await w.call(w.login(), 'POST', `/v1/memberships/${kid.membership}/transfer`, { toPlanId: await w.plan(school, name, cents, interval), toLocationId: school, effectiveOn: on(15), amountCents: cents });
    assert.deepEqual([res.status, res.body.waiting], [200, true], JSON.stringify(res.body));
  };
  await change(up, 'waunakee', 'Legacy', 24900);
  await change(move, 'eastmad', 'Standard', 12000);
  await change(weekly, 'waunakee', 'Weekly Plus', 3000, 'weekly');
  await change(early, 'waunakee', 'Legacy', 24900);
  await w.card(move.family, 'eastmad', '81999999');
  w.at(on(9));
  const before = await stillToCome(w.pool as any, ALL, on(9));
  const list = before.bills.map(bill => [bill.name, bill.on, bill.cents, bill.locationId]);
  assert.deepEqual(list, [
    ['Weekly Sample', on(10), 2000, 'waunakee'], ['Early Sample', on(12), 10000, 'waunakee'], ['Weekly Sample', on(17), 3000, 'waunakee'],
    ['Up Sample', on(20), 24900, 'waunakee'], ['Move Sample', on(21), 12000, 'eastmad'], ['Weekly Sample', on(24), 3000, 'waunakee'], ...(on(31) <= before.through ? [['Weekly Sample', on(31), 3000, 'waunakee']] : []),
  ]);
  assert.equal(before.unsureCount, 0);
  // One school's page has the student who comes, and not the one who leaves.
  assert.deepEqual((await stillToCome(w.pool as any, ['eastmad'], on(9))).bills.map(bill => bill.name), ['Move Sample']);
  // The morning job makes the change, and then bills. It is the same money.
  for (let n = 10; on(n) <= before.through && n <= 31; n += 1) {
    await applyDueTransfers(w.pool as any, on(n));
    await w.at(on(n)).run();
  }
  assert.equal(w.charges.reduce((sum, charge) => sum + charge.cents, 0), before.cents);
  assert.equal(w.charges.length, before.count);
});

// The transfer route asks for a later day than the real today, so these are about a month a few months ahead.
const AHEAD = new Date(Date.parse(TODAY) + 100 * 86400000).toISOString().slice(0, 7);
const inMonth = (n: number) => `${AHEAD}-${String(n).padStart(2, '0')}`;
/** A credit, a planned change, and a last day, each through its own route. */
async function credit(kid: Kid, appliesTo: 'student' | 'family', cents: number) {
  const ask = { memberId: kid.member, appliesTo, locationId: 'waunakee', amountCents: cents, reason: 'Thank you' };
  const post = async (body: unknown) => (await handleTuitionCredits({ method: 'POST', parts: ['v1', 'tuition-credits'], search: new URLSearchParams(), actor: owner, body, pool: w.pool, now: w.deps().now } as any)) as { status: number; body: any };
  const seen = await post(ask);
  const saved = await post({ ...ask, confirm: true, expectedCents: seen.body.lowered[0]?.totalCents, requestKey: randomUUID() });
  assert.ok(saved.status < 300, JSON.stringify(saved.body));
}
async function change(kid: Kid, school: string, cents: number, day: number) {
  const res = await w.call(w.login(), 'POST', `/v1/memberships/${kid.membership}/transfer`, { toPlanId: await w.plan(school, `Plan ${cents}`, cents), toLocationId: school, effectiveOn: inMonth(day), amountCents: cents });
  assert.deepEqual([res.status, res.body.waiting], [200, true], JSON.stringify(res.body));
}
/** What Still to come says on the 9th, and what the morning jobs charge from then to the end of the month. */
async function saysAndCharges() {
  const says = await stillToCome(w.pool as any, ALL, inMonth(9));
  for (const school of ['waunakee', 'eastmad']) {
    const own = await stillToCome(w.pool as any, [school], inMonth(9));
    assert.deepEqual([own.cents, own.bills], [says.bySchool[school].cents, says.bills.filter(bill => bill.locationId === school)], 'one school alone says the same');
  }
  for (let n = 9; inMonth(n) <= says.through; n += 1) {
    w.at(inMonth(n));
    for (const job of await runDailyJobs(w.pool as any, ENV as any, w.deps())) assert.notEqual(job.status, 'failed', JSON.stringify(job));
  }
  const charged = w.charges.map(charge => [charge.at, charge.merchant, charge.cents]);
  assert.deepEqual(says.bills.map(bill => [bill.on, bill.locationId, bill.cents]), charged);
  return charged.map(([, , cents]) => cents);
}
const startAhead = async () => { for (const school of ['waunakee', 'eastmad']) await w.startOn(school, inMonth(1)); w.at(inMonth(9)); };

test('a family credit is used once when one of the students has a planned change', async () => {
  await startAhead();
  const stays = await w.kid({ name: 'Stays', dueOn: inMonth(12) });
  const changes = await w.kid({ name: 'Changes', family: stays.family, dueOn: inMonth(20), card: false });
  await credit(stays, 'family', 5000);
  await change(changes, 'waunakee', 15000, 15);
  assert.deepEqual(await saysAndCharges(), [5000, 15000]);
});

test('what a family credit has left goes to the bill after the change', async () => {
  await startAhead();
  const changes = await w.kid({ name: 'Changes', dueOn: inMonth(20) });
  const stays = await w.kid({ name: 'Stays', family: changes.family, dueOn: inMonth(12), card: false });
  await credit(stays, 'family', 13000);
  await change(changes, 'waunakee', 15000, 15);
  assert.deepEqual(await saysAndCharges(), [12000]);
});

test('a credit goes along with a student who changes school, and stays when a brother or sister is still there', async () => {
  await startAhead();
  const moves = await w.kid({ name: 'Moves', dueOn: inMonth(20) });
  await w.card(moves.family, 'eastmad', '81999991');
  await credit(moves, 'student', 5000);
  await change(moves, 'eastmad', 12000, 15);
  assert.deepEqual(await saysAndCharges(), [7000]);

  // The family's credit is Waunakee's while one of them is billed there, so East Madison takes the whole price.
  await w.reset();
  await w.pool.query('truncate membership_transfers, tuition_credits, tuition_credit_events cascade');
  await startAhead();
  const goes = await w.kid({ name: 'Goes', dueOn: inMonth(20) });
  await w.kid({ name: 'Stays', family: goes.family, dueOn: inMonth(25), card: false });
  await w.card(goes.family, 'eastmad', '81999992');
  await credit(goes, 'family', 5000);
  await change(goes, 'eastmad', 12000, 15);
  assert.deepEqual(await saysAndCharges(), [12000, 5000]);
});

test('a credit is free for another school from the day the last student at its own school ends', async () => {
  await startAhead();
  const ends = await w.kid({ name: 'Ends', dueOn: inMonth(28) });
  const too = await w.kid({ name: 'Too', family: ends.family, dueOn: inMonth(28), card: false });
  await w.kid({ name: 'Early', location: 'eastmad', family: ends.family, dueOn: inMonth(12) });
  await w.kid({ name: 'Late', location: 'eastmad', family: ends.family, dueOn: inMonth(22), card: false });
  await credit(ends, 'family', 5000);
  for (const kid of [ends, too]) {
    const res = await w.call(w.login(), 'POST', '/v1/members/pipeline/cancel', { memberId: kid.member, reason: 'moving', canceledOn: inMonth(18) });
    assert.deepEqual([res.status, res.body.scheduled], [200, true]);
  }
  assert.deepEqual(await saysAndCharges(), [10000, 5000]);
});

test('a payment moved past the change is collected last, and holds back the ones after it', async () => {
  await startAhead();
  const move = (kid: Kid, from: number, to: number) => add('scheduled_payment_overrides', { membership_id: kid.membership, due_on: inMonth(from), original_amount_cents: 10000, new_due_on: inMonth(to), reason: 'asked', created_by: 'owner@example.test' });
  const moved = await w.kid({ name: 'Moved', dueOn: inMonth(12) });
  const plain = await w.kid({ name: 'Plain', family: moved.family, dueOn: inMonth(20), card: false });
  await move(moved, 12, 28);
  await credit(plain, 'family', 5000);
  await change(moved, 'waunakee', 15000, 15);
  // The other payment is collected first, so it gets the credit.
  assert.deepEqual(await saysAndCharges(), [5000, 15000]);

  await w.reset();
  await w.pool.query('truncate membership_transfers, scheduled_payment_overrides, tuition_credits, tuition_credit_events cascade');
  await startAhead();
  const weekly = await w.kid({ name: 'Weekly', dueOn: inMonth(10), cadence: 'weekly', cents: 2000 });
  await move(weekly, 10, 26);
  const res = await w.call(w.login(), 'POST', `/v1/memberships/${weekly.membership}/transfer`, { toPlanId: await w.plan('waunakee', 'Weekly Plus', 3000, 'weekly'), toLocationId: 'waunakee', effectiveOn: inMonth(18), amountCents: 3000 });
  assert.equal(res.body.waiting, true);
  // Nothing is charged before the 26th, and the three bills are 3 times the new price on every day until then.
  for (let n = 9; n <= 26; n += 1) {
    const now = await both(inMonth(n));
    assert.equal(now.pastDue + now.coming, 9000, inMonth(n));
    if (n < 26) await runDailyJobs(w.pool as any, ENV as any, w.deps());
  }
  assert.equal(w.charges.length, 0);
});

test('a change whose day went by without being made is counted as not sure', async () => {
  const kid = await w.kid({ name: 'Stuck', dueOn: '2027-01-20' });
  const plan = await w.plan('waunakee', 'Legacy', 24900);
  await add('membership_transfers', { membership_id: kid.membership, to_plan_id: plan, to_location_id: 'waunakee', from_location_id: 'waunakee', effective_on: '2027-01-05', amount_cents: 24900, applied_at: null });
  assert.deepEqual(await both('2027-01-09'), { pastDue: 0, coming: 0, count: 0, before: 0, unsure: 1 });
});

test('Billing leaves nothing out and adds no past due or bills to a day that is over', async () => {
  await order({ sold_on: TODAY });
  const summary = await liveFinancialsSummary(w.pool as any, owner, { scope: 'all' }, {}) as any;
  assert.equal(summary.tiles.collected.cents, 2000);
  assert.equal(summary.tiles.projected.cents, 2000 + summary.tiles.stillExpected.cents);
  const past = await liveFinancialsSummary(w.pool as any, owner, { scope: 'all', asOf: '2026-11-30' }, {}) as any;
  assert.deepEqual([past.tiles.pastDue.cents, past.tiles.stillExpected.cents], [0, 0]);
});

const report = async (over: Record<string, unknown> = {}) => (await salesTaxReport(w.pool as any, { actor: owner, from: '2026-11-01', to: '2026-11-30', ...over } as any)).body as any;
/** The Sales tax column of Transactions, which shows what each payment had before a refund. */
const column = async () => {
  const body = (await w.call(w.login(), 'GET', '/v1/billing/transactions?from=2026-11-01&to=2026-11-30&limit=100')).body as any;
  return body.transactions.filter((row: any) => ['paid', 'refunded', 'partly_refunded'].includes(row.status) || row.type === 'refund').reduce((sum: number, row: any) => sum + (row.taxCents || 0), 0);
};

test('the tax report has GymDesk shop orders, and its tax is the Sales tax column of Transactions', async () => {
  await payment({ tax_cents: 0 });
  await order({});
  await order({ amount_cents: 10000, tax_cents: 550, total_cents: 10550, sold_on: '2026-11-20' });
  await order({ location_id: 'verona', amount_cents: 4000, tax_cents: 220, total_cents: 4220 });
  // Not paid, so it is no sale.
  await order({ status: 'pending', tax_cents: 9999 });
  // A shop order GymDesk also sent as a payment is one sale.
  await payment({ kind: 'retail', amount_cents: 3000, tax_cents: 165, total_cents: 3165, invoice_ref: 'INV-9', gateway_txn_ref: '90009' });
  await order({ amount_cents: 3000, tax_cents: 165, total_cents: 3165, invoice_ref: 'INV-9', gateway_txn_ref: '90009', sold_on: '2026-11-10' });
  await add('manual_payments', { payment_ref: crypto.randomUUID(), location_id: 'waunakee', paid_on: '2026-11-13', amount_cents: 2000, tax_cents: 110, status: 'paid', kind: 'retail', method: 'cash', method_label: 'Cash' });
  const body = await report();
  assert.equal(body.totals.taxCollectedCents, 110 + 550 + 220 + 165 + 110);
  assert.equal(body.totals.taxCollectedCents, await column());
  assert.deepEqual([body.totals.taxableSalesCents, body.totals.exemptSalesCents], [2000 + 10000 + 4000 + 3000 + 2000, 10000]);
  // The list and the months are the same money.
  const sum = (rows: any[], field: string) => rows.reduce((n, row) => n + (row[field] || 0), 0);
  assert.deepEqual([sum(body.sales, 'taxCents'), sum(body.sales, 'salesCents'), body.salesCount], [body.totals.taxCollectedCents, body.totals.taxableSalesCents, 5]);
  assert.deepEqual(body.months.map((row: any) => [row.month, row.locationId, row.taxCollectedCents]), [['2026-11', 'waunakee', 935], ['2026-11', 'verona', 220]]);
  assert.equal((await report({ locationId: 'verona' })).totals.taxCollectedCents, 220);
});

test('half of a sale given back takes half of its tax back, and all of it takes all', async () => {
  await order({ refunded_cents: 1055, status: 'refunded' });
  assert.deepEqual([(await report()).totals.taxCollectedCents, (await report()).totals.taxableSalesCents], [55, 1000]);
  await order({ refunded_cents: 2110, status: 'refunded' });
  assert.equal((await report()).totals.taxCollectedCents, 55);
});

test('the report says which sales it cannot answer for', async () => {
  await payment({ kind: 'retail', amount_cents: 3000, tax_cents: null });
  await add('imported_pro_shop_sales', { location_id: 'waunakee', gymdesk_member_id: '9', gymdesk_ref: 'shop-1', sold_on: '2026-11-11', item_name: 'Belt', qty: 1, amount_cents: 2000, tax_cents: 110, status: 'paid' });
  const body = await report();
  assert.deepEqual(body.noTaxSaved, { count: 1, salesCents: 3000 });
  assert.deepEqual(body.zeroTax, { count: 0, salesCents: 0 });
  // Saved as no tax, by an order and by a payment. Tuition never has any, and one given back in full is no sale.
  await order({ amount_cents: 4000, tax_cents: 0, total_cents: 4000 });
  await order({ amount_cents: 1000, tax_cents: 0, total_cents: 1000, refunded_cents: 1000, status: 'refunded' });
  await payment({ kind: 'retail', amount_cents: 500, tax_cents: 0 });
  await payment({ tax_cents: 0 });
  const more = await report();
  assert.deepEqual([more.zeroTax, more.noTaxSaved.count, more.totals.taxCollectedCents], [{ count: 2, salesCents: 4500 }, 1, 0]);
  assert.equal(body.unlisted.count, 1);
  assert.equal(body.totals.taxCollectedCents, 0);
});

test('one card for a family: two bills, two students, one phone number, and Today counts the same', async () => {
  const first = await w.kid({ name: 'Ada' });
  const second = await w.kid({ name: 'Ben', family: first.family });
  const other = await w.kid({ name: 'Cal', location: 'eastmad' });
  await w.pool.query(`update guardians set phone = '(608) 555-0101' where id in (select guardian_id from guardian_families where family_id = $1)`, [first.family]);
  for (const kid of [first, second, other]) w.answers.set(kid.profile, ['decline', 'decline']);
  await w.run();
  const list = await failed();
  assert.equal(list.families, 2);
  const card = list.cards.find(row => row.familyId === first.family)!;
  assert.deepEqual([card.names, card.group, card.owedCents, card.paymentIds.length], ['Ada Sample, Ben Sample', 'declined', 20000, 2]);
  assert.equal(list.payments.filter(row => row.rescueId).length, list.payments.length);
  const get = async (actor: any) => (await handleFailedPayments({ method: 'GET', parts: ['v1', 'billing', 'failed-payments'], search: new URLSearchParams(), actor, body: {}, pool: w.pool as any, env: {} as any, now: NOW() } as any)).body as any;
  const page = await get(owner);
  assert.deepEqual(page.cards.find((row: any) => row.familyId === first.family).contact, { name: 'Pat Sample', phone: '(608) 555-0101', email: page.cards.find((row: any) => row.familyId === first.family).contact.email, noTexts: false });
  // One school's login sees that school's families and nobody else's phone.
  const mine = await get(person({ role: 'staff', platformRole: 'school_lead', locationIds: ['eastmad'] }));
  assert.deepEqual(mine.cards.map((row: any) => row.names), ['Cal Sample']);
  await assert.rejects(get(person({ role: 'staff', platformRole: 'coach', canFinance: false, locationIds: ['eastmad'] })), (err: any) => err.status === 403);
});

test('the days in Transactions add up to its total, whatever is chosen, and only a revenue login gets them', async () => {
  await order({});
  await order({ refunded_cents: 1055, status: 'refunded', sold_on: '2026-11-13' });
  await payment({ paid_on: '2026-11-13' });
  await payment({ paid_on: '2026-11-13', kind: 'Referral credit' });
  await add('manual_payments', { payment_ref: crypto.randomUUID(), location_id: 'verona', paid_on: '2026-11-14', amount_cents: 2000, status: 'paid', kind: 'retail', method: 'cash', method_label: 'Cash' });
  await add('manual_payments', { payment_ref: crypto.randomUUID(), entry_type: 'refund', location_id: 'verona', paid_on: '2026-11-15', amount_cents: -500, status: 'paid', kind: 'retail', method: 'cash', method_label: 'Cash' });
  const get = async (more: string, who = w.login()) => (await w.call(who, 'GET', '/v1/billing/transactions?from=2026-11-01&to=2026-11-30' + more)).body as any;
  for (const more of ['', '&type=payment', '&type=returned', '&method=cash', '&locationId=verona', '&brand=lvlup', '&limit=1&offset=2', '&q=Belt']) {
    const body = await get(more);
    for (const field of ['paidCents', 'returnedCents', 'netCents']) assert.equal(body.days.reduce((sum: number, row: any) => sum + row[field], 0), body.totals[field], more + ' ' + field);
    assert.equal(body.days.reduce((sum: number, row: any) => sum + row.count, 0), body.count, more);
  }
  const all = await get('');
  assert.deepEqual(all.days.map((row: any) => [row.on, row.count, row.netCents]), [['2026-11-15', 1, -500], ['2026-11-14', 1, 2000], ['2026-11-13', 3, 11055], ['2026-11-12', 1, 2110]]);
  const plain = await get('', w.login({ role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], canFinance: false, platformRole: 'front_desk' }));
  assert.deepEqual([plain.days, plain.totals, plain.count], [null, null, 4]);
});
