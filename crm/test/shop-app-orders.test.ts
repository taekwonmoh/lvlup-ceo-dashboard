/**
 * Families order Pro Shop gear in the members app, pay with their default saved method, and pick it up
 * at the school. Real test database, the real router, a pretend Authorize.net and mail service. No
 * network. Invented people only.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freeAt } from '../src/pos-fulfillment.ts';
import { handleFamilyShopOrders, shelfAt } from '../src/shop-app-orders.ts';
import {
  allowRefunds, call, clearMoney, closeDesk, desk, ENV, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, pool, saveCard, VERONA_FAMILY, VERONA_MEMBER,
} from './money-desk.ts';
import { lee, onePayer, twoPayers } from './split-desk.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const SQL = read('../migrations/272_app_shop_orders.sql');
const UNDO = read('../migrations/undo/272_app_shop_orders.sql');

/** A second Waunakee family, and a Go Ninja student of the first one. */
const ALDERS = '00000000-0000-4000-8000-0000000000d1';
const ANA = '00000000-0000-4000-8000-0000000000d2';
const SAM = '00000000-0000-4000-8000-0000000000c3';
const alder = login({ role: 'guardian', email: 'alder@example.test', locationIds: [], familyIds: [ALDERS], platformRole: 'family' });
const veronaParent = login({ role: 'guardian', email: 'other@example.test', locationIds: [], familyIds: [VERONA_FAMILY], platformRole: 'family' });
const riley = login({ role: 'member', email: 'riley@example.test', locationIds: [], familyIds: [FAMILY], memberId: MEMBER, platformRole: 'family' });
const veronaDesk = login({ email: 'verona-desk@example.test', locationIds: ['verona'], platformRole: 'front_desk' });

async function ask(who: string, method: string, path: string, body?: unknown, env?: Record<string, string>): Promise<{ status: number; body: any }> {
  try { return await call(who, method, path, body, { env }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
let n = 0;
const newKey = () => `press-of-pay-${String(++n).padStart(6, '0')}`;

type Pick = [itemId: string, qty?: number, variant?: string];
const quote = (who: string, lines: Pick[], memberId = MEMBER, env?: Record<string, string>) =>
  ask(who, 'POST', '/v1/family/shop-orders/quote', { memberId, lines: lines.map(([itemId, qty = 1, variant]) => ({ itemId, qty, ...(variant ? { variant } : {}) })) }, env);
const pay = (who: string, body: Record<string, unknown>, env?: Record<string, string>) => ask(who, 'POST', '/v1/family/shop-orders/pay', body, env);
const page = (who: string) => ask(who, 'GET', '/v1/family/shop-orders');
const byKey = (who: string, key: unknown) => ask(who, 'GET', `/v1/family/shop-orders/orders/${key}`);

/** What the app sends when the family presses Pay: what the quote said, and a key for this one press. */
async function press(who: string, lines: Pick[], over: Record<string, unknown> = {}, memberId = MEMBER): Promise<Record<string, any>> {
  const seen = await quote(who, lines, memberId);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  return {
    memberId, key: newKey(), expectedTotalCents: seen.body.quote.totalCents, methodId: seen.body.method?.id,
    lines: seen.body.quote.lines.map((line: any) => ({ itemId: line.itemId, qty: line.qty, said: line.said, ...(line.variant ? { variant: line.variant } : {}) })), ...over,
  };
}
/** Quote, then Pay. */
async function order(who: string, lines: Pick[], over: Record<string, unknown> = {}, memberId = MEMBER) {
  const body = await press(who, lines, over, memberId);
  return { body, res: await pay(who, body) };
}

const count = async (table: string) => Number((await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n);
const ledger = async () => (await pool.query(`select * from manual_payments order by recorded_at, line_no`)).rows;
const orders = async () => (await pool.query(`select * from pro_shop_desk_lines order by created_at, request_key`)).rows;
const sales = async () => (await pool.query(`select sale_key, status from pro_shop_sale_stock order by created_at`)).rows;
const shelfQty = async (id: string, school = 'waunakee') => Number((await pool.query(`select qty from pro_shop_location_stock where item_id = $1 and location_id = $2`, [id, school])).rows[0]?.qty ?? 0);
const stock = (id: string, school: string, qty: number) => pool.query(
  `insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, $2, $3) on conflict (item_id, location_id) do update set qty = excluded.qty`, [id, school, qty]);
const switchOn = (...schools: string[]) => pool.query(`update locations set app_shop_orders_on = (id = any($1::text[]))`, [schools]);
const said = (res: { body: any }): string[] => {
  assert.ok(res.body.quote, JSON.stringify(res.body));
  return res.body.quote.lines.map((line: any) => line.said);
};
const calls = () => gateway.moneySent().length;
const NOT_TAKING = 'LVLUP Waunakee is not taking orders in the app right now. Nothing was charged. Show this list at the front desk to order.';

async function item(sku: string, name: string, brand: string, priceCents: number, over: { variants?: string[]; counted?: boolean; category?: string } = {}): Promise<string> {
  return String((await pool.query(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ($1, $2, $3, $4, 'Sample', $5, array['studio_pickup'], $6::jsonb, 1, $7) returning id::text as id`,
    [sku, name, brand, over.category ?? 'Sparring', priceCents, JSON.stringify(over.variants ?? []), over.counted === false ? null : 20])).rows[0].id);
}

/** One more saved method of a family, as the vault would have stored it. */
async function addMethod(over: { family?: string; school?: string; digits: string; last4: string; brand?: string | null; isDefault?: boolean; bank?: boolean; year?: number }): Promise<string> {
  return String((await pool.query(
    `insert into payment_profiles (location_id, family_id, customer_profile_id, payment_profile_id, brand, last4, exp_month, exp_year, environment, method_type, link_status, is_default)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'sandbox', $9, 'confirmed', $10) returning id::text as id`,
    [over.school ?? 'waunakee', over.family ?? FAMILY, '9300000' + over.digits, '8300000' + over.digits, over.bank ? null : over.brand ?? 'Mastercard', over.last4,
      over.bank ? null : 12, over.bank ? null : over.year ?? 2099, over.bank ? 'bank' : 'card', over.isDefault === true])).rows[0].id);
}

let GLOVES = '', BAG = '', TEE = '', OUT = '', BIG = '', LOOSE = '', STAFF_ONLY = '', NINJA_SOCKS = '', GRIPS = '', SAMPLE = '';
let CARD = '';

before(async () => {
  await openDesk('crm_shop_app_orders');
  await pool.query('insert into families (id) values ($1)', [ALDERS]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'waunakee', 'Ana', 'Alder', 'active'), ($3, $4, 'goninjaW', 'Sam', 'Sample', 'active')`,
    [ANA, ALDERS, SAM, FAMILY]);
  for (const [email, first, last, family] of [['alder@example.test', 'Kai', 'Alder', ALDERS], ['other@example.test', 'Robin', 'Other', VERONA_FAMILY]]) {
    const guardian = (await pool.query(`insert into guardians (email, first_name, last_name) values ($1, $2, $3) returning id`, [email, first, last])).rows[0].id;
    await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [family, guardian]);
  }
  // 5.5% of each price ends in half a cent or more, so taxing each line would come to one cent more than taxing the sum.
  GLOVES = await item('app-gloves', 'Sparring Gloves', 'lvlup', 4210);
  BAG = await item('app-bag', 'Gear Bag', 'shared', 3010);
  TEE = await item('app-tee', 'School Tee', 'lvlup', 2000, { variants: ['YS', 'YM', 'YL'], category: 'Apparel' });
  OUT = await item('app-chest', 'Chest Guard', 'lvlup', 5000);
  BIG = await item('app-set', 'Deluxe Sparring Set', 'lvlup', 12000);
  LOOSE = await item('app-patch', 'School Patch', 'lvlup', 500, { counted: false });
  STAFF_ONLY = await item('app-staff', 'X-Staff Jacket', 'lvlup', 6000);
  NINJA_SOCKS = await item('app-ninja-socks', 'Ninja Socks', 'goninja', 1200);
  GRIPS = await item('app-grips', 'Ninja Grip Tape', 'goninja', 1000);
  SAMPLE = String((await pool.query(`select id::text as id from pro_shop_items where sku = 'bo-staff'`)).rows[0].id);
});
after(closeDesk);
beforeEach(async () => {
  await pool.query(SQL);
  await clearMoney();
  await onePayer();
  for (const table of ['pro_shop_returns', 'shop_app_order_lines', 'shop_app_orders', 'pro_shop_desk_lines', 'pro_shop_sale_stock', 'pro_shop_stock_moves', 'public_rate_events', 'pro_shop_location_stock', 'sales_tax_settings']) {
    await pool.query(`delete from ${table}`);
  }
  await switchOn('waunakee');
  await pool.query(`update merchant_accounts set billing_paused = false, pass_through = true, environment = 'sandbox'`);
  await pool.query(`update recurring_billing_config set goninja_uses_lvlup_card = false`);
  await pool.query(`update members set status = 'active'`);
  await pool.query(`update pro_shop_items set price_cents = 4210, active = true where id = $1`, [GLOVES]);
  for (const id of [GLOVES, BAG, BIG, STAFF_ONLY, NINJA_SOCKS, SAMPLE]) await stock(id, 'waunakee', 3);
  await stock(TEE, 'waunakee', 4);
  await stock(OUT, 'waunakee', 0);
  await stock(GLOVES, 'verona', 3);
  await stock(GRIPS, 'goninjaW', 3);
  CARD = await saveCard(FAMILY, 'waunakee', '01');
  await saveCard(ALDERS, 'waunakee', '02');
});

/** The undo file ends its own transaction only when it gets to the end. */
async function undo(): Promise<void> {
  const client = await pool.connect();
  try { await client.query(UNDO); } catch (err) { await client.query('rollback'); throw err; } finally { client.release(); }
}

// ---------------------------------------------------------------------------
// Migration and the switch
// ---------------------------------------------------------------------------

test('SQL 272 runs twice, starts off at every school, and its undo stops while a school is on or a family has ordered', async () => {
  await pool.query(SQL);
  const column = (await pool.query(`select column_default, is_nullable from information_schema.columns where table_name = 'locations' and column_name = 'app_shop_orders_on'`)).rows[0];
  assert.deepEqual([column.column_default, column.is_nullable], ['false', 'NO']);
  const paid = await order(parent, [[GLOVES]]);
  assert.equal(paid.res.status, 200, JSON.stringify(paid.res.body));
  assert.ok(paid.res.body.order.number >= 1001);

  await assert.rejects(undo(), /STOP: ordering in the app is on at a school/);
  await switchOn();
  await assert.rejects(undo(), /STOP: keep 272\. A family ordered in the app/);
  assert.equal(await count('shop_app_orders'), 1, 'a stopped undo changed nothing');

  // What the family paid stays in the ledger and on Orders, whatever happens to these tables.
  await pool.query('delete from shop_app_orders');
  assert.equal(await count('shop_app_order_lines'), 0, 'the lines go with their order');
  await undo();
  assert.deepEqual((await pool.query(`select to_regclass('public.shop_app_orders') as a, to_regclass('public.shop_app_order_lines') as b`)).rows[0], { a: null, b: null });
  assert.equal(await count(`information_schema.columns where table_name = 'locations' and column_name = 'app_shop_orders_on'`), 0);
  assert.equal(await count(`schema_migrations where name = '272_app_shop_orders.sql'`), 0);
  assert.equal((await ledger()).length, 1);

  // A database without 272 answers the way it does today.
  assert.deepEqual((await page(parent)).body, { on: false });
  assert.deepEqual((await quote(parent, [[GLOVES]])).body.error, { code: 'app_orders_off', message: NOT_TAKING });
  assert.equal((await pay(parent, { ...paid.body, key: newKey() })).body.error.code, 'app_orders_off');
  assert.equal((await byKey(parent, paid.body.key)).status, 404);
  assert.deepEqual((await ask(desk, 'GET', `/v1/pro-shop/app-orders?memberId=${MEMBER}`)).body, { lines: [] });
  assert.equal(calls(), 1);

  await undo(); // a second run finds nothing to ask about
  await pool.query(SQL);
  assert.equal(await count('locations where app_shop_orders_on'), 0);
});

test('with the switch off the page says off, and nothing is priced, charged, or written', async () => {
  await switchOn();
  assert.deepEqual((await page(parent)).body, { on: false });
  assert.deepEqual((await page(riley)).body, { on: false });
  const body = { memberId: MEMBER, key: newKey(), expectedTotalCents: 4442, methodId: CARD, lines: [{ itemId: GLOVES, qty: 1, said: 'here' }] };
  for (const res of [await quote(parent, [[GLOVES]]), await pay(parent, body)]) {
    assert.deepEqual([res.status, res.body.error], [409, { code: 'app_orders_off', message: NOT_TAKING }]);
  }
  assert.equal(gateway.sent.length, 0);
  for (const table of ['shop_app_orders', 'billing_gateway_claims', 'pro_shop_sale_stock', 'public_rate_events', 'manual_payments']) assert.equal(await count(table), 0, table);

  // On at one school is on at that school only.
  await switchOn('waunakee');
  assert.deepEqual((await page(veronaParent)).body, { on: false });
  const verona = await quote(veronaParent, [[GLOVES]], VERONA_MEMBER);
  assert.deepEqual([verona.status, verona.body.error.code], [409, 'app_orders_off']);
  assert.match(verona.body.error.message, /^LVLUP Verona is not taking orders in the app right now\. Nothing was charged\./);
  // Another family's student is nobody this login can order for.
  assert.equal((await quote(parent, [[GLOVES]], VERONA_MEMBER)).status, 404);
  assert.equal((await quote(parent, [[GLOVES]], ANA)).status, 404);
  // A student who left cannot be ordered for.
  await pool.query(`update members set status = 'cancelled' where id = $1`, [MEMBER]);
  assert.equal((await quote(parent, [[GLOVES]])).body.error.code, 'app_orders_off');
  assert.equal(gateway.sent.length, 0);
});

test('staff, and nobody signed in, are not let in', async () => {
  for (const who of [desk, owner]) {
    const res = await page(who);
    assert.deepEqual([res.status, res.body.error.code], [403, 'forbidden']);
    assert.equal((await pay(who, await press(parent, [[GLOVES]]))).status, 403);
  }
  assert.equal((await page('')).status, 401);
  assert.equal(calls(), 0);
});

// ---------------------------------------------------------------------------
// The page, and the words the app proxy lets through
// ---------------------------------------------------------------------------

test('the page lists who can be ordered for, what each shelf has, and every field of it reaches the app', async () => {
  const first = await page(parent);
  assert.equal(first.status, 200);
  // Sam is at Go Ninja, where the switch is off.
  assert.deepEqual(first.body.children, [{ id: MEMBER, firstName: 'Riley', schoolId: 'waunakee', schoolName: 'LVLUP Waunakee' }]);
  assert.deepEqual([first.body.orders, first.body.checking], [[], []]);
  const shelf = first.body.shelf[0];
  assert.equal(shelf.schoolId, 'waunakee');
  for (const id of [GLOVES, BAG, BIG]) assert.ok(shelf.here.includes(id), id);
  assert.deepEqual([shelf.check, shelf.order], [[TEE], [OUT]]);
  // Not counted, staff only, a sample row, and Go Ninja's own: not sold in the app at an LVLUP school.
  for (const id of [LOOSE, STAFF_ONLY, SAMPLE, NINJA_SOCKS, GRIPS]) assert.ok(![...shelf.here, ...shelf.check, ...shelf.order].includes(id), id);

  const paid = await order(parent, [[GLOVES], [OUT, 2]]);
  const seen = await page(parent);
  assert.deepEqual(seen.body.orders.map((row: any) => [row.number, row.firstName, row.schoolName, row.totalCents, row.lines.map((line: any) => [line.name, line.variant, line.qty])]),
    [[paid.res.body.order.number, 'Riley', 'LVLUP Waunakee', paid.body.expectedTotalCents, [['Sparring Gloves', '', 1], ['Chest Guard', '', 2]]]]);
  assert.match(seen.body.orders[0].orderedOn, /^\d{4}-\d{2}-\d{2}$/);
  // No card, no payment number, and no invoice number on the list.
  assert.doesNotMatch(JSON.stringify(seen.body), /1111|Visa|app:|press-of-pay|invoice/i);

  // The members site deletes fields whose name holds one of these. None of ours does.
  const dropped = /ata|gymdesk|phone|mobile|sms|member_id|membership|lastname|last_name|plan_name|planname/i;
  const names = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) { names.add(key); walk(child); }
  };
  for (const body of [seen.body, (await quote(parent, [[TEE, 1, 'YM']])).body, paid.res.body, (await byKey(parent, paid.body.key)).body]) walk(body);
  assert.ok(names.size > 25, [...names].join(' '));
  assert.deepEqual([...names].filter(name => dropped.test(name)), []);
});

// ---------------------------------------------------------------------------
// Price, tax, fee
// ---------------------------------------------------------------------------

test('the price and the sales tax come from the server, and the card is charged for items plus tax with no fee', async () => {
  // A price in the request is not read.
  const seen = await ask(parent, 'POST', '/v1/family/shop-orders/quote', { memberId: MEMBER, lines: [{ itemId: GLOVES, qty: 1, unitCents: 1, priceCents: 1 }, { itemId: BAG, qty: 1, lineCents: 1 }], totalCents: 2, taxCents: 0 });
  assert.equal(seen.status, 200);
  const { lines, ...sums } = seen.body.quote;
  // 5.5% of $72.20 is $3.971. Line by line it would be $2.32 + $1.66.
  assert.deepEqual(sums, { subtotalCents: 7220, taxCents: 397, taxRateMilli: 5500, totalCents: 7617 });
  assert.deepEqual(lines.map((line: any) => [line.name, line.variant, line.qty, line.unitCents, line.lineCents, line.said, line.sayText]), [
    ['Sparring Gloves', '', 1, 4210, 4210, 'here', 'In stock. Ready in 1 to 2 days.'], ['Gear Bag', '', 1, 3010, 3010, 'here', 'In stock. Ready in 1 to 2 days.'],
  ]);
  assert.deepEqual([seen.body.schoolId, seen.body.schoolName, seen.body.payOnline, seen.body.problem, seen.body.charged, seen.body.freeNote], ['waunakee', 'LVLUP Waunakee', true, null, false, null]);
  // The brand and the last four, before paying.
  assert.deepEqual(seen.body.method, { id: CARD, label: 'Visa ending 1111', methodType: 'card' });
  assert.deepEqual([gateway.sent.length, await count('shop_app_orders'), await count('billing_gateway_claims'), await count('public_rate_events')], [0, 0, 0, 0], 'a quote writes nothing');

  // The school passes its card fee on for tuition. A shop sale has none.
  assert.equal((await pool.query(`select pass_through from merchant_accounts where location_id = 'waunakee'`)).rows[0].pass_through, true);
  const paid = await order(parent, [[GLOVES], [BAG]]);
  assert.deepEqual([paid.res.status, paid.res.body.status, paid.res.body.charged], [200, 'paid', true], JSON.stringify(paid.res.body));
  const sent = gateway.moneySent();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].amount, '76.17');
  // The saved method the quote named, and nothing typed.
  assert.deepEqual([sent[0].profile.customerProfileId, sent[0].profile.paymentProfile.paymentProfileId, gateway.sent[0].login], ['910000001', '810000001', 'login-waunakee']);
  assert.doesNotMatch(JSON.stringify(sent[0]), /creditCard|cardNumber|opaqueData/);
  const got = paid.res.body.order;
  assert.match(got.invoiceNumber, /^app[a-z0-9]{16}$/);
  assert.equal(sent[0].order.invoiceNumber, got.invoiceNumber);
  assert.deepEqual([got.subtotalCents, got.taxCents, got.taxRateMilli, got.totalCents, got.methodLabel, got.firstName, got.schoolName], [7220, 397, 5500, 7617, 'Visa ending 1111', 'Riley', 'LVLUP Waunakee']);

  const rows = await ledger();
  assert.deepEqual(rows.map(row => [row.description, row.amount_cents, row.qty, row.fee_cents, row.kind, row.source, row.ref_id, row.location_id, row.note]), [
    ['Sparring Gloves', 4210, 1, 0, 'retail', 'pos', GLOVES, 'waunakee', 'Ordered in the app by the family'], ['Gear Bag', 3010, 1, 0, 'retail', 'pos', BAG, 'waunakee', 'Ordered in the app by the family'],
  ]);
  assert.equal(rows.reduce((sum, row) => sum + row.tax_cents, 0), 397);
  assert.equal(rows.reduce((sum, row) => sum + row.total_cents, 0), 7617);
  assert.deepEqual([rows[0].claim_key, rows[0].family_id, rows[0].member_id, rows[0].payer_guardian_id], [`app:${paid.body.key}`, FAMILY, MEMBER, null]);

  // One receipt, as for every one-time purchase.
  assert.equal(paid.res.body.receiptEmail, 'sent');
  assert.equal(gateway.emails.length, 1);
  assert.deepEqual(gateway.emails.flatMap(mail => mail.to), ['parent@example.test']);
  for (const words of ['Sparring Gloves', 'Gear Bag', 'Sales tax', '$76.17', 'Pick up at LVLUP Waunakee.']) assert.ok(gateway.emails[0].text.includes(words), words + '\n' + gateway.emails[0].text);
  assert.doesNotMatch(gateway.emails[0].text, /fee/i);
});

test('a changed price is shown again and not charged, an order over the limit and a school with no sales tax are refused', async () => {
  const body = await press(parent, [[GLOVES, 2]]);
  assert.equal(body.expectedTotalCents, 8883);
  await pool.query(`update pro_shop_items set price_cents = 4500 where id = $1`, [GLOVES]);
  const changed = await pay(parent, body);
  assert.deepEqual([changed.status, changed.body.error], [409, { code: 'total_changed', message: 'The price changed. The total is now $94.95. Nothing was charged. Look it over and press Pay again.' }]);
  assert.deepEqual([changed.body.quote.totalCents, changed.body.quote.lines[0].unitCents, changed.body.charged, changed.body.method.id], [9495, 4500, false, CARD]);
  // No total at all is not "whatever it costs".
  const { expectedTotalCents: _none, ...bare } = body;
  assert.equal((await pay(parent, { ...bare, key: newKey() })).body.error.code, 'total_changed');
  assert.equal((await pay(parent, { ...body, key: newKey(), expectedTotalCents: 9495 })).body.status, 'paid');
  assert.equal(calls(), 1);

  // $120 five times is over $500.
  const over = await quote(parent, [[BIG, 5]]);
  assert.deepEqual([over.status, over.body.error], [409, { code: 'over_limit', message: 'This order is over $500. Take something out, or order at the front desk. Nothing was charged.' }]);
  assert.equal((await pay(parent, { memberId: MEMBER, key: newKey(), expectedTotalCents: 63300, methodId: CARD, lines: [{ itemId: BIG, qty: 5, said: 'order' }] })).body.error.code, 'over_limit');
  for (const lines of [[[GLOVES, 6]], [[GLOVES, 0]], [[GLOVES], [GLOVES]], []] as Pick[][]) assert.equal((await quote(parent, lines)).status, 400, JSON.stringify(lines));
  assert.equal((await quote(parent, Array.from({ length: 11 }, () => [GLOVES] as Pick))).status, 400);

  // The owner saved 0% for the shop. Sales tax is always added here, so nothing is sold.
  await pool.query(`insert into sales_tax_settings (location_id, rate_milli, proshop_on) values ('waunakee', 0, true)`);
  for (const res of [await quote(parent, [[BAG]]), await pay(parent, { memberId: MEMBER, key: newKey(), expectedTotalCents: 3010, methodId: CARD, lines: [{ itemId: BAG, qty: 1, said: 'here' }] })]) {
    assert.deepEqual([res.status, res.body.error], [409, { code: 'cards_off', message: NOT_TAKING }]);
  }
  assert.equal(calls(), 1);
});

// ---------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------

test('only the default saved method is charged, and never the first, the newest, or the next one after an expired default', async () => {
  // Two methods, one marked: that one.
  await pool.query(`update payment_profiles set is_default = false`);
  const second = await addMethod({ digits: '22', last4: '2222', isDefault: true });
  const marked = await quote(parent, [[BAG]]);
  assert.deepEqual([marked.body.method, marked.body.payOnline], [{ id: second, label: 'Mastercard ending 2222', methodType: 'card' }, true]);

  // The family read "Visa ending 1111". Their default is another card now, so they read again first.
  const stale = await pay(parent, { memberId: MEMBER, key: newKey(), expectedTotalCents: marked.body.quote.totalCents, methodId: CARD, lines: [{ itemId: BAG, qty: 1, said: 'here' }] });
  assert.deepEqual([stale.status, stale.body.error], [409, { code: 'method_changed', message: 'Your default card changed. It is now Mastercard ending 2222. Nothing was charged. Press Pay again to use it.' }]);
  assert.deepEqual([stale.body.method.id, stale.body.charged], [second, false]);
  assert.equal(calls(), 0);
  const paid = await order(parent, [[BAG]]);
  assert.equal(paid.res.body.order.methodLabel, 'Mastercard ending 2222');
  assert.deepEqual([gateway.moneySent()[0].profile.customerProfileId, gateway.moneySent()[0].profile.paymentProfile.paymentProfileId], ['930000022', '830000022']);

  // None marked, and all marked (what the GymDesk import left): nobody has chosen.
  for (const all of [false, true]) {
    await pool.query(`update payment_profiles set is_default = $1 where family_id = $2`, [all, FAMILY]);
    const none = await quote(parent, [[GLOVES]]);
    assert.deepEqual([none.status, none.body.payOnline, none.body.method, none.body.problem],
      [200, false, null, { code: 'no_default', message: 'You have more than one card and no default. Choose your default on the Payments page. Then come back.' }]);
    assert.equal(none.body.quote.totalCents, 4442, 'the price is still shown');
    const res = await pay(parent, { memberId: MEMBER, key: newKey(), expectedTotalCents: 4442, methodId: CARD, lines: [{ itemId: GLOVES, qty: 1, said: 'here' }] });
    assert.deepEqual([res.status, res.body.error.code], [409, 'no_default']);
    assert.match(res.body.error.message, /Nothing was charged\.$/);
  }

  // The default has expired, and a good card is saved too. The good one is not charged in its place.
  await pool.query(`update payment_profiles set is_default = (id = $1), exp_year = case when id = $1 then 2020 else exp_year end where family_id = $2`, [second, FAMILY]);
  const expired = await quote(parent, [[GLOVES]]);
  assert.deepEqual([expired.body.payOnline, expired.body.method, expired.body.problem],
    [false, null, { code: 'card_expired', message: 'Mastercard ending 2222 has expired. Update it on the Payments page. Then come back.' }]);
  for (const methodId of [second, CARD]) {
    const res = await pay(parent, { memberId: MEMBER, key: newKey(), expectedTotalCents: 4442, methodId, lines: [{ itemId: GLOVES, qty: 1, said: 'here' }] });
    assert.deepEqual([res.status, res.body.error.code], [409, 'card_expired']);
  }

  // No saved method at all.
  await pool.query(`delete from payment_profiles where family_id = $1`, [FAMILY]);
  const empty = await quote(parent, [[GLOVES]]);
  assert.deepEqual([empty.body.payOnline, empty.body.problem], [false, { code: 'no_saved_method', message: 'You have no saved card at LVLUP Waunakee. Add one on the Payments page. Then come back.' }]);
  assert.equal((await pay(parent, { memberId: MEMBER, key: newKey(), expectedTotalCents: 4442, methodId: CARD, lines: [{ itemId: GLOVES, qty: 1, said: 'here' }] })).body.error.code, 'no_saved_method');
  assert.equal(calls(), 1, 'only the one order that named the default');

  // A bank account that is the default is charged, and named.
  const bank = await addMethod({ digits: '33', last4: '6789', bank: true, isDefault: true });
  const withBank = await order(parent, [[GLOVES]]);
  assert.deepEqual([withBank.res.status, withBank.res.body.status, withBank.res.body.order.methodLabel, withBank.body.methodId], [200, 'paid', 'Bank account ending 6789', bank], JSON.stringify(withBank.res.body));
  assert.equal(gateway.moneySent()[1].profile.paymentProfile.paymentProfileId, '830000033');
});

test('a card number, a card token, or any field for one is refused before anything else', async () => {
  const good = await press(parent, [[GLOVES]]);
  // The public test number, in pieces so that no file holds anything shaped like a card.
  const typed = ['4111', '1111', '1111', '1111'];
  const tries: Record<string, unknown>[] = [
    { opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'eyJ0b2tlbiI6Im9uY2UifQ==' } },
    { cardNumber: typed.join('') }, { card: { number: typed.join(' '), code: '123' } }, { payment: { cvv: '123' } }, { expiration: '12/30' },
    { bank: { routingNumber: '000000000', accountNumber: '000111' } }, { note: `use ${typed.join(' ')} please` }, { note: Number(typed.join('')) },
    { lines: [{ itemId: GLOVES, qty: 1, said: 'here', cardCode: '123' }] },
  ];
  for (const more of tries) {
    for (const path of ['pay', 'quote']) {
      const res = await ask(parent, 'POST', `/v1/family/shop-orders/${path}`, { ...good, key: newKey(), ...more });
      assert.deepEqual([res.status, res.body.error], [400, { code: 'card_not_allowed', message: 'Card numbers are not accepted here. Nothing was charged.' }], `${path} ${JSON.stringify(more)}`);
    }
  }
  // Also with the switch off, and with a key that was already used.
  await switchOn();
  assert.equal((await pay(parent, { ...good, opaqueData: { dataValue: 'x' } })).body.error.code, 'card_not_allowed');
  assert.deepEqual([gateway.sent.length, await count('shop_app_orders'), await count('billing_gateway_claims')], [0, 0, 0]);
  for (const key of ['short', 'UPPER-CASE-KEY-000001', 'has_underscore_000001', '', 'x'.repeat(65)]) assert.equal((await pay(parent, { ...good, key })).body.error.code, 'idempotency_required', key);
});

// ---------------------------------------------------------------------------
// Once only
// ---------------------------------------------------------------------------

test('one press is one charge: the same key again, also at the same moment, answers what already happened', async () => {
  const first = await order(parent, [[GLOVES]]);
  const again = await pay(parent, first.body);
  assert.deepEqual([first.res.status, again.status, again.body.status, again.body.order.number], [200, 200, 'paid', first.res.body.order.number]);
  // Asked before the price and the shelf: a change since the first press does not turn a paid order into a refusal.
  await pool.query(`update pro_shop_items set price_cents = 9900 where id = $1`, [GLOVES]);
  await switchOn();
  assert.equal((await pay(parent, first.body)).body.order.totalCents, 4442);
  assert.deepEqual([calls(), gateway.emails.length, (await ledger()).length, (await orders()).length, await count('billing_gateway_claims')], [1, 1, 1, 1, 1]);
  await switchOn('waunakee');
  await pool.query(`update pro_shop_items set price_cents = 4210 where id = $1`, [GLOVES]);

  // The same key with something else in the bag, for someone else, or from another family.
  const other = await press(parent, [[BAG]]);
  for (const res of [await pay(parent, { ...other, key: first.body.key }), await pay(parent, { ...first.body, lines: [{ itemId: GLOVES, qty: 2, said: 'here' }] }), await pay(alder, { ...first.body, memberId: ANA })]) {
    assert.deepEqual([res.status, res.body.error], [409, { code: 'key_in_use', message: 'Refresh the page and start again. Nothing was charged.' }]);
  }
  // The answer by key is for the login that paid.
  assert.deepEqual([(await byKey(parent, first.body.key)).body.status, (await byKey(parent, first.body.key)).body.order.number], ['paid', first.res.body.order.number]);
  const stranger = await byKey(alder, first.body.key);
  assert.deepEqual([stranger.status, stranger.body.error.message], [404, 'No such payment.']);
  assert.equal((await byKey(parent, 'never-pressed-key-000001')).status, 404);
  assert.equal(calls(), 1);

  // Two taps, or two phones, with the same key at the same moment.
  const twice = await press(parent, [[BAG]]);
  gateway.slowMs = 300;
  try {
    const answers = await Promise.all([1, 2, 3].map(() => pay(parent, twice)));
    assert.deepEqual(answers.map(res => res.body.status).sort(), ['checking', 'checking', 'paid'], JSON.stringify(answers.map(res => res.body)));
    assert.deepEqual(answers.map(res => res.status).sort(), [200, 202, 202]);
  } finally { gateway.slowMs = 0; }
  assert.deepEqual([calls(), await count('shop_app_orders'), (await pay(parent, twice)).body.status], [2, 2, 'paid']);
});

test('an answer that is lost means being checked: nothing retries, the same thing cannot be paid again, and the family is told', async () => {
  await stock(GLOVES, 'waunakee', 1);
  gateway.answer = 'drop';
  const lost = await order(parent, [[GLOVES]]);
  gateway.answer = 'approve';
  assert.deepEqual([lost.res.status, lost.res.body.status, lost.res.body.charged], [202, 'checking', false]);
  assert.equal(lost.res.body.message, 'Your payment is being checked. Do not pay again. The school will find out if it went through.');
  assert.equal(lost.res.body.receiptEmail, undefined);
  for (const res of [await byKey(parent, lost.body.key), await pay(parent, lost.body), await pay(parent, lost.body)]) assert.deepEqual([res.status, res.body.status, res.body.order.number], [202, 'checking', lost.res.body.order.number]);
  assert.deepEqual([calls(), gateway.emails.length, (await ledger()).length, (await orders()).length], [1, 0, 0, 0]);
  assert.deepEqual(await sales(), [{ sale_key: `app:${lost.body.key}`, status: 'open' }]);
  // Staff find it under Sales to finish, and it cannot be finished there before the payment is settled.
  // (The list waits a minute, so a sale a desk is still finishing is not on it.)
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 minutes'`);
  const waiting = (await ask(desk, 'GET', '/v1/pro-shop/sales/unfinished')).body.sales;
  assert.deepEqual(waiting.map((sale: any) => [sale.saleKey, sale.buyerName, sale.paid, sale.checkInvoice, sale.totalCents]),
    [[`app:${lost.body.key}`, 'Riley Sample', false, lost.res.body.order.invoiceNumber, 4442]], JSON.stringify(waiting));
  const claim = (await pool.query(`select status, staff_reason, invoice_number, amount_cents from billing_gateway_claims`)).rows;
  assert.deepEqual(claim, [{ status: 'declined', staff_reason: 'unconfirmed', invoice_number: lost.res.body.order.invoiceNumber, amount_cents: 4442 }]);

  // The list says so, with no card and no payment number.
  const seen = await page(parent);
  assert.deepEqual([seen.body.orders, seen.body.checking.map((row: any) => [row.number, row.firstName, row.totalCents, row.lines])],
    [[], [[lost.res.body.order.number, 'Riley', 4442, [{ name: 'Sparring Gloves', variant: '', qty: 1 }]]]]);
  assert.doesNotMatch(JSON.stringify(seen.body), /1111|Visa|app:|press-of-pay|invoice/i);
  assert.deepEqual((await page(alder)).body.checking, []);

  // A new key is another phone, or the app opened again.
  const words = 'A payment for Sparring Gloves for Riley is still being checked. Do not pay again. Nothing new was charged.';
  const look = await quote(parent, [[GLOVES]]);
  assert.deepEqual([look.status, look.body.payOnline, look.body.problem], [200, false, { code: 'still_checking', message: words }]);
  const second = await pay(parent, { memberId: MEMBER, key: newKey(), expectedTotalCents: 4442, methodId: CARD, lines: [{ itemId: GLOVES, qty: 1, said: 'order' }], confirmRepeat: true });
  assert.deepEqual([second.status, second.body.error], [409, { code: 'still_checking', message: words }]);
  assert.deepEqual([calls(), await count('shop_app_orders'), await count('billing_gateway_claims')], [1, 1, 1]);
  // It still holds the last piece, so nobody else is promised it.
  assert.deepEqual(said(await quote(alder, [[GLOVES]], ANA)), ['order']);
  // Something else for the same student goes on.
  assert.equal((await order(parent, [[BAG]])).res.body.status, 'paid');
  assert.equal(calls(), 2);
});

test('a charge staff found did go through is saved once, and one they did not find frees the piece and the family can order again', async () => {
  await stock(GLOVES, 'waunakee', 1);
  gateway.answer = 'drop';
  const lost = await order(parent, [[GLOVES]]);
  gateway.answer = 'approve';
  const saleKey = `app:${lost.body.key}`;

  // It went through after all. The claim is approved and nothing else was written yet.
  await pool.query(`update billing_gateway_claims set status = 'approved', gateway_trans_id = '40099', staff_reason = null where idempotency_key = $1`, [saleKey]);
  const read = await byKey(parent, lost.body.key);
  assert.deepEqual([read.status, read.body.status, (await ledger()).length, (await orders()).length], [200, 'paid', 0, 0], 'reading writes nothing');
  assert.deepEqual((await page(parent)).body.orders[0].lines.map((line: any) => [line.status, line.statusText]), [['paid', 'Paid. We have your order.']]);
  // The next press with that key saves the payment, puts it on Orders, and sends the receipt. Once.
  for (let i = 0; i < 3; i++) assert.deepEqual([(await pay(parent, lost.body)).body.status, (await ledger()).length, (await orders()).length, gateway.emails.length], ['paid', 1, 1, 1]);
  assert.deepEqual([(await ledger())[0].gateway_trans_id, (await ledger())[0].total_cents, calls()], ['40099', 4442, 1]);
  assert.deepEqual(await sales(), [{ sale_key: saleKey, status: 'done' }]);

  // Another order, and this time staff find no charge and take it off their list.
  gateway.answer = 'drop';
  const none = await order(parent, [[BAG]]);
  gateway.answer = 'approve';
  assert.equal(none.res.body.status, 'checking');
  await pool.query(`update billing_gateway_claims set staff_reason = 'staff_not_charged' where idempotency_key = $1`, [`app:${none.body.key}`]);
  await pool.query(`update pro_shop_sale_stock set status = 'dropped', closed_at = now() where sale_key = $1`, [`app:${none.body.key}`]);
  const gone = await byKey(parent, none.body.key);
  assert.deepEqual([gone.status, gone.body.status, gone.body.charged], [402, 'declined', false]);
  assert.match(gone.body.error.message, /was not charged\. Nothing was ordered\./);
  assert.deepEqual((await page(parent)).body.checking, []);
  assert.equal((await order(parent, [[BAG]])).res.body.status, 'paid');
});

test('a clear decline orders nothing, holds nothing, and the next try is a new payment', async () => {
  await stock(GLOVES, 'waunakee', 1);
  gateway.answer = 'decline';
  const no = await order(parent, [[GLOVES]]);
  gateway.answer = 'approve';
  assert.deepEqual([no.res.status, no.res.body.status, no.res.body.charged], [402, 'declined', false]);
  assert.deepEqual(no.res.body.error, { code: 'charge_declined', message: 'Visa ending 1111 was not charged. Nothing was ordered. Update your card on the Payments page, or pay at the front desk.' });
  assert.deepEqual([await sales(), (await orders()).length, (await ledger()).length, gateway.emails.length], [[{ sale_key: `app:${no.body.key}`, status: 'dropped' }], 0, 0, 0]);
  assert.deepEqual([(await page(parent)).body.orders, (await page(parent)).body.checking], [[], []]);
  // The same key stays declined and sends nothing more.
  assert.deepEqual([(await pay(parent, no.body)).status, (await byKey(parent, no.body.key)).status, calls()], [402, 402, 1]);
  // The piece is free again, for this family and the next.
  assert.deepEqual(said(await quote(alder, [[GLOVES]], ANA)), ['here']);
  const yes = await order(parent, [[GLOVES]]);
  assert.deepEqual([yes.res.body.status, calls()], ['paid', 2]);
});

test('the same thing for the same student within a day is asked first, and one more tap orders it again', async () => {
  const first = await order(parent, [[GLOVES], [BAG]]);
  assert.equal(first.res.body.status, 'paid');
  const words = 'You already ordered this today: Sparring Gloves for Riley. It was charged once. Nothing new was charged. Order it again?';
  // The quote says it and still shows the Pay button: the question is asked on the page.
  const look = await quote(parent, [[GLOVES]]);
  assert.deepEqual([look.body.payOnline, look.body.problem, look.body.repeat], [true, null, { code: 'already_ordered', message: words, itemIds: [GLOVES] }]);
  const body = await press(parent, [[GLOVES]]);
  const stop = await pay(parent, body);
  assert.deepEqual([stop.status, stop.body.error, stop.body.itemIds, stop.body.charged], [409, { code: 'already_ordered', message: words }, [GLOVES], false]);
  assert.deepEqual([calls(), await count('shop_app_orders'), await count('billing_gateway_claims'), await sales()], [1, 1, 1, [{ sale_key: `app:${first.body.key}`, status: 'done' }]], 'the refusal left nothing behind');
  // The same key goes on once the parent said yes.
  const yes = await pay(parent, { ...body, confirmRepeat: true });
  assert.deepEqual([yes.status, yes.body.status, calls()], [200, 'paid', 2]);
  assert.deepEqual((await pool.query(`select repeat_of from shop_app_orders where sale_key = $1`, [`app:${body.key}`])).rows, [{ repeat_of: `app:${first.body.key}` }]);
  // Another student, or another item, is not the same thing.
  assert.equal((await quote(parent, [[TEE, 1, 'YM']])).body.repeat, undefined);
  // The next day it is just an order.
  await pool.query(`update shop_app_orders set created_at = now() - interval '25 hours'`);
  assert.equal((await quote(parent, [[GLOVES]])).body.repeat, undefined);
  assert.equal((await order(parent, [[GLOVES]])).res.body.status, 'paid');
});

test('two parents with one purse who pay for the same thing at the same moment send one charge', async () => {
  const other = (await pool.query(`insert into guardians (email, first_name, last_name) values ('lee@example.test', 'Lee', 'Sample') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [FAMILY, other]);
  const [mine, theirs] = [await press(parent, [[GLOVES]]), await press(lee, [[GLOVES]])];
  assert.equal(theirs.methodId, CARD, 'one purse: the family default');
  gateway.slowMs = 300;
  try {
    const answers = await Promise.all([pay(parent, mine), pay(lee, theirs), pay(parent, { ...mine, key: newKey() })]);
    assert.deepEqual(answers.map(res => res.body.status || res.body.error.code).sort(), ['paid', 'still_checking', 'still_checking'], JSON.stringify(answers.map(res => res.body)));
  } finally { gateway.slowMs = 0; }
  assert.deepEqual([calls(), await count('shop_app_orders'), await count('billing_gateway_claims')], [1, 1, 1]);
  // Afterwards the other parent is asked, like the one who paid.
  assert.equal((await pay(lee, { ...theirs, key: newKey() })).body.error.code, 'already_ordered');
  assert.equal((await page(lee)).body.orders.length, 1, 'one purse: both see the order');
});

// ---------------------------------------------------------------------------
// Two parents who pay separately
// ---------------------------------------------------------------------------

test('where two parents each pay a part, each one uses their own method and never learns of the other one\'s order', async () => {
  await pool.query(`delete from payment_profiles where family_id = $1`, [FAMILY]);
  const { jordanCard, leeCard } = await twoPayers();
  const jordan = (await pool.query(`select id::text as id from guardians where email = 'parent@example.test'`)).rows[0].id;
  const mine = await order(parent, [[GLOVES]]);
  assert.deepEqual([mine.res.status, mine.res.body.status, mine.body.methodId, mine.res.body.order.methodLabel], [200, 'paid', jordanCard, 'Visa ending 4411'], JSON.stringify(mine.res.body));
  assert.equal(gateway.moneySent()[0].profile.paymentProfile.paymentProfileId, '820004411');
  // The payment and the order say who paid, and the receipt goes to that parent only.
  assert.deepEqual([(await ledger())[0].payer_guardian_id, (await pool.query(`select payer_guardian_id::text as id from shop_app_orders`)).rows[0].id], [jordan, jordan]);
  assert.deepEqual(gateway.emails.flatMap(mail => mail.to), ['parent@example.test']);

  // Lee is offered Lee's own card, and sees none of it.
  const look = await quote(lee, [[BAG]]);
  assert.deepEqual([look.body.method, look.body.payOnline], [{ id: leeCard, label: 'Visa ending 4422', methodType: 'card' }, true]);
  const leePage = await page(lee);
  assert.deepEqual([leePage.body.orders, leePage.body.checking, (await page(parent)).body.orders.length], [[], [], 1]);
  assert.equal((await byKey(lee, mine.body.key)).status, 404);
  assert.equal((await pay(lee, mine.body)).body.error.code, 'key_in_use');

  // The same item for the same child: stopped, with no name, item, amount, or card. A yes does not lift it.
  const same = await quote(lee, [[GLOVES]]);
  const words = 'This cannot be ordered here right now. Please ask at the front desk. Nothing was charged.';
  assert.deepEqual([same.body.payOnline, same.body.problem, same.body.repeat], [false, { code: 'ask_front_desk', message: words }, undefined]);
  for (const confirmRepeat of [false, true]) {
    const res = await pay(lee, { memberId: MEMBER, key: newKey(), expectedTotalCents: 4442, methodId: leeCard, lines: [{ itemId: GLOVES, qty: 1, said: 'here' }], confirmRepeat });
    assert.deepEqual([res.status, res.body.error], [409, { code: 'ask_front_desk', message: words }]);
    assert.doesNotMatch(JSON.stringify(res.body), /Jordan|4411|Gloves|44\.42|4442/);
  }
  // The same while the other parent's payment is being checked.
  gateway.answer = 'drop';
  assert.equal((await order(parent, [[BAG]])).res.body.status, 'checking');
  gateway.answer = 'approve';
  assert.deepEqual([(await quote(lee, [[BAG]])).body.problem.code, (await page(lee)).body.checking], ['ask_front_desk', []]);
  assert.equal((await quote(parent, [[BAG]])).body.problem.code, 'still_checking');
  assert.equal(calls(), 2);
  // Lee pays for something else with Lee's card.
  const own = await order(lee, [[TEE, 1, 'YM']]);
  assert.deepEqual([own.res.body.status, own.res.body.order.methodLabel, gateway.moneySent()[2].profile.paymentProfile.paymentProfileId], ['paid', 'Visa ending 4422', '820004422']);
  assert.deepEqual((await page(lee)).body.orders.map((row: any) => row.lines[0].name), ['School Tee']);
  assert.deepEqual(gateway.emails.flatMap(mail => mail.to), ['parent@example.test', 'lee@example.test']);

  // A guardian who is neither payer sees the price and cannot pay.
  const third = (await pool.query(`insert into guardians (email, first_name, last_name) values ('kit@example.test', 'Kit', 'Sample') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [FAMILY, third]);
  try {
    const kit = login({ role: 'guardian', email: 'kit@example.test', locationIds: [], familyIds: [FAMILY], platformRole: 'family' });
    const shut = await quote(kit, [[BIG]]);
    assert.deepEqual([shut.status, shut.body.quote.totalCents, shut.body.payOnline, shut.body.method, shut.body.problem],
      [200, 12660, false, null, { code: 'closed', message: 'This order cannot be paid from this sign-in. Please ask at the front desk.' }]);
    for (const methodId of [jordanCard, leeCard]) {
      const res = await pay(kit, { memberId: MEMBER, key: newKey(), expectedTotalCents: 12660, methodId, lines: [{ itemId: BIG, qty: 1, said: 'here' }] });
      assert.deepEqual([res.status, res.body.error, res.body.method], [409, { code: 'closed', message: 'This order cannot be paid from this sign-in. Please ask at the front desk. Nothing was charged.' }, null]);
    }
    assert.deepEqual([(await page(kit)).body.orders, (await page(kit)).body.checking], [[], []]);
  } finally {
    await pool.query(`delete from guardian_families where guardian_id = $1`, [third]);
    await pool.query(`delete from guardians where id = $1`, [third]);
  }
  assert.equal(calls(), 3);
});

// ---------------------------------------------------------------------------
// Who may pay
// ---------------------------------------------------------------------------

test('a student sees the price and cannot pay, and a staff view of the family reads the list and nothing else', async () => {
  const look = await quote(riley, [[GLOVES]]);
  assert.deepEqual([look.status, look.body.quote.totalCents, look.body.payOnline, look.body.method, look.body.problem],
    [200, 4442, false, null, { code: 'parent_only', message: 'A parent or guardian on the account can sign in and pay for this.' }]);
  const res = await pay(riley, { memberId: MEMBER, key: newKey(), expectedTotalCents: 4442, methodId: CARD, lines: [{ itemId: GLOVES, qty: 1, said: 'here' }] });
  assert.equal(res.status, 404);
  assert.equal(calls(), 0);

  // The student sees the orders that are for them, and not a brother's or sister's.
  await switchOn('waunakee', 'goninjaW');
  await saveCard(FAMILY, 'goninja_waunakee', '07');
  const forRiley = await order(parent, [[GLOVES]]);
  const forSam = await order(parent, [[GRIPS]], {}, SAM);
  assert.deepEqual([forRiley.res.body.status, forSam.res.body.status], ['paid', 'paid'], JSON.stringify(forSam.res.body));
  assert.deepEqual((await page(parent)).body.orders.map((row: any) => row.firstName).sort(), ['Riley', 'Sam']);
  const own = await page(riley);
  assert.deepEqual([own.body.children.map((kid: any) => kid.firstName), own.body.orders.map((row: any) => row.firstName)], [['Riley'], ['Riley']]);
  assert.equal((await byKey(riley, forSam.body.key)).status, 404);

  // Staff who open the members site as this family.
  const opened = await ask(owner, 'POST', '/v1/desk/view-as', { memberId: MEMBER });
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  const view = 'Bearer ' + String(opened.body.url).split('#viewas=')[1];
  const seen = await page(view);
  assert.deepEqual([seen.status, seen.body.on, seen.body.orders.length], [200, true, 2]);
  const body = await press(parent, [[BAG]]);
  for (const answer of [await pay(view, body), await ask(view, 'POST', '/v1/family/shop-orders/quote', body), await byKey(view, forRiley.body.key)]) {
    assert.deepEqual([answer.status, answer.body.error.code], [403, 'view_only']);
  }
  // Also if the router ever let one through.
  const actor = { role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: [FAMILY], memberId: null, viewAs: { hideMoney: true } } as any;
  await assert.rejects(handleFamilyShopOrders({ method: 'POST', parts: ['v1', 'family', 'shop-orders', 'pay'], body, actor, pool: pool as any, env: ENV as any }), /read-only/);
  await assert.rejects(handleFamilyShopOrders({ method: 'POST', parts: ['v1', 'family', 'shop-orders', 'quote'], body, actor, pool: pool as any, env: ENV as any }), /read-only/);
  // Staff who may not see money get the list with no amount.
  const hidden = await handleFamilyShopOrders({ method: 'GET', parts: ['v1', 'family', 'shop-orders'], body: {}, actor, pool: pool as any, env: ENV as any });
  assert.deepEqual((hidden.body.orders as any[]).map(row => row.totalCents), [null, null]);
  assert.equal(calls(), 2);
});

test('the eleventh try in an hour, a paused school, and a Worker with charges or receipts off all refuse before the card', async () => {
  const body = await press(parent, [[GLOVES]]);
  for (const flag of ['BILLING_CHARGES_ENABLED', 'POS_CHARGES_ENABLED', 'PAYMENT_RECEIPTS_ENABLED', 'EMAIL_DELIVERY_ENABLED']) {
    const res = await pay(parent, { ...body, key: newKey() }, { [flag]: '0' });
    assert.deepEqual([res.status, res.body.error], [409, { code: 'cards_off', message: NOT_TAKING }], flag);
    const look = await quote(parent, [[GLOVES]], MEMBER, { [flag]: '0' });
    assert.deepEqual([look.status, look.body.payOnline, look.body.problem, look.body.quote.totalCents], [200, false, { code: 'cards_off', message: NOT_TAKING }, 4442], flag);
  }
  // The school's own Authorize.net login is missing.
  assert.equal((await pay(parent, { ...body, key: newKey() }, { AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: '', AUTHORIZENET_TRANSACTION_KEY__WAUNAKEE: '' })).body.error.code, 'cards_off');

  await pool.query(`update merchant_accounts set billing_paused = true where location_id = 'waunakee'`);
  const paused = await pay(parent, { ...body, key: newKey() });
  assert.deepEqual([paused.status, paused.body.error], [409, { code: 'cards_off', message: NOT_TAKING }]);
  assert.equal((await quote(parent, [[GLOVES]])).body.problem.code, 'cards_off');
  await pool.query(`update merchant_accounts set billing_paused = false`);

  await pool.query(`delete from public_rate_events`);
  await pool.query(`insert into public_rate_events (bucket_key) select $1 from generate_series(1, 10)`, [`wallet-pay|${FAMILY}`]);
  const eleventh = await pay(parent, { ...body, key: newKey() });
  assert.deepEqual([eleventh.status, eleventh.body.error.code], [429, 'rate_limited']);
  assert.deepEqual([calls(), await count('shop_app_orders'), await count('billing_gateway_claims')], [0, 0, 0]);
  await pool.query(`delete from public_rate_events`);
  assert.equal((await pay(parent, body)).body.status, 'paid');
});

test('a student on Athlete Development is reminded that the first uniform and weapon are free', async () => {
  assert.equal((await quote(parent, [[GLOVES]])).body.freeNote, null);
  const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', 'LVLUP Athlete Development Program', 'taekwondo', 24900, 'monthly') returning id`)).rows[0].id;
  const membership = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', 'lvlup', '2026-01-15', '2026-01-15') returning id`, [FAMILY, plan])).rows[0].id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, MEMBER]);
  try {
    const look = await quote(parent, [[GLOVES]]);
    assert.equal(look.body.freeNote, 'If Riley just joined Athlete Development, the first uniform and combat weapon are free. Do not pay for those here. Ask the front desk.');
    // A note, not a stop: everything else is paid for as usual.
    assert.deepEqual([look.body.payOnline, look.body.quote.totalCents], [true, 4442]);
  } finally {
    await pool.query('delete from membership_members where membership_id = $1', [membership]);
    await pool.query('delete from memberships where id = $1', [membership]);
    await pool.query('delete from plans where id = $1', [plan]);
  }
});

// ---------------------------------------------------------------------------
// Stock
// ---------------------------------------------------------------------------

test('what the family reads about each item: in stock, to be ordered, to be checked, or not sold in the app', async () => {
  const seen = await quote(parent, [[GLOVES], [OUT], [TEE, 2, 'YM']]);
  assert.deepEqual(seen.body.quote.lines.map((line: any) => [line.name, line.variant, line.said, line.sayText]), [
    ['Sparring Gloves', '', 'here', 'In stock. Ready in 1 to 2 days.'],
    ['Chest Guard', '', 'order', 'Not at LVLUP Waunakee right now. We order it for you. About 1 to 2 weeks.'],
    ['School Tee', 'YM', 'check', 'We will check the shelf for this size and tell you here.'],
  ]);
  assert.equal(seen.body.payOnline, true);
  // More than the shelf has is an order, as a whole line.
  assert.deepEqual(said(await quote(parent, [[GLOVES, 4]])), ['order']);
  // Stock at another school is not this school's shelf.
  await stock(GLOVES, 'waunakee', 0);
  assert.deepEqual(said(await quote(parent, [[GLOVES]])), ['order']);
  await stock(GLOVES, 'waunakee', 3);
  // A row with several sizes needs the one the family chose, and only one of its own.
  for (const variant of [undefined, 'XXL', 'ym']) {
    const res = await quote(parent, [[TEE, 1, variant]]);
    assert.deepEqual([res.status, res.body.error], [400, { code: 'choose_size', message: 'Choose a size for School Tee. Nothing was charged.' }]);
  }

  for (const [id, name] of [[LOOSE, 'nobody counts it'], [STAFF_ONLY, 'staff only'], [SAMPLE, 'a sample row'], [NINJA_SOCKS, 'the other brand']]) {
    const look = await quote(parent, [[id], [BAG]]);
    assert.deepEqual([look.status, said(look), look.body.payOnline, look.body.problem.code], [200, ['no', 'here'], false, 'not_sold_here'], name);
    assert.equal(look.body.quote.lines[0].sayText, 'This one is sold at the front desk only. Take it out to pay for the rest.');
    const res = await pay(parent, { memberId: MEMBER, key: newKey(), expectedTotalCents: look.body.quote.totalCents, methodId: CARD, lines: [{ itemId: id, qty: 1, said: 'here' }, { itemId: BAG, qty: 1, said: 'here' }] });
    assert.deepEqual([res.status, res.body.error.code], [409, 'not_sold_here'], name);
    assert.match(res.body.error.message, /is sold at the front desk only\. Take it out to pay for the rest\. Nothing was charged\.$/);
  }
  // An item that left the catalog, and one that never was in it.
  await pool.query(`update pro_shop_items set active = false where id = $1`, [GLOVES]);
  const left = await quote(parent, [[GLOVES]]);
  assert.deepEqual([left.status, left.body.error], [409, { code: 'item_not_found', message: 'Sparring Gloves is no longer in the shop. Refresh the page and try again.' }]);
  assert.equal((await quote(parent, [['00000000-0000-4000-8000-00000000ffff']])).body.error.code, 'item_not_found');
  assert.equal(calls(), 0);
});

test('a piece somebody else is holding is not promised twice', async () => {
  await stock(GLOVES, 'waunakee', 1);
  // Set aside for a special order that came in.
  const line = (await pool.query(
    `insert into pro_shop_desk_lines (location_id, item_id, buyer_name, item_name, kind, status, sold_on, qty, stock_added_qty)
     values ('waunakee', $1, 'Avery Alder', 'Sparring Gloves', 'special', 'received', current_date, 1, 1) returning id`, [GLOVES])).rows[0].id;
  assert.deepEqual(said(await quote(parent, [[GLOVES]])), ['order']);
  await pool.query(`update pro_shop_desk_lines set status = 'ready_for_pickup' where id = $1`, [line]);
  assert.deepEqual(said(await quote(parent, [[GLOVES]])), ['order']);
  // Handed over: the count went down with it, and the hold is over.
  await pool.query(`update pro_shop_desk_lines set status = 'picked_up', stock_removed_qty = 1 where id = $1`, [line]);
  assert.deepEqual(said(await quote(parent, [[GLOVES]])), ['here']);
  await pool.query(`delete from pro_shop_desk_lines`);

  // A paid app order holds its piece from the moment the card is sent, and after it is on Orders.
  const mine = await order(parent, [[GLOVES]]);
  assert.equal(mine.res.body.status, 'paid');
  assert.deepEqual((await pool.query(`select said, hold_qty from shop_app_order_lines`)).rows, [{ said: 'here', hold_qty: 1 }]);
  assert.deepEqual(said(await quote(alder, [[GLOVES]], ANA)), ['order']);
  // The same rule as the one Orders uses, item by item.
  for (const id of [GLOVES, BAG, TEE, OUT, LOOSE]) {
    const [theirs, ours] = [await freeAt(pool as any, id, 'waunakee'), (await shelfAt(pool as any, 'waunakee', [id])).get(id)!];
    assert.equal(theirs == null ? null : theirs, id === LOOSE ? null : ours.free, id);
    assert.equal(ours.sold, id !== LOOSE, id);
  }
  // The next family is told it is an order, pays for an order, and holds nothing.
  const theirs = await order(alder, [[GLOVES]], {}, ANA);
  assert.deepEqual([theirs.res.body.status, theirs.body.lines[0].said], ['paid', 'order']);
  assert.deepEqual((await pool.query(`select said, hold_qty from shop_app_order_lines where sale_key = $1`, [`app:${theirs.body.key}`])).rows, [{ said: 'order', hold_qty: 0 }]);
});

test('one piece left and two families pay at the same moment: one gets it, the other is asked first and charged nothing', async () => {
  await stock(GLOVES, 'waunakee', 1);
  const [mine, theirs] = [await press(parent, [[GLOVES]]), await press(alder, [[GLOVES]], {}, ANA)];
  assert.deepEqual([mine.lines[0].said, theirs.lines[0].said], ['here', 'here']);
  gateway.slowMs = 300;
  let answers: Array<{ status: number; body: any }> = [];
  try { answers = await Promise.all([pay(parent, mine), pay(alder, theirs)]); } finally { gateway.slowMs = 0; }
  const won = answers.filter(res => res.status === 200);
  const lost = answers.filter(res => res.status === 409);
  assert.deepEqual([won.length, lost.length, calls()], [1, 1, 1], JSON.stringify(answers.map(res => res.body)));
  assert.deepEqual(lost[0].body.error, { code: 'stock_changed', message: 'Sparring Gloves just sold out at LVLUP Waunakee. We can order it. About 1 to 2 weeks. Nothing was charged. Press Pay again if that is OK.' });
  assert.deepEqual([said(lost[0]), lost[0].body.charged, lost[0].body.quote.totalCents], [['order'], false, 4442]);
  assert.deepEqual([await count('shop_app_orders'), await count('billing_gateway_claims'), await count('pro_shop_sale_stock')], [1, 1, 1], 'the one that was stopped left nothing behind');

  // They say yes to an order, with the same key.
  const loser = answers[0].status === 409 ? { who: parent, body: mine } : { who: alder, body: theirs };
  const stale = await pay(loser.who, loser.body);
  assert.equal(stale.body.error.code, 'stock_changed', 'what they read is still "in stock"');
  const yes = await pay(loser.who, { ...loser.body, lines: [{ itemId: GLOVES, qty: 1, said: 'order' }] });
  assert.deepEqual([yes.status, yes.body.status, calls()], [200, 'paid', 2]);
  assert.equal(await shelfQty(GLOVES), 1, 'the one piece is still on the shelf, held for the first family');
});

test('better news goes on: read as an order, on the shelf by the time they pay', async () => {
  const body = await press(parent, [[OUT]]);
  assert.equal(body.lines[0].said, 'order');
  await stock(OUT, 'waunakee', 2);
  const res = await pay(parent, body);
  assert.deepEqual([res.status, res.body.status], [200, 'paid']);
  assert.deepEqual((await pool.query(`select said, hold_qty from shop_app_order_lines`)).rows, [{ said: 'order', hold_qty: 1 }]);
  assert.equal((await pay(parent, { ...(await press(parent, [[BAG]])), lines: [{ itemId: BAG, qty: 1, said: 'maybe' }] })).status, 400);
});

// The next three need the Orders side of app sales (pos-fulfillment.ts and shop-sales.ts, another builder's files).

test('on the shelf: the count does not move at payment, the Orders line starts in Received, and pickup takes the piece off once', async () => {
  const paid = await order(parent, [[GLOVES, 2], [TEE, 1, 'YM']]);
  assert.equal(paid.res.body.status, 'paid');
  assert.deepEqual([await shelfQty(GLOVES), await shelfQty(TEE)], [3, 4]);
  const lines = await orders();
  assert.deepEqual(lines.map(line => [line.item_name, line.variant, line.status, line.qty, line.stock_added_qty, line.stock_removed_qty, line.request_key, line.buyer_name, line.location_id]), [
    ['Sparring Gloves', null, 'received', 2, 2, 0, `sale:app:${paid.body.key}:0`, 'Riley Sample', 'waunakee'],
    ['School Tee', 'YM', 'received', 1, 1, 0, `sale:app:${paid.body.key}:1`, 'Riley Sample', 'waunakee'],
  ]);
  assert.deepEqual(await sales(), [{ sale_key: `app:${paid.body.key}`, status: 'done' }]);
  assert.deepEqual((await ask(desk, 'GET', '/v1/pro-shop/sales/unfinished')).body.sales, []);
  const words = async () => (await page(parent)).body.orders[0].lines.map((line: any) => [line.status, line.statusText]);
  assert.deepEqual(await words(), [['received', 'Paid. We are getting it ready.'], ['received', 'Paid. We are getting it ready.']]);
  assert.deepEqual((await byKey(parent, paid.body.key)).body.order.lines.map((line: any) => [line.name, line.variant, line.qty, line.unitCents, line.lineCents, line.status]),
    [['Sparring Gloves', '', 2, 4210, 8420, 'received'], ['School Tee', 'YM', 1, 2000, 2000, 'received']]);

  const move = (ids: string[], status: string) => ask(desk, 'POST', '/v1/pro-shop/desk/status', status === 'undo' ? { ids, undo: true } : { ids, status });
  assert.equal((await move([lines[0].id], 'ready_for_pickup')).status, 200);
  assert.deepEqual([await words(), await shelfQty(GLOVES)], [[['ready_for_pickup', 'Ready. Pick it up at LVLUP Waunakee.'], ['received', 'Paid. We are getting it ready.']], 3]);
  assert.equal((await move([lines[0].id], 'picked_up')).status, 200);
  assert.deepEqual([(await words())[0], await shelfQty(GLOVES)], [['picked_up', 'Picked up.'], 1]);
  await move([lines[0].id], 'picked_up');
  assert.equal(await shelfQty(GLOVES), 1, 'once');
  assert.equal((await move([lines[0].id], 'undo')).status, 200);
  assert.deepEqual([(await words())[0][0], await shelfQty(GLOVES)], ['ready_for_pickup', 3]);

  // The register is told what this student already paid for and has not been handed.
  const open = await ask(desk, 'GET', `/v1/pro-shop/app-orders?memberId=${MEMBER}`);
  assert.deepEqual(open.body.lines.map((line: any) => [line.number, line.name, line.variant, line.qty, line.status]),
    [[paid.res.body.order.number, 'Sparring Gloves', '', 2, 'ready_for_pickup'], [paid.res.body.order.number, 'School Tee', 'YM', 1, 'received']]);
  assert.match(open.body.lines[0].orderedOn, /^\d{4}-\d{2}-\d{2}$/);
  await move([lines[0].id], 'picked_up');
  assert.deepEqual((await ask(desk, 'GET', `/v1/pro-shop/app-orders?memberId=${MEMBER}`)).body.lines.map((line: any) => line.name), ['School Tee']);
  // A login for another school is told nothing, and a family login is not let in.
  assert.deepEqual((await ask(veronaDesk, 'GET', `/v1/pro-shop/app-orders?memberId=${MEMBER}`)).body, { lines: [] });
  assert.equal((await ask(desk, 'GET', '/v1/pro-shop/app-orders?memberId=nobody')).status, 400);
  assert.ok([401, 403].includes((await ask(parent, 'GET', `/v1/pro-shop/app-orders?memberId=${MEMBER}`)).status));
});

test('short at the school: the line starts in Needs ordering, Received adds the pieces, and pickup takes them off', async () => {
  const paid = await order(parent, [[OUT, 2]]);
  assert.deepEqual([paid.res.body.status, paid.body.lines[0].said], ['paid', 'order']);
  const lines = await orders();
  assert.deepEqual(lines.map(line => [line.item_name, line.status, line.qty, line.stock_added_qty]), [['Chest Guard', 'needs_ordering', 2, 0]]);
  const words = async () => (await page(parent)).body.orders[0].lines.map((line: any) => line.statusText);
  assert.deepEqual(await words(), ['Paid. We have to order this one.']);
  const move = (status: string) => ask(desk, 'POST', '/v1/pro-shop/desk/status', { ids: [lines[0].id], status });
  assert.equal((await move('ordered')).status, 200);
  assert.deepEqual(await words(), ['Ordered. It is on its way to the school.']);
  assert.equal((await move('received')).status, 200);
  assert.deepEqual([await words(), await shelfQty(OUT)], [['Paid. We are getting it ready.'], 2]);
  // Held for this family: the next one is not promised these two.
  assert.deepEqual(said(await quote(alder, [[OUT, 1]], ANA)), ['order']);
  await move('ready_for_pickup');
  assert.equal((await move('picked_up')).status, 200);
  assert.deepEqual([await words(), await shelfQty(OUT)], [['Picked up.'], 0]);
});

test('a refund says so on the family\'s list: canceled and refunded, or refunded and still to pick up', async () => {
  await allowRefunds();
  const paid = await order(parent, [[GLOVES], [BAG]]);
  const rows = await ledger();
  const ref = String(rows[0].payment_ref);
  // Money can go back for one item once the payment has settled, which is the next morning.
  for (const sent of gateway.transactions.values()) sent.status = 'settledSuccessfully';
  const refund = (lines: Array<Record<string, unknown>>, expectedCents: number) =>
    ask(owner, 'POST', `/v1/pro-shop/sales/${ref}/refund`, { returnKey: `return-${newKey()}`, lines, expectedCents, restock: true, reason: 'Changed their mind', confirm: true });
  const gone = await refund([{ from: '1', qty: 1, order: 'cancel' }], rows[0].total_cents);
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  const words = async () => (await page(parent)).body.orders[0].lines.map((line: any) => [line.name, line.status, line.statusText]);
  assert.deepEqual(await words(), [['Sparring Gloves', 'canceled_refunded', 'Canceled and refunded.'], ['Gear Bag', 'received', 'Paid. We are getting it ready.']]);
  const kept = await refund([{ from: '2', qty: 1, order: 'keep' }], rows[1].total_cents);
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.deepEqual((await words())[1], ['Gear Bag', 'refunded', 'Refunded.']);
  assert.equal((await byKey(parent, paid.body.key)).body.status, 'paid');
  // All of the money went back, so the same thing can be ordered without the question.
  assert.equal((await quote(parent, [[GLOVES]])).body.repeat, undefined);

  // A refund by amount names no item. All of it back is every line refunded.
  const whole = await order(parent, [[TEE, 1, 'YL']]);
  const wholeRef = String((await pool.query(`select payment_ref from manual_payments where claim_key = $1`, [`app:${whole.body.key}`])).rows[0].payment_ref);
  for (const sent of gateway.transactions.values()) sent.status = 'settledSuccessfully';
  const back = await ask(manager, 'POST', `/v1/billing/payments/${wholeRef}/refund`, { amountCents: 2110, reason: 'Changed their mind', idempotencyKey: `amount-${newKey()}`, confirm: true });
  assert.equal(back.body.refunded, true, JSON.stringify(back.body));
  assert.deepEqual((await page(parent)).body.orders[0].lines.map((line: any) => [line.name, line.variant, line.status, line.statusText]), [['School Tee', 'YL', 'refunded', 'Refunded.']]);
});

// ---------------------------------------------------------------------------
// Go Ninja: handled by the server. Its switch is set here by SQL; Settings refuses it in the first release.
// ---------------------------------------------------------------------------

test('Go Ninja: its own card is charged on its own account, and with none the family\'s LVLUP card is charged and named', async () => {
  await switchOn('waunakee', 'goninjaW');
  const kids = (await page(parent)).body;
  assert.deepEqual(kids.children.map((kid: any) => [kid.firstName, kid.schoolName]), [['Riley', 'LVLUP Waunakee'], ['Sam', 'Go Ninja Waunakee']]);
  assert.deepEqual(kids.shelf.map((row: any) => [row.schoolId, row.here.includes(GRIPS), row.here.includes(GLOVES), row.here.includes(BAG)]), [['waunakee', false, true, true], ['goninjaW', true, false, false]]);
  // An LVLUP item is not sold at Go Ninja.
  assert.deepEqual(said(await quote(parent, [[GLOVES]], SAM)), ['no']);

  // Nothing saved at Go Ninja, and the owner's rule is off.
  const none = await quote(parent, [[GRIPS]], SAM);
  assert.deepEqual([none.body.payOnline, none.body.problem], [false, { code: 'no_saved_method', message: 'You have no saved card at Go Ninja Waunakee. Add one on the Payments page. Then come back.' }]);

  // The rule is on: the card saved at LVLUP Waunakee, charged there, booked at Go Ninja.
  await pool.query(`update recurring_billing_config set goninja_uses_lvlup_card = true`);
  const lent = await order(parent, [[GRIPS, 2]], {}, SAM);
  assert.deepEqual([lent.res.status, lent.res.body.status, lent.body.methodId], [200, 'paid', CARD], JSON.stringify(lent.res.body));
  assert.match(lent.res.body.order.methodLabel, /^Visa ending 1111.*saved at LVLUP Waunakee$/);
  assert.deepEqual([gateway.sent[0].login, gateway.moneySent()[0].amount, gateway.moneySent()[0].profile.paymentProfile.paymentProfileId], ['login-waunakee', '21.10', '810000001']);
  let rows = await ledger();
  assert.deepEqual(rows.map(row => [row.kind, row.location_id, row.merchant_location_id, row.amount_cents, row.tax_cents, row.fee_cents, row.member_id]), [['gn_retail', 'goninjaW', 'waunakee', 2000, 110, 0, SAM]]);
  assert.deepEqual((await orders()).map(line => [line.location_id, line.item_name]), [['goninjaW', 'Ninja Grip Tape']]);

  // The LVLUP account that would carry it is paused.
  await pool.query(`update merchant_accounts set billing_paused = true where location_id = 'waunakee'`);
  const paused = await quote(parent, [[GRIPS]], SAM);
  assert.deepEqual([paused.body.payOnline, paused.body.problem.code], [false, 'cards_off']);
  const stopped = await pay(parent, { memberId: SAM, key: newKey(), expectedTotalCents: 1055, methodId: CARD, lines: [{ itemId: GRIPS, qty: 1, said: 'here' }], confirmRepeat: true });
  assert.deepEqual([stopped.status, stopped.body.error.code], [409, 'cards_off']);
  assert.match(stopped.body.error.message, /^Go Ninja Waunakee is not taking orders in the app right now\. Nothing was charged\./);
  await pool.query(`update merchant_accounts set billing_paused = false`);

  // Cards at two LVLUP schools, neither in the same town: a person has to say which.
  await pool.query(`delete from payment_profiles where family_id = $1`, [FAMILY]);
  await saveCard(FAMILY, 'verona', '03');
  await saveCard(FAMILY, 'eastmad', '04');
  const which = await quote(parent, [[GRIPS]], SAM);
  assert.deepEqual([which.body.payOnline, which.body.method, which.body.problem],
    [false, null, { code: 'choose_lvlup', message: 'We need to know which LVLUP card to use. Please ask at the front desk once. Nothing was charged.' }]);
  assert.equal((await pay(parent, { memberId: SAM, key: newKey(), expectedTotalCents: 1055, methodId: CARD, lines: [{ itemId: GRIPS, qty: 1, said: 'here' }], confirmRepeat: true })).body.error.code, 'choose_lvlup');
  assert.equal(calls(), 1);

  // Its own Go Ninja card wins over any LVLUP one.
  const own = await saveCard(FAMILY, 'goninja_waunakee', '07');
  const mine = await order(parent, [[GRIPS]], { confirmRepeat: true }, SAM);
  assert.deepEqual([mine.res.body.status, mine.body.methodId, mine.res.body.order.methodLabel, gateway.sent[gateway.sent.length - 1].login], ['paid', own, 'Visa ending 1111', 'login-goninja-waunakee'], JSON.stringify(mine.res.body));
  rows = await ledger();
  assert.deepEqual([rows[rows.length - 1].kind, rows[rows.length - 1].location_id, rows[rows.length - 1].merchant_location_id], ['gn_retail', 'goninjaW', 'goninja_waunakee']);
  assert.equal(calls(), 2);
});

test('Go Ninja: a family where two parents pay separately never borrows an LVLUP card', async () => {
  await switchOn('waunakee', 'goninjaW');
  await pool.query(`update recurring_billing_config set goninja_uses_lvlup_card = true`);
  await pool.query(`delete from payment_profiles where family_id = $1`, [FAMILY]);
  await twoPayers();
  for (const who of [parent, lee]) {
    const look = await quote(who, [[GRIPS]], SAM);
    assert.deepEqual([look.status, look.body.payOnline, look.body.method, look.body.problem?.code], [200, false, null, 'no_saved_method'], JSON.stringify(look.body));
    assert.equal((await pay(who, { memberId: SAM, key: newKey(), expectedTotalCents: 1055, methodId: CARD, lines: [{ itemId: GRIPS, qty: 1, said: 'here' }] })).body.error.code, 'no_saved_method');
  }
  assert.equal(calls(), 0);
});
