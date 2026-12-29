/**
 * Pro Shop orders from the members app, the parts around the order itself: the switch an owner
 * turns on for one school, the register's warning before it charges the same thing again, what staff
 * record for a charge with no answer, the pickup line on the receipt, and the count on Today.
 * Invented people, a pretend Authorize.net, and a pretend mail service. No network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Actor } from '../src/auth.ts';
import { settleAppOrder } from '../src/charges-to-check.ts';
import { deskToday } from '../src/desk-live.ts';
import { isAppSale } from '../src/earlier-charge.ts';
import { sqlClaimStore } from '../src/gateway-claim.ts';
import { followUpDepsFromEnv } from '../src/payment-followup.ts';
import { recordGatewayPayment, type GatewayPayment } from '../src/payments-ledger.ts';
import { withTx, type SqlPool } from '../src/query.ts';
import { emailSaleReceipt, pickupLine, sendLateSaleReceipts } from '../src/sale-receipt.ts';
import { appShopOrdersOn, assertAppOrdersCanStart, handleSchoolSettings } from '../src/school-settings.ts';
import {
  allowRefunds, call as rawCall, clearMoney, closeDesk, coach, desk, ENV, FAMILY, gateway, manager, MEMBER, openDesk, owner, paidByCard, plainLead, pool, saveCard, TODAY,
} from './money-desk.ts';

type Answer = { status: number; body: any };
async function ask(who: string, method: string, path: string, body?: unknown, env: Record<string, string> = {}): Promise<Answer> {
  try { return await rawCall(who, method, path, body, { env }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}

const MIGRATION = readFileSync(new URL('../migrations/272_app_shop_orders.sql', import.meta.url), 'utf8');
let card = '';
let n = 0;
/** A payment number as the members app makes it: 32 letters and digits after "app:". */
const appKey = () => 'app:' + createHash('sha256').update(`app-order-${++n}`).digest('hex').slice(0, 32);
const registerKey = () => `pos-guards-${String(++n).padStart(6, '0')}`;
const GLOVES = '00000000-0000-4000-8000-0000000000e7';

/* ---- the switch ---- */

const payments = async (school: string, who = owner) => (await ask(who, 'GET', `/v1/settings/${school}`)).body.sections.payments;
async function change(who: string, school: string, changes: Record<string, unknown>, env: Record<string, string> = {}, version?: string) {
  return ask(who, 'PATCH', `/v1/settings/${school}/payments`, { version: version ?? (await payments(school)).version, changes }, env);
}
const turn = (school: string, on: boolean, env: Record<string, string> = {}, who = owner) => change(who, school, { appShopOrders: on }, env);
const isOn = async (school: string) => (await pool.query(`select app_shop_orders_on from locations where id = $1`, [school])).rows[0].app_shop_orders_on;
const refusal = (res: Answer) => [res.status, res.body.error?.code, res.body.error?.message];
const exp = Math.floor(Date.now() / 1000) + 3600;
const person = (over: Partial<Actor> = {}): Actor => ({ role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp, ...over });
const NO_SWITCHES = { revenue: false, billing: false, payroll: false, reports: false, pos: false, events: false, messaging: false, settings: false };

before(async () => {
  await openDesk('crm_shop_app_guards');
  card = await saveCard(FAMILY, 'waunakee', '1');
  await pool.query(
    `insert into pro_shop_items (id, sku, name, brand, category, description, price_cents, fulfillment_modes)
     values ($1, 'gloves-m', 'Sparring Gloves', 'lvlup', 'Sparring', 'Sparring Gloves', 4000, '{studio_pickup}')`, [GLOVES]);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['shop_app_order_lines', 'shop_app_orders', 'pro_shop_desk_lines', 'pro_shop_sale_stock', 'transactional_messages', 'school_settings_history']) await pool.query(`delete from ${table}`);
  await pool.query(`update locations set app_shop_orders_on = false`);
  await pool.query(`delete from sales_tax_settings`);
});

test('every school starts off, the migration runs twice, and a database without it says off', async () => {
  for (const school of ['waunakee', 'verona', 'eastmad', 'deforest', 'goninjaW', 'goninjaV']) {
    assert.equal((await payments(school)).values.appShopOrders, false, school);
    assert.equal(await appShopOrdersOn(pool as any, school), false, school);
  }
  assert.equal((await pool.query(`select column_default from information_schema.columns where table_name = 'locations' and column_name = 'app_shop_orders_on'`)).rows[0].column_default, 'false');
  assert.equal((await turn('waunakee', true)).status, 200);
  await pool.query(MIGRATION);
  assert.deepEqual((await pool.query('select id from locations where app_shop_orders_on')).rows, [{ id: 'waunakee' }], 'running it again changes no school');

  // The Worker can go live before the SQL. Then the switch reads off, and a save says why and saves nothing.
  await pool.query('drop table shop_app_order_lines, shop_app_orders');
  await pool.query('alter table locations drop column app_shop_orders_on');
  try {
    assert.equal(await appShopOrdersOn(pool as any, 'waunakee'), false);
    assert.equal((await payments('waunakee')).values.appShopOrders, false);
    const res = await change(owner, 'waunakee', { appShopOrders: true, shopTaxMilli: 5000 });
    assert.deepEqual(refusal(res), [503, 'migration_required', 'Ordering in the app is not set up in the database yet. Nothing was saved.']);
    assert.equal((await payments('waunakee')).values.shopTaxMilli, 5500, 'the tax sent with it was not saved either');
    // A charge whose number only looks like the app's is still settled, and its sale is left alone.
    const early = await appOrder({ order: false });
    await minutesPass();
    assert.deepEqual((await settle(manager, early.key, { outcome: 'not_charged' })).body, { settled: true, charged: false, recorded: false });
    assert.equal((await sale(early.key)).status, 'open');
    assert.equal('appOrdersToSetAside' in await todayOf(person({ role: 'admin', locationIds: [] })), false);
  } finally {
    await pool.query(MIGRATION);
  }
  assert.equal(await isOn('waunakee'), false);
});

test('only an owner can turn it on, for one school at a time, and the change is written down', async () => {
  for (const who of [desk, coach, plainLead, manager]) assert.equal((await turn('waunakee', true, {}, who)).status, 403);
  assert.equal(await isOn('waunakee'), false);
  const on = await turn('waunakee', true);
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.section.values.appShopOrders, true);
  assert.deepEqual([await isOn('waunakee'), await isOn('verona')], [true, false]);
  assert.deepEqual([(await payments('waunakee')).values.appShopOrders, (await payments('verona')).values.appShopOrders], [true, false]);
  assert.equal((await pool.query(`select 1 from school_settings_history where location_id = 'waunakee' and changed_by = 'owner@example.test' and changes::text like '%appShopOrders%'`)).rowCount, 1);
  assert.deepEqual((await payments('waunakee')).ownerOnly, []);
  // Somebody with the money settings who is not an owner sees it, locked.
  const lead: Actor = person({ email: 'money@example.test', access: { ...NO_SWITCHES, settings: true, revenue: true } as any });
  const seen = (await handleSchoolSettings({ method: 'GET', parts: ['v1', 'settings', 'waunakee'], actor: lead, body: {}, pool: pool as unknown as SqlPool, env: ENV as any })).body as any;
  assert.equal(seen.sections.payments.values.appShopOrders, true);
  assert.ok(seen.sections.payments.ownerOnly.includes('appShopOrders'));
  await assert.rejects(handleSchoolSettings({
    method: 'PATCH', parts: ['v1', 'settings', 'waunakee', 'payments'], actor: lead, body: { version: seen.sections.payments.version, changes: { appShopOrders: false } }, pool: pool as unknown as SqlPool, env: ENV as any,
  }), /Only an owner can change sales tax, fees, online event payments, new cards at the register, or ordering in the app\./);
  assert.equal(await isOn('waunakee'), true);

  // A save from a page that is out of date changes nothing.
  const stale = await change(owner, 'verona', { appShopOrders: true }, {}, (await payments('waunakee')).version);
  assert.deepEqual([stale.status, stale.body.error.code, await isOn('verona')], [409, 'settings_changed', false]);
  const word = await change(owner, 'verona', { appShopOrders: 'yes' });
  assert.deepEqual([word.status, word.body.error.code, await isOn('verona')], [400, 'bad_setting', false]);
});

test('turning it on is refused, in its own words, until cards, receipts and sales tax all work', async () => {
  const cases: Array<[string, Record<string, string>, string, string]> = [
    ['deforest', {}, 'no_card_account', 'This school cannot take cards online yet, so this was not turned on. Its own Authorize.net account has to be connected first.'],
    ['waunakee', { BILLING_CHARGES_ENABLED: '0' }, 'no_card_account', 'This school cannot take cards online yet, so this was not turned on. Its own Authorize.net account has to be connected first.'],
    ['waunakee', { AUTHORIZENET_TRANSACTION_KEY__WAUNAKEE: '' }, 'no_card_account', 'This school cannot take cards online yet, so this was not turned on. Its own Authorize.net account has to be connected first.'],
    ['waunakee', { POS_CHARGES_ENABLED: '0' }, 'register_cards_off', 'Card sales at the register are off, so this was not turned on.'],
    ['waunakee', { PAYMENT_RECEIPTS_ENABLED: '0' }, 'receipts_off', 'Receipts by email are off, so this was not turned on. Every app order emails a receipt.'],
    ['waunakee', { EMAIL_DELIVERY_ENABLED: '0' }, 'receipts_off', 'Receipts by email are off, so this was not turned on. Every app order emails a receipt.'],
    ['waunakee', { RESEND_API_KEY: '' }, 'receipts_off', 'Receipts by email are off, so this was not turned on. Every app order emails a receipt.'],
    ['goninjaW', {}, 'go_ninja', 'Go Ninja ordering in the app is not ready yet. This stays off.'],
    ['goninjaV', {}, 'go_ninja', 'Go Ninja ordering in the app is not ready yet. This stays off.'],
  ];
  for (const [school, env, code, message] of cases) {
    assert.deepEqual(refusal(await turn(school, true, env)), [409, code, message], `${school} ${JSON.stringify(env)}`);
    assert.equal(await isOn(school), false, school);
  }
  assert.equal((await pool.query(`select 1 from school_settings_history where changes::text like '%appShopOrders%'`)).rowCount, 0, 'a refused change is not in the history');
  assert.equal(gateway.sent.length, 0, 'none of this asks the card company anything');
});

test('a school with 0% sales tax cannot turn it on, and the tax can be set in the same save', async () => {
  assert.equal((await change(owner, 'waunakee', { shopTaxMilli: 0 })).status, 200);
  const none = await turn('waunakee', true);
  assert.deepEqual(refusal(none), [409, 'no_sales_tax', 'Sales tax is 0% at this school, so this was not turned on. Set the sales tax first.']);
  assert.equal(await isOn('waunakee'), false);
  // Tax and the switch in one save: the new tax is the one that counts.
  const both = await change(owner, 'waunakee', { shopTaxMilli: 5500, appShopOrders: true });
  assert.equal(both.status, 200, JSON.stringify(both.body));
  assert.deepEqual([both.body.section.values.shopTaxMilli, await isOn('waunakee')], [5500, true]);
  // And the other way: 0% sent with the switch is refused whole, so the tax stays too.
  const zero = await change(owner, 'verona', { shopTaxMilli: 0, appShopOrders: true });
  assert.equal(zero.body.error.code, 'no_sales_tax');
  assert.deepEqual([(await payments('verona')).values.shopTaxMilli, await isOn('verona')], [5500, false]);
  assert.throws(() => assertAppOrdersCanStart(ENV as any, 'waunakee', 0), /Sales tax is 0%/);
  assert.doesNotThrow(() => assertAppOrdersCanStart(ENV as any, 'waunakee', 5500));
});

test('turning it off is never refused, and nothing else on the page moves with it', async () => {
  await pool.query(`update locations set app_shop_orders_on = true where id in ('waunakee', 'goninjaW')`);
  const before = (await payments('waunakee')).values;
  const off = await turn('waunakee', false, { BILLING_CHARGES_ENABLED: '0', POS_CHARGES_ENABLED: '0', PAYMENT_RECEIPTS_ENABLED: '0' });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.deepEqual(off.body.section.values, { ...before, appShopOrders: false });
  assert.equal((await turn('goninjaW', false)).status, 200, 'a Go Ninja school that was set on by hand can always be turned off');
  assert.deepEqual([await isOn('waunakee'), await isOn('goninjaW')], [false, false]);
});

/* ---- an order a family paid in the app ---- */

type Made = { key: string; invoice: string; detail: GatewayPayment };

/** What the app route leaves behind before the card answers: the claim, the order, and its shop sale. */
async function appOrder(over: { key?: string; saleStatus?: 'open' | 'done' | 'dropped'; school?: string; order?: boolean } = {}): Promise<Made> {
  const key = over.key ?? appKey();
  const school = over.school ?? 'waunakee';
  const invoice = 'app' + key.replace(/[^a-z0-9]/g, '').slice(-16);
  const detail: GatewayPayment = {
    claimKey: key, locationId: school, merchantLocationId: school, memberId: MEMBER, familyId: FAMILY, paidOn: TODAY, method: 'card', methodLabel: 'Visa ending 1111',
    invoiceNumber: invoice, customerProfileId: '91000001', paymentProfileId: '81000001', brand: 'Visa', last4: '1111', source: 'pos', note: 'Ordered in the app by the family',
    lines: [{ category: 'retail', description: 'Sparring Gloves · M', amountCents: 4000, taxCents: 220, qty: 1, refId: GLOVES }],
  };
  await sqlClaimStore(pool as any).insertPending({
    key, kind: 'charge', locationId: school, amountCents: 4220, invoiceNumber: invoice, status: 'pending', transactionId: null, refTransId: null,
    attemptCount: 1, automaticRetries: 0, needsStaff: false, staffReason: null, retryOn: null, detail,
  });
  if (over.order !== false) {
    await pool.query(
      `insert into shop_app_orders (sale_key, location_id, member_id, family_id, lines_hash, subtotal_cents, tax_cents, tax_rate_milli, total_cents)
       values ($1, $2, $3, $4, $5, 4000, 220, 5500, 4220)`, [key, school, MEMBER, FAMILY, createHash('sha256').update(key).digest('hex')]);
  }
  await pool.query(
    `insert into pro_shop_sale_stock (sale_key, location_id, buyer_name, method, lines, status, closed_at)
     values ($1, $2, 'Riley Sample', 'card', $3::jsonb, $4, case when $4 = 'open' then null else now() end)`,
    [key, school, JSON.stringify([{ itemId: GLOVES, name: 'Sparring Gloves', variant: 'M', qty: 1 }]), over.saleStatus ?? 'open']);
  return { key, invoice, detail };
}

/** The card said yes, the payment is in the ledger, and the pieces are on Orders: the sale is done. */
async function paidAppOrder(over: Parameters<typeof appOrder>[0] = {}) {
  const made = await appOrder({ saleStatus: 'done', ...over });
  const transactionId = String(++gateway.nextTrans);
  await sqlClaimStore(pool as any).update(made.key, { status: 'approved', transactionId });
  const saved = await recordGatewayPayment(pool as any, { ...made.detail, transactionId });
  assert.equal(saved.inserted, true);
  gateway.transactions.set(transactionId, { status: 'settledSuccessfully', amount: '42.20', login: 'login-waunakee', invoice: made.invoice });
  return { ...made, ref: saved.paymentRef!, transactionId };
}

const ringUp = (over: Record<string, unknown> = {}) => ask(desk, 'POST', '/v1/pos/charge', {
  memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, idempotencyKey: registerKey(), expectedTotalCents: 4220,
  lineItems: [{ kind: 'item', category: 'retail', description: 'Sparring Gloves', amountCents: 4000, taxable: true }], ...over,
});
const sale = async (key: string) => (await pool.query(`select status, closed_at from pro_shop_sale_stock where sale_key = $1`, [key])).rows[0];

test('the register asks before it charges the same card the same total as an app order from today', async () => {
  const order = await paidAppOrder();
  assert.equal(isAppSale(order.key), true);
  const asked = await ringUp();
  assert.deepEqual([asked.status, asked.body.error?.code, asked.body.charged], [409, 'earlier_charge_unclear', false], JSON.stringify(asked.body));
  assert.match(asked.body.error.message, /^This card was already charged \$42\.20 at \d{1,2}:\d{2} [AP]M for Sparring Gloves · M in the app\. Is this a second sale\? Nothing was charged this time\.$/);
  assert.deepEqual(asked.body.earlierPaid, { saleKey: order.key, hasStock: false });
  assert.equal(asked.body.earlierInvoice, order.invoice);
  assert.equal(gateway.moneySent().length, 0, 'nothing was sent to the card');

  // Another total, or another student's sale, is not the same thing.
  const other = await ringUp({ expectedTotalCents: 2110, lineItems: [{ kind: 'item', category: 'retail', description: 'Hair Bow', amountCents: 2000, taxable: true }] });
  assert.equal(other.body.charged, true, JSON.stringify(other.body));
  // Staff who looked say so, and only then is the card charged again.
  const second = await ringUp({ checkedInvoice: asked.body.earlierInvoice });
  assert.deepEqual([second.status, second.body.charged], [200, true], JSON.stringify(second.body));
  assert.equal(gateway.moneySent().length, 2);
});

test('the warning is for app orders only, lasts 12 hours, and stops once the money went back', async () => {
  // A register sale that was finished is not asked about after a quarter of an hour, as before.
  const first = await ringUp();
  assert.equal(first.body.charged, true, JSON.stringify(first.body));
  const firstKey = (await pool.query(`select idempotency_key from billing_gateway_claims`)).rows[0].idempotency_key;
  await pool.query(`insert into pro_shop_sale_stock (sale_key, location_id, buyer_name, method, lines, status, closed_at) values ($1, 'waunakee', 'Riley Sample', 'card', '[]'::jsonb, 'done', now())`, [firstKey]);
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '20 minutes'`);
  assert.equal((await ringUp()).body.charged, true, 'a finished register sale from 20 minutes ago is no warning');

  await clearMoney();
  await pool.query('delete from pro_shop_sale_stock');
  const order = await paidAppOrder();
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '11 hours' where idempotency_key = $1`, [order.key]);
  const asked = await ringUp();
  assert.equal(asked.body.error?.code, 'earlier_charge_unclear', 'an app order from 11 hours ago still asks');
  assert.match(asked.body.error.message, / in the app\. Is this a second sale\?/);
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '13 hours' where idempotency_key = $1`, [order.key]);
  assert.equal((await ringUp()).body.charged, true, 'after 12 hours it does not');

  // All of it refunded: ringing it up again is no second charge.
  await clearMoney();
  await pool.query('delete from shop_app_orders');
  await pool.query('delete from pro_shop_sale_stock');
  const back = await paidAppOrder();
  assert.equal((await ringUp()).body.error?.code, 'earlier_charge_unclear');
  await allowRefunds();
  const refund = await ask(owner, 'POST', `/v1/billing/payments/${back.ref}/refund`, { amountCents: 4220, reason: 'Ordered twice', confirm: true, idempotencyKey: 'guards-refund-000001' });
  assert.deepEqual([refund.body.refunded, refund.body.remainingCents], [true, 0], JSON.stringify(refund.body));
  assert.equal((await ringUp()).body.charged, true, 'a refunded app order is no warning');
});

test('an app charge nobody has an answer for is asked about with the invoice to look up, as any other', async () => {
  const order = await appOrder();
  const asked = await ringUp();
  assert.deepEqual([asked.status, asked.body.error?.code], [409, 'earlier_charge_unclear']);
  assert.match(asked.body.error.message, new RegExp(`^An earlier charge of \\$42\\.20 to Visa ending 1111 has no answer yet, so it may have gone through\\. Ask the owner or a school lead to look for ${order.invoice} in Authorize\\.net\\. Nothing was charged this time\\.$`));
  assert.equal(asked.body.earlierPaid, undefined);
  assert.equal(gateway.moneySent().length, 0);
});

/* ---- staff record what they found in Authorize.net ---- */

const toCheck = async (who = owner) => (await ask(who, 'GET', '/v1/billing/charges-to-check')).body.charges as Array<Record<string, any>>;
const settle = (who: string, key: string, body: object) => ask(who, 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent(key), body);
const minutesPass = () => pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);
const claim = async (key: string) => (await pool.query(`select status, staff_reason, gateway_trans_id from billing_gateway_claims where idempotency_key = $1`, [key])).rows[0];

test('not charged: the app order’s sale is removed, so its pieces are free again, and no payment is saved', async () => {
  const order = await appOrder();
  await minutesPass();
  const [row] = await toCheck();
  assert.deepEqual([row.key, row.kind, row.amountCents, row.invoiceNumber, row.description, row.memberName], [order.key, 'unclear', 4220, order.invoice, 'Sparring Gloves · M', 'Riley Sample']);
  assert.equal((await settle(desk, order.key, { outcome: 'not_charged' })).status, 403, 'the front desk cannot say so');
  assert.equal((await sale(order.key)).status, 'open');
  assert.deepEqual((await settle(manager, order.key, { outcome: 'not_charged' })).body, { settled: true, charged: false, recorded: false });
  const closed = await sale(order.key);
  assert.equal(closed.status, 'dropped');
  assert.ok(closed.closed_at);
  assert.deepEqual(await claim(order.key), { status: 'declined', staff_reason: 'staff_not_charged', gateway_trans_id: null });
  assert.equal((await pool.query('select count(*)::int as n from manual_payments')).rows[0].n, 0);
  assert.deepEqual(await toCheck(), []);
  assert.equal((await ringUp()).body.charged, true, 'and the register is not held up by it any more');
});

test('charged: a sale staff had removed is open again, the payment is saved once, and nothing is sent to the card', async () => {
  const removed = await appOrder({ saleStatus: 'dropped' });
  const waiting = await appOrder();
  await minutesPass();
  assert.equal((await settle(manager, removed.key, { outcome: 'charged' })).status, 400, 'the transaction id is needed');
  assert.equal((await sale(removed.key)).status, 'dropped');
  assert.deepEqual((await settle(manager, removed.key, { outcome: 'charged', transactionId: '40061000071' })).body, { settled: true, charged: true, recorded: true });
  assert.deepEqual(await sale(removed.key), { status: 'open', closed_at: null }, 'so the daily job puts its pieces on Orders');
  assert.deepEqual((await settle(owner, waiting.key, { outcome: 'charged', transactionId: '40061000072' })).body, { settled: true, charged: true, recorded: true });
  assert.equal((await sale(waiting.key)).status, 'open', 'one that was still open stays open');
  const paid = (await pool.query(`select claim_key, total_cents, gateway_trans_id, note, receipt_status from manual_payments order by gateway_trans_id`)).rows;
  assert.deepEqual(paid, [
    { claim_key: removed.key, total_cents: 4220, gateway_trans_id: '40061000071', note: 'Ordered in the app by the family', receipt_status: null },
    { claim_key: waiting.key, total_cents: 4220, gateway_trans_id: '40061000072', note: 'Ordered in the app by the family', receipt_status: null },
  ]);
  assert.deepEqual(await claim(removed.key), { status: 'approved', staff_reason: null, gateway_trans_id: '40061000071' });
  assert.equal((await settle(owner, removed.key, { outcome: 'not_charged' })).status, 404, 'an answer is given once');
  assert.equal(gateway.sent.length, 0);

  // The receipt for it is the morning job's, once, with the pickup line.
  await pool.query(`update manual_payments set recorded_at = now() - interval '20 minutes'`);
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '20 minutes'`);
  const deps = followUpDepsFromEnv(ENV as any, pool as any);
  assert.deepEqual(await sendLateSaleReceipts(pool as any, deps), { found: 2, sent: 2 });
  assert.deepEqual(await sendLateSaleReceipts(pool as any, deps), { found: 0, sent: 0 });
  assert.equal(gateway.emails.length, 2);
  for (const mail of gateway.emails) assert.match(mail.text, /- Pick up at LVLUP Waunakee\. The Shop page in your app says when it is ready\./);
});

test('only an app order’s own sale is touched: a register sale and a look-alike number stay as they were', async () => {
  const registerSale = registerKey();
  await appOrder({ key: registerSale, saleStatus: 'dropped', order: false });
  const lookAlike = await appOrder({ saleStatus: 'open', order: false });
  const real = await appOrder();
  await minutesPass();
  assert.equal(isAppSale(registerSale), false);
  assert.deepEqual((await settle(manager, registerSale, { outcome: 'charged', transactionId: '40061000081' })).body, { settled: true, charged: true, recorded: true });
  assert.equal((await sale(registerSale)).status, 'dropped', 'a removed register sale stays removed, as before');
  assert.deepEqual((await settle(manager, lookAlike.key, { outcome: 'not_charged' })).body, { settled: true, charged: false, recorded: false });
  assert.equal((await sale(lookAlike.key)).status, 'open', 'no order row, so it is not an app order');

  // The helper by itself: it says whether it changed a sale, and never touches one that is finished.
  const run = (key: string, charged: boolean) => withTx(pool as unknown as SqlPool, db => settleAppOrder(db, key, { charged }));
  assert.equal(await run(registerSale, true), false);
  assert.equal(await run(real.key, true), false, 'open already');
  assert.equal(await run(real.key, false), true);
  assert.equal(await run(real.key, false), false, 'removed already');
  assert.equal(await run(real.key, true), true);
  await pool.query(`update pro_shop_sale_stock set status = 'done', closed_at = now() where sale_key = $1`, [real.key]);
  assert.deepEqual([await run(real.key, false), await run(real.key, true), (await sale(real.key)).status], [false, false, 'done']);
});

/* ---- the receipt ---- */

test('the receipt of an app order says where to pick it up, once, and no other receipt does', async () => {
  const deps = followUpDepsFromEnv(ENV as any, pool as any);
  const order = await paidByCard({
    claimKey: appKey(), note: 'Ordered in the app by the family',
    lines: [
      { category: 'retail', description: 'Sparring Gloves · M', amountCents: 4000, taxCents: 220, qty: 1, refId: GLOVES },
      { category: 'retail', description: 'Hair Bow', amountCents: 4000, taxCents: 220, qty: 2, refId: 'hair-bow' },
    ],
  });
  assert.equal(await emailSaleReceipt(pool as any, deps, order.ref, undefined, true), 'sent');
  assert.equal(await emailSaleReceipt(pool as any, deps, order.ref, undefined, true), 'sent');
  assert.equal(gateway.emails.length, 1, 'asking twice sends one');
  const mail = gateway.emails[0];
  assert.deepEqual([[mail.to].flat()[0], mail.subject], ['parent@example.test', 'Your receipt from LVLUP Waunakee']);
  assert.deepEqual(String(mail.text).split('\n').slice(0, 11), [
    'Hi,', '', 'Thank you. We received your payment to LVLUP Waunakee.', '',
    'Sparring Gloves · M: $40.00', 'Hair Bow x 2: $40.00', '- Pick up at LVLUP Waunakee. The Shop page in your app says when it is ready.', '',
    'Subtotal: $80.00', 'Sales tax: $4.40', 'Total: $84.40',
  ]);
  assert.equal(String(mail.text).match(/Pick up at/g)!.length, 1);
  assert.doesNotMatch(mail.text, /fee/i, 'no card fee on a shop order');
  assert.equal(pickupLine('verona'), 'Pick up at LVLUP Verona. The Shop page in your app says when it is ready.');

  const atDesk = await paidByCard();
  assert.equal(await emailSaleReceipt(pool as any, deps, atDesk.ref), 'sent');
  assert.equal(gateway.emails.length, 2);
  assert.doesNotMatch(gateway.emails[1].text, /Pick up at|in your app/);

  // Staff press Email receipt on the app order later: the same receipt, with the same line.
  const again = await ask(desk, 'POST', `/v1/billing/payments/${order.ref}/receipt`, { sendKey: 'send-again-0001', email: '' });
  assert.deepEqual(again.body, { receipt: 'sent' });
  assert.match(gateway.emails[2].text, /- Pick up at LVLUP Waunakee\. The Shop page in your app says when it is ready\./);
});

/* ---- Today ---- */

const todayOf = async (who: Actor, query = '') => (await deskToday(pool as unknown as SqlPool, who, new URLSearchParams(query))).body as Record<string, unknown>;
async function ordersLine(requestKey: string, status: string, school = 'waunakee') {
  await pool.query(
    `insert into pro_shop_desk_lines (location_id, item_id, buyer_name, item_name, variant, kind, status, sold_on, qty, stock_added_qty, request_key)
     values ($1, $2, 'Riley Sample', 'Sparring Gloves', 'M', 'sold_short', $3, $4, 1, case when $3 in ('received', 'ready_for_pickup') then 1 else 0 end, $5)`,
    [school, GLOVES, status, TODAY, requestKey]);
}

test('Today counts the app orders with a piece still to set aside, by school, and says nothing when there are none', async () => {
  const everyone = person({ role: 'admin', email: 'owner@example.test', locationIds: [] });
  assert.equal('appOrdersToSetAside' in await todayOf(everyone), false, 'no orders: the answer is the one from before');

  const [a, b, c, d, e] = [appKey(), appKey(), appKey(), appKey(), appKey()];
  await ordersLine(`sale:${a}:0`, 'received');
  await ordersLine(`sale:${a}:1`, 'received');
  await ordersLine(`sale:${b}:0`, 'received');
  await ordersLine(`sale:${b}:1`, 'ready_for_pickup');
  await ordersLine(`sale:${c}:0`, 'received', 'verona');
  // Not to set aside: ready, picked up, canceled, still to order, and anything the register sold.
  await ordersLine(`sale:${d}:0`, 'ready_for_pickup');
  await ordersLine(`sale:${d}:1`, 'picked_up');
  await ordersLine(`sale:${e}:0`, 'needs_ordering');
  await ordersLine(`sale:${e}:1`, 'canceled');
  await ordersLine(`sale:${registerKey()}:0`, 'received');
  await ordersLine('special-order-000001', 'received');

  assert.equal((await todayOf(person())).appOrdersToSetAside, 2, 'two orders at Waunakee, three pieces');
  assert.equal((await todayOf(everyone)).appOrdersToSetAside, 3);
  assert.equal((await todayOf(everyone, 'locationId=verona')).appOrdersToSetAside, 1);
  assert.equal('appOrdersToSetAside' in await todayOf(everyone, 'locationId=deforest'), false);
  assert.equal('appOrdersToSetAside' in await todayOf(person({ locationIds: ['deforest'] })), false, 'another school’s desk is told nothing');
  assert.equal('appOrdersToSetAside' in await todayOf(person({ access: NO_SWITCHES as any })), false, 'a login without the Pro Shop is not sent to Orders');
  assert.equal((await todayOf(person({ access: { ...NO_SWITCHES, pos: true } as any }))).appOrdersToSetAside, 2);
});
