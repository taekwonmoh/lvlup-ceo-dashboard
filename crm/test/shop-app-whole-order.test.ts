/**
 * One Pro Shop order from the members app, from the owner's switch to the hand-over and the refund.
 *
 * Every step goes through the real router: Settings, the family's list, quote and pay, Orders, the
 * ready email, Sales to finish, Charges to check, both refund windows, the register's note and Today.
 * The stock step and the Orders lines are the real ones, not rows a test wrote. Real test database,
 * a pretend Authorize.net and a pretend mail service. No network. Invented people only.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { followUpDepsFromEnv } from '../src/payment-followup.ts';
import { freeAt } from '../src/pos-fulfillment.ts';
import { sendLateSaleReceipts } from '../src/sale-receipt.ts';
import { shelfAt } from '../src/shop-app-orders.ts';
import { finishPaidSales } from '../src/shop-sales.ts';
import { allowRefunds, call, clearMoney, closeDesk, desk, ENV, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, pool, saveCard } from './money-desk.ts';
import { lee, onePayer, twoPayers } from './split-desk.ts';

type Res = { status: number; body: any };
async function ask(who: string, method: string, path: string, body?: unknown, env?: Record<string, string>): Promise<Res> {
  try { return await call(who, method, path, body, { env }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}

/** A second Waunakee family. */
const ALDERS = '00000000-0000-4000-8000-0000000000d1';
const ANA = '00000000-0000-4000-8000-0000000000d2';
const alder = login({ role: 'guardian', email: 'alder@example.test', locationIds: [], familyIds: [ALDERS], platformRole: 'family' });

let n = 0;
const newKey = () => `whole-order-press-${String(++n).padStart(6, '0')}`;
type Pick = [itemId: string, qty?: number];
const quote = (who: string, lines: Pick[], memberId = MEMBER) =>
  ask(who, 'POST', '/v1/family/shop-orders/quote', { memberId, lines: lines.map(([itemId, qty = 1]) => ({ itemId, qty })) });
const pay = (who: string, body: Record<string, unknown>) => ask(who, 'POST', '/v1/family/shop-orders/pay', body);
const page = (who: string) => ask(who, 'GET', '/v1/family/shop-orders');
const byKey = (who: string, key: unknown) => ask(who, 'GET', `/v1/family/shop-orders/orders/${key}`);
/** What the app sends when Pay is pressed: what the quote said, and one key for this press. */
async function press(who: string, lines: Pick[], memberId = MEMBER): Promise<Record<string, any>> {
  const seen = await quote(who, lines, memberId);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  return {
    memberId, key: newKey(), expectedTotalCents: seen.body.quote.totalCents, methodId: seen.body.method?.id,
    lines: seen.body.quote.lines.map((line: any) => ({ itemId: line.itemId, qty: line.qty, said: line.said })),
  };
}

const settings = async (school: string) => (await ask(owner, 'GET', `/v1/settings/${school}`)).body.sections.payments;
const turn = async (who: string, school: string, on: boolean) =>
  ask(who, 'PATCH', `/v1/settings/${school}/payments`, { version: (await settings(school)).version, changes: { appShopOrders: on } });

type Line = Record<string, any>;
const ordersPage = async (who = desk, query = '') => (await ask(who, 'GET', `/v1/pro-shop/desk?locationId=waunakee${query}`)).body as { lines: Line[]; counts: Record<string, number> };
const move = (who: string, ids: string[], status: string, more: Record<string, unknown> = {}) =>
  ask(who, 'POST', '/v1/pro-shop/desk/status', status === 'undo' ? { ids, undo: true } : { ids, status, ...more });
const unfinished = async (who = desk) => (await ask(who, 'GET', '/v1/pro-shop/sales/unfinished')).body.sales as Line[];
const saleStock = (who: string, saleKey: string, action: string) => ask(who, 'POST', '/v1/pro-shop/sales/stock', { saleKey, action });
const atRegister = async (memberId = MEMBER, who = desk) => (await ask(who, 'GET', `/v1/pro-shop/app-orders?memberId=${memberId}`)).body.lines as Line[];
const today = async (who = desk) => JSON.stringify((await ask(who, 'GET', '/v1/desk/today?locationId=waunakee')).body);
const refundItems = (ref: string, lines: Array<Record<string, unknown>>, expectedCents: number, returnKey = `return-${newKey()}`) =>
  ask(owner, 'POST', `/v1/pro-shop/sales/${ref}/refund`, { returnKey, lines, expectedCents, restock: true, reason: 'Changed their mind', confirm: true });

const calls = () => gateway.moneySent().length;
const charges = () => gateway.moneySent().filter((txn: any) => !txn.refTransId);
const sentBack = () => gateway.moneySent().filter((txn: any) => txn.refTransId);
const count = async (table: string) => Number((await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n);
const shelfQty = async (id: string) => Number((await pool.query(`select qty from pro_shop_location_stock where item_id = $1 and location_id = 'waunakee'`, [id])).rows[0]?.qty ?? 0);
const stock = (id: string, qty: number) => pool.query(
  `insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', $2) on conflict (item_id, location_id) do update set qty = excluded.qty`, [id, qty]);
const ledger = async () => (await pool.query(`select * from manual_payments where entry_type = 'payment' order by recorded_at, line_no`)).rows;
const history = async (id: string) => (await pool.query(`select from_status, to_status, note from pro_shop_desk_events where line_id = $1 order by created_at, id`, [id])).rows.map(row => [row.from_status, row.to_status, row.note]);
const readyMails = () => gateway.emails.filter(mail => mail.subject === 'Your Pro Shop order is ready');
const receipts = () => gateway.emails.filter(mail => mail.subject !== 'Your Pro Shop order is ready');
/** The payment settled, which is the next morning. Money can go back for one item after that. */
const settle = () => { for (const sent of gateway.transactions.values()) if (sent.status === 'capturedPendingSettlement') sent.status = 'settledSuccessfully'; };
const tax = (cents: number) => Math.round(cents * 0.055);

async function item(sku: string, name: string, priceCents: number): Promise<string> {
  return String((await pool.query(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ($1, $2, 'lvlup', 'Sparring', 'Sample', $3, array['studio_pickup'], '[]'::jsonb, 1, 20) returning id::text as id`, [sku, name, priceCents])).rows[0].id);
}

let GLOVES = '', CHEST = '', BAG = '';
let CARD = '';

before(async () => {
  await openDesk('crm_shop_app_whole_order');
  await pool.query('insert into families (id) values ($1)', [ALDERS]);
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'waunakee', 'Ana', 'Alder', 'active')`, [ANA, ALDERS]);
  const guardian = (await pool.query(`insert into guardians (email, first_name, last_name) values ('alder@example.test', 'Kai', 'Alder') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [ALDERS, guardian]);
  GLOVES = await item('whole-gloves', 'Sparring Gloves', 4000);
  CHEST = await item('whole-chest', 'Chest Guard', 5000);
  BAG = await item('whole-bag', 'Gear Bag', 3000);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  await onePayer();
  for (const table of ['pro_shop_returns', 'shop_app_order_lines', 'shop_app_orders', 'pro_shop_desk_lines', 'pro_shop_sale_stock', 'pro_shop_stock_moves', 'public_rate_events',
    'pro_shop_location_stock', 'sales_tax_settings', 'outbound_message_log', 'transactional_messages', 'school_settings_history']) await pool.query(`delete from ${table}`);
  await pool.query(`update locations set app_shop_orders_on = false`);
  await pool.query(`update merchant_accounts set billing_paused = false, pass_through = true, environment = 'sandbox'`);
  await stock(GLOVES, 3);
  await stock(CHEST, 0);
  await stock(BAG, 3);
  CARD = await saveCard(FAMILY, 'waunakee', '01');
  await saveCard(ALDERS, 'waunakee', '02');
  await allowRefunds();
});

test('every school off: the family, Orders, Sales to finish, the register and Today answer what they answered before', async () => {
  // A register order and a register sale that are there today.
  await pool.query(
    `insert into pro_shop_desk_lines (location_id, item_id, buyer_name, item_name, kind, status, sold_on, qty, request_key, stock_added_qty)
     values ('waunakee', $1, 'Ana Alder', 'Sparring Gloves', 'special', 'received', current_date, 1, 'special-order-0001', 1)`, [GLOVES]);
  await pool.query(
    `insert into pro_shop_sale_stock (sale_key, location_id, buyer_name, method, lines, status, created_at)
     values ('register-sale-0001', 'waunakee', 'Ana Alder', 'none', $1::jsonb, 'open', now() - interval '5 minutes')`, [JSON.stringify([{ itemId: GLOVES, name: 'Sparring Gloves', variant: '', qty: 1 }])]);

  assert.deepEqual((await page(parent)).body, { on: false });
  const body = await press(parent, [[GLOVES]]).catch(err => err);
  assert.ok(body instanceof Error, 'no quote while it is off');
  for (const res of [await quote(parent, [[GLOVES]]), await pay(parent, { memberId: MEMBER, key: newKey(), expectedTotalCents: 4220, methodId: CARD, lines: [{ itemId: GLOVES, qty: 1, said: 'here' }] })]) {
    assert.deepEqual([res.status, res.body.error.code, res.body.error.message],
      [409, 'app_orders_off', 'LVLUP Waunakee is not taking orders in the app right now. Nothing was charged. Show this list at the front desk to order.']);
  }
  assert.deepEqual([calls(), await count('shop_app_orders'), await count('billing_gateway_claims'), await count('manual_payments'), gateway.emails.length], [0, 0, 0, 0, 0]);

  const orders = await ordersPage();
  assert.equal('needs_fulfilling' in orders.counts, false);
  assert.deepEqual(orders.lines.map(line => ['fromApp' in line, 'appOrder' in line]), [[false, false]]);
  assert.equal((await ordersPage(desk, '&status=needs_fulfilling')).lines.length, 1, 'a filter nobody can choose yet shows the list as before');
  assert.deepEqual((await unfinished()).map(sale => 'fromApp' in sale), [false]);
  assert.deepEqual(await atRegister(), []);
  assert.equal((await today()).includes('appOrdersToSetAside'), false);
  const moved = await move(desk, [orders.lines[0].id], 'ready_for_pickup');
  assert.deepEqual([moved.status, 'readyEmailed' in moved.body, gateway.emails.length], [200, false, 0], 'a register order emails nobody');
  assert.equal((await settings('waunakee')).values.appShopOrders, false);
});

test('one order: switch on, two items paid once, set aside, ready, handed over, and one item refunded each way', async () => {
  // The owner turns on one school. Nobody else can.
  assert.equal((await turn(manager, 'waunakee', true)).status, 403);
  const on = await turn(owner, 'waunakee', true);
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.deepEqual((await pool.query(`select id from locations where app_shop_orders_on order by id`)).rows, [{ id: 'waunakee' }]);

  // The Shop page: who can be ordered for, and what the school has.
  const shop = await page(parent);
  assert.deepEqual([shop.body.on, shop.body.children, shop.body.orders, shop.body.checking],
    [true, [{ id: MEMBER, firstName: 'Riley', schoolId: 'waunakee', schoolName: 'LVLUP Waunakee' }], [], []]);
  const lists = shop.body.shelf[0];
  assert.deepEqual([lists.schoolId, lists.here.includes(GLOVES), lists.order.includes(CHEST), lists.here.includes(CHEST)], ['waunakee', true, true, false]);

  // The review: every item, the tax on the sum, the exact total, and the card.
  const seen = await quote(parent, [[GLOVES], [CHEST]]);
  const total = 9000 + tax(9000);
  assert.deepEqual(seen.body.quote, {
    lines: [
      { itemId: GLOVES, name: 'Sparring Gloves', variant: '', qty: 1, unitCents: 4000, lineCents: 4000, said: 'here', sayText: 'In stock. Ready in 1 to 2 days.' },
      { itemId: CHEST, name: 'Chest Guard', variant: '', qty: 1, unitCents: 5000, lineCents: 5000, said: 'order', sayText: 'Not at LVLUP Waunakee right now. We order it for you. About 1 to 2 weeks.' },
    ],
    subtotalCents: 9000, taxCents: tax(9000), taxRateMilli: 5500, totalCents: total,
  });
  assert.deepEqual([seen.body.payOnline, seen.body.method, seen.body.problem, seen.body.charged], [true, { id: CARD, label: 'Visa ending 1111', methodType: 'card' }, null, false]);
  assert.deepEqual([calls(), await count('shop_app_orders'), await count('billing_gateway_claims')], [0, 0, 0], 'a quote writes nothing');

  // Pay. One charge for items plus tax, with no fee, to the default saved card.
  const body = await press(parent, [[GLOVES], [CHEST]]);
  const paid = await pay(parent, body);
  assert.deepEqual([paid.status, paid.body.status, paid.body.charged, paid.body.receiptEmail], [200, 'paid', true, 'sent'], JSON.stringify(paid.body));
  const number = paid.body.order.number;
  assert.deepEqual([paid.body.order.totalCents, paid.body.order.methodLabel, paid.body.order.schoolName, paid.body.order.firstName], [total, 'Visa ending 1111', 'LVLUP Waunakee', 'Riley']);
  assert.deepEqual(charges().map((txn: any) => [txn.amount, txn.profile.paymentProfile.paymentProfileId]), [[(total / 100).toFixed(2), '810000001']]);
  const rows = await ledger();
  const ref = String(rows[0].payment_ref);
  assert.deepEqual(rows.map(row => [row.line_no, row.description, row.amount_cents, row.fee_cents, row.kind, row.note, row.claim_key]), [
    [1, 'Sparring Gloves', 4000, 0, 'retail', 'Ordered in the app by the family', `app:${body.key}`],
    [2, 'Chest Guard', 5000, 0, 'retail', 'Ordered in the app by the family', `app:${body.key}`],
  ]);
  assert.equal(rows.reduce((sum, row) => sum + Number(row.total_cents), 0), total);
  // One receipt, with where to pick it up.
  assert.equal(receipts().length, 1);
  assert.deepEqual([receipts()[0].to].flat(), ['parent@example.test']);
  assert.match(receipts()[0].text, /Pick up at LVLUP Waunakee\. The Shop page in your app says when it is ready\./);
  assert.doesNotMatch(receipts()[0].text, /fee/i);

  // Staff see both on Orders. The glove is to set aside and still in the count. The chest guard has to be ordered.
  const first = await ordersPage();
  const [glove, chest] = ['Sparring Gloves', 'Chest Guard'].map(name => first.lines.find(line => line.itemName === name)!);
  assert.deepEqual([glove.status, glove.fromApp, glove.buyerName, glove.note, glove.stockAddedQty, glove.appOrder],
    ['received', true, 'Riley Sample', 'Paid in the app. Set it aside for pickup.', 1, { number, leftCents: total, paymentRef: ref, lineNo: 1, canRefund: false }]);
  assert.deepEqual([chest.status, chest.fromApp, chest.note, chest.stockAddedQty, chest.appOrder.lineNo], ['needs_ordering', true, 'Paid in the app. Not at this school.', 0, 2]);
  assert.deepEqual([first.counts.needs_fulfilling, (await ordersPage(desk, '&status=needs_fulfilling')).lines.map(line => line.id)], [1, [glove.id]]);
  assert.deepEqual([await shelfQty(GLOVES), await freeAt(pool as any, GLOVES, 'waunakee')], [3, 2], 'the count did not move, and the piece is held');
  assert.equal((await today()).includes('"appOrdersToSetAside":1'), true);
  assert.deepEqual(await atRegister(), [
    { number, name: 'Sparring Gloves', variant: '', qty: 1, status: 'received', orderedOn: paid.body.order.orderedOn },
    { number, name: 'Chest Guard', variant: '', qty: 1, status: 'needs_ordering', orderedOn: paid.body.order.orderedOn },
  ]);
  assert.deepEqual(await unfinished(), [], 'paid and on Orders: nothing is left to finish');
  const words = async () => (await page(parent)).body.orders[0].lines.map((line: any) => [line.name, line.status, line.statusText]);
  assert.deepEqual(await words(), [['Sparring Gloves', 'received', 'Paid. We are getting it ready.'], ['Chest Guard', 'needs_ordering', 'Paid. We have to order this one.']]);

  // Ready for pickup: one email, to the parent who paid. The count still does not move.
  const ready = await move(desk, [glove.id], 'ready_for_pickup');
  assert.deepEqual([ready.status, ready.body.readyEmailed, readyMails().length], [200, 1, 1], JSON.stringify(ready.body));
  assert.deepEqual([readyMails()[0].to].flat(), ['parent@example.test']);
  assert.equal(readyMails()[0].text, 'Riley\'s order is ready at LVLUP Waunakee. Ask for it at the front desk.\n\nSparring Gloves\n\nStill on its way: Chest Guard. We will write again.');
  // A second press, and an undo and redo, do not write again.
  assert.equal((await move(desk, [glove.id], 'ready_for_pickup')).status, 200);
  assert.equal((await move(desk, [glove.id], 'undo')).status, 200);
  const redo = await move(desk, [glove.id], 'ready_for_pickup');
  assert.deepEqual([redo.body.readyEmailed, readyMails().length, await shelfQty(GLOVES)], [0, 1, 3]);
  assert.equal((await today()).includes('appOrdersToSetAside'), false, 'nothing is left to set aside');
  assert.deepEqual((await words())[0], ['Sparring Gloves', 'ready_for_pickup', 'Ready. Pick it up at LVLUP Waunakee.']);

  // The chest guard is ordered and arrives. It gets its own email when it is ready.
  assert.equal((await move(desk, [chest.id], 'ordered')).status, 200);
  assert.deepEqual((await words())[1], ['Chest Guard', 'ordered', 'Ordered. It is on its way to the school.']);
  assert.equal((await move(desk, [chest.id], 'received')).status, 200);
  assert.equal(await shelfQty(CHEST), 1, 'what arrived is on the shelf, held for the family');
  const second = await move(desk, [chest.id], 'ready_for_pickup');
  assert.deepEqual([second.body.readyEmailed, readyMails().length], [1, 2]);
  assert.equal(readyMails()[1].text, 'Riley\'s order is ready at LVLUP Waunakee. Ask for it at the front desk.\n\nChest Guard');

  // The hand-over takes the glove off the count, once.
  assert.equal((await move(desk, [glove.id], 'picked_up')).status, 200);
  assert.equal(await shelfQty(GLOVES), 2);
  await move(desk, [glove.id], 'picked_up');
  assert.equal(await shelfQty(GLOVES), 2, 'a second press takes nothing more');
  assert.equal((await move(desk, [glove.id], 'undo')).status, 200);
  assert.equal(await shelfQty(GLOVES), 3);
  assert.equal((await move(desk, [glove.id], 'picked_up')).status, 200);
  assert.deepEqual([await shelfQty(GLOVES), await freeAt(pool as any, GLOVES, 'waunakee')], [2, 2]);
  assert.deepEqual((await words())[0], ['Sparring Gloves', 'picked_up', 'Picked up.']);
  assert.deepEqual((await atRegister()).map(line => line.name), ['Chest Guard'], 'the register only names what still waits');

  // A plain cancel of the paid chest guard is refused: the money has to be answered first.
  const plain = await move(desk, [chest.id], 'canceled');
  assert.deepEqual([plain.status, plain.body.error.code, plain.body.error.message], [409, 'refund_or_say_no', 'Choose what happens to the money first. Nothing was changed.']);

  // Refund the chest guard and keep the pickup. The question comes first.
  settle();
  const chestCents = Number(rows[1].total_cents);
  const unasked = await refundItems(ref, [{ from: '2', qty: 1 }], chestCents);
  assert.deepEqual([unasked.status, unasked.body.error.code, unasked.body.error.message, sentBack().length], [400, 'ask_order', 'Choose what happens to the pickup first. Nothing was given back.', 0]);
  const returnKey = `return-${newKey()}`;
  const kept = await refundItems(ref, [{ from: '2', qty: 1, order: 'keep' }], chestCents, returnKey);
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  await refundItems(ref, [{ from: '2', qty: 1, order: 'keep' }], chestCents, returnKey);
  assert.deepEqual(sentBack().map((txn: any) => txn.amount), [(chestCents / 100).toFixed(2)], 'one refund, also when the answer is asked for twice');
  assert.deepEqual((await history(chest.id)).pop(), ['ready_for_pickup', 'ready_for_pickup', 'Refunded. The family still picks it up.']);
  assert.deepEqual([(await ordersPage()).lines.find(line => line.id === chest.id)!.status, await shelfQty(CHEST)], ['ready_for_pickup', 1]);
  assert.deepEqual((await words())[1], ['Chest Guard', 'refunded', 'Refunded.']);
  const kinds = (await ask(owner, 'GET', `/v1/pro-shop/sales/${ref}`)).body.sale.returns.map((row: any) => [row.items, row.keptPickup, row.offOrders, row.restock]);
  assert.deepEqual(kinds, [['Chest Guard', true, false, false]], 'the sale says the family still picks it up');
  // The family still gets it, and the hand-over takes it off the count once.
  assert.equal((await move(desk, [chest.id], 'picked_up')).status, 200);
  assert.equal(await shelfQty(CHEST), 0);
  assert.equal(charges().length, 1, 'one charge in all of this');
});

test('a refund that cancels the pickup: the piece stays on the shelf to sell, and the family reads canceled and refunded', async () => {
  await turn(owner, 'waunakee', true);
  const body = await press(parent, [[BAG], [GLOVES]]);
  assert.equal((await pay(parent, body)).body.status, 'paid');
  const rows = await ledger();
  const ref = String(rows[0].payment_ref);
  const bagLine = (await ordersPage()).lines.find(line => line.itemName === 'Gear Bag')!;
  assert.deepEqual([await shelfQty(BAG), await freeAt(pool as any, BAG, 'waunakee')], [3, 2]);
  settle();

  // The Billing refund window lists both pieces that still wait, in bag order.
  const waiting = (await ask(manager, 'GET', `/v1/billing/payments/${ref}/bookings`)).body.bookings;
  assert.deepEqual(waiting.map((one: any) => [one.kind, one.name, one.what, one.onShelf, one.mayCancel, one.partCents]),
    [['shop', 'Riley Sample', 'Gear Bag', true, true, Number(rows[0].total_cents)], ['shop', 'Riley Sample', 'Sparring Gloves', true, true, Number(rows[1].total_cents)]]);

  const gone = await refundItems(ref, [{ from: '1', qty: 1, order: 'cancel' }], Number(rows[0].total_cents));
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.deepEqual([(await ordersPage()).lines.find(line => line.id === bagLine.id)!.status, await shelfQty(BAG), await freeAt(pool as any, BAG, 'waunakee')], ['canceled', 3, 3],
    'the count never moved, and the piece is free to sell again');
  assert.deepEqual((await ask(owner, 'GET', `/v1/pro-shop/sales/${ref}`)).body.sale.returns.map((row: any) => [row.items, 'keptPickup' in row, row.offOrders]), [['Gear Bag', false, true]]);
  assert.deepEqual((await page(parent)).body.orders[0].lines.map((line: any) => [line.name, line.status, line.statusText]),
    [['Gear Bag', 'canceled_refunded', 'Canceled and refunded.'], ['Sparring Gloves', 'received', 'Paid. We are getting it ready.']]);

  // The gloves: money back by amount in the Billing refund window, then the cancel that names that payment.
  const glove = (await ordersPage(manager)).lines.find(line => line.itemName === 'Sparring Gloves')!;
  const other = '00000000-0000-4000-8000-00000000beef';
  for (const more of [{}, { afterRefund: other }]) {
    const no = await move(manager, [glove.id], 'canceled', more);
    assert.deepEqual([no.status, no.body.error.code], [409, 'refund_or_say_no'], 'no answer, or another payment, cancels nothing');
  }
  const back = await ask(manager, 'POST', `/v1/billing/payments/${ref}/refund`, { amountCents: Number(rows[1].total_cents), reason: 'Changed their mind', idempotencyKey: `amount-${newKey()}`, confirm: true });
  assert.equal(back.body.refunded, true, JSON.stringify(back.body));
  assert.equal((await move(manager, [glove.id], 'canceled', { afterRefund: ref, note: 'Refunded' })).status, 200);
  assert.deepEqual([await shelfQty(GLOVES), await freeAt(pool as any, GLOVES, 'waunakee')], [3, 3]);
  assert.deepEqual((await page(parent)).body.orders[0].lines.map((line: any) => line.statusText), ['Canceled and refunded.', 'Canceled and refunded.']);
  assert.deepEqual([charges().length, sentBack().length, (await ask(manager, 'GET', `/v1/billing/payments/${ref}/bookings`)).body.bookings], [1, 2, []]);
});

test('held pieces: Needs ordering lowers the count, and a cancel with no refund by a manager leaves it', async () => {
  await turn(owner, 'waunakee', true);
  assert.equal((await pay(parent, await press(parent, [[GLOVES], [BAG]]))).body.status, 'paid');
  const lines = (await ordersPage()).lines;
  const [glove, bag] = ['Sparring Gloves', 'Gear Bag'].map(name => lines.find(line => line.itemName === name)!);

  // Not on the shelf after all: the count was one too high.
  assert.equal((await move(desk, [glove.id], 'needs_ordering')).status, 200);
  assert.deepEqual([await shelfQty(GLOVES), (await page(parent)).body.orders[0].lines[0].statusText], [2, 'Paid. We have to order this one.']);

  // Cancel with no refund: not the front desk, not without a reason, and never in a bulk move.
  const noDesk = await move(desk, [bag.id], 'canceled', { noRefund: true, note: 'The family asked us to keep the money as a gift' });
  assert.deepEqual([noDesk.status, noDesk.body.error.message], [403, 'Only an owner or a manager can cancel a paid order. Ask one of them.']);
  const noWhy = await move(manager, [bag.id], 'canceled', { noRefund: true });
  assert.deepEqual([noWhy.status, noWhy.body.error.code, noWhy.body.error.message], [400, 'reason_required', 'Say why there is no refund.']);
  const bulk = await move(manager, [bag.id, glove.id], 'canceled');
  assert.deepEqual([bulk.status, bulk.body.error.code], [409, 'refund_or_say_no']);
  assert.deepEqual((await ordersPage()).lines.map(line => line.status).sort(), ['needs_ordering', 'received'], 'nothing moved');
  const done = await move(manager, [bag.id], 'canceled', { noRefund: true, note: 'The family asked us to keep the money as a gift' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([(await history(bag.id)).pop(), await shelfQty(BAG), await freeAt(pool as any, BAG, 'waunakee')],
    [['received', 'canceled', 'The family asked us to keep the money as a gift'], 3, 3]);
  assert.equal((await page(parent)).body.orders[0].lines[1].statusText, 'Canceled.');
  assert.equal(sentBack().length, 0);
});

test('the same order pressed twice, from two phones, and by the other parent is charged once', async () => {
  await turn(owner, 'waunakee', true);
  const other = (await pool.query(`insert into guardians (email, first_name, last_name) values ('lee@example.test', 'Lee', 'Sample') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [FAMILY, other]);
  const phone = await press(parent, [[GLOVES], [CHEST]]);
  const secondPhone = { ...phone, key: newKey() };
  const otherParent = await press(lee, [[GLOVES], [CHEST]]);

  // All at the same moment: the button pressed twice, a second phone, and the other parent.
  gateway.slowMs = 300;
  let answers: Res[];
  try { answers = await Promise.all([pay(parent, phone), pay(parent, phone), pay(parent, secondPhone), pay(lee, otherParent)]); }
  finally { gateway.slowMs = 0; }
  assert.deepEqual([charges().length, await count('shop_app_orders'), await count('billing_gateway_claims')], [1, 1, 1], JSON.stringify(answers.map(res => res.body)));
  assert.equal(answers.filter(res => res.body.status === 'paid').length >= 1, true);
  for (const res of answers) {
    // Paid, being checked while the first press is still at the bank, or told it is already there. Never a second charge.
    assert.ok(['paid', 'checking'].includes(res.body.status) || ['still_checking', 'already_ordered'].includes(res.body.error?.code), JSON.stringify(res.body));
  }

  // Whichever press got there first is the order. Afterwards its key answers what happened, and every other key is asked first.
  const presses: Array<[string, Record<string, any>]> = [[parent, phone], [parent, secondPhone], [lee, otherParent]];
  const wonKey = String((await pool.query(`select sale_key from shop_app_orders`)).rows[0].sale_key).slice(4);
  const won = presses.find(([, sent]) => sent.key === wonKey)!;
  const again = await pay(won[0], won[1]);
  assert.deepEqual([again.status, again.body.status, again.body.order.number], [200, 'paid', (await byKey(won[0], wonKey)).body.order.number]);
  for (const [who, sent] of [...presses.filter(one => one !== won), [lee, { ...otherParent, key: newKey() }] as [string, Record<string, any>]]) {
    const res = await pay(who, sent);
    assert.deepEqual([res.status, res.body.error.code], [409, 'already_ordered'], JSON.stringify(res.body));
    assert.match(res.body.error.message, /^You already ordered this today: Sparring Gloves, Chest Guard for Riley\. It was charged once\. Nothing new was charged\. Order it again\?$/);
  }
  assert.deepEqual([charges().length, await count('manual_payments'), receipts().length], [1, 2, 1], 'one charge, one payment of two lines, one receipt');
  // One set of Orders lines, and the glove is held once.
  assert.deepEqual((await ordersPage()).lines.map(line => [line.itemName, line.status]).sort(), [['Chest Guard', 'needs_ordering'], ['Sparring Gloves', 'received']]);
  assert.deepEqual([await shelfQty(GLOVES), await freeAt(pool as any, GLOVES, 'waunakee')], [3, 2]);
  assert.equal((await page(lee)).body.orders.length, 1, 'one purse: both parents see the one order');

  // Yes, order again: one more tap, and then it is a second order on purpose.
  const yes = await pay(lee, { ...otherParent, key: newKey(), confirmRepeat: true });
  assert.deepEqual([yes.status, yes.body.status, charges().length], [200, 'paid', 2]);
});

test('two parents who each pay their part: the other parent is sent to the front desk and learns nothing', async () => {
  await turn(owner, 'waunakee', true);
  await pool.query(`delete from payment_profiles where family_id = $1`, [FAMILY]);
  const { jordanCard, leeCard } = await twoPayers();
  const mine = await press(parent, [[GLOVES]]);
  assert.equal(mine.methodId, jordanCard);
  assert.equal((await pay(parent, mine)).body.status, 'paid');
  const look = await quote(lee, [[GLOVES]]);
  assert.deepEqual([look.body.payOnline, look.body.problem, look.body.method], [false, { code: 'ask_front_desk', message: 'This cannot be ordered here right now. Please ask at the front desk. Nothing was charged.' }, { id: leeCard, label: 'Visa ending 4422', methodType: 'card' }]);
  const tried = await pay(lee, { memberId: MEMBER, key: newKey(), expectedTotalCents: look.body.quote.totalCents, methodId: leeCard, confirmRepeat: true, lines: [{ itemId: GLOVES, qty: 1, said: 'here' }] });
  assert.deepEqual([tried.status, tried.body.error, charges().length], [409, { code: 'ask_front_desk', message: 'This cannot be ordered here right now. Please ask at the front desk. Nothing was charged.' }, 1]);
  assert.doesNotMatch(JSON.stringify([look.body, tried.body]), /4411|Jordan|Sparring Gloves for/);
  assert.deepEqual([(await page(lee)).body.orders, (await page(lee)).body.checking, (await byKey(lee, mine.key)).status], [[], [], 404]);
  // The ready email goes to the parent who paid, and only to that one.
  const glove = (await ordersPage()).lines[0];
  assert.equal((await move(desk, [glove.id], 'ready_for_pickup')).body.readyEmailed, 1);
  assert.deepEqual(gateway.emails.flatMap(mail => mail.to), ['parent@example.test', 'parent@example.test']);
});

test('an answer that is lost: being checked everywhere, held on the shelf, and settled by staff either way', async () => {
  await turn(owner, 'waunakee', true);
  await stock(GLOVES, 1);
  gateway.answer = 'drop';
  const lost = await press(parent, [[GLOVES]]);
  const first = await pay(parent, lost);
  gateway.answer = 'approve';
  const saleKey = `app:${lost.key}`;
  assert.deepEqual([first.status, first.body.status, first.body.charged, first.body.message], [202, 'checking', false, 'Your payment is being checked. Do not pay again. The school will find out if it went through.']);
  // Nothing retries. The same press, the look-up and the list all say being checked.
  assert.deepEqual([(await pay(parent, lost)).status, (await byKey(parent, lost.key)).status, (await page(parent)).body.checking.length, (await page(parent)).body.orders.length, calls()], [202, 202, 1, 0, 1]);
  // The last glove is held while nobody knows, for this family and for the next one.
  assert.equal(await freeAt(pool as any, GLOVES, 'waunakee'), 0);
  assert.deepEqual((await quote(alder, [[GLOVES]], ANA)).body.quote.lines.map((line: any) => line.said), ['order']);
  const stopped = await pay(parent, { ...lost, key: newKey() });
  assert.deepEqual([stopped.status, stopped.body.error.code, calls()], [409, 'still_checking', 1]);
  assert.deepEqual([receipts().length, (await ordersPage()).lines.length, await count('manual_payments')], [0, 0, 0]);

  // Staff find it under Sales to finish, with the invoice number to look up.
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 minutes'`);
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);
  const [open] = await unfinished();
  assert.deepEqual([open.saleKey, open.fromApp, open.paid, open.buyerName, /^app[a-z0-9]{1,16}$/.test(open.checkInvoice)], [saleKey, true, false, 'Riley Sample', true]);

  // Nobody can put it on Orders before anybody knows: it would read "Paid in the app". The family still reads being checked and cannot pay again.
  const early = await saleStock(desk, saleKey, 'finish');
  assert.deepEqual([early.status, early.body.error.code, early.body.error.message],
    [409, 'charge_unclear', 'Nobody knows yet if this card was charged. Look it up under Billing, Charges to check first. Nothing was changed.']);
  assert.deepEqual([(await ordersPage()).lines.length, (await byKey(parent, lost.key)).status, (await page(parent)).body.checking.length], [0, 202, 1]);
  assert.equal((await pay(parent, { ...lost, key: newKey() })).body.error.code, 'still_checking');
  assert.equal(calls(), 1);

  // It did go through. Staff record it: the payment is saved once and the order is paid. No card is touched.
  const charged = await ask(manager, 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent(saleKey), { outcome: 'charged', transactionId: '40061000099' });
  assert.deepEqual(charged.body, { settled: true, charged: true, recorded: true });
  // Now it is known to be paid, and the desk can put it on Orders.
  assert.equal((await saleStock(desk, saleKey, 'finish')).status, 200);
  assert.deepEqual([(await byKey(parent, lost.key)).body.status, (await page(parent)).body.orders[0].lines[0].statusText, await count('manual_payments'), calls()], ['paid', 'Paid. We are getting it ready.', 1, 1]);
  assert.deepEqual([(await ordersPage()).lines.map(line => [line.status, line.appOrder.leftCents]), await shelfQty(GLOVES), await freeAt(pool as any, GLOVES, 'waunakee')], [[['received', 4220]], 1, 0]);
  // The receipt is the morning job's, once.
  await pool.query(`update manual_payments set recorded_at = now() - interval '20 minutes'`);
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '20 minutes'`);
  const deps = followUpDepsFromEnv(ENV as any, pool as any);
  assert.deepEqual([await sendLateSaleReceipts(pool as any, deps), await sendLateSaleReceipts(pool as any, deps), receipts().length], [{ found: 1, sent: 1 }, { found: 0, sent: 0 }, 1]);
  assert.match(receipts()[0].text, /Pick up at LVLUP Waunakee/);
});

test('a lost answer that staff find was not charged frees the piece, and one they removed and then found comes back on Orders', async () => {
  await turn(owner, 'waunakee', true);
  await stock(GLOVES, 1);
  gateway.answer = 'drop';
  const none = await press(parent, [[GLOVES]]);
  assert.equal((await pay(parent, none)).status, 202);
  const removed = await press(alder, [[BAG]], ANA);
  assert.equal((await pay(alder, removed)).status, 202);
  gateway.answer = 'approve';
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);

  // Not charged: the family reads so, the glove is free again, and a new order goes through.
  const no = await ask(manager, 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent(`app:${none.key}`), { outcome: 'not_charged' });
  assert.deepEqual(no.body, { settled: true, charged: false, recorded: false });
  const gone = await byKey(parent, none.key);
  assert.deepEqual([gone.status, gone.body.status, gone.body.charged, gone.body.error.message],
    [402, 'declined', false, 'Visa ending 1111 was not charged. Nothing was ordered. Update your card on the Payments page, or pay at the front desk.']);
  assert.deepEqual([(await page(parent)).body.checking, await freeAt(pool as any, GLOVES, 'waunakee')], [[], 1]);
  assert.equal((await pay(parent, await press(parent, [[GLOVES]]))).body.status, 'paid');

  // A manager took the other one off Sales to finish, which says "not charged". An unclear one can go, and the front desk cannot say so.
  const saleKey = `app:${removed.key}`;
  assert.equal((await saleStock(desk, saleKey, 'drop')).status, 403);
  assert.equal((await byKey(alder, removed.key)).status, 202);
  assert.equal((await saleStock(manager, saleKey, 'drop')).status, 200);
  assert.deepEqual([(await byKey(alder, removed.key)).body.status, await freeAt(pool as any, BAG, 'waunakee')], ['declined', 3]);
  // Then somebody finds the charge. The sale is open again, the daily job puts it on Orders, and it cannot be removed any more.
  assert.equal((await ask(owner, 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent(saleKey), { outcome: 'charged', transactionId: '40061000098' })).body.recorded, true);
  assert.deepEqual([(await byKey(alder, removed.key)).body.status, await freeAt(pool as any, BAG, 'waunakee')], ['paid', 2]);
  const refused = await saleStock(desk, saleKey, 'drop');
  assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.message], [409, 'paid_in_app', 'This was paid in the app. Press Update stock, or refund it on Sales.']);
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 hours' where sale_key = $1`, [saleKey]);
  assert.deepEqual(await finishPaidSales(pool as any), { found: 1, finished: 1 });
  const line = (await ordersPage()).lines.find(one => one.itemName === 'Gear Bag')!;
  assert.deepEqual([line.status, line.buyerName, line.fromApp, await shelfQty(BAG)], ['received', 'Ana Alder', true, 3]);
  assert.equal(charges().length, 3, 'three presses of Pay were sent to the card, one each, and nothing was sent again');
});

test('the shelf rule is one rule: the quote, the claim and the Orders step read the same number', async () => {
  await turn(owner, 'waunakee', true);
  await stock(GLOVES, 2);
  const same = async () => {
    const [one, all] = [await freeAt(pool as any, GLOVES, 'waunakee'), (await shelfAt(pool as any, 'waunakee', [GLOVES])).get(GLOVES)!.free];
    assert.equal(one, all);
    return one;
  };
  assert.equal(await same(), 2);
  // A special order that arrived holds one. An app order holds the other.
  await pool.query(
    `insert into pro_shop_desk_lines (location_id, item_id, buyer_name, item_name, kind, status, sold_on, qty, request_key, stock_added_qty)
     values ('waunakee', $1, 'Ana Alder', 'Sparring Gloves', 'special', 'received', current_date, 1, 'special-order-0002', 1)`, [GLOVES]);
  assert.equal(await same(), 1);
  assert.equal((await pay(parent, await press(parent, [[GLOVES]]))).body.status, 'paid');
  assert.equal(await same(), 0);
  // The next family reads "we order it", pays, and its line starts in Needs ordering. Nothing is promised twice.
  const next = await press(alder, [[GLOVES]], ANA);
  assert.deepEqual(next.lines.map((line: any) => line.said), ['order']);
  assert.equal((await pay(alder, next)).body.status, 'paid');
  assert.deepEqual((await ordersPage()).lines.filter(line => line.fromApp).map(line => [line.buyerName, line.status, line.note]).sort(),
    [['Ana Alder', 'needs_ordering', 'Paid in the app. Not at this school.'], ['Riley Sample', 'received', 'Paid in the app. Set it aside for pickup.']]);
  assert.deepEqual([await shelfQty(GLOVES), await same()], [2, 0]);
});
