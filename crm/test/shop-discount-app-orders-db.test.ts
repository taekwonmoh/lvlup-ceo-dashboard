/**
 * Discount rules and app orders, both switched on at one school. The two never mix.
 *
 * An order a family pays in the members app is priced as it is with discounts off: the catalog
 * price, 5.5% sales tax, one charge. No discount table is read for it at the quote, the payment,
 * the receipt, the Sales tab or the refund, and it never gets a discount record. A free item at
 * the register and a piece held for an app order share one shelf count, and both stay right.
 * A real database, the real router, a pretend Authorize.net and a pretend mail service.
 * Invented people only.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { freeAt } from '../src/pos-fulfillment.ts';
import { savedSale } from '../src/sale-pricing.ts';
import { allowRefunds, call, clearMoney, closeDesk, desk, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, pool, saveCard } from './money-desk.ts';
import { onePayer } from './split-desk.ts';

type Res = { status: number; body: any };
type Row = Record<string, any>;

/** Every SQL text a request sends, through the pool or a client taken from it. */
const asked: string[] = [];
const wrap = (client: any) => new Proxy(client, { get: (target, name) => (name === 'query'
  ? (sql: any, params: any) => { asked.push(String(sql?.text ?? sql)); return target.query(sql, params); }
  : typeof target[name] === 'function' ? target[name].bind(target) : target[name]) });
const spy = new Proxy({}, { get: (_t, name) => (name === 'query' ? wrap(pool).query : name === 'connect' ? async () => wrap(await pool.connect()) : typeof (pool as any)[name] === 'function' ? (pool as any)[name].bind(pool) : (pool as any)[name]) });
const discountSql = () => asked.filter(sql => /shop_discount/i.test(sql));

async function ask(who: string, method: string, path: string, body?: unknown): Promise<Res> {
  try { return await call(who, method, path, body, { pool: spy }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
const good = async (res: Promise<Res>) => { const got = await res; assert.equal(got.status, 200, JSON.stringify(got.body)); return got.body; };

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const count = async (table: string) => Number((await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n);
const flag = (key: string, on: boolean) => pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const shelf = async () => Number((await one(`select qty from pro_shop_location_stock where item_id = $1 and location_id = 'waunakee'`, [GLOVES])).qty);
const setShelf = (qty: number) => pool.query(
  `insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', $2) on conflict (item_id, location_id) do update set qty = excluded.qty`, [GLOVES, qty]);
const charges = () => gateway.moneySent().filter((txn: any) => !txn.refTransId).map((txn: any) => txn.amount);
const receipts = () => gateway.emails.filter(mail => mail.subject !== 'Your Pro Shop order is ready');
const settle = () => { for (const sent of gateway.transactions.values()) if (sent.status === 'capturedPendingSettlement') sent.status = 'settledSuccessfully'; };

let n = 0;
const pressKey = () => `discount-app-press-${String(++n).padStart(6, '0')}`;
const posKey = () => `pos-${String(++n).padStart(16, '0')}`;
let GLOVES = '';
let BAG = '';
let freeRule = '';

/** What a family's page sends, plus what a changed page could add to ask for a discount. All of the extra is ignored. */
const SNEAK = () => ({ promoCode: 'FREEGLOVES', discounts: [{ line: 0, ruleId: freeRule }, { line: 0, manual: { kind: 'free' }, reason: 'Should be ignored' }] });
const quote = (more: Row = {}, itemId = GLOVES) => ask(parent, 'POST', '/v1/family/shop-orders/quote', { memberId: MEMBER, lines: [{ itemId, qty: 1 }], ...more });
async function order(more: Row = {}, itemId = GLOVES): Promise<{ key: string; res: Res }> {
  const seen = await good(quote({}, itemId));
  const key = pressKey();
  const res = await ask(parent, 'POST', '/v1/family/shop-orders/pay', {
    memberId: MEMBER, key, expectedTotalCents: seen.quote.totalCents, methodId: seen.method?.id,
    lines: seen.quote.lines.map((line: Row) => ({ itemId: line.itemId, qty: line.qty, said: line.said })), ...more,
  });
  return { key: `app:${key}`, res };
}
const ordersPage = async () => (await good(ask(desk, 'GET', '/v1/pro-shop/desk?locationId=waunakee'))).lines as Row[];
const stockStep = (who: string, saleKey: string, action: string, more: Row = {}) => ask(who, 'POST', '/v1/pro-shop/sales/stock', { saleKey, action, ...more });

before(async () => {
  await openDesk('crm_shop_discount_app_orders');
  GLOVES = String((await one(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ('both-gloves', 'Sparring Gloves', 'lvlup', 'Sparring', 'Sample', 4000, array['studio_pickup'], '[]'::jsonb, 1, 20) returning id::text as id`)).id);
  BAG = String((await one(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ('both-bag', 'Gear Bag', 'lvlup', 'Sparring', 'Sample', 3000, array['studio_pickup'], '[]'::jsonb, 2, 20) returning id::text as id`)).id);
  await flag('shop_discounts', true);
  await pool.query(`insert into shop_discount_givers (email, added_by) values ('owner@example.test', 'test')`);
  // A rule that would make the gloves free for anyone at the register, with a code a family could guess.
  freeRule = String((await good(call(owner, 'POST', '/v1/pro-shop/discounts', {
    locationId: 'waunakee', name: 'Free gloves', code: 'FREEGLOVES', kind: 'comp', percent: null, appliesTo: 'chosen', brand: 'lvlup', locationIds: [], audience: 'anyone', planGroups: [],
    perMemberLimit: null, totalLimit: null, piecesPerUse: null, startsOn: null, endsOn: null, applyRoles: ['front_desk', 'coach', 'school_lead'],
    reasonRequired: false, emailFamily: false, active: true, targets: [{ target: 'item', itemId: GLOVES }],
  }) as Promise<Res>)).id);
});
// On the list of who may take a free item back. The plain owner login is not.
const giver = login({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner', emailVerified: true });
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  await onePayer();
  for (const table of ['shop_discount_uses', 'shop_discount_sales', 'pro_shop_returns', 'shop_app_order_lines', 'shop_app_orders', 'pro_shop_desk_lines', 'pro_shop_sale_stock', 'pro_shop_stock_moves',
    'public_rate_events', 'sales_tax_settings', 'outbound_message_log', 'transactional_messages']) await pool.query(`delete from ${table}`);
  await pool.query(`update locations set app_shop_orders_on = (id = 'waunakee')`);
  await pool.query(`update merchant_accounts set billing_paused = false, pass_through = true, environment = 'sandbox'`);
  await flag('shop_discounts', true);
  await setShelf(3);
  await pool.query(`insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', 3) on conflict (item_id, location_id) do update set qty = 3`, [BAG]);
  await saveCard(FAMILY, 'waunakee', '01');
  await allowRefunds();
  asked.length = 0;
});

test('discounts on: an app order pays the catalog price and the tax, and no discount table is read for it from the quote to the refund', async () => {
  // The quote, also when the page asks for a discount and types the rule's code.
  for (const seen of [await good(quote()), await good(quote(SNEAK()))]) {
    assert.deepEqual([seen.quote.lines[0].unitCents, seen.quote.subtotalCents, seen.quote.taxCents, seen.quote.taxRateMilli, seen.quote.totalCents], [4000, 4000, 220, 5500, 4220]);
    assert.equal(JSON.stringify(seen).includes('iscount'), false, 'the family reads nothing about a discount');
  }
  // The payment: one charge of the full price with tax.
  const paid = await order(SNEAK());
  assert.deepEqual([paid.res.status, paid.res.body.status, paid.res.body.charged, paid.res.body.order.totalCents], [200, 'paid', true, 4220], JSON.stringify(paid.res.body));
  assert.deepEqual(charges(), ['42.20']);
  assert.deepEqual((await pool.query(`select amount_cents, tax_cents, fee_cents, total_cents, claim_key from manual_payments where entry_type = 'payment'`)).rows,
    [{ amount_cents: 4000, tax_cents: 220, fee_cents: 0, total_cents: 4220, claim_key: paid.key }]);
  assert.deepEqual(await one(`select subtotal_cents, tax_cents, total_cents from shop_app_orders where sale_key = $1`, [paid.key]), { subtotal_cents: 4000, tax_cents: 220, total_cents: 4220 });
  // The receipt is the app order's own: where to pick it up, and nothing about a discount.
  assert.equal(receipts().length, 1);
  assert.match(receipts()[0].text, /Pick up at LVLUP Waunakee\. The Shop page in your app says when it is ready\./);
  assert.doesNotMatch(receipts()[0].text, /Was \$|Retail price|Free gloves/);
  assert.deepEqual(discountSql(), [], 'the quote, the payment and the receipt read no discount table');

  // Orders holds the piece. The count did not move.
  const [line] = await ordersPage();
  assert.deepEqual([line.status, line.fromApp, line.note, 'freeAdp' in line], ['received', true, 'Paid in the app. Set it aside for pickup.', false]);
  assert.deepEqual([await shelf(), await freeAt(pool as any, GLOVES, 'waunakee')], [3, 2]);

  // The Sales tab lists and opens it with nothing about a discount, and looks nothing up.
  const ref = String((await one(`select payment_ref::text as ref from manual_payments where claim_key = $1`, [paid.key])).ref);
  asked.length = 0;
  const list = await good(ask(owner, 'GET', '/v1/pro-shop/sales?locationId=waunakee'));
  const row = (list.sales as Row[]).find(sale => sale.paymentRef === ref)!;
  assert.deepEqual(['discount' in row, 'discountNote' in row, row.totalCents], [false, false, 4220]);
  const opened = (await good(ask(owner, 'GET', `/v1/pro-shop/sales/${ref}`))).sale;
  assert.deepEqual(['discounts' in opened, 'wasCents' in opened.lines[0], opened.totalCents, opened.held.length], [false, false, 4220, 1]);

  // The refund asks about the pickup, as with discounts off, and gives back what was paid.
  settle();
  const noAnswer = await ask(owner, 'POST', `/v1/pro-shop/sales/${ref}/refund`, { returnKey: 'return-' + pressKey(), lines: [{ from: opened.held[0].id, qty: 1 }], expectedCents: 4220, restock: true, reason: 'Changed their mind', confirm: true });
  assert.deepEqual([noAnswer.status, noAnswer.body.error.code], [400, 'ask_order']);
  const back = await ask(owner, 'POST', `/v1/pro-shop/sales/${ref}/refund`, { returnKey: 'return-' + pressKey(), lines: [{ from: opened.held[0].id, qty: 1, order: 'cancel' }], expectedCents: 4220, restock: true, reason: 'Changed their mind', confirm: true });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.amountCents, 4220);
  assert.equal((await ordersPage()).find(one => one.id === line.id)!.status, 'canceled');
  assert.deepEqual([await shelf(), await freeAt(pool as any, GLOVES, 'waunakee')], [3, 3], 'the piece stays on the shelf to sell');
  assert.deepEqual(discountSql(), [], 'the Sales tab and the refund read no discount table for an app order');
  assert.deepEqual([await count('shop_discount_sales'), await count('shop_discount_uses')], [0, 0]);
});

test('one shelf: a piece held for an app order and a free item at the register both count once', async () => {
  const paid = await order();
  assert.equal(paid.res.body.status, 'paid', JSON.stringify(paid.res.body));
  const [held] = await ordersPage();
  assert.deepEqual([await shelf(), await freeAt(pool as any, GLOVES, 'waunakee')], [3, 2]);

  // A free pair at the register, with the rule. No card call. One piece leaves the shelf at the sale.
  const key = posKey();
  const lines = [{ refId: 'both-gloves', description: 'Sparring Gloves', qty: 1, variant: '', stockLine: 0 }];
  await good(stockStep(desk, key, 'start', { method: 'none', free: true, locationId: 'waunakee', buyerName: 'Riley Sample', lines: [{ itemId: GLOVES, name: 'Sparring Gloves', variant: '', qty: 1 }] }));
  const free = await good(ask(desk, 'POST', '/v1/pro-shop/discounts/free-sale', { saleKey: key, locationId: 'waunakee', memberId: MEMBER, lines, discounts: [{ line: 0, ruleId: freeRule }] }));
  assert.deepEqual([free.done, free.subtotalCents, free.discountCents, free.taxCents, free.totalCents], [true, 4000, 4000, 0, 0]);
  await good(stockStep(desk, key, 'finish'));
  assert.deepEqual(charges(), ['42.20'], 'only the app order reached the card');
  assert.deepEqual([await shelf(), await freeAt(pool as any, GLOVES, 'waunakee')], [2, 1], 'the free pair came off the count, and the held piece is still held');
  assert.deepEqual((await ordersPage()).map(line => [line.id, line.status, line.fromApp]), [[held.id, 'received', true]], 'the free sale put nothing on Orders and did not touch the app order');

  // The family picks up. The held piece comes off the count once.
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/desk/status', { ids: [held.id], status: 'picked_up' })).status, 200);
  assert.deepEqual([await shelf(), await freeAt(pool as any, GLOVES, 'waunakee')], [1, 1]);

  // The free pair is taken back and put on the shelf. The app order and its payment are as they were.
  const taken = await good(ask(giver, 'POST', `/v1/pro-shop/discounts/sales/${key}/void`, { reason: 'Wrong size', restock: true, stockLines: [0] }));
  assert.equal(taken.voided, 1);
  assert.equal(await shelf(), 2);
  assert.deepEqual(await one(`select status from shop_app_orders o join pro_shop_sale_stock s on s.sale_key = o.sale_key where o.sale_key = $1`, [paid.key]), { status: 'done' });
  assert.equal((await ordersPage()).find(line => line.id === held.id)!.status, 'picked_up');
  assert.deepEqual((await pool.query(`select sale_key from shop_discount_sales`)).rows, [{ sale_key: key }], 'the only discount record is the register sale');
});

test('Sales to finish with discounts on: an app order answers as before, and it never needs or gets a discount record', async () => {
  // One order whose answer was lost, and one that was paid and is put back on the list.
  gateway.answer = 'drop';
  const unsure = await order({}, BAG);
  gateway.answer = 'approve';
  assert.deepEqual([unsure.res.status, unsure.res.body.status], [202, 'checking']);
  const paid = await order();
  assert.equal(paid.res.body.status, 'paid', JSON.stringify(paid.res.body));
  await pool.query(`update pro_shop_sale_stock set status = 'open', closed_at = null, created_at = now() - interval '5 minutes'`);

  const list = (await good(ask(desk, 'GET', '/v1/pro-shop/sales/unfinished'))).sales as Row[];
  const row = (key: string) => list.find(sale => sale.saleKey === key)!;
  assert.deepEqual([row(paid.key).fromApp, row(paid.key).paid, 'note' in row(paid.key)], [true, true, false]);
  assert.deepEqual([row(unsure.key).fromApp, row(unsure.key).paid, 'note' in row(unsure.key)], [true, false, false], 'not taken for a free sale that was not finished');

  // The same answers as with discounts off.
  const kept = await stockStep(desk, paid.key, 'drop');
  assert.deepEqual([kept.status, kept.body.error.code, kept.body.error.message], [409, 'paid_in_app', 'This was paid in the app. Press Update stock, or refund it on Sales.']);
  const notDesk = await stockStep(desk, unsure.key, 'drop');
  assert.deepEqual([notDesk.status, notDesk.body.error.message], [403, 'Ask an owner or a manager to look this payment up under Billing, Charges to check. Nothing was changed.']);
  const notYet = await stockStep(manager, unsure.key, 'finish');
  assert.deepEqual([notYet.status, notYet.body.error.code], [409, 'charge_unclear']);
  asked.length = 0;
  const done = await good(stockStep(desk, paid.key, 'finish'));
  assert.deepEqual([done.done, done.queued.map((line: Row) => [line.status, line.fromApp])], [true, [['received', true]]]);
  assert.deepEqual(discountSql(), [], 'Update stock on an app order asks for no discount record');
  assert.equal(await shelf(), 3, 'nothing left the shelf');

  // The register cannot use an app order's number for a sale, free or not, and its items are never the base of a discount.
  for (const more of [{ method: 'none', free: true }, { method: 'card' }]) {
    const start = await stockStep(desk, paid.key, 'start', { ...more, locationId: 'waunakee', buyerName: 'Riley Sample', lines: [{ itemId: GLOVES, name: 'Sparring Gloves', variant: '', qty: 1 }] });
    assert.deepEqual([start.status, start.body.error.code], [400, 'bad_key']);
  }
  const lines = [{ refId: 'both-gloves', description: 'Sparring Gloves', qty: 1, variant: '', stockLine: 0 }];
  const free = await ask(desk, 'POST', '/v1/pro-shop/discounts/free-sale', { saleKey: paid.key, locationId: 'waunakee', memberId: MEMBER, lines, discounts: [{ line: 0, ruleId: freeRule }] });
  assert.deepEqual([free.status, free.body.error.code], [400, 'bad_key']);
  assert.ok(await one(`select 1 as there from pro_shop_sale_stock where sale_key = $1`, [paid.key]));
  assert.equal(await savedSale(pool as any, paid.key), null);
  const taken = await ask(giver, 'POST', `/v1/pro-shop/discounts/sales/${paid.key}/void`, { reason: 'Wrong size', restock: true, stockLines: [0] });
  assert.equal(taken.status, 404);

  assert.deepEqual(charges(), ['31.65', '42.20'], 'nothing here reached the card again');
  assert.deepEqual([await count('shop_discount_sales'), await count('shop_discount_uses')], [0, 0]);
});
