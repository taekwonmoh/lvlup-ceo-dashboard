/**
 * Family referral links, on a real database with a fake card network and a pretend clock. Invented people only.
 * Each morning runs the referral step and then the billing run, like daily-jobs.ts.
 */
import { test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chicagoToday } from '../src/dates.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { sendEarnedEmails } from '../src/family-referral-email.ts';
import { linkReferral, openRewards, referralSetting, referralsAfterChange, runFamilyReferrals, turnReferrals, REFERRAL_LABEL, type LinkAsk } from '../src/family-referrals.ts';
import { billingHistory, currentBalance } from '../src/member-billing.ts';
import { loadPaidPayment, saveMoneyBack, splitRefund } from '../src/money-back.ts';
import { withTx } from '../src/query.ts';
import { mintReferralCode } from '../src/referral-bonus.ts';
import { presetAccess } from '../src/staff-access.ts';
import { upcomingPayments } from '../src/upcoming-family-payments.ts';
import { returnCredits } from '../src/tuition-credits.ts';
import { ENV, makeWorld, type Kid, type KidInput, type World } from './billing-world.ts';

let w: World;
const ownerActor = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
const START = new Date('2026-12-01T18:00:00Z');
/** A free class was booked with a link: after the switch was turned on, and before the friend's membership was made. */
const BOOKED = new Date('2026-12-02T18:00:00Z');
before(async () => { w = await makeWorld('crm_family_referrals_test'); mock.timers.enable({ apis: ['Date'], now: START }); });
after(async () => { mock.timers.reset(); await w.pool.end(); });
/** The pretend day, for the billing run and for everything that asks the clock. */
const on = (day: string) => { mock.timers.setTime(Date.parse(`${day}T18:00:00Z`)); return w.at(day); };
beforeEach(async () => {
  await w.reset();
  on('2027-01-01');
  await w.pool.query('truncate scheduled_payment_overrides, tuition_credits, tuition_credit_events, ledger_entries, holds, membership_freezes, referrals, referral_codes, leads, scheduled_cancellations, family_referral_changes cascade');
  await w.pool.query(`update crm_feature_flags set enabled = false where key = 'family_referrals'`);
  await w.pool.query(`update family_referral_settings set starts_at = null, contest_until = '2027-01-31'`);
  await w.pool.query(`update payment_controls set check_returns = true`);
  await turnReferrals(w.pool as any, ownerActor, true, START);
});

/** Every new family has a parent with a name of their own. */
let parents = 0;
async function newKid(input: KidInput = {}): Promise<Kid> {
  const kid = await w.kid(input);
  if (!input.family) await w.pool.query(`update guardians set last_name = $2 where id in (select guardian_id from guardian_families where family_id = $1)`, [kid.family, `Parent${++parents}`]);
  return kid;
}
const codeOf = async (kid: Kid) => (await mintReferralCode(w.pool as any, { familyId: kid.family, memberId: null, locationId: 'waunakee' })).code.code as string;
/** The parent on this account, signed in with their own email. */
async function parentOf(kid: Kid) {
  await w.pool.query(`update guardians set email = 'me@example.test' where id = (select guardian_id from guardian_families where family_id = $1 limit 1)`, [kid.family]);
  return () => w.login({ role: 'guardian', email: 'me@example.test', familyIds: [kid.family], platformRole: 'family', canFinance: false });
}
const link = (kid: Kid, over: Partial<LinkAsk> = {}) => withTx(w.pool as any, client => linkReferral(client, { familyId: kid.family, memberId: kid.member, locationId: 'waunakee', by: 'website', ...over }));
/** A family that pays and has a link, and a new student who came with it. */
async function pair(sender: KidInput = {}, friend: KidInput = {}) {
  const from = await newKid({ dueOn: '2027-02-15', cents: 20000, ...sender });
  const to = await newKid({ dueOn: '2027-02-01', started: '2027-02-01', cents: 18000, ...friend });
  assert.equal((await link(to, { code: await codeOf(from) }))?.status, 'waiting');
  return { from, to };
}
/** One morning. The step first, then the billing run. */
async function morning(day: string) {
  on(day);
  const done = await runFamilyReferrals(w.pool as any, { now: w.deps().now });
  assert.deepEqual(done.failed, []);
  await w.run();
}
async function mornings(from: string, to: string) {
  for (let day = Date.parse(from); day <= Date.parse(to); day += 86400000) await morning(new Date(day).toISOString().slice(0, 10));
}
const award = (to: Kid) => w.one(`select a.id, a.status, a.reason, a.look, a.payments_count as n, a.first_payment_ref as ref from family_referral_awards a where a.new_family_id = $1 order by (a.status = 'declined'), a.created_at desc limit 1`, [to.family]);
const status = async (to: Kid) => { const row = await award(to); return [row.status, row.reason]; };
const free = async () => (await w.rows(`select p.due_on::text as on, p.cents, p.state from family_referral_payments p where p.state <> 'canceled' order by p.due_on, p.slot`)).map(row => [row.on, row.cents, row.state]);
/** What this student's bills collected: the day of the bill, and how much. */
const paidBy = async (kid: Kid) => (await w.rows(`select bill_date::text as on, total_cents from recurring_billing_items where schedule_id = $1 and status = 'charged' order by bill_date`, [kid.schedule])).map(row => [row.on, row.total_cents]);
const live = async () => Number((await w.one(`select coalesce(sum(remaining_cents), 0)::int as n from tuition_credits where not voided`)).n);
async function giveBack(ref: string, cents: number, type: 'refund' | 'void' | 'return' = 'refund') {
  const paid = (await loadPaidPayment(w.pool as any, { paymentRef: ref }))!;
  const taken = (await w.rows(`select line_no, amount_cents from manual_payments where entry_type <> 'payment' and applies_to_ref = $1`, [ref]).catch(() => [])) as any[];
  assert.equal(taken.length, 0, 'one refund for each payment in these tests');
  await withTx(w.pool as any, client => saveMoneyBack(client, { claimKey: `back-${ref}-${cents}`, type, paid, lines: splitRefund(paid.lines, [], cents), on: w.today(), transactionId: `7${Date.now()}${cents}`.slice(0, 11), invoiceNumber: null, reason: 'Test', actorEmail: 'owner@example.test' } as any));
}
/** Every credit has exactly what was put in, less what bills use, and no bill went under zero. */
async function balanced() {
  for (const row of await w.rows(`select c.id, c.remaining_cents, (select sum(case e.action when 'applied' then -e.amount_cents else e.amount_cents end)::int from tuition_credit_events e where e.credit_id = c.id) as sum from tuition_credits c`)) assert.equal(row.sum, row.remaining_cents, `credit ${row.id}`);
  assert.equal(Number((await w.one(`select count(*)::int as n from recurring_billing_items where total_cents < 0 or amount_cents < 0 or credit_cents < 0`)).n), 0);
}
const owner = () => w.login();
/** Staff read the question, and say that it is fine. */
const yes = async (to: Kid, who = owner(), question?: string) => ask(who, 'POST', `/v1/family-referrals/${(await award(to)).id}/confirm`,
  { question: question ?? (await ask(owner(), 'GET', '/v1/family-referrals?tab=check')).body.rows.find((row: any) => row.to.familyId === to.family)?.question });
const desk = (over: Record<string, unknown> = {}) => w.login({ role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], canFinance: false, platformRole: 'front_desk', access: presetAccess('front_desk'), ...over });
const ask = async (who: string, method: string, path: string, body?: unknown) => {
  try { return await w.call(who, method, path, body); } catch (err: any) {
    if (!err?.status) throw err;
    return { status: err.status as number, body: { error: { code: err.code, message: err.message } } as any };
  }
};

test('monthly: the friend’s first payment, then one free payment, then the full price again', async () => {
  const { from, to } = await pair();
  await morning('2027-02-01');
  assert.deepEqual([await paidBy(to), await status(to), await free()], [[['2027-02-01', 18000]], ['waiting', null], []], 'the day of the payment earns nothing');
  await morning('2027-02-02');
  assert.deepEqual([await status(to), await free()], [['placed', null], [['2027-02-15', 20000, 'placed']]]);
  await mornings('2027-02-03', '2027-03-16');
  assert.deepEqual(await paidBy(from), [['2027-03-15', 20000]], 'nothing on Feb 15, no fee, and the full price in March');
  const bill = await w.item(from, '2027-02-15');
  assert.deepEqual([bill.status, bill.reason, bill.total_cents, bill.credit_cents, bill.fee_cents], ['settled', 'account_credit', 0, 20000, 0]);
  assert.deepEqual([await status(to), await live(), await free()], [['used', null], 0, [['2027-02-15', 20000, 'used']]]);
  assert.equal((await w.rows(`select 1 from tuition_credits`)).length, 1);
  await balanced();
});

for (const [cadence, count, cents, days] of [
  ['every_4_weeks', 1, 20000, ['2027-02-15']], ['every_2_weeks', 2, 20000, ['2027-02-15', '2027-03-01']], ['weekly', 4, 5000, ['2027-02-15', '2027-02-22', '2027-03-01', '2027-03-08']],
] as const) {
  test(`${cadence}: ${count} free, one after the other, for one student`, async () => {
    const { from, to } = await pair({ cadence, cents });
    // A brother or sister with a bill in between keeps paying.
    const other = await newKid({ family: from.family, cadence: 'monthly', dueOn: '2027-02-20', cents: 9000 });
    await mornings('2027-02-01', '2027-02-02');
    assert.deepEqual((await free()).map(row => row[0]), [...days]);
    await mornings('2027-02-03', '2027-03-16');
    assert.deepEqual([(await award(to)).n, await status(to), await live()], [count, ['used', null], 0]);
    for (const day of days) assert.equal((await w.item(from, day)).total_cents, 0, day);
    assert.ok((await paidBy(from)).every(([day]) => !(days as readonly string[]).includes(String(day))) && (await paidBy(from)).length >= 1, JSON.stringify(await paidBy(from)));
    assert.deepEqual(await paidBy(other), [['2027-02-20', 9000]]);
    await balanced();
  });
}

for (const [cadence, cents, off] of [['yearly', 240000, 20000], ['every_6_months', 120000, 20000]] as const) {
  test(`${cadence}: one month of it is free, and the rest is paid`, async () => {
    const { from, to } = await pair({ cadence, cents });
    await mornings('2027-02-01', '2027-02-15');
    assert.deepEqual([await paidBy(from), await status(to)], [[['2027-02-15', cents - off]], ['placed', null]]);
    await morning('2027-02-16');
    assert.deepEqual([await status(to), await live()], [['used', null], 0]);
    await balanced();
  });
}

test('paid ahead for the year: saved, and put on the next bill when it is near', async () => {
  const { from, to } = await pair({ dueOn: '2028-02-01' });
  await mornings('2027-02-01', '2027-02-03');
  assert.deepEqual([await status(to), await free(), await live()], [['earned', null], [], 0]);
  await morning('2027-10-20');
  assert.deepEqual(await free(), []);
  await morning('2027-11-01');
  assert.deepEqual([await status(to), await free()], [['placed', null], [['2028-02-01', 20000, 'placed']]]);
  await morning('2028-02-01');
  assert.deepEqual(await paidBy(from), []);
});

test('a family that pays nothing keeps it, and it has no cash value', async () => {
  const { from, to } = await pair({ cents: 0 });
  await mornings('2027-02-01', '2027-02-20');
  assert.deepEqual([await status(to), await live(), await paidBy(from)], [['earned', null], 0, []]);
});

test('two rewards wait their turn: one bill each, never the same one', async () => {
  const from = await newKid({ dueOn: '2027-02-15', cents: 20000 });
  const code = await codeOf(from);
  for (const name of ['Ari', 'Bo']) await link(await newKid({ name, dueOn: '2027-02-01', started: '2027-02-01' }), { code });
  await mornings('2027-02-01', '2027-04-16');
  assert.deepEqual([await free(), await paidBy(from)], [[['2027-02-15', 20000, 'used'], ['2027-03-15', 20000, 'used']], [['2027-04-15', 20000]]]);
  await balanced();
});

test('the price changes up or down before the bill: the free payment follows it, the same day too', async () => {
  const { from } = await pair();
  await mornings('2027-02-01', '2027-02-02');
  await w.pool.query(`update imported_billing_schedules set amount_cents = 26000 where id = $1`, [from.schedule]);
  await referralsAfterChange(w.pool as any, { scheduleId: from.schedule }, w.deps().now);
  assert.deepEqual(await free(), [['2027-02-15', 26000, 'placed']]);
  await w.pool.query(`update imported_billing_schedules set amount_cents = 15000 where id = $1`, [from.schedule]);
  await mornings('2027-02-03', '2027-03-15');
  assert.deepEqual([await free(), await paidBy(from), await live()], [[['2027-02-15', 15000, 'used']], [['2027-03-15', 15000]], 0]);
  await balanced();
});

test('what a cheaper bill did not need never lowers the next one', async () => {
  const { from } = await pair();
  await mornings('2027-02-01', '2027-02-14');
  // The price drops after the morning step, and the bill is collected without it.
  await w.pool.query(`update imported_billing_schedules set amount_cents = 15000 where id = $1`, [from.schedule]);
  await on('2027-02-15').run();
  assert.equal(await live(), 5000);
  await mornings('2027-02-16', '2027-03-15');
  assert.deepEqual([await live(), await paidBy(from)], [0, [['2027-03-15', 15000]]]);
  await balanced();
});

test('a hold, a skipped payment, and another plan: the free payment goes to the next one that is really due', async () => {
  const { from, to } = await pair();
  await mornings('2027-02-01', '2027-02-02');
  await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, skip) values ($1, '2027-02-15', 20000, true)`, [from.membership]);
  await mornings('2027-02-03', '2027-03-16');
  assert.deepEqual([await free(), await paidBy(from)], [[['2027-03-15', 20000, 'used']], []]);
  assert.deepEqual(await status(to), ['used', null]);
  await balanced();
});

test('a new schedule for another plan takes the free payment along', async () => {
  const { from } = await pair();
  await mornings('2027-02-01', '2027-02-02');
  await w.pool.query(`update imported_billing_schedules set schedule_status = 'cancelled' where id = $1`, [from.schedule]);
  await w.pool.query(`insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
    values ('waunakee', 'waunakee', $1, $2, 'ADP', 25000, 'monthly', 'active', 'card', '2027-02-20', '2027-02-20')`, [from.gymdesk + '-b', from.membership]);
  await morning('2027-02-03');
  assert.deepEqual([await free(), await live()], [[['2027-02-20', 25000, 'placed']], 25000]);
  await mornings('2027-02-04', '2027-02-21');
  assert.deepEqual(await paidBy(from), []);
  await balanced();
});

test('the family that sent them leaves: what was not used is canceled, and nobody is charged for it', async () => {
  const { from, to } = await pair({ cadence: 'every_2_weeks' });
  await mornings('2027-02-01', '2027-02-16');
  assert.deepEqual((await free()).map(row => row[2]), ['used', 'placed']);
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [from.membership]);
  await w.pool.query(`update imported_billing_schedules set schedule_status = 'cancelled' where id = $1`, [from.schedule]);
  await morning('2027-02-17');
  const row = await award(to);
  assert.deepEqual([row.status, row.reason, row.look, await live(), await free()], ['taken_back', 'referrer_left', 'used_referrer_left', 0, [['2027-02-15', 20000, 'used']]]);
  await balanced();
});

test('$100 off: anything paid counts. A first bill of $0 waits for the next one', async () => {
  const some = await pair({}, { cents: 18000 });
  await w.pool.query(`insert into tuition_credits (family_id, location_id, amount_cents, remaining_cents, reason, note) values ($1, 'waunakee', 10000, 10000, 'promo', 'Same day')`, [some.to.family]);
  await mornings('2027-02-01', '2027-02-02');
  assert.deepEqual([await paidBy(some.to), await status(some.to)], [[['2027-02-01', 8000]], ['placed', null]]);
  const none = await pair({}, { cents: 9000, dueOn: '2027-02-05', started: '2027-02-05' });
  await w.pool.query(`insert into tuition_credits (family_id, location_id, amount_cents, remaining_cents, reason, note) values ($1, 'waunakee', 9000, 9000, 'promo', 'Same day')`, [none.to.family]);
  await mornings('2027-02-05', '2027-03-04');
  assert.deepEqual([await paidBy(none.to), await status(none.to)], [[], ['waiting', null]]);
  await mornings('2027-03-05', '2027-03-06');
  assert.equal((await status(none.to))[0], 'placed');
});

test('half of the first bill is not a paid bill. The other half makes it one', async () => {
  const { to } = await pair({ dueOn: '2027-02-25' }, { cash: true });
  const half = (n: number) => w.deskPaid(to.family, w.today(), 9000, { memberId: to.member, method: 'cash', claimKey: `half-${n}` });
  on('2027-02-01');
  await half(1);
  await mornings('2027-02-02', '2027-02-03');
  assert.deepEqual([await status(to), await live()], [['waiting', null], 0]);
  await mornings('2027-02-04', '2027-02-05');
  assert.deepEqual([await status(to), await live()], [['check', 'untied'], 0]);
  await half(2);
  await mornings('2027-02-06', '2027-02-08');
  assert.deepEqual([await status(to), await free()], [['placed', null], [['2027-02-25', 20000, 'placed']]]);
});

test('uniforms, events, and testing are not tuition', async () => {
  const { to } = await pair({}, { schedule: false });
  await w.deskPaid(to.family, '2027-02-01', 5000, { memberId: to.member, method: 'cash', lines: [{ category: 'uniforms', description: 'Uniform', amountCents: 5000, kind: 'retail' }] });
  await mornings('2027-02-02', '2027-02-20');
  assert.deepEqual([await status(to), await live()], [['waiting', null], 0]);
});

test('tuition with no bill beside it goes to staff after 3 days, and they can confirm it', async () => {
  const { to } = await pair({}, { schedule: false });
  await w.deskPaid(to.family, '2027-02-01', 18000, { memberId: to.member, method: 'cash', lines: [{ category: 'tuition', description: 'Tuition', amountCents: 18000, kind: 'tuition' }] });
  await mornings('2027-02-02', '2027-02-04');
  assert.deepEqual(await status(to), ['check', 'untied']);
  const done = await yes(to);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.ok(['earned', 'placed'].includes(done.body.row.status));
});

test('refunded before it is used: canceled. Paid again: the same reward comes back, once', async () => {
  const { from, to } = await pair();
  await mornings('2027-02-01', '2027-02-02');
  await giveBack((await award(to)).ref, 18000);
  await morning('2027-02-03');
  assert.deepEqual([await status(to), await live(), await free()], [['taken_back', 'money_back'], 0, []]);
  await mornings('2027-02-04', '2027-03-02');
  assert.deepEqual([await paidBy(from), (await paidBy(to)).at(-1)], [[['2027-02-15', 20000]], ['2027-03-01', 18000]]);
  assert.deepEqual([await status(to), await free()], [['placed', null], [['2027-03-15', 20000, 'placed']]]);
  assert.equal((await w.rows('select 1 from family_referral_awards')).length, 1);
  await balanced();
});

test('refunded after it is used: the family keeps it, staff are told once, and nobody is charged', async () => {
  const { from, to } = await pair();
  await mornings('2027-02-01', '2027-02-16');
  const before = w.charges.length;
  await giveBack((await award(to)).ref, 18000);
  await morning('2027-02-17');
  const row = await award(to);
  assert.deepEqual([row.status, row.look, w.charges.length, (await w.item(from, '2027-02-15')).total_cents], ['used', 'used_money_back', before, 0]);
  await ask(owner(), 'POST', `/v1/family-referrals/${row.id}/seen`, {});
  await morning('2027-02-18');
  assert.equal((await award(to)).look, null, 'not told again');
});

test('one of two used, then refunded: only the second is taken back', async () => {
  const { from, to } = await pair({ cadence: 'every_2_weeks' });
  await mornings('2027-02-01', '2027-02-16');
  await giveBack((await award(to)).ref, 18000);
  await mornings('2027-02-17', '2027-03-01');
  assert.deepEqual([await status(to), await free(), await live(), await paidBy(from)], [['taken_back', 'money_back'], [['2027-02-15', 20000, 'used']], 0, [['2027-03-01', 20000]]]);
  await balanced();
});

test('part of it refunded: the reward stays, and staff are told', async () => {
  const { to } = await pair();
  await mornings('2027-02-01', '2027-02-02');
  await giveBack((await award(to)).ref, 5000);
  await morning('2027-02-03');
  const row = await award(to);
  assert.deepEqual([row.status, row.look, (await free()).length], ['placed', 'part_refunded', 1]);
});

test('a bank payment waits 7 days, needs the check for returned payments, and a return takes the reward back', async () => {
  const { from, to } = await pair({ dueOn: '2027-02-25' }, { bank: true });
  await mornings('2027-02-01', '2027-02-07');
  assert.deepEqual(await status(to), ['waiting', null]);
  await w.pool.query(`update payment_controls set check_returns = false`);
  await morning('2027-02-08');
  assert.deepEqual([await status(to), await live()], [['check', 'returns_off'], 0]);
  await w.pool.query(`update payment_controls set check_returns = true`);
  await yes(to);
  assert.deepEqual(await status(to).then(row => row[0]), 'placed');
  await giveBack((await award(to)).ref, 18000, 'return');
  await mornings('2027-02-09', '2027-02-25');
  assert.deepEqual([await status(to), await paidBy(from)], [['taken_back', 'money_back'], [['2027-02-25', 20000]]]);
});

test('one yes answers one question: the contest is still asked after a bank payment, and another payment is asked about again', async () => {
  const { to } = await pair({ dueOn: '2027-02-15' }, { started: '2027-01-20', dueOn: '2027-01-20', bank: true });
  await w.pool.query(`update payment_controls set check_returns = false`);
  await mornings('2027-01-20', '2027-01-28');
  assert.deepEqual([await status(to), await live()], [['check', 'returns_off'], 0]);
  const first = await yes(to, desk());
  assert.deepEqual([first.status, first.body.row.status, first.body.row.why], [200, 'check', 'They joined during the Holiday Referral Contest. Already counted in the contest?'], JSON.stringify(first.body));
  // The same press again, from another tab that still shows the first question, answers nothing.
  for (const old of [`returns_off:${(await award(to)).ref}`, '']) assert.deepEqual((await yes(to, desk(), old)).body.error?.code, 'changed');
  await morning('2027-01-29');
  assert.deepEqual([await status(to), await live()], [['check', 'contest'], 0], 'the morning step does not answer it');
  assert.equal((await yes(to, desk())).body.row.status, 'placed');
  // It comes back, and the family pays again from the bank. That payment is a new question. The contest is not asked twice.
  await giveBack((await award(to)).ref, 18000, 'return');
  await mornings('2027-01-30', '2027-02-27');
  assert.deepEqual([await status(to), await live()], [['check', 'returns_off'], 0]);
  assert.equal((await yes(to, desk())).body.row.status, 'placed');
});

test('one yes about GymDesk does not say that it is another student, or another card', async () => {
  const { from, to } = await pair({}, { schedule: false });
  await w.pool.query(`update members set first_name = 'Robin', birth_date = '2016-05-01' where id = any($1::uuid[])`, [[to.member, (await newKid({ family: from.family, status: 'cancelled', schedule: false, memberStatus: 'inactive' })).member]]);
  await w.pool.query(`update payment_profiles set last4 = '1111' where family_id = any($1::uuid[])`, [[from.family, to.family]]);
  await w.gymdeskPaid(to, '2027-02-01', 18000);
  await morning('2027-02-02');
  const asked = [];
  for (let n = 0; n < 5 && (await status(to))[0] === 'check'; n += 1) { asked.push((await status(to))[1]); assert.equal(await live(), 0); await yes(to); }
  assert.deepEqual([asked, (await status(to))[0]], [['gymdesk', 'same_student', 'same_card'], 'placed']);
  assert.equal((await w.one(`select answered from family_referral_awards`)).answered.length, 3);
});

test('money that went back before anything was earned: a person says if it still counts', async () => {
  const { to } = await pair();
  await morning('2027-02-01');
  const { ref } = await w.one(`select payment_ref::text as ref from manual_payments where family_id = $1`, [to.family]);
  await giveBack(ref, 17999);
  await mornings('2027-02-02', '2027-02-03');
  assert.deepEqual([await status(to), await live()], [['check', 'part_back'], 0]);
  assert.equal((await yes(to)).body.row.status, 'placed');
  await morning('2027-02-04');
  assert.deepEqual([(await status(to))[0], (await award(to)).look], ['placed', null], 'staff are not told again what they just said yes to');
  // Tuition with no bill, and GymDesk, are asked the same way, one after the other.
  const gym = await pair({ dueOn: '2027-02-20' }, { schedule: false });
  await w.gymdeskPaid(gym.to, '2027-02-04', 18000, { status: 'refunded', refunded: 17000 });
  await mornings('2027-02-05', '2027-02-05');
  assert.deepEqual(await status(gym.to), ['check', 'gymdesk']);
  assert.equal((await yes(gym.to)).body.row.why, 'Part of their first tuition payment already went back. Should it still count?');
});

test('the same parent name, or a card that looks the same, in any family that trains or trained here', async () => {
  const look = async (change: (to: Kid, other: Kid) => Promise<unknown>, sender = false) => {
    const { from, to } = await pair();
    const other = sender ? from : await newKid({ status: 'cancelled', schedule: false, memberStatus: 'inactive', name: 'Jo' });
    await change(to, other);
    await w.pool.query('delete from payment_profile_links');
    await mornings('2027-02-01', '2027-02-02');
    const out = await status(to);
    const row = (await ask(owner(), 'GET', '/v1/family-referrals?tab=all')).body.rows.find((one: any) => one.to.familyId === to.family);
    if (out[0] === 'check') assert.equal(row.like.familyId, other.family, 'staff see which family it looks like');
    on('2027-01-01');
    await w.pool.query(`truncate family_referral_payments, family_referral_awards cascade`);
    await w.pool.query(`update memberships set status = 'trial' where family_id = any($1::uuid[])`, [[from.family, to.family, other.family]]);
    return out;
  };
  const name = (first: string, last: string) => async (to: Kid, other: Kid) => {
    const set = `update guardians set first_name = $2, last_name = $3 where id in (select guardian_id from guardian_families where family_id = $1)`;
    await w.pool.query(set, [to.family, 'Alex', 'Example']);
    await w.pool.query(set, [other.family, first, last]);
  };
  const card = (one: Record<string, unknown>, two: Record<string, unknown>) => async (to: Kid, other: Kid) => {
    for (const [family, set] of [[to.family, one], [other.family, two]] as const) await w.pool.query(
      `update payment_profiles set last4 = $2, brand = $3, exp_month = $4, exp_year = $5 where family_id = $1`, [family, set.last4 ?? '4242', set.brand === undefined ? 'Visa' : set.brand, set.month ?? null, set.year ?? null]);
  };
  for (const sender of [true, false]) {
    assert.deepEqual(await look(name(' alex ', 'EXAMPLE'), sender), ['check', 'same_parent']);
    assert.deepEqual(await look(name('Alex', 'Other'), sender), ['placed', null]);
    assert.deepEqual(await look(card({}, { month: 5, year: 2030 }), sender), ['check', 'same_card'], 'one expiry is not known');
    assert.deepEqual(await look(card({ month: 4, year: 2030 }, { month: 5, year: 2030 }), sender), ['placed', null], 'two different expiries are two cards');
    assert.deepEqual(await look(card({ brand: 'AmericanExpress' }, { brand: 'American Express' }), sender), ['check', 'same_card']);
    assert.deepEqual(await look(card({}, { brand: 'Mastercard' }), sender), ['placed', null]);
    assert.deepEqual(await look(card({}, { brand: null }), sender), sender ? ['check', 'same_card'] : ['placed', null], 'the last 4 alone is enough only for the sender');
  }
});

test('a card with no answer does not count', async () => {
  const { to } = await pair();
  w.answers.set(to.profile, ['drop']);
  await mornings('2027-02-01', '2027-02-04');
  assert.deepEqual([await status(to), await live()], [['waiting', null], 0]);
});

test('paid in GymDesk, or joined during the Holiday contest: a person answers first', async () => {
  const gym = await pair({}, { schedule: false });
  await w.gymdeskPaid(gym.to, '2027-02-01', 18000);
  await mornings('2027-02-02', '2027-02-03');
  assert.deepEqual(await status(gym.to), ['check', 'gymdesk']);
  const contest = await pair({ dueOn: '2027-02-20' }, { started: '2027-01-20', dueOn: '2027-02-03' });
  await mornings('2027-02-03', '2027-02-04');
  assert.deepEqual([await status(contest.to), await live()], [['check', 'contest'], 0]);
  const { body } = await ask(owner(), 'GET', '/v1/family-referrals?tab=check');
  assert.match(body.rows.map((row: any) => row.why).join(' '), /Already counted in the contest\?/);
  const no = await ask(owner(), 'POST', `/v1/family-referrals/${(await award(contest.to)).id}/decline`, { reason: 'Already counted' });
  assert.deepEqual([no.status, await status(contest.to)], [200, ['declined', 'staff']]);
  await mornings('2027-02-05', '2027-02-10');
  assert.equal(await live(), 0);
});

test('two students of one new family are one reward, whatever runs twice', async () => {
  const { from, to } = await pair();
  const second = await newKid({ family: to.family, dueOn: '2027-02-01', started: '2027-02-01' });
  const code = await codeOf(from);
  assert.equal((await link(second, { code }))?.awardId, (await award(to)).id);
  await Promise.all([link(second, { code }), link(to, { code })]);
  await morning('2027-02-01');
  on('2027-02-02');
  await Promise.all(Array.from({ length: 4 }, () => runFamilyReferrals(w.pool as any, { now: w.deps().now })));
  assert.equal((await w.rows('select 1 from family_referral_awards')).length, 1);
  assert.deepEqual([await free(), await live()], [[['2027-02-15', 20000, 'placed']], 20000]);
  await balanced();
});

test('the family itself, a second email, a phone, a saved card, a former member, and a second record', async () => {
  const from = await newKid({ dueOn: '2027-02-15' });
  const code = await codeOf(from);
  assert.equal(await link(from, { code }).then(row => row?.reason), 'self_referral');
  const guardian = (family: string) => w.one(`select g.id, g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1`, [family]);
  const mine = await guardian(from.family);
  await w.pool.query(`update guardians set secondary_email = 'other@example.test', phone = '(608) 555-0101' where id = $1`, [mine.id]);
  const byEmail = await newKid({ started: '2027-02-01', dueOn: '2027-02-01' });
  assert.equal((await link(byEmail, { code, email: 'Other@example.test' }))?.reason, 'self_referral');
  const byPhone = await newKid({ started: '2027-02-01', dueOn: '2027-02-01' });
  assert.equal((await link(byPhone, { code, phone: '+16085550101' }))?.reason, 'self_referral');
  const byCard = await newKid({ started: '2027-02-01', dueOn: '2027-02-01' });
  await w.pool.query(`update payment_profiles set customer_profile_id = p.customer_profile_id, payment_profile_id = p.payment_profile_id, location_id = 'eastmad' from (select * from payment_profiles where family_id = $1) p where payment_profiles.family_id = $2`, [from.family, byCard.family]);
  assert.equal((await link(byCard, { code }))?.reason, 'self_referral');

  const back = await newKid({ started: '2027-02-01', dueOn: '2027-02-01' });
  await w.pool.query(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, created_at) select family_id, location_id, plan_id, 'cancelled', biller, '2024-01-01', '2024-01-01', '2024-01-01' from memberships where id = $1`, [back.membership]);
  assert.equal((await link(back, { code }))?.status, 'waiting');
  // The same friend under two records, with one email.
  const one = await newKid({ started: '2027-02-01', dueOn: '2027-02-01' }), two = await newKid({ started: '2027-02-01', dueOn: '2027-02-01' });
  await link(one, { code });
  await link(two, { code });
  await w.pool.query(`update guardians set email_2 = $2 where id = $1`, [(await guardian(two.family)).id, (await guardian(one.family)).email]);
  await mornings('2027-02-01', '2027-02-02');
  assert.deepEqual(await status(back), ['declined', 'former_member']);
  assert.deepEqual([(await status(one))[0], (await status(two))[0]].sort(), ['declined', 'placed']);
  assert.equal((await free()).length, 1);
});

test('a brother or sister who joins later earns the family nothing', async () => {
  const from = await newKid({ dueOn: '2027-02-15' });
  const sibling = await newKid({ family: from.family, started: '2027-02-01', dueOn: '2027-02-01' });
  assert.equal((await link(sibling, { code: await codeOf(from) }))?.status, 'declined');
  await mornings('2027-02-01', '2027-02-16');
  assert.deepEqual([await live(), await paidBy(from)], [0, [['2027-02-15', 10000]]]);
});

test('two families may have sent them: staff choose, and only then does it count', async () => {
  const a = await newKid({ dueOn: '2027-02-15', name: 'Ana' }), b = await newKid({ dueOn: '2027-02-16', name: 'Ben' });
  const to = await newKid({ started: '2027-02-01', dueOn: '2027-02-01' });
  for (const from of [a, b]) {
    const code = await codeOf(from);
    const lead = (await w.one(`insert into leads (location_id, guardian_name, child_name, email, pipeline_status) values ('waunakee', 'Pat Sample', 'Kid', $1, 'trial_booked') returning id`, [(await w.one(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1`, [to.family])).email])).id;
    await w.pool.query(`insert into referrals (referral_code_id, referrer_family_id, referred_lead_id, location_id, status, created_at) select id, family_id, $2, 'waunakee', 'trial_booked', $3 from referral_codes where code = $1`, [code, lead, BOOKED]);
  }
  assert.deepEqual(await link(to).then(row => [row?.status, row?.reason]), ['check', 'two_senders']);
  await mornings('2027-02-01', '2027-02-02');
  assert.equal(await live(), 0);
  const picked = await ask(desk(), 'POST', '/v1/family-referrals/sent-by', { familyId: to.family, referrerFamilyId: b.family, reason: 'The parent said so' });
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  await morning('2027-02-03');
  assert.deepEqual(await free(), [['2027-02-16', 10000, 'placed']]);
});

test('a booking link: the first one stays, and the morning step finds a lead that was enrolled another way', async () => {
  const from = await newKid({ dueOn: '2027-02-15' }), later = await newKid({ dueOn: '2027-02-16' });
  const to = await newKid({ started: '2027-02-01', dueOn: '2027-02-01' });
  const lead = (await w.one(`insert into leads (location_id, guardian_name, child_name, email, pipeline_status, converted_member_id) values ('waunakee', 'Pat Sample', 'Kid', 'lead@example.test', 'converted', $1) returning id`, [to.member])).id;
  await w.pool.query(`insert into referrals (referral_code_id, referrer_family_id, referred_lead_id, location_id, status, created_at) select id, family_id, $2, 'waunakee', 'converted', $3 from referral_codes where code = $1`, [await codeOf(from), lead, BOOKED]);
  void later;
  await mornings('2027-02-01', '2027-02-02');
  assert.deepEqual([await status(to), await free()], [['placed', null], [['2027-02-15', 10000, 'placed']]]);
  assert.equal((await w.one('select referrer_family_id::text as id from family_referral_awards')).id, from.family);
});

test('staff change who sent them: what was not used moves, what was used does not', async () => {
  const { from, to } = await pair({ cadence: 'every_2_weeks' });
  const other = await newKid({ dueOn: '2027-03-05', cents: 7000 });
  await mornings('2027-02-01', '2027-02-03');
  assert.equal((await ask(desk(), 'POST', '/v1/family-referrals/sent-by', { familyId: to.family, referrerFamilyId: other.family })).body.error.code, 'reason_required');
  await ask(desk(), 'POST', '/v1/family-referrals/sent-by', { familyId: to.family, referrerFamilyId: other.family, reason: 'Wrong family' });
  await morning('2027-02-04');
  assert.deepEqual(await free(), [['2027-03-05', 7000, 'placed']]);
  await mornings('2027-02-05', '2027-03-06');
  assert.deepEqual([(await paidBy(from)).map(row => row[0]), await status(to)], [['2027-02-15', '2027-03-01'], ['used', null]]);
  const refused = await ask(desk(), 'POST', '/v1/family-referrals/sent-by', { familyId: to.family, referrerFamilyId: from.family, reason: 'Back again' });
  assert.equal(refused.body.error.code, 'owner_only');
  await ask(owner(), 'POST', '/v1/family-referrals/sent-by', { familyId: to.family, referrerFamilyId: from.family, reason: 'Back again' });
  await mornings('2027-03-07', '2027-03-16');
  assert.deepEqual([await free(), await live(), (await paidBy(from)).at(-1)], [[['2027-03-05', 7000, 'used']], 0, ['2027-03-15', 20000]], 'the used one does not move, and no second one is made');
  await balanced();
});

test('staff say nobody, or use it for another student', async () => {
  const { from, to } = await pair();
  const sister = await newKid({ family: from.family, name: 'Sister', dueOn: '2027-02-20', cents: 8000 });
  await mornings('2027-02-01', '2027-02-02');
  const id = (await award(to)).id;
  const list = await ask(desk(), 'GET', `/v1/family-referrals/students?id=${id}`);
  assert.deepEqual(list.body.students.map((row: any) => row.now).sort(), [false, true]);
  assert.equal((await ask(desk(), 'POST', `/v1/family-referrals/${id}/student`, { scheduleId: sister.schedule })).status, 200);
  await morning('2027-02-03');
  assert.deepEqual([await free(), await live()], [[['2027-02-20', 8000, 'placed']], 8000]);
  assert.equal((await ask(desk(), 'POST', `/v1/family-referrals/${id}/student`, { scheduleId: to.schedule })).body.error.code, 'not_theirs');
  await ask(desk(), 'POST', '/v1/family-referrals/sent-by', { familyId: to.family, referrerFamilyId: null, reason: 'They walked in' });
  await mornings('2027-02-04', '2027-02-21');
  assert.deepEqual([await status(to), await live(), await free()], [['declined', 'nobody'], 0, []]);
  await balanced();
});

test('staff cancel the credit on the profile: it does not come back by itself', async () => {
  const { to } = await pair();
  await mornings('2027-02-01', '2027-02-02');
  await w.pool.query(`insert into tuition_credit_events (credit_id, family_id, action, amount_cents, remaining_cents, note) select id, family_id, 'voided', -remaining_cents, 0, 'Test' from tuition_credits`);
  await w.pool.query(`update tuition_credits set voided = true, remaining_cents = 0`);
  await mornings('2027-02-03', '2027-02-05');
  assert.deepEqual([await status(to), await live()], [['check', 'credit_canceled'], 0]);
});

test('a hold moves the bill, and the free payment goes with it', async () => {
  const { from } = await pair();
  await mornings('2027-02-01', '2027-02-02');
  const held = await ask(owner(), 'POST', `/v1/memberships/${from.membership}/freeze`, { startOn: '2027-02-10', endOn: '2027-02-28', reason: 'travel', billingMode: 'push' });
  assert.ok(held.status < 300, JSON.stringify(held.body));
  await mornings('2027-02-03', '2027-04-20');
  const bills = await w.rows(`select bill_date::text as on, status, total_cents, credit_cents from recurring_billing_items where schedule_id = $1 order by bill_date`, [from.schedule]);
  assert.equal(bills[0].total_cents, 0, JSON.stringify(bills));
  assert.ok(bills.slice(1).every(row => row.total_cents === 20000 && row.credit_cents === 0) && bills.length >= 2, JSON.stringify(bills));
  assert.deepEqual([(await free()).map(row => row[2]), await live()], [['used'], 0]);
  await balanced();
});

test('two records of one household put together: the reward follows, and one family is never both sides', async () => {
  const { from, to } = await pair();
  const target = await newKid({ schedule: false });
  await mornings('2027-02-01', '2027-02-02');
  await w.pool.query(`update memberships set family_id = $2 where family_id = $1`, [from.family, target.family]);
  await w.pool.query(`update members set family_id = $2 where family_id = $1`, [from.family, target.family]);
  await w.pool.query(`update families set merged_into = $2 where id = $1`, [from.family, target.family]);
  await mornings('2027-02-03', '2027-02-04');
  assert.deepEqual([await status(to), await free(), await live()], [['placed', null], [['2027-02-15', 20000, 'placed']], 20000]);
  await w.pool.query(`update memberships set family_id = $2 where family_id = $1`, [to.family, target.family]);
  await w.pool.query(`update families set merged_into = $2 where id = $1`, [to.family, target.family]);
  await mornings('2027-02-05', '2027-02-16');
  assert.deepEqual([await live(), await free(), await paidBy(from)], [0, [], [['2027-02-15', 20000]]]);
});

test('a scheduled cancellation: a payment before the last day is still free', async () => {
  const { from, to } = await pair();
  await mornings('2027-02-01', '2027-02-02');
  await w.pool.query(`update memberships set status = 'pending_cancel', ends_on = '2027-02-27' where id = $1`, [from.membership]);
  await mornings('2027-02-03', '2027-02-16');
  assert.deepEqual([await status(to), await paidBy(from)], [['used', null], []]);
});

for (const [method, last, day] of [['cash', '2027-02-01', '2027-02-02'], ['check', '2027-02-10', '2027-02-11']] as const) {
  test(`paid with ${method === 'cash' ? 'cash: it counts the next morning' : 'a paper check: it counts after 10 days'}`, async () => {
    const { to } = await pair({ dueOn: '2027-02-25' }, { cash: true });
    await w.deskPaid(to.family, '2027-02-01', 18000, { memberId: to.member, membershipId: to.membership, periodOn: '2027-02-01', method });
    await mornings('2027-02-01', last);
    assert.deepEqual(await status(to), ['waiting', null]);
    await morning(day);
    assert.equal((await status(to))[0], 'placed');
  });
}

test('off: nothing is made, no bill changes, and every address acts as if it is not there', async () => {
  await turnReferrals(w.pool as any, ownerActor, false);
  const from = await newKid({ dueOn: '2027-02-15', cents: 20000 });
  const code = await codeOf(from);
  const to = await newKid({ started: '2027-02-01', dueOn: '2027-02-01' });
  const before = await w.rows(`select action from family_referral_changes`);
  assert.equal(await link(to, { code }), null);
  assert.equal(await link(to, { sentBy: from.family }), null);
  await mornings('2027-02-01', '2027-02-16');
  assert.deepEqual([await paidBy(from), await paidBy(to)], [[['2027-02-15', 20000]], [['2027-02-01', 10000]]]);
  for (const table of ['family_referral_awards', 'family_referral_payments', 'tuition_credits', 'referral_rewards']) assert.equal((await w.rows(`select 1 from ${table}`)).length, 0, table);
  assert.equal((await w.rows(`select action from family_referral_changes`)).length, before.length);
  const family = w.login({ role: 'guardian', email: 'parent1@example.test', familyIds: [from.family], platformRole: 'family', canFinance: false });
  assert.deepEqual([(await ask('', 'GET', '/v1/public/referral-link')).status, (await ask(family, 'GET', '/v1/me/referral-link')).status, (await ask(family, 'POST', '/v1/me/referral-link', {})).status], [404, 404, 404]);
  assert.deepEqual((await ask(owner(), 'GET', '/v1/family-referrals')).body, { on: false });
  assert.equal((await ask(owner(), 'POST', '/v1/family-referrals/sent-by', { familyId: to.family, referrerFamilyId: from.family, reason: 'Trying' })).body.error.code, 'off');
  // Turned on later: the family that joined while it was off earns nothing by itself.
  await turnReferrals(w.pool as any, ownerActor, true, new Date('2027-02-17T18:00:00Z'));
  await mornings('2027-02-17', '2027-03-16');
  assert.deepEqual([await live(), (await paidBy(from)).length], [0, 2]);
  assert.equal((await ask(owner(), 'POST', '/v1/family-referrals/sent-by', { familyId: to.family, referrerFamilyId: from.family, reason: 'Trying' })).body.error.code, 'before_start');
});

test('turning it off cancels what was not used, says how many first, and turning it on again brings nothing back', async () => {
  const { from, to } = await pair({ cadence: 'every_2_weeks' });
  await mornings('2027-02-01', '2027-02-15');
  const settings = await ask(owner(), 'GET', '/v1/family-referrals/settings');
  assert.deepEqual([settings.body.on, settings.body.canChange, settings.body.open], [true, true, { freePayments: 2, waiting: 0, toCheck: 0 }]);
  for (const who of [desk(), w.login({ role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], platformRole: 'school_lead' })]) {
    assert.equal((await ask(who, 'POST', '/v1/family-referrals/settings', { on: false })).body.error.code, 'owner_only');
  }
  assert.equal((await ask(owner(), 'POST', '/v1/family-referrals/settings', { on: false })).body.on, false);
  assert.deepEqual([await free(), await live(), await status(to)], [[['2027-02-15', 20000, 'used']], 0, ['check', 'switched_off']]);
  await mornings('2027-02-16', '2027-03-01');
  assert.deepEqual(await paidBy(from), [['2027-03-01', 20000]]);
  await ask(owner(), 'POST', '/v1/family-referrals/settings', { on: true });
  await mornings('2027-03-02', '2027-03-16');
  assert.deepEqual([await live(), (await paidBy(from)).length], [0, 2]);
  assert.deepEqual(await openRewards(w.pool as any), { freePayments: 0, waiting: 0, toCheck: 1 });
  await balanced();
});

test('a refund after the reward is over or the switch is off cannot bring the credit back', async () => {
  const { from } = await pair({ cadence: 'yearly', cents: 240000 });
  await mornings('2027-02-01', '2027-02-16');
  await ask(owner(), 'POST', '/v1/family-referrals/settings', { on: false });
  const ref = (await w.one(`select payment_ref::text as ref from manual_payments where family_id = $1`, [from.family])).ref;
  await giveBack(ref, 220000);
  assert.equal(await live(), 20000, 'the refund itself gives it back');
  await morning('2027-02-17');
  assert.equal(await live(), 0);
  await balanced();
});

/** The free part is on a bill, and the card says no every time. */
async function declinedBill() {
  const { from, to } = await pair({ cadence: 'every_6_months', cents: 120000 });
  await mornings('2027-02-01', '2027-02-14');
  w.answers.set(from.profile, Array(9).fill('decline'));
  await morning('2027-02-15');
  const bill = await w.item(from, '2027-02-15');
  assert.deepEqual([bill.status, bill.credit_cents, bill.total_cents, await live()], ['declined', 20000, 100000, 0]);
  return { from, to, bill };
}
const waive = (id: string) => ask(owner(), 'POST', `/v1/admin/billing/items/${id}/resolve`, { action: 'waive', note: 'Agreed with the family' });
const nextBill = async (from: Kid, day: string) => { const line = (await planBillingRun(w.pool as any, { on: day, locationIds: ['waunakee'] })).lines.find(row => row.scheduleId === from.schedule && row.dueOn === day)!; return [line.creditCents, line.tuitionCents]; };

for (const [what, over] of [
  ['the switch is off', async () => { await ask(owner(), 'POST', '/v1/family-referrals/settings', { on: false }); }],
  ['the friend’s first payment went back', async (to: Kid) => { await giveBack((await award(to)).ref, 18000); }],
] as const) {
  test(`a declined bill that is waived after ${what}: its credit never lowers a later bill`, async () => {
    for (const how of ['the button', 'another way'] as const) {
      if (how === 'another way') { await w.reset(); on('2027-01-01'); await w.pool.query('truncate tuition_credits, tuition_credit_events, family_referral_changes, family_referral_awards, family_referral_payments cascade'); await turnReferrals(w.pool as any, ownerActor, true, START); }
      const { from, to, bill } = await declinedBill();
      await over(to);
      await morning('2027-02-16');
      assert.ok(['check', 'taken_back'].includes((await status(to))[0]));
      if (how === 'the button') {
        assert.equal((await waive(bill.id)).status, 200);
        assert.equal(await live(), 0, 'gone at once');
      } else {
        await withTx(w.pool as any, client => returnCredits(client, { scheduleId: from.schedule, dueOn: '2027-02-15', locationId: 'waunakee' }, { by: 'owner@example.test', note: 'Test' }));
        assert.equal(await live(), 20000, 'given back');
        await morning('2027-02-17');
        assert.equal(await live(), 0, 'gone the next morning');
      }
      assert.deepEqual(await free(), []);
      assert.deepEqual(await nextBill(from, '2027-08-15'), [0, 120000]);
      await balanced();
    }
  });
}

test('a declined bill that is waived while the reward is good: the free part goes to the next bill', async () => {
  const { from, to, bill } = await declinedBill();
  assert.equal((await waive(bill.id)).status, 200);
  await morning('2027-05-10');
  assert.deepEqual([await status(to), await free(), await nextBill(from, '2027-08-15')], [['placed', null], [['2027-08-15', 20000, 'placed']], [20000, 100000]]);
  await balanced();
});

test('after undo 256, a bill that gives its credit back lowers nothing', async () => {
  const { from } = await declinedBill();
  await ask(owner(), 'POST', '/v1/family-referrals/settings', { on: false });
  await w.pool.query(readFileSync(new URL('../migrations/undo/256_family_referrals.sql', import.meta.url), 'utf8'));
  try {
    await withTx(w.pool as any, client => returnCredits(client, { scheduleId: from.schedule, dueOn: '2027-02-15', locationId: 'waunakee' }, { by: 'owner@example.test', note: 'Test' }));
    assert.deepEqual(await nextBill(from, '2027-08-15'), [0, 120000]);
  } finally { await w.pool.query(readFileSync(new URL('../migrations/256_family_referrals.sql', import.meta.url), 'utf8')); }
});

/** Staff move this student to another plan, through the real address. */
async function toPlan(kid: Kid, interval: string, cents: number) {
  const plan = await w.plan('waunakee', `Plan ${interval} ${cents}`, cents, interval);
  const done = await ask(owner(), 'POST', `/v1/memberships/${kid.membership}/transfer`, { toPlanId: plan, amountCents: cents, reason: 'Another plan' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
}

test('monthly to every 2 weeks before anything is used: one free payment becomes two', async () => {
  const { from, to } = await pair();
  await mornings('2027-02-01', '2027-02-03');
  await toPlan(from, 'every_2_weeks', 10000);
  assert.deepEqual([(await award(to)).n, await free()], [2, [['2027-02-15', 10000, 'placed'], ['2027-03-01', 10000, 'placed']]], 'at once, not the next morning');
  await mornings('2027-02-04', '2027-03-16');
  assert.deepEqual([await paidBy(from), await status(to), await live()], [[['2027-03-15', 10000]], ['used', null], 0]);
  await balanced();
});

test('every 2 weeks to monthly before anything is used: two free payments become one', async () => {
  const { from, to } = await pair({ cadence: 'every_2_weeks', cents: 10000 });
  await mornings('2027-02-01', '2027-02-03');
  await toPlan(from, 'monthly', 20000);
  assert.deepEqual([(await award(to)).n, await free(), await live()], [1, [['2027-02-15', 20000, 'placed']], 20000]);
  await mornings('2027-02-04', '2027-03-16');
  assert.deepEqual([await paidBy(from), await status(to), await live()], [[['2027-03-15', 20000]], ['used', null], 0]);
  await balanced();
});

test('the student leaves and a sister pays monthly: one of her payments is free, not two', async () => {
  const { from, to } = await pair({ cadence: 'every_2_weeks', cents: 10000 });
  const sister = await newKid({ family: from.family, name: 'Sister', dueOn: '2027-02-20', cents: 21000 });
  await mornings('2027-02-01', '2027-02-03');
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [from.membership]);
  await w.pool.query(`update imported_billing_schedules set schedule_status = 'cancelled' where id = $1`, [from.schedule]);
  await mornings('2027-02-04', '2027-03-21');
  assert.deepEqual([(await award(to)).n, await free(), await paidBy(sister), await live()], [1, [['2027-02-20', 21000, 'used']], [['2027-03-20', 21000]], 0]);
  await balanced();
});

test('weekly to yearly: one month of one bill, not of the next four', async () => {
  const { from, to } = await pair({ cadence: 'weekly', cents: 5000 });
  await mornings('2027-02-01', '2027-02-03');
  assert.equal((await free()).length, 4);
  await w.pool.query(`update imported_billing_schedules set billing_cadence = 'yearly', amount_cents = 240000 where id = $1`, [from.schedule]);
  await mornings('2027-02-04', '2027-02-16');
  assert.deepEqual([(await award(to)).n, await free(), await paidBy(from), await status(to), await live()], [1, [['2027-02-15', 20000, 'used']], [['2027-02-15', 220000]], ['used', null], 0]);
  await balanced();
});

for (const [cadence, cents, usedBefore, next, price, more] of [
  // What is left is worked out again and rounded to whole payments. Half of one counts as one.
  ['every_2_weeks', 10000, 1, 'monthly', 20000, 1], ['every_2_weeks', 10000, 1, 'weekly', 5000, 2], ['weekly', 5000, 1, 'monthly', 20000, 1], ['weekly', 5000, 3, 'monthly', 20000, 0], ['weekly', 5000, 1, 'every_2_weeks', 10000, 2],
] as const) {
  test(`${cadence}, ${usedBefore} used, then ${next}: ${more} more`, async () => {
    const { from, to } = await pair({ cadence, cents });
    await mornings('2027-02-01', new Date(Date.parse('2027-02-15') + (usedBefore - 1) * 7 * 86400000 + 86400000).toISOString().slice(0, 10));
    assert.equal((await free()).filter(row => row[2] === 'used').length, usedBefore);
    await toPlan(from, next, price);
    assert.deepEqual([(await free()).filter(row => row[2] === 'placed').map(row => row[1]), (await award(to)).n], [Array(more).fill(price), usedBefore + more]);
    await mornings(new Date(Date.parse(w.today()) + 86400000).toISOString().slice(0, 10), '2027-04-10');
    assert.deepEqual([await status(to), (await free()).length, await live()], [['used', null], usedBefore + more, 0]);
    await balanced();
  });
}

test('another plan on the day of the bill, then the billing run by hand: nothing is charged', async () => {
  const { from } = await pair();
  await mornings('2027-02-01', '2027-02-14');
  on('2027-02-15');
  await runFamilyReferrals(w.pool as any, { now: w.deps().now });
  await toPlan(from, 'monthly', 26000);
  await w.run();
  const bill = await w.item(from, '2027-02-15');
  assert.deepEqual([bill.status, bill.credit_cents, bill.total_cents, await paidBy(from)], ['settled', 26000, 0, []]);
  await balanced();
});

test('a hold saved after the morning step takes the free payment along at once', async () => {
  const { from } = await pair();
  await mornings('2027-02-01', '2027-02-02');
  const held = await ask(owner(), 'POST', `/v1/memberships/${from.membership}/freeze`, { startOn: '2027-02-10', endOn: '2027-02-28', reason: 'travel', billingMode: 'push' });
  assert.ok(held.status < 300, JSON.stringify(held.body));
  const due = (await w.one(`select crm_next_bill_on::text as on from imported_billing_schedules where id = $1`, [from.schedule])).on;
  assert.notEqual(due, '2027-02-15');
  assert.deepEqual(await free(), [[due, 20000, 'placed']]);
});

test('two people paid the first bill: the part that stayed keeps the reward, and staff are told what went back', async () => {
  const { to } = await pair({ dueOn: '2027-02-25' }, { cash: true });
  on('2027-02-01');
  for (const [n, cents] of [[1, 1000], [2, 17000]]) await w.deskPaid(to.family, w.today(), cents, { memberId: to.member, method: 'cash', claimKey: `part-${n}` });
  await mornings('2027-02-02', '2027-02-04');
  assert.equal((await status(to))[0], 'placed');
  const parts = (await w.rows(`select payment_ref::text as ref, amount_cents from manual_payments where family_id = $1 order by amount_cents desc`, [to.family])).map(row => [row.ref, row.amount_cents]) as Array<[string, number]>;
  assert.deepEqual((await w.one(`select first_payment_refs as refs from family_referral_awards where new_family_id = $1`, [to.family])).refs.sort(), parts.map(row => row[0]).sort());
  await giveBack(...parts[0]);
  await morning('2027-02-05');
  assert.deepEqual([await status(to), (await award(to)).look, await live()], [['placed', null], 'part_refunded', 20000]);
  await giveBack(...parts[1]);
  await morning('2027-02-06');
  assert.deepEqual([await status(to), (await award(to)).look, await live()], [['taken_back', 'money_back'], null, 0]);
  await balanced();
});

test('the same child under the other parent’s account, or somebody who was here before: a person answers first', async () => {
  const born = (kid: Kid, name: string, day: string | null) => w.pool.query(`update members set first_name = $2, last_name = 'Sample', birth_date = $3 where id = $1`, [kid.member, name, day]);
  const { from, to } = await pair();
  // A former student of the family that sent them.
  const former = await newKid({ family: from.family, status: 'cancelled', schedule: false, memberStatus: 'inactive' });
  await born(former, 'Robin', '2016-05-01');
  await born(to, ' robin ', '2016-05-01');
  // Here before, in a third family, and no birthday on one side.
  const other = await pair({ dueOn: '2027-02-16' }, {});
  await born(await newKid({ status: 'cancelled', schedule: false }), 'Casey', null);
  await born(other.to, 'Casey', '2015-03-03');
  // The same name and another birthday is another child.
  const twin = await pair({ dueOn: '2027-02-17' }, {});
  await born(await newKid({ status: 'cancelled', schedule: false }), 'Devon', '2012-01-01');
  await born(twin.to, 'Devon', '2017-09-09');
  // On the old GymDesk list.
  const list = await pair({ dueOn: '2027-02-18' }, {});
  await born(list.to, 'Emery', '2015-03-03');
  await w.pool.query(`insert into imported_former_members (location_id, gymdesk_member_id, status, first_name, last_name, plan_name) values ('waunakee', 'gd-old-1', 'cancelled', 'Emery', 'Sample', 'Standard') on conflict do nothing`);
  await mornings('2027-02-01', '2027-02-02');
  assert.deepEqual([await status(to), await status(other.to), await status(twin.to), await status(list.to)], [['check', 'same_student'], ['check', 'same_student'], ['placed', null], ['check', 'same_student']]);
  assert.match((await ask(owner(), 'GET', '/v1/family-referrals?tab=check')).body.rows[0].why, /Is this a new student\?/);
  await yes(other.to);
  assert.equal((await status(other.to))[0], 'placed');
  await w.pool.query(`delete from imported_former_members where gymdesk_member_id = 'gd-old-1'`);
});

test('a family that was here before the link was used is nobody’s new family, also after it pays again', async () => {
  const from = await newKid({ dueOn: '2027-02-15', cents: 20000 });
  const member = await newKid({ started: '2027-02-01', dueOn: '2027-02-01' });
  const { email } = await w.one(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1`, [member.family]);
  await morning('2027-02-01');
  // Somebody types their email with a link the day after. No class, and nobody enrolls.
  const lead = (await w.one(`insert into leads (location_id, guardian_name, child_name, email, pipeline_status) values ('waunakee', 'Pat Sample', 'Kid', $1, 'new') returning id`, [email])).id;
  await w.pool.query(`insert into referrals (referral_code_id, referrer_family_id, referred_lead_id, location_id, status, referred_email, created_at) select id, family_id, $2, 'waunakee', 'lead', $3, now() + interval '1 second' from referral_codes where code = $1`, [await codeOf(from), lead, email]);
  await mornings('2027-02-02', '2027-03-03');
  assert.deepEqual([(await w.rows('select 1 from family_referral_awards')).length, await live(), await paidBy(from), (await paidBy(member)).length], [0, 0, [['2027-02-15', 20000]], 2]);
});

test('credits, bonus months, and dollar rules from before change no bill, on or off', async () => {
  const kid = await newKid({ dueOn: '2027-02-15', cents: 20000 });
  const had = await newKid({ dueOn: '2027-02-15', cents: 20000 });
  await w.pool.query(`insert into tuition_credits (family_id, location_id, amount_cents, remaining_cents, reason, note) values ($1, 'waunakee', 3000, 3000, 'referral_reward', 'An older reward')`, [had.family]);
  const code = await codeOf(kid);
  await w.pool.query(`insert into referrals (referral_code_id, referrer_family_id, location_id, status, created_at) select id, family_id, 'waunakee', 'converted', '2026-01-01' from referral_codes where code = $1`, [code]);
  await w.pool.query(`insert into referral_rewards (referral_id, referrer_family_id, location_id, month_index, status) select id, referrer_family_id, 'waunakee', 1, 'pending' from referrals`);
  await w.pool.query(`update referral_program_rules set referrer_credit_cents = 5000, active = true`);
  const plan = async () => (await planBillingRun(w.pool as any, { on: '2027-02-15', locationIds: ['waunakee'] })).lines.map(line => [line.scheduleId, line.creditCents, line.totalCents]).sort();
  const on = await plan();
  await mornings('2027-02-01', '2027-02-03');
  assert.deepEqual(await plan(), on);
  await turnReferrals(w.pool as any, ownerActor, false);
  assert.deepEqual(await plan(), on);
  // Any unused tuition credit already lowers the next bill today, whatever its reason. That is not new.
  assert.deepEqual(on.map(row => row[1]).sort(), [0, 3000]);
  assert.equal((await currentBalance(w.pool as any, { actor: { role: 'guardian', familyIds: [had.family], locationIds: [], email: 'x@example.test' } as any })).creditCents, 3000);
});

test('Go Ninja is not part of it', async () => {
  const from = await newKid({ dueOn: '2027-02-15' });
  const to = await newKid({ location: 'goninjaW', started: '2027-02-01', dueOn: '2027-02-01' });
  assert.equal(await link(to, { locationId: 'goninjaW', code: await codeOf(from) }), null);
  const only = w.login({ role: 'guardian', email: 'gn@example.test', familyIds: [to.family], platformRole: 'family', canFinance: false });
  assert.equal((await ask(only, 'GET', '/v1/me/referral-link')).status, 404);
  assert.equal((await ask(only, 'POST', '/v1/me/referral-link', {})).status, 404);
});

test('the family’s card: a link only when they press the button, and nothing about the friend', async () => {
  const { from, to } = await pair({ cadence: 'every_2_weeks' }, { name: 'Zelda' });
  await w.pool.query('delete from referral_codes where family_id = $1', [from.family]);
  const me = await parentOf(from);
  const card = await ask(me(), 'GET', '/v1/me/referral-link');
  assert.deepEqual([card.status, card.body.link, card.body.payments, card.body.canMake], [200, null, 2, true], JSON.stringify(card.body));
  assert.equal(card.body.text, 'When a new student joins LVLUP with your link and their first tuition payment goes through, your next two tuition payments are free.');
  assert.equal((await w.rows('select 1 from referral_codes')).length, 0);
  const [made, again] = await Promise.all([ask(me(), 'POST', '/v1/me/referral-link', {}), ask(me(), 'POST', '/v1/me/referral-link', {})]);
  assert.deepEqual([made.status, made.body.link], [200, again.body.link]);
  assert.match(made.body.link.url, /^https:\/\/lvlupma\.com\/r\/[A-Z0-9]{8}$/);
  assert.ok(made.body.link.qr.length <= 32 && made.body.link.qr === made.body.link.url.toUpperCase());
  assert.deepEqual(card.body.friends.map((row: any) => [row.step, row.text]), [['joined', 'A friend joined']]);
  await mornings('2027-02-01', '2027-02-02');
  const friends = async () => (await ask(me(), 'GET', '/v1/me/referral-link')).body.friends.map((row: any) => [row.step, row.text, row.on]);
  assert.deepEqual(await friends(), [['placed', 'Your tuition on February 15 and March 1 is free', '2027-02-15']]);
  await giveBack((await award(to)).ref, 18000);
  await morning('2027-02-03');
  const told = JSON.stringify(await friends());
  assert.match(told, /No reward for this one\. Questions\? Ask your school\./);
  assert.doesNotMatch(told, /Zelda|refund|Waunakee|180/i);
  assert.equal((await ask('', 'GET', '/v1/public/referral-link')).body.on, true);
});

test('a family that pays for a year or 6 months at once is told about one month, never a free payment', async () => {
  for (const [cadence, cents] of [['yearly', 240000], ['every_6_months', 120000]] as const) {
    const { from } = await pair({ cadence, cents });
    const me = await parentOf(from);
    const card = async () => (await ask(me(), 'GET', '/v1/me/referral-link')).body;
    assert.equal((await card()).text, 'When a new student joins LVLUP with your link and their first tuition payment goes through, one month of your tuition is free. It comes off your next tuition payment.');
    await mornings('2027-02-01', '2027-02-02');
    assert.deepEqual((await card()).friends.map((row: any) => row.text), ['$200 comes off your tuition on February 15']);
    const rows = (await ask(owner(), 'GET', '/v1/family-referrals?tab=coming')).body.rows;
    assert.ok(rows.every((row: any) => row.free[0].oneMonth), 'staff see that it is one month');
    await mornings('2027-02-03', '2027-02-16');
    assert.deepEqual([await paidBy(from), (await card()).friends[0].text], [[['2027-02-15', cents - 20000]], 'Used on February 15']);
    await w.pool.query(`truncate family_referral_payments, family_referral_awards cascade`);
    on('2027-01-01');
    await w.pool.query(`update guardians set email = 'before-' || id || '@example.test' where email = 'me@example.test'`);
  }
  const late = await pair({ cadence: 'yearly', cents: 240000, dueOn: '2028-02-01' });
  await mornings('2027-02-01', '2027-02-02');
  const me = (await parentOf(late.from))();
  assert.equal((await ask(me, 'GET', '/v1/me/referral-link')).body.friends[0].text, 'Your free month is on the way');
});

test('a grown student who signs in as themselves has the card. A child on a parent’s account does not', async () => {
  const kid = await newKid({ dueOn: '2027-02-15' });
  await w.pool.query(`update members set email = 'grown@example.test' where id = $1`, [kid.member]);
  const me = (over = {}) => w.login({ role: 'member', email: 'grown@example.test', familyIds: [kid.family], memberId: kid.member, platformRole: 'family', canFinance: false, ...over });
  assert.equal((await ask(me(), 'GET', '/v1/me/referral-link')).status, 404, 'the parent has it');
  // The parent on the account is the same person, with another email.
  await w.pool.query(`update guardians g set first_name = m.first_name, last_name = m.last_name from guardian_families gf, members m where gf.guardian_id = g.id and gf.family_id = $1 and m.id = $2`, [kid.family, kid.member]);
  assert.equal((await ask(me(), 'GET', '/v1/me/referral-link')).status, 200);
  const made = await ask(me(), 'POST', '/v1/me/referral-link', {});
  assert.match(made.body.link.url, /\/r\/[A-Z0-9]{8}$/);
  // Nobody else on the account can sign in.
  await w.pool.query(`update guardians g set first_name = 'Pat', email = 'none-1@placeholder.invalid' from guardian_families gf where gf.guardian_id = g.id and gf.family_id = $1`, [kid.family]);
  assert.equal((await ask(me(), 'GET', '/v1/me/referral-link')).status, 200);
  assert.equal((await ask(me({ email: 'else@example.test' }), 'GET', '/v1/me/referral-link')).status, 404);
});

test('the free payment is plain on the family’s next payment and history, and is not money they hold', async () => {
  const { from } = await pair();
  await mornings('2027-02-01', '2027-02-02');
  const actor = { role: 'guardian', familyIds: [from.family], locationIds: [], email: 'x@example.test' } as any;
  assert.equal((await currentBalance(w.pool as any, { actor })).creditCents, 0);
  const seen = await upcomingPayments(w.pool as any, ENV as any, { places: [{ familyId: from.family, schoolId: 'waunakee', methods: [] }], now: new Date('2027-02-10T18:00:00Z') } as any);
  const line = seen.lines.find(row => row.kind === 'covered') || seen.lines[0];
  assert.deepEqual([line?.kind, line?.creditCents, line?.amountCents, line?.creditLabel], ['covered', 20000, 0, REFERRAL_LABEL], JSON.stringify(seen.lines));
  await mornings('2027-02-03', '2027-02-15');
  const { items } = await billingHistory(w.pool as any, { actor });
  assert.deepEqual(items.map(item => [item.label, item.amountCents, item.moneyCents]), [['Referral: free payment', 20000, 0]]);
});

test('who may see and do what', async () => {
  const { from, to } = await pair();
  await mornings('2027-02-01', '2027-02-02');
  const id = (await award(to)).id;
  const row = (await ask(desk(), 'GET', '/v1/family-referrals?tab=coming')).body.rows[0];
  assert.equal(row.free[0].cents, undefined, 'no amounts without the money side');
  const rich = (await ask(owner(), 'GET', '/v1/family-referrals?tab=coming')).body;
  assert.deepEqual([rich.rows[0].free[0].cents, rich.givenCents, rich.counts], [20000, 0, { check: 0, waiting: 0, coming: 1, used: 0, all: 1 }]);
  const verona = desk({ locationIds: ['verona'], email: 'verona@example.test' });
  assert.deepEqual((await ask(verona, 'GET', '/v1/family-referrals?tab=all')).body.rows, []);
  assert.equal((await ask(verona, 'POST', `/v1/family-referrals/${id}/decline`, { reason: 'Not mine' })).status, 404);
  assert.equal((await ask(verona, 'GET', `/v1/family-referrals/family?familyId=${from.family}`)).status, 404);
  const coach = w.login({ role: 'staff', email: 'coach@example.test', locationIds: ['waunakee'], platformRole: 'coach', canFinance: false });
  assert.equal((await ask(coach, 'GET', '/v1/family-referrals')).status, 403);
  await w.pool.query(`update guardians set email = 'desk@example.test' where id = (select guardian_id from guardian_families where family_id = $1)`, [from.family]);
  assert.equal((await ask(desk(), 'POST', `/v1/family-referrals/${id}/decline`, { reason: 'My own' })).body.error.code, 'own_family');
  const q = await ask(owner(), 'GET', '/v1/family-referrals/search?q=' + encodeURIComponent(from.name));
  assert.ok(q.body.families.some((one: any) => one.familyId === from.family), JSON.stringify(q.body));
  const one = await ask(owner(), 'GET', `/v1/family-referrals/family?familyId=${to.family}`);
  assert.deepEqual([one.body.sentBy.from.familyId, one.body.sent.length], [from.family, 0]);
});

test('the database change runs twice, keeps the owner’s choice, and can be undone', async () => {
  const up = readFileSync(new URL('../migrations/256_family_referrals.sql', import.meta.url), 'utf8');
  const down = readFileSync(new URL('../migrations/undo/256_family_referrals.sql', import.meta.url), 'utf8');
  await w.pool.query(up);
  await w.pool.query(up);
  assert.equal((await referralSetting(w.pool as any)).on, true, 'a re-run keeps the switch');
  await pair();
  await mornings('2027-02-01', '2027-02-02');
  assert.equal(await live(), 20000);
  await assert.rejects(w.pool.query(down), /off/i, 'not while it is on');
  await w.pool.query(`update crm_feature_flags set enabled = false where key = 'family_referrals'`);
  await w.pool.query(down);
  await w.pool.query(down);
  assert.equal(await live(), 0, 'no credit is left behind');
  assert.equal((await referralSetting(w.pool as any)).on, false, 'the Worker still runs without the tables');
  assert.deepEqual(await runFamilyReferrals(w.pool as any), { off: true, failed: [] });
  assert.equal((await ask('', 'GET', '/v1/public/referral-link')).status, 404);
  await mornings('2027-02-03', '2027-02-15');
  await w.pool.query(up);
  assert.equal((await referralSetting(w.pool as any)).on, false);
  assert.ok(chicagoToday());
});

test('the email about a free payment is off. Turned on, it is sent once, and never about the past', async () => {
  const sent: any[] = [];
  const deps = { env: { EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', PAYMENT_RECEIPTS_ENABLED: '1', RESEND_FROM_LVLUP: 'LVLUP <desk@example.test>' }, emailSender: async (msg: any) => { sent.push(msg); return { providerMessageId: `m${sent.length}` }; } } as any;
  await w.pool.query(`update family_referral_settings set email_from = null`);
  await pair();
  await mornings('2027-02-01', '2027-02-02');
  assert.deepEqual([await sendEarnedEmails(w.pool as any, deps), sent.length], [{ earnedEmails: 0 }, 0]);
  await w.pool.query(`update family_referral_settings set email_from = now() + interval '10 years'`);
  assert.deepEqual([await sendEarnedEmails(w.pool as any, deps), sent.length], [{ earnedEmails: 0 }, 0], 'earned before it was turned on');
  await w.pool.query(`update family_referral_settings set email_from = '2020-01-01'`);
  try {
    assert.deepEqual(await sendEarnedEmails(w.pool as any, deps), { earnedEmails: 1 });
    assert.deepEqual(await sendEarnedEmails(w.pool as any, deps), { earnedEmails: 0 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].subject, 'You earned a free tuition payment');
    assert.match(sent[0].text, /Your tuition on February 15 is free\./);
    assert.doesNotMatch(sent[0].text, /\(\d{3}\)|\btel\b|\bsms\b|Kid\d/);
    await turnReferrals(w.pool as any, ownerActor, false);
    assert.deepEqual(await sendEarnedEmails(w.pool as any, deps), { earnedEmails: 0 });
  } finally { await w.pool.query(`update family_referral_settings set email_from = null`); }
});
