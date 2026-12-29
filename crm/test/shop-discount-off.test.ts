/**
 * With crm_feature_flags.shop_discounts off, the register works as it did before the discount
 * rules: the price, the card charge, cash, the stock step, the receipt and the Sales tab. What the
 * page sends about discounts is ignored, and the discount tables are not read on the sale path.
 * A real database, the real router, and a pretend Authorize.net. Invented people only.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { priceSale } from '../src/sale-pricing.ts';
import { finishPaidSales } from '../src/shop-sales.ts';
import { call, clearMoney, closeDesk, desk, FAMILY, gateway, MEMBER, openDesk, owner, pool, saveCard, TODAY } from './money-desk.ts';

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const count = async (sql: string) => Number((await pool.query(`select count(*)::int as n from ${sql}`)).rows[0].n);
const good = async (res: Promise<{ status: number; body: any }>) => { const got = await res; assert.equal(got.status, 200, JSON.stringify(got.body)); return got.body; };

let seq = 0;
const newKey = () => `pos-${String(++seq).padStart(16, '0')}`;
let tee = '';
let card = '';

/** Every SQL text a request sends, through the pool or a client taken from it. */
const asked: string[] = [];
const wrap = (client: any) => new Proxy(client, { get: (target, name) => (name === 'query'
  ? (sql: any, params: any) => { asked.push(String(sql?.text ?? sql)); return target.query(sql, params); }
  : typeof target[name] === 'function' ? target[name].bind(target) : target[name]) });
const spy = new Proxy({}, { get: (_t, name) => (name === 'query' ? wrap(pool).query : name === 'connect' ? async () => wrap(await pool.connect()) : typeof (pool as any)[name] === 'function' ? (pool as any)[name].bind(pool) : (pool as any)[name]) });
const watched = { pool: spy };
const discountSql = () => asked.filter(sql => /shop_discount/i.test(sql));

/** What a page with the discount rules sends. With the switch off all of it is ignored. */
const lineItems = [{ kind: 'item', category: 'retail', description: 'Team Tee · M', amountCents: 2500, qty: 1, refId: 'tee', variant: 'M', stockLine: 0 }];
const discounts = [{ line: 0, manual: { kind: 'free' }, reason: 'Should be ignored' }, { line: 0, ruleId: '00000000-0000-4000-8000-00000000d15c' }];
const stockLines = () => [{ itemId: tee, name: 'Team Tee', variant: 'M', qty: 1 }];
const stock = (who: string, action: string, saleKey: string, over: Record<string, unknown> = {}) => call(who, 'POST', '/v1/pro-shop/sales/stock', { action, saleKey, ...over }, watched);
const start = (who: string, saleKey: string, method: string) => stock(who, 'start', saleKey, { method, locationId: 'waunakee', buyerName: 'Riley Sample', lines: stockLines() });
const shelf = async () => (await one(`select qty from pro_shop_location_stock where item_id = $1 and location_id = 'waunakee'`, [tee])).qty;

before(async () => {
  await openDesk('crm_shop_discount_off_test');
  card = await saveCard(FAMILY, 'waunakee', '0001');
  tee = String((await one(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ('tee', 'Team Tee', 'lvlup', 'Apparel', 'Sample', 2500, array['studio_pickup'], '[{"label":"M"}]'::jsonb, 1, 0) returning id::text as id`)).id);
  assert.equal((await one(`select enabled from crm_feature_flags where key = 'shop_discounts'`)).enabled, false);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['pro_shop_sale_stock', 'pro_shop_desk_lines', 'pro_shop_stock_moves']) await pool.query(`delete from ${table}`);
  await pool.query(`insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', 5) on conflict (item_id, location_id) do update set qty = 5`, [tee]);
  asked.length = 0;
});

test('off: the price of a sale is worked out as before, and the old promo codes are still what a code means', async () => {
  const lines = [{ kind: 'item', category: 'retail', description: 'Team Tee · M', amountCents: 1, qty: 1, refId: 'tee', taxable: true, lineTotalCents: 1 }];
  const sale = await priceSale(spy as any, { lines, locationId: 'waunakee', on: TODAY });
  assert.deepEqual(sale, {
    lines: [{ ...lines[0], amountCents: 2500, lineTotalCents: 2500, taxCents: 138, feeCents: 0 }],
    subtotalCents: 2500, discountCents: 0, promoCode: null, priceCents: 2500, taxRateMilli: 5500, taxCents: 138, totalCents: 2638,
  });
  // A typed code goes to the old promo table, not to the discount rules.
  const old = await priceSale(spy as any, { lines, locationId: 'waunakee', promoCode: 'NOSUCHCODE', on: TODAY }).catch(err => err.code);
  assert.equal(typeof old, 'string');
  const key = newKey();
  await good(start(desk, key, 'card'));
  const viaCharge = await call(desk, 'POST', '/v1/pos/charge', { memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, lineItems, promoCode: 'NOSUCHCODE', discounts, idempotencyKey: key, expectedTotalCents: 2638 }, watched);
  assert.equal(viaCharge.body.error.code, old);
  assert.ok(asked.some(sql => /shop_promo_codes/.test(sql)));
  assert.deepEqual(discountSql(), []);
  assert.equal(gateway.sent.length, 0);
});

test('off: a card sale charges the full price, whatever the page says about discounts', async () => {
  const key = newKey();
  await good(start(desk, key, 'card'));
  const body = await good(call(desk, 'POST', '/v1/pos/charge', { memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, lineItems, discounts, idempotencyKey: key, expectedTotalCents: 2638 }, watched));
  assert.deepEqual([body.charged, body.subtotalCents, body.discountCents, body.taxCents, body.totalCents], [true, 2500, 0, 138, 2638]);
  // The lines in the answer are as before: no amount off, no discount.
  assert.deepEqual(Object.keys(body.draft.lines[0]).sort(), ['amountCents', 'category', 'categoryLabel', 'description', 'feeCents', 'kind', 'lineTotalCents', 'qty', 'refId', 'taxCents', 'taxable'].sort());
  assert.deepEqual(gateway.sent.filter(row => row.name === 'createTransactionRequest').map(row => row.body.transactionRequest.amount), ['26.38']);
  assert.deepEqual(await one(`select amount_cents, tax_cents, total_cents from manual_payments where claim_key = $1`, [key]), { amount_cents: 2500, tax_cents: 138, total_cents: 2638 });
  await good(stock(desk, 'finish', key));
  assert.equal(await shelf(), 4);
  // The receipt is the one from before.
  assert.match(gateway.emails.at(-1)!.text, /Team Tee · M: \$25\.00\n\nSubtotal: \$25\.00\nSales tax: \$1\.38\nTotal: \$26\.38/);
  assert.doesNotMatch(gateway.emails.at(-1)!.text, /Was |Retail price/);
  // The only question about discounts is the receipt asking for lines to list. There are none.
  assert.deepEqual([...new Set(discountSql().map(sql => /from (shop_discount_\w+)/.exec(sql)?.[1]))], ['shop_discount_uses']);
  assert.equal(await count('shop_discount_sales'), 0);
  assert.equal(await count('shop_discount_uses'), 0);
});

test('off: cash is recorded at the full price', async () => {
  const key = newKey();
  await good(start(owner, key, 'cash'));
  const got = await call(owner, 'POST', '/v1/pos/manual-payment', { register: true, saleKey: key, memberId: MEMBER, locationId: 'waunakee', method: 'cash', paidOn: TODAY, lineItems, discounts, expectedTotalCents: 2638 }, watched);
  assert.deepEqual([got.body.persisted, got.body.subtotalCents, got.body.discountCents, got.body.taxCents, got.body.totalCents], [true, 2500, 0, 138, 2638], JSON.stringify(got.body));
  assert.deepEqual(await one(`select amount_cents, tax_cents, total_cents from manual_payments where claim_key = $1`, ['cash:' + key]), { amount_cents: 2500, tax_cents: 138, total_cents: 2638 });
  await good(stock(owner, 'finish', key));
  assert.equal(await shelf(), 4);
  assert.deepEqual([...new Set(discountSql().map(sql => /from (shop_discount_\w+)/.exec(sql)?.[1]))], ['shop_discount_uses']);
  assert.equal(await count('shop_discount_uses'), 0);
});

test('off: the stock step, the unfinished list and the daily finish work as before', async () => {
  // A sale with no charge needs nothing more, as before.
  const none = newKey();
  await good(start(desk, none, 'none'));
  assert.deepEqual(await good(stock(desk, 'finish', none)).then(body => [body.done, body.items?.length ?? 0]), [true, 1]);
  assert.equal(await shelf(), 4);
  // A finish that carries the cart rewrites an open sale, as before.
  const rewritten = newKey();
  await good(start(desk, rewritten, 'none'));
  await good(stock(desk, 'finish', rewritten, { method: 'none', locationId: 'waunakee', buyerName: 'Riley Sample', lines: [{ itemId: tee, name: 'Team Tee', variant: 'M', qty: 2 }] }));
  assert.equal(await shelf(), 2);
  // A sale can be removed from the list.
  const dropped = newKey();
  await good(start(desk, dropped, 'none'));
  await good(stock(desk, 'drop', dropped));
  // The unfinished list has no new field, and a sale with no charge reads as paid.
  const waiting = newKey();
  await good(start(desk, waiting, 'none'));
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 hours' where sale_key = $1`, [waiting]);
  const listed = (await good(call(desk, 'GET', '/v1/pro-shop/sales/unfinished', undefined, watched))).sales;
  assert.deepEqual(listed.map((sale: any) => [sale.saleKey, sale.method, sale.paid, 'note' in sale]), [[waiting, 'none', true, false]]);
  // The daily job leaves a sale with no payment alone, as before.
  assert.deepEqual(await finishPaidSales(spy as any), { found: 0, finished: 0 });
  // The Sales tab lists the free sales as before, with nothing new on a row.
  const sales = (await good(call(owner, 'GET', '/v1/pro-shop/sales', undefined, watched))).sales;
  assert.deepEqual(sales.map((sale: any) => [sale.method, sale.methodLabel, 'discount' in sale, 'discountNote' in sale]), [['free', 'No charge', false, false], ['free', 'No charge', false, false]]);
  assert.deepEqual(discountSql(), []);
});

test('off: the free sale, Take back and the free order email are refused, and nothing is written', async () => {
  const key = newKey();
  await good(start(desk, key, 'none'));
  const refusedOff = async (path: string, body: Record<string, unknown>, words: RegExp) => {
    const got = await call(owner, 'POST', '/v1/pro-shop/discounts' + path, body, watched);
    assert.deepEqual([got.status, got.body?.error?.code], [409, 'discounts_off'], JSON.stringify(got.body));
    assert.match(got.body.error.message, words);
  };
  await refusedOff('/free-sale', { saleKey: key, locationId: 'waunakee', lines: [{ refId: 'tee', qty: 1, variant: 'M', stockLine: 0 }], discounts }, /^Discounts are not on yet\. Nothing was taken off the shelf\.$/);
  await refusedOff(`/sales/${key}/void`, { reason: 'Wrong size' }, /^Discounts are not on yet\. Nothing was changed\.$/);
  await refusedOff(`/sales/${key}/email`, { sendKey: 'send-0001' }, /^Discounts are not on yet\. Nothing was changed\.$/);
  assert.deepEqual(discountSql(), []);
  assert.equal(await count('shop_discount_sales'), 0);
  assert.equal(await count(`audit_log where action like 'shop_%'`), 0);
  assert.equal(gateway.emails.length, 0);
  assert.equal(gateway.sent.length, 0);
});
