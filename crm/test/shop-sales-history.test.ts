/**
 * The Sales tab against a real database and a pretend Authorize.net: what is listed, the
 * till totals, receipts, refunds and exchanges of items, and what happens when a sale or a
 * refund stops halfway. Invented people only. No network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { signToken } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { lockSaleNumber } from '../src/earlier-charge.ts';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { settleReturns } from '../src/sale-returns.ts';
import { finishPaidSales } from '../src/shop-sales.ts';
import {
  allowRefunds, call, clearMoney, closeDesk, coach, desk, FAMILY, gateway, manager, MEMBER, openDesk, owner, parent, plainLead, pool, saveCard, TODAY,
  VERONA_MEMBER,
} from './money-desk.ts';

let card = '';
let seq = 0;
const newKey = (name = 'key') => `${name}-${String(++seq).padStart(16, '0')}`;
const veronaDesk = 'Bearer ' + signToken({
  role: 'staff', email: 'verona@example.test', locationIds: ['verona'], familyIds: [], memberId: null, canFinance: true, platformRole: 'school_lead',
} as any, 'local-secret');

before(async () => {
  await openDesk('crm_shop_history_test');
  card = await saveCard(FAMILY, 'waunakee', '0001');
  await pool.query(`insert into staff_users (email, name) values ('desk@example.test', 'Dee Desk') on conflict (email) do update set name = excluded.name`);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['pro_shop_returns', 'pro_shop_sale_stock', 'pro_shop_desk_lines', 'pro_shop_stock_moves', 'imported_pro_shop_sales', 'member_activity']) await pool.query(`delete from ${table}`);
});

async function item(name: string, stock: number | null, over: { price?: number; variants?: string[] } = {}): Promise<string> {
  const id = (await pool.query(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ($1, $2, 'lvlup', 'Apparel', 'Sample', $3, array['studio_pickup'], $4::jsonb, 1, $5) returning id`,
    [`hist-${++seq}`, name, over.price ?? 2000, JSON.stringify((over.variants || []).map(label => ({ label }))), stock])).rows[0].id;
  if (stock != null) await pool.query(`insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', $2)`, [id, stock]);
  return id;
}
const shelf = async (id: string) => (await pool.query(`select qty from pro_shop_location_stock where item_id = $1 and location_id = 'waunakee'`, [id])).rows[0]?.qty ?? null;

type Bought = { id: string; name: string; variant?: string; qty: number; price?: number };
const taxed = (cents: number) => cents + Math.round(cents * 0.055);
const priced = (lines: Bought[]) => lines.map(line => ({
  kind: 'item', category: 'retail', description: line.name + (line.variant ? ' · ' + line.variant : ''), amountCents: line.price ?? 2000, qty: line.qty, refId: line.id,
}));
const stockLines = (lines: Bought[]) => lines.map(line => ({ itemId: line.id, name: line.name, variant: line.variant || '', qty: line.qty }));

/** Only an owner takes cash or a check, and gives it back. The desk does the rest. */
const whoSells = (method: string) => (method === 'cash' || method === 'check' ? owner : desk);

/** Ring up a sale the way the register does: save it, take the money, then move the stock. */
async function sell(lines: Bought[], over: { method?: 'cash' | 'check' | 'card'; finish?: boolean; saleKey?: string; settled?: boolean } = {}) {
  const method = over.method ?? 'cash';
  const saleKey = over.saleKey ?? newKey('pos');
  const total = lines.reduce((sum, line) => sum + taxed((line.price ?? 2000) * line.qty), 0);
  const start = await call(whoSells(method), 'POST', '/v1/pro-shop/sales/stock', { action: 'start', saleKey, method, locationId: 'waunakee', buyerName: 'Riley Sample', lines: stockLines(lines) });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const pay = method === 'card'
    ? await call(desk, 'POST', '/v1/pos/charge', { memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, lineItems: priced(lines), idempotencyKey: saleKey, expectedTotalCents: total })
    : await cash(saleKey, lines, total, { method });
  assert.equal(method === 'card' ? pay.body.charged : pay.body.persisted, true, JSON.stringify(pay.body));
  if (over.finish !== false) await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey });
  const ref = (await pool.query(`select payment_ref from manual_payments where claim_key in ($1, 'cash:' || $1) limit 1`, [saleKey])).rows[0].payment_ref as string;
  if (method === 'card' && over.settled !== false) [...gateway.transactions.values()].at(-1)!.status = 'settledSuccessfully';
  return { ref, saleKey, total };
}
const cash = (saleKey: string, lines: Bought[], total: number, over: Record<string, unknown> = {}, who = owner) => call(who, 'POST', '/v1/pos/manual-payment', {
  register: true, saleKey, memberId: MEMBER, locationId: 'waunakee', method: 'cash', paidOn: TODAY, lineItems: priced(lines), expectedTotalCents: total, ...over,
});
const open = async (ref: string, who = owner) => (await call(who, 'GET', `/v1/pro-shop/sales/${ref}`)).body.sale;
const refund = (ref: string, lines: Array<{ from: string; qty: number }>, expectedCents: number, over: Record<string, unknown> = {}, who = owner) =>
  call(who, 'POST', `/v1/pro-shop/sales/${ref}/refund`, { returnKey: newKey('return'), lines, expectedCents, restock: true, reason: 'Wrong size', confirm: true, ...over });
const exchange = (ref: string, body: Record<string, unknown>, who = desk) =>
  call(who, 'POST', `/v1/pro-shop/sales/${ref}/exchange`, { returnKey: newKey('swap'), from: '1', qty: 1, toVariant: '', restock: true, ...body });
const ledger = async (ref: string) => Number((await pool.query(
  `select coalesce(sum(total_cents), 0)::int as cents from manual_payments where payment_ref = $1 or refund_of = $1`, [ref])).rows[0].cents);

test('register sales and GymDesk sales are listed together with who, how, and how much', async () => {
  const tee = await item('Team Tee', 10);
  const bow = await item('Hair Bow', 10, { price: 1000 });
  await sell([{ id: tee, name: 'Team Tee', variant: 'YM', qty: 2 }, { id: bow, name: 'Hair Bow', qty: 1, price: 1000 }], { method: 'card' });
  await sell([{ id: tee, name: 'Team Tee', variant: 'YL', qty: 1 }]);
  await pool.query(
    `insert into imported_pro_shop_sales (sold_on, location_id, member_id, sku, item_name, qty, amount_cents, tax_cents, total_cents, status, gymdesk_ref)
     values ('2026-02-03', 'waunakee', $1, 'old-tee', 'Old Tee', 1, 1500, 83, 1583, 'paid', 'hist-1'), ('2026-02-04', 'verona', null, 'old-hat', 'Old Hat', 1, 900, null, null, 'paid', 'hist-2')`, [MEMBER]);
  // Tuition taken in cash on a profile is not a Pro Shop sale.
  await call(owner, 'POST', '/v1/pos/manual-payment', { memberId: MEMBER, locationId: 'waunakee', method: 'cash', paidOn: TODAY, lineItems: [{ category: 'tuition', description: 'Tuition', amountCents: 5000 }] });
  const all = (await call(owner, 'GET', '/v1/pro-shop/sales')).body;
  assert.equal(all.total, 4);
  const byCard = all.sales.find((row: any) => row.method === 'card');
  assert.deepEqual(
    [byCard.source, byCard.soldOn, byCard.buyerName, byCard.itemName, byCard.amountCents, byCard.taxCents, byCard.totalCents, byCard.last4, byCard.methodLabel, byCard.locationId, byCard.soldBy],
    ['crm', TODAY, 'Riley Sample', 'Team Tee · YM × 2, Hair Bow', 5000, 275, 5275, '1111', 'Visa ending 1111', 'waunakee', 'Dee Desk']);
  const gymdesk = all.sales.find((row: any) => row.itemName === 'Old Tee');
  assert.deepEqual([gymdesk.source, gymdesk.paymentRef, gymdesk.soldOn, gymdesk.buyerName, gymdesk.taxCents, gymdesk.totalCents], ['gymdesk', null, '2026-02-03', 'Riley Sample', 83, 1583]);
  assert.equal(all.totalCents, 5275 + 2110 + 1583 + 900);
  const page = async (query: string, who = desk) => (await call(who, 'GET', '/v1/pro-shop/sales?' + query)).body;
  assert.deepEqual((await page('method=cash')).sales.map((row: any) => row.itemName), ['Team Tee · YL']);
  assert.deepEqual((await page('method=gymdesk')).sales.map((row: any) => row.itemName), ['Old Tee'], 'another school stays out');
  assert.deepEqual((await page('q=1111')).sales.map((row: any) => row.method), ['card']);
  assert.deepEqual((await page('q=100%25')).total, 0);
  assert.deepEqual((await page('from=2026-02-01&to=2026-02-28')).sales.map((row: any) => row.itemName), ['Old Tee']);
  assert.deepEqual((await page('limit=1&offset=1')).sales.length, 1);
  assert.equal((await page('')).totalCents, null, 'front desk does not see how much a school took');
  assert.equal((await page('from=2026-13-40')).error.code, 'bad_date');
});

test('a sale that was all promo is listed at no charge', async () => {
  const tee = await item('Free Tee', 3);
  const saleKey = newKey('pos');
  const lines = stockLines([{ id: tee, name: 'Free Tee', variant: 'YM', qty: 1 }]);
  await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey, method: 'none', locationId: 'waunakee', buyerName: 'Guest', lines });
  const [row] = (await call(desk, 'GET', '/v1/pro-shop/sales?method=free')).body.sales;
  assert.deepEqual([row.itemName, row.totalCents, row.methodLabel, row.paymentRef, row.soldBy], ['Free Tee · YM', 0, 'No charge', null, 'Dee Desk']);
});

test('sales stay inside the schools and the logins that may see them', async () => {
  const tee = await item('Scope Tee', 5);
  const { ref } = await sell([{ id: tee, name: 'Scope Tee', qty: 1 }]);
  for (const who of [coach, parent]) {
    for (const path of ['', '/till', '/' + ref]) assert.equal((await call(who, 'GET', '/v1/pro-shop/sales' + path)).status, 403, path);
    assert.equal((await exchange(ref, { toItemId: tee, toVariant: 'x' }, who)).status, 403);
    assert.equal((await call(who, 'POST', `/v1/pro-shop/sales/${ref}/receipt`, { sendKey: 'send-0001' })).status, 403);
  }
  assert.equal((await call(veronaDesk, 'GET', '/v1/pro-shop/sales')).body.total, 0);
  assert.equal((await call(veronaDesk, 'GET', '/v1/pro-shop/sales?locationId=waunakee')).status, 404);
  assert.equal((await call(veronaDesk, 'GET', '/v1/pro-shop/sales/till?locationId=waunakee')).status, 404);
  assert.equal((await call(veronaDesk, 'GET', '/v1/pro-shop/sales/' + ref)).status, 404);
  assert.equal((await refund(ref, [{ from: '1', qty: 1 }], 2110, {}, veronaDesk)).status, 404);
  assert.equal((await exchange(ref, { toItemId: tee }, veronaDesk)).status, 404);
  assert.equal((await call(veronaDesk, 'POST', `/v1/pro-shop/sales/${ref}/receipt`, { sendKey: 'send-0001' })).status, 404);
  for (const who of [desk, plainLead]) {
    assert.equal((await open(ref, who)).refundNote, 'Only an owner or a manager can refund.');
    assert.equal((await refund(ref, [{ from: '1', qty: 1 }], 2110, {}, who)).status, 403);
  }
  assert.equal(await ledger(ref), 2110);
  assert.equal(await shelf(tee), 4);
  // Tuition is refunded in Billing, not here.
  const tuition = (await call(owner, 'POST', '/v1/pos/manual-payment', { memberId: MEMBER, locationId: 'waunakee', method: 'cash', paidOn: TODAY, lineItems: [{ category: 'tuition', description: 'Tuition', amountCents: 5000 }] })).body.paymentRef;
  assert.equal((await call(owner, 'GET', '/v1/pro-shop/sales/' + tuition)).status, 404);
  assert.equal((await refund(tuition, [{ from: '1', qty: 1 }], 5000, {}, owner)).status, 404);
});

test('the till adds up the day by payment type, with refunds and other cash apart', async () => {
  const tee = await item('Till Tee', 20);
  const line = (qty: number) => [{ id: tee, name: 'Till Tee', qty }];
  await allowRefunds();
  const first = await sell(line(1));
  await sell(line(2));
  await sell(line(1), { method: 'check' });
  const byCard = await sell(line(1), { method: 'card' });
  await refund(first.ref, [{ from: '1', qty: 1 }], 2110);
  await refund(byCard.ref, [{ from: '1', qty: 1 }], 2110);
  await call(owner, 'POST', '/v1/pos/manual-payment', { memberId: MEMBER, locationId: 'waunakee', method: 'cash', paidOn: TODAY, lineItems: [{ category: 'tuition', description: 'Tuition', amountCents: 5000 }] });
  const till = (await call(desk, 'GET', `/v1/pro-shop/sales/till?locationId=waunakee&day=${TODAY}`)).body;
  assert.deepEqual(till.types.map((row: any) => [row.method, row.sales, row.soldCents, row.refundedCents, row.otherCents, row.netCents]), [
    ['cash', 2, 2110 + 4220, 2110, 5000, 9220], ['check', 1, 2110, 0, 0, 2110], ['card', 1, 2110, 2110, 0, 0]]);
  const before = (await call(desk, 'GET', '/v1/pro-shop/sales/till?day=2026-01-02')).body;
  assert.equal(before.types.every((row: any) => row.netCents === 0 && row.sales === 0), true);
});

test('cash handed back today leaves the drawer today, even for a payment entered late', async () => {
  const lastWeek = chicagoToday(new Date(Date.now() - 6 * 86400000));
  const late = (await call(owner, 'POST', '/v1/pos/manual-payment', { memberId: MEMBER, locationId: 'waunakee', method: 'cash', paidOn: lastWeek, lineItems: [{ category: 'tuition', description: 'Tuition', amountCents: 5000 }] })).body.paymentRef;
  const drawer = async (day: string) => (await call(desk, 'GET', `/v1/pro-shop/sales/till?locationId=waunakee&day=${day}`)).body.types[0];
  assert.equal((await drawer(TODAY)).netCents, 0);
  assert.equal((await call(owner, 'POST', `/v1/billing/payments/${late}/refund`, { amountCents: 5000, reason: 'Paid twice', idempotencyKey: newKey('bill'), confirm: true })).status, 201);
  assert.deepEqual([(await drawer(TODAY)).otherCents, (await drawer(TODAY)).netCents, (await drawer(lastWeek)).netCents], [-5000, -5000, 0]);
});

test('cash is recorded once for a sale number, even when it is sent again', async () => {
  const lines = [{ id: await item('Once Tee', 5), name: 'Once Tee', qty: 1 }];
  const saleKey = newKey('pos');
  const tries = await Promise.all([cash(saleKey, lines, 2110), cash(saleKey, lines, 2110), cash(saleKey, lines, 2110)]);
  assert.deepEqual(tries.map(res => [res.body.persisted, res.body.totalCents, res.body.taxCents]), Array(3).fill([true, 2110, 110]));
  assert.equal(new Set(tries.map(res => res.body.paymentRef)).size, 1);
  assert.equal((await pool.query(`select count(*)::int as n from manual_payments`)).rows[0].n, 1);
  const more = await cash(saleKey, [{ ...lines[0], qty: 2 }], 4220);
  assert.equal(more.status, 409);
  assert.equal(more.body.error.code, 'earlier_sale_recorded');
  assert.match(more.body.error.message, /\$21\.10 cash for Once Tee/);
  for (const other of [await cash(saleKey, lines, 2110, { method: 'check' }), await cash(saleKey, [{ ...lines[0], name: 'Another Tee' }], 2110)]) {
    assert.equal(other.body.error.code, 'earlier_sale_recorded', 'the same total for something else is not this sale');
  }
  // A second family buying the same thing is a new sale, not a duplicate.
  assert.equal((await cash(newKey('pos'), lines, 2110)).status, 201);
  assert.equal((await pool.query(`select count(*)::int as n from manual_payments`)).rows[0].n, 2);
  assert.equal((await cash(saleKey, lines, 2110, { memberId: VERONA_MEMBER, locationId: 'verona' }, owner)).body.error.code, 'key_in_use');
  assert.equal((await cash('x', lines, 2110)).body.error.code, 'bad_key');
});

test('one sale number is never paid by card and by cash', async () => {
  const lines = [{ id: await item('Both Tee', 5), name: 'Both Tee', qty: 1 }];
  const pay = (idempotencyKey: string, over = {}) => call(desk, 'POST', '/v1/pos/charge', {
    memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, lineItems: priced(lines), idempotencyKey, expectedTotalCents: 2110, ...over });
  const cashFirst = newKey('pos');
  await cash(cashFirst, lines, 2110);
  assert.equal((await pay(cashFirst)).body.error.code, 'earlier_sale_recorded');
  assert.equal(gateway.moneySent().length, 0);
  const cardFirst = newKey('pos');
  const taken = await pay(cardFirst);
  assert.equal(taken.body.charged, true);
  assert.equal((await cash(cardFirst, lines, 2110)).body.error.code, 'earlier_sale_charged');
  gateway.answer = 'drop';
  const unsure = newKey('pos');
  assert.equal((await pay(unsure, { checkedInvoice: taken.body.invoiceNumber })).status, 502);
  const refused = await cash(unsure, lines, 2110);
  assert.equal(refused.body.error.code, 'charge_unconfirmed');
  assert.match(refused.body.error.message, /Look for pos\w+ in Authorize\.net/);
  gateway.answer = 'decline';
  // A reload starts a new sale number. The first charge still has no answer, so nothing is sent until staff looked.
  const reloaded = newKey('pos');
  const sentSoFar = gateway.moneySent().length;
  const asked = await pay(reloaded);
  assert.equal(asked.status, 409);
  assert.equal(asked.body.error.code, 'earlier_charge_unclear');
  assert.match(asked.body.error.message, /owner or a school lead .*Nothing was charged this time/);
  assert.equal((await pay(reloaded, { checkedInvoice: 'posother' })).status, 409);
  assert.equal(gateway.moneySent().length, sentSoFar);
  const declined = newKey('pos');
  assert.equal((await pay(declined, { checkedInvoice: asked.body.earlierInvoice })).status, 402);
  assert.equal((await cash(declined, lines, 2110)).status, 201, 'a declined card can be paid in cash');
});

test('after a declined card, cash pays for what is in the cart now and takes that off the shelf', async () => {
  const first = await item('First Tee', 5);
  const second = await item('Second Tee', 5);
  const firstLines = [{ id: first, name: 'First Tee', qty: 3 }];
  const secondLines = [{ id: second, name: 'Second Tee', qty: 1 }];
  const start = (saleKey: string, method: string, lines: Bought[]) => call(whoSells(method), 'POST', '/v1/pro-shop/sales/stock', {
    action: 'start', saleKey, method, locationId: 'waunakee', buyerName: 'Riley Sample', lines: stockLines(lines) });
  const pay = (saleKey: string) => call(desk, 'POST', '/v1/pos/charge', {
    memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, lineItems: priced(firstLines), idempotencyKey: saleKey, expectedTotalCents: 6330 });
  gateway.answer = 'decline';
  const saleKey = newKey('pos');
  await start(saleKey, 'card', firstLines);
  assert.equal((await pay(saleKey)).status, 402);
  // The page never got that answer, so it keeps the sale number.
  await start(saleKey, 'cash', secondLines);
  assert.equal((await cash(saleKey, secondLines, 2110)).status, 201);
  await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey });
  assert.deepEqual([await shelf(first), await shelf(second)], [5, 4]);
  const saved = (await pool.query(`select method, lines from pro_shop_sale_stock where sale_key = $1`, [saleKey])).rows[0];
  assert.deepEqual([saved.method, saved.lines[0].name], ['cash', 'Second Tee']);
  assert.equal((await pay(saleKey)).body.error.code, 'earlier_sale_recorded', 'the card is told about the cash, not declined again');
  // A charge that may have gone through still keeps its own items.
  gateway.answer = 'drop';
  const unsure = newKey('pos');
  await start(unsure, 'card', firstLines);
  assert.equal((await pay(unsure)).status, 502);
  await start(unsure, 'cash', secondLines);
  assert.equal((await pool.query(`select lines from pro_shop_sale_stock where sale_key = $1`, [unsure])).rows[0].lines[0].name, 'First Tee');
});

test('cash and a card sent together for one sale number: only one is taken', async () => {
  const lines = [{ id: await item('Race Tee', 50), name: 'Race Tee', qty: 1 }];
  for (let i = 0; i < 12; i += 1) {
    const saleKey = newKey('pos');
    const byCard = () => call(desk, 'POST', '/v1/pos/charge', {
      memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, lineItems: priced(lines), idempotencyKey: saleKey, expectedTotalCents: 2110 });
    const sentBefore = gateway.moneySent().length;
    const [first, second] = await Promise.all(i % 2 ? [byCard(), cash(saleKey, lines, 2110)] : [cash(saleKey, lines, 2110), byCard()]);
    const [cashed, charged] = i % 2 ? [second, first] : [first, second];
    assert.equal(Number(cashed.body.persisted === true) + Number(charged.body.charged === true), 1, JSON.stringify([cashed.body, charged.body]));
    assert.equal(gateway.moneySent().length - sentBefore, charged.body.charged === true ? 1 : 0);
    if (charged.body.charged !== true) assert.equal(charged.body.error.code, 'earlier_sale_recorded');
    else assert.match(cashed.body.error.code, /^(charge_unconfirmed|earlier_sale_charged)$/);
    const rows = (await pool.query(`select method from manual_payments where claim_key in ($1, 'cash:' || $1)`, [saleKey])).rows;
    assert.equal(rows.length, 1);
  }
});

test('a cash claim taken after the first look still stops the card', async () => {
  const lines = [{ id: await item('Late Look Tee', 5), name: 'Late Look Tee', qty: 1 }];
  const saleKey = newKey('pos');
  // Cash is being saved: it holds the sale number and nobody else can see the row yet.
  const client = await pool.connect();
  await client.query('begin');
  await lockSaleNumber(client as any, saleKey);
  const charge = call(desk, 'POST', '/v1/pos/charge', {
    memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, lineItems: priced(lines), idempotencyKey: saleKey, expectedTotalCents: 2110 });
  await client.query(
    `insert into manual_payments (payment_ref, location_id, paid_on, amount_cents, status, kind, method, method_label, source, recorded_by, claim_key)
     values (gen_random_uuid(), 'waunakee', $1, 2110, 'paid', 'retail', 'cash', 'Cash', 'pos', 'desk@example.test', 'cash:' || $2)`, [TODAY, saleKey]);
  await new Promise(resolve => setTimeout(resolve, 300));
  await client.query('commit');
  client.release();
  assert.equal((await charge).body.error.code, 'earlier_sale_recorded');
  assert.equal(gateway.moneySent().length, 0);
});

test('a sale keeps the items that were paid for, whatever is sent after', async () => {
  const tee = await item('Kept Tee', 5);
  const other = await item('Other Tee', 5);
  const { saleKey } = await sell([{ id: tee, name: 'Kept Tee', qty: 1 }], { finish: false });
  const swap = { saleKey, method: 'cash', locationId: 'waunakee', buyerName: 'Riley Sample', lines: stockLines([{ id: other, name: 'Other Tee', qty: 3 }]) };
  await call(owner, 'POST', '/v1/pro-shop/sales/stock', { action: 'start', ...swap });
  await call(owner, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', ...swap });
  assert.deepEqual([await shelf(tee), await shelf(other)], [4, 5]);
});

test('a paid sale that never finished shows as paid, and the daily job finishes it once', async () => {
  const tee = await item('Late Tee', 1);
  const paid = await sell([{ id: tee, name: 'Late Tee', qty: 2 }], { finish: false });
  const never = newKey('pos');
  await call(owner, 'POST', '/v1/pro-shop/sales/stock', { action: 'start', saleKey: never, method: 'cash', locationId: 'waunakee', buyerName: 'Avery Sample', lines: stockLines([{ id: tee, name: 'Late Tee', qty: 1 }]) });
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 hours'`);
  const waiting = (await call(desk, 'GET', '/v1/pro-shop/sales/unfinished')).body.sales;
  assert.deepEqual(Object.fromEntries(waiting.map((row: any) => [row.saleKey, row.paid])), { [paid.saleKey]: true, [never]: false });
  assert.deepEqual(await finishPaidSales(pool as any), { found: 1, finished: 1 });
  assert.deepEqual(await finishPaidSales(pool as any), { found: 0, finished: 0 });
  assert.equal(await shelf(tee), 0);
  const sale = await open(paid.ref);
  assert.deepEqual([sale.held[0].owed, sale.stockWaiting], [1, false], 'the piece the shelf did not have is on Orders, tied to this sale');
  assert.equal((await pool.query(`select status from pro_shop_sale_stock where sale_key = $1`, [never])).rows[0].status, 'open');
});

test('the morning job runs the stock step for a paid sale, and charges nobody', async () => {
  const tee = await item('Morning Tee', 3);
  const paid = await sell([{ id: tee, name: 'Morning Tee', qty: 2 }], { finish: false });
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 hours'`);
  const never = async () => { throw new Error('nothing here may be charged or sent'); };
  const jobs = await runDailyJobs(pool as any, {} as any, { attemptCharge: never as any, fetch: never as any });
  assert.deepEqual(jobs.at(-1), { job: 'shop_stock', status: 'done', detail: { found: 1, finished: 1, returns: 0 } });
  assert.equal(await shelf(tee), 1);
  assert.equal((await pool.query(`select status from pro_shop_sale_stock where sale_key = $1`, [paid.saleKey])).rows[0].status, 'done');
});

test('a paid sale whose money went back is left for a person, not finished by the daily job', async () => {
  const tee = await item('Gone Tee', 1);
  const line = [{ id: tee, name: 'Gone Tee', qty: 2 }];
  const giveBack = (ref: string, amountCents: number) => call(owner, 'POST', `/v1/billing/payments/${ref}/refund`, { amountCents, reason: 'Changed their mind', idempotencyKey: newKey('bill'), confirm: true });
  const all = await sell(line, { finish: false });
  assert.equal((await giveBack(all.ref, all.total)).status, 201);
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 hours'`);
  assert.deepEqual(await finishPaidSales(pool as any), { found: 0, finished: 0 });
  assert.deepEqual([await shelf(tee), (await pool.query(`select count(*)::int as n from pro_shop_desk_lines`)).rows[0].n], [1, 0]);
  const waiting = (await call(desk, 'GET', '/v1/pro-shop/sales/unfinished')).body.sales;
  assert.deepEqual(waiting.map((row: any) => [row.saleKey, row.moneyBack]), [[all.saleKey, 'returned']]);
  assert.equal((await call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'drop', saleKey: all.saleKey })).body.dropped, true);
  // Money still on it means the family has something.
  const part = await sell(line, { finish: false });
  assert.equal((await giveBack(part.ref, 500)).status, 201);
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 hours'`);
  assert.equal((await call(desk, 'GET', '/v1/pro-shop/sales/unfinished')).body.sales[0].moneyBack, null);
  assert.deepEqual(await finishPaidSales(pool as any), { found: 1, finished: 1 });
});

test('a card sale whose full refund has no answer yet is not finished either', async () => {
  const tee = await item('Maybe Tee', 5);
  await allowRefunds();
  const { ref, total } = await sell([{ id: tee, name: 'Maybe Tee', qty: 1 }], { method: 'card', finish: false });
  gateway.answer = 'drop';
  await call(owner, 'POST', `/v1/billing/payments/${ref}/refund`, { amountCents: total, reason: 'Wrong size', idempotencyKey: newKey('bill'), confirm: true });
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 hours'`);
  assert.deepEqual(await finishPaidSales(pool as any), { found: 0, finished: 0 });
  assert.equal((await call(desk, 'GET', '/v1/pro-shop/sales/unfinished')).body.sales[0].moneyBack, 'unclear');
});

test('a sale saved before items were kept shows its note, and is refunded by amount', async () => {
  // Two tees at $20.00 and $2.20 tax, the way the register on main saves it.
  const ref = '00000000-0000-4000-8000-0000000000f1';
  await pool.query(
    `insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, status, kind, method, method_label, note, source, recorded_by)
     select $1, 'waunakee', $2, $3, $4::date, cents, 'paid', 'retail', 'cash', 'Cash', 'Old Way Tee · YM × 2', 'pos', 'desk@example.test' from unnest(array[4000, 220]) cents`,
    [ref, MEMBER, FAMILY, TODAY]);
  const [row] = (await call(desk, 'GET', '/v1/pro-shop/sales?q=old+way')).body.sales;
  assert.deepEqual([row.itemName, row.taxCents, row.totalCents], ['Old Way Tee · YM × 2', null, 4220]);
  const sale = await open(ref);
  assert.deepEqual(sale.lines, [{ lineNo: 1, description: 'Old Way Tee · YM × 2', qty: 1, amountCents: 4220, totalCents: 4220, refundedQty: 0 }]);
  assert.deepEqual([sale.taxCents, sale.totalCents, sale.held, sale.itemsSaved, sale.canRefund], [null, 4220, [], false, false]);
  assert.match(sale.refundNote, /Refund it by amount in Billing/);
  assert.equal((await refund(ref, [{ from: '1', qty: 1 }], 4000)).body.error.code, 'items_not_saved');
  assert.equal((await exchange(ref, { toItemId: await item('New Tee', 5) })).body.error.code, 'items_not_saved');
  assert.equal(await ledger(ref), 4220);
  assert.equal((await call(desk, 'POST', `/v1/pro-shop/sales/${ref}/receipt`, { sendKey: 'send-old-1' })).body.receipt, 'sent');
  assert.match(gateway.emails[0].html, /Old Way Tee · YM × 2[\s\S]*\$42\.20/);
  assert.doesNotMatch(gateway.emails[0].html, /\$2\.20|\$40\.00/);
  const res = await call(owner, 'POST', `/v1/billing/payments/${ref}/refund`, { amountCents: 4220, reason: 'Wrong size', idempotencyKey: newKey('bill'), confirm: true });
  assert.equal(res.status, 201, 'the whole price and tax can go back in Billing');
  assert.equal(await ledger(ref), 0);
});

test('opening a sale shows its receipt', async () => {
  const tee = await item('Open Tee', 5);
  const { ref } = await sell([{ id: tee, name: 'Open Tee', variant: 'YM', qty: 3 }], { method: 'card' });
  const sale = await open(ref);
  assert.deepEqual(sale.lines, [{ lineNo: 1, description: 'Open Tee · YM', qty: 3, amountCents: 6000, totalCents: 6330, refundedQty: 0 }]);
  assert.deepEqual([sale.taxCents, sale.feeCents, sale.totalCents, sale.last4, sale.soldBy, sale.buyerName, sale.leftCents], [330, 0, 6330, '1111', 'Dee Desk', 'Riley Sample', 6330]);
  assert.deepEqual(sale.held, [{ id: '1', lineNo: 1, itemId: tee, name: 'Open Tee', variant: 'YM', qty: 3, priceCents: 2000, owed: 0 }]);
  assert.deepEqual([sale.canRefund, sale.refundNote], [false, 'Card refunds are turned off. An owner can turn them on in Billing.']);
  await allowRefunds();
  assert.equal((await open(ref)).canRefund, true);
});

test('a receipt is emailed when staff ask, and the answer says what happened', async () => {
  const tee = await item('Mail Tee', 5);
  const { ref } = await sell([{ id: tee, name: 'Mail Tee', qty: 1 }]);
  assert.deepEqual(gateway.emails.map((mail: any) => [mail.to].flat()), [['parent@example.test']], 'the sale itself already emailed one');
  gateway.emails.length = 0;
  const send = (body: Record<string, unknown>, env?: Record<string, string>) => call(desk, 'POST', `/v1/pro-shop/sales/${ref}/receipt`, body, { env });
  assert.equal((await send({ sendKey: 'send-0001' })).body.receipt, 'sent');
  assert.deepEqual([gateway.emails.length, [gateway.emails[0].to].flat()], [1, ['parent@example.test']]);
  assert.match(gateway.emails[0].html, /Mail Tee[\s\S]*\$21\.10/);
  assert.equal((await send({ sendKey: 'send-0002', email: 'gran@example.test' })).body.receipt, 'sent');
  assert.deepEqual([gateway.emails[1].to].flat(), ['gran@example.test']);
  assert.equal((await send({ sendKey: 'send-0003', email: 'not an email' })).body.error.code, 'bad_email');
  assert.equal((await send({ sendKey: 'send-0004', email: 'a@example.test, b@example.test' })).body.error.code, 'bad_email');
  assert.equal((await send({ sendKey: 'send-0005' }, { EMAIL_DELIVERY_ENABLED: '0' })).body.receipt, 'off');
  assert.equal(gateway.emails.length, 2);
  assert.equal((await pool.query(`select count(*)::int as n from member_activity where kind = 'receipt'`)).rows[0].n, 3);
});

test('refunding one item gives back its price and tax, and puts it back on the shelf once', async () => {
  const tee = await item('Back Tee', 5, { price: 1999 });
  const bow = await item('Back Bow', 5, { price: 1000 });
  const { ref, total } = await sell([{ id: tee, name: 'Back Tee', variant: 'YM', qty: 3, price: 1999 }, { id: bow, name: 'Back Bow', qty: 1, price: 1000 }]);
  assert.deepEqual([await shelf(tee), await shelf(bow)], [2, 4]);
  const line = (await open(ref)).lines[0];
  const one = Math.floor(line.totalCents / 3);
  const wrong = await refund(ref, [{ from: '1', qty: 1 }], one + 1);
  assert.equal(wrong.body.error.code, 'amount_changed');
  const returnKey = newKey('return');
  const tries = await Promise.all([1, 2, 3].map(() => refund(ref, [{ from: '1', qty: 1 }], one, { returnKey })));
  assert.equal(tries.filter(res => res.status === 200).length >= 1, true, JSON.stringify(tries.map(res => res.body)));
  assert.equal((await refund(ref, [{ from: '1', qty: 1 }], one, { returnKey })).body.refund.duplicate, true);
  assert.deepEqual([await ledger(ref), await shelf(tee)], [total - one, 3]);
  const lineOf = (await pool.query(`select line_no, total_cents from manual_payments where refund_of = $1`, [ref])).rows;
  assert.deepEqual(lineOf, [{ line_no: 1, total_cents: -one }], 'the refund comes off the item that came back');
  const move = (await pool.query(`select reason, delta, variant, note from pro_shop_stock_moves where item_id = $1 and reason = 'returned'`, [tee])).rows;
  assert.deepEqual(move, [{ reason: 'returned', delta: 1, variant: 'YM', note: 'Refunded on a sale' }]);
  // Every piece, and no more than every piece.
  assert.equal((await refund(ref, [{ from: '1', qty: 3 }], line.totalCents)).body.error.code, 'bad_qty');
  await refund(ref, [{ from: '1', qty: 2 }, { from: '2', qty: 1 }], total - one, { restock: false });
  assert.deepEqual([await ledger(ref), await shelf(tee), await shelf(bow)], [0, 3, 4], 'not restocked when staff say so');
  assert.equal((await refund(ref, [{ from: '1', qty: 1 }], 0)).body.error.code, 'already_returned');
  assert.equal((await open(ref)).held.length, 0);
  const listed = (await call(desk, 'GET', '/v1/pro-shop/sales')).body.sales[0];
  assert.equal(listed.refundedCents, total);
});

test('a card refund goes through the one refund path, and nothing moves when it is refused', async () => {
  const tee = await item('Card Tee', 5);
  const { ref, total } = await sell([{ id: tee, name: 'Card Tee', qty: 2 }], { method: 'card' });
  const lines = [{ from: '1', qty: 1 }];
  assert.equal((await refund(ref, lines, 2110)).body.error.code, 'refunds_off');
  await allowRefunds();
  gateway.answer = 'decline';
  assert.equal((await refund(ref, lines, 2110)).body.error.code, 'refund_refused');
  assert.deepEqual([await ledger(ref), await shelf(tee)], [total, 3]);
  gateway.answer = 'approve';
  const done = await refund(ref, lines, 2110);
  assert.deepEqual([done.body.refund.type, done.body.amountCents, done.body.stockDone], ['refund', 2110, true]);
  assert.deepEqual([await ledger(ref), await shelf(tee)], [total - 2110, 4]);
  const sent = gateway.moneySent().at(-1);
  assert.deepEqual([sent.transactionType, sent.amount], ['refundTransaction', '21.10']);
  assert.equal((await refund(ref, lines, 2110, { confirm: false })).body.error.code, 'confirm_required');
});

test('a card sale from today is given back whole, or in part tomorrow', async () => {
  const tee = await item('Today Tee', 5);
  await allowRefunds();
  const { ref, total } = await sell([{ id: tee, name: 'Today Tee', qty: 2 }], { method: 'card', settled: false });
  const part = await refund(ref, [{ from: '1', qty: 1 }], 2110);
  assert.equal(part.body.error.code, 'not_settled');
  assert.deepEqual([(await open(ref)).held[0].qty, await shelf(tee)], [2, 3], 'a clear no leaves the items to return again');
  assert.equal((await refund(ref, [{ from: '1', qty: 2 }], total)).body.refund.type, 'void');
  assert.deepEqual([await ledger(ref), await shelf(tee)], [0, 5]);
});

test('an unclear refund holds the items and settles once someone knows', async () => {
  const tee = await item('Unclear Tee', 5);
  await allowRefunds();
  const { ref, total } = await sell([{ id: tee, name: 'Unclear Tee', qty: 2 }], { method: 'card' });
  gateway.answer = 'drop';
  const returnKey = newKey('return');
  const lines = [{ from: '1', qty: 1 }];
  assert.equal((await refund(ref, lines, 2110, { returnKey })).body.error.code, 'refund_unconfirmed');
  gateway.answer = 'approve';
  assert.equal((await refund(ref, lines, 2110, { returnKey })).body.error.code, 'refund_unconfirmed', 'the same request is not sent again');
  const sent = gateway.moneySent().length;
  const sale = await open(ref);
  assert.deepEqual([sale.held[0].qty, sale.canRefund, sale.waitingCents, await shelf(tee)], [1, false, 2110, 3]);
  await pool.query(`update pro_shop_returns set created_at = now() - interval '1 hour'`);
  assert.deepEqual((await call(desk, 'GET', '/v1/pro-shop/sales')).body.openReturns, [{ paymentRef: ref, locationId: 'waunakee', amountCents: 2110, gaveBack: false, unclear: true, items: 'Unclear Tee' }]);
  assert.equal(await settleReturns(pool as any), 0, 'nobody knows yet');
  // Staff found it did go through, in Charges to check.
  await pool.query(`update billing_gateway_claims set status = 'approved', staff_reason = null, needs_staff = false where idempotency_key = 'refund:' || $1`, [returnKey]);
  assert.equal(await settleReturns(pool as any), 1);
  assert.equal(await settleReturns(pool as any), 0);
  assert.deepEqual([await shelf(tee), gateway.moneySent().length], [4, sent]);
  // The next one never went through, so the item is the family's again.
  gateway.answer = 'drop';
  const second = newKey('return');
  await pool.query(`update billing_gateway_claims set status = 'approved' where idempotency_key = 'refund:' || $1`, [returnKey]);
  assert.equal((await refund(ref, lines, 2110, { returnKey: second })).body.error.code, 'refund_unconfirmed');
  await pool.query(`update billing_gateway_claims set status = 'declined', staff_reason = 'staff_not_charged' where idempotency_key = 'refund:' || $1`, [second]);
  assert.deepEqual([(await open(ref)).held[0].qty, await shelf(tee), total], [1, 4, 4220]);
});

test('a refund that stopped before the stock step is finished, never sent again', async () => {
  const tee = await item('Crash Tee', 5);
  await allowRefunds();
  const { ref } = await sell([{ id: tee, name: 'Crash Tee', qty: 1 }], { method: 'card' });
  const returnKey = newKey('return');
  await refund(ref, [{ from: '1', qty: 1 }], 2110, { returnKey });
  const sent = gateway.moneySent().length;
  // As if the Worker stopped right after Authorize.net approved it.
  await pool.query(`update pro_shop_returns set status = 'open', closed_at = null`);
  await pool.query(`update pro_shop_location_stock set qty = 4 where item_id = $1`, [tee]);
  await pool.query(`update pro_shop_items set stock_qty = 4 where id = $1`, [tee]);
  const again = await refund(ref, [{ from: '1', qty: 1 }], 2110, { returnKey });
  assert.deepEqual([again.body.refund.duplicate, again.body.stockDone], [true, true]);
  assert.deepEqual([await shelf(tee), gateway.moneySent().length, await ledger(ref)], [5, sent, 0]);
  assert.equal((await pool.query(`select status from pro_shop_returns`)).rows[0].status, 'done');
});

test('a cash refund whose stock step failed says the money went back', async () => {
  const tee = await item('Half Tee', 5);
  const { ref } = await sell([{ id: tee, name: 'Half Tee', qty: 1 }]);
  await refund(ref, [{ from: '1', qty: 1 }], 2110);
  await pool.query(`update pro_shop_returns set status = 'open', closed_at = null, created_at = now() - interval '1 hour'`);
  const [row] = (await call(desk, 'GET', '/v1/pro-shop/sales')).body.openReturns;
  assert.deepEqual([row.gaveBack, row.unclear], [true, false]);
  // Stopped before the refund was recorded: nothing went back, and nothing waits in Charges to check.
  await pool.query(`delete from manual_payments where refund_of = $1`, [ref]);
  const [none] = (await call(desk, 'GET', '/v1/pro-shop/sales')).body.openReturns;
  assert.deepEqual([none.gaveBack, none.unclear], [false, false]);
});

test('pieces the shop still owed come off Orders and are not put on the shelf', async () => {
  const tee = await item('Owed Tee', 1);
  const { ref } = await sell([{ id: tee, name: 'Owed Tee', variant: 'YM', qty: 3 }]);
  assert.equal((await open(ref)).held[0].owed, 2);
  const order = async () => (await pool.query(`select qty, status from pro_shop_desk_lines`)).rows[0];
  const line = (await open(ref)).lines[0].totalCents;
  await refund(ref, [{ from: '1', qty: 1 }], Math.floor(line / 3));
  assert.deepEqual([await order(), await shelf(tee)], [{ qty: 1, status: 'needs_ordering' }, 0]);
  await refund(ref, [{ from: '1', qty: 2 }], line - Math.floor(line / 3));
  assert.deepEqual([await order(), await shelf(tee), await ledger(ref)], [{ qty: 1, status: 'canceled' }, 1, 0], 'only the piece they had goes back');
});

test('an order canceled by a refund cannot be reopened', async () => {
  const tee = await item('Shut Tee', 0);
  const { ref } = await sell([{ id: tee, name: 'Shut Tee', qty: 1 }]);
  const order = async () => (await pool.query(`select id, status from pro_shop_desk_lines`)).rows[0];
  const { id } = await order();
  const status = (body: Record<string, unknown>) => call(desk, 'POST', '/v1/pro-shop/desk/status', { ids: [id], ...body });
  // Canceled by hand can be undone.
  await status({ status: 'canceled' });
  assert.equal((await status({ undo: true })).status, 200);
  // Canceled by hand, then refunded, cannot.
  await status({ status: 'canceled' });
  await refund(ref, [{ from: '1', qty: 1 }], 2110);
  const res = await status({ undo: true });
  assert.deepEqual([res.status, res.body.error.message], [409, 'This was refunded, so it cannot be reopened.']);
  assert.equal((await order()).status, 'canceled');
});

test('an order that was picked up and then returned cannot add its stock twice', async () => {
  const tee = await item('Twice Tee', 0);
  const { ref } = await sell([{ id: tee, name: 'Twice Tee', qty: 1 }]);
  const { id } = (await pool.query(`select id from pro_shop_desk_lines`)).rows[0];
  const status = (body: Record<string, unknown>) => call(desk, 'POST', '/v1/pro-shop/desk/status', { ids: [id], ...body });
  await status({ status: 'received' });
  await status({ status: 'picked_up' });
  assert.equal(await shelf(tee), 0);
  // Before the return, a wrong tap can still be undone and done again.
  assert.equal((await status({ undo: true })).status, 200);
  await status({ status: 'picked_up' });
  await refund(ref, [{ from: '1', qty: 1 }], 2110);
  assert.equal(await shelf(tee), 1);
  const res = await status({ undo: true });
  assert.deepEqual([res.status, res.body.error.message, await shelf(tee)], [409, 'This was refunded, so it cannot be reopened.', 1]);
});

test('a sale paid but never finished takes its stock before a return puts it back', async () => {
  const tee = await item('Order Tee', 5);
  const { ref } = await sell([{ id: tee, name: 'Order Tee', qty: 2 }], { finish: false });
  await refund(ref, [{ from: '1', qty: 1 }], 2110);
  assert.equal(await shelf(tee), 4);
});

test('front desk can swap a size: stock moves both ways and no money does', async () => {
  const tee = await item('Swap Tee', 5, { variants: ['YM', 'YL'] });
  const { ref, total } = await sell([{ id: tee, name: 'Swap Tee', variant: 'YM', qty: 2 }]);
  assert.equal((await exchange(ref, { toItemId: tee, toVariant: 'YM' })).body.error.code, 'same_item');
  assert.equal((await exchange(ref, { toItemId: tee, toVariant: 'XXL' })).body.error.code, 'bad_variant');
  assert.equal((await exchange(ref, { toItemId: tee, toVariant: 'YL', qty: 3 })).body.error.code, 'bad_qty');
  const returnKey = newKey('swap');
  const tries = await Promise.all([1, 2].map(() => exchange(ref, { toItemId: tee, toVariant: 'YL', returnKey })));
  assert.deepEqual(tries.map(res => res.body.exchanged), [true, true]);
  assert.deepEqual([await shelf(tee), await ledger(ref), gateway.sent.length], [3, total, 0]);
  const held = (await open(ref)).held.map((row: any) => [row.id, row.variant, row.qty]);
  assert.deepEqual(held, [['1', 'YM', 1], [returnKey, 'YL', 1]]);
  // The new one can be refunded for what the old one cost.
  await refund(ref, [{ from: returnKey, qty: 1 }], 2110);
  assert.deepEqual([await ledger(ref), await shelf(tee)], [total - 2110, 4]);
});

test('a swap for something the shelf is out of goes on Orders, and a different price is refused', async () => {
  const tee = await item('Have Tee', 5);
  const out = await item('Out Tee', 0);
  const dear = await item('Dear Tee', 5, { price: 3000 });
  const { ref } = await sell([{ id: tee, name: 'Have Tee', qty: 1 }]);
  const refused = await exchange(ref, { toItemId: dear });
  assert.equal(refused.body.error.code, 'price_differs');
  assert.deepEqual([await shelf(tee), await shelf(dear)], [4, 5]);
  assert.equal((await exchange(ref, { toItemId: out, restock: false })).body.exchanged, true);
  assert.deepEqual([await shelf(tee), await shelf(out)], [4, 0], 'a worn item stays off the shelf');
  const owed = (await call(desk, 'GET', '/v1/pro-shop/desk?status=open')).body.lines;
  assert.deepEqual(owed.map((row: any) => [row.itemName, row.qty, row.kind, row.buyerName, row.fromSale]), [['Out Tee', 1, 'size', 'Riley Sample', true]]);
  assert.equal((await open(ref)).held[0].owed, 1);
  await refund(ref, [{ from: '1', qty: 1 }], 2110).then(res => assert.equal(res.body.error.code, 'already_returned'));
});

test('a refund made in Billing leaves only the stock to put back', async () => {
  const tee = await item('Billing Tee', 5);
  const { ref, total } = await sell([{ id: tee, name: 'Billing Tee', qty: 1 }]);
  const res = await call(owner, 'POST', `/v1/billing/payments/${ref}/refund`, { amountCents: total, reason: 'Wrong size', idempotencyKey: newKey('bill'), confirm: true });
  assert.equal(res.status, 201);
  const sale = await open(ref);
  assert.deepEqual([sale.leftCents, sale.held[0].qty, sale.returns.length], [0, 1, 1]);
  assert.equal((await exchange(ref, { toItemId: tee, toVariant: '' })).body.error.code, 'already_refunded');
  const back = await refund(ref, [{ from: '1', qty: 1 }], 0);
  assert.deepEqual([back.body.refund, back.body.amountCents, await shelf(tee), await ledger(ref)], [null, 0, 5, 0]);
});

test('an item nobody counts stays uncounted when it comes back', async () => {
  const gift = await item('Gift Card', null);
  const { ref } = await sell([{ id: gift, name: 'Gift Card', qty: 1 }]);
  await refund(ref, [{ from: '1', qty: 1 }], 2110);
  assert.equal((await pool.query(`select stock_qty from pro_shop_items where id = $1`, [gift])).rows[0].stock_qty, null);
  assert.equal(await shelf(gift), null);
});

test('migration 178 can run twice and keeps what is saved', async () => {
  const tee = await item('Twice Tee', 5);
  const { ref } = await sell([{ id: tee, name: 'Twice Tee', qty: 1 }]);
  await refund(ref, [{ from: '1', qty: 1 }], 2110);
  await pool.query(readFileSync(new URL('../migrations/178_shop_returns.sql', import.meta.url), 'utf8'));
  assert.equal((await pool.query(`select count(*)::int as n from pro_shop_returns`)).rows[0].n, 1);
});
