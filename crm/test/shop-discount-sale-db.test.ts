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
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/givers', { email: 'owner@example.test' }));
  freeRule = await save({ name: 'Free weapon', kind: 'comp', percent: null, appliesTo: 'chosen', targets: [{ target: 'item', itemId: item.weapon }, { target: 'item', itemId: item.rare }] });
  tenOff = await save({});
  once = await save({ name: 'One free weapon', kind: 'comp', percent: null, appliesTo: 'chosen', targets: [{ target: 'item', itemId: item.weapon }], audience: 'members', perMemberLimit: 1, piecesPerUse: 1 });
});
// The owner, signed in with an email Google has verified, and on the list of who may give by hand and take back.
const giver = login({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner', emailVerified: true });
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
  // Take back cannot free it. After an hour the words say where the charge is settled.
  await pool.query(`update shop_discount_uses set created_at = now() - interval '10 minutes' where sale_key = $1`, [key]);
  await refused(takeBack(giver, key, { reason: 'Free the limit' }), 409, 'sale_unclear', /^This sale is not finished yet\. Try again in a few minutes\. Nothing was changed\.$/);
  await pool.query(`update shop_discount_uses set created_at = now() - interval '2 days' where sale_key = $1`, [key]);
  await refused(takeBack(giver, key, { reason: 'Free the limit' }), 409, 'sale_unclear', /^We do not know if this card was charged\. Settle it under Billing, Charges to check, first\. Nothing was changed\.$/);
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

test('take back: only a login on the short list, with a reason, once', async () => {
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
  // Take back is for a login on the short list only. The front desk, a manager, a discount manager and an owner are all refused.
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/admins', { email: 'desk@example.test' }));
  const discountManager = login({ email: 'desk@example.test', platformRole: 'front_desk', emailVerified: true });
  for (const who of [desk, manager, discountManager, owner]) {
    await refused(takeBack(who, first, { reason: 'Wrong size', restock: true }), 403, 'forbidden',
      /^Only a person on the list "Who may give by hand and take back" can do this\. An owner changes that list on Inventory\. Nothing was changed\.$/);
  }
  assert.deepEqual([await shelf('weapon'), await saleStatus(first), await count(`audit_log where action = 'shop_discount_void'`)], [2, 'done', 0]);
  await refused(takeBack(giver, first, { restock: true }), 400, 'bad_reason', /^Type a reason of 3 to 200 letters\. Nothing was changed\.$/);
  await refused(takeBack(giver, 'pos-9999999999999999', { reason: 'Wrong size' }), 404, 'not_found');
  const back = await good(takeBack(giver, first, { reason: 'Wrong size', restock: true }));
  assert.deepEqual([back.voided, back.already, back.message], [1, false, 'Taken back. 1 went back on the shelf count.']);
  assert.equal(await shelf('weapon'), 3);
  assert.deepEqual(await one(`select status, void_by, void_reason from shop_discount_uses where sale_key = $1`, [first]), { status: 'void', void_by: 'owner@example.test', void_reason: 'Wrong size' });
  assert.equal(await saleStatus(first), 'void');
  assert.equal(await count(`audit_log where action = 'shop_discount_void' and detail->>'saleKey' = $1`, [first]), 1);
  // Twice moves nothing.
  const twice = await good(takeBack(giver, first, { reason: 'Wrong size', restock: true }));
  assert.deepEqual([twice.voided, twice.already, twice.message], [0, true, 'Already taken back.']);
  assert.equal(await shelf('weapon'), 3);
  assert.equal(await count(`audit_log where action = 'shop_discount_void'`), 1);

  // A front desk login on the list may, and without the tick the shelf count stays. Off the list it may not again.
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/givers', { email: 'desk@example.test' }));
  const second = await sell('weapon');
  await good(stock(desk, 'finish', second));
  assert.equal(await shelf('weapon'), 2);
  // The same email with no word from Google that it is verified is still refused.
  await refused(takeBack(desk, second, { reason: 'Lost it' }), 403, 'forbidden');
  const kept = await good(takeBack(discountManager, second, { reason: 'Lost it' }));
  assert.equal(kept.message, 'Taken back. The shelf count was not changed.');
  assert.equal(await shelf('weapon'), 2);
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/givers', { email: 'desk@example.test', remove: true }));
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/admins', { email: 'desk@example.test', remove: true }));
  const third = await sell('weapon');
  await refused(takeBack(discountManager, third, { reason: 'Lost it' }), 403, 'forbidden');
  await good(takeBack(giver, third, { reason: 'Rang by mistake' }));

  // Before the stock step: the sale is closed as removed and nothing leaves the shelf.
  const early = await sell('weapon');
  await refused(stock(desk, 'drop', early), 409, 'free_sale_on_record');
  await good(takeBack(giver, early, { reason: 'Rang by mistake', restock: true }));
  assert.equal((await one(`select status from pro_shop_sale_stock where sale_key = $1`, [early])).status, 'dropped');
  assert.equal(await shelf('weapon'), 2);
  await refused(stock(desk, 'finish', early), 409, 'sale_removed');

  // A piece that was still on order comes off Orders, and cannot be reopened there.
  const owed = await sell('rare');
  await good(stock(desk, 'finish', owed));
  const gone = await good(takeBack(giver, owed, { reason: 'No longer wanted', restock: true }));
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
  const back = await good(takeBack(giver, key, { stockLines: [0], reason: 'Wrong size', restock: true }));
  assert.deepEqual([back.voided, back.lines[0].backOnShelf], [1, 1]);
  assert.equal((await one(`select status from pro_shop_sale_stock where sale_key = $1`, [key])).status, 'done');
  assert.deepEqual([await shelf('weapon'), await shelf('tee')], [3, 4]);
  assert.equal(await saleStatus(key), 'done');
  // The paid line: no stock and no money move.
  const paid = await good(takeBack(giver, key, { stockLines: [1], reason: 'Free the limit' }));
  assert.equal(paid.message, 'Taken back. The discount came off the record. No money moved. To return the item, use Refund.');
  assert.equal(await shelf('tee'), 4);
  assert.equal((await ledger(key)).length, 1);
  assert.deepEqual((await uses(key)).map(use => use.status), ['void', 'void']);
  await refused(takeBack(giver, key, { stockLines: [7], reason: 'Wrong size' }), 404, 'not_found');
});

test('the receipt lists a discount by item, words and count, never by line number', () => {
  const use = (over: Record<string, unknown>) => ({ stockLine: 0, refId: 'tee', description: 'Team Tee · M', itemName: 'Team Tee', variant: 'M', qty: 1, listCents: 2500, offCents: 250, paidCents: 2250, ruleName: 'Team night', kind: 'percent', reason: null, status: 'applied', ...over });
  const paidLines = [{ refId: 'hoodie', description: 'Hoodie', qty: 1, amountCents: 3999 }, { refId: 'tee', description: 'Team Tee · M', qty: 1, amountCents: 2250 }];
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
  // Two lines of the same tee, and only the second took the discount. The note goes under the line that paid less.
  const twins = [{ refId: 'tee', description: 'Team Tee · M', qty: 1, amountCents: 2500 }, { refId: 'tee', description: 'Team Tee · M', qty: 1, amountCents: 2250 }];
  assert.deepEqual(withDiscounts(twins.map(line => ({ description: line.description, qty: 1, amountCents: line.amountCents })), twins, [use({ stockLine: 1 })] as any), [
    { description: 'Team Tee · M', qty: 1, amountCents: 2500 },
    { description: 'Team Tee · M', qty: 1, amountCents: 2250, details: ['Was $25.00. Team night −$2.50.'] },
  ]);
});

test('a free item taken out after a decline never comes back when the rest is paid under the same sale number', async () => {
  // Cash. The weapon was free once for this student, and the tee was full price: $25.00 and $1.38 tax either way.
  const key = newKey();
  const both = cart(['weapon', 1, 'Youth'], ['tee', 1, 'M']);
  await good(start(desk, key, both, 'card'));
  gateway.answer = 'decline';
  assert.equal((await charge(key, both, 2638, { discounts: [{ line: 0, ruleId: once }] })).body.charged, false);
  assert.deepEqual((await uses(key)).map(use => [use.status, use.void_by]), [['void', 'system:not_paid']]);
  gateway.answer = 'approve';
  // Staff take the weapon out, and an owner takes cash for the tee alone.
  const tee = cart(['tee', 1, 'M']);
  await good(start(owner, key, tee, 'cash'));
  await paidCash(key, tee, 2638);
  assert.deepEqual(await ledger(key), [{ description: 'Team Tee · M', qty: 1, amount_cents: 2500, tax_cents: 138, fee_cents: 0, total_cents: 2638, method: 'cash' }]);
  assert.deepEqual((await uses(key)).map(use => [use.status, use.void_by]), [['void', 'system:replaced']]);
  // The payment is for the same total as the cart that was declined. The daily step still leaves the weapon alone.
  const step = await settleHeldDiscounts(pool);
  assert.deepEqual([step.done, step.back], [0, 0]);
  assert.deepEqual((await uses(key)).map(use => [use.status, use.void_by]), [['void', 'system:replaced']]);
  assert.equal(await saleStatus(key), 'void');
  await good(stock(owner, 'finish', key));
  assert.deepEqual([await shelf('weapon'), await shelf('tee')], [3, 4]);
  // The receipt is for a tee. No free weapon is on it.
  assert.doesNotMatch(gateway.emails.at(-1)!.text, /Combat Weapon|Retail price/);
  const opened = (await good(call(owner, 'GET', `/v1/pro-shop/sales/${await refOf(key)}`))).sale;
  assert.deepEqual(opened.lines.map((line: any) => [line.amountCents, line.wasCents]), [[2500, undefined]]);
  // The student is still owed the weapon.
  const next = newKey();
  const weapon = cart(['weapon', 1, 'Youth']);
  await good(start(desk, next, weapon, 'none'));
  await good(freeSale(desk, next, weapon, [{ line: 0, ruleId: once }]));
});

test('a card try that never started, then the same sale number charged at full price: the discount stays off', async () => {
  const key = newKey();
  const lines = cart(['tee', 1, 'M']);
  await good(start(desk, key, lines, 'card'));
  const breaks = (sql: string) => /insert into billing_gateway_claims/i.test(sql);
  const wrap = (client: any) => new Proxy(client, { get: (target, name) => (name === 'query' ? (sql: any, params: any) => (breaks(String(sql?.text ?? sql)) ? Promise.reject(new Error('claims are down')) : target.query(sql, params)) : typeof target[name] === 'function' ? target[name].bind(target) : target[name]) });
  const broken = new Proxy(pool, { get: (target: any, name) => (name === 'query' ? wrap(target).query : name === 'connect' ? async () => wrap(await target.connect()) : typeof target[name] === 'function' ? target[name].bind(target) : target[name]) });
  await charge(key, lines, 2374, { discounts: [{ line: 0, ruleId: tenOff }] }, { pool: broken }).catch(() => null);
  assert.deepEqual((await uses(key)).map(use => [use.status, use.void_by]), [['void', 'system:not_paid']]);
  // The same number again, with no discount.
  const body = await good(charge(key, lines, 2638));
  assert.deepEqual([body.charged, body.discountCents, body.totalCents], [true, 0, 2638]);
  assert.deepEqual((await ledger(key)).map(row => [row.amount_cents, row.tax_cents]), [[2500, 138]]);
  assert.deepEqual((await uses(key)).map(use => [use.status, use.void_by, use.paid_cents]), [['void', 'system:replaced', 2250]]);
  assert.equal(await saleStatus(key), 'void');
  assert.doesNotMatch(gateway.emails.at(-1)!.text, /Was \$25\.00/);
  assert.deepEqual([(await settleHeldDiscounts(pool)).back, (await uses(key))[0].status], [0, 'void']);
});

test('equal totals are not enough for the daily step: the payment has to be for the cart that was held', async () => {
  const key = newKey();
  const both = cart(['weapon', 1, 'Youth'], ['tee', 1, 'M']);
  await good(start(desk, key, both, 'card'));
  gateway.answer = 'decline';
  assert.equal((await charge(key, both, 2638, { discounts: [{ line: 0, ruleId: once }] })).body.charged, false);
  gateway.answer = 'approve';
  // The switch was off while the tee alone was paid for, so nothing marked the old rows.
  await flag('shop_discounts', false);
  try {
    const tee = cart(['tee', 1, 'M']);
    await good(start(owner, key, tee, 'cash'));
    await paidCash(key, tee, 2638);
  } finally { await flag('shop_discounts', true); }
  assert.deepEqual((await uses(key)).map(use => [use.status, use.void_by]), [['void', 'system:not_paid']]);
  // The weapon is no longer in this sale's items, so it is not brought back.
  assert.equal((await settleHeldDiscounts(pool)).back, 0);
  assert.deepEqual((await uses(key)).map(use => use.status), ['void']);
});

test('two lines of the same item, one discounted: the note, the Sales tab and the refund follow the amount', async () => {
  const oneTee = await save({ name: 'One tee deal', appliesTo: 'chosen', targets: [{ target: 'item', itemId: item.tee }], audience: 'members', perMemberLimit: 1, piecesPerUse: 1 });
  const key = newKey();
  const lines = cart(['tee', 1, 'M'], ['tee', 1, 'M']);
  const discounts = [{ line: 1, ruleId: oneTee }];
  await good(start(owner, key, lines, 'cash'));
  // $25.00 and $22.50, and $2.61 tax.
  await paidCash(key, lines, 5011, { discounts });
  await good(stock(owner, 'finish', key));
  assert.deepEqual((await ledger(key)).map(row => row.amount_cents), [2500, 2250]);
  assert.match(gateway.emails.at(-1)!.text, /Team Tee · M: \$25\.00\nTeam Tee · M: \$22\.50\n- Was \$25\.00\. One tee deal −\$2\.50\./);
  const ref = await refOf(key);
  const sale = (await good(call(owner, 'GET', `/v1/pro-shop/sales/${ref}`))).sale;
  assert.deepEqual(sale.lines.map((line: any) => [line.amountCents, line.wasCents, line.discountCents]), [[2500, undefined, undefined], [2250, 2500, 250]]);
  const refund = (amountCents: number) => {
    const line = sale.lines.find((row: any) => row.amountCents === amountCents);
    const piece = sale.held.find((held: any) => held.lineNo === line.lineNo);
    return good(call(owner, 'POST', `/v1/pro-shop/sales/${ref}/refund`, { returnKey: newKey('return'), lines: [{ from: piece.id, qty: 1 }], expectedCents: line.totalCents, restock: true, reason: 'Wrong size', confirm: true }));
  };
  // The full price tee goes back. The student kept the discounted one, so the once per student deal is still used.
  await refund(2500);
  assert.equal((await settleHeldDiscounts(pool)).returned, 0);
  assert.deepEqual((await uses(key)).map(use => [use.status, use.paid_cents]), [['applied', 2250]]);
  const again = newKey();
  await good(start(owner, again, cart(['tee', 1, 'M']), 'cash'));
  await refused(cash(again, cart(['tee', 1, 'M']), 2374, { discounts: [{ line: 0, ruleId: oneTee }] }), 409, 'discount_used');
  // The discounted tee goes back too. Now the deal is free again.
  await refund(2250);
  assert.equal((await settleHeldDiscounts(pool)).returned, 1);
  assert.deepEqual((await uses(key)).map(use => [use.status, use.void_by]), [['void', 'system:returned']]);
  await pool.query(`update shop_discount_rules set active = false where id = $1`, [oneTee]);
});

test('a sale with a discount takes nothing off the shelf that is not on the bill', async () => {
  const freebie = String((await one(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ('sticker', 'Sticker', 'lvlup', 'Apparel', 'Sample', 0, array['studio_pickup'], '[]'::jsonb, 1, 0) on conflict (sku) do update set price_cents = 0 returning id::text as id`)).id);
  item.sticker = freebie; names.sticker = 'Sticker';
  const { discounts, total } = MIXED();
  // The page asks to pay for a free weapon and a tee. The stock list also names a second weapon and three tees.
  const all = cart(['weapon', 1, 'Youth'], ['tee', 1, 'M'], ['weapon', 1, 'Adult'], ['tee', 3, 'S']);
  const billed = all.slice(0, 2);
  const key = newKey();
  await good(start(desk, key, all, 'card'));
  await refused(charge(key, billed, total, { discounts }), 409, 'sale_changed', /^The items in this sale changed\. Refresh the page and try again\. Nothing was charged\.$/);
  assert.equal(gateway.sent.filter(row => row.name === 'createTransactionRequest').length, 0);
  assert.deepEqual((await uses(key)).map(use => use.status), ['void', 'void']);
  assert.equal(await saleStatus(key), 'void');
  const cashKeyOf = newKey();
  await good(start(owner, cashKeyOf, all, 'cash'));
  await refused(cash(cashKeyOf, billed, total, { discounts }), 409, 'sale_changed', /^The items in this sale changed\. Refresh the page and try again\. Nothing was recorded\.$/);
  assert.equal(await count('manual_payments'), 0);
  assert.equal(await count('shop_discount_uses where sale_key = $1', [cashKeyOf]), 0);
  // A line that names another item's place in the list is not taken at its word.
  const swapped = newKey();
  await good(start(desk, swapped, cart(['weapon', 1, 'Youth'], ['weapon', 1, 'Adult']), 'card'));
  await refused(charge(swapped, [{ ...cart(['weapon', 1, 'Youth'])[0] }, { ...cart(['tee', 1, 'M'])[0], stockLine: 1 }], 2638, { discounts: [{ line: 0, ruleId: freeRule }] }), 409, 'sale_changed');
  assert.equal(gateway.sent.filter(row => row.name === 'createTransactionRequest').length, 0);
  // An item priced $0.00 in the catalog is not sent as a line, and still goes out with the sale.
  const ok = newKey();
  const withSticker = cart(['weapon', 1, 'Youth'], ['tee', 1, 'M'], ['sticker', 1, '']);
  await good(start(desk, ok, withSticker, 'card'));
  const body = await good(charge(ok, withSticker.slice(0, 2), total, { discounts }));
  assert.equal(body.charged, true);
  // An item that was taken out of the shop takes no discount.
  await pool.query(`update pro_shop_items set active = false where id = $1`, [item.tee]);
  try {
    const off = newKey();
    await good(start(desk, off, cart(['tee', 1, 'M']), 'card'));
    await refused(charge(off, cart(['tee', 1, 'M']), 2374, { discounts: [{ line: 0, ruleId: tenOff }] }), 400, 'bad_discount', /^Team Tee is not sold in the shop now\. It cannot take a discount\. Nothing was charged\.$/);
  } finally { await pool.query(`update pro_shop_items set active = true where id = $1`, [item.tee]); }
});

test('a refund after the switch is turned off still leaves the free piece alone', async () => {
  const key = newKey();
  const lines = cart(['rare', 1, 'Youth'], ['rare', 1, 'Youth']);
  await good(start(owner, key, lines, 'cash'));
  await paidCash(key, lines, 4748, { discounts: [{ line: 0, ruleId: freeRule }] });
  await good(stock(owner, 'finish', key));
  await flag('shop_discounts', false);
  try {
    const ref = await refOf(key);
    const sale = (await good(call(owner, 'GET', `/v1/pro-shop/sales/${ref}`))).sale;
    assert.equal(sale.held.length, 1);
    await good(call(owner, 'POST', `/v1/pro-shop/sales/${ref}/refund`, { returnKey: newKey('return'), lines: [{ from: sale.held[0].id, qty: 1 }], expectedCents: 4748, restock: true, reason: 'Changed mind', confirm: true }));
  } finally { await flag('shop_discounts', true); }
  // The paid piece's line on Orders is canceled. The free one is still owed.
  assert.deepEqual(await orders(), [{ request_key: `sale:${key}:0`, status: 'needs_ordering', qty: 1 }, { request_key: `sale:${key}:1`, status: 'canceled', qty: 1 }]);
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
  // A line of an order that was paid in the app is moved by neither. Its money and its held piece are handled on Orders.
  const appKey = 'sale:app:0123456789abcdef0123:1';
  const e = await add(appKey, 'weapon');
  const paidInApp = (err: any) => err.code === 'paid_in_app' && /^This order was paid in the app\. Change it on Pro Shop, Orders\. Nothing was changed\.$/.test(err.message);
  await assert.rejects(withTx(pool, client => cancelOpenDeskLine(client, appKey, 'Declined', 'desk@example.test')), paidInApp);
  await assert.rejects(withTx(pool, client => handOverFromShelf(client, e, actor)), paidInApp);
  assert.deepEqual([(await one(`select status from pro_shop_desk_lines where id = $1`, [e])).status, await shelf('weapon')], ['needs_ordering', 2]);
});
