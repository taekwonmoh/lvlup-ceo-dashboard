/**
 * What four reviewers found in Pro Shop orders from the members app, one test for each finding.
 *
 * Every step goes through the real router, with a real test database, a pretend Authorize.net and a
 * pretend mail service. No network. Invented people only.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcileWebhookEvent } from '../src/authnet-webhook.ts';
import { paymentFromClaim, recordGatewayPayment, CLAIM_COLUMNS } from '../src/payments-ledger.ts';
import { freeAt } from '../src/pos-fulfillment.ts';
import { withTx } from '../src/query.ts';
import { finishPaidSale, finishPaidSales } from '../src/shop-sales.ts';
import { allowRefunds, call, clearMoney, closeDesk, desk, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, pool, saveCard, TODAY } from './money-desk.ts';
import { lee, onePayer, twoPayers } from './split-desk.ts';

type Res = { status: number; body: any };
async function ask(who: string, method: string, path: string, body?: unknown): Promise<Res> {
  try { return await call(who, method, path, body); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}

/** A second Waunakee family. */
const ALDERS = '00000000-0000-4000-8000-0000000000d1';
const ANA = '00000000-0000-4000-8000-0000000000d2';
const alder = login({ role: 'guardian', email: 'alder@example.test', locationIds: [], familyIds: [ALDERS], platformRole: 'family' });
/** A second parent of the first family, one purse. */
const pat = login({ role: 'guardian', email: 'pat@example.test', locationIds: [], familyIds: [FAMILY], platformRole: 'family' });

let n = 0;
const newKey = () => `review-press-${String(++n).padStart(6, '0')}`;
type Pick = [itemId: string, qty?: number];
const quote = (who: string, lines: Pick[], memberId = MEMBER) =>
  ask(who, 'POST', '/v1/family/shop-orders/quote', { memberId, lines: lines.map(([itemId, qty = 1]) => ({ itemId, qty })) });
const pay = (who: string, body: Record<string, unknown>) => ask(who, 'POST', '/v1/family/shop-orders/pay', body);
const page = (who: string) => ask(who, 'GET', '/v1/family/shop-orders');
const byKey = (who: string, key: unknown) => ask(who, 'GET', `/v1/family/shop-orders/orders/${key}`);
async function press(who: string, lines: Pick[], memberId = MEMBER): Promise<Record<string, any>> {
  const seen = await quote(who, lines, memberId);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  return {
    memberId, key: newKey(), expectedTotalCents: seen.body.quote.totalCents, methodId: seen.body.method?.id,
    lines: seen.body.quote.lines.map((line: any) => ({ itemId: line.itemId, qty: line.qty, said: line.said })),
  };
}
/** One paid order. Answers what was sent, the sale number and the payment. */
async function order(who: string, lines: Pick[], memberId = MEMBER) {
  const sent = await press(who, lines, memberId);
  const paid = await pay(who, sent);
  assert.equal(paid.body.status, 'paid', JSON.stringify(paid.body));
  const rows = (await pool.query(`select payment_ref::text as ref, line_no, total_cents from manual_payments where claim_key = $1 and entry_type = 'payment' order by line_no`, [`app:${sent.key}`])).rows;
  return { sent, saleKey: `app:${sent.key}`, ref: String(rows[0].ref), cents: rows.map(row => Number(row.total_cents)), number: Number(paid.body.order.number) };
}
/** A press of Pay whose answer from the bank is lost. */
async function lost(who: string, lines: Pick[], memberId = MEMBER) {
  gateway.answer = 'drop';
  const sent = await press(who, lines, memberId);
  const res = await pay(who, sent);
  gateway.answer = 'approve';
  assert.equal(res.status, 202, JSON.stringify(res.body));
  // Staff lists wait a moment before they show a charge with no answer.
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 minutes'`);
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);
  return { sent, saleKey: `app:${sent.key}` };
}
/** The bank's own notice that the charge of this sale went through. */
let noticeNo = 40099990100;
async function notice(saleKey: string) {
  const claim = (await pool.query(`select invoice_number, amount_cents from billing_gateway_claims where idempotency_key = $1`, [saleKey])).rows[0];
  const transId = String(++noticeNo);
  return withTx(pool as any, client => reconcileWebhookEvent(client, {
    notificationId: `n-${transId}`, eventType: 'net.authorize.payment.authcapture.created', transId, merchantLocationId: 'waunakee',
    payload: { invoiceNumber: claim.invoice_number, authAmount: Number(claim.amount_cents) / 100, responseCode: 1 },
  } as any, TODAY));
}

type Line = Record<string, any>;
const ordersPage = async (who = desk, query = '') => (await ask(who, 'GET', `/v1/pro-shop/desk?locationId=waunakee${query}`)).body as { lines: Line[]; counts: Record<string, number> };
const appLines = async (who = desk) => (await ordersPage(who)).lines.filter(line => line.fromApp);
const lineOf = async (name: string, who = desk) => (await ordersPage(who)).lines.find(line => line.itemName === name)!;
const move = (who: string, ids: string[], status: string, more: Record<string, unknown> = {}) =>
  ask(who, 'POST', '/v1/pro-shop/desk/status', status === 'undo' ? { ids, undo: true } : { ids, status, ...more });
const unfinished = async (who = desk) => (await ask(who, 'GET', '/v1/pro-shop/sales/unfinished')).body.sales as Line[];
const saleStock = (who: string, saleKey: string, action: string) => ask(who, 'POST', '/v1/pro-shop/sales/stock', { saleKey, action });
const today = async (who = desk) => JSON.stringify((await ask(who, 'GET', '/v1/desk/today?locationId=waunakee')).body);
const settleCharge = (who: string, saleKey: string, body: Record<string, unknown>) => ask(who, 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent(saleKey), body);
const refundItems = (ref: string, lines: Array<Record<string, unknown>>, expectedCents: number) =>
  ask(owner, 'POST', `/v1/pro-shop/sales/${ref}/refund`, { returnKey: `return-${newKey()}`, lines, expectedCents, restock: true, reason: 'Changed their mind', confirm: true });
const refundAmount = (ref: string, amountCents: number) =>
  ask(manager, 'POST', `/v1/billing/payments/${ref}/refund`, { amountCents, reason: 'Changed their mind', idempotencyKey: `amount-${newKey()}`, confirm: true });

const charges = () => gateway.moneySent().filter((txn: any) => !txn.refTransId);
const count = async (sql: string) => Number((await pool.query(`select count(*)::int as n from ${sql}`)).rows[0].n);
const shelfQty = async (id: string) => Number((await pool.query(`select qty from pro_shop_location_stock where item_id = $1 and location_id = 'waunakee'`, [id])).rows[0]?.qty ?? 0);
const stock = (id: string, qty: number) => pool.query(
  `insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', $2) on conflict (item_id, location_id) do update set qty = excluded.qty`, [id, qty]);
const saleStatus = async (saleKey: string) => String((await pool.query(`select status from pro_shop_sale_stock where sale_key = $1`, [saleKey])).rows[0]?.status);
const claimOf = async (saleKey: string) => (await pool.query(`select status, staff_reason from billing_gateway_claims where idempotency_key = $1`, [saleKey])).rows[0];
const tasks = async () => (await pool.query(`select title, body from billing_staff_tasks where status = 'open' order by created_at`)).rows;
const history = async (id: string) => (await pool.query(`select from_status, to_status, note from pro_shop_desk_events where line_id = $1 order by created_at, id`, [id])).rows.map(row => [row.from_status, row.to_status, row.note]);
const readyMails = () => gateway.emails.filter(mail => mail.subject === 'Your Pro Shop order is ready');
const receipts = () => gateway.emails.filter(mail => mail.subject !== 'Your Pro Shop order is ready');
const settle = () => { for (const sent of gateway.transactions.values()) if (sent.status === 'capturedPendingSettlement') sent.status = 'settledSuccessfully'; };
const words = async (who = parent) => (await page(who)).body.orders[0].lines.map((line: any) => [line.name, line.qty, line.status, line.statusText]);

async function item(sku: string, name: string, priceCents: number): Promise<string> {
  return String((await pool.query(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ($1, $2, 'lvlup', 'Sparring', 'Sample', $3, array['studio_pickup'], '[]'::jsonb, 1, 20) returning id::text as id`, [sku, name, priceCents])).rows[0].id);
}

let GLOVES = '', CHEST = '', BAG = '', BAG_TWO = '';
let CARD = '';

before(async () => {
  await openDesk('crm_shop_app_review');
  await pool.query('insert into families (id) values ($1)', [ALDERS]);
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'waunakee', 'Ana', 'Alder', 'active')`, [ANA, ALDERS]);
  const guardian = (await pool.query(`insert into guardians (email, first_name, last_name) values ('alder@example.test', 'Kai', 'Alder') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [ALDERS, guardian]);
  GLOVES = await item('review-gloves', 'Sparring Gloves', 4000);
  CHEST = await item('review-chest', 'Chest Guard', 5000);
  BAG = await item('review-bag', 'Gear Bag', 3000);
  BAG_TWO = await item('review-bag-two', 'Gear Bag Two', 3000);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  await onePayer();
  await pool.query(`delete from guardian_families where guardian_id in (select id from guardians where email = 'pat@example.test')`);
  await pool.query(`delete from guardians where email = 'pat@example.test'`);
  await pool.query(`update members set family_id = $2 where id = $1`, [MEMBER, FAMILY]);
  for (const table of ['pro_shop_returns', 'shop_app_order_lines', 'shop_app_orders', 'pro_shop_desk_lines', 'pro_shop_sale_stock', 'pro_shop_stock_moves', 'public_rate_events',
    'pro_shop_location_stock', 'sales_tax_settings', 'outbound_message_log', 'transactional_messages', 'school_settings_history']) await pool.query(`delete from ${table}`);
  await pool.query(`update locations set app_shop_orders_on = (id = 'waunakee')`);
  await pool.query(`update merchant_accounts set billing_paused = false, pass_through = true, environment = 'sandbox'`);
  for (const id of [GLOVES, CHEST, BAG, BAG_TWO]) await stock(id, 3);
  CARD = await saveCard(FAMILY, 'waunakee', '01');
  await saveCard(ALDERS, 'waunakee', '02');
  await allowRefunds();
});

// ---------------------------------------------------------------------------
// The bank's own notice says a lost charge went through
// ---------------------------------------------------------------------------

test('the bank says a lost charge went through and nobody touched it: the piece is on Orders at once', async () => {
  const { sent, saleKey } = await lost(parent, [[GLOVES]]);
  assert.equal(await notice(saleKey), 'settled');
  assert.deepEqual([(await claimOf(saleKey)).status, await count(`manual_payments where entry_type = 'payment'`), await saleStatus(saleKey)], ['approved', 1, 'done']);
  assert.deepEqual((await appLines()).map(line => [line.itemName, line.status, line.note]), [['Sparring Gloves', 'received', 'Paid in the app. Set it aside for pickup.']]);
  assert.deepEqual([(await byKey(parent, sent.key)).body.status, await words()], ['paid', [['Sparring Gloves', 1, 'received', 'Paid. We are getting it ready.']]]);
  assert.equal(charges().length, 1);
});

test('staff took a lost charge off Sales to finish, then the bank says it went through: the order is on Orders and staff are told', async () => {
  const { sent, saleKey } = await lost(parent, [[GLOVES]]);
  assert.equal((await saleStock(manager, saleKey, 'drop')).status, 200);
  assert.equal((await byKey(parent, sent.key)).body.status, 'declined');
  assert.equal(await notice(saleKey), 'settled');
  assert.deepEqual([(await claimOf(saleKey)).status, await count(`manual_payments where entry_type = 'payment'`), await saleStatus(saleKey)], ['approved', 1, 'done']);
  // No list was showing this order before: a paid piece nobody would hand over.
  assert.deepEqual((await appLines()).map(line => [line.itemName, line.status, line.appOrder.leftCents]), [['Sparring Gloves', 'received', 4220]]);
  assert.equal((await today()).includes('"appOrdersToSetAside":1'), true);
  assert.equal((await byKey(parent, sent.key)).body.status, 'paid');
  // The family was told "not charged" in between and may have paid again. A person looks.
  assert.deepEqual(await tasks(), [{
    title: 'An app order was charged after all',
    body: 'Riley Sample ordered in the app and paid $42.20. It was written down as not charged, and the bank says it went through. The order is on Pro Shop, Orders now. Check whether the family paid for the same thing twice, and refund one if they did.',
  }]);
});

test('the family paid again after "not charged", then the bank says the first one went through: both orders are on Orders', async () => {
  const first = await lost(parent, [[GLOVES]]);
  assert.equal((await saleStock(manager, first.saleKey, 'drop')).status, 200);
  const second = await order(parent, [[GLOVES]]);
  assert.equal(await notice(first.saleKey), 'settled');
  assert.deepEqual((await appLines()).map(line => [line.itemName, line.status]).sort(), [['Sparring Gloves', 'received'], ['Sparring Gloves', 'received']]);
  assert.deepEqual([(await page(parent)).body.orders.length, (await tasks()).length, charges().length], [2, 1, 2]);
  assert.notEqual(second.saleKey, first.saleKey);
});

test('staff recorded "not charged" on Charges to check, then the bank says it went through: it is matched, saved and on Orders', async () => {
  const { sent, saleKey } = await lost(parent, [[GLOVES]]);
  assert.deepEqual((await settleCharge(manager, saleKey, { outcome: 'not_charged' })).body, { settled: true, charged: false, recorded: false });
  assert.deepEqual([(await claimOf(saleKey)).staff_reason, await saleStatus(saleKey), (await page(parent)).body.orders.length], ['staff_not_charged', 'dropped', 0]);
  assert.equal(await notice(saleKey), 'settled');
  assert.deepEqual([(await claimOf(saleKey)).status, await count(`manual_payments where entry_type = 'payment'`), await saleStatus(saleKey)], ['approved', 1, 'done']);
  assert.deepEqual((await appLines()).map(line => [line.itemName, line.status]), [['Sparring Gloves', 'received']]);
  assert.deepEqual([(await byKey(parent, sent.key)).body.status, (await tasks()).map(task => task.title)], ['paid', ['An app order was charged after all']]);
});

test('the daily job finds a paid app order whose sale was removed and puts it on Orders', async () => {
  const { saleKey } = await lost(parent, [[GLOVES]]);
  assert.equal((await saleStock(manager, saleKey, 'drop')).status, 200);
  // The payment is saved some other way and nobody reopened the sale.
  const claim = (await pool.query(`select ${CLAIM_COLUMNS} from billing_gateway_claims c where c.idempotency_key = $1`, [saleKey])).rows[0];
  await recordGatewayPayment(pool as any, { ...paymentFromClaim(claim), transactionId: '40061000555' });
  await pool.query(`update billing_gateway_claims set status = 'approved', gateway_trans_id = '40061000555', needs_staff = false, staff_reason = null where idempotency_key = $1`, [saleKey]);
  assert.deepEqual([await saleStatus(saleKey), (await appLines()).length], ['dropped', 0]);
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 hours'`);
  assert.deepEqual(await finishPaidSales(pool as any), { found: 1, finished: 1 });
  assert.deepEqual((await appLines()).map(line => [line.itemName, line.status]), [['Sparring Gloves', 'received']]);
  // A register sale that was removed is left alone, and so is an app order whose money all went back.
  assert.deepEqual(await finishPaidSales(pool as any), { found: 0, finished: 0 });
});

// ---------------------------------------------------------------------------
// A charge nobody has an answer for is never put on Orders as paid
// ---------------------------------------------------------------------------

test('Update stock is refused for an app order while nobody knows if the card was charged', async () => {
  await stock(GLOVES, 1);
  const { sent, saleKey } = await lost(parent, [[GLOVES]]);
  const [open] = await unfinished();
  assert.deepEqual([open.saleKey, open.fromApp, open.paid, 'canSettle' in open], [saleKey, true, false, false], 'the front desk cannot settle it');
  assert.equal((await unfinished(manager))[0].canSettle, true);
  for (const who of [desk, manager, owner]) {
    const res = await saleStock(who, saleKey, 'finish');
    assert.deepEqual([res.status, res.body.error.code, res.body.error.message],
      [409, 'charge_unclear', 'Nobody knows yet if this card was charged. Look it up under Billing, Charges to check first. Nothing was changed.']);
  }
  assert.deepEqual([(await ordersPage()).lines.length, await saleStatus(saleKey), (await today()).includes('appOrdersToSetAside'), (await byKey(parent, sent.key)).status], [0, 'open', false, 202]);
  // Once it is known to be charged, it goes on Orders.
  assert.equal((await settleCharge(manager, saleKey, { outcome: 'charged', transactionId: '40061000301' })).body.recorded, true);
  assert.equal((await saleStock(desk, saleKey, 'finish')).status, 200);
  assert.deepEqual((await appLines()).map(line => line.status), ['received']);
});

test('a piece that reached Orders before the answer is canceled when staff record "not charged", and nobody is emailed about it', async () => {
  await stock(GLOVES, 1);
  const { sent, saleKey } = await lost(parent, [[GLOVES]]);
  // However it got there: the line says paid, and no payment exists.
  assert.equal(await finishPaidSale(pool as any, saleKey, 'desk@example.test'), true);
  const line = await lineOf('Sparring Gloves');
  assert.deepEqual([line.status, line.fromApp, line.appOrder.unpaid, line.appOrder.paymentRef], ['received', true, true, null]);
  // It is not counted as something to set aside, and marking it ready tells the family nothing.
  assert.deepEqual(['needs_fulfilling' in (await ordersPage()).counts, (await today()).includes('appOrdersToSetAside')], [false, false]);
  const ready = await move(desk, [line.id], 'ready_for_pickup');
  assert.deepEqual([ready.status, ready.body.readyEmailed, readyMails().length], [200, 0, 0]);
  assert.equal((await pool.query(`select ready_told_lines from shop_app_orders where sale_key = $1`, [saleKey])).rows[0].ready_told_lines.length, 0);

  assert.deepEqual((await settleCharge(manager, saleKey, { outcome: 'not_charged' })).body, { settled: true, charged: false, recorded: false });
  const after = await lineOf('Sparring Gloves');
  assert.deepEqual([after.status, (await history(line.id)).pop(), await shelfQty(GLOVES), await freeAt(pool as any, GLOVES, 'waunakee')],
    ['canceled', ['ready_for_pickup', 'canceled', 'Not charged. Nothing to hand over.'], 1, 1]);
  assert.deepEqual([(await byKey(parent, sent.key)).status, await count(`manual_payments`)], [402, 0]);
  // The family orders again and gets the piece that is on the shelf.
  const again = await press(parent, [[GLOVES]]);
  assert.deepEqual(again.lines.map((one: any) => one.said), ['here']);
  assert.equal((await pay(parent, again)).body.status, 'paid');
  assert.deepEqual((await appLines()).map(one => one.status).sort(), ['canceled', 'received']);
});

test('a piece canceled as "not charged" is back on Orders when the bank says it was charged after all', async () => {
  const { sent, saleKey } = await lost(parent, [[GLOVES]]);
  assert.equal(await finishPaidSale(pool as any, saleKey, 'desk@example.test'), true);
  const line = await lineOf('Sparring Gloves');
  assert.equal((await settleCharge(manager, saleKey, { outcome: 'not_charged' })).body.charged, false);
  assert.equal((await lineOf('Sparring Gloves')).status, 'canceled');
  assert.equal(await notice(saleKey), 'settled');
  const back = await lineOf('Sparring Gloves');
  assert.deepEqual([back.id, back.status, back.appOrder.leftCents, 'unpaid' in back.appOrder, (await history(line.id)).pop()],
    [line.id, 'received', 4220, false, ['canceled', 'received', 'Charged after all.']]);
  assert.deepEqual([(await byKey(parent, sent.key)).body.status, (await ordersPage()).counts.needs_fulfilling, (await tasks()).length], ['paid', 1, 1]);
});

test('a piece a person canceled after "not charged" stays canceled when the charge is found', async () => {
  const { saleKey } = await lost(parent, [[GLOVES]]);
  assert.equal(await finishPaidSale(pool as any, saleKey, 'desk@example.test'), true);
  const line = await lineOf('Sparring Gloves');
  assert.equal((await settleCharge(manager, saleKey, { outcome: 'not_charged' })).body.charged, false);
  // Staff put it back by hand and cancel it again, for their own reason.
  assert.equal((await move(desk, [line.id], 'undo')).status, 200);
  assert.equal((await move(desk, [line.id], 'canceled')).status, 200, 'not charged: there is no money to ask about');
  assert.equal(await notice(saleKey), 'settled');
  assert.deepEqual([(await lineOf('Sparring Gloves')).status, (await tasks()).length], ['canceled', 1]);
});

test('only an owner or a manager can say "not charged" by removing an app order from Sales to finish', async () => {
  const { sent, saleKey } = await lost(parent, [[GLOVES]]);
  const no = await saleStock(desk, saleKey, 'drop');
  assert.deepEqual([no.status, no.body.error.code, no.body.error.message],
    [403, 'forbidden', 'Ask an owner or a manager to look this payment up under Billing, Charges to check. Nothing was changed.']);
  assert.deepEqual([await saleStatus(saleKey), (await byKey(parent, sent.key)).status], ['open', 202]);
  const blocked = await pay(parent, { ...sent, key: newKey() });
  assert.deepEqual([blocked.status, blocked.body.error.code, charges().length], [409, 'still_checking', 1]);
  assert.equal((await saleStock(manager, saleKey, 'drop')).status, 200);
  assert.equal((await byKey(parent, sent.key)).status, 402);
});

// ---------------------------------------------------------------------------
// "The money already went back" is asked for each piece
// ---------------------------------------------------------------------------

test('money that went back for one piece does not let anybody cancel the other paid pieces', async () => {
  const paid = await order(parent, [[GLOVES], [BAG], [CHEST]]);
  settle();
  assert.equal((await refundItems(paid.ref, [{ from: '2', qty: 1, order: 'cancel' }], paid.cents[1])).status, 200);
  const [gloves, chest] = [await lineOf('Sparring Gloves'), await lineOf('Chest Guard')];
  for (const who of [desk, manager]) {
    const res = await move(who, [gloves.id, chest.id], 'canceled', { afterRefund: paid.ref });
    assert.deepEqual([res.status, res.body.error.code], [409, 'refund_or_say_no'], 'the bag money is not the gloves money');
    assert.equal((await move(who, [gloves.id], 'canceled', { afterRefund: paid.ref })).status, 409);
  }
  assert.deepEqual((await appLines()).map(line => [line.itemName, line.status]).sort(), [['Chest Guard', 'received'], ['Gear Bag', 'canceled'], ['Sparring Gloves', 'received']]);

  // Money by amount for the gloves: that much can be used once, by the front desk too.
  assert.equal((await refundAmount(paid.ref, paid.cents[0])).body.refunded, true);
  const seen = await lineOf('Sparring Gloves');
  assert.deepEqual([seen.appOrder.lineLeftCents, seen.appOrder.backCents], [paid.cents[0], paid.cents[0]]);
  const both = await move(desk, [gloves.id, chest.id], 'canceled', { afterRefund: paid.ref });
  assert.deepEqual([both.status, both.body.error.code, both.body.error.message],
    [409, 'refund_or_say_no', 'The money that went back does not cover this. Cancel it on Pro Shop, Orders, and say what happens to the rest. Nothing was changed.'], 'it does not cover both');
  assert.equal((await move(desk, [gloves.id], 'canceled', { afterRefund: paid.ref })).status, 200);
  assert.equal((await lineOf('Chest Guard')).appOrder.backCents, 0, 'that money is used up');
  const again = await move(desk, [chest.id], 'canceled', { afterRefund: paid.ref });
  assert.deepEqual([again.status, again.body.error.message], [409, 'Choose what happens to the money first. Nothing was changed.']);
  // An undo gives the money its name back, so the same piece can be canceled with it again, and only that one.
  assert.equal((await move(desk, [gloves.id], 'undo')).status, 200);
  assert.equal((await lineOf('Chest Guard')).appOrder.backCents, paid.cents[0]);
  assert.equal((await move(desk, [gloves.id], 'canceled', { afterRefund: paid.ref })).status, 200);
  assert.deepEqual((await page(parent)).body.orders[0].lines.map((line: any) => [line.name, line.statusText]),
    [['Sparring Gloves', 'Canceled and refunded.'], ['Gear Bag', 'Canceled and refunded.'], ['Chest Guard', 'Paid. We are getting it ready.']]);
});

test('a piece refunded by item with "keep" can be canceled with no question, and the other piece cannot', async () => {
  const paid = await order(parent, [[GLOVES], [BAG]]);
  settle();
  assert.equal((await refundItems(paid.ref, [{ from: '1', qty: 1, order: 'keep' }], paid.cents[0])).status, 200);
  const [gloves, bag] = [await lineOf('Sparring Gloves'), await lineOf('Gear Bag')];
  assert.deepEqual([gloves.appOrder.lineLeftCents, bag.appOrder.lineLeftCents, bag.appOrder.backCents], [0, paid.cents[1], 0]);
  const other = await move(desk, [bag.id], 'canceled', { afterRefund: paid.ref });
  assert.deepEqual([other.status, other.body.error.code], [409, 'refund_or_say_no']);
  // The gloves' own money is back, so the front desk can take the pickup off.
  assert.equal((await move(desk, [gloves.id], 'canceled')).status, 200);
  assert.deepEqual((await appLines()).map(line => [line.itemName, line.status]).sort(), [['Gear Bag', 'received'], ['Sparring Gloves', 'canceled']]);
});

// ---------------------------------------------------------------------------
// Only the default saved method
// ---------------------------------------------------------------------------

test('a default that cannot be charged stops the order: the other saved card is never offered or charged', async () => {
  await pool.query(
    `insert into payment_profiles (location_id, family_id, customer_profile_id, payment_profile_id, brand, last4, exp_month, exp_year, environment, method_type, link_status, is_default)
     values ('waunakee', $1, 'legacy-profile', 'legacy-method', 'Amex', '5555', 12, 2099, 'sandbox', 'card', 'confirmed', true)`, [FAMILY]);
  await pool.query(`update payment_profiles set is_default = false, brand = 'Discover', last4 = '6666' where id = $1`, [CARD]);
  const seen = await quote(parent, [[GLOVES]]);
  assert.deepEqual([seen.status, seen.body.payOnline, seen.body.method, seen.body.problem], [200, false, null,
    { code: 'card_unusable', message: 'Amex ending 5555 cannot be used to pay in the app. Choose another default on the Payments page. Then come back.' }]);
  const tried = await pay(parent, { memberId: MEMBER, key: newKey(), expectedTotalCents: seen.body.quote.totalCents, methodId: CARD, lines: [{ itemId: GLOVES, qty: 1, said: 'here' }] });
  assert.deepEqual([tried.status, tried.body.error.code, charges().length], [409, 'card_unusable', 0]);
  // When the card that works is the default, it is the one.
  await pool.query(`update payment_profiles set is_default = (id = $1) where family_id = $2`, [CARD, FAMILY]);
  assert.deepEqual((await quote(parent, [[GLOVES]])).body.method, { id: CARD, label: 'Discover ending 6666', methodType: 'card' });
  // No mark anywhere: the one card that can be charged is the family's card, as before.
  await pool.query(`update payment_profiles set is_default = false where family_id = $1`, [FAMILY]);
  assert.deepEqual((await quote(parent, [[GLOVES]])).body.method, { id: CARD, label: 'Discover ending 6666', methodType: 'card' });
  // Only saved rows that cannot be charged: the family has no saved card here.
  await pool.query(`delete from payment_profiles where id = $1`, [CARD]);
  assert.equal((await quote(parent, [[GLOVES]])).body.problem.code, 'no_saved_method');
});

// ---------------------------------------------------------------------------
// One household never reads another household's order
// ---------------------------------------------------------------------------

test('a student who moved to another household: the new household reads nothing about the old one\'s orders', async () => {
  const paid = await order(parent, [[GLOVES]]);
  const checking = await lost(parent, [[BAG]]);
  assert.deepEqual([(await page(alder)).body.orders, (await page(alder)).body.checking], [[], []]);
  await pool.query(`update members set family_id = $2 where id = $1`, [MEMBER, ALDERS]);

  const seen = await page(alder);
  assert.deepEqual([seen.body.on, seen.body.children.map((kid: any) => kid.firstName).sort(), seen.body.orders, seen.body.checking], [true, ['Ana', 'Riley'], [], []]);
  assert.deepEqual([(await byKey(alder, paid.sent.key)).status, (await byKey(alder, checking.sent.key)).status], [404, 404]);
  for (const id of [GLOVES, BAG]) {
    const look = await quote(alder, [[id]]);
    assert.deepEqual([look.status, look.body.payOnline, look.body.problem, 'repeat' in look.body], [200, false,
      { code: 'ask_front_desk', message: 'This cannot be ordered here right now. Please ask at the front desk. Nothing was charged.' }, false]);
    assert.doesNotMatch(JSON.stringify(look.body), /already ordered|being checked|charged once/);
  }
  // The household that paid still sees its own.
  const old = await page(parent);
  assert.deepEqual([old.body.orders.map((one: any) => one.number), old.body.checking.length], [[paid.number], 1]);
});

// ---------------------------------------------------------------------------
// Who ordered it
// ---------------------------------------------------------------------------

test('split payments set up after an order: the parent who ordered still sees it and gets the ready email', async () => {
  const paid = await order(parent, [[GLOVES]]);
  const checking = await lost(parent, [[BAG]]);
  await pool.query(`delete from payment_profiles where family_id = $1`, [FAMILY]);
  await twoPayers();

  const mine = await page(parent);
  assert.deepEqual([mine.body.orders.map((one: any) => one.number), mine.body.checking.length, (await byKey(parent, paid.sent.key)).status, (await byKey(parent, checking.sent.key)).status],
    [[paid.number], 1, 200, 202]);
  const theirs = await page(lee);
  assert.deepEqual([theirs.body.orders, theirs.body.checking, (await byKey(lee, paid.sent.key)).status, (await byKey(lee, checking.sent.key)).status], [[], [], 404, 404]);
  // The other parent is sent to the front desk and learns nothing. The one who ordered is asked first.
  const look = await quote(lee, [[GLOVES]]);
  assert.equal(look.body.problem.code, 'ask_front_desk');
  assert.doesNotMatch(JSON.stringify(look.body), /Sparring Gloves for|charged once/);
  assert.equal((await quote(parent, [[GLOVES]])).body.repeat.code, 'already_ordered');
  assert.equal((await quote(parent, [[BAG]])).body.problem.code, 'still_checking');

  const ready = await move(desk, [(await lineOf('Sparring Gloves')).id], 'ready_for_pickup');
  assert.deepEqual([ready.body.readyEmailed, readyMails().map(mail => [mail.to].flat())], [1, [['parent@example.test']]]);
});

test('one purse, two parents: the receipt and the ready email go to the parent who ordered', async () => {
  const other = (await pool.query(`insert into guardians (email, first_name, last_name) values ('pat@example.test', 'Pat', 'Sample') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [FAMILY, other]);
  const sent = await press(pat, [[GLOVES]]);
  const paid = await pay(pat, sent);
  assert.deepEqual([paid.body.status, paid.body.receiptEmail], ['paid', 'sent']);
  assert.deepEqual(receipts().map(mail => [mail.to].flat()), [['pat@example.test']]);
  const ready = await move(desk, [(await lineOf('Sparring Gloves')).id], 'ready_for_pickup');
  assert.deepEqual([ready.body.readyEmailed, readyMails().map(mail => [mail.to].flat())], [1, [['pat@example.test']]]);
  // An address that is on no parent of the family is never written to: the family's paying parent is.
  const second = await press(pat, [[BAG]]);
  assert.equal((await pay(pat, second)).body.status, 'paid');
  await pool.query(`update shop_app_orders set created_by = 'somebody@example.test' where sale_key = $1`, [`app:${second.key}`]);
  assert.equal((await move(desk, [(await lineOf('Gear Bag')).id], 'ready_for_pickup')).body.readyEmailed, 1);
  assert.deepEqual([readyMails()[1].to].flat(), ['parent@example.test']);
});

// ---------------------------------------------------------------------------
// A size swap before pickup
// ---------------------------------------------------------------------------

test('a swap of a piece that was not picked up yet is refused: it would vanish from every list', async () => {
  const paid = await order(parent, [[BAG], [GLOVES]]);
  const swap = () => ask(desk, 'POST', `/v1/pro-shop/sales/${paid.ref}/exchange`, { returnKey: `swap-${newKey()}`, from: '1', qty: 1, toItemId: BAG_TWO, toVariant: '', restock: false });
  const no = await swap();
  assert.deepEqual([no.status, no.body.error.code, no.body.error.message],
    [409, 'not_picked_up', 'This has not been picked up yet. Hand it over first, or refund it and cancel the pickup. Nothing was changed.']);
  assert.deepEqual([(await appLines()).map(line => [line.itemName, line.status]).sort(), await shelfQty(BAG_TWO), await count('pro_shop_returns')],
    [[['Gear Bag', 'received'], ['Sparring Gloves', 'received']], 3, 0]);
  assert.deepEqual((await page(parent)).body.orders[0].lines.map((line: any) => line.statusText), ['Paid. We are getting it ready.', 'Paid. We are getting it ready.']);
  // Once the family has it, a swap is the register's swap.
  assert.equal((await move(desk, [(await lineOf('Gear Bag')).id], 'picked_up')).status, 200);
  const yes = await swap();
  assert.deepEqual([yes.status, yes.body.exchanged, await shelfQty(BAG_TWO)], [200, true, 2]);
});

// ---------------------------------------------------------------------------
// The ready email
// ---------------------------------------------------------------------------

test('a ready email that did not go out is said so, and the next press sends it', async () => {
  await order(parent, [[GLOVES], [BAG]]);
  const gloves = await lineOf('Sparring Gloves');
  gateway.mail = ['down'];
  const first = await move(desk, [gloves.id], 'ready_for_pickup');
  assert.deepEqual([first.status, first.body.readyEmailed, first.body.readyNotSent, readyMails().length], [200, 0, 1, 0]);
  assert.deepEqual((await pool.query(`select ready_told_lines from shop_app_orders`)).rows[0].ready_told_lines, []);
  assert.equal((await move(desk, [gloves.id], 'undo')).status, 200);
  const again = await move(desk, [gloves.id], 'ready_for_pickup');
  assert.deepEqual([again.body.readyEmailed, 'readyNotSent' in again.body, readyMails().length], [1, false, 1]);
  // Told once: another undo and redo sends nothing more, and says nothing failed.
  await move(desk, [gloves.id], 'undo');
  const third = await move(desk, [gloves.id], 'ready_for_pickup');
  assert.deepEqual([third.body.readyEmailed, 'readyNotSent' in third.body, readyMails().length], [0, false, 1]);
});

test('the ready email says "on its way" only for a piece that is not at the school yet', async () => {
  await stock(CHEST, 0);
  await order(parent, [[GLOVES], [BAG], [CHEST]]);
  assert.equal((await move(desk, [(await lineOf('Sparring Gloves')).id], 'ready_for_pickup')).body.readyEmailed, 1);
  assert.equal(readyMails()[0].text,
    'Riley\'s order is ready at LVLUP Waunakee. Ask for it at the front desk.\n\nSparring Gloves\n\nWe are still getting this ready: Gear Bag. We will write again.\n\nStill on its way: Chest Guard. We will write again.');
});

// ---------------------------------------------------------------------------
// What the family reads after part of a line was refunded
// ---------------------------------------------------------------------------

test('the family\'s list shows what is left of a line after one of two pieces was refunded', async () => {
  const cancel = await order(parent, [[GLOVES, 2]]);
  settle();
  assert.equal((await refundItems(cancel.ref, [{ from: '1', qty: 1, order: 'cancel' }], Math.floor(cancel.cents[0] / 2))).status, 200);
  assert.deepEqual(await words(), [['Sparring Gloves', 1, 'received', 'Paid. We are getting it ready. 1 canceled and refunded.']]);
  assert.equal((await move(desk, [(await lineOf('Sparring Gloves')).id], 'picked_up')).status, 200);
  assert.deepEqual(await words(), [['Sparring Gloves', 1, 'picked_up', 'Picked up. 1 canceled and refunded.']]);

  const keep = await order(parent, [[BAG, 2]]);
  settle();
  assert.equal((await refundItems(keep.ref, [{ from: '1', qty: 1, order: 'keep' }], Math.floor(keep.cents[0] / 2))).status, 200);
  assert.deepEqual(await words(), [['Gear Bag', 2, 'received', 'Paid. We are getting it ready. 1 refunded.']]);
});

// ---------------------------------------------------------------------------
// For the app: which items the "order again?" question is about
// ---------------------------------------------------------------------------

test('"You already ordered this today" names the items by id, in the quote and when Pay is pressed', async () => {
  await order(parent, [[GLOVES]]);
  const seen = await quote(parent, [[GLOVES], [BAG]]);
  assert.deepEqual([seen.body.problem, seen.body.repeat.code, seen.body.repeat.itemIds], [null, 'already_ordered', [GLOVES]]);
  const sent = { memberId: MEMBER, key: newKey(), expectedTotalCents: seen.body.quote.totalCents, methodId: CARD, lines: seen.body.quote.lines.map((line: any) => ({ itemId: line.itemId, qty: line.qty, said: line.said })) };
  const asked = await pay(parent, sent);
  assert.deepEqual([asked.status, asked.body.error.code, asked.body.itemIds, charges().length], [409, 'already_ordered', [GLOVES], 1]);
  assert.equal((await pay(parent, { ...sent, confirmRepeat: true })).body.status, 'paid');
});
