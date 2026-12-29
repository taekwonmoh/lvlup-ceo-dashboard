/**
 * Orders a family paid in the members app, on the staff side: where each piece starts on Orders,
 * what holds a piece on the shelf, when the count moves, the cancel that has to say what happens to
 * the money, the sale that cannot be removed, and the email that the order is ready.
 *
 * The orders are written straight into a local test database, as the family's pay route will write
 * them. Invented people only. The card gateway and the mail service are the stand-ins of money-desk.ts.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import { followUpDepsFromEnv } from '../src/payment-followup.ts';
import { freeAt, handleDesk, insertDeskLine } from '../src/pos-fulfillment.ts';
import type { SqlPool } from '../src/query.ts';
import { finishPaidSale, finishPaidSales } from '../src/shop-sales.ts';
import { READY_SUBJECT, readyEmailText } from '../src/shop-ready-email.ts';
import { allowRefunds, call, clearMoney, closeDesk, desk, ENV, FAMILY, gateway, manager, MEMBER, openDesk, owner, paidByCard, pool, TODAY } from './money-desk.ts';

const db = () => pool as unknown as SqlPool;

let made = 0;
/** A catalog item at $20.00. `stock` null and no school: an item nobody counts. */
async function item(stock: number | null, schools: Record<string, number> = {}, over: { name?: string; category?: string } = {}): Promise<string> {
  made += 1;
  const row = (await pool.query(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ($1, $2, 'lvlup', $3, 'Sample', 2000, array['studio_pickup'], '[]'::jsonb, $4, $5) returning id`,
    ['app-item-' + made, over.name || 'Sparring Gloves', over.category || 'Gear', made, stock],
  )).rows[0];
  for (const [school, qty] of Object.entries(schools)) {
    await pool.query(`insert into pro_shop_location_stock (item_id, location_id, qty) values ($1,$2,$3)`, [row.id, school, qty]);
  }
  return row.id as string;
}
const shelf = async (id: string, school = 'waunakee'): Promise<number | null> =>
  (await pool.query(`select qty from pro_shop_location_stock where item_id = $1 and location_id = $2`, [id, school])).rows[0]?.qty ?? null;

type Bag = { itemId: string; name?: string; variant?: string; qty?: number; said?: 'here' | 'check' | 'order' };
type Made = { key: string; number: number; ref: string | null; total: number };
let orders = 0;
/**
 * One order from the app, the way the pay route leaves it: the card claim, the open sale, the order
 * and its lines with what they hold, and the payment in the ledger. `finish` runs the stock step.
 */
async function appOrder(bag: Bag[], over: { claim?: 'approved' | 'pending' | 'declined' | 'unconfirmed'; ledger?: boolean; finish?: boolean; payer?: string | null; member?: string | null } = {}): Promise<Made> {
  orders += 1;
  const key = 'app:' + String(orders).padStart(4, '0') + 'abcdef0123456789abcdef0123456789';
  const claim = over.claim || 'approved';
  const lines = bag.map(line => ({ itemId: line.itemId, name: line.name || 'Sparring Gloves', variant: line.variant ?? 'M', qty: line.qty || 1, said: line.said || 'here' }));
  const subtotal = lines.reduce((sum, line) => sum + line.qty * 2000, 0);
  const tax = Math.round(subtotal * 0.055);
  await pool.query(
    `insert into billing_gateway_claims (idempotency_key, kind, location_id, amount_cents, invoice_number, status, attempt_count, staff_reason)
     values ($1, 'charge', 'waunakee', $2, $3, $4, 1, $5)`,
    [key, subtotal + tax, 'app' + key.slice(-16), claim === 'unconfirmed' ? 'declined' : claim, claim === 'unconfirmed' ? 'unconfirmed' : null]);
  await pool.query(
    `insert into pro_shop_sale_stock (sale_key, location_id, buyer_name, method, lines, status, created_at)
     values ($1, 'waunakee', 'Riley Sample', 'card', $2::jsonb, $3, now() - interval '2 hours')`,
    [key, JSON.stringify(lines.map(({ itemId, name, variant, qty }) => ({ itemId, name, variant, qty }))), claim === 'declined' ? 'dropped' : 'open']);
  const number = Number((await pool.query(
    `insert into shop_app_orders (sale_key, location_id, member_id, family_id, payer_guardian_id, lines_hash, subtotal_cents, tax_cents, tax_rate_milli, total_cents)
     values ($1, 'waunakee', $2, $3, $4, $5, $6, $7, 5500, $8) returning order_no`,
    [key, over.member === undefined ? MEMBER : over.member, FAMILY, over.payer ?? null, 'a'.repeat(64), subtotal, tax, subtotal + tax])).rows[0].order_no);
  for (const [index, line] of lines.entries()) {
    await pool.query(
      `insert into shop_app_order_lines (sale_key, line_no, member_id, item_id, item_name, variant, qty, unit_cents, said, hold_qty)
       values ($1, $2, $3, $4, $5, $6, $7, 2000, $8, $9)`,
      [key, index, MEMBER, line.itemId, line.name, line.variant, line.qty, line.said, line.said === 'order' ? 0 : line.qty]);
  }
  let ref: string | null = null;
  if (over.ledger ?? claim === 'approved') {
    ref = (await paidByCard({
      claimKey: key, invoiceNumber: 'app' + key.slice(-16), payerGuardianId: over.payer ?? null,
      lines: lines.map(line => ({ category: 'retail', description: `${line.name} · ${line.variant}`, amountCents: line.qty * 2000, taxCents: Math.round(line.qty * 2000 * 0.055), refId: line.itemId })),
    } as any)).ref;
  }
  if (over.finish) assert.equal(await finishPaidSale(db(), key, null), true);
  return { key, number, ref, total: subtotal + tax };
}

type Line = Record<string, any>;
/** The Orders lines of one app order, in bag order. */
async function linesOf(order: Made, who = desk): Promise<Line[]> {
  const all = (await call(who, 'GET', '/v1/pro-shop/desk?locationId=waunakee')).body.lines as Line[];
  return all.filter(line => line.appOrder?.number === order.number).sort((a, b) => a.itemName.localeCompare(b.itemName));
}
const move = (who: string, ids: string[], status: string, more: Record<string, unknown> = {}) =>
  call(who, 'POST', '/v1/pro-shop/desk/status', status === 'undo' ? { ids, undo: true } : { ids, status, ...more });
const history = async (id: string) => (await pool.query(
  `select from_status, to_status, note from pro_shop_desk_events where line_id = $1 order by created_at, id`, [id])).rows.map(row => [row.from_status, row.to_status, row.note]);

const staffActor: Actor = { role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999, platformRole: 'front_desk' } as Actor;
/** The status route with the Worker's own mail service, which is how the ready email goes out. */
const moveWithMail = (ids: string[], body: Record<string, unknown>, env: Record<string, string> = ENV) => handleDesk({
  method: 'POST', parts: ['v1', 'pro-shop', 'desk', 'status'], search: new URLSearchParams(), actor: staffActor, body: { ids, ...body },
  pool: db(), followUp: followUpDepsFromEnv(env, pool as any),
}) as Promise<{ status: number; body: any }>;

before(async () => { await openDesk('crm_shop_app_desk_test'); });
after(async () => { await closeDesk(); });
beforeEach(async () => {
  await clearMoney();
  for (const table of ['pro_shop_desk_events', 'pro_shop_desk_lines', 'shop_app_order_lines', 'shop_app_orders', 'pro_shop_sale_stock', 'outbound_message_log']) await pool.query(`delete from ${table}`);
});

test('a new Orders line starts in Needs ordering unless the caller says where, and holds nothing by itself', async () => {
  const id = await item(3, { waunakee: 3 });
  const base = { locationId: 'waunakee', itemId: id, buyerName: 'Riley Sample', itemName: 'Sparring Gloves', variant: 'M', kind: 'sold_short' as const, note: '', soldOn: TODAY, qty: 2 };
  const plain = await insertDeskLine(db(), { ...base, requestKey: 'order-plain-0001' }, null);
  assert.deepEqual([plain.status, plain.stockAddedQty, plain.fromApp], ['needs_ordering', 0, undefined]);
  const held = await insertDeskLine(db(), { ...base, requestKey: 'order-held-00001', status: 'received', stockAddedQty: 2 }, null);
  assert.deepEqual([held.status, held.stockAddedQty, held.stockRemovedQty], ['received', 2, 0]);
  const again = await insertDeskLine(db(), { ...base, requestKey: 'order-held-00001', status: 'ordered', stockAddedQty: 0 }, null);
  assert.deepEqual([again.id, again.status, again.stockAddedQty], [held.id, 'received', 2], 'the same key returns the line already saved');
  assert.equal(await shelf(id), 3, 'saving a line that holds pieces adds nothing to the count');
});

test('what a family can still be promised: the school’s own count, less what is spoken for', async () => {
  const id = await item(10, { waunakee: 3, verona: 4 });
  assert.equal(await freeAt(db(), id, 'waunakee'), 3);
  assert.equal(await freeAt(db(), id, 'verona'), 4);
  assert.equal(await freeAt(db(), id, 'eastmad'), 0, 'three pieces are not at a school yet, and none of them is on this shelf');
  assert.equal(await freeAt(db(), await item(null), 'waunakee'), null, 'an item nobody counts is not sold in the app');
  assert.equal(await freeAt(db(), '00000000-0000-4000-8000-00000000dead', 'waunakee'), null);
  assert.equal(await freeAt(db(), await item(5), 'waunakee'), 0, 'a count for the company and none for the school');

  // A special order that arrived is on the shelf count and is somebody's.
  const special = (await call(desk, 'POST', '/v1/pro-shop/desk', { locationId: 'waunakee', buyerName: 'Avery Alder', itemName: 'Sparring Gloves', itemId: id, qty: 2 })).body.line;
  await move(desk, [special.id], 'received');
  assert.equal(await shelf(id), 5);
  assert.equal(await freeAt(db(), id, 'waunakee'), 3, 'the two that arrived for Avery are not offered');
  await move(desk, [special.id], 'ready_for_pickup');
  assert.equal(await freeAt(db(), id, 'waunakee'), 3);
  await move(desk, [special.id], 'picked_up');
  assert.deepEqual([await shelf(id), await freeAt(db(), id, 'waunakee')], [3, 3]);

  // A payment from the app that is in flight holds its piece. A clear decline does not.
  const waiting = await appOrder([{ itemId: id, qty: 2 }], { claim: 'pending' });
  assert.equal(await freeAt(db(), id, 'waunakee'), 1);
  assert.equal(await freeAt(db(), id, 'waunakee', waiting.key), 3, 'the order’s own hold is left out for itself');
  assert.equal(await freeAt(db(), id, 'verona'), 4, 'another school is not touched');
  const lost = await appOrder([{ itemId: id }], { claim: 'unconfirmed' });
  assert.equal(await freeAt(db(), id, 'waunakee'), 0, 'nobody knows if this one went through, so its piece is held');
  await appOrder([{ itemId: id, qty: 3 }], { claim: 'declined' });
  assert.equal(await freeAt(db(), id, 'waunakee'), 0, 'a declined card holds nothing');
  await pool.query(`update pro_shop_sale_stock set status = 'dropped' where sale_key = $1`, [lost.key]);
  assert.equal(await freeAt(db(), id, 'waunakee'), 1, 'staff said it was not charged');
  await appOrder([{ itemId: id, said: 'order' }], { claim: 'pending' });
  assert.equal(await freeAt(db(), id, 'waunakee'), 1, 'a piece the school has to order holds nothing');
});

test('on the shelf: the line starts in Received, the count waits for Picked up, and undo puts it back', async () => {
  const id = await item(3, { waunakee: 3 });
  const order = await appOrder([{ itemId: id, qty: 2 }], { finish: true });
  const [line] = await linesOf(order);
  assert.deepEqual(
    [line.status, line.qty, line.stockAddedQty, line.note, line.buyerName, line.kind, line.fromApp, line.fromSale],
    ['received', 2, 2, 'Paid in the app. Set it aside for pickup.', 'Riley Sample', 'sold_short', true, true]);
  assert.deepEqual(line.appOrder, { number: order.number, leftCents: 4220, paymentRef: order.ref, lineNo: 1, canRefund: false });
  assert.equal(await shelf(id), 3, 'payment does not move the count');
  assert.equal((await pool.query(`select count(*)::int as n from pro_shop_stock_moves where item_id = $1`, [id])).rows[0].n, 0);
  assert.deepEqual(await history(line.id), [[null, 'received', 'Paid in the app. Set it aside for pickup.']]);
  assert.equal(await freeAt(db(), id, 'waunakee'), 1, 'the two pieces are now held by the Orders line');
  assert.equal((await pool.query(`select status from pro_shop_sale_stock where sale_key = $1`, [order.key])).rows[0].status, 'done');
  assert.equal(await finishPaidSale(db(), order.key, null), false, 'the stock step runs once');
  assert.equal((await linesOf(order)).length, 1);

  assert.equal((await move(desk, [line.id], 'undo')).body.error.code, 'nothing_to_undo', 'a line that started in Received has no earlier step');
  assert.equal((await move(desk, [line.id], 'ready_for_pickup')).status, 200);
  assert.equal(await shelf(id), 3, 'set aside is still on the count');
  const handed = await move(desk, [line.id], 'picked_up');
  assert.deepEqual([handed.body.moved, [...handed.body.short]], [1, []]);
  assert.equal(await shelf(id), 1, 'handed over: the count goes down by the two pieces');
  await move(desk, [line.id], 'picked_up');
  assert.equal(await shelf(id), 1, 'once');
  await move(desk, [line.id], 'undo');
  assert.deepEqual([await shelf(id), (await linesOf(order))[0].status], [3, 'ready_for_pickup'], 'undo of Picked up puts the pieces back');

  // A parent standing at the desk: straight from Received to Picked up.
  const direct = await appOrder([{ itemId: id }], { finish: true });
  await move(desk, [(await linesOf(direct))[0].id], 'picked_up');
  assert.equal(await shelf(id), 2);
});

test('not on the shelf: the whole line is ordered, and the note says what the family read', async () => {
  const none = await item(0, { waunakee: 0 });
  const one = await item(1, { waunakee: 1 }, { name: 'Tee', category: 'Apparel' });
  const uniform = await item(4, { verona: 4 }, { name: 'Uniform', category: 'Uniforms' });
  const order = await appOrder([
    { itemId: none, said: 'order' },
    { itemId: one, name: 'Tee', qty: 2, said: 'here' },
    { itemId: uniform, name: 'Uniform', said: 'check' },
  ], { finish: true });
  const lines = await linesOf(order);
  assert.deepEqual(lines.map(line => [line.itemName, line.status, line.qty, line.stockAddedQty, line.kind, line.note]), [
    ['Sparring Gloves', 'needs_ordering', 1, 0, 'sold_short', 'Paid in the app. Not at this school.'],
    ['Tee', 'needs_ordering', 2, 0, 'sold_short', 'Paid in the app. Not enough left at this school.'],
    ['Uniform', 'needs_ordering', 1, 0, 'uniform', 'Paid in the app. Not enough left at this school.'],
  ], 'a line is wholly on the shelf or wholly ordered, never split');
  assert.deepEqual([await shelf(none), await shelf(one), await shelf(uniform, 'verona')], [0, 1, 4], 'nothing left the shelf');
  assert.equal(await freeAt(db(), one, 'waunakee'), 1, 'the one Tee on the shelf is not held for an order of two');

  const gloves = lines[0];
  await move(desk, [gloves.id], 'ordered');
  await move(desk, [gloves.id], 'received');
  assert.equal(await shelf(none), 1, 'Received adds the piece that came in');
  assert.equal(await freeAt(db(), none, 'waunakee'), 0, 'and it is the family’s');
  await move(desk, [gloves.id], 'ready_for_pickup');
  await move(desk, [gloves.id], 'picked_up');
  assert.equal(await shelf(none), 0, 'Picked up takes it off again');
});

test('a piece that is not on the shelf after all goes to Needs ordering, and Cancel leaves the count alone', async () => {
  const id = await item(2, { waunakee: 2 });
  const order = await appOrder([{ itemId: id }], { finish: true });
  const [line] = await linesOf(order);
  const moved = await move(desk, [line.id], 'needs_ordering');
  assert.equal(moved.status, 200);
  assert.deepEqual([await shelf(id), (await linesOf(order))[0].stockAddedQty], [1, 0], 'the count said one more than the shelf had');

  await allowRefunds();
  const kept = await appOrder([{ itemId: id }], { finish: true });
  const [second] = await linesOf(kept);
  assert.equal(await freeAt(db(), id, 'waunakee'), 0);
  const gone = await move(owner, [second.id], 'canceled', { noRefund: true, note: 'Family asked to turn it into a gift.' });
  assert.equal(gone.status, 200);
  assert.deepEqual([await shelf(id), await freeAt(db(), id, 'waunakee')], [1, 1], 'a canceled piece stays on the shelf to sell');
});

test('the card went through but the last piece went in between: the paid piece still lands on Orders', async () => {
  const id = await item(1, { waunakee: 1 });
  const order = await appOrder([{ itemId: id }]);
  // A walk-in bought the last one at the register before the stock step ran.
  await pool.query(`update pro_shop_location_stock set qty = 0 where item_id = $1`, [id]);
  await pool.query(`update pro_shop_items set stock_qty = 0 where id = $1`, [id]);
  assert.deepEqual(await finishPaidSales(db()), { found: 1, finished: 1 }, 'the daily job finishes a paid app order nobody finished');
  const [line] = await linesOf(order);
  assert.deepEqual([line.status, line.note, line.stockAddedQty], ['needs_ordering', 'Paid in the app. Not enough left at this school.', 0]);
});

test('Orders says which lines came from the app, and a school with none reads what it always did', async () => {
  const id = await item(5, { waunakee: 5 });
  const special = (await call(desk, 'POST', '/v1/pro-shop/desk', { locationId: 'waunakee', buyerName: 'Avery Alder', itemName: 'Bo staff' })).body.line;
  const before = await call(desk, 'GET', '/v1/pro-shop/desk?locationId=waunakee');
  assert.equal('needs_fulfilling' in before.body.counts, false);
  assert.deepEqual(before.body.lines.map((line: Line) => ['fromApp' in line, 'appOrder' in line]), [[false, false]]);
  assert.equal('readyEmailed' in (await move(desk, [special.id], 'ready_for_pickup')).body, false, 'a line that is not from the app answers as before');

  const first = await appOrder([{ itemId: id }, { itemId: await item(0, { waunakee: 0 }), name: 'Tee', said: 'order' }], { finish: true });
  const second = await appOrder([{ itemId: id }], { finish: true });
  const now = await call(desk, 'GET', '/v1/pro-shop/desk?locationId=waunakee');
  assert.equal(now.body.counts.needs_fulfilling, 2, 'the two pieces on the shelf, not the one to order');
  assert.deepEqual([now.body.counts.received, now.body.counts.needs_ordering, now.body.counts.open], [2, 1, 4]);
  const toSetAside = (await call(desk, 'GET', '/v1/pro-shop/desk?locationId=waunakee&status=needs_fulfilling')).body.lines as Line[];
  assert.deepEqual(toSetAside.map(line => line.appOrder.number).sort(), [first.number, second.number]);
  assert.equal((await call(manager, 'GET', '/v1/pro-shop/desk?locationId=waunakee')).body.lines.find((line: Line) => line.fromApp).appOrder.canRefund, true);
  const verona = await call(owner, 'GET', '/v1/pro-shop/desk?locationId=verona');
  assert.deepEqual([verona.body.lines.length, 'needs_fulfilling' in verona.body.counts], [0, false]);
});

test('a paid app order is not canceled until somebody says what happens to the money', async () => {
  await allowRefunds();
  const id = await item(5, { waunakee: 5 });
  const order = await appOrder([{ itemId: id }, { itemId: await item(0, { waunakee: 0 }), name: 'Tee', said: 'order' }], { finish: true });
  const [gloves, tee] = await linesOf(order);
  assert.deepEqual([gloves.appOrder.lineNo, tee.appOrder.lineNo], [1, 2], 'the line of the payment, for the refund window');
  const register = (await call(desk, 'POST', '/v1/pro-shop/desk', { locationId: 'waunakee', buyerName: 'Avery Alder', itemName: 'Bo staff' })).body.line;

  const plain = await move(owner, [gloves.id], 'canceled');
  assert.deepEqual([plain.status, plain.body.error.code, plain.body.error.message], [409, 'refund_or_say_no', 'Choose what happens to the money first. Nothing was changed.']);
  const bulk = await move(owner, [register.id, gloves.id], 'canceled');
  assert.equal(bulk.body.error.code, 'refund_or_say_no');
  const statuses = async () => (await call(desk, 'GET', '/v1/pro-shop/desk?locationId=waunakee')).body.lines.map((line: Line) => [line.itemName, line.status]).sort();
  assert.deepEqual(await statuses(), [['Bo staff', 'needs_ordering'], ['Sparring Gloves', 'received'], ['Tee', 'needs_ordering']], 'the whole request changed nothing');

  const noWhy = await move(owner, [gloves.id], 'canceled', { noRefund: true });
  assert.deepEqual([noWhy.status, noWhy.body.error.message], [400, 'Say why there is no refund.']);
  const frontDesk = await move(desk, [gloves.id], 'canceled', { noRefund: true, note: 'They changed their mind.' });
  assert.deepEqual([frontDesk.status, frontDesk.body.error.message], [403, 'Only an owner or a manager can cancel a paid order. Ask one of them.']);
  const wrongRef = await move(owner, [gloves.id], 'canceled', { afterRefund: '00000000-0000-4000-8000-00000000beef' });
  assert.equal(wrongRef.body.error.code, 'refund_or_say_no');
  const noMoneyBack = await move(owner, [gloves.id], 'canceled', { afterRefund: order.ref });
  assert.equal(noMoneyBack.body.error.code, 'refund_or_say_no', 'nothing went back on that payment yet');
  assert.equal((await move(owner, [gloves.id], 'canceled', { afterRefund: 'not-a-payment' })).status, 400);
  const withCard = await move(owner, [gloves.id], 'canceled', { noRefund: true, note: 'Refund it to ' + ['4111', '1111', '1111', '1111'].join(' ') });
  assert.deepEqual([withCard.status, withCard.body.error.code], [400, 'card_not_allowed'], 'a reason never holds a card number');
  assert.equal((await linesOf(order))[0].status, 'received');

  // An owner or a manager may say there is no refund, with the reason.
  const said = await move(manager, [gloves.id], 'canceled', { noRefund: true, note: 'Swapped for store credit at the desk.' });
  assert.equal(said.status, 200);
  assert.deepEqual((await history(gloves.id)).at(-1), ['received', 'canceled', 'Swapped for store credit at the desk.']);

  // Money went back on the payment (a refund by amount), so the piece can come off.
  const back = await call(owner, 'POST', `/v1/billing/payments/${order.ref}/refund`, { amountCents: 2110, reason: 'Wrong size', confirm: true, idempotencyKey: 'app-order-refund-0001' });
  assert.equal(back.status, 201, JSON.stringify(back.body));
  const other = await appOrder([{ itemId: id }], { finish: true });
  const notThatOne = await move(owner, [(await linesOf(other))[0].id], 'canceled', { afterRefund: order.ref });
  assert.equal(notThatOne.body.error.code, 'refund_or_say_no', 'a refund on another payment answers nothing');
  const after = await move(desk, [tee.id], 'canceled', { afterRefund: order.ref });
  assert.equal(after.status, 200, 'any desk login may take it off once the money went back');
  assert.equal((await linesOf(order)).find(line => line.itemName === 'Tee')!.appOrder.leftCents, 2110);

  // A line that is not from the app cancels as it always did.
  assert.equal((await move(desk, [register.id], 'canceled')).status, 200);
});

test('with all the money back, Cancel needs no answer', async () => {
  await allowRefunds();
  const order = await appOrder([{ itemId: await item(2, { waunakee: 2 }) }], { finish: true });
  assert.equal((await call(owner, 'POST', `/v1/billing/payments/${order.ref}/refund`, { amountCents: order.total, reason: 'Changed their mind', confirm: true, idempotencyKey: 'app-order-refund-0002' })).status, 201);
  const [line] = await linesOf(order);
  assert.equal(line.appOrder.leftCents, 0);
  assert.equal((await move(desk, [line.id], 'canceled')).status, 200);
});

test('Sales to finish: a paid app order cannot be removed, one with no clear answer can', async () => {
  const id = await item(4, { waunakee: 4 });
  const paid = await appOrder([{ itemId: id }]);
  const unsure = await appOrder([{ itemId: id }], { claim: 'unconfirmed' });
  const atDesk = await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'start', saleKey: 'pos-00000000-register-1', locationId: 'waunakee', buyerName: 'Avery Alder', method: 'none', lines: [{ itemId: id, name: 'Sparring Gloves', variant: 'M', qty: 1 }] });
  assert.equal(atDesk.status, 200);
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '5 minutes' where sale_key like 'pos-%'`);

  const list = (await call(desk, 'GET', '/v1/pro-shop/sales/unfinished')).body.sales as Line[];
  const row = (key: string) => list.find(sale => sale.saleKey === key)!;
  assert.deepEqual([row(paid.key).fromApp, row(paid.key).paid, row(paid.key).checkInvoice, row(paid.key).buyerName], [true, true, null, 'Riley Sample']);
  assert.deepEqual([row(unsure.key).fromApp, row(unsure.key).paid, row(unsure.key).checkInvoice], [true, false, 'app' + unsure.key.slice(-16)]);
  assert.equal('fromApp' in row('pos-00000000-register-1'), false);

  const refused = await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'drop', saleKey: paid.key });
  assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.message], [409, 'paid_in_app', 'This was paid in the app. Press Update stock, or refund it on Sales.']);
  assert.equal((await pool.query(`select status from pro_shop_sale_stock where sale_key = $1`, [paid.key])).rows[0].status, 'open');
  // Removing it tells the family "not charged", so only somebody who may settle a charge can. Update stock waits for the answer too.
  const notDesk = await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'drop', saleKey: unsure.key }).catch(err => ({ status: err.status, body: { error: { code: err.code, message: err.message } } }));
  assert.deepEqual([notDesk.status, notDesk.body.error.message], [403, 'Ask an owner or a manager to look this payment up under Billing, Charges to check. Nothing was changed.']);
  const notYet = await call(manager, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey: unsure.key }).catch(err => ({ status: err.status, body: { error: { code: err.code, message: err.message } } }));
  assert.deepEqual([notYet.status, notYet.body.error.code], [409, 'charge_unclear']);
  assert.deepEqual(['canSettle' in row(unsure.key), 'canSettle' in row(paid.key)], [false, false], 'the front desk is not offered Remove');
  assert.equal(((await call(manager, 'GET', '/v1/pro-shop/sales/unfinished')).body.sales as Line[]).find(sale => sale.saleKey === unsure.key)!.canSettle, true);
  assert.equal((await call(manager, 'POST', '/v1/pro-shop/sales/stock', { action: 'drop', saleKey: unsure.key })).body.dropped, true, 'that is how an owner or a manager says it was not charged');
  assert.equal((await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'drop', saleKey: 'pos-00000000-register-1' })).body.dropped, true);

  // Update stock on the paid one puts it on Orders, held, and moves no count.
  const done = await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey: paid.key });
  assert.deepEqual([done.status, done.body.done, done.body.queued.map((line: Line) => [line.status, line.fromApp])], [200, true, [['received', true]]]);
  assert.equal(await shelf(id), 4);

  // The approved charge that never reached the ledger is still a paid order.
  const unsaved = await appOrder([{ itemId: id }], { ledger: false });
  assert.equal((await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'drop', saleKey: unsaved.key })).body.error.code, 'paid_in_app');
});

test('the register cannot save a sale under one of the app’s numbers, and a register sale still takes stock at the sale', async () => {
  const id = await item(2, { waunakee: 2 });
  const body = { locationId: 'waunakee', buyerName: 'Avery Alder', method: 'none', lines: [{ itemId: id, name: 'Sparring Gloves', variant: 'M', qty: 1 }] };
  const faked = await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'start', saleKey: 'app:0000abcdef0123456789', ...body });
  assert.deepEqual([faked.status, faked.body.error.code], [400, 'bad_key']);
  assert.equal((await pool.query(`select count(*)::int as n from pro_shop_sale_stock`)).rows[0].n, 0);
  const sold = await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey: 'pos-00000000-register-2', ...body });
  assert.deepEqual([sold.body.done, sold.body.queued.length, await shelf(id)], [true, 0, 1], 'off the shelf at the sale, and no Orders line');
});

test('the words of the ready email', () => {
  const gloves = { name: 'Sparring Gloves', variant: 'M', qty: 1 };
  assert.equal(READY_SUBJECT, 'Your Pro Shop order is ready');
  assert.equal(readyEmailText({ firstName: 'Sam', schoolName: 'LVLUP Verona', ready: [gloves], coming: [] }),
    'Sam\'s order is ready at LVLUP Verona. Ask for it at the front desk.\n\nSparring Gloves · M');
  assert.equal(readyEmailText({ firstName: 'Sam', schoolName: 'LVLUP Verona', ready: [{ name: 'Belt', variant: '', qty: 2 }], coming: [gloves] }),
    'Sam\'s order is ready at LVLUP Verona. Ask for it at the front desk.\n\nBelt × 2\n\nStill on its way: Sparring Gloves · M. We will write again.');
  assert.match(readyEmailText({ firstName: '', schoolName: 'LVLUP Verona', ready: [gloves], coming: [] }), /^Your order is ready at LVLUP Verona\./);
});

test('Ready for pickup emails the parent who paid once for each order, and never twice', async () => {
  const id = await item(9, { waunakee: 9 });
  const none = await item(0, { waunakee: 0 }, { name: 'Tee' });
  const first = await appOrder([{ itemId: id }, { itemId: none, name: 'Tee', variant: 'YL', said: 'order' }], { finish: true });
  const second = await appOrder([{ itemId: id, qty: 2 }], { finish: true });
  const [gloves, tee] = await linesOf(first);
  const [other] = await linesOf(second);
  const special = (await call(desk, 'POST', '/v1/pro-shop/desk', { locationId: 'waunakee', buyerName: 'Avery Alder', itemName: 'Bo staff' })).body.line;

  // With email delivery off nothing is sent and nothing is used up.
  const off = await moveWithMail([gloves.id], { status: 'ready_for_pickup' }, { ...ENV, EMAIL_DELIVERY_ENABLED: '0' });
  assert.deepEqual([off.body.readyEmailed, gateway.emails.length], [0, 0]);
  assert.deepEqual((await pool.query(`select ready_told_lines from shop_app_orders where sale_key = $1`, [first.key])).rows[0].ready_told_lines, []);
  await move(desk, [gloves.id], 'received');

  // A bulk move over two orders and a line that is not from the app: one email for each order.
  const bulk = await moveWithMail([gloves.id, other.id, special.id], { status: 'ready_for_pickup' });
  assert.deepEqual([bulk.status, bulk.body.moved, bulk.body.readyEmailed], [200, 3, 2]);
  assert.equal(gateway.emails.length, 2);
  const mail = (find: RegExp) => gateway.emails.find(email => find.test(email.text))!;
  const one = mail(/Still on its way/);
  assert.deepEqual([one.subject, [one.to].flat().join(), /LVLUP Waunakee|desk@example\.test/.test(String(one.from))], ['Your Pro Shop order is ready', 'parent@example.test', true]);
  assert.equal(one.text, 'Riley\'s order is ready at LVLUP Waunakee. Ask for it at the front desk.\n\nSparring Gloves · M\n\nStill on its way: Tee · YL. We will write again.');
  assert.equal(mail(/× 2/).text, 'Riley\'s order is ready at LVLUP Waunakee. Ask for it at the front desk.\n\nSparring Gloves · M × 2');

  // A second press, and an undo and redo, send nothing more.
  assert.equal((await moveWithMail([gloves.id, other.id], { status: 'ready_for_pickup' })).body.moved, 0);
  await moveWithMail([gloves.id], { undo: true });
  assert.equal((await linesOf(first))[0].status, 'received');
  assert.equal((await moveWithMail([gloves.id], { status: 'ready_for_pickup' })).body.readyEmailed, 0);
  await moveWithMail([other.id], { status: 'picked_up' });
  await moveWithMail([other.id], { undo: true });
  assert.equal(gateway.emails.length, 2);

  // The piece that had to be ordered gets its own email when it is ready.
  await move(desk, [tee.id], 'ordered');
  await move(desk, [tee.id], 'received');
  const later = await moveWithMail([tee.id], { status: 'ready_for_pickup' });
  assert.equal(later.body.readyEmailed, 1);
  assert.equal(gateway.emails.length, 3);
  assert.equal(gateway.emails[2].text, 'Riley\'s order is ready at LVLUP Waunakee. Ask for it at the front desk.\n\nTee · YL');
  assert.deepEqual((await pool.query(`select ready_told_lines from shop_app_orders where sale_key = $1`, [first.key])).rows[0].ready_told_lines, [0, 1]);
  assert.equal((await pool.query(`select count(*)::int as n from outbound_message_log where status = 'sent' and kind = 'automation'`)).rows[0].n, 3);
});

test('two desks pressing Ready at the same moment send one email, and it goes to the parent who paid', async () => {
  const id = await item(9, { waunakee: 9 });
  const payer = (await pool.query(`insert into guardians (email, first_name, last_name) values ('ana.alder@example.test', 'Ana', 'Alder') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [FAMILY, payer]);
  const order = await appOrder([{ itemId: id }], { finish: true, payer });
  const [line] = await linesOf(order);
  const both = await Promise.all([moveWithMail([line.id], { status: 'ready_for_pickup' }), moveWithMail([line.id], { status: 'ready_for_pickup' })]);
  assert.equal(both.reduce((sum, res) => sum + (res.body.readyEmailed || 0), 0), 1);
  assert.equal(gateway.emails.length, 1);
  assert.equal([gateway.emails[0].to].flat().join(), 'ana.alder@example.test', 'the other parent is not written to');

  // Through the Worker's own route the lines still move. The email needs pro-shop.ts to hand the mail service on.
  const viaRoute = await appOrder([{ itemId: id }], { finish: true });
  const moved = await move(desk, [(await linesOf(viaRoute))[0].id], 'ready_for_pickup');
  assert.deepEqual([moved.status, moved.body.moved], [200, 1]);
});

test('no mail service, a mail service that is down, and an order with no student: the lines still move', async () => {
  const id = await item(9, { waunakee: 9 });
  const order = await appOrder([{ itemId: id }], { finish: true, member: null });
  const [line] = await linesOf(order);
  const bare = await handleDesk({ method: 'POST', parts: ['v1', 'pro-shop', 'desk', 'status'], search: new URLSearchParams(), actor: staffActor, body: { ids: [line.id], status: 'ready_for_pickup' }, pool: db() }) as { status: number; body: any };
  assert.deepEqual([bare.status, bare.body.moved, bare.body.readyEmailed], [200, 1, 0]);
  await move(desk, [line.id], 'received');
  gateway.mail = ['down', 'down', 'down', 'down'];
  const down = await moveWithMail([line.id], { status: 'ready_for_pickup' });
  assert.deepEqual([down.status, down.body.moved, down.body.readyEmailed], [200, 1, 0]);
  gateway.mail = [];
  const second = await appOrder([{ itemId: id }], { finish: true, member: null });
  assert.equal((await moveWithMail([(await linesOf(second))[0].id], { status: 'ready_for_pickup' })).body.readyEmailed, 1);
  assert.match(gateway.emails.at(-1)!.text, /^Your order is ready at LVLUP Waunakee\. Ask for it at the front desk\./);
});
