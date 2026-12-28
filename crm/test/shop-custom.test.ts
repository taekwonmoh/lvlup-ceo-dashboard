/**
 * Custom uniforms and belts: the exact price from one price list, paid once, on Orders with every
 * choice, and the same at the desk. A pretend Authorize.net and mail service; no network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { handleFamilyCustom } from '../src/shop-custom-pay.ts';
import { priceCustom, readPrices, type PriceRow } from '../src/shop-custom.ts';
import {
  call, clearMoney, closeDesk, coach, desk, ENV, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, pool, saveCard, VERONA_FAMILY, VERONA_MEMBER,
} from './money-desk.ts';
import { lee, onePayer, twoPayers } from './split-desk.ts';

const token = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'eyJ0b2tlbiI6Im9uY2UifQ==' };
const riley = login({ role: 'member', email: 'riley@example.test', locationIds: [], familyIds: [FAMILY], memberId: MEMBER, platformRole: 'family' });
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

async function ask(who: string, method: string, path: string, body?: unknown, env?: Record<string, string>): Promise<{ status: number; body: any }> {
  try { return await call(who, method, path, body, { env }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
let n = 0;
const newKey = () => `press-of-pay-${String(++n).padStart(6, '0')}`;
const flag = (on: boolean) => pool.query(`update crm_feature_flags set enabled = $1 where key = 'shop_custom_orders'`, [on]);

// $249 uniform, $90 champion lettering, $24 patch. $363.00 and $19.97 of tax.
const UNIFORM = {
  style: 'adi-open', size: '4', collar: 'legacy', lettering: 'champ3', champion: '2026 State Champion: Forms, Sparring, Weapons', patch: 'judge1', name: 'Riley Sample', ataNumber: '12345',
};
const TOTAL = 38297;
const BELT = { beltSize: '4, or 280cm', thread: 'gold', rank: '2', name: 'Riley Sample', motto: 'Never give up' };
const order = (over: Record<string, unknown> = {}) => ({ memberId: MEMBER, product: 'uniform', choices: UNIFORM, agreed: true, key: newKey(), expectedTotalCents: TOTAL, ...over });
const quote = (who: string, body: Record<string, unknown>) => ask(who, 'POST', '/v1/family/shop-custom/quote', body);
const pay = (body: Record<string, unknown>, env?: Record<string, string>) => ask(parent, 'POST', '/v1/family/shop-custom/pay', body, env);
const ledger = async () => (await pool.query(`select * from manual_payments order by recorded_at, line_no`)).rows;
const lines = async () => (await pool.query(`select * from pro_shop_desk_lines order by created_at`)).rows;
const steps = async () => (await pool.query(`select status from pro_shop_sale_stock order by created_at`)).rows.map(row => row.status);

before(async () => {
  await openDesk('crm_shop_custom');
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-')`);
});
after(closeDesk);
beforeEach(async () => {
  await pool.query(read('../migrations/264_shop_custom_and_picks.sql'));
  await clearMoney();
  for (const table of ['shop_custom_orders', 'pro_shop_desk_lines', 'pro_shop_sale_stock', 'payment_profile_links', 'payment_profiles', 'public_rate_events']) await pool.query(`delete from ${table}`);
  await flag(true);
});

test('the migration keeps a changed price, starts off, and can be undone', async () => {
  await pool.query(`update shop_custom_prices set price_cents = 1 where code = 'flying'`);
  await flag(false);
  await pool.query(read('../migrations/264_shop_custom_and_picks.sql'));
  assert.equal((await pool.query(`select price_cents from shop_custom_prices where code = 'flying'`)).rows[0].price_cents, 1);
  const allowed = async () => String((await pool.query(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'crm_feature_flags_key_check'`)).rows[0].def).match(/'([a-z0-9_]+)'/g)!.sort();
  const before = await allowed();
  const undo = read('../migrations/undo/264_shop_custom_and_picks.sql');
  await flag(true);
  await assert.rejects(pool.query(undo), /off first/);
  await flag(false);
  await pool.query(undo);
  assert.deepEqual(await allowed(), before.filter(name => !name.includes('shop_custom') && !name.includes('shop_rank')));
  // Today's sales go on with the tables gone, as they do before this file is run.
  const key = 'pos-old-database-000001';
  const item = (await pool.query(`insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
    values ('old-tee', 'Tee', 'lvlup', 'Apparel', 'Sample', 2000, array['studio_pickup'], '[]'::jsonb, 1, 0) returning id`)).rows[0].id;
  const sale = { saleKey: key, method: 'none', locationId: 'waunakee', buyerName: 'Riley Sample', lines: [{ itemId: item, name: 'Tee', variant: '', qty: 1 }] };
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'start', ...sale })).status, 200);
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey: key })).body.queued.length, 1);
  assert.equal((await ask(desk, 'GET', '/v1/pro-shop/desk')).body.lines.length, 1);
  assert.deepEqual((await ask(parent, 'GET', '/v1/family/shop-custom')).body, { on: false });
  await pool.query(read('../migrations/264_shop_custom_and_picks.sql'));
});

test('the undo stops when a custom item is in a sale that is not finished, or was paid for and never got on Orders', async () => {
  const undo = read('../migrations/undo/264_shop_custom_and_picks.sql');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const saleKey = 'pos-' + newKey();
  const belt = (await ask(desk, 'POST', '/v1/pro-shop/custom', { locationId: 'waunakee', product: 'belt', choices: BELT })).body.item;
  await flag(false);
  // Only added to a cart: nothing is lost with it, so this alone does not stop the file. It is run and taken back.
  const client = await pool.connect();
  try { await client.query('begin'); await client.query(undo); } finally { await client.query('rollback'); client.release(); }
  const lines = [{ itemId: belt.id, name: belt.name, variant: belt.variant, qty: 1 }];
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'start', saleKey, method: 'card', locationId: 'waunakee', buyerName: 'Riley Sample', lines })).status, 200);
  await assert.rejects(pool.query(undo), /a sale that is not finished/);
  // Charged, and the page closed before the last step.
  const paid = await ask(desk, 'POST', '/v1/pos/charge', { memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, idempotencyKey: saleKey, expectedTotalCents: 5275,
    lineItems: [{ kind: 'item', category: 'retail', description: `${belt.name} · ${belt.variant}`, amountCents: 5000, qty: 1, refId: belt.id }] });
  assert.equal(paid.body.charged, true, JSON.stringify(paid.body));
  await assert.rejects(pool.query(undo), /was sold/);
  // Taken off the list of sales to finish by mistake: it is still paid for.
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'drop', saleKey })).status, 200);
  await assert.rejects(pool.query(undo), /was sold/);
  await pool.query(`update pro_shop_sale_stock set status = 'open', closed_at = null`);
  // The choices are still there, so it can be finished.
  const done = (await ask(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey })).body;
  assert.deepEqual(done.queued.map((line: any) => [line.itemName, line.details.length]), [['Custom belt', 6]]);
  await assert.rejects(pool.query(undo), /was sold/);
});

test('while the switch is off nothing is offered, priced, or sold', async () => {
  await flag(false);
  assert.deepEqual((await ask(parent, 'GET', '/v1/family/shop-custom')).body, { on: false });
  assert.deepEqual((await ask(desk, 'GET', '/v1/pro-shop/custom')).body, { on: false });
  assert.equal((await quote(parent, order())).body.error.code, 'custom_off');
  assert.equal((await pay(order({ opaqueData: token }))).body.error.code, 'custom_off');
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/custom', { locationId: 'waunakee', product: 'belt', choices: BELT })).body.error.code, 'custom_off');
  assert.equal(gateway.sent.length, 0);
});

test('every price is the one on the website', async () => {
  const list = await readPrices(pool);
  const dollars = Object.fromEntries(list.map(row => [`${row.product} ${row.part} ${row.code}`, row.priceCents / 100]));
  assert.deepEqual(Object.fromEntries(Object.entries(dollars).filter(([, price]) => price)), {
    'uniform style ata-mid': 199, 'uniform style adi-open': 249, 'uniform style adi-champ': 279, 'uniform style adi-black': 199, 'uniform style flying': 399,
    'uniform lettering champ1': 50, 'uniform lettering champ2': 70, 'uniform lettering champ3': 90, 'uniform lettering champ4': 110, 'uniform lettering champ5': 130, 'uniform lettering champ6': 150,
    'uniform patch lead': 20, 'uniform patch legacy': 20, 'uniform patch judge1': 24, 'uniform patch judge2': 48, 'uniform patch judge3': 72, 'belt base belt': 50,
  });
  assert.equal(list.filter(row => row.part === 'collar').length, 6);
  assert.deepEqual(list.filter(row => row.part === 'thread').map(row => row.code), ['gold', 'silver', 'blue', 'red', 'purple']);
  const of = (product: string, choices: object, from: PriceRow[] = list) => priceCustom(from, product, choices);
  assert.equal(of('uniform', { style: 'flying', size: '4.5', lettering: 'champ6', champion: '2026', patch: 'judge3' }).priceCents, 62100);
  assert.equal(of('belt', { ...BELT, priceCents: 1, total: 1 }).priceCents, 5000);
  // A black uniform has no collar, whatever the page sent.
  assert.equal(of('uniform', { style: 'adi-black', size: '4', collar: 'legacy' }).details.some(row => row.label === 'Collar'), false);
  const refuses = (product: string, choices: object, code: string, from = list) => assert.throws(() => of(product, choices, from), (err: any) => err.code === code, code);
  refuses('uniform', { size: '4' }, 'choose_style');
  refuses('uniform', { style: 'ata-mid' }, 'choose_size');
  refuses('uniform', { style: 'ata-mid', size: '4.5' }, 'bad_size');
  refuses('uniform', { style: 'ata-mid', size: '4', lettering: 'champ1' }, 'champion_details');
  refuses('uniform', { style: 'ata-mid', size: '4', patch: 'gold-star' }, 'not_offered');
  refuses('belt', { thread: 'gold' }, 'choose_size');
  refuses('belt', { beltSize: '4' }, 'choose_thread');
  refuses('belt', { ...BELT, name: ['4111', '1111', '1111', '1111'].join(' ') }, 'card_not_allowed');
  refuses('belt', { ...BELT, motto: 'see https://example.test' }, 'bad_text');
  refuses('belt', { ...BELT, motto: 'x'.repeat(201) }, 'too_long');
  refuses('shirt', {}, 'bad_product');
  refuses('uniform', { style: 'flying', size: '4' }, 'not_offered', list.map(row => (row.code === 'flying' ? { ...row, active: false } : row)));
});

test('the running total on the page is the price the server charges, for every choice', async () => {
  const list = await readPrices(pool);
  const page: Record<string, any> = {};
  vm.runInNewContext(read('../ui/shop-custom.js'), page);
  const codes = (part: string) => list.filter(row => row.part === part).map(row => row.code);
  let checked = 0;
  for (const style of codes('style')) for (const collar of codes('collar')) for (const lettering of codes('lettering')) for (const patch of codes('patch')) {
    const choices = { style, collar, lettering, patch, size: '4', champion: '2026' };
    assert.equal(page.CrmShopCustom.tally(list, 'uniform', choices).cents, priceCustom(list, 'uniform', choices).priceCents);
    checked += 1;
  }
  for (const thread of codes('thread')) for (const rank of codes('rank')) assert.equal(page.CrmShopCustom.tally(list, 'belt', { thread, rank }).cents, priceCustom(list, 'belt', { thread, rank, beltSize: '4' }).priceCents);
  assert.equal(checked, 5 * 6 * 7 * 6);
});

test('a family sees every line, pays the exact total once, and it is on Orders and in the email with every choice', async () => {
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const page = (await ask(parent, 'GET', '/v1/family/shop-custom')).body;
  assert.deepEqual([page.on, page.children.map((kid: any) => [kid.firstName, kid.schoolName, kid.freeUniform]), page.orders], [true, [['Riley', 'LVLUP Waunakee', false]], []]);
  const priced = (await quote(parent, order({ priceCents: 1 }))).body;
  assert.deepEqual([priced.quote.subtotalCents, priced.quote.taxCents, priced.quote.totalCents, priced.payOnline, priced.methods.length], [36300, 1997, TOTAL, true, 1]);
  assert.match(priced.noReturns, /cannot be returned/);
  const config = (await ask(parent, 'GET', '/v1/family/shop-custom/config?school=waunakee')).body;
  assert.deepEqual([config.ready, config.clientKey], [true, 'public-client-key']);

  // Another total, and no box checked: nothing is charged.
  const low = await pay(order({ methodId: card, expectedTotalCents: 100 }));
  assert.deepEqual([low.status, low.body.error.code, low.body.quote.totalCents], [409, 'total_changed', TOTAL]);
  assert.equal((await pay(order({ methodId: card, agreed: false }))).body.error.code, 'agree_first');
  assert.equal(gateway.moneySent().length, 0);

  const press = order({ methodId: card });
  const answers = await Promise.all([1, 2, 3].map(() => pay(press)));
  assert.ok(answers.some(res => res.body.status === 'paid'), JSON.stringify(answers.map(res => res.body)));
  const again = await pay(press);
  assert.equal(again.body.status, 'paid');
  assert.equal(gateway.moneySent().length, 1);
  assert.equal(gateway.moneySent()[0].amount, '382.97');
  for (let round = 0; round < 12; round += 1) {
    const same = order({ methodId: card, choices: { ...UNIFORM, name: `Round ${round}` } });
    await Promise.all([1, 2, 3].map(() => pay(same)));
    const saved = (await pool.query(`select o.id::text as id, p.ref_id from shop_custom_orders o join manual_payments p on p.claim_key = o.sale_key where o.sale_key = $1`, [`shop:${same.key}`])).rows;
    assert.deepEqual(saved.map(row => row.ref_id === row.id), [true], 'the payment names the order that was saved');
    await pool.query('delete from public_rate_events');
  }
  await pool.query(`delete from manual_payments where claim_key <> $1`, [`shop:${press.key}`]);
  await pool.query(`delete from shop_custom_orders where sale_key <> $1`, [`shop:${press.key}`]);
  await pool.query(`delete from pro_shop_desk_lines where id not in (select desk_line_id from shop_custom_orders where desk_line_id is not null)`);
  gateway.emails.splice(1);

  const [row] = await ledger();
  assert.deepEqual([row.source, row.kind, row.amount_cents, row.tax_cents, Number(row.fee_cents), row.description, row.member_id],
    ['pos', 'retail', 36300, 1997, 0, 'Custom uniform · Adidas "Open" White, size 4', MEMBER]);
  const orders = (await ask(desk, 'GET', '/v1/pro-shop/desk')).body.lines;
  assert.deepEqual(orders.map((line: any) => [line.buyerName, line.itemName, line.status, line.fromSale]), [['Riley Sample', 'Custom uniform', 'needs_ordering', true]]);
  const said = orders[0].details.map((detail: any) => `${detail.label}: ${detail.value}`);
  assert.deepEqual(said, [
    'Uniform: Adidas "Open" White', 'Size: 4', 'Collar: Legacy Team (Red)', 'Back lettering: Champion lettering + 3 event patches', `Champion details: ${UNIFORM.champion}`,
    'Patches: Judging Level 1', 'Name: Riley Sample', 'ATA number: 12345',
  ]);
  assert.equal(gateway.emails.length, 1);
  for (const words of [...said, 'Sales tax', '$382.97', 'cannot be returned']) assert.ok(gateway.emails[0].text.includes(words), words + '\n' + gateway.emails[0].text);
  // The family follows it.
  await ask(desk, 'POST', '/v1/pro-shop/desk/status', { ids: [orders[0].id], status: 'ordered' });
  const mine = (await ask(parent, 'GET', '/v1/family/shop-custom')).body.orders;
  assert.deepEqual([mine.length, mine[0].statusText], [1, 'Ordered from the maker']);
  // A refund by a manager works on it as on any sale.
  assert.equal((await ask(manager, 'GET', `/v1/pro-shop/sales/${row.payment_ref}`)).status, 200);
});

const back = (who: string, ref: string, amountCents: number, seenBackCents: number) => ask(who, 'POST', `/v1/billing/payments/${ref}/refund`, {
  amountCents, seenBackCents, reason: 'Ordered by mistake', idempotencyKey: newKey(), confirm: true });
const onOrders = async () => (await ask(desk, 'GET', '/v1/pro-shop/desk')).body;
const familySees = async () => (await ask(parent, 'GET', '/v1/family/shop-custom')).body.orders.map((row: any) => row.statusText);
const paidUniform = async () => {
  assert.equal((await pay(order({ opaqueData: token }))).body.status, 'paid');
  await pool.query(`update payment_controls set allow_card_refunds = true`);
  for (const txn of gateway.transactions.values()) txn.status = 'settledSuccessfully';
  return (await ledger())[0];
};

test('money given back by amount shows on Orders, and with nothing left the order is canceled', async () => {
  const row = await paidUniform();
  assert.equal((await back(owner, row.payment_ref, 2000, 0)).status, 201);
  let { lines: [line], counts } = await onOrders();
  assert.deepEqual([line.status, line.moneyBack, counts.needs_ordering, await familySees()], ['needs_ordering', { cents: 2000, all: false }, 1, ['We have your order']]);
  assert.equal((await back(owner, row.payment_ref, TOTAL - 2000, 2000)).status, 201);
  ({ lines: [line], counts } = await onOrders());
  assert.deepEqual([line.status, line.moneyBack, counts.needs_ordering, counts.open, await familySees()], ['canceled', { cents: TOTAL, all: true }, 0, 0, ['Refunded']]);
  // It was refunded, so nobody can put it back on the list to order.
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/desk/status', { ids: [line.id], undo: true })).body.error.code, 'already_returned');
  assert.equal((await pool.query(`select count(*)::int as n from pro_shop_desk_events where line_id = $1`, [line.id])).rows[0].n, 1);
});

test('an order staff canceled or handed over first cannot be put back after all its money went back by amount', async () => {
  for (const status of ['canceled', 'picked_up']) {
    const row = await paidUniform();
    const [{ id }] = await lines();
    const set = (body: object) => ask(desk, 'POST', '/v1/pro-shop/desk/status', { ids: [id], ...body });
    // Before any money goes back it can be undone, also after a part went back.
    assert.equal((await set({ status })).body.moved, 1);
    assert.equal((await back(owner, row.payment_ref, 2000, 0)).status, 201);
    assert.equal((await set({ undo: true })).body.moved, 1);
    assert.equal((await set({ status })).body.moved, 1);
    assert.equal((await back(owner, row.payment_ref, TOTAL - 2000, 2000)).status, 201);
    assert.equal((await set({ undo: true })).body.error?.code, 'already_returned', status);
    assert.deepEqual((await lines()).map(line => line.status), [status]);
    assert.equal((await pool.query(`select count(*)::int as n from pro_shop_desk_events where line_id = $1 and note = 'Refunded on a sale'`, [id])).rows[0].n, 1);
    for (const table of ['shop_custom_orders', 'pro_shop_desk_lines', 'manual_payments']) await pool.query(`delete from ${table}`);
  }
});

test('a whole payment voided before it settled takes the order off too, and a refund by item is as it was', async () => {
  assert.equal((await pay(order({ opaqueData: token }))).body.status, 'paid');
  await pool.query(`update payment_controls set allow_card_refunds = true`);
  assert.equal((await back(owner, (await ledger())[0].payment_ref, TOTAL, 0)).body.type, 'void');
  assert.deepEqual([(await onOrders()).lines[0].status, await familySees()], ['canceled', ['Refunded']]);
  await pool.query('delete from shop_custom_orders'); await pool.query('delete from pro_shop_desk_lines'); await pool.query('delete from manual_payments');
  const row = await paidUniform();
  const sale = (await ask(owner, 'GET', `/v1/pro-shop/sales/${row.payment_ref}`)).body.sale;
  const res = await ask(owner, 'POST', `/v1/pro-shop/sales/${row.payment_ref}/refund`, { returnKey: newKey(), lines: [{ from: sale.held[0].id, qty: 1 }], restock: false, reason: 'Wrong size', expectedCents: TOTAL, confirm: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([(await onOrders()).lines[0].status, await familySees()], ['canceled', ['Refunded']]);
  const told = (await ask(owner, 'GET', `/v1/pro-shop/sales/${row.payment_ref}`)).body.sale.returns;
  assert.deepEqual(told.map((one: any) => [one.status, one.offOrders]), [['done', true]]);
});

test('an order that is not on the list yet, a dispute, and one the family has', async () => {
  // Refunded before it reached Orders: it says not to order it.
  const row = await paidUniform();
  await pool.query('update shop_custom_orders set desk_line_id = null'); await pool.query('delete from pro_shop_desk_lines');
  await pool.query(`update pro_shop_sale_stock set status = 'open', closed_at = null`);
  assert.equal((await back(owner, row.payment_ref, TOTAL, 0)).status, 201);
  await ask(owner, 'GET', `/v1/pro-shop/sales/unfinished`);
  await ask(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey: row.claim_key });
  assert.deepEqual((await onOrders()).lines.map((line: any) => [line.status, line.moneyBack.all]), [['needs_ordering', true]]);
  assert.deepEqual(await familySees(), ['Refunded']);
  // The bank took it back: it may be paid another way, so the order stays and says so.
  await pool.query(`update manual_payments set entry_type = 'chargeback' where entry_type <> 'payment'`);
  assert.equal((await onOrders()).lines[0].moneyBack.all, true);
  // Picked up already: a refund by amount leaves it picked up.
  await pool.query(`delete from manual_payments where entry_type <> 'payment'`); await pool.query('delete from billing_gateway_claims');
  await pool.query(`update pro_shop_desk_lines set status = 'picked_up'`);
  assert.equal((await back(owner, row.payment_ref, TOTAL, 0)).status, 201);
  assert.equal((await lines())[0].status, 'picked_up');
});

test('sales tax is rounded the usual way, half a cent up', async () => {
  // 5.5% of $293.00 is $16.115. The website form drops that half cent and says $309.11.
  const choices = { style: 'ata-mid', size: '4', lettering: 'champ2', champion: '2026', patch: 'judge1' };
  assert.deepEqual((({ subtotalCents, taxCents, totalCents }) => [subtotalCents, taxCents, totalCents])((await quote(parent, order({ choices }))).body.quote), [29300, 1612, 30912]);
});

test('a new card works, a declined one orders nothing, and the next try is a new payment', async () => {
  gateway.answer = 'decline';
  const no = await pay(order({ opaqueData: token }));
  assert.deepEqual([no.status, no.body.status], [402, 'declined']);
  assert.match(no.body.error.message, /was not charged\. .*Nothing was ordered/);
  assert.deepEqual([await steps(), (await lines()).length, (await ledger()).length, gateway.emails.length], [['dropped'], 0, 0, 0]);
  gateway.answer = 'approve';
  assert.equal((await pay(order({ opaqueData: token }))).body.order.methodLabel, 'Visa ending 1111');
  assert.equal((await lines()).length, 1);
  assert.deepEqual((await ask(desk, 'GET', '/v1/pro-shop/sales/unfinished')).body.sales, []);
});

test('an answer that never came is being checked, is not tried again, and is ordered once it is known', async () => {
  gateway.answer = 'drop';
  const press = order({ opaqueData: token });
  assert.equal((await pay(press)).body.status, 'checking');
  assert.equal((await pay(press)).body.status, 'checking');
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await ask(parent, 'GET', `/v1/family/shop-custom/orders/${press.key}`)).body.status, 'checking');
  // Authorize.net has it after all. The daily job saves the payment and the order.
  gateway.answer = 'approve';
  const claim = (await pool.query(`select * from billing_gateway_claims`)).rows[0];
  await pool.query(`update billing_gateway_claims set status = 'approved', gateway_trans_id = '40099', updated_at = now() - interval '1 hour', created_at = created_at - interval '1 hour'`);
  await pool.query(`update pro_shop_sale_stock set created_at = created_at - interval '1 hour'`);
  await runDailyJobs(pool as any, ENV as any);
  assert.equal((await ledger()).length, 1, claim.idempotency_key);
  assert.deepEqual([(await lines()).length, await steps()], [1, ['done']]);
  assert.equal((await ask(parent, 'GET', `/v1/family/shop-custom/orders/${press.key}`)).body.status, 'paid');
});

const seesChecking = async (who = parent) => (await ask(who, 'GET', '/v1/family/shop-custom')).body.checking?.map((row: any) => [row.firstName, row.name, row.totalCents, /^20\d\d-\d\d-\d\d$/.test(row.orderedOn)]);

test('a payment being checked is on the family page, and the same thing is not paid a second time until it is settled', async () => {
  const belt = (over: Record<string, unknown> = {}) => order({ product: 'belt', choices: BELT, expectedTotalCents: 5275, opaqueData: token, ...over });
  assert.deepEqual(await seesChecking(), []);
  gateway.answer = 'drop';
  const press = belt();
  assert.equal((await pay(press)).body.status, 'checking');
  gateway.answer = 'approve';
  assert.deepEqual([await seesChecking(), await seesChecking(riley)], [[['Riley', 'Custom belt', 5275, true]], [['Riley', 'Custom belt', 5275, true]]]);
  const text = JSON.stringify((await ask(parent, 'GET', '/v1/family/shop-custom')).body.checking);
  assert.doesNotMatch(text, /1111|Visa|shop:|invoice/i);
  const other = login({ role: 'guardian', email: 'other@example.test', locationIds: [], familyIds: [VERONA_FAMILY], platformRole: 'family' });
  assert.deepEqual(await seesChecking(other), []);

  // Another key is another phone, or the app opened again.
  for (const res of [await pay(belt()), await quote(parent, belt())]) {
    assert.deepEqual([res.status, res.body.error.code], [409, 'still_checking']);
    assert.match(res.body.error.message, /custom belt for Riley is still being checked\. Do not pay again\. Nothing new was charged\./);
  }
  assert.equal((await pay(press)).body.status, 'checking');
  assert.equal(gateway.moneySent().length, 1);
  // Something else for the same student goes on.
  assert.equal((await pay(order({ opaqueData: token }))).body.status, 'paid');
  assert.equal(gateway.moneySent().length, 2);

  // It went through after all: it is an order at once, before the daily job.
  const saleKey = `shop:${press.key}`;
  await pool.query(`update billing_gateway_claims set status = 'approved', gateway_trans_id = '40099', staff_reason = null where idempotency_key = $1`, [saleKey]);
  assert.deepEqual([await seesChecking(), (await familySees())], [[], ['We have your order', 'We have your order']]);
  // Or staff looked, found no charge, and took it off their list.
  await pool.query(`update billing_gateway_claims set status = 'declined', gateway_trans_id = null, staff_reason = 'unconfirmed' where idempotency_key = $1`, [saleKey]);
  assert.equal((await seesChecking()).length, 1);
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'drop', saleKey })).body.dropped, true);
  assert.deepEqual([await seesChecking(), await familySees()], [[], ['We have your order']]);
  assert.equal((await pay(belt())).body.status, 'paid');
});

test('two phones that pay for the same thing at the same moment send one charge', async () => {
  gateway.slowMs = 400;
  try {
    const answers = await Promise.all([1, 2, 3].map(() => pay(order({ opaqueData: token }))));
    assert.deepEqual(answers.map(res => res.body.status || res.body.error.code).sort(), ['paid', 'still_checking', 'still_checking']);
  } finally { gateway.slowMs = 0; }
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await pool.query('select count(*)::int as n from shop_custom_orders')).rows[0].n, 1);
  assert.equal((await pool.query('select count(*)::int as n from billing_gateway_claims')).rows[0].n, 1);
});

test('a payment being checked stays on the page of a family whose student left, and staff who may not see money see no amount', async () => {
  gateway.answer = 'drop';
  assert.equal((await pay(order({ opaqueData: token }))).body.status, 'checking');
  gateway.answer = 'approve';
  await pool.query(`update members set status = 'cancelled' where id = $1`, [MEMBER]);
  try {
    assert.deepEqual(await seesChecking(), [['Riley', 'Custom uniform', TOTAL, true]]);
    const page = await handleFamilyCustom({ method: 'GET', parts: ['v1', 'family', 'shop-custom'], search: new URLSearchParams(), body: {}, pool: pool as any, env: ENV as any,
      actor: { role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: [FAMILY], memberId: null, viewAs: { hideMoney: true } } as any });
    assert.deepEqual((page.body.checking as any[]).map(row => [row.name, row.totalCents]), [['Custom uniform', null]]);
  } finally { await pool.query(`update members set status = 'active' where id = $1`, [MEMBER]); }
});

test('title years in a row are not a card number', async () => {
  const years = ['2023', '2024', '2025', '2026'];
  for (const champion of [`State Champion ${years.join(' ')}: Forms`, `State Champion ${years.join(' - ')}`, years.join(' ')]) assert.equal((await quote(parent, order({ choices: { ...UNIFORM, champion } }))).status, 200, champion);
  const no = await quote(parent, order({ choices: { ...UNIFORM, champion: 'pay with ' + ['4111', '1111', '1111', '1111'].join(' ') } }));
  assert.deepEqual([no.status, no.body.error.message], [400, 'That looks like a card number. Take it out, or put commas between the years. Nothing was charged.']);
});

test('only a parent pays, only for their own student, and only where the school takes cards', async () => {
  await saveCard(VERONA_FAMILY, 'verona', '02');
  assert.equal((await quote(parent, order({ memberId: VERONA_MEMBER }))).status, 404);
  assert.equal((await quote(desk, order())).status, 403);
  assert.equal((await ask('', 'GET', '/v1/family/shop-custom')).status, 401);
  const teen = (await quote(riley, order())).body;
  assert.deepEqual([teen.payOnline, teen.quote.totalCents, teen.methods], [false, TOTAL, []]);
  assert.ok((await ask(riley, 'POST', '/v1/family/shop-custom/pay', order({ opaqueData: token }))).status >= 400);
  const off = (await ask(parent, 'POST', '/v1/family/shop-custom/quote', order(), { BILLING_CHARGES_ENABLED: '0' })).body;
  assert.deepEqual([off.payOnline, /exact price/.test(off.message)], [false, true]);
  assert.equal((await pay(order({ opaqueData: token }), { BILLING_CHARGES_ENABLED: '0' })).body.error.code, 'cards_off');
  assert.equal((await pay(order({ opaqueData: { dataDescriptor: 'x', dataValue: '4' + '1'.repeat(15) } }))).status, 400);
  await pool.query(`update merchant_accounts set billing_paused = true where location_id = 'waunakee'`);
  assert.ok((await pay(order({ opaqueData: token }))).status >= 400);
  // A student who left, and a Go Ninja student, are not offered it.
  await pool.query(`update members set status = 'cancelled' where id = $1`, [MEMBER]);
  assert.deepEqual((await ask(parent, 'GET', '/v1/family/shop-custom')).body, { on: false });
  await pool.query(`update members set status = 'active', location_id = 'goninjaW' where id = $1`, [MEMBER]);
  assert.deepEqual((await ask(parent, 'GET', '/v1/family/shop-custom')).body, { on: false });
  await pool.query(`update members set location_id = 'waunakee' where id = $1`, [MEMBER]);
  // Nobody reads the payment of another family.
  const key = newKey();
  await pool.query(`update merchant_accounts set billing_paused = false`);
  assert.equal((await pay(order({ key, opaqueData: token }))).body.status, 'paid');
  const other = login({ role: 'guardian', email: 'other@example.test', locationIds: [], familyIds: [VERONA_FAMILY], platformRole: 'family' });
  assert.equal((await ask(other, 'GET', `/v1/family/shop-custom/orders/${key}`)).status, 404);
  assert.equal(gateway.moneySent().length, 1);
});

test('a paid order stays on the family page when the student leaves, moves to Go Ninja, or changes family', async () => {
  assert.equal((await pay(order({ opaqueData: token }))).body.status, 'paid');
  const page = async (who = parent) => (await ask(who, 'GET', '/v1/family/shop-custom')).body;
  const sees = async (who = parent) => { const body = await page(who); return [body.on, body.children?.length, (body.orders || []).map((row: any) => [row.firstName, row.name, row.statusText])]; };
  const theirs = [['Riley', 'Custom uniform', 'We have your order']];
  assert.deepEqual(await sees(), [true, 1, theirs]);
  await pool.query(`update members set status = 'cancelled' where id = $1`, [MEMBER]);
  assert.deepEqual([await sees(), await sees(riley)], [[true, 0, theirs], [true, 0, theirs]]);
  // Following an order is not ordering again.
  assert.equal((await quote(parent, order())).status, 404);
  assert.equal((await pay(order({ opaqueData: token }))).status, 404);
  await pool.query(`update members set status = 'active', location_id = 'goninjaW' where id = $1`, [MEMBER]);
  assert.deepEqual(await sees(), [true, 0, theirs]);
  // The money went back after they left: it still says so.
  await pool.query(`update payment_controls set allow_card_refunds = true`);
  assert.equal((await back(owner, (await ledger())[0].payment_ref, TOTAL, 0)).status, 201);
  assert.deepEqual((await sees())[2], [['Riley', 'Custom uniform', 'Refunded']]);
  // Another family sees nothing of it. After the student moves in with them, both do: one paid, one has the student.
  const other = login({ role: 'guardian', email: 'other@example.test', locationIds: [], familyIds: [VERONA_FAMILY], platformRole: 'family' });
  assert.deepEqual((await page(other)).orders, []);
  await pool.query(`update members set location_id = 'waunakee', family_id = $2 where id = $1`, [MEMBER, VERONA_FAMILY]);
  assert.deepEqual([(await page()).orders.length, (await page(other)).orders.length], [1, 1]);
  await pool.query(`update members set family_id = $2 where id = $1`, [MEMBER, FAMILY]);
  // With the switch off the page is as it is today.
  await flag(false);
  assert.deepEqual(await page(), { on: false });
});

test('a student on ADP is told that a uniform comes with the membership', async () => {
  const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', 'LVLUP Athlete Development Program', 'taekwondo', 24900, 'monthly') returning id`)).rows[0].id;
  const membership = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', 'lvlup', '2026-01-15', '2026-01-15') returning id`, [FAMILY, plan])).rows[0].id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, MEMBER]);
  assert.equal((await ask(parent, 'GET', '/v1/family/shop-custom')).body.children[0].freeUniform, true);
  await pool.query('delete from membership_members'); await pool.query('delete from memberships'); await pool.query('delete from plans where id = $1', [plan]);
});

test('the desk sells the same thing at the same price, by card or at no charge', async () => {
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const made = async () => (await ask(desk, 'POST', '/v1/pro-shop/custom', { locationId: 'waunakee', product: 'belt', choices: BELT, priceCents: 1 })).body.item;
  const belt = await made();
  assert.deepEqual([belt.name, belt.variant, belt.priceCents], ['Custom belt', 'Size 4, or 280cm, gold thread', 5000]);
  const sell = async (item: any, method: string, expectedTotalCents: number) => {
    const saleKey = 'pos-' + newKey();
    const sale = { saleKey, method, locationId: 'waunakee', buyerName: 'Riley Sample', lines: [{ itemId: item.id, name: item.name, variant: item.variant, qty: 1 }] };
    assert.equal((await ask(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'start', ...sale })).status, 200);
    if (method === 'card') {
      const paid = await ask(desk, 'POST', '/v1/pos/charge', { memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, idempotencyKey: saleKey, expectedTotalCents,
        lineItems: [{ kind: 'item', category: 'retail', description: `${item.name} · ${item.variant}`, amountCents: 1, qty: 1, refId: item.id }] });
      if (!paid.body.charged) return paid;
    }
    return ask(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey });
  };
  const sold = await sell(belt, 'card', 5275);
  assert.equal(sold.status, 200, JSON.stringify(sold.body));
  assert.deepEqual(sold.body.queued.map((line: any) => [line.itemName, line.details.length]), [['Custom belt', 6]]);
  assert.equal(gateway.moneySent()[0].amount, '52.75');
  assert.ok(gateway.emails[0].text.includes('Motto: Never give up'), gateway.emails[0].text);
  // The uniform that comes with a membership: no charge, and still on Orders.
  assert.equal((await sell(await made(), 'none', 0)).body.queued.length, 1);
  assert.equal((await lines()).length, 2);
  // The owner changed the price while a belt was in the cart: said, and not charged.
  const old = await made();
  assert.equal((await ask(owner, 'POST', '/v1/pro-shop/custom/prices', { product: 'belt', part: 'base', code: 'belt', priceCents: 5500, active: true })).status, 200);
  assert.equal((await sell(old, 'card', 5275)).body.error.code, 'price_changed');
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await quote(parent, order({ product: 'belt', choices: BELT }))).body.quote.subtotalCents, 5500);
  await pool.query(`update shop_custom_prices set price_cents = 5000, updated_by = null where part = 'base'`);
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/custom', { locationId: 'goninjaW', product: 'belt', choices: BELT })).status, 400);
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/custom', { locationId: 'verona', product: 'belt', choices: BELT })).status, 403);
});

test('only an owner changes a price, and it is written down', async () => {
  const change = (who: string, over: object = {}) => ask(who, 'POST', '/v1/pro-shop/custom/prices', { product: 'uniform', part: 'patch', code: 'lead', priceCents: 2200, active: true, ...over });
  for (const who of [desk, manager, coach, parent, '']) assert.ok((await change(who)).status >= 401);
  assert.equal((await ask(coach, 'GET', '/v1/pro-shop/custom')).status, 403);
  assert.equal((await ask(desk, 'GET', '/v1/pro-shop/custom')).body.mayPrice, false);
  for (const bad of [{ priceCents: -1 }, { priceCents: 12.5 }, { priceCents: '20' }, { active: 'yes' }]) assert.equal((await change(owner, bad)).status, 400);
  assert.equal((await change(owner, { code: 'none', active: false })).body.error.code, 'always_on');
  assert.equal((await change(owner, { code: 'nothing' })).status, 404);
  const saved = (await change(owner, { active: false })).body;
  assert.equal(saved.parts.some((row: any) => row.code === 'lead'), false);
  assert.deepEqual(saved.list.filter((row: any) => row.code === 'lead').map((row: any) => [row.priceCents, row.active]), [[2200, false]]);
  assert.equal((await pool.query(`select detail from audit_log where action = 'shop_custom_price'`)).rows[0].detail.from, 2000);
  await pool.query(`update shop_custom_prices set price_cents = 2000, active = true, updated_by = null where code = 'lead'`);
});

test('two parents who pay separately: each uses only their own card and sees only what they ordered', async () => {
  const { jordanCard, leeCard } = await twoPayers();
  try {
    const ways = async (who: string) => (await quote(who, order())).body.methods.map((row: any) => row.id);
    assert.deepEqual([await ways(lee), await ways(parent)], [[leeCard], [jordanCard]]);
    const payAs = (who: string, body: Record<string, unknown>) => ask(who, 'POST', '/v1/family/shop-custom/pay', body);
    assert.equal((await payAs(lee, order({ methodId: jordanCard }))).body.error.code, 'method_not_found');
    assert.equal(gateway.moneySent().length, 0);

    // Lee's payment has no answer yet: it is said to Lee, and Jordan cannot pay for the same thing a second time.
    gateway.answer = 'drop';
    const sent = order({ methodId: leeCard });
    assert.equal((await payAs(lee, sent)).body.status, 'checking');
    gateway.answer = 'approve';
    const page = async (who: string) => (await ask(who, 'GET', '/v1/family/shop-custom')).body;
    assert.deepEqual([(await page(lee)).checking.length, (await page(parent)).checking.length], [1, 0]);
    const held = await payAs(parent, order({ methodId: jordanCard }));
    assert.deepEqual([held.status, held.body.error.code], [409, 'ask_front_desk']);
    assert.doesNotMatch(held.body.error.message, /payment|paid|Lee/);
    assert.equal((await payAs(lee, order({ methodId: leeCard }))).body.error.code, 'still_checking');
    assert.equal(gateway.moneySent().length, 1);
    assert.equal((await payAs(parent, { ...sent, methodId: jordanCard })).body.error.code, 'key_in_use');
    assert.equal((await ask(parent, 'GET', `/v1/family/shop-custom/orders/${sent.key}`)).status, 404);
    assert.equal((await ask(lee, 'GET', `/v1/family/shop-custom/orders/${sent.key}`)).body.status, 'checking');

    // A belt is another thing. Paid by Lee, with the receipt to Lee.
    const belt = await payAs(lee, order({ product: 'belt', choices: BELT, expectedTotalCents: 5275, methodId: leeCard }));
    assert.equal(belt.body.status, 'paid', JSON.stringify(belt.body));
    assert.deepEqual(gateway.emails.flatMap(mail => mail.to), ['lee@example.test']);
    assert.equal((await ledger())[0].payer_guardian_id, (await pool.query(`select id from guardians where email = 'lee@example.test'`)).rows[0].id);
    assert.deepEqual([(await page(lee)).orders.map((row: any) => row.name), (await page(parent)).orders], [['Custom belt'], []]);
    const billing = async (who: string) => JSON.stringify((await ask(who, 'GET', '/v1/me/billing')).body);
    assert.match(await billing(lee), /5275/);
    assert.doesNotMatch(await billing(parent), /5275|4422/);
  } finally { await onePayer(); }
});
