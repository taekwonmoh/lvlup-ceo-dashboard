/**
 * A student who joined here before the app charges tuition by itself: every month is paid at the
 * desk, once, and a paid month never comes back. Early, late, in parts, several at once, given
 * back, on hold, at another price, and on the day recurring billing starts.
 * A real local database, a pretend Authorize.net, and a pretend clock.
 */
import { after, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { upcomingBill } from '../src/billing-price.ts';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { runDailyRecurringBilling } from '../src/daily-recurring-billing.ts';
import { settleDeskBills } from '../src/desk-settle.ts';
import { freezeMembership } from '../src/membership-lifecycle.ts';
import { loadPaidPayment, saveOutsideMoneyBack } from '../src/money-back.ts';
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
  await pool.query(`insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind) values ('waunakee', 'gd-other', $1, $2::date - 1, 4200, 'paid', 'tuition')`, [`ref-${++n}`, day]);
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
