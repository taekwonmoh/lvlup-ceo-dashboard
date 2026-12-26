/**
 * Pro Shop orders and stock against a real database: what two registers do at once,
 * what a retry does, and what another school's staff may touch. Invented people only.
 * Nothing here reaches a card gateway.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { Actor } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { CrmError } from '../src/errors.ts';
import { migrate } from '../src/migrate.ts';
import { handleProShop, handleShop } from '../src/pro-shop.ts';
import type { SqlPool } from '../src/query.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const URL_ = 'postgres://crm:crm@127.0.0.1:5432/crm_shop_orders_test';
const ON = { BILLING_CHARGES_ENABLED: '1' };
let pool: pg.Pool;

function staff(...locationIds: string[]): Actor {
  return { role: 'staff', email: 'desk@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
const admin: Actor = { ...staff(), role: 'admin', email: 'owner@example.test' };
const parent: Actor = { ...staff(), role: 'guardian', email: 'parent@example.test' };

type Reply = { status: number; body: any };
function call(method: string, path: string, actor: Actor | null, body: Record<string, unknown> = {}): Promise<Reply> {
  const [route, query] = path.split('?');
  const parts = route.split('/').filter(Boolean);
  const input = { method, parts, search: new URLSearchParams(query || ''), actor, body, pool: pool as unknown as SqlPool, env: ON };
  return (parts[1] === 'pro-shop' ? handleProShop(input) : handleShop(input)) as Promise<Reply>;
}
const code = (want: string) => (err: unknown) => { assert.equal((err as CrmError).code, want, String(err)); return true; };

let made = 0;
async function item(stock: number | null, schools: Record<string, number> = {}, over: Record<string, unknown> = {}): Promise<string> {
  made += 1;
  const row = (await pool.query(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ($1, $2, 'lvlup', $3, 'Sample', 2000, array['studio_pickup'], $4::jsonb, $5, $6) returning id`,
    ['test-item-' + made, over.name || 'Sample Tee', over.category || 'Apparel', JSON.stringify(over.variants || []), made, stock],
  )).rows[0];
  for (const [school, qty] of Object.entries(schools)) {
    await pool.query(`insert into pro_shop_location_stock (item_id, location_id, qty) values ($1,$2,$3)`, [row.id, school, qty]);
  }
  return row.id as string;
}
async function count(id: string): Promise<{ total: number | null; schools: Record<string, number> }> {
  const total = (await pool.query(`select stock_qty from pro_shop_items where id = $1`, [id])).rows[0].stock_qty;
  const rows = (await pool.query(`select location_id, qty from pro_shop_location_stock where item_id = $1 order by location_id`, [id])).rows;
  return { total, schools: Object.fromEntries(rows.map(row => [row.location_id, row.qty])) };
}
const adjust = (body: Record<string, unknown>, actor: Actor = staff('waunakee')) => call('POST', '/v1/shop/inventory/adjust', actor, body);
const desk = staff('waunakee');

before(async () => {
  bootstrapDatabase('crm_shop_orders_test');
  pool = new pg.Pool({ connectionString: URL_, max: 12 });
  await migrate(pool);
});
after(async () => { await pool?.end(); });

test('migration 172 can run again without undoing anything', async () => {
  const id = await item(3, { waunakee: 3 });
  const line = (await call('POST', '/v1/pro-shop/desk', desk, { locationId: 'waunakee', buyerName: 'Riley Sample', itemName: 'Tee', itemId: id })).body.line;
  await call('POST', '/v1/pro-shop/desk/status', desk, { ids: [line.id], status: 'received' });
  await call('POST', '/v1/pro-shop/desk/status', desk, { ids: [line.id], status: 'ordered' });
  const sql = readFileSync(new URL('../migrations/172_shop_orders_and_groups.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  await pool.query(sql);
  const row = (await pool.query(`select stock_added_qty, status from pro_shop_desk_lines where id = $1`, [line.id])).rows[0];
  assert.deepEqual([row.stock_added_qty, row.status], [0, 'ordered'], 'a second run must not add stock back to a line that was undone');
  assert.deepEqual(await count(id), { total: 3, schools: { waunakee: 3 } });
});

test('eight sales at once leave the right count', async () => {
  const id = await item(10, { waunakee: 10 });
  await Promise.all(Array.from({ length: 8 }, () => adjust({ itemId: id, locationId: 'waunakee', reason: 'sold', qty: 1 })));
  assert.deepEqual(await count(id), { total: 2, schools: { waunakee: 2 } });
  const moves = await pool.query(`select sum(delta)::int as n from pro_shop_stock_moves where item_id = $1`, [id]);
  assert.equal(moves.rows[0].n, -8);
});

test('count, assign, damaged, and a minus correction', async () => {
  const id = await item(10);
  await adjust({ itemId: id, locationId: 'waunakee', reason: 'assigned', qty: 4 });
  assert.deepEqual(await count(id), { total: 10, schools: { waunakee: 4 } }, 'placing pieces does not add any');
  await assert.rejects(adjust({ itemId: id, locationId: 'waunakee', reason: 'assigned', qty: 7 }), code('stock_short'));
  await adjust({ itemId: id, locationId: 'waunakee', reason: 'count', counted: 2 });
  assert.deepEqual(await count(id), { total: 8, schools: { waunakee: 2 } });
  await adjust({ itemId: id, locationId: 'waunakee', reason: 'count', counted: 9 });
  assert.deepEqual(await count(id), { total: 9, schools: { waunakee: 9 } }, 'six were not at a school yet, one is new');
  await adjust({ itemId: id, locationId: 'waunakee', reason: 'damaged', qty: 1 });
  await adjust({ itemId: id, locationId: 'waunakee', reason: 'adjust', delta: -3 });
  assert.deepEqual(await count(id), { total: 5, schools: { waunakee: 5 } });
  await adjust({ itemId: id, locationId: 'waunakee', reason: 'count', counted: 0 });
  assert.deepEqual(await count(id), { total: 0, schools: { waunakee: 0 } });
  await assert.rejects(adjust({ itemId: id, locationId: 'waunakee', reason: 'count', counted: '' }), code('bad_qty'));
  const fresh = await item(null);
  await adjust({ itemId: fresh, locationId: 'waunakee', reason: 'count', counted: 6 });
  assert.deepEqual(await count(fresh), { total: 6, schools: { waunakee: 6 } });
});

test('a total below what the schools have is raised before stock moves', async () => {
  // Earlier code could leave the company total under the sum of its schools.
  const low = () => item(5, { verona: 10 });
  const verona = staff('verona');
  const counted = await low();
  await adjust({ itemId: counted, locationId: 'verona', reason: 'count', counted: 0 }, verona);
  assert.deepEqual(await count(counted), { total: 0, schools: { verona: 0 } });
  const recount = await low();
  await adjust({ itemId: recount, locationId: 'verona', reason: 'count', counted: 9 }, verona);
  assert.deepEqual(await count(recount), { total: 9, schools: { verona: 9 } });
  const same = await low();
  await adjust({ itemId: same, locationId: 'verona', reason: 'count', counted: 10 }, verona);
  assert.deepEqual(await count(same), { total: 10, schools: { verona: 10 } }, 'a count that agrees with the shelf fixes the total too');
  const damaged = await low();
  await adjust({ itemId: damaged, locationId: 'verona', reason: 'damaged', qty: 8 }, verona);
  assert.deepEqual(await count(damaged), { total: 2, schools: { verona: 2 } });
  const sold = await low();
  const sale = { saleKey: 'pos-healed-0001', locationId: 'verona', method: 'cash', buyerName: 'Guest', lines: [{ itemId: sold, name: 'Tee', variant: '', qty: 8 }] };
  const done = await call('POST', '/v1/pro-shop/sales/stock', admin, { action: 'finish', ...sale });
  assert.deepEqual([done.body.done, done.body.queued.length], [true, 0]);
  assert.deepEqual(await count(sold), { total: 2, schools: { verona: 2 } });
});

test('added pieces land at the school staff chose, and taken ones come from the unplaced pieces', async () => {
  const id = await item(10);
  await adjust({ itemId: id, locationId: 'waunakee', reason: 'adjust', delta: 5 });
  assert.deepEqual(await count(id), { total: 15, schools: { waunakee: 5 } });
  await adjust({ itemId: id, locationId: 'verona', reason: 'adjust', delta: -4 }, staff('verona'));
  assert.deepEqual(await count(id), { total: 11, schools: { waunakee: 5 } });
  await assert.rejects(adjust({ itemId: id, locationId: 'verona', reason: 'adjust', delta: -7 }, staff('verona')), code('stock_short'));
});

test('staff change stock at their own schools only', async () => {
  const id = await item(6, { waunakee: 3, verona: 3 });
  await assert.rejects(adjust({ itemId: id, locationId: 'verona', reason: 'damaged', qty: 1 }), code('forbidden'));
  await assert.rejects(adjust({ itemId: id, locationId: 'waunakee', toLocationId: 'verona', reason: 'transfer', qty: 1 }), code('forbidden'));
  await assert.rejects(adjust({ itemId: id, locationId: 'waunakee', reason: 'damaged', qty: 1 }, parent), code('forbidden'));
  assert.deepEqual(await count(id), { total: 6, schools: { verona: 3, waunakee: 3 } });
  await adjust({ itemId: id, locationId: 'waunakee', toLocationId: 'verona', reason: 'transfer', qty: 1 }, staff('waunakee', 'verona'));
  await adjust({ itemId: id, locationId: 'verona', reason: 'damaged', qty: 1 }, admin);
  assert.deepEqual(await count(id), { total: 5, schools: { verona: 3, waunakee: 2 } });
  assert.deepEqual((await call('GET', '/v1/shop/inventory', desk)).body.schools, ['waunakee']);
});

test('an order is saved once, read back, and hidden from other schools', async () => {
  const key = 'order-11111111';
  const body = { locationId: 'waunakee', buyerName: 'Avery Sample', itemName: 'Camp shirt', variant: 'YM', requestKey: key };
  const [a, b] = await Promise.all([call('POST', '/v1/pro-shop/desk', desk, body), call('POST', '/v1/pro-shop/desk', desk, body)]);
  assert.equal(a.body.line.id, b.body.line.id);
  assert.equal(a.body.line.soldOn, chicagoToday());
  const mine = (await call('GET', '/v1/pro-shop/desk', desk)).body;
  assert.equal(mine.lines.filter((line: any) => line.id === a.body.line.id).length, 1);
  const other = (await call('GET', '/v1/pro-shop/desk', staff('verona'))).body;
  assert.equal(other.lines.length, 0);
  assert.equal(other.counts.open, 0, 'counts do not leak another school');
  await assert.rejects(call('GET', '/v1/pro-shop/desk?locationId=waunakee', staff('verona')), code('forbidden'));
  await assert.rejects(call('POST', '/v1/pro-shop/desk', staff('verona'), { ...body, requestKey: 'order-22222222' }), code('forbidden'));
  await assert.rejects(call('POST', '/v1/pro-shop/desk/status', staff('verona'), { ids: [a.body.line.id], status: 'canceled' }), code('not_found'));
  await assert.rejects(call('GET', '/v1/pro-shop/desk', parent), code('forbidden'));
  await assert.rejects(call('POST', '/v1/pro-shop/desk', desk, { ...body, requestKey: 'sale:pos-00000000:0' }), code('bad_key'));
});

test('received adds once, picked up removes once, and undo puts it back', async () => {
  const id = await item(1, { waunakee: 1 });
  const line = (await call('POST', '/v1/pro-shop/desk', desk, { locationId: 'waunakee', buyerName: 'Riley Sample', itemName: 'Tee', itemId: id, qty: 2, soldOn: '2026-12-01' })).body.line;
  assert.equal(line.soldOn, '2026-12-01');
  const to = (status: string) => call('POST', '/v1/pro-shop/desk/status', desk, { ids: [line.id], status });
  const undo = () => call('POST', '/v1/pro-shop/desk/status', desk, { ids: [line.id], undo: true });
  await Promise.all([to('received'), to('received'), to('received')]);
  assert.equal((await count(id)).total, 3);
  await to('ready_for_pickup');
  await to('received');
  assert.equal((await count(id)).total, 3, 'going back to Received does not add again');
  await Promise.all([to('picked_up'), to('picked_up')]);
  assert.equal((await count(id)).total, 1);
  await undo();
  assert.equal((await count(id)).total, 3);
  // Someone sold the pieces in the meantime. The family still gets their order.
  await adjust({ itemId: id, locationId: 'waunakee', reason: 'sold', qty: 2 });
  const short = await to('picked_up');
  assert.equal(short.body.lines[0].status, 'picked_up');
  assert.deepEqual(short.body.short, [{ itemName: 'Tee', qty: 1 }]);
  assert.deepEqual(await count(id), { total: 0, schools: { waunakee: 0 } });
  await undo();
  assert.equal((await count(id)).total, 1, 'undo returns only what was taken');
  await to('canceled');
  assert.equal((await count(id)).total, 1);
  assert.equal((await undo()).body.lines[0].status, 'received');
  await undo();
  assert.equal((await count(id)).total, 0, 'undoing Received takes its pieces back off, as far as the shelf allows');
  const fresh = (await call('POST', '/v1/pro-shop/desk', desk, { locationId: 'waunakee', buyerName: 'Riley Sample', itemName: 'Patch' })).body.line;
  await assert.rejects(call('POST', '/v1/pro-shop/desk/status', desk, { ids: [fresh.id], undo: true }), code('nothing_to_undo'));
});

test('an item nobody counts stays uncounted through an order', async () => {
  const id = await item(null);
  const line = (await call('POST', '/v1/pro-shop/desk', desk, { locationId: 'waunakee', buyerName: 'Guest', itemName: 'Print shirt', itemId: id })).body.line;
  for (const status of ['received', 'picked_up']) await call('POST', '/v1/pro-shop/desk/status', desk, { ids: [line.id], status });
  assert.deepEqual(await count(id), { total: null, schools: {} });
});

test('finishing a sale takes stock once and queues what the shelf did not have', async () => {
  const id = await item(3, { waunakee: 3 }, { category: 'Uniforms' });
  const gift = await item(null);
  const sale = {
    saleKey: 'pos-finish-0001', locationId: 'waunakee', method: 'cash', buyerName: 'Riley Sample',
    lines: [{ itemId: id, name: 'Dobok', variant: 'YM', qty: 2 }, { itemId: id, name: 'Dobok', variant: 'YL', qty: 2 }, { itemId: gift, name: 'Gift card', qty: 1 }],
  };
  const send = (action: string, over: Record<string, unknown> = {}, actor = admin) => call('POST', '/v1/pro-shop/sales/stock', actor, { action, ...sale, ...over });
  await send('start');
  assert.equal((await count(id)).total, 3, 'starting a sale moves nothing');
  await assert.rejects(send('finish', { lines: undefined }, staff('verona')), code('not_found'));
  const done = await Promise.all([send('finish'), send('finish'), send('finish')]);
  assert.equal(done.filter(res => res.body.already === false).length, 1);
  assert.deepEqual(await count(id), { total: 0, schools: { waunakee: 0 } });
  assert.deepEqual(await count(gift), { total: null, schools: {} });
  const queued = (await call('GET', '/v1/pro-shop/desk?status=open', desk)).body.lines.filter((line: any) => line.itemId === id);
  assert.deepEqual(queued.map((line: any) => [line.variant, line.qty, line.kind, line.fromSale, line.buyerName]), [['YL', 1, 'uniform', true, 'Riley Sample']]);
  await assert.rejects(send('start', { saleKey: 'pos-finish-0002' }, staff('verona')), code('forbidden'));
  await assert.rejects(send('start', { saleKey: 'pos-finish-0002' }, parent), code('forbidden'));
  await assert.rejects(send('start', { saleKey: 'pos-finish-0002', lines: [{ itemId: id, qty: 0 }] }), code('bad_qty'));
});

test('a paid sale that never finished is listed until staff settle it', async () => {
  const id = await item(5, { waunakee: 5 });
  const start = (saleKey: string, method: string) => call('POST', '/v1/pro-shop/sales/stock', method === 'cash' ? admin : desk, {
    action: 'start', saleKey, method, locationId: 'waunakee', buyerName: 'Avery Sample', lines: [{ itemId: id, name: 'Tee', variant: '', qty: 1 }],
  });
  for (const [key, method] of [['pos-open-cash1', 'cash'], ['pos-open-card1', 'card'], ['pos-open-card2', 'card'], ['pos-open-drop1', 'cash']]) await start(key, method);
  await pool.query(
    `insert into billing_gateway_claims (idempotency_key, kind, location_id, amount_cents, invoice_number, status)
     values ('pos-open-card1', 'charge', 'waunakee', 2110, 'posopen1', 'approved'), ('pos-open-card2', 'charge', 'waunakee', 2110, 'posopen2', 'declined')`,
  );
  const list = async (actor: Actor) => (await call('GET', '/v1/pro-shop/sales/unfinished', actor)).body.sales.map((row: any) => row.saleKey).sort();
  assert.deepEqual(await list(desk), [], 'a sale still being rung up is not listed');
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '5 minutes' where status = 'open'`);
  assert.deepEqual(await list(desk), ['pos-open-card1', 'pos-open-cash1', 'pos-open-drop1'], 'a declined card is not a sale');
  assert.deepEqual(await list(staff('verona')), []);
  await call('POST', '/v1/pro-shop/sales/stock', desk, { action: 'finish', saleKey: 'pos-open-card1' });
  await call('POST', '/v1/pro-shop/sales/stock', desk, { action: 'drop', saleKey: 'pos-open-drop1' });
  await assert.rejects(call('POST', '/v1/pro-shop/sales/stock', desk, { action: 'finish', saleKey: 'pos-open-drop1' }), code('sale_removed'));
  assert.deepEqual(await list(desk), ['pos-open-cash1']);
  assert.equal((await count(id)).total, 4);
});

test('a card that may have been charged is listed with what to look for', async () => {
  const id = await item(5, { waunakee: 5 });
  const keys = ['pending', 'unsure', 'refused', 'noclaim', 'paid', 'freeone'].map(name => 'pos-claim-' + name);
  for (const saleKey of keys) {
    await call('POST', '/v1/pro-shop/sales/stock', desk, {
      action: 'start', saleKey, method: saleKey.endsWith('freeone') ? 'none' : 'card', locationId: 'waunakee', buyerName: 'Claim Sample', lines: [{ itemId: id, name: 'Tee', variant: '', qty: 1 }],
    });
  }
  const claim = (name: string, status: string, reason: string | null) => pool.query(
    `insert into billing_gateway_claims (idempotency_key, kind, location_id, amount_cents, invoice_number, status, staff_reason)
     values ($1, 'charge', 'waunakee', 2110, $2, $3, $4)`, ['pos-claim-' + name, 'pos' + name, status, reason]);
  await claim('pending', 'pending', null);
  await claim('unsure', 'declined', 'unconfirmed');
  await claim('refused', 'declined', 'retry_exhausted');
  await claim('paid', 'approved', null);
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '1 hour' where buyer_name = 'Claim Sample'`);
  const list = async () => (await call('GET', '/v1/pro-shop/sales/unfinished', desk)).body.sales.filter((row: any) => row.buyerName === 'Claim Sample')
    .map((row: any) => [row.saleKey, row.checkInvoice]).sort();
  assert.deepEqual(await list(), [['pos-claim-freeone', null], ['pos-claim-paid', null], ['pos-claim-pending', 'pospending'], ['pos-claim-unsure', 'posunsure']]);
  await call('POST', '/v1/pro-shop/sales/stock', desk, { action: 'finish', saleKey: 'pos-claim-unsure' });
  await call('POST', '/v1/pro-shop/sales/stock', desk, { action: 'drop', saleKey: 'pos-claim-pending' });
  assert.deepEqual(await list(), [['pos-claim-freeone', null], ['pos-claim-paid', null]]);
  assert.equal((await count(id)).total, 4);
});

test('an item edit saves with charging on, keeps stock and sizes, and returns real counts', async () => {
  const id = await item(7, { waunakee: 7 }, { variants: [{ label: 'YM', size: 'YM' }, { label: 'YL', size: 'YL' }] });
  const res = await call('POST', '/v1/shop/inventory', desk, { id, name: 'Renamed Tee', brand: 'lvlup', priceCents: 2500, stockQty: 99 });
  assert.equal(res.body.item.stockQty, 7);
  assert.deepEqual(res.body.item.locations, [{ locationId: 'waunakee', qty: 7 }]);
  assert.equal(res.body.item.variants.length, 2);
  assert.deepEqual(await count(id), { total: 7, schools: { waunakee: 7 } });
  await assert.rejects(call('POST', '/v1/shop/inventory', desk, { id, name: 'X', priceCents: 1, category: 'c'.repeat(41) }), /40 characters/);
  await assert.rejects(call('POST', '/v1/shop/inventory', parent, { id, name: 'X', priceCents: 1 }), code('forbidden'));
});

test('a made-up SKU that is taken gets a number, and a typed one is refused', async () => {
  const add = (sku?: string) => call('POST', '/v1/shop/inventory', desk, { name: 'Foam Shield', brand: 'lvlup', category: 'Gear', priceCents: 900, sku });
  assert.equal((await add()).body.item.sku, 'foam-shield');
  assert.equal((await add()).body.item.sku, 'foam-shield-2');
  await assert.rejects(add('Foam Shield'), code('sku_taken'));
});

test('a product saves all its sizes at once, or none of them', async () => {
  const shared = { name: 'Rash Guard', brand: 'lvlup', category: 'Apparel', priceCents: 3000 };
  const sizes = [{ label: 'YM', size: 'YM' }, { label: 'Red, YL', color: 'Red', size: 'YL' }, { label: 'AS', size: 'AS', priceCents: 3500 }];
  const made = (await call('POST', '/v1/shop/inventory/group', desk, { shared, sizes })).body.items;
  assert.deepEqual(made.map((row: any) => [row.name, row.variants[0].label, row.priceCents]), [['Rash Guard', 'YM', 3000], ['Rash Guard', 'Red, YL', 3000], ['Rash Guard', 'AS', 3500]]);
  assert.equal(made[1].variants[0].colorName, 'Red');
  const ids = made.map((row: any) => row.id);
  await adjust({ itemId: ids[0], locationId: 'waunakee', reason: 'received', qty: 4 });
  const edited = (await call('POST', '/v1/shop/inventory/group', desk, { ids, shared: { name: 'LVLUP Rash Guard', category: 'Uniforms' }, sizes: [{ label: 'AM', size: 'AM', priceCents: 3200 }] })).body.items;
  assert.equal(edited.length, 4);
  assert.ok(edited.every((row: any) => row.name === 'LVLUP Rash Guard' && row.category === 'Uniforms'));
  assert.equal(edited.find((row: any) => row.id === ids[0]).stockQty, 4);
  assert.equal(edited.find((row: any) => row.id === ids[2]).priceCents, 3500, 'a price set on one size stays');
  const am = edited.find((row: any) => row.variants[0].label === 'AM');
  assert.deepEqual([am.priceCents, am.stockQty], [3200, 0]);
  await assert.rejects(call('POST', '/v1/shop/inventory/group', desk, { ids, shared: {}, sizes: [{ label: 'A3XL' }] }), code('price_needed'));
  const before = (await pool.query(`select count(*)::int as n from pro_shop_items`)).rows[0].n;
  await assert.rejects(call('POST', '/v1/shop/inventory/group', desk, { ids, shared: { name: 'Half Saved' }, sizes: [{ label: 'AL', priceCents: 3000 }, { label: 'x'.repeat(41), priceCents: 3000 }] }), code('bad_variants'));
  assert.equal((await pool.query(`select count(*)::int as n from pro_shop_items`)).rows[0].n, before);
  assert.equal((await pool.query(`select count(*)::int as n from pro_shop_items where name = 'Half Saved'`)).rows[0].n, 0);
  await assert.rejects(call('POST', '/v1/shop/inventory/group', parent, { ids, shared: { name: 'X' } }), code('forbidden'));
});

test('a new size starts at none, so a sale before the first count goes on Orders. Gift cards are not counted', async () => {
  const shared = { name: 'Focus Mitt', brand: 'lvlup', category: 'Gear', priceCents: 3000 };
  const mitt = (await call('POST', '/v1/shop/inventory/group', desk, { shared, sizes: [{ label: 'S' }] })).body.items[0];
  const sold = await call('POST', '/v1/pro-shop/sales/stock', admin, {
    action: 'finish', saleKey: 'pos-newsize-0001', locationId: 'waunakee', method: 'cash', buyerName: 'Guest', lines: [{ itemId: mitt.id, name: 'Focus Mitt', variant: 'S', qty: 3 }],
  });
  assert.deepEqual(sold.body.queued.map((line: any) => line.qty), [3]);
  const card = (await call('POST', '/v1/shop/inventory/group', desk, { shared: { ...shared, name: 'Gift Card', category: 'Gift Cards' }, sizes: [{ label: '$25' }] })).body.items[0];
  assert.equal(card.stockQty, null);
});

test('sale dates come back as calendar days', async () => {
  await pool.query(
    `insert into imported_pro_shop_sales (sold_on, location_id, sku, item_name, qty, amount_cents, status, gymdesk_ref)
     values ('2026-11-30', 'waunakee', 'tee', 'Tee', 1, 2000, 'paid', 'ref-1')`,
  );
  const sales = (await call('GET', '/v1/pro-shop/sales', desk)).body.sales;
  assert.equal(sales[0].soldOn, '2026-11-30');
});

test('marking an older order line backordered works after the price changed, and a family cannot place an order staff never see', async () => {
  const id = await item(5);
  const family = (await pool.query(`insert into families (display_name) values ('Sample home') returning id`)).rows[0].id;
  const member = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Riley', 'Sample', 'active') returning id`, [family])).rows[0].id;
  const sku = (await pool.query(`select sku from pro_shop_items where id = $1`, [id])).rows[0].sku;
  const body = { memberId: member, fulfillmentMethod: 'studio_pickup', pickupLocationId: 'waunakee', lines: [{ sku, qty: 1 }] };
  await assert.rejects(call('POST', '/v1/pro-shop/orders', { ...parent, familyIds: [family] }, body), code('ask_front_desk'));
  const order = (await call('POST', '/v1/pro-shop/orders', desk, body)).body;
  await pool.query(`update pro_shop_items set price_cents = 2600 where id = $1`, [id]);
  const held = await call('PATCH', `/v1/pro-shop/orders/${order.id}/lines/${order.lines[0].id}/backorder`, desk, { backordered: true });
  assert.equal(held.body.fulfillmentStatus, 'backorder');
  await assert.rejects(pool.query(`update pro_shop_order_lines set unit_price_cents = 1, line_cents = 1 where order_id = $1`, [order.id]), /pro_shop_price_mismatch/);
});
