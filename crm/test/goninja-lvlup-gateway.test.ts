/**
 * Money of Go Ninja that was charged on an LVLUP account: every later call to Authorize.net has to use the
 * login of the account that was charged. A pretend Authorize.net that knows whose transaction is whose.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { reconcileWebhookEvent } from '../src/authnet-webhook.ts';
import { withTx } from '../src/query.ts';
import { checkReturnsForSchools } from '../src/payment-returns.ts';
import { sweepUnrecordedPayments } from '../src/payments-ledger.ts';
import { allowRefunds, call, clearMoney, closeDesk, ENV, FAMILY, gateway, login, openDesk, owner, parent, pool, saveCard, TODAY } from './money-desk.ts';

const NINJA_KID = '00000000-0000-4000-8000-0000000000e1';
const ninjaDesk = login({ email: 'ninja@example.test', locationIds: ['goninjaW'], canFinance: true, platformRole: 'school_lead' });
let card = '';

before(async () => {
  await openDesk('crm_goninja_gateway_test');
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'goninjaW', 'Riley', 'Sample', 'active')`, [NINJA_KID, FAMILY]);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['event_registrations', 'event_orders', 'events', 'payment_profile_links', 'payment_profiles', 'public_rate_events']) await pool.query(`delete from ${table}`);
  await pool.query(`update merchant_accounts set environment = 'sandbox', pass_through = true, card_fee_fixed_cents = 0, card_fee_bps = case when location_id = 'goninja_waunakee' then 100 else 900 end`);
  await pool.query(`update recurring_billing_config set goninja_uses_lvlup_card = true`);
  card = await saveCard(FAMILY, 'waunakee', '01');
});

let n = 0;
const newKey = () => `ninja-charge-${String(++n).padStart(8, '0')}`;
async function ask(who: string, method: string, path: string, body?: unknown, env?: Record<string, string>): Promise<{ status: number; body: any }> {
  try { return await call(who, method, path, body, { env }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
/** A one-time charge of $20 for Go Ninja, with Go Ninja's 1% fee. */
const oneOff = (over: Record<string, unknown> = {}, who = owner) => ask(who, 'POST', '/v1/billing/charges', {
  memberId: NINJA_KID, locationId: 'goninjaW', category: 'gn_classes', amountCents: 2000, expectedTotalCents: 2020, paymentMethodId: card, idempotencyKey: newKey(), ...over,
});
const register = (over: Record<string, unknown> = {}, who = owner) => ask(who, 'POST', '/v1/pos/charge', {
  memberId: NINJA_KID, locationId: 'goninjaW', paymentMethodId: card, expectedTotalCents: 2000, idempotencyKey: newKey(),
  lineItems: [{ kind: 'misc', category: 'gn_classes', description: 'Class pass', amountCents: 2000, qty: 1 }], ...over,
});
const logins = () => [...new Set(gateway.sent.map(row => row.login))];
const paid = async () => (await pool.query(`select payment_ref, location_id, merchant_location_id, method_label, total_cents, gateway_trans_id from manual_payments where entry_type = 'payment' order by recorded_at desc limit 1`)).rows[0];
const LABEL = 'Visa ending 1111, saved at LVLUP Waunakee';

test('a one-time charge and a register sale: LVLUP login, Go Ninja fee, Go Ninja income, and the receipt says which name the bank shows', async () => {
  for (const [sell, cents] of [[oneOff, 2020], [register, 2000]] as const) {
    gateway.sent.length = gateway.emails.length = 0;
    const res = await sell({}, ninjaDesk);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.methodLabel, LABEL);
    assert.deepEqual(logins(), ['login-waunakee']);
    const row = await paid();
    assert.deepEqual([row.location_id, row.merchant_location_id, row.method_label, row.total_cents], ['goninjaW', 'waunakee', LABEL, cents]);
    const [mail] = gateway.emails;
    assert.match(String(mail.text), /Your bank statement will show LVLUP Waunakee/);
    assert.match(String(mail.subject + mail.text), /Go Ninja/);
  }
});

test('the login of the sale has to be allowed at Go Ninja, and the switch, the pause, and the login of LVLUP are asked', async () => {
  const refused = async (code: string, env?: Record<string, string>) => {
    for (const path of ['/v1/billing/charges', '/v1/pos/charge']) {
      const res = path === '/v1/pos/charge'
        ? await ask(owner, 'POST', path, { memberId: NINJA_KID, locationId: 'goninjaW', paymentMethodId: card, expectedTotalCents: 2000, idempotencyKey: newKey(), lineItems: [{ kind: 'misc', category: 'gn_classes', description: 'Class pass', amountCents: 2000, qty: 1 }] }, env)
        : await ask(owner, 'POST', path, { memberId: NINJA_KID, locationId: 'goninjaW', category: 'gn_classes', amountCents: 2000, expectedTotalCents: 2020, paymentMethodId: card, idempotencyKey: newKey() }, env);
      assert.equal(res.body.error?.code, code, path);
    }
  };
  await pool.query(`update merchant_accounts set billing_paused = true where location_id = 'waunakee'`);
  await refused('lvlup_account_paused');
  await pool.query(`update merchant_accounts set billing_paused = location_id = 'goninja_waunakee'`);
  await refused('school_paused');
  await pool.query(`update merchant_accounts set billing_paused = false, environment = 'live' where location_id in ('waunakee', 'goninja_waunakee')`);
  await refused('lvlup_account_not_ready');
  await pool.query(`update merchant_accounts set environment = 'sandbox'`);
  await refused('lvlup_account_not_ready', { AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: 'login-goninja-waunakee' });
  await pool.query(`update recurring_billing_config set goninja_uses_lvlup_card = false`);
  await refused('no_saved_method');
  await pool.query(`update recurring_billing_config set goninja_uses_lvlup_card = true`);
  // Nobody charges another school's account without having read its name.
  assert.equal((await oneOff({ paymentMethodId: 'default' })).body.error.code, 'choose_method');
  // An LVLUP sale never uses a card at Go Ninja, and Go Ninja uses its own first.
  const own = await saveCard(FAMILY, 'goninja_waunakee', '02');
  assert.equal((await oneOff()).body.error.code, 'method_not_found');
  assert.equal((await oneOff({ locationId: 'waunakee', category: 'tuition', paymentMethodId: own, expectedTotalCents: 2180 })).body.error.code, 'method_not_found');
  assert.equal(gateway.moneySent().length, 0);
});

test('a void and a refund go to the account that was charged', async () => {
  await allowRefunds();
  await oneOff();
  const first = await paid();
  gateway.sent.length = 0;
  const refund = (ref: string, amountCents: number) => ask(owner, 'POST', `/v1/billing/payments/${ref}/refund`, { amountCents, reason: 'Wrong', confirm: true, idempotencyKey: newKey() });
  const voided = await refund(first.payment_ref, 2020);
  assert.deepEqual([voided.status, voided.body.type], [201, 'void'], JSON.stringify(voided.body));
  assert.deepEqual(logins(), ['login-waunakee']);

  await oneOff({ amountCents: 3000, expectedTotalCents: 3030 });
  const second = await paid();
  gateway.transactions.get(second.gateway_trans_id)!.status = 'settledSuccessfully';
  gateway.sent.length = 0;
  const back = await refund(second.payment_ref, 1000);
  assert.deepEqual([back.status, back.body.type], [201, 'refund'], JSON.stringify(back.body));
  assert.deepEqual(logins(), ['login-waunakee']);
  const rows = (await pool.query(`select location_id, merchant_location_id from manual_payments where entry_type <> 'payment'`)).rows;
  assert.deepEqual(rows, Array(2).fill({ location_id: 'goninjaW', merchant_location_id: 'waunakee' }));
});

test('a refund with no clear answer is looked up with that login, and staff read which account it is in', async () => {
  await allowRefunds();
  await oneOff();
  const sale = await paid();
  gateway.transactions.get(sale.gateway_trans_id)!.status = 'settledSuccessfully';
  gateway.answer = 'drop';
  await ask(owner, 'POST', `/v1/billing/payments/${sale.payment_ref}/refund`, { amountCents: 500, reason: 'Wrong', confirm: true, idempotencyKey: newKey() });
  gateway.answer = 'approve';
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);
  const { charges } = (await ask(owner, 'GET', '/v1/billing/charges-to-check')).body;
  assert.equal(charges.length, 1);
  assert.match(charges[0].reason, /Authorize\.net account of LVLUP Waunakee/);
  gateway.sent.length = 0;
  gateway.transactions.set('700001', { status: 'refundPendingSettlement', amount: '5.00', login: 'login-waunakee', refTransId: sale.gateway_trans_id });
  const settled = await ask(owner, 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent(charges[0].key), { outcome: 'charged', transactionId: '700001' });
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  assert.deepEqual(logins(), ['login-waunakee']);
  assert.deepEqual((await pool.query(`select location_id, merchant_location_id, total_cents from manual_payments where entry_type = 'refund'`)).rows, [{ location_id: 'goninjaW', merchant_location_id: 'waunakee', total_cents: -500 }]);
});

test('a charge with no clear answer keeps the LVLUP account when it is found later, and is not sent twice', async () => {
  gateway.answer = 'drop';
  const key = newKey();
  assert.equal((await oneOff({ idempotencyKey: key })).status, 502);
  gateway.answer = 'approve';
  assert.notEqual((await oneOff({ idempotencyKey: key })).status, 200);
  assert.equal(gateway.moneySent().length, 1);
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);
  const { charges } = (await ask(owner, 'GET', '/v1/billing/charges-to-check')).body;
  assert.match(charges[0].reason, /Authorize\.net account of LVLUP Waunakee/);
  gateway.transactions.set('700002', { status: 'capturedPendingSettlement', amount: '20.20', login: 'login-waunakee', invoice: charges[0].invoiceNumber });
  const res = await ask(owner, 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent(charges[0].key), { outcome: 'charged', transactionId: '700002' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await sweepUnrecordedPayments(pool as any);
  const row = await paid();
  assert.deepEqual([row.location_id, row.merchant_location_id], ['goninjaW', 'waunakee']);
});

test('a notice from Authorize.net about a charge whose answer was lost saves it on the LVLUP account', async () => {
  gateway.answer = 'drop';
  await oneOff();
  const claim = (await pool.query(`select detail from billing_gateway_claims`)).rows[0].detail;
  const notice = { eventType: 'net.authorize.payment.authcapture.created', transId: '40099990088', notificationId: 'n-9', payload: { invoiceNumber: claim.invoiceNumber, authAmount: 20.2, responseCode: 1 } };
  await withTx(pool as any, client => reconcileWebhookEvent(client, notice as any, TODAY));
  const row = await paid();
  assert.deepEqual([row.location_id, row.merchant_location_id, row.gateway_trans_id], ['goninjaW', 'waunakee', '40099990088']);
});

test('a returned payment is found in the LVLUP account and taken off Go Ninja', async () => {
  await pool.query(`update payment_controls set check_returns = true`);
  await oneOff();
  const sale = await paid();
  Object.assign(gateway.transactions.get(sale.gateway_trans_id)!, { status: 'settledSuccessfully', batchId: 'b1' });
  const settledAt = `${TODAY}T04:00:00Z`;
  gateway.batches.push({ batchId: 'b1', login: 'login-waunakee', settledAt });
  gateway.transactions.set('700003', { status: 'chargeback', amount: '20.20', login: 'login-waunakee', batchId: 'b1', refTransId: sale.gateway_trans_id });
  await checkReturnsForSchools(pool as any, ENV as any, { now: new Date(Date.parse(settledAt) + 36 * 3600000) });
  const [row] = (await pool.query(`select location_id, merchant_location_id, sum(total_cents)::int as cents from manual_payments where refund_of = $1 group by 1, 2`, [sale.payment_ref])).rows;
  assert.deepEqual(row, { location_id: 'goninjaW', merchant_location_id: 'waunakee', cents: -2020 });
  const [task] = (await pool.query(`select location_id, body from billing_staff_tasks`)).rows;
  assert.match(task.body, /LVLUP Waunakee/);
});

test('in the app a Go Ninja parent can pay for a Go Ninja event with the LVLUP card', async () => {
  const FLAGS = { EVENT_REGISTRATION_ENABLED: '1', CARD_ON_FILE_ENABLED: '1' };
  await pool.query(`insert into event_payment_settings (location_id, take_payment_online) values ('goninjaW', true) on conflict (location_id) do update set take_payment_online = true`);
  const event = (await pool.query(
    `insert into events (slug, name, brand, location_id, event_type, starts_on, capacity, registered, price_cents, member_price_cents, non_member_price_cents, published)
     values ('ninja-camp', 'Ninja Camp', 'goninja', 'goninjaW', 'camp', $1::date + 20, 10, 0, 5000, 5000, 6500, true) returning id`, [TODAY])).rows[0].id;
  const body = { eventId: event, memberIds: [NINJA_KID] };
  const seen = (await ask(parent, 'POST', '/v1/family/event-checkout/quote', body, FLAGS)).body;
  assert.deepEqual([seen.quote?.totalCents, seen.methods], [5050, [{ id: card, label: LABEL, methodType: 'card', isDefault: true, expired: false }]], JSON.stringify(seen));
  const key = newKey();
  const res = await ask(parent, 'POST', '/v1/family/event-checkout/pay', { ...body, methodId: card, expectedTotalCents: 5050, key }, FLAGS);
  assert.deepEqual([res.status, res.body.receipt?.methodLabel], [200, LABEL], JSON.stringify(res.body));
  assert.deepEqual(logins(), ['login-waunakee']);
  const row = await paid();
  assert.deepEqual([row.location_id, row.merchant_location_id], ['goninjaW', 'waunakee']);
  assert.equal((await pool.query(`select merchant_location_id from event_orders`)).rows[0].merchant_location_id, 'waunakee');
  assert.match(String(gateway.emails[0].text), /Your bank statement will show LVLUP Waunakee/);
  await pool.query(`update recurring_billing_config set goninja_uses_lvlup_card = false`);
  assert.deepEqual((await ask(parent, 'POST', '/v1/family/event-checkout/quote', body, FLAGS)).body.methods, []);
});
