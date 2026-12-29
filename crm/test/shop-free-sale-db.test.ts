/**
 * A Pro Shop sale that comes to $0.00, on a real database through the real router. It makes a
 * record, moves the stock and writes the Orders lines. It never reaches a card, a gateway claim, or
 * the ledger. Invented people only. The fake card network must stay silent.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { freeOrderWords } from '../src/comp-receipt.ts';
import { priceCustom, readPrices, saveCustom } from '../src/shop-custom.ts';
import { finishPaidSales } from '../src/shop-sales.ts';
import { call, clearMoney, closeDesk, desk, FAMILY, gateway, login, MEMBER, openDesk, owner, pool } from './money-desk.ts';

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
const newKey = () => `pos-${String(++seq).padStart(16, '0')}`;
const item: Record<string, string> = {};
const names: Record<string, string> = {};
let freeRule = '';
let emailRule = '';

type Line = { refId: string; description: string; qty: number; variant: string; stockLine: number };
const cart = (...lines: Array<[sku: string, qty?: number, variant?: string]>): Line[] => lines.map(([sku, qty = 1, variant = ''], index) => ({ refId: sku, description: names[sku] || sku, qty, variant, stockLine: index }));
const stockOf = (lines: Line[]) => lines.map(line => ({ itemId: item[line.refId] || line.refId, name: names[line.refId] || 'Custom uniform', variant: line.variant, qty: line.qty }));
const start = (who: string, saleKey: string, lines: Line[], over: Record<string, unknown> = {}, opts = {}) => call(who, 'POST', '/v1/pro-shop/sales/stock', {
  action: 'start', saleKey, method: 'none', free: true, locationId: 'waunakee', buyerName: 'Riley Sample', lines: stockOf(lines), ...over,
}, opts);
const free = (who: string, saleKey: string, lines: Line[], discounts: unknown[], over: Record<string, unknown> = {}) => call(who, 'POST', '/v1/pro-shop/discounts/free-sale', {
  saleKey, locationId: 'waunakee', memberId: MEMBER, lines, discounts, ...over,
});
const finish = (who: string, saleKey: string, over: Record<string, unknown> = {}, opts = {}) => call(who, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey, ...over }, opts);
const shelf = async (sku: string) => (await one(`select qty from pro_shop_location_stock where item_id = $1 and location_id = 'waunakee'`, [item[sku]]))?.qty ?? null;
const setShelf = (sku: string, qty: number) => pool.query(
  `insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', $2) on conflict (item_id, location_id) do update set qty = excluded.qty`, [item[sku], qty]);
const ruleBody = (over: Record<string, unknown> = {}) => ({
  locationId: 'waunakee', name: 'Free weapon', code: '', kind: 'comp', percent: null, appliesTo: 'chosen', brand: 'lvlup', locationIds: [], audience: 'anyone', planGroups: [],
  perMemberLimit: null, totalLimit: null, piecesPerUse: null, startsOn: null, endsOn: null, applyRoles: ['front_desk', 'coach', 'school_lead'],
  reasonRequired: false, emailFamily: false, active: true, targets: [{ target: 'item', itemId: item.weapon }, { target: 'item', itemId: item.rare }], ...over,
});
/** Nothing about money was touched: no card call, no claim, no ledger row. */
async function noMoney() {
  assert.equal(gateway.sent.length, 0, 'no card call');
  assert.equal(await count('billing_gateway_claims'), 0);
  assert.equal(await count('manual_payments'), 0);
}

before(async () => {
  await openDesk('crm_shop_free_sale_test');
  const add = async (sku: string, name: string, category: string, cents: number, variants: string[]) => {
    names[sku] = name;
    item[sku] = String((await one(
      `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
       values ($1, $2, 'lvlup', $3, 'Sample', $4, array['studio_pickup'], $5::jsonb, 1, 0) returning id::text as id`, [sku, name, category, cents, JSON.stringify(variants)])).id);
  };
  await add('weapon', 'Combat Weapon Dragon', 'Weapons', 4500, ['Youth', 'Adult']);
  await add('rare', 'Combat Weapon Rare', 'Weapons', 4500, ['Youth']);
  await add('tee', 'Team Tee', 'Apparel', 2500, ['S', 'M']);
  await add('freebie', 'Welcome Sticker', 'Extras', 0, []);
  await flag('shop_discounts', true);
  // The one login on the list of who may give by hand. The plain owner login is not on it.
  await good(call(owner, 'POST', '/v1/pro-shop/discounts/givers', { email: 'giver@example.test' }));
  freeRule = String((await good(call(owner, 'POST', '/v1/pro-shop/discounts', ruleBody()))).id);
  emailRule = String((await good(call(owner, 'POST', '/v1/pro-shop/discounts', ruleBody({ name: 'Free weapon with a note', emailFamily: true })))).id);
});
const giver = login({ email: 'giver@example.test', platformRole: 'front_desk', emailVerified: true });
after(async () => {
  assert.equal(gateway.sent.length, 0, 'no card was charged');
  await closeDesk();
});
beforeEach(async () => {
  await clearMoney();
  for (const table of ['shop_discount_uses', 'shop_discount_sales', 'pro_shop_sale_stock', 'pro_shop_desk_lines', 'pro_shop_stock_moves']) await pool.query(`delete from ${table}`);
  await flag('shop_free_email', false);
  for (const [sku, qty] of [['weapon', 3], ['rare', 0], ['tee', 5], ['freebie', 5]] as const) await setShelf(sku, qty);
});

test('a free sale makes the record and moves the stock, with no card call, no claim and no ledger row', async () => {
  const key = newKey();
  const lines = cart(['weapon', 1, 'Youth'], ['rare', 1, 'Youth']);
  const discounts = [{ line: 0, ruleId: freeRule }, { line: 1, ruleId: freeRule }];
  // The free sale needs the items the register saved first.
  await refused(free(desk, key, lines, discounts), 409, 'discount_needs_sale', /^A discount needs a sale at the register\. Nothing was taken off the shelf\.$/);
  await good(start(desk, key, lines));
  // A price or an amount off from the page is never read.
  const body = await good(free(desk, key, lines.map(line => ({ ...line, amountCents: 1, priceCents: 1 })), discounts.map(ask => ({ ...ask, offCents: 1 }))));
  assert.deepEqual([body.done, body.already, body.subtotalCents, body.discountCents, body.taxCents, body.totalCents, body.email], [true, false, 9000, 9000, 0, 0, 'off']);
  assert.deepEqual(body.lines.map((line: any) => [line.listCents, line.offCents, line.paidCents, line.discount.name]), [[4500, 4500, 0, 'Free weapon'], [4500, 4500, 0, 'Free weapon']]);
  await noMoney();
  assert.deepEqual(await one(`select status, list_cents, off_cents, paid_cents, tax_cents, total_cents, member_id::text as member_id, family_id::text as family_id, buyer_name, actor_email from shop_discount_sales where sale_key = $1`, [key]),
    { status: 'done', list_cents: 9000, off_cents: 9000, paid_cents: 0, tax_cents: 0, total_cents: 0, member_id: MEMBER, family_id: FAMILY, buyer_name: 'Riley Sample', actor_email: 'desk@example.test' });
  assert.deepEqual((await pool.query(`select stock_line, status, item_name, variant, paid_cents from shop_discount_uses where sale_key = $1 order by stock_line`, [key])).rows, [
    { stock_line: 0, status: 'applied', item_name: 'Combat Weapon Dragon', variant: 'Youth', paid_cents: 0 },
    { stock_line: 1, status: 'applied', item_name: 'Combat Weapon Rare', variant: 'Youth', paid_cents: 0 },
  ]);
  assert.equal(await count(`audit_log where action = 'shop_free_sale' and detail->>'saleKey' = $1`, [key]), 1);
  // Nothing left the shelf yet. The same sale sent twice answers the first result and writes nothing new.
  assert.equal(await shelf('weapon'), 3);
  assert.equal((await good(free(desk, key, lines, discounts))).already, true);
  assert.equal(await count(`audit_log where action = 'shop_free_sale'`), 1);
  // The register's own stock step. One comes off the shelf, and the size the school does not have goes on Orders.
  await good(finish(desk, key));
  assert.equal(await shelf('weapon'), 2);
  assert.deepEqual((await pool.query(`select request_key, item_name, status, qty from pro_shop_desk_lines order by request_key`)).rows,
    [{ request_key: `sale:${key}:1`, item_name: 'Combat Weapon Rare', status: 'needs_ordering', qty: 1 }]);
  // Another cart under a finished sale number is refused.
  await refused(free(giver, key, lines, [{ line: 0, manual: { kind: 'free' }, reason: 'Prize' }, { line: 1, ruleId: freeRule }]), 409, 'sale_finished', /^This sale is already finished\.$/);
  await noMoney();
});

test('a free custom uniform goes on Orders as made to order, with the record on the custom order', async () => {
  const priced = priceCustom(await readPrices(pool as any), 'uniform', { style: 'ata-mid', size: '3' });
  const orderId = await saveCustom(pool as any, { locationId: 'waunakee', memberId: MEMBER, familyId: FAMILY, priced, createdBy: 'desk@example.test' } as any);
  const key = newKey();
  const lines: Line[] = [{ refId: orderId, description: priced.name, qty: 1, variant: priced.variant, stockLine: 0 }];
  await good(start(owner, key, lines));
  // By hand: only a login on the short list, and it needs a reason. An owner and a discount manager are refused like the front desk.
  await pool.query(`insert into shop_discount_admins (email) values ('boss@example.test')`);
  const boss = login({ email: 'boss@example.test', canFinance: true, platformRole: 'school_lead', emailVerified: true });
  for (const who of [desk, owner, boss]) {
    await refused(free(who, key, lines, [{ line: 0, manual: { kind: 'free' }, reason: 'Tournament prize' }]), 403, 'forbidden',
      /^Only a person on the list "Who may give by hand and take back" can do this\. An owner changes that list on Inventory\. Nothing was charged\.$/);
  }
  await pool.query(`delete from shop_discount_admins where email = 'boss@example.test'`);
  assert.equal(await count('shop_discount_sales'), 0);
  await refused(free(giver, key, lines, [{ line: 0, manual: { kind: 'free' } }]), 400, 'bad_discount', /Type a reason of 3 to 200 letters/);
  const body = await good(free(giver, key, lines, [{ line: 0, manual: { kind: 'free' }, reason: 'Tournament prize' }]));
  assert.deepEqual([body.subtotalCents, body.totalCents], [priced.priceCents, 0]);
  assert.deepEqual(await one(`select custom_order_id::text as custom, item_id, reason, rule_id from shop_discount_uses where sale_key = $1`, [key]),
    { custom: orderId, item_id: null, reason: 'Tournament prize', rule_id: null });
  assert.equal(await count(`audit_log where action = 'shop_manual_discount' and detail->>'saleKey' = $1`, [key]), 1);
  await good(finish(owner, key));
  const line = await one(`select id::text as id, request_key, kind, note, status from pro_shop_desk_lines`);
  assert.deepEqual([line.request_key, line.kind, line.note, line.status], [`sale:${key}:0`, 'uniform', 'Made to order', 'needs_ordering']);
  assert.equal((await one(`select desk_line_id::text as line from shop_custom_orders where id = $1`, [orderId])).line, line.id);
  await noMoney();
});

test('the items and the stock list must be the same set, and the sale must come to exactly $0.00', async () => {
  const key = newKey();
  const both = cart(['weapon', 1, 'Youth'], ['tee', 1, 'M']);
  await good(start(desk, key, both));
  // An item that would ride along without a price is refused.
  await refused(free(desk, key, cart(['weapon', 1, 'Youth']), [{ line: 0, ruleId: freeRule }]), 409, 'sale_changed', /^The items in this sale changed\. Refresh the page and try again\. Nothing was taken off the shelf\.$/);
  // A line that names another item's place, another size, or another count.
  await refused(free(desk, key, [both[0], { ...both[1], stockLine: 0 }], [{ line: 0, ruleId: freeRule }]), 409, 'not_free');
  await refused(free(desk, key, [{ ...both[0], variant: 'Adult' }, both[1]], [{ line: 0, ruleId: freeRule }]), 400, 'bad_discount', /The items in this sale changed/);
  await refused(free(desk, key, [{ ...both[0], qty: 2 }, both[1]], [{ line: 0, ruleId: freeRule }]), 400, 'bad_discount', /The items in this sale changed/);
  // The shirt is not free, so this is not a free sale.
  await refused(free(desk, key, both, [{ line: 0, ruleId: freeRule }]), 409, 'not_free', /^This sale comes to \$26\.38\. Take the payment at the register\. Nothing was taken off the shelf\.$/);
  // A rule that does not cover the item.
  await refused(free(desk, key, both, [{ line: 0, ruleId: freeRule }, { line: 1, ruleId: freeRule }]), 400, 'bad_discount', /Free weapon does not cover Team Tee/);
  for (const bad of ['short', 'cash:pos-0000000000000001', 'adp:0000000000000001']) await refused(free(desk, bad, both, []), 400, 'bad_key');
  await refused(free(desk, key, both, [], { locationId: 'verona' }), 403, 'forbidden');
  await refused(free(desk, key, both, [], { memberId: '00000000-0000-4000-8000-00000000dead' }), 404, 'member_not_found');
  assert.equal(await count('shop_discount_sales'), 0);
  assert.equal(await count('shop_discount_uses'), 0);
  assert.equal(await shelf('weapon'), 3);
  await noMoney();
});

test('a finish that sends other items after the record takes only the recorded ones', async () => {
  const key = newKey();
  const lines = cart(['weapon', 1, 'Youth']);
  await good(start(desk, key, lines));
  await good(free(desk, key, lines, [{ line: 0, ruleId: freeRule }]));
  // The page, or somebody with the sale number, asks for more with the stock step.
  const more = cart(['weapon', 1, 'Youth'], ['tee', 3, 'M']);
  await good(start(desk, key, more));
  await good(finish(desk, key, { method: 'none', free: true, locationId: 'waunakee', buyerName: 'Riley Sample', lines: stockOf(more) }));
  assert.deepEqual([await shelf('weapon'), await shelf('tee')], [2, 5]);
  assert.equal((await one(`select jsonb_array_length(lines) as n from pro_shop_sale_stock where sale_key = $1`, [key])).n, 1);
  await noMoney();
});

test('stock moves only for a sale with a payment or a free sale on record', async () => {
  // A card sale that was started and never charged.
  const never = newKey();
  await good(start(desk, never, cart(['tee', 1, 'M']), { method: 'card', free: undefined }));
  await refused(finish(desk, never), 409, 'no_payment', /^This sale has no payment and no free sale on record\. Nothing was taken off the shelf\.$/);
  // A page that was open before the switch still sends the plain No charge.
  const old = newKey();
  await refused(start(desk, old, cart(['tee', 1, 'M']), { free: undefined }), 409, 'page_out_of_date', /^Refresh the page\. A free sale now needs a discount and a reason\. Nothing was taken off the shelf\.$/);
  // A free sale that was started and has no record.
  const half = newKey();
  await good(start(desk, half, cart(['weapon', 1, 'Youth'])));
  await refused(finish(desk, half), 409, 'no_payment');
  assert.deepEqual([await shelf('tee'), await shelf('weapon')], [5, 3]);
  // On the list of unfinished sales it is not a paid sale, and it says what to do.
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 hours'`);
  const done = newKey();
  await good(start(desk, done, cart(['weapon', 1, 'Youth'])));
  await good(free(desk, done, cart(['weapon', 1, 'Youth']), [{ line: 0, ruleId: freeRule }]));
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 hours' where sale_key = $1`, [done]);
  const listed = (await good(call(desk, 'GET', '/v1/pro-shop/sales/unfinished'))).sales;
  assert.deepEqual(listed.filter((sale: any) => sale.method === 'none').map((sale: any) => [sale.saleKey, sale.paid, sale.note ?? null]).sort(), [
    [half, false, 'This free sale was not finished. Remove it from the list. Nothing was taken off the shelf.'],
    [done, true, null],
  ].sort());
  // A free sale on record is not removed here. One with no record is.
  await refused(call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'drop', saleKey: done }), 409, 'free_sale_on_record', /^This free sale is on record\. Use Take back on the Sales tab\. Nothing was changed\.$/);
  await good(call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'drop', saleKey: half }));
  // The daily job finishes the free sale that has its record, and leaves the card sale nobody paid.
  assert.deepEqual(await finishPaidSales(pool), { found: 1, finished: 1 });
  assert.equal(await shelf('weapon'), 2);
  assert.equal((await one(`select status from pro_shop_sale_stock where sale_key = $1`, [never])).status, 'open');
  // Where card charges are off, a sale with no charge is a try-out and passes as before.
  const tryOut = newKey();
  const off = { env: { BILLING_CHARGES_ENABLED: '0' } };
  await good(start(desk, tryOut, cart(['tee', 1, 'M']), { free: undefined }, off));
  await good(finish(desk, tryOut, {}, off));
  assert.equal(await shelf('tee'), 4);
  await noMoney();
});

test('an item with a catalog price of $0 passes with no discount and no use row', async () => {
  const key = newKey();
  const lines = cart(['freebie', 2]);
  await good(start(desk, key, lines));
  const body = await good(free(desk, key, lines, [], { memberId: null }));
  assert.deepEqual([body.subtotalCents, body.discountCents, body.totalCents, body.lines[0].discount], [0, 0, 0, null]);
  assert.deepEqual(await one(`select status, total_cents, member_id, (select count(*)::int from shop_discount_uses u where u.sale_key = s.sale_key) as uses from shop_discount_sales s where sale_key = $1`, [key]),
    { status: 'done', total_cents: 0, member_id: null, uses: 0 });
  await good(finish(desk, key));
  assert.equal(await shelf('freebie'), 3);
  await noMoney();
});

test('a sale number that already has money is never made a free sale', async () => {
  const key = newKey();
  const lines = cart(['weapon', 1, 'Youth']);
  await good(start(desk, key, lines));
  await pool.query(
    `insert into manual_payments (payment_ref, location_id, paid_on, amount_cents, tax_cents, kind, method, method_label, claim_key, description, ref_id, qty)
     values (gen_random_uuid(), 'waunakee', current_date, 4500, 248, 'retail', 'cash', 'Cash', $1, 'weapon', 'weapon', 1)`, ['cash:' + key]);
  await refused(free(desk, key, lines, [{ line: 0, ruleId: freeRule }]), 409, 'sale_paid', /^This sale already has a payment\. Start a new sale\. Nothing was changed\.$/);
  assert.equal(await count('shop_discount_sales'), 0);
  assert.equal(gateway.sent.length, 0);
});

test('the free order email goes out only with both the switch and a rule that says so', async () => {
  const sell = async (ruleId: string) => {
    const key = newKey();
    const lines = cart(['weapon', 1, 'Youth']);
    await good(start(desk, key, lines));
    const body = await good(free(desk, key, lines, [{ line: 0, ruleId }]));
    return { key, email: body.email as string };
  };
  // The switch is off.
  assert.equal((await sell(emailRule)).email, 'off');
  await flag('shop_free_email', true);
  // The rule does not say to email.
  assert.equal((await sell(freeRule)).email, 'off');
  assert.equal(gateway.emails.length, 0);
  // Both.
  const sent = await sell(emailRule);
  assert.equal(sent.email, 'sent');
  assert.equal(gateway.emails.length, 1);
  const mail = gateway.emails[0];
  assert.deepEqual([[mail.to].flat(), mail.subject], [['parent@example.test'], 'Your order from LVLUP Martial Arts. Nothing was charged.']);
  assert.equal(mail.text, [
    'Hi,', '',
    'Here is your order from LVLUP Martial Arts Waunakee. Nothing was charged.', '',
    'Combat Weapon Dragon · Youth: $0.00',
    '- Retail price $45.00. Free weapon with a note.', '',
    'Total: $0.00', '',
    'Pick it up at the front desk at LVLUP Martial Arts Waunakee.',
    'If an item has to be ordered, we will tell you when it is in.', '',
    'Questions? Reply to this email. We are happy to help.',
  ].join('\n'));
  assert.equal((await one(`select email_status from shop_discount_sales where sale_key = $1`, [sent.key])).email_status, 'sent');
  // The same free sale again sends nothing new.
  assert.equal((await good(free(desk, sent.key, cart(['weapon', 1, 'Youth']), [{ line: 0, ruleId: emailRule }]))).email, 'sent');
  assert.equal(gateway.emails.length, 1);
  // Email again from the Sales tab: once for each press.
  const again = (sendKey: string, who = desk) => call(who, 'POST', `/v1/pro-shop/discounts/sales/${sent.key}/email`, { sendKey });
  assert.deepEqual(await good(again('send-0001')), { on: true, email: 'sent', message: 'The email was sent.' });
  await good(again('send-0001'));
  assert.equal(gateway.emails.length, 2);
  await refused(again(''), 400, 'bad_key');
  await refused(call(desk, 'POST', '/v1/pro-shop/discounts/sales/pos-9999999999999999/email', { sendKey: 'send-0002' }), 404, 'not_found');
  // A Go Ninja school never reads the LVLUP words.
  const ninja = freeOrderWords('goninjaW', [{ itemName: 'Ninja Headband', variant: '', qty: 2, listCents: 1000, ruleName: 'Camp gift' }]);
  assert.equal(ninja.subject, 'Your order from Go Ninja. Nothing was charged.');
  assert.doesNotMatch(ninja.text, /LVLUP/);
  assert.match(ninja.text, /Ninja Headband x 2: \$0\.00\n- Retail price \$10\.00\. Camp gift\./);
  await flag('shop_free_email', false);
  assert.equal((await good(again('send-0003'))).email, 'off');
  assert.equal(gateway.emails.length, 2);
});

test('a free item the automatic ADP orders use never emails the family, whatever its row says', async () => {
  // No screen and no route can tick "Email the family" on such a rule. The row is forced here, to hold the last check.
  const seeded = String((await one(`select id::text as id from shop_discount_rules where system_key = 'adp_weapon'`)).id);
  await pool.query(`update shop_discount_rules set system_key = null where id = $1`, [seeded]);
  await pool.query(`update shop_discount_rules set system_key = 'adp_weapon' where id = $1`, [emailRule]);
  await flag('shop_free_email', true);
  const before = gateway.emails.length;
  try {
    const key = newKey();
    const lines = cart(['weapon', 1, 'Youth']);
    await good(start(desk, key, lines));
    assert.equal((await good(free(desk, key, lines, [{ line: 0, ruleId: emailRule }]))).email, 'off');
    assert.equal(gateway.emails.length, before);
    assert.equal((await one(`select email_status from shop_discount_sales where sale_key = $1`, [key])).email_status, null);
    // Email again from the Sales tab does not send it either.
    assert.equal((await good(call(desk, 'POST', `/v1/pro-shop/discounts/sales/${key}/email`, { sendKey: 'send-0009' }))).email, 'off');
    assert.equal(gateway.emails.length, before);
  } finally {
    await flag('shop_free_email', false);
    await pool.query(`update shop_discount_rules set system_key = null where id = $1`, [emailRule]);
    await pool.query(`update shop_discount_rules set system_key = 'adp_weapon' where id = $1`, [seeded]);
  }
});

test('a free ADP item is left out of the email that another free item of the same sale sends', async () => {
  // One sale with two free weapons: one from the rule the automatic ADP orders use, one from a rule that emails.
  const seeded = String((await one(`select id::text as id from shop_discount_rules where system_key = 'adp_weapon'`)).id);
  await pool.query(`update shop_discount_rules set system_key = null where id = $1`, [seeded]);
  await pool.query(`update shop_discount_rules set system_key = 'adp_weapon' where id = $1`, [freeRule]);
  await flag('shop_free_email', true);
  const before = gateway.emails.length;
  try {
    const key = newKey();
    const lines = cart(['weapon', 1, 'Youth'], ['rare', 1, 'Youth']);
    await good(start(desk, key, lines));
    assert.equal((await good(free(desk, key, lines, [{ line: 0, ruleId: freeRule }, { line: 1, ruleId: emailRule }]))).email, 'sent');
    assert.equal(gateway.emails.length, before + 1);
    const text = String(gateway.emails[before].text);
    assert.match(text, /Combat Weapon Rare · Youth: \$0\.00\n- Retail price \$45\.00\. Free weapon with a note\./);
    assert.doesNotMatch(text, /Combat Weapon Dragon/);
    assert.doesNotMatch(text, /Free weapon\./);
  } finally {
    await flag('shop_free_email', false);
    await pool.query(`update shop_discount_rules set system_key = null where id = $1`, [freeRule]);
    await pool.query(`update shop_discount_rules set system_key = 'adp_weapon' where id = $1`, [seeded]);
  }
});

test('a free item on order is not canceled on Orders, so it never stays counted as given with nothing handed over', async () => {
  const status = (who: string, ids: string[], to: string) => call(who, 'POST', '/v1/pro-shop/desk/status', { ids, status: to });
  const limited = String((await good(call(owner, 'POST', '/v1/pro-shop/discounts', ruleBody({ name: 'Free weapon once', perMemberLimit: 1, piecesPerUse: 1 })))).id);
  const owed = async () => (await good(call(desk, 'GET', `/v1/pro-shop/discounts?locationId=waunakee&memberId=${MEMBER}`))).owed.map((row: any) => row.ruleId);
  assert.deepEqual(await owed(), [limited]);
  const key = newKey();
  const lines = cart(['rare', 1, 'Youth']);
  await good(start(desk, key, lines));
  await good(free(desk, key, lines, [{ line: 0, ruleId: limited }]));
  await good(finish(desk, key));
  const line = await one(`select id::text as id, status from pro_shop_desk_lines where request_key = $1`, [`sale:${key}:0`]);
  assert.equal(line.status, 'needs_ordering');
  assert.deepEqual(await owed(), []);
  // Nobody cancels it on Orders: not the front desk, not an owner, and not the person who may take back.
  for (const who of [desk, owner, giver]) {
    await refused(status(who, [line.id], 'canceled'), 409, 'free_item_on_record',
      /^This is a free item on record\. Canceling it here would leave it counted as given\. Use Take back on the Sales tab\. Nothing was changed\.$/);
  }
  assert.deepEqual([(await one(`select status from pro_shop_desk_lines where id = $1`, [line.id])).status, (await one(`select status from shop_discount_uses where sale_key = $1`, [key])).status], ['needs_ordering', 'applied']);
  // Every other step on Orders is as before, and so is the cancel of a line that is not a free item.
  assert.equal((await good(status(desk, [line.id], 'ordered'))).moved, 1);
  const other = (await call(desk, 'POST', '/v1/pro-shop/desk', { locationId: 'waunakee', buyerName: 'Riley Sample', itemName: 'Team Tee', qty: 1 })).body.line.id;
  assert.equal((await good(status(desk, [other], 'canceled'))).moved, 1);
  // One cancel of both lines moves neither.
  const third = (await call(desk, 'POST', '/v1/pro-shop/desk', { locationId: 'waunakee', buyerName: 'Riley Sample', itemName: 'Team Tee', qty: 1 })).body.line.id;
  await refused(status(desk, [third, line.id], 'canceled'), 409, 'free_item_on_record');
  assert.equal((await one(`select status from pro_shop_desk_lines where id = $1`, [third])).status, 'needs_ordering');
  // Take back does both at once: the line comes off Orders and the student is owed again.
  await good(call(giver, 'POST', `/v1/pro-shop/discounts/sales/${key}/void`, { reason: 'Wrong size' }));
  assert.deepEqual([(await one(`select status from pro_shop_desk_lines where id = $1`, [line.id])).status, (await one(`select status from shop_discount_uses where sale_key = $1`, [key])).status], ['canceled', 'void']);
  assert.deepEqual(await owed(), [limited]);
  // With the switch off no discount table is read, and a cancel is what it was before.
  const again = newKey();
  await good(start(desk, again, lines));
  await good(free(desk, again, lines, [{ line: 0, ruleId: limited }]));
  await good(finish(desk, again));
  const second = await one(`select id::text as id from pro_shop_desk_lines where request_key = $1`, [`sale:${again}:0`]);
  await flag('shop_discounts', false);
  try {
    assert.equal((await good(status(desk, [second.id], 'canceled'))).moved, 1);
  } finally {
    await flag('shop_discounts', true);
    await pool.query(`update shop_discount_rules set active = false where id = $1`, [limited]);
  }
  await noMoney();
});
