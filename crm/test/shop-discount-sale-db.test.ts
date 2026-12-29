/**
 * A paid Pro Shop sale with discounts, and taking a free item back, on a real database through the
 * real router with a pretend Authorize.net: the price to the cent, the ledger rows, the discounts
 * held for a card and settled after it answered, refunds, the receipt, the Sales tab, and Take back.
 * Invented people only. No network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { withTx } from '../src/query.ts';
import { withDiscounts } from '../src/sale-receipt.ts';
import { settleHeldDiscounts } from '../src/shop-discount-store.ts';
import { cancelOpenDeskLine, handOverFromShelf } from '../src/shop-desk-moves.ts';
import { call, clearMoney, closeDesk, desk, gateway, login, manager, MEMBER, openDesk, owner, pool, saveCard, TODAY, FAMILY } from './money-desk.ts';

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const count = async (sql: string, params: unknown[] = []) => Number((await pool.query(`select count(*)::int as n from ${sql}`, params)).rows[0].n);
const flag = (key: string, on: boolean) => pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const good = async (res: Promise<{ status: number; body: any }>) => { const got = await res; assert.equal(got.status, 200, JSON.stringify(got.body)); return got.body; };
const refused = async (res: Promise<{ status: number; body: any }>, status: number, code: string, words?: RegExp) => {
  const got = await res;
  assert.deepEqual([got.status, got.body?.error?.code], [status, code], JSON.stringify(got.body));
  if (words) assert.match(got.body.error.message, words);
};

let seq = 0;
const newKey = (name = 'pos') => `${name}-${String(++seq).padStart(16, '0')}`;
const item: Record<string, string> = {};
const names: Record<string, string> = {};
let card = '';
let freeRule = '';
let tenOff = '';
let once = '';

type Line = { kind: 'item'; category: 'retail'; refId: string; description: string; amountCents: number; qty: number; variant: string; stockLine: number };
/** What the register sends. The amount is a placeholder the server replaces with the catalog price. */
const cart = (...lines: Array<[sku: string, qty?: number, variant?: string]>): Line[] => lines.map(([sku, qty = 1, variant = ''], index) => ({
  kind: 'item', category: 'retail', refId: sku, description: names[sku] + (variant ? ' · ' + variant : ''), amountCents: 1, qty, variant, stockLine: index,
}));
const stockOf = (lines: Line[]) => lines.map(line => ({ itemId: item[line.refId], name: names[line.refId], variant: line.variant, qty: line.qty }));
const stock = (who: string, action: string, saleKey: string, over: Record<string, unknown> = {}) => call(who, 'POST', '/v1/pro-shop/sales/stock', { action, saleKey, ...over });
const start = (who: string, saleKey: string, lines: Line[], method: string) => stock(who, 'start', saleKey, {
  method, locationId: 'waunakee', buyerName: 'Riley Sample', lines: stockOf(lines), ...(method === 'none' ? { free: true } : {}),
});
const charge = (saleKey: string, lines: Line[], expectedTotalCents: number, over: Record<string, unknown> = {}, opts = {}) => call(desk, 'POST', '/v1/pos/charge', {
  memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, lineItems: lines, idempotencyKey: saleKey, expectedTotalCents, ...over,
}, opts);
const cash = (saleKey: string, lines: Line[], expectedTotalCents: number, over: Record<string, unknown> = {}) => call(owner, 'POST', '/v1/pos/manual-payment', {
  register: true, saleKey, memberId: MEMBER, locationId: 'waunakee', method: 'cash', paidOn: TODAY, lineItems: lines, expectedTotalCents, ...over,
});
/** Cash that was taken and saved. */
const paidCash = async (saleKey: string, lines: Line[], expectedTotalCents: number, over: Record<string, unknown> = {}) => {
  const got = await cash(saleKey, lines, expectedTotalCents, over);
  assert.equal(got.body?.persisted, true, JSON.stringify(got.body));
  return got.body;
};
const freeSale = (who: string, saleKey: string, lines: Line[], discounts: unknown[]) => call(who, 'POST', '/v1/pro-shop/discounts/free-sale', { saleKey, locationId: 'waunakee', memberId: MEMBER, lines, discounts });
const takeBack = (who: string, saleKey: string, body: Record<string, unknown>) => call(who, 'POST', `/v1/pro-shop/discounts/sales/${saleKey}/void`, body);
const shelf = async (sku: string) => (await one(`select qty from pro_shop_location_stock where item_id = $1 and location_id = 'waunakee'`, [item[sku]]))?.qty ?? null;
const setShelf = (sku: string, qty: number) => pool.query(
  `insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', $2) on conflict (item_id, location_id) do update set qty = excluded.qty`, [item[sku], qty]);
const uses = async (saleKey: string) => (await pool.query(`select stock_line, rule_name, status, off_cents, paid_cents, void_by from shop_discount_uses where sale_key = $1 order by stock_line`, [saleKey])).rows;
const saleStatus = async (saleKey: string) => (await one(`select status from shop_discount_sales where sale_key = $1`, [saleKey]))?.status ?? null;
const ledger = async (saleKey: string) => (await pool.query(
  `select description, qty, amount_cents, tax_cents, fee_cents, total_cents, method from manual_payments where claim_key in ($1, 'cash:' || $1) and entry_type = 'payment' order by line_no`, [saleKey])).rows;
const refOf = async (saleKey: string) => String((await one(`select payment_ref from manual_payments where claim_key in ($1, 'cash:' || $1) and entry_type = 'payment' limit 1`, [saleKey])).payment_ref);
const orders = async () => (await pool.query(`select request_key, status, qty from pro_shop_desk_lines order by request_key`)).rows;
const ruleBody = (over: Record<string, unknown> = {}) => ({
  locationId: 'waunakee', name: 'Team night', code: '', kind: 'percent', percent: 10, appliesTo: 'all', brand: 'lvlup', locationIds: [], audience: 'anyone', planGroups: [],
  perMemberLimit: null, totalLimit: null, piecesPerUse: null, startsOn: null, endsOn: null, applyRoles: ['front_desk', 'coach', 'school_lead'],
  reasonRequired: false, emailFamily: false, active: true, targets: [], ...over,
});
const save = async (over: Record<string, unknown>) => String((await good(call(owner, 'POST', '/v1/pro-shop/discounts', ruleBody(over)))).id);

/** A free weapon and a shirt at 10% off: $45.00 off, $2.50 off, $22.50 to pay, $1.24 tax, $23.74. */
const MIXED = () => ({ lines: cart(['weapon', 1, 'Youth'], ['tee', 1, 'M']), discounts: [{ line: 0, ruleId: freeRule }, { line: 1, ruleId: tenOff }], total: 2374 });

before(async () => {
  await openDesk('crm_shop_discount_sale_test');
  card = await saveCard(FAMILY, 'waunakee', '0001');
  const add = async (sku: string, name: string, category: string, cents: number, variants: string[]) => {
    names[sku] = name;
    item[sku] = String((await one(
      `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
       values ($1, $2, 'lvlup', $3, 'Sample', $4, array['studio_pickup'], $5::jsonb, 1, 0) returning id::text as id`, [sku, name, category, cents, JSON.stringify(variants)])).id);
  };
  await add('weapon', 'Combat Weapon Dragon', 'Weapons', 4500, ['Youth', 'Adult']);
  await add('rare', 'Combat Weapon Rare', 'Weapons', 4500, ['Youth']);
  await add('tee', 'Team Tee', 'Apparel', 2500, ['S', 'M']);
  await flag('shop_discounts', true);
  freeRule = await save({ name: 'Free weapon', kind: 'comp', percent: null, appliesTo: 'chosen', targets: [{ target: 'item', itemId: item.weapon }, { target: 'item', itemId: item.rare }] });
  tenOff = await save({});
  once = await save({ name: 'One free weapon', kind: 'comp', percent: null, appliesTo: 'chosen', targets: [{ target: 'item', itemId: item.weapon }], audience: 'members', perMemberLimit: 1, piecesPerUse: 1 });
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['pro_shop_returns', 'shop_discount_uses', 'shop_discount_sales', 'pro_shop_sale_stock', 'pro_shop_desk_lines', 'pro_shop_stock_moves']) await pool.query(`delete from ${table}`);
  for (const [sku, qty] of [['weapon', 3], ['rare', 0], ['tee', 5]] as const) await setShelf(sku, qty);
});

test('a mixed card sale: priced to the cent, one ledger row, discounts held for the card and done after it', async () => {
  const key = newKey();
  const { lines, discounts, total } = MIXED();
  // A discount needs the items the register saved.
  await refused(charge(key, lines, total, { discounts }), 409, 'discount_needs_sale', /^A discount needs a sale at the register\. Nothing was charged\.$/);
  await good(start(desk, key, lines, 'card'));
  // The total the page shows must be the server's.
  await refused(charge(key, lines, 2638, { discounts }), 409, 'total_changed', /The total is now \$23\.74/);
  assert.equal(await saleStatus(key), null);
  const body = await good(charge(key, lines, total, { discounts }));
  assert.deepEqual([body.charged, body.subtotalCents, body.discountCents, body.taxCents, body.feeCents, body.totalCents], [true, 7000, 4750, 124, 0, 2374]);
  assert.deepEqual(body.draft.lines.map((line: any) => [line.lineTotalCents, line.offCents, line.discount?.name]), [[0, 4500, 'Free weapon'], [2250, 250, 'Team night']]);
  // One charge, for the discounted amount.
  const sent = gateway.sent.filter(row => row.name === 'createTransactionRequest');
  assert.deepEqual(sent.map(row => row.body.transactionRequest.amount), ['23.74']);
  // The ledger has the paid line only. A $0 line is never a ledger row.
  assert.deepEqual(await ledger(key), [{ description: 'Team Tee · M', qty: 1, amount_cents: 2250, tax_cents: 124, fee_cents: 0, total_cents: 2374, method: 'card' }]);
  assert.equal(await saleStatus(key), 'done');
  assert.deepEqual(await uses(key), [
    { stock_line: 0, rule_name: 'Free weapon', status: 'applied', off_cents: 4500, paid_cents: 0, void_by: null },
    { stock_line: 1, rule_name: 'Team night', status: 'applied', off_cents: 250, paid_cents: 2250, void_by: null },
  ]);
  // The receipt lists what came off, and the free item at $0.00.
  const mail = gateway.emails.at(-1)!;
  assert.match(mail.text, /Team Tee · M: \$22\.50\n- Was \$25\.00\. Team night −\$2\.50\.\nCombat Weapon Dragon · Youth: \$0\.00\n- Retail price \$45\.00\. Free weapon\.\n\nSubtotal: \$22\.50\nSales tax: \$1\.24\nTotal: \$23\.74/);
  // The same charge again answers the first result and charges nothing.
  const again = await good(charge(key, lines, total, { discounts }));
  assert.equal(again.charged, true);
  assert.equal(gateway.sent.filter(row => row.name === 'createTransactionRequest').length, 1);
  assert.equal(await count('shop_discount_uses'), 2);
  // The stock step: both pieces leave the shelf.
  await good(stock(desk, 'finish', key));
  assert.deepEqual([await shelf('weapon'), await shelf('tee')], [2, 4]);
  // The Sales tab shows the discount on the row and on the sale.
  const row = (await good(call(owner, 'GET', '/v1/pro-shop/sales'))).sales.find((sale: any) => sale.paymentRef);
  assert.deepEqual(row.discount, { saleKey: key, retailCents: 7000, discountCents: 4750, discountNames: ['Free weapon', 'Team night'], discountReasons: [], takenBack: false });
  const opened = (await good(call(owner, 'GET', `/v1/pro-shop/sales/${row.paymentRef}`))).sale;
  assert.deepEqual(opened.lines.map((line: any) => [line.description, line.amountCents, line.wasCents, line.discountCents, line.discountName]), [['Team Tee · M', 2250, 2500, 250, 'Team night']]);
  assert.deepEqual(opened.discounts.map((use: any) => [use.itemName, use.free, use.listCents, use.offCents, use.ruleName, use.status]),
    [['Combat Weapon Dragon', true, 4500, 4500, 'Free weapon', 'applied'], ['Team Tee', false, 2500, 250, 'Team night', 'applied']]);
});

test('a decline lets the discounts go, and cash under the same sale number takes them', async () => {
  const key = newKey();
  const { lines, discounts, total } = MIXED();
  await good(start(desk, key, lines, 'card'));
  gateway.answer = 'decline';
  const declined = (await charge(key, lines, total, { discounts })).body;
  assert.deepEqual([declined.charged, declined.error?.code], [false, 'charge_declined']);
  assert.equal(await saleStatus(key), 'void');
  assert.deepEqual((await uses(key)).map(use => [use.status, use.void_by]), [['void', 'system:not_paid'], ['void', 'system:not_paid']]);
  assert.deepEqual(await ledger(key), []);
  // The family pays cash instead. The discounts are written with the money, in one step.
  gateway.answer = 'approve';
  await good(start(owner, key, lines, 'cash'));
  const paid = await paidCash(key, lines, total, { discounts });
  assert.deepEqual([paid.persisted, paid.subtotalCents, paid.discountCents, paid.taxCents, paid.totalCents], [true, 7000, 4750, 124, 2374]);
  assert.deepEqual(await ledger(key), [{ description: 'Team Tee · M', qty: 1, amount_cents: 2250, tax_cents: 124, fee_cents: 0, total_cents: 2374, method: 'cash' }]);
  assert.equal(await saleStatus(key), 'done');
  assert.deepEqual((await uses(key)).map(use => [use.status, use.void_by]), [['applied', null], ['applied', null]]);
  await good(stock(owner, 'finish', key));
  assert.deepEqual([await shelf('weapon'), await shelf('tee')], [2, 4]);
});

test('an unclear charge keeps its discounts held, past the daily step, and counts toward the limit', async () => {
  const key = newKey();
  const lines = cart(['weapon', 1, 'Youth'], ['tee', 1, 'M']);
  const discounts = [{ line: 0, ruleId: once }];
  await good(start(desk, key, lines, 'card'));
  gateway.answer = 'drop';
  const lost = await charge(key, lines, 2638, { discounts });
  assert.notEqual(lost.body.charged, true);
  assert.equal(await saleStatus(key), 'held');
  assert.deepEqual((await uses(key)).map(use => use.status), ['held']);
  // Nobody knows if the card was charged, so the daily step leaves it, however old it is.
  await pool.query(`update shop_discount_sales set created_at = now() - interval '2 days' where sale_key = $1`, [key]);
  const step = await settleHeldDiscounts(pool);
  assert.deepEqual([step.done, step.voided], [0, 0]);
  assert.equal(await saleStatus(key), 'held');
  // The one free weapon of this student is spoken for, at another register too.
  gateway.answer = 'approve';
  const other = newKey();
  await good(start(desk, other, lines, 'card'));
  await refused(charge(other, lines, 2638, { discounts }), 409, 'discount_used');
  assert.equal(gateway.sent.filter(row => row.name === 'createTransactionRequest').length, 1);
  // The held sale keeps its items.
  await good(start(desk, key, cart(['tee', 4, 'M']), 'card'));
  assert.equal((await one(`select jsonb_array_length(lines) as n from pro_shop_sale_stock where sale_key = $1`, [key])).n, 2);
});

test('a charge that never starts leaves no hold', async () => {
  const key = newKey();
  const { lines, discounts, total } = MIXED();
  await good(start(desk, key, lines, 'card'));
  // The database refuses the card claim, so no card is asked.
  const breaks = (sql: string) => /insert into billing_gateway_claims/i.test(sql);
  const wrap = (client: any) => new Proxy(client, { get: (target, name) => (name === 'query' ? (sql: any, params: any) => (breaks(String(sql?.text ?? sql)) ? Promise.reject(new Error('claims are down')) : target.query(sql, params)) : typeof target[name] === 'function' ? target[name].bind(target) : target[name]) });
  const broken = new Proxy(pool, { get: (target: any, name) => (name === 'query' ? wrap(target).query : name === 'connect' ? async () => wrap(await target.connect()) : typeof target[name] === 'function' ? target[name].bind(target) : target[name]) });
  const got = await charge(key, lines, total, { discounts }, { pool: broken }).catch(() => ({ status: 500, body: {} as any }));
  assert.notEqual(got.body.charged, true);
  assert.equal(gateway.sent.filter(row => row.name === 'createTransactionRequest').length, 0);
  assert.equal(await count('billing_gateway_claims'), 0);
  assert.equal(await saleStatus(key), 'void');
  assert.deepEqual((await uses(key)).map(use => [use.status, use.void_by]), [['void', 'system:not_paid'], ['void', 'system:not_paid']]);
});

test('discounts let go as not paid come back when the payment shows up later', async () => {
  const key = newKey();
  const { lines, discounts, total } = MIXED();
  await good(start(desk, key, lines, 'card'));
  gateway.answer = 'decline';
  assert.equal((await charge(key, lines, total, { discounts })).body.charged, false);
  assert.equal(await saleStatus(key), 'void');
  // The payment is found later and saved under the same sale number, for the same amounts.
  await pool.query(
    `insert into manual_payments (payment_ref, location_id, paid_on, amount_cents, tax_cents, kind, method, method_label, claim_key, description, ref_id, qty, source)
     values (gen_random_uuid(), 'waunakee', $1, 2250, 124, 'retail', 'card', 'Visa', $2, 'Team Tee · M', 'tee', 1, 'pos')`, [TODAY, key]);
  const never = () => { throw new Error('the daily step must not charge or call out'); };
  const jobs = await runDailyJobs(pool as any, {} as any, { attemptCharge: never as any, fetch: never as any });
  const step = jobs.find(job => job.job === 'shop_discounts')!;
  assert.deepEqual([step.status, (step.detail as any).back], ['done', 1]);
  assert.equal(await saleStatus(key), 'done');
  assert.deepEqual((await uses(key)).map(use => [use.status, use.void_by]), [['applied', null], ['applied', null]]);
});

test('a sale the discounts made free takes no card and no cash, and a profile payment takes no discount', async () => {
  const key = newKey();
  const lines = cart(['weapon', 1, 'Youth']);
  const discounts = [{ line: 0, ruleId: freeRule }];
  await good(start(desk, key, lines, 'card'));
  await refused(charge(key, lines, 0, { discounts }), 409, 'nothing_to_pay', /^Nothing to pay\. Press Finish\. Nothing was charged\.$/);
  await good(start(owner, key, lines, 'cash'));
  await refused(cash(key, lines, 0, { discounts }), 409, 'nothing_to_pay', /^Nothing to pay\. Press Finish\. Nothing was recorded\.$/);
  // A payment taken on a profile has no sale at the register behind it.
  await refused(cash(key, lines, 0, { discounts, register: false, saleKey: undefined }), 409, 'discount_needs_sale', /^A discount needs a sale at the register\. Nothing was recorded\.$/);
  assert.equal(gateway.sent.length, 0);
  assert.equal(await count('manual_payments'), 0);
  assert.equal(await count('shop_discount_sales'), 0);
});

test('a refund of a discounted line gives back what was paid, and the free line stays as it was', async () => {
  const key = newKey();
  const { lines, discounts, total } = MIXED();
  await good(start(owner, key, lines, 'cash'));
  await paidCash(key, lines, total, { discounts });
  await good(stock(owner, 'finish', key));
  const ref = await refOf(key);
  const sale = (await good(call(owner, 'GET', `/v1/pro-shop/sales/${ref}`))).sale;
  // Only the paid piece can be returned here. The free one is not a paid line.
  assert.deepEqual(sale.held.map((piece: any) => piece.name), ['Team Tee']);
  const refund = (expectedCents: number) => call(owner, 'POST', `/v1/pro-shop/sales/${ref}/refund`, {
    returnKey: newKey('return'), lines: [{ from: sale.held[0].id, qty: 1 }], expectedCents, restock: true, reason: 'Wrong size', confirm: true,
  });
  // Never the retail price.
  assert.equal((await refund(2638)).status, 409);
  await good(refund(2374));
  assert.equal(await shelf('tee'), 5);
  assert.equal(await shelf('weapon'), 2);
  // The daily step marks the paid line returned. The free weapon is still given.
  assert.equal((await settleHeldDiscounts(pool)).returned, 1);
  assert.deepEqual((await uses(key)).map(use => [use.stock_line, use.status, use.void_by]), [[0, 'applied', null], [1, 'void', 'system:returned']]);
});

test('a free piece and a paid piece of the same item, both on order: a refund cancels the paid piece only', async () => {
  const key = newKey();
  const lines = cart(['rare', 1, 'Youth'], ['rare', 1, 'Youth']);
  await good(start(owner, key, lines, 'cash'));
  // $45.00 and its tax for the second one.
  await paidCash(key, lines, 4748, { discounts: [{ line: 0, ruleId: freeRule }] });
  await good(stock(owner, 'finish', key));
  assert.deepEqual(await orders(), [{ request_key: `sale:${key}:0`, status: 'needs_ordering', qty: 1 }, { request_key: `sale:${key}:1`, status: 'needs_ordering', qty: 1 }]);
  const ref = await refOf(key);
  const sale = (await good(call(owner, 'GET', `/v1/pro-shop/sales/${ref}`))).sale;
  assert.equal(sale.held.length, 1);
  await good(call(owner, 'POST', `/v1/pro-shop/sales/${ref}/refund`, { returnKey: newKey('return'), lines: [{ from: sale.held[0].id, qty: 1 }], expectedCents: 4748, restock: true, reason: 'Changed mind', confirm: true }));
  assert.deepEqual(await orders(), [{ request_key: `sale:${key}:0`, status: 'needs_ordering', qty: 1 }, { request_key: `sale:${key}:1`, status: 'canceled', qty: 1 }]);
  assert.deepEqual((await uses(key)).map(use => use.status), ['applied']);
});

test('take back: owners and discount managers, with a reason, once', async () => {
  const sell = async (sku: string) => {
    const key = newKey();
    const lines = cart([sku, 1, 'Youth']);
    await good(start(desk, key, lines, 'none'));
    await good(freeSale(desk, key, lines, [{ line: 0, ruleId: freeRule }]));
    return key;
  };
  // With the piece put back on the shelf.
  const first = await sell('weapon');
  await good(stock(desk, 'finish', first));
  assert.equal(await shelf('weapon'), 2);
  await refused(takeBack(desk, first, { reason: 'Wrong size', restock: true }), 403, 'forbidden', /^Only an owner or a discount manager can do this\. Nothing was changed\.$/);
  await refused(takeBack(manager, first, { reason: 'Wrong size', restock: true }), 403, 'forbidden');
  await refused(takeBack(owner, first, { restock: true }), 400, 'bad_reason', /^Type a reason of 3 to 200 letters\. Nothing was changed\.$/);
  await refused(takeBack(owner, 'pos-9999999999999999', { reason: 'Wrong size' }), 404, 'not_found');
  const back = await good(takeBack(owner, first, { reason: 'Wrong size', restock: true }));
  assert.deepEqual([back.voided, back.already, back.message], [1, false, 'Taken back. 1 went back on the shelf count.']);
  assert.equal(await shelf('weapon'), 3);
  assert.deepEqual(await one(`select status, void_by, void_reason from shop_discount_uses where sale_key = $1`, [first]), { status: 'void', void_by: 'owner@example.test', void_reason: 'Wrong size' });
  assert.equal(await saleStatus(first), 'void');
  assert.equal(await count(`audit_log where action = 'shop_discount_void' and detail->>'saleKey' = $1`, [first]), 1);
  // Twice moves nothing.
  const twice = await good(takeBack(owner, first, { reason: 'Wrong size', restock: true }));
  assert.deepEqual([twice.voided, twice.already, twice.message], [0, true, 'Already taken back.']);
  assert.equal(await shelf('weapon'), 3);
  assert.equal(await count(`audit_log where action = 'shop_discount_void'`), 1);

  // A discount manager may, and without the tick the shelf count stays.
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/admins', { email: 'desk@example.test' }));
  const discountManager = login({ email: 'desk@example.test', platformRole: 'front_desk', emailVerified: true });
  const second = await sell('weapon');
  await good(stock(desk, 'finish', second));
  assert.equal(await shelf('weapon'), 2);
  const kept = await good(takeBack(discountManager, second, { reason: 'Lost it' }));
  assert.equal(kept.message, 'Taken back. The shelf count was not changed.');
  assert.equal(await shelf('weapon'), 2);
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/admins', { email: 'desk@example.test', remove: true }));

  // Before the stock step: the sale is closed as removed and nothing leaves the shelf.
  const early = await sell('weapon');
  await refused(stock(desk, 'drop', early), 409, 'free_sale_on_record');
  await good(takeBack(owner, early, { reason: 'Rang by mistake', restock: true }));
  assert.equal((await one(`select status from pro_shop_sale_stock where sale_key = $1`, [early])).status, 'dropped');
  assert.equal(await shelf('weapon'), 2);
  await refused(stock(desk, 'finish', early), 409, 'sale_removed');

  // A piece that was still on order comes off Orders, and cannot be reopened there.
  const owed = await sell('rare');
  await good(stock(desk, 'finish', owed));
  const gone = await good(takeBack(owner, owed, { reason: 'No longer wanted', restock: true }));
  assert.deepEqual([gone.lines[0].offOrders, gone.lines[0].backOnShelf, gone.message], [1, 0, 'Taken back. 1 came off Orders. The shelf count was not changed.']);
  const line = await one(`select id::text as id, status from pro_shop_desk_lines where request_key = $1`, [`sale:${owed}:0`]);
  assert.equal(line.status, 'canceled');
  assert.equal((await call(owner, 'POST', `/v1/pro-shop/desk/${line.id}/status`, { undo: true })).status === 200, false);
  assert.equal(await shelf('rare'), 0);
});

test('take back on a line with money paid only frees the discount, and one line of a sale can be taken back alone', async () => {
  const key = newKey();
  const { lines, discounts, total } = MIXED();
  await good(start(owner, key, lines, 'cash'));
  await paidCash(key, lines, total, { discounts });
  // The stock step has not run. The other item still goes out, so it runs now, and then the weapon comes back.
  const back = await good(takeBack(owner, key, { stockLines: [0], reason: 'Wrong size', restock: true }));
  assert.deepEqual([back.voided, back.lines[0].backOnShelf], [1, 1]);
  assert.equal((await one(`select status from pro_shop_sale_stock where sale_key = $1`, [key])).status, 'done');
  assert.deepEqual([await shelf('weapon'), await shelf('tee')], [3, 4]);
  assert.equal(await saleStatus(key), 'done');
  // The paid line: no stock and no money move.
  const paid = await good(takeBack(owner, key, { stockLines: [1], reason: 'Free the limit' }));
  assert.equal(paid.message, 'Taken back. The discount came off the record. No money moved. To return the item, use Refund.');
  assert.equal(await shelf('tee'), 4);
  assert.equal((await ledger(key)).length, 1);
  assert.deepEqual((await uses(key)).map(use => use.status), ['void', 'void']);
  await refused(takeBack(owner, key, { stockLines: [7], reason: 'Wrong size' }), 404, 'not_found');
});

test('the receipt lists a discount by item, words and count, never by line number', () => {
  const use = (over: Record<string, unknown>) => ({ stockLine: 0, refId: 'tee', description: 'Team Tee · M', itemName: 'Team Tee', variant: 'M', qty: 1, listCents: 2500, offCents: 250, paidCents: 2250, ruleName: 'Team night', kind: 'percent', reason: null, status: 'applied', ...over });
  const paidLines = [{ refId: 'hoodie', description: 'Hoodie', qty: 1 }, { refId: 'tee', description: 'Team Tee · M', qty: 1 }];
  const items = [{ description: 'Hoodie', qty: 1, amountCents: 3999 }, { description: 'Team Tee · M', qty: 1, amountCents: 2250, details: ['A note'] }];
  assert.deepEqual(withDiscounts(items, paidLines, []), items);
  // The use sits at stock line 0. Its paid line is the second ledger line.
  assert.deepEqual(withDiscounts(items, paidLines, [
    use({}), use({ stockLine: 2, refId: 'weapon', description: '', itemName: 'Combat Weapon Dragon', variant: 'Youth', listCents: 4500, offCents: 4500, paidCents: 0, ruleName: 'Free weapon' }),
  ] as any), [
    { description: 'Hoodie', qty: 1, amountCents: 3999 },
    { description: 'Team Tee · M', qty: 1, amountCents: 2250, details: ['Was $25.00. Team night −$2.50.', 'A note'] },
    { description: 'Combat Weapon Dragon · Youth', qty: 1, amountCents: 0, details: ['Retail price $45.00. Free weapon.'] },
  ]);
});

test('an Orders line can be canceled while open, and a piece handed over from the shelf comes off the count once', async () => {
  const add = async (key: string, sku: string) => String((await one(
    `insert into pro_shop_desk_lines (location_id, item_id, buyer_name, item_name, variant, kind, sold_on, qty, request_key, status)
     values ('waunakee', $1, 'Riley Sample', $2, 'Youth', 'size', current_date, 1, $3, 'needs_ordering') returning id::text as id`, [item[sku], names[sku], key])).id);
  const actor = { role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, platformRole: 'front_desk' } as any;
  const a = await add('adp:0000000000000001:w', 'weapon');
  assert.equal(await withTx(pool, client => cancelOpenDeskLine(client, 'adp:0000000000000009:w', 'Declined', 'desk@example.test')), 'none');
  assert.equal(await withTx(pool, client => cancelOpenDeskLine(client, 'adp:0000000000000001:w', 'Declined', 'desk@example.test')), 'canceled');
  assert.equal(await withTx(pool, client => cancelOpenDeskLine(client, 'adp:0000000000000001:w', 'Declined', 'desk@example.test')), 'not_open');
  assert.deepEqual(await one(`select from_status, to_status, note from pro_shop_desk_events where line_id = $1`, [a]), { from_status: 'needs_ordering', to_status: 'canceled', note: 'Declined' });
  const b = await add('adp:0000000000000002:w', 'weapon');
  assert.deepEqual(await withTx(pool, client => handOverFromShelf(client, b, actor)), { taken: 1 });
  assert.equal(await shelf('weapon'), 2);
  assert.equal((await one(`select status from pro_shop_desk_lines where id = $1`, [b])).status, 'picked_up');
  // Again changes nothing.
  assert.deepEqual(await withTx(pool, client => handOverFromShelf(client, b, actor)), { taken: 0 });
  assert.equal(await shelf('weapon'), 2);
  // Nothing on the shelf: the line still closes, and the count does not go below zero.
  const c = await add('adp:0000000000000003:w', 'rare');
  assert.deepEqual(await withTx(pool, client => handOverFromShelf(client, c, actor)), { taken: 0 });
  assert.equal(await shelf('rare'), 0);
  // Another school's login cannot.
  const d = await add('adp:0000000000000004:w', 'weapon');
  await assert.rejects(withTx(pool, client => handOverFromShelf(client, d, { ...actor, locationIds: ['verona'] })), (err: any) => err.code === 'not_found');
});
