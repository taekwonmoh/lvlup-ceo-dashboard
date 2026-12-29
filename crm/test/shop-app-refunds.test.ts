/**
 * Refunds of an order a family paid in the members app, against a real test database and a pretend
 * Authorize.net. Every refund of a piece that was not picked up yet asks: cancel the pickup, or keep it.
 * The orders here are put in place by the test itself, the way a paid app order lands: one payment,
 * one sale row, and one line on Orders for each item of the bag. Invented people only. No network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { KEPT_PICKUP_NOTE, settleReturns } from '../src/sale-returns.ts';
import { allowRefunds, call, clearMoney, closeDesk, desk, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, paidByCard, pool } from './money-desk.ts';

const veronaManager = login({ email: 'verona-manager@example.test', locationIds: ['verona'], canFinance: true, platformRole: 'school_lead' });
let seq = 0;
const hex = () => (++seq).toString(16).padStart(24, 'a');
const newKey = (name = 'return') => `${name}-${String(++seq).padStart(16, '0')}`;
const taxOf = (cents: number) => Math.round(cents * 0.055);

before(async () => { await openDesk('crm_shop_app_refunds'); });
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['pro_shop_returns', 'pro_shop_sale_stock', 'pro_shop_desk_lines', 'pro_shop_stock_moves']) await pool.query(`delete from ${table}`);
  await allowRefunds();
});

async function item(name: string, stock: number): Promise<string> {
  const id = (await pool.query(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ($1, $2, 'lvlup', 'Sparring', 'Sample', 4000, array['studio_pickup'], '[]'::jsonb, 1, $3) returning id`, [`app-${++seq}`, name, stock])).rows[0].id;
  await pool.query(`insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', $2)`, [id, stock]);
  return id;
}
const shelf = async (id: string) => Number((await pool.query(`select qty from pro_shop_location_stock where item_id = $1 and location_id = 'waunakee'`, [id])).rows[0].qty);

type Bag = { id: string; name: string; variant?: string; qty?: number; status?: string };

/**
 * A paid app order as it stands after payment: an item the school has waits in Received with its
 * pieces held (the shelf count has not moved), and one it does not have waits in Needs ordering.
 */
async function appOrder(bag: Bag[], over: { saleKey?: string; buyer?: string } = {}) {
  const saleKey = over.saleKey ?? 'app:' + hex();
  const lines = bag.map(line => ({ itemId: line.id, name: line.name, variant: line.variant ?? 'M', qty: line.qty ?? 1 }));
  const paid = await paidByCard({
    claimKey: saleKey, invoiceNumber: 'app' + saleKey.replace(/[^a-z0-9]/g, '').slice(-16), note: 'Ordered in the app by the family',
    lines: lines.map(line => ({ category: 'retail', description: `${line.name} · ${line.variant}`, amountCents: 4000 * line.qty, taxCents: taxOf(4000 * line.qty), qty: line.qty, refId: line.itemId })),
  });
  await pool.query(
    `insert into pro_shop_sale_stock (sale_key, location_id, buyer_name, method, lines, status, closed_at) values ($1, 'waunakee', $2, 'card', $3::jsonb, 'done', now())`,
    [saleKey, over.buyer ?? 'Ana Alder', JSON.stringify(lines)]);
  const orders: string[] = [];
  for (const [index, line] of lines.entries()) {
    const status = bag[index].status ?? 'received';
    const held = status === 'received' || status === 'ready_for_pickup' ? line.qty : 0;
    orders.push((await pool.query(
      `insert into pro_shop_desk_lines (location_id, item_id, buyer_name, item_name, variant, kind, status, note, sold_on, qty, request_key, stock_added_qty)
       values ('waunakee', $1, $2, $3, $4, 'sold_short', $5, 'Paid in the app. Set it aside for pickup.', current_date, $6, $7, $8) returning id::text as id`,
      [line.itemId, over.buyer ?? 'Ana Alder', line.name, line.variant || null, status, line.qty, `sale:${saleKey}:${index}`, held])).rows[0].id);
  }
  return { ...paid, saleKey, orders };
}

const refund = (ref: string, lines: Array<Record<string, unknown>>, expectedCents: number, over: Record<string, unknown> = {}, who = owner) =>
  call(who, 'POST', `/v1/pro-shop/sales/${ref}/refund`, { returnKey: newKey(), lines, expectedCents, restock: true, reason: 'Changed their mind', confirm: true, ...over });
const open = async (ref: string) => (await call(owner, 'GET', `/v1/pro-shop/sales/${ref}`)).body.sale;
const order = async (id: string) => (await pool.query(`select status, qty, stock_added_qty as held, stock_removed_qty as gone from pro_shop_desk_lines where id = $1`, [id])).rows[0];
const history = async (id: string) => (await pool.query(`select from_status, to_status, note from pro_shop_desk_events where line_id = $1 order by created_at`, [id])).rows;
const sentBack = () => gateway.moneySent().filter((txn: any) => txn.refTransId);
const ledger = async (ref: string) => Number((await pool.query(`select coalesce(sum(total_cents), 0)::int as cents from manual_payments where payment_ref = $1 or refund_of = $1`, [ref])).rows[0].cents);
const saved = async () => (await pool.query(`select status, restock, lines from pro_shop_returns order by created_at`)).rows;
const moves = async (id: string) => (await pool.query(`select reason, delta from pro_shop_stock_moves where item_id = $1 order by created_at`, [id])).rows;
const bookings = (who: string, ref: string) => call(who, 'GET', `/v1/billing/payments/${ref}/bookings`);
const status = (who: string, ids: string[], to: string, more: Record<string, unknown> = {}) => call(who, 'POST', '/v1/pro-shop/desk/status', { ids, status: to, ...more });

test('a refund of a piece that was not picked up is refused until somebody says what happens to the pickup', async () => {
  const gloves = await item('Sparring Gloves', 3);
  const { ref, total, orders } = await appOrder([{ id: gloves, name: 'Sparring Gloves' }]);
  const sale = await open(ref);
  assert.deepEqual([sale.saleKey.slice(0, 4), sale.buyerName, sale.held[0].owed, sale.note], ['app:', 'Ana Alder', 1, 'Ordered in the app by the family']);
  for (const lines of [[{ from: '1', qty: 1 }], [{ from: '1', qty: 1, order: 'maybe' }], [{ from: '1', qty: 1, order: '' }]]) {
    const res = await refund(ref, lines, total);
    assert.deepEqual([res.status, res.body.error.code, res.body.error.message], [400, 'ask_order', 'Choose what happens to the pickup first. Nothing was given back.']);
  }
  assert.deepEqual([await saved(), sentBack().length, await ledger(ref), await order(orders[0]), await shelf(gloves)],
    [[], 0, total, { status: 'received', qty: 1, held: 1, gone: 0 }, 3], 'nothing was saved, sent, or moved');
});

test('cancel the pickup: one refund, the line comes off Orders, and the piece stays on the shelf to sell', async () => {
  const gloves = await item('Sparring Gloves', 3);
  const { ref, total, orders } = await appOrder([{ id: gloves, name: 'Sparring Gloves' }]);
  const returnKey = newKey();
  const done = await refund(ref, [{ from: '1', qty: 1, order: 'cancel' }], total, { returnKey });
  assert.deepEqual([done.status, done.body.refund.type, done.body.amountCents, done.body.stockDone], [200, 'refund', total, true]);
  assert.deepEqual(await order(orders[0]), { status: 'canceled', qty: 1, held: 1, gone: 0 });
  assert.deepEqual(await history(orders[0]), [{ from_status: 'received', to_status: 'canceled', note: 'Refunded on a sale' }]);
  assert.deepEqual([await shelf(gloves), await moves(gloves), await ledger(ref), sentBack().length], [3, [], 0, 1], 'the count never moved, so nothing is put back');
  const [row] = await saved();
  assert.deepEqual([row.status, row.restock, row.lines[0].order, row.lines[0].waiting, row.lines[0].notGiven], ['done', false, 'cancel', 1, 1]);
  // The same request again: the first answer, and nothing a second time.
  const again = await refund(ref, [{ from: '1', qty: 1, order: 'cancel' }], total, { returnKey });
  assert.deepEqual([again.status, again.body.refund.duplicate, sentBack().length, (await history(orders[0])).length, await shelf(gloves)], [200, true, 1, 1, 3]);
  assert.deepEqual([(await open(ref)).held.length, (await bookings(owner, ref)).body.bookings], [0, []]);
  const undo = await call(desk, 'POST', '/v1/pro-shop/desk/status', { ids: orders, undo: true });
  assert.deepEqual([undo.status, undo.body.error.message], [409, 'This was refunded, so it cannot be reopened.']);
});

test('keep the pickup: one refund, the line stays for the family, and nothing goes on the shelf', async () => {
  const gloves = await item('Sparring Gloves', 3);
  const { ref, total, orders } = await appOrder([{ id: gloves, name: 'Sparring Gloves' }]);
  const returnKey = newKey();
  const done = await refund(ref, [{ from: '1', qty: 1, order: 'keep' }], total, { returnKey });
  assert.deepEqual([done.status, done.body.refund.type, done.body.amountCents, done.body.stockDone], [200, 'refund', total, true]);
  assert.deepEqual(await order(orders[0]), { status: 'received', qty: 1, held: 1, gone: 0 });
  assert.equal(KEPT_PICKUP_NOTE, 'Refunded. The family still picks it up.');
  assert.deepEqual(await history(orders[0]), [{ from_status: 'received', to_status: 'received', note: KEPT_PICKUP_NOTE }]);
  assert.deepEqual([await shelf(gloves), await moves(gloves), await ledger(ref), sentBack().length], [3, [], 0, 1]);
  const [row] = await saved();
  assert.deepEqual([row.status, row.restock, row.lines[0].order, row.lines[0].waiting, row.lines[0].notGiven ?? 0], ['done', false, 'keep', 1, 0]);
  await refund(ref, [{ from: '1', qty: 1, order: 'keep' }], total, { returnKey });
  assert.deepEqual([sentBack().length, (await history(orders[0])).length], [1, 1], 'a retry writes no second note');
  // The family still gets it: the hand-over takes the held piece off the count, once.
  assert.equal((await status(desk, orders, 'ready_for_pickup')).status, 200);
  assert.equal((await status(desk, orders, 'picked_up')).status, 200);
  assert.deepEqual([await order(orders[0]), await shelf(gloves)], [{ status: 'picked_up', qty: 1, held: 1, gone: 1 }, 2]);
});

test('after pickup nobody is asked, and the tick puts the piece back on the shelf once', async () => {
  const gloves = await item('Sparring Gloves', 3);
  const { ref, total, orders } = await appOrder([{ id: gloves, name: 'Sparring Gloves' }]);
  await status(desk, orders, 'picked_up');
  assert.deepEqual([await shelf(gloves), (await open(ref)).held[0].owed], [2, 0]);
  const returnKey = newKey();
  const done = await refund(ref, [{ from: '1', qty: 1 }], total, { returnKey });
  assert.deepEqual([done.status, done.body.stockDone, await shelf(gloves)], [200, true, 3]);
  await refund(ref, [{ from: '1', qty: 1 }], total, { returnKey });
  assert.deepEqual([await shelf(gloves), sentBack().length, (await saved())[0].restock, (await saved())[0].lines[0].order ?? null], [3, 1, true, null]);
  assert.deepEqual((await moves(gloves)).filter(move => move.reason === 'returned'), [{ reason: 'returned', delta: 1 }]);
});

test('a piece that still had to be ordered: cancel takes it off Orders and the shelf stays as it was', async () => {
  const gloves = await item('Sparring Gloves', 0);
  const { ref, total, orders } = await appOrder([{ id: gloves, name: 'Sparring Gloves', status: 'needs_ordering' }]);
  assert.equal((await refund(ref, [{ from: '1', qty: 1 }], total)).body.error.code, 'ask_order');
  assert.equal((await refund(ref, [{ from: '1', qty: 1, order: 'cancel' }], total)).status, 200);
  assert.deepEqual([await order(orders[0]), await shelf(gloves), await moves(gloves)], [{ status: 'canceled', qty: 1, held: 0, gone: 0 }, 0, []]);
});

test('two pieces of one bag: each waits for its own answer, and a part of a line can go', async () => {
  const gloves = await item('Sparring Gloves', 4);
  const belt = await item('Sparring Belt', 4);
  const { ref, total, orders } = await appOrder([{ id: gloves, name: 'Sparring Gloves', qty: 2 }, { id: belt, name: 'Sparring Belt' }]);
  const oneGlove = Math.floor((8000 + taxOf(8000)) / 2);
  const oneBelt = 4000 + taxOf(4000);
  const half = await refund(ref, [{ from: '1', qty: 1, order: 'cancel' }, { from: '2', qty: 1 }], oneGlove + oneBelt);
  assert.deepEqual([half.body.error.code, await saved(), sentBack().length], ['ask_order', [], 0], 'one answer is missing, so nothing goes back for either');
  // One of the two gloves goes, and its pickup with it. The other glove and the belt wait as before.
  assert.equal((await refund(ref, [{ from: '1', qty: 1, order: 'cancel' }], oneGlove)).status, 200);
  assert.deepEqual([await order(orders[0]), await order(orders[1]), await shelf(gloves)], [{ status: 'received', qty: 1, held: 1, gone: 0 }, { status: 'received', qty: 1, held: 1, gone: 0 }, 4]);
  // The rest goes back and the family keeps both pickups.
  const rest = await refund(ref, [{ from: '1', qty: 1, order: 'keep' }, { from: '2', qty: 1, order: 'keep' }], total - oneGlove);
  assert.deepEqual([rest.status, await ledger(ref), sentBack().length], [200, 0, 2]);
  assert.deepEqual([await order(orders[0]), await order(orders[1])], [{ status: 'received', qty: 1, held: 1, gone: 0 }, { status: 'received', qty: 1, held: 1, gone: 0 }]);
  assert.deepEqual([(await history(orders[0])).map(row => row.note), (await history(orders[1])).map(row => row.note)], [[KEPT_PICKUP_NOTE], [KEPT_PICKUP_NOTE]]);
  assert.deepEqual([await shelf(gloves), await shelf(belt), (await open(ref)).held.length], [4, 4, 0]);
});

test('a refund with no clear answer, and the piece handed over meanwhile: settling it later puts nothing on the shelf', async () => {
  const gloves = await item('Sparring Gloves', 3);
  const { ref, total, orders } = await appOrder([{ id: gloves, name: 'Sparring Gloves' }]);
  gateway.answer = 'drop';
  const returnKey = newKey();
  assert.equal((await refund(ref, [{ from: '1', qty: 1, order: 'cancel' }], total, { returnKey })).body.error.code, 'refund_unconfirmed');
  assert.deepEqual([await order(orders[0]), (await saved())[0].status], [{ status: 'received', qty: 1, held: 1, gone: 0 }, 'open'], 'the pickup waits for the answer');
  gateway.answer = 'approve';
  await status(desk, orders, 'picked_up');
  assert.equal(await shelf(gloves), 2);
  // Staff found that the money did go back.
  await pool.query(`update billing_gateway_claims set status = 'approved', staff_reason = null, needs_staff = false where idempotency_key = 'refund:' || $1`, [returnKey]);
  assert.equal(await settleReturns(pool as any), 1);
  assert.deepEqual([await order(orders[0]), await shelf(gloves), (await saved())[0].status], [{ status: 'picked_up', qty: 1, held: 1, gone: 1 }, 2, 'done'],
    'the family has the piece, so the count stays where the hand-over left it');
  assert.equal((await history(orders[0])).at(-1)!.note, 'Refunded on a sale');
});

test('a sale at the register is never asked, also with a piece still on Orders', async () => {
  const gloves = await item('Sparring Gloves', 0);
  const { ref, total, orders } = await appOrder([{ id: gloves, name: 'Sparring Gloves', status: 'needs_ordering' }], { saleKey: 'pos-' + hex(), buyer: 'Ben Birch' });
  assert.deepEqual((await bookings(owner, ref)).body.bookings, []);
  const done = await refund(ref, [{ from: '1', qty: 1 }], total);
  assert.deepEqual([done.status, (await order(orders[0])).status, (await saved())[0].restock, (await saved())[0].lines[0].order ?? null], [200, 'canceled', true, null]);
});

test('the refund window is told which pieces of an app order were not picked up', async () => {
  const gloves = await item('Sparring Gloves', 3);
  const belt = await item('Sparring Belt', 0);
  const pads = await item('Shin Pads', 3);
  const { ref, orders } = await appOrder([
    { id: gloves, name: 'Sparring Gloves', qty: 2 }, { id: belt, name: 'Sparring Belt', variant: '', status: 'ordered' }, { id: pads, name: 'Shin Pads', status: 'ready_for_pickup' },
  ]);
  const listed = async (who = manager) => (await bookings(who, ref)).body.bookings;
  assert.deepEqual(await listed(), [
    { kind: 'shop', id: orders[0], name: 'Ana Alder', when: '', locationId: 'waunakee', what: 'Sparring Gloves · M × 2', partCents: 8000 + taxOf(8000), onShelf: true, mayCancel: true, why: '' },
    { kind: 'shop', id: orders[1], name: 'Ana Alder', when: '', locationId: 'waunakee', what: 'Sparring Belt', partCents: 4000 + taxOf(4000), onShelf: false, mayCancel: true, why: '' },
    { kind: 'shop', id: orders[2], name: 'Ana Alder', when: '', locationId: 'waunakee', what: 'Shin Pads · M', partCents: 4000 + taxOf(4000), onShelf: true, mayCancel: true, why: '' },
  ]);
  // Handed over, or canceled: nothing is left to ask about.
  await status(desk, [orders[2]], 'picked_up');
  await pool.query(`update pro_shop_desk_lines set status = 'canceled' where id = $1`, [orders[1]]);
  assert.deepEqual((await listed(owner)).map((b: any) => b.id), [orders[0]]);
  assert.equal((await bookings(desk, ref)).status, 403, 'a login that cannot refund is not told');
  assert.equal((await bookings(veronaManager, ref)).status, 404, 'another school is not told');
});

test('a refund by amount, then the cancel from the window: the pickup comes off Orders after the money went back', async () => {
  const gloves = await item('Sparring Gloves', 3);
  const { ref, total, orders, saleKey } = await appOrder([{ id: gloves, name: 'Sparring Gloves' }]);
  // Whose order it is, as the payment route writes it down (SQL 272).
  await pool.query(
    `insert into shop_app_orders (sale_key, location_id, member_id, family_id, lines_hash, subtotal_cents, tax_cents, tax_rate_milli, total_cents)
     values ($1, 'waunakee', $2, $3, repeat('a', 64), 4000, $4, 55, $5)`, [saleKey, MEMBER, FAMILY, taxOf(4000), total]);
  const cancel = (who: string, more: Record<string, unknown>) => status(who, orders, 'canceled', more);
  const plain = await cancel(manager, {});
  assert.deepEqual([plain.status, plain.body.error.code, (await order(orders[0])).status], [409, 'refund_or_say_no', 'received'], 'not before somebody says what happens to the money');
  assert.equal((await cancel(manager, { afterRefund: ref })).status, 409, 'and not on the word that money went back when none did');
  const back = await call(manager, 'POST', `/v1/billing/payments/${ref}/refund`, { amountCents: total, reason: 'Changed their mind', idempotencyKey: newKey('amount'), confirm: true });
  assert.deepEqual([back.body.refunded, back.body.remainingCents], [true, 0], JSON.stringify(back.body));
  assert.deepEqual((await bookings(manager, ref)).body.bookings.map((b: any) => b.id), orders, 'the money went back and the pickup is still open, so the window asks');
  const done = await cancel(manager, { afterRefund: ref, note: 'Refunded: Changed their mind' });
  assert.deepEqual([done.status, done.body.lines[0].status, done.body.moved, await shelf(gloves), sentBack().length], [200, 'canceled', 1, 3, 1]);
  assert.deepEqual((await bookings(manager, ref)).body.bookings, []);
});
