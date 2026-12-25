/**
 * A student who joined here before the app charges tuition by itself: every month is paid at the
 * desk, once, and a paid month never comes back. Early, late, in parts, several at once, given
 * back, on hold, at another price, and on the day recurring billing starts.
 * A real local database, a pretend Authorize.net, and a pretend clock.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { after, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { upcomingBill } from '../src/billing-price.ts';
import { refreshHoldDate } from '../src/billing-schedule.ts';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { runDailyRecurringBilling } from '../src/daily-recurring-billing.ts';
import { chicagoToday } from '../src/dates.ts';
import { settleDeskBills } from '../src/desk-settle.ts';
import { currentBalance } from '../src/member-billing.ts';
import { freezeMembership } from '../src/membership-lifecycle.ts';
import { loadPaidPayment, saveMoneyBack, saveOutsideMoneyBack } from '../src/money-back.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { withTx } from '../src/query.ts';
import { allowRefunds, call as rawCall, clearMoney, closeDesk, FAMILY, gateway, login, MEMBER, openDesk, pool, saveCard } from './money-desk.ts';

const LIVE = { BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1', AUTHORIZENET_API_LOGIN_ID: 'x', AUTHORIZENET_TRANSACTION_KEY: 'x' };
const ownerActor = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner' } as any;
let n = 0;
let membership = '';
let schedule = '';
let card = '';
const charged: number[] = [];

const at = (day: string, time = '18:00:00') => mock.timers.setTime(Date.parse(`${day}T${time}Z`));
// Signed when asked, because a login does not last for months.
const desk = () => login({ email: 'desk@example.test', platformRole: 'front_desk' });
const owner = () => login({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner' });
async function ask(who: () => string, path: string, body?: unknown, method = 'POST'): Promise<{ status: number; body: any }> {
  try { return await rawCall(who(), method, path, body); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
const sale = (cents: number) => ({ memberId: MEMBER, locationId: 'waunakee', expectedTotalCents: cents, lineItems: [{ kind: 'misc', category: 'tuition', description: 'Tuition', amountCents: cents, qty: 1 }] });
const cash = (dueOn: string | null, cents = 15000, over: Record<string, unknown> = {}) => ask(desk, '/v1/pos/manual-payment', {
  ...sale(cents), method: 'cash', register: true, saleKey: `months-key-${++n}00000000`, confirmDuplicate: true, ...(dueOn ? { due: { scheduleId: schedule, dueOn } } : {}), ...over,
});
const byCard = (dueOn: string, cents = 15000) => ask(desk, '/v1/pos/charge', {
  ...sale(cents), paymentMethodId: card, idempotencyKey: `months-key-${++n}00000000`, due: { scheduleId: schedule, dueOn },
});
const next = () => upcomingBill(pool as any, ownerActor, membership) as Promise<any>;
/** The stored date, whether that payment is in, and what the desk is offered. */
const shown = async () => {
  const now = await next();
  const offer = now.deskBill || now.deskAhead;
  return [now.nextBillOn, now.paidAtDesk ? 'paid' : 'due', offer ? `${(now.deskBill ? now.deskOpen : now.deskAhead).dueOn} ${offer.amountCents}` : null];
};
const code = (res: { body: any }) => res.body.error?.code;
const items = async () => (await pool.query(`select bill_date::text as on, status, reason, amount_cents from recurring_billing_items order by bill_date`)).rows.map(row => [row.on, row.status, row.reason, row.amount_cents]);
const paid = async () => (await pool.query(`select payment_ref::text as ref, period_on::text as on, sum(amount_cents)::int as cents from manual_payments where entry_type = 'payment' group by 1, 2 order by 2, 1`)).rows;
const refund = async (ref: string, amountCents: number) => ask(owner, `/v1/billing/payments/${ref}/refund`, { confirm: true, amountCents, reason: 'Changed plans', idempotencyKey: `months-refund-${++n}0000` });
const bankTakes = async (ref: string, cents: number, type: 'return' | 'chargeback', on: string) => withTx(pool as any, async client => saveOutsideMoneyBack(client, (await loadPaidPayment(client, { paymentRef: ref }))!, {
  claimKey: `bank-${++n}`, type, transactionId: `7000000${n}`, on, reason: 'From the bank', amountCents: cents,
}));
/** Recurring billing starts at this school. GymDesk's payments are loaded up to then. */
async function turnOn(day: string) {
  await pool.query(`update recurring_billing_config set enabled = true, dry_run = false`);
  await pool.query(`update merchant_accounts set tuition_billing_on = true, environment = 'live', billing_paused = false, billing_start_on = $1::date where location_id = 'waunakee'`, [day]);
  await pool.query(`insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind, imported_at) values ('waunakee', 'gd-other', $1, $2::date, 4200, 'void', 'tuition', $2::date + time '18:00')`, [`ref-${++n}`, day]);
}
const run = () => runDailyRecurringBilling(pool as any, LIVE as any, { triggeredBy: 'cron' }, {
  now: new Date(), followUp: { env: {} } as any, attemptCharge: (async (_env: unknown, body: any) => { charged.push(body.amountCents); return { transactionId: String(60000000000 + ++n) }; }) as any,
});

before(async () => {
  await openDesk('crm_desk_months_test');
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-19T18:00:00Z') });
  const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval, public_sale) values ('waunakee', 'Standard', 'taekwondo', 15000, 'monthly', true) returning id`)).rows[0].id;
  membership = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, autopay_method, anchor_day)
    values ($1, 'waunakee', $2, 'active', 'gymdesk', '2026-11-19', '2026-11-19', '2026-11-19', 'card', 19) returning id::text as id`, [FAMILY, plan])).rows[0].id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, MEMBER]);
});
after(async () => { mock.timers.reset(); await closeDesk(); });
beforeEach(async () => {
  for (const table of ['tuition_credit_events', 'tuition_credits']) await pool.query(`delete from ${table}`);
  await clearMoney();
  charged.length = 0;
  gateway.answer = 'approve';
  for (const table of ['scheduled_payment_overrides', 'membership_freezes', 'holds', 'job_runs', 'imported_payments', 'recurring_billing_items', 'billing_charge_ledger', 'recurring_billing_runs', 'payment_profile_links', 'payment_profiles', 'imported_billing_schedules']) await pool.query(`delete from ${table}`);
  await pool.query(`update recurring_billing_config set enabled = false, dry_run = true, finish_memberships = false`);
  await pool.query(`update merchant_accounts set billing_start_on = null, tuition_billing_on = false, pass_through = false, environment = 'sandbox', billing_paused = false`);
  await pool.query(`update memberships set status = 'active', next_bill_on = '2026-11-19', anchor_day = 19 where id = $1`, [membership]);
  schedule = (await pool.query(`insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, crm_next_bill_on, source, crm_date_owned)
    values ('waunakee', 'waunakee', 'crm:1', $1, 'Standard', 15000, 'monthly', 'active', 'card', '2026-11-19', 'crm', true) returning id::text as id`, [membership])).rows[0].id;
  card = await saveCard(FAMILY, 'waunakee', '01');
  at('2026-11-19');
});

test('the second month and every one after it is due on its day, is taken once, and never comes back', async () => {
  assert.deepEqual(await shown(), ['2026-11-19', 'due', '2026-11-19 15000']);
  assert.equal((await cash('2026-11-19')).status, 201);
  // Paid on its day, so the next one shows, with the date.
  assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-12-19 15000']);
  assert.equal((await next()).lastPaidOn, '2026-11-19');
  assert.equal((await pool.query(`select next_bill_on::text as on from memberships where id = $1`, [membership])).rows[0].on, '2026-12-19');
  at('2026-12-19');
  // A screen left open since November takes nothing.
  assert.equal(code(await cash('2026-11-19')), 'already_paid');
  assert.equal((await byCard('2026-12-19')).body.charged, true);
  assert.deepEqual(await shown(), ['2027-01-19', 'due', '2027-01-19 15000']);
  at('2027-01-21');
  assert.equal((await cash('2027-01-19')).status, 201);
  assert.deepEqual([await shown(), (await items()).map(row => row.slice(0, 2)), gateway.moneySent().length], [
    ['2027-02-19', 'due', '2027-02-19 15000'], [['2026-11-19', 'settled'], ['2026-12-19', 'settled'], ['2027-01-19', 'settled']], 1]);
  for (const day of ['2026-11-19', '2026-12-19', '2027-01-19']) assert.equal(code(await cash(day)), 'already_paid');
  assert.equal((await paid()).length, 3);
  // The runs people look at are the ones that bill. These are not among them.
  assert.equal((await ask(owner, '/v1/admin/billing/runs', undefined, 'GET')).body.runs.length, 0);
});

test('a month paid before its day stays paid, and the morning job moves the date on once the day comes', async () => {
  at('2026-11-10');
  assert.equal((await cash('2026-11-19')).status, 201);
  assert.deepEqual(await shown(), ['2026-11-19', 'paid', '2026-12-19 15000']);
  assert.deepEqual(await items(), []);
  at('2026-11-19', '13:00:00');
  const jobs = await runDailyJobs(pool as any, {} as any, { now: new Date() });
  assert.deepEqual(jobs.find(job => job.job === 'desk_bills'), { job: 'desk_bills', status: 'done', detail: { families: 1, closed: 1, failed: 0 } });
  assert.deepEqual([await shown(), await items()], [['2026-12-19', 'due', '2026-12-19 15000'], [['2026-11-19', 'settled', 'crm_payment', 15000]]]);
  assert.deepEqual((await settleDeskBills(pool as any)).closed, 0);
});

test('even when nothing moved the date, a paid month is not due again and the next one can be taken', async () => {
  assert.equal((await cash('2026-11-19')).status, 201);
  // As it was before this fix: the payment is there and the date never moved.
  await pool.query('delete from recurring_billing_items');
  await pool.query('delete from billing_charge_ledger');
  await pool.query(`update imported_billing_schedules set crm_next_bill_on = '2026-11-19', crm_billed_through_on = null`);
  at('2026-12-20');
  assert.deepEqual(await shown(), ['2026-11-19', 'paid', '2026-12-19 15000']);
  assert.equal(code(await cash('2026-11-19')), 'already_paid');
  assert.equal((await cash('2026-12-19')).status, 201);
  assert.deepEqual(await shown(), ['2027-01-19', 'due', '2027-01-19 15000']);
});

test('two months late: the oldest is taken first, each once, and two people at the same time take one', async () => {
  at('2026-12-28');
  assert.deepEqual(await shown(), ['2026-11-19', 'due', '2026-11-19 15000']);
  assert.equal(code(await cash('2026-12-19')), 'bill_changed');
  const both = await Promise.all([cash('2026-11-19'), byCard('2026-11-19'), cash('2026-11-19')]);
  assert.equal(both.filter(res => res.status < 300 && (res.body.charged || res.body.persisted)).length, 1, JSON.stringify(both.map(res => res.body)));
  assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-12-19 15000']);
  assert.equal((await cash('2026-12-19')).status, 201);
  assert.deepEqual([await shown(), (await paid()).map(row => [row.on, row.cents])], [['2027-01-19', 'due', '2027-01-19 15000'], [['2026-11-19', 15000], ['2026-12-19', 15000]]]);
});

test('several months at once are taken one after another, and each settles its own month', async () => {
  for (const day of ['2026-11-19', '2026-12-19', '2027-01-19']) assert.equal((await cash(day)).status, 201, day);
  assert.deepEqual(await shown(), ['2026-12-19', 'paid', '2027-02-19 15000']);
  at('2027-02-10');
  await settleDeskBills(pool as any);
  assert.deepEqual([await shown(), (await items()).map(row => row.slice(0, 2))], [['2027-02-19', 'due', '2027-02-19 15000'], [['2026-11-19', 'settled'], ['2026-12-19', 'settled'], ['2027-01-19', 'settled']]]);
});

test('a year paid ahead still counts in its last month', async () => {
  let day = '2026-11-19';
  for (let month = 0; month < 13; month += 1) {
    assert.equal((await cash(day)).status, 201, day);
    const now = await next();
    day = (now.deskAhead || now.deskOpen || {}).dueOn;
  }
  assert.equal(day, '2027-12-19');
  at('2027-11-25');
  await settleDeskBills(pool as any);
  assert.deepEqual(await shown(), ['2027-12-19', 'due', '2027-12-19 15000']);
});

test('one ordinary tuition sale for three months pays the oldest, and the rest is asked about, not taken again', async () => {
  at('2026-11-19');
  assert.equal((await cash(null, 45000)).status, 201);
  assert.deepEqual((await items()).map(row => row.slice(0, 2)), [['2026-11-19', 'settled']]);
  at('2026-12-19');
  const now = await next();
  assert.deepEqual([now.nextBillOn, now.deskOpen.look], ['2026-12-19', [{ on: '2026-11-19', cents: 30000 }]]);
  const res = await cash('2026-12-19');
  assert.deepEqual([code(res), /\$300\.00 on 2026-11-19 may already cover this/.test(res.body.error.message)], ['look_first', true]);
  // The owner says what it was for on the Billing run page, where it is listed.
  const waiting = (await ask(owner, '/v1/admin/billing/attention?location=waunakee', undefined, 'GET')).body.waiting;
  assert.deepEqual(waiting.map((row: any) => [row.dueOn, row.reason, row.chargeNow, row.openPayments.length]), [['2026-12-19', 'paid_ahead', null, 1]]);
  const pay = waiting[0].openPayments[0];
  const answered = await ask(owner, `/v1/admin/billing/schedules/${schedule}/decide`, { action: 'paid', dueOn: '2026-12-19', payment: `${pay.source}:${pay.ref}`, note: 'Three months' });
  assert.deepEqual([answered.status, (await next()).nextBillOn], [200, '2027-01-19']);
  // Somebody who has looked can take it.
  at('2027-01-19');
  assert.equal(code(await cash('2027-01-19')), 'look_first');
  assert.equal((await cash('2027-01-19', 15000, { due: { scheduleId: schedule, dueOn: '2027-01-19', looked: true } })).status, 201);
  assert.equal((await next()).nextBillOn, '2027-02-19');
});

test('part of a month paid as an ordinary sale: the desk takes the rest once, and the next month is whole again', async () => {
  assert.equal((await cash(null, 5000)).status, 201);
  const now = await next();
  assert.deepEqual([now.deskBill.amountCents, now.deskOpen.paidCents], [10000, 5000]);
  assert.equal(code(await cash('2026-11-19')), 'total_changed');
  const both = await Promise.all([cash('2026-11-19', 10000), cash('2026-11-19', 10000)]);
  assert.deepEqual(both.map(res => res.status).sort(), [201, 409]);
  assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-12-19 15000']);
  at('2026-12-19');
  assert.deepEqual([(await next()).deskOpen.look, (await cash('2026-12-19')).status], [[], 201]);
});

test('a payment given back whole is owed again, before and after its day, and part of one is not', async () => {
  await allowRefunds();
  at('2026-11-15');
  await cash('2026-11-19');
  assert.equal((await refund((await paid())[0].ref, 15000)).status, 201);
  assert.deepEqual(await shown(), ['2026-11-19', 'due', '2026-11-19 15000']);
  at('2026-11-19');
  assert.equal((await cash('2026-11-19')).status, 201);
  assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-12-19 15000']);
  const { ref } = (await pool.query(`select payment_ref::text as ref from manual_payments p where entry_type = 'payment' and not exists (select 1 from manual_payments r where r.refund_of = p.payment_ref)`)).rows[0];
  assert.equal((await refund(ref, 5000)).status, 201);
  assert.deepEqual([await shown(), code(await cash('2026-11-19'))], [['2026-12-19', 'due', '2026-12-19 15000'], 'already_paid']);
  assert.equal((await refund(ref, 10000)).status, 201);
  // The date stays where it is. November is owed, and taken before December.
  assert.deepEqual([await shown(), await items()], [['2026-12-19', 'due', '2026-11-19 15000'], [['2026-11-19', 'skipped', 'payment_refunded', 15000]]]);
  assert.equal(code(await cash('2026-12-19')), 'bill_changed');
  assert.equal((await cash('2026-11-19')).status, 201);
  assert.deepEqual([await shown(), (await items()).map(row => row.slice(0, 2))], [['2026-12-19', 'due', '2026-12-19 15000'], [['2026-11-19', 'settled']]]);
  assert.equal(code(await cash('2026-11-19')), 'already_paid');
});

test('what the bank takes back is owed again, and only that much. A dispute waits for a person', async () => {
  await byCard('2026-11-19');
  const [{ ref }] = await paid();
  await bankTakes(ref, 4000, 'return', '2026-11-24');
  assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-11-19 4000']);
  const both = await Promise.all([cash('2026-11-19', 4000), cash('2026-11-19', 4000)]);
  assert.deepEqual(both.map(res => res.status).sort(), [201, 409]);
  assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-12-19 15000']);
  // The same before the day of the bill.
  await byCard('2026-12-19');
  const december = (await paid()).find(row => row.on === '2026-12-19')!.ref;
  await bankTakes(december, 4000, 'return', '2026-11-25');
  assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-12-19 4000']);
  await bankTakes(december, 1000, 'chargeback', '2026-11-26');
  const now = await next();
  assert.deepEqual([now.deskBill, /disputed/.test(now.deskOpen.why), code(await cash('2026-12-19', 5000))], [null, true, 'not_at_desk']);
});

test('a payment the bank takes back in two parts: the desk is asked for each part once', async () => {
  await byCard('2026-11-19');
  const [{ ref }] = await paid();
  await bankTakes(ref, 4000, 'return', '2026-11-24');
  await bankTakes(ref, 3000, 'return', '2026-11-25');
  assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-11-19 7000']);
  assert.equal((await cash('2026-11-19', 7000)).status, 201);
  await bankTakes(ref, 8000, 'return', '2026-11-26');
  assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-11-19 8000']);
  assert.equal((await cash('2026-11-19', 8000)).status, 201);
  assert.deepEqual([await shown(), (await items()).map(row => row.slice(0, 2))], [['2026-12-19', 'due', '2026-12-19 15000'], [['2026-11-19', 'settled']]]);
});

test('a hold moves months paid ahead along, and none of them is taken again', async () => {
  for (const day of ['2026-11-19', '2026-12-19', '2027-01-19']) await cash(day);
  const held = await freezeMembership(pool as any, { MEMBERSHIP_LIFECYCLE_ENABLED: '1' } as any, { actor: ownerActor, membershipId: membership, startOn: '2026-12-01', endOn: '2026-12-31', reason: 'travel' } as any);
  assert.equal(held.status, 201);
  const [stored, state, offer] = await shown();
  const days = (await paid()).map(row => row.on);
  assert.equal(state, 'paid');
  assert.equal(new Set(days).size, 3, 'one payment for each bill: ' + days);
  assert.equal(days[1], stored);
  assert.ok(offer.slice(0, 10) > days[2]);
  for (const day of days) assert.equal(code(await cash(day)), 'already_paid', day);
  assert.equal((await paid()).length, 3);
});

test('a one-time price, and a price changed after a month was paid, leave it paid', async () => {
  await pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, reason, created_by) values ($1, '2026-12-19', 15000, 5000, 'Helped at camp', 'owner@example.test')`, [membership]);
  await cash('2026-11-19');
  assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-12-19 5000']);
  assert.equal(code(await cash('2026-12-19')), 'total_changed');
  assert.equal((await cash('2026-12-19', 5000)).status, 201);
  assert.deepEqual(await shown(), ['2026-12-19', 'paid', '2027-01-19 15000']);
  await pool.query(`update scheduled_payment_overrides set undone_at = now()`);
  await pool.query(`update imported_billing_schedules set amount_cents = 17000`);
  assert.deepEqual(await shown(), ['2026-12-19', 'paid', '2027-01-19 17000']);
  at('2026-12-19');
  await settleDeskBills(pool as any);
  assert.deepEqual([await shown(), code(await cash('2026-12-19', 12000))], [['2027-01-19', 'due', '2027-01-19 17000'], 'already_paid']);
});

test('the day recurring billing starts: paid months are closed, the unpaid one is asked about, and only what is due here is charged', async () => {
  await cash('2026-11-19');
  at('2027-01-19');
  // December was never paid. January was, a moment ago would be too late to tell: it is paid ahead of the start.
  await pool.query(`update imported_billing_schedules set crm_next_bill_on = '2026-12-19'`);
  assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-12-19 15000']);
  await cash('2026-12-19');
  await cash('2027-01-19');
  await cash('2027-02-19');
  await turnOn('2027-02-01');
  at('2027-02-19');
  assert.deepEqual((await shown()).slice(0, 2), ['2027-02-19', 'paid']);
  await run();
  assert.deepEqual([charged, await shown(), (await items()).map(row => row.slice(0, 2))], [[], ['2027-03-19', 'due', null],
    [['2026-11-19', 'settled'], ['2026-12-19', 'settled'], ['2027-01-19', 'settled'], ['2027-02-19', 'settled']]]);
  at('2027-03-19');
  await run();
  await run();
  assert.deepEqual(charged, [15000]);
  assert.equal(code(await cash('2027-03-19')), 'already_paid');
});

test('a month nobody paid before the start is not charged by the first run, and the desk can still take it once', async () => {
  await turnOn('2026-12-01');
  at('2026-12-19');
  await run();
  assert.deepEqual([charged, await shown()], [[15000], ['2027-01-19', 'due', '2026-11-19 15000']]);
  assert.deepEqual((await Promise.all([cash('2026-11-19'), cash('2026-11-19')])).map(res => res.status).sort(), [201, 409]);
  await run();
  assert.deepEqual([charged, (await items()).map(row => row.slice(0, 2)), await shown()], [[15000], [['2026-11-19', 'settled'], ['2026-12-19', 'charged']], ['2027-01-19', 'due', null]]);
});

test('a card charge at the desk with no answer is not charged again by the run, and goes on once it is answered', async () => {
  gateway.answer = 'drop';
  assert.equal((await byCard('2026-11-19')).status, 502);
  await turnOn('2026-11-19');
  await run();
  await run();
  assert.deepEqual([charged, await items()], [[], []]);
  const { lines } = await planBillingRun(pool as any, { on: '2026-11-19', locationIds: ['waunakee'] });
  assert.deepEqual(lines.map(line => [line.action, line.reason]), [['decide', 'charge_unanswered']]);
  await pool.query(`update billing_gateway_claims set status = 'declined', staff_reason = null`);
  await run();
  assert.deepEqual(charged, [15000]);
});

/** What the Billing run page lists for this student today, how much, and what the family page calls past due. */
const lists = async () => {
  const { waiting, items: tried } = (await ask(owner, '/v1/admin/billing/attention?location=waunakee', undefined, 'GET')).body;
  const { lines } = await planBillingRun(pool as any, { on: chicagoToday(), locationIds: ['waunakee'] });
  return {
    attention: [...tried, ...waiting].map((row: any) => [row.dueOn, row.reason, row.totalCents, row.paidCents]),
    preview: lines.filter(line => line.action === 'decide').map(line => [line.dueOn, line.reason, line.tuitionCents]),
    family: (await currentBalance(pool as any, { actor: { role: 'guardian', familyIds: [FAMILY], locationIds: [], email: 'parent@example.test' } as any })).pastDueCents,
  };
};

for (const [cadence, cents] of [['yearly', 90000], ['every_6_months', 60000]] as const) {
  test(`a ${cadence} payment the bank returns a few days later is asked for first, before the next period`, async () => {
    await pool.query(`update imported_billing_schedules set billing_cadence = $1, amount_cents = $2`, [cadence, cents]);
    assert.equal((await byCard('2026-11-19', cents)).body.charged, true);
    const [{ ref }] = await paid();
    at('2026-11-24');
    await bankTakes(ref, cents, 'return', '2026-11-24');
    assert.deepEqual((await shown())[2], `2026-11-19 ${cents}`);
    const nextPeriod = (await next()).nextBillOn;
    assert.equal(code(await cash(nextPeriod, cents)), 'bill_changed');
    assert.equal((await cash('2026-11-19', cents)).status, 201);
    assert.deepEqual((await shown())[2], `${nextPeriod} ${cents}`);
  });
}

test('a month given back long after it was paid is offered before the next one, however old it is', async () => {
  await allowRefunds();
  for (const day of ['2026-11-19', '2026-12-19', '2027-01-19', '2027-02-19']) { at(day); assert.equal((await cash(day)).status, 201, day); }
  const november = (await paid()).find(row => row.on === '2026-11-19')!.ref;
  assert.equal((await refund(november, 15000)).status, 201);
  assert.deepEqual(await shown(), ['2027-03-19', 'due', '2026-11-19 15000']);
  at('2027-06-01');
  assert.deepEqual([await shown(), (await lists()).preview[0], (await lists()).family], [['2027-03-19', 'due', '2026-11-19 15000'], ['2026-11-19', 'payment_refunded', 15000], 15000]);
  assert.equal(code(await cash('2027-03-19')), 'bill_changed');
  assert.equal((await cash('2026-11-19')).status, 201);
  assert.equal((await shown())[2], '2027-03-19 15000');
});

for (const [first, rest] of [[4000, 11000], [100, 14900], [7810, 5000]]) {
  for (const when of ['before its day', 'after it is closed']) {
    test(`the bank takes ${first}, the desk takes it again, and the bank takes ${rest} more, ${when}: all of that is asked for`, async () => {
      const due = when === 'before its day' ? '2026-12-19' : '2026-11-19';
      if (due === '2026-12-19') await cash('2026-11-19');
      await byCard(due);
      const { ref } = (await paid()).find(row => row.on === due)!;
      await bankTakes(ref, first, 'return', '2026-11-19');
      assert.equal((await shown())[2], `${due} ${first}`);
      assert.equal((await cash(due, first)).status, 201);
      await bankTakes(ref, rest, 'return', '2026-11-20');
      assert.equal((await shown())[2], `${due} ${rest}`);
      // Nobody answers until the day has come: it does not close as paid.
      at('2026-12-19');
      await settleDeskBills(pool as any);
      assert.equal((await shown())[2], `${due} ${rest}`);
      assert.equal((await cash(due, rest)).status, 201);
      assert.notEqual((await shown())[2]?.slice(0, 10), due);
      assert.equal(code(await cash(due, rest)), 'already_paid');
    });
  }
}

test('part given back on purpose and the rest taken by the bank: the same is asked for before the day and after it', async () => {
  await allowRefunds();
  await byCard('2026-11-19');
  await byCard('2026-12-19');
  for (const day of ['2026-11-19', '2026-12-19']) {
    const { ref } = (await paid()).find(row => row.on === day)!;
    // Saved as cash would be: the pretend card network has not settled the charge yet.
    await withTx(pool as any, async client => {
      const back = (await loadPaidPayment(client, { paymentRef: ref }))!;
      const lines = back.lines.map((line: any) => ({ ...line, amountCents: 5000, taxCents: 0, feeCents: 0 }));
      await saveMoneyBack(client, { claimKey: `purpose-${++n}`, type: 'refund', paid: back, lines, on: '2026-11-19', transactionId: null, invoiceNumber: null, reason: 'Goodwill', actorEmail: 'owner@example.test' });
    });
    await bankTakes(ref, 10000, 'return', '2026-11-20');
    assert.equal((await shown())[2], `${day} 10000`, day);
    assert.equal((await cash(day, 10000)).status, 201);
  }
  assert.equal((await shown())[2], '2027-01-19 15000');
  // All of it given back on purpose is a month nobody paid.
  const { ref } = (await paid()).filter(row => row.on === '2026-12-19').find(row => row.cents === 10000)!;
  assert.equal((await refund(ref, 10000)).status, 201);
  assert.equal((await shown())[2], '2026-12-19 15000');
});

for (const type of ['return', 'chargeback'] as const) {
  test(`recurring billing starts with a month the bank took part of (${type}): every screen asks for the rest only`, async () => {
    const why = type === 'return' ? 'payment_returned' : 'payment_disputed';
    await cash('2026-11-19');
    await byCard('2026-12-19');
    const { ref } = (await paid()).find(row => row.on === '2026-12-19')!;
    await bankTakes(ref, 7000, type, '2026-11-25');
    await turnOn('2026-12-01');
    at('2026-12-19');
    await run();
    assert.deepEqual([(await lists()).preview, (await lists()).attention], [[['2026-12-19', why, 7000]], [['2026-12-19', why, 7000, 8000]]]);
    // The day has a row already, from a hold that was taken off again.
    await pool.query(`insert into recurring_billing_items (run_id, schedule_id, bill_date, location_id, membership_id, amount_cents, fee_cents, total_cents, status, live_claim, needs_staff, reason)
      select id, $1, '2026-12-19', 'waunakee', $2, 15000, 0, 15000, 'skipped', false, false, 'on_hold' from recurring_billing_runs limit 1`, [schedule, membership]);
    // Nobody answers, and the run goes on to January.
    for (const day of ['2026-12-28', '2027-01-19', '2027-01-28']) { at(day); await run(); }
    assert.deepEqual(charged, [15000]);
    assert.deepEqual(await lists(), { preview: [['2026-12-19', why, 7000]], attention: [['2026-12-19', why, 7000, 8000]], family: 7000 });
    const { settled_with: parts } = (await pool.query(`select settled_with from recurring_billing_items where bill_date = '2026-12-19'`)).rows[0];
    assert.deepEqual(parts, [{ source: 'ledger', ref, cents: 8000 }]);
    // The bank takes what was left of it too, so the whole month is owed.
    await bankTakes(ref, 8000, type, '2027-01-28');
    assert.deepEqual([(await lists()).attention, (await lists()).family], [[['2026-12-19', why, 15000, 0]], 15000]);
  });
}

test('recurring billing starts with a month paid in part as a plain sale: the rest is asked for, and the part is not used twice', async () => {
  await cash(null, 5000);
  await turnOn('2026-12-01');
  at('2026-12-05');
  await run();
  assert.deepEqual([(await lists()).preview, await shown()], [[['2026-11-19', 'partial_payment', 10000]], ['2026-11-19', 'due', '2026-11-19 10000']]);
  assert.equal((await cash('2026-11-19', 10000)).status, 201);
  assert.deepEqual([(await lists()).preview, (await next()).nextBillOn], [[], '2026-12-19']);
  for (const day of ['2026-12-19', '2027-01-19']) { at(day); await run(); }
  assert.deepEqual([charged, (await lists()).attention], [[15000, 15000], []]);
});

test('somebody marks the rest of a part-paid month paid: the part the desk has stays with it', async () => {
  await cash('2026-11-19');
  await byCard('2026-12-19');
  const { ref } = (await paid()).find(row => row.on === '2026-12-19')!;
  await bankTakes(ref, 7000, 'return', '2026-11-25');
  at('2026-12-19');
  assert.equal((await ask(owner, `/v1/admin/billing/schedules/${schedule}/decide`, { action: 'waive', dueOn: '2026-12-19', note: 'Let it go' })).status, 200);
  await bankTakes(ref, 8000, 'return', '2026-12-20');
  assert.equal((await shown())[2], '2026-12-19 8000');
});

test('a disputed month paid ahead, with paid months before it, is named on the profile with the reason', async () => {
  for (const day of ['2026-11-19', '2026-12-19', '2027-01-19']) await byCard(day);
  const { ref } = (await paid()).find(row => row.on === '2027-01-19')!;
  await bankTakes(ref, 15000, 'chargeback', '2026-11-25');
  const now = await next();
  assert.deepEqual([now.nextBillOn, now.paidAtDesk, now.deskBill, now.deskAhead, now.deskOpen.dueOn], ['2026-12-19', true, null, null, '2027-01-19']);
  assert.match(now.deskOpen.why, /disputed/);
  assert.equal(code(await cash('2027-01-19')), 'not_at_desk');
});

type Hooks = { before: (sql: string) => Promise<void>; after: (sql: string, inTx: boolean) => Promise<void> };
const hooks = new AsyncLocalStorage<Hooks>();
const later = () => { let done!: () => void; const wait = new Promise<void>(go => { done = go; }); return { wait, done }; };
/**
 * Two real requests for one bill. The first one's payment is saved just before the second one's
 * read number `save` about the bill, and the bill is closed just before its read number `close`.
 * Only reads are held up: once the second one locks or writes, they take turns.
 */
async function twoAtOnce(save: number, close: number, pay: () => Promise<{ status: number; body: any }>) {
  const [saved, closing] = [later(), later()];
  let wrote = false;
  let first: Promise<{ status: number; body: any }> | null = null;
  const firstHooks: Hooks = {
    before: async () => {},
    after: async (sql, inTx) => {
      if (/^\s*insert into manual_payments/i.test(sql)) wrote = true;
      if (wrote && (!inTx || /^\s*commit/i.test(sql))) { wrote = false; saved.done(); await closing.wait; }
    },
  };
  let reads = 0;
  let locked = false;
  const secondHooks: Hooks = {
    after: async () => {},
    before: async sql => {
      if (locked || /^\s*(begin|commit|rollback)/i.test(sql)) return;
      if (/^\s*(insert|update|delete)|advisory|for update/i.test(sql)) { locked = true; return; }
      // Before this it has read nothing about the bill.
      if (!reads && !/imported_billing_schedules/.test(sql)) return;
      reads += 1;
      if (reads === save) { first = hooks.run(firstHooks, pay); await Promise.race([saved.wait, first]); }
      if (reads === close) { closing.done(); await first; }
    },
  };
  const real = { query: pool.query, connect: pool.connect };
  const around = (hook: Hooks, inTx: boolean, run: (...args: any[]) => Promise<any>) => async (...args: any[]) => {
    const sql = String(args[0]?.text ?? args[0]);
    await hook.before(sql);
    const out = await run(...args);
    await hook.after(sql, inTx);
    return out;
  };
  (pool as any).query = (...args: any[]) => {
    const hook = hooks.getStore();
    return hook ? around(hook, false, (...q) => (real.query as any).apply(pool, q))(...args) : (real.query as any).apply(pool, args);
  };
  (pool as any).connect = (...args: any[]) => {
    const hook = hooks.getStore();
    if (args.length || !hook) return (real.connect as any).apply(pool, args);
    return ((real.connect as any).call(pool) as Promise<any>).then((client: any) => ({ query: around(hook, true, (...q) => client.query(...q)), release: () => client.release() }));
  };
  try {
    const last = await hooks.run(secondHooks, pay);
    closing.done();
    return { last, took: await (first as Promise<{ status: number; body: any }> | null), reached: reads >= close };
  } finally { closing.done(); Object.assign(pool, real); }
}

for (const by of ['cash', 'card'] as const) {
  for (const kind of ['never paid', 'given back whole', 'part taken back'] as const) {
    test(`two people take one bill, whatever the first one saves while the second reads: ${by}, ${kind}`, async () => {
      await allowRefunds();
      const cents = kind === 'part taken back' ? 4000 : 15000;
      const start = async () => {
        for (const table of ['recurring_billing_items', 'billing_charge_ledger', 'manual_payments', 'billing_gateway_claims', 'billing_staff_tasks']) await pool.query(`delete from ${table}`);
        await pool.query(`update imported_billing_schedules set crm_next_bill_on = '2026-11-19', crm_billed_through_on = null`);
        if (kind === 'never paid') return;
        assert.equal((await (by === 'card' ? byCard('2026-11-19') : cash('2026-11-19'))).status < 300, true);
        const [{ ref }] = await paid();
        if (kind === 'given back whole' && by === 'cash') assert.equal((await refund(ref, 15000)).status, 201);
        else await bankTakes(ref, cents, 'return', '2026-11-19');
      };
      const pay = () => (by === 'card' ? byCard('2026-11-19', cents) : cash('2026-11-19', cents));
      let tried = 0;
      for (let save = 1; save <= 3; save += 1) {
        for (let close = save; ; close += 1) {
          await start();
          const { last, took, reached } = await twoAtOnce(save, close, pay);
          const where = `saved before read ${save}, closed before read ${close}`;
          assert.deepEqual([last, took].filter(res => res && res.status < 300).length, 1, `${where}: ${JSON.stringify([last, took])}`);
          assert.equal((await pool.query(`select sum(amount_cents)::int as cents from manual_payments where period_on = '2026-11-19'`)).rows[0].cents, 15000, where);
          tried += 1;
          if (!reached) break;
        }
      }
      assert.ok(tried > 20, `tried ${tried}`);
    });
  }
}

// ---------------------------------------------------------------------------
// Credits, holds, price changes, and part payments around a month the desk took
// ---------------------------------------------------------------------------

const credit = async (cents: number) => pool.query(`insert into tuition_credits (family_id, member_id, location_id, amount_cents, remaining_cents, reason, note) values ($1, $2, 'waunakee', $3, $3, 'manual_staff', 'Test')`, [FAMILY, MEMBER, cents]);
const hold = async (startOn: string, endOn: string, billingMode = 'keep_day_prorate') => {
  const res = await freezeMembership(pool as any, { MEMBERSHIP_LIFECYCLE_ENABLED: '1' } as any, { actor: ownerActor, membershipId: membership, startOn, endOn, reason: 'travel', billingMode } as any);
  assert.equal(res.status, 201);
  return res;
};
/** What the desk is offered next, and nothing else. */
const offered = async () => (await shown())[2];
/** Take what is offered. Answers the day and the amount. */
const takeOffered = async () => {
  const [day, cents] = (await offered()).split(' ');
  assert.equal((await cash(day, Number(cents))).status, 201, `${day} ${cents}`);
  return `${day} ${cents}`;
};
const refOf = async (day: string) => (await paid()).find(row => row.on === day)!.ref;

for (const cents of [5000, 15000, 20000]) {
  test(`billing is off and the family has a ${cents / 100} credit: the desk takes each month once, and the credit waits`, async () => {
    await credit(cents);
    assert.equal(await takeOffered(), '2026-11-19 15000');
    assert.equal(await takeOffered(), '2026-12-19 15000');
    assert.deepEqual(await shown(), ['2026-12-19', 'paid', '2027-01-19 15000']);
    assert.equal(code(await cash('2026-12-19')), 'already_paid');
    at('2026-12-19');
    await settleDeskBills(pool as any);
    assert.deepEqual(await shown(), ['2027-01-19', 'due', '2027-01-19 15000']);
    assert.equal((await pool.query('select sum(remaining_cents)::int as cents from tuition_credits')).rows[0].cents, cents);
  });

  test(`a ${cents / 100} credit added after two months were paid at the desk leaves both of them paid`, async () => {
    await cash('2026-11-19');
    await cash('2026-12-19');
    await credit(cents);
    assert.deepEqual(await shown(), ['2026-12-19', 'paid', '2027-01-19 15000']);
    assert.equal(code(await cash('2026-12-19')), 'already_paid');
    assert.equal(await takeOffered(), '2027-01-19 15000');
    assert.equal(await offered(), '2027-02-19 15000');
  });
}

test('after a hold, the part of a paid month the bank took back is asked for once', async () => {
  for (const day of ['2026-11-19', '2026-12-19', '2027-01-19']) await cash(day);
  at('2026-12-08');
  await hold('2027-01-10', '2027-01-30');
  assert.equal(await offered(), '2027-03-19 15000');
  await bankTakes(await refOf('2027-01-19'), 6000, 'return', '2026-12-10');
  assert.equal(await takeOffered(), '2027-02-19 6000');
  assert.equal(await takeOffered(), '2027-03-19 15000');
  // The hold comes and goes, and the days are saved. Every month stays paid.
  for (const day of ['2026-12-19', '2027-01-19', '2027-02-01', '2027-02-19', '2027-03-19']) { at(day); await settleDeskBills(pool as any); assert.equal(await offered(), '2027-04-19 15000', day); }
  assert.deepEqual((await items()).map(row => row.slice(0, 2)), [['2026-11-19', 'settled'], ['2026-12-19', 'settled'], ['2027-02-19', 'settled'], ['2027-03-19', 'settled']]);
});

for (const how of ['the bank takes it back', 'it is given back at the desk'] as const) {
  test(`after a hold, one of two months paid ahead goes back whole and is paid again: ${how}`, async () => {
    await allowRefunds();
    for (const day of ['2026-11-19', '2026-12-19', '2027-01-19', '2027-02-19']) await cash(day);
    at('2026-12-08');
    await hold('2027-01-10', '2027-01-30');
    const january = await refOf('2027-01-19');
    if (how === 'the bank takes it back') await bankTakes(january, 15000, 'return', '2026-12-10');
    else assert.equal((await refund(january, 15000)).status, 201);
    assert.equal(await takeOffered(), '2027-02-19 15000');
    assert.equal(await offered(), '2027-04-19 15000');
    for (const day of ['2027-02-19', '2027-03-19']) assert.equal(code(await cash(day)), 'already_paid', day);
    at('2027-04-01');
    await settleDeskBills(pool as any);
    assert.deepEqual([await shown(), (await lists()).preview, (await lists()).family], [['2027-04-19', 'due', '2027-04-19 15000'], [], 0]);
  });
}

test('a month paid after a hold was placed follows the hold when it gets longer, shorter, or is taken off', async () => {
  for (const day of ['2026-11-19', '2026-12-19']) await cash(day);
  at('2026-12-08');
  await hold('2027-01-10', '2027-01-30');
  const until = async (endOn: string) => {
    await pool.query(`update holds set end_on = $1::date where start_on = '2027-01-10'`, [endOn]);
    await pool.query(`update membership_freezes set end_on = $1::date where start_on = '2027-01-10'`, [endOn]);
  };
  assert.equal(await takeOffered(), '2027-02-19 15000');
  assert.equal(await offered(), '2027-03-19 15000');
  await until('2027-02-25');
  assert.equal(await offered(), '2027-04-19 15000');
  await until('2027-01-12');
  assert.equal(await offered(), '2027-02-19 15000');
  await until('2027-01-30');
  assert.equal(await offered(), '2027-03-19 15000');
});

test('a month paid again after a hold is not past due when recurring billing starts before the hold', async () => {
  for (const day of ['2026-11-19', '2026-12-19', '2027-01-19']) await cash(day);
  at('2026-12-08');
  await hold('2027-01-10', '2027-01-30', 'shift');
  await bankTakes(await refOf('2027-01-19'), 15000, 'return', '2026-12-10');
  const again = await takeOffered();
  assert.equal(again, '2027-02-09 15000');
  await turnOn('2027-01-15');
  for (const day of ['2027-01-19', '2027-02-01', '2027-02-09', '2027-02-20']) { at(day); await run(); }
  assert.deepEqual([charged, (await lists()).attention, (await lists()).family], [[], [], 0]);
  at('2027-03-09');
  await run();
  assert.deepEqual(charged, [15000]);
});

test('a long hold that moves the billing day still shows the desk which payment comes after it', async () => {
  await cash('2026-11-19');
  at('2026-12-08');
  await hold('2026-12-10', '2027-02-28', 'shift');
  at('2026-12-19');
  assert.match(String(await offered()), /^2027-03-\d\d 15000$/);
});

test('a hold that is not here yet and moves the billing day far: the desk can take the payment after it now', async () => {
  await cash('2026-11-19');
  await cash('2026-12-19');
  at('2026-12-08');
  await hold('2027-01-10', '2027-03-20', 'shift');
  // January 19 and 70 days.
  assert.equal(await offered(), '2027-03-30 15000');
});

for (const first of ['the payment goes back', 'the price goes down'] as const) {
  test(`a month paid ahead goes back and the price goes down (${first} first): the new price is asked for once`, async () => {
    await cash('2026-11-19');
    await cash('2026-12-19');
    const lower = () => pool.query('update imported_billing_schedules set amount_cents = 12000');
    if (first === 'the price goes down') await lower();
    await bankTakes(await refOf('2026-12-19'), 15000, 'return', '2026-11-25');
    if (first !== 'the price goes down') await lower();
    assert.equal(await takeOffered(), '2026-12-19 12000');
    assert.deepEqual(await shown(), ['2026-12-19', 'paid', '2027-01-19 12000']);
    at('2026-12-19');
    await settleDeskBills(pool as any);
    assert.deepEqual(await shown(), ['2027-01-19', 'due', '2027-01-19 12000']);
  });
}

test('the price goes down and the bank takes part back: the same is asked for before the day and after it', async () => {
  const asked: string[] = [];
  for (const when of ['before', 'after']) {
    await pool.query('delete from recurring_billing_items');
    await pool.query('delete from billing_charge_ledger');
    await pool.query('delete from manual_payments');
    await pool.query(`update imported_billing_schedules set amount_cents = 15000, crm_next_bill_on = '2026-11-19', crm_billed_through_on = null`);
    at('2026-11-10');
    await cash('2026-11-19');
    await pool.query('update imported_billing_schedules set amount_cents = 12000');
    const ref = await refOf('2026-11-19');
    if (when === 'after') { at('2026-11-19'); await settleDeskBills(pool as any); }
    await bankTakes(ref, 5000, 'return', '2026-11-19');
    asked.push(await offered());
    // 100.00 of 120.00 is still here.
    assert.equal(asked[asked.length - 1], '2026-11-19 2000', when);
  }
});

for (const when of ['before its day', 'on its day'] as const) {
  test(`a plain part payment goes back after the desk took the rest, ${when}: that part is asked for once`, async () => {
    if (when === 'before its day') at('2026-11-10');
    assert.equal((await cash(null, 5000)).status, 201);
    const plain = (await paid())[0].ref;
    assert.equal(await takeOffered(), '2026-11-19 10000');
    await bankTakes(plain, 5000, 'return', '2026-11-19');
    assert.equal(await offered(), '2026-11-19 5000');
    at('2026-11-20');
    await settleDeskBills(pool as any);
    assert.equal(await takeOffered(), '2026-11-19 5000');
    assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-12-19 15000']);
  });
}

test('a plain part payment and the rest at the desk stay paid when the price goes up, and the part is not used again', async () => {
  at('2026-11-10');
  await cash(null, 5000);
  assert.equal(await takeOffered(), '2026-11-19 10000');
  await pool.query('update imported_billing_schedules set amount_cents = 17000');
  assert.deepEqual(await shown(), ['2026-11-19', 'paid', '2026-12-19 17000']);
  at('2026-11-19');
  await settleDeskBills(pool as any);
  assert.deepEqual(await shown(), ['2026-12-19', 'due', '2026-12-19 17000']);
});

test('recurring billing is on and a part was paid as a plain sale: every screen and the charge ask for the rest only', async () => {
  await turnOn('2026-11-19');
  await cash(null, 5000);
  await run();
  assert.deepEqual([charged, (await lists()).preview, (await lists()).attention], [[], [['2026-11-19', 'partial_payment', 10000]], [['2026-11-19', 'partial_payment', 10000, 5000]]]);
  at('2026-11-26');
  await run();
  assert.deepEqual([(await lists()).attention, (await lists()).family], [[['2026-11-19', 'partial_payment', 10000, 5000]], 10000]);
});

test('a credit does not pay a month the desk already took when recurring billing starts before its new day', async () => {
  for (const day of ['2026-11-19', '2026-12-19', '2027-01-19']) await cash(day);
  at('2026-12-08');
  await hold('2027-01-10', '2027-01-30');
  await credit(15000);
  await turnOn('2027-01-15');
  for (const day of ['2027-01-19', '2027-02-01', '2027-02-19']) { at(day); await run(); }
  const left = async () => (await pool.query('select sum(remaining_cents)::int as cents from tuition_credits')).rows[0].cents;
  assert.deepEqual([charged, await left(), (await items()).at(-1)!.slice(0, 3)], [[], 15000, ['2027-02-19', 'settled', 'crm_payment']]);
  at('2027-03-19');
  await run();
  assert.deepEqual([charged, await left()], [[], 0]);
});

test('a card charge with no answer for a month a hold moves is still found, and that month is not taken again', async () => {
  await cash('2026-11-19');
  await cash('2026-12-19');
  gateway.answer = 'drop';
  await byCard('2027-01-19');
  gateway.answer = 'approve';
  at('2026-12-08');
  await hold('2027-01-10', '2027-01-30');
  const now = await next();
  assert.deepEqual([now.deskBill, now.deskAhead, now.deskOpen.dueOn], [null, null, '2027-02-19']);
});

/** Numbers that look random and are the same every time. */
const dice = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

for (let seed = 1; seed <= 20; seed += 1) {
  test(`whatever happens between payments, the desk is owed one price for each month and no more: ${seed}`, async () => {
    await allowRefunds();
    const roll = dice(seed * 7919);
    const pick = <T>(list: T[]): T => list[Math.floor(roll() * list.length)];
    const days = Array.from({ length: 30 }, (_, index) => new Date(Date.UTC(2026, 10 + index, 19)).toISOString().slice(0, 10));
    const log: string[] = [];
    let held: [string, string] | null = null;
    let today = '2026-11-10';
    at(today);
    const kept = async () => (await pool.query(`select coalesce(sum(amount_cents), 0)::int as cents from manual_payments`)).rows[0].cents as number;
    const bills = () => days.filter(day => !held || day < held[0] || day > held[1]);
    for (let step = 0; step < 14; step += 1) {
      const move = pick(['pay', 'pay', 'pay', 'back', 'part', 'refund', 'hold', 'later']);
      if (move === 'pay') log.push('pay ' + await takeOffered());
      else if (move === 'later') {
        today = bills().find(day => day > today)!;
        at(today);
        await settleDeskBills(pool as any);
        log.push('today ' + today);
      } else if (move === 'hold') {
        const from: string | null = held && held[0] > today ? held[0] : null;
        if (held && !from) continue;
        const start: string = from || days.find(day => day > today && roll() > 0.4)!.replace(/19$/, '10');
        const until = new Date(Date.parse(start) + pick([5, 20, 35, 65]) * 86400000).toISOString().slice(0, 10);
        if (!from) await hold(start, until);
        else {
          await pool.query('update holds set end_on = $1::date', [until]);
          await pool.query('update membership_freezes set end_on = $1::date', [until]);
          await withTx(pool as any, client => refreshHoldDate(client, membership));
        }
        held = [start, until];
        log.push(`hold ${start} ${until}`);
      } else {
        const has = (await pool.query(`select coalesce(refund_of, payment_ref)::text as ref, sum(amount_cents)::int as cents from manual_payments group by 1 having sum(amount_cents) > 0 order by 1`)).rows;
        // In the order they were saved, so a run is the same every time.
        const order = (await paid()).map(row => row.ref);
        has.sort((a, b) => order.indexOf(a.ref) - order.indexOf(b.ref));
        if (!has.length) continue;
        const one = pick(has);
        const cents = move === 'part' ? Math.min(one.cents, 4000) : one.cents;
        if (move === 'refund') assert.equal((await refund(one.ref, cents)).status, 201);
        else await bankTakes(one.ref, cents, 'return', today);
        log.push(`${move} ${cents}`);
      }
      // Pay what is open from before. Then the desk is offered the first month nobody paid, whole. A month taken twice, or asked for less, never gets there.
      let turns = 0;
      while ((await kept()) % 15000 || (await offered()) !== `${bills()[(await kept()) / 15000]} 15000`) {
        const offer = await offered();
        assert.ok(offer && turns < 12, `offered ${offer}, has ${await kept()}: ${log.join(', ')}`);
        await takeOffered();
        turns += 1;
      }
    }
  });
}
