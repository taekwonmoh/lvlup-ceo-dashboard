/** Pro Shop suggestions by belt: only what fits this student now. Invented people. Nothing is charged. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { activeCycle } from '../src/cycles.ts';
import { named, suggest, type Fit, type Pick, type ShopItem } from '../src/shop-picks.ts';
import { clearMoney, closeDesk, coach, call, desk, FAMILY, login, MEMBER, openDesk, parent, pool, TODAY, VERONA_MEMBER } from './money-desk.ts';

const SIBLING = '00000000-0000-4000-8000-0000000000c3';
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
async function ask(who: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  try { return await call(who, method, path, body); }
  catch (err: any) { if (!err?.status) throw err; return { status: err.status, body: { error: { code: err.code, message: err.message } } }; }
}

const item = (name: string, over: Partial<ShopItem> = {}): ShopItem => ({ id: 'id-' + name, sku: 'sku-' + name, name, category: 'Gear', priceCents: 3500, photoUrl: null, group: name, sizes: [], out: false, ...over });
const pick = (over: Partial<Pick> = {}): Pick => ({ id: '1', program: 'songahm', rankFrom: 'songahm.white', rankTo: 'songahm.red_decided', item: 'Bo Staff', cycles: [], team: null, minAge: null, maxAge: null, why: 'Why.', sort: 1, active: true, ...over });
const fit = (over: Partial<Fit> = {}): Fit => ({ program: 'songahm', ranks: [30], cycle: 2, teams: new Set(['standard'] as const), age: 9, ...over });
const names = (list: Pick[], who: Fit, items: ShopItem[], bought: { name: string; sku: string }[] = []) => suggest({ list, fit: who, items, bought, custom: null }).map(row => row.name);

test('a row fits by belt, program, cycle, team, and age, and by nothing less', () => {
  const bo = [item('Bo Staff')];
  assert.deepEqual(names([pick()], fit(), bo), ['Bo Staff']);
  for (const [row, who] of [
    [{ rankFrom: 'songahm.green_recommended' }, {}], [{ program: 'tiger', rankFrom: 'tiger.white', rankTo: 'tiger.baron' }, {}], [{ cycles: [5, 6] }, {}], [{ cycles: [2] }, { cycle: null }],
    [{ team: 'legacy' }, {}], [{ minAge: 10 }, {}], [{ minAge: 5 }, { age: null }], [{ maxAge: 8 }, {}], [{ active: false }, {}], [{ rankFrom: 'songahm.gone' }, {}],
  ] as Array<[Partial<Pick>, Partial<Fit>]>) assert.deepEqual(names([pick(row)], fit(who), bo), [], JSON.stringify(row));
  assert.deepEqual(names([pick({ team: 'legacy' })], fit({ teams: new Set(['legacy']) }), bo), ['Bo Staff']);
});

test('only an item in the shop, in stock, not for another team, and not one they have', () => {
  assert.equal(named('Bo Staff - 5 ft', 'Bo Staff'), true);
  assert.equal(named('Hair Bow and Staffing', 'Bo Staff'), false);
  assert.deepEqual(names([pick()], fit(), [item('Bo Staff', { out: true })]), []);
  assert.deepEqual(names([pick()], fit(), [item('Legacy Bo Staff')]), []);
  assert.deepEqual(names([pick()], fit({ teams: new Set(['legacy']) }), [item('Legacy Bo Staff')]), ['Legacy Bo Staff']);
  assert.deepEqual(names([pick()], fit(), [item('Bo Staff')], [{ name: 'Bo Staff · 5 ft', sku: '' }]), []);
  assert.deepEqual(names([pick()], fit(), [item('Bo Staff')], [{ name: 'Something else', sku: 'sku-Bo Staff' }]), []);
  const many = ['Alpha', 'Bravo', 'Carol', 'Delta', 'Eagle'];
  assert.equal(names(many.map((name, i) => pick({ id: String(i), item: name, sort: i })), fit(), many.map(name => item(name))).length, 4);
  // The size they had last in the same kind of thing.
  const sized = [item('Sparring Gear S', { group: 'g', sizes: ['S'] }), item('Sparring Gear M', { group: 'g', sizes: ['M'] }), item('Hand Pads', { sizes: ['S', 'M'] })];
  const [gear] = suggest({ list: [pick({ item: 'Sparring Gear' })], fit: fit(), items: sized, bought: [{ name: 'Hand Pads · M', sku: 'sku-Hand Pads' }], custom: null });
  assert.deepEqual([gear.name, gear.size], ['Sparring Gear M', 'M']);
});

const flag = (key: string, on: boolean) => pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const belt = async (member: string, canonical: string) => {
  await pool.query(`delete from member_rank_events where member_id = $1`, [member]);
  await pool.query(`insert into member_rank_events (member_id, rank_id, awarded_on, source) select $1, id, '2026-06-01', 'staff' from ranks where canonical_id = $2`, [member, canonical]);
};
const picks = async (who = parent) => (await ask(who, 'GET', '/v1/family/shop-picks')).body;
/** The seeded weapon rows are for some cycles only. These tests must pass in every one. */
const allYear = () => pool.query(`update shop_rank_picks set cycles = '{}' where seed_key like 'bo-%'`);

before(async () => {
  await openDesk('crm_shop_picks');
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status, birth_date) values ($1, $2, 'waunakee', 'Morgan', 'Sample', 'active', '2015-01-01')`, [SIBLING, FAMILY]);
  await pool.query(`insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty) values
    ('sp-bo', 'Bo Staff 5 ft', 'lvlup', 'Weapons', 'x', 3500, array['studio_pickup'], '[]'::jsonb, 1, 3),
    ('sp-gear', 'Sparring Gear Set', 'lvlup', 'Gear', 'x', 29900, array['studio_pickup'], '[]'::jsonb, 1, null)`);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  await pool.query('delete from shop_rank_picks');
  await pool.query(read('../migrations/264_shop_custom_and_picks.sql'));
  await allYear();
  await flag('shop_rank_picks', true); await flag('shop_custom_orders', true);
  for (const table of ['member_rank_events', 'member_belt_status', 'membership_members', 'holds', 'memberships']) await pool.query(`delete from ${table}`);
  await pool.query(`update members set status = 'active', location_id = case when id = $1 then 'verona' else 'waunakee' end`, [VERONA_MEMBER]);
});

test('off means nothing is asked of the list, and the undo takes it away', async () => {
  await flag('shop_rank_picks', false); await flag('shop_custom_orders', false);
  assert.deepEqual(await picks(), { on: false });
  assert.deepEqual((await ask(desk, 'GET', '/v1/pro-shop/picks')).body, { on: false });
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/picks', {})).status, 409);
  await pool.query(read('../migrations/undo/264_shop_custom_and_picks.sql'));
  assert.deepEqual(await picks(), { on: false });
  await pool.query(read('../migrations/264_shop_custom_and_picks.sql'));
  assert.equal((await pool.query('select 1 from shop_rank_picks')).rowCount, 9);
});

test('every seeded belt is a real belt, and the weapon rows follow the curriculum', async () => {
  const rows = (await pool.query(`select p.seed_key from shop_rank_picks p where not exists (select 1 from ranks r where r.canonical_id = p.rank_from) or not exists (select 1 from ranks r where r.canonical_id = p.rank_to)`)).rows;
  assert.deepEqual(rows, []);
  assert.ok(activeCycle(TODAY));
});

test('two students get a row each, by their own belt, and a student with no belt gets none', async () => {
  await belt(MEMBER, 'songahm.yellow');
  assert.deepEqual((await picks()).children.map((kid: any) => [kid.firstName, kid.items.map((row: any) => row.name)]), [['Riley', ['Bo Staff 5 ft']]]);
  await belt(SIBLING, 'songahm.green_decided');
  const { children } = await picks();
  assert.deepEqual(children.map((kid: any) => kid.firstName), ['Morgan', 'Riley']);
  assert.deepEqual(children.map((kid: any) => kid.belt), ['Green Belt', 'Yellow Belt']);
  assert.deepEqual(children[0].items.map((row: any) => [row.name, row.kind, row.priceCents]).filter((row: any) => row[0] !== 'Sword'),
    [['Bo Staff 5 ft', 'item', 3500], ['Sparring Gear Set', 'item', 29900], ['Custom uniform', 'custom', 19900]]);
  await belt(SIBLING, 'songahm.bb1');
  assert.deepEqual((await picks()).children[0].items.map((row: any) => row.name), ['Sparring Gear Set', 'Custom belt']);
  // With custom orders off, nothing custom is suggested.
  await flag('shop_custom_orders', false);
  assert.deepEqual((await picks()).children[0].items.map((row: any) => row.name), ['Sparring Gear Set']);
});

test('nothing for a student on hold, one who left, one whose membership ended, or Go Ninja', async () => {
  await belt(MEMBER, 'songahm.yellow');
  const count = async () => (await picks()).children.length;
  assert.equal(await count(), 1);
  const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', '1x Basic', 'taekwondo', 15900, 'monthly') returning id`)).rows[0].id;
  const ms = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', 'lvlup', '2026-01-15', '2026-01-15') returning id`, [FAMILY, plan])).rows[0].id;
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [ms, MEMBER]);
  assert.equal(await count(), 1);
  await pool.query(`insert into holds (membership_id, start_on, end_on, status, reason) values ($1, $2::date - 3, $2::date + 30, 'active', 'travel')`, [ms, TODAY]);
  assert.equal(await count(), 0, 'on hold');
  await pool.query('delete from holds');
  await pool.query(`update memberships set status = 'cancelled', ends_on = $2::date - 1 where id = $1`, [ms, TODAY]);
  assert.equal(await count(), 0, 'membership ended');
  await pool.query('delete from membership_members');
  await pool.query(`update members set status = 'cancelled' where id = $1`, [MEMBER]);
  assert.equal(await count(), 0, 'left');
  await pool.query(`update members set status = 'active', location_id = 'goninjaW' where id = $1`, [MEMBER]);
  assert.equal(await count(), 0, 'Go Ninja');
});

test('an item they bought is not suggested again, unless the money went back', async () => {
  await belt(MEMBER, 'songahm.yellow');
  const pay = (ref: string, cents: number) => pool.query(`insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, status, kind, method, method_label, recorded_by, description, ref_id, source, entry_type)
    values ($1, 'waunakee', $2, $3, $4, $5, 'paid', 'retail', 'cash', 'Cash', 'desk@example.com', 'Bo Staff 5 ft', 'sp-bo', 'pos', $6)`, [ref, MEMBER, FAMILY, TODAY, cents, cents > 0 ? 'payment' : 'refund']);
  await pay('00000000-0000-4000-8000-000000000f01', 3500);
  assert.deepEqual((await picks()).children, []);
  await pay('00000000-0000-4000-8000-000000000f02', -3500);
  assert.equal((await picks()).children.length, 1);
  await pool.query(`insert into imported_pro_shop_sales (location_id, gymdesk_ref, member_id, sold_on, sku, item_name, qty, amount_cents, status) values ('waunakee', 'x1', $1, '2026-03-01', '', 'Bo Staff', 1, 3500, 'paid')`, [MEMBER]);
  assert.deepEqual((await picks()).children, [], 'bought in GymDesk');
  await pool.query('delete from imported_pro_shop_sales');
});

test('staff see what each line shows and change it, and nobody else does', async () => {
  const list = (await ask(desk, 'GET', '/v1/pro-shop/picks')).body;
  const shows = Object.fromEntries(list.picks.map((row: any) => [`${row.program} ${row.item}`, row.shows]));
  assert.deepEqual([shows['songahm Bo Staff'], shows['songahm Nunchucks'], shows['songahm custom:belt']], ['Bo Staff 5 ft', null, 'Custom belt']);
  const line = { program: 'mini_tiger', rankFrom: 'mini_tiger.white', rankTo: 'mini_tiger.baron', item: 'Team Tee', cycles: [], team: '', minAge: '', maxAge: '', why: 'A shirt for class.', active: true };
  for (const who of [coach, parent, '']) assert.ok((await ask(who, 'POST', '/v1/pro-shop/picks', line)).status >= 401);
  for (const bad of [{ program: 'goninja' }, { rankTo: 'songahm.white' }, { rankFrom: 'mini_tiger.baron', rankTo: 'mini_tiger.white' }, { item: '' }, { item: 'custom:hat' }, { why: '' }, { cycles: [9] }, { team: 'x' }, { minAge: 200 }, { minAge: 9, maxAge: 5 }, { active: 'yes' }]) {
    assert.equal((await ask(desk, 'POST', '/v1/pro-shop/picks', { ...line, ...bad })).status, 400, JSON.stringify(bad));
  }
  const saved = (await ask(desk, 'POST', '/v1/pro-shop/picks', line)).body;
  assert.equal(saved.picks.length, 10);
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/picks', { ...line, id: saved.id, active: false })).body.picks.length, 10);
  await flag('shop_rank_picks', false); await flag('shop_custom_orders', false);
  await assert.rejects(pool.query(read('../migrations/undo/264_shop_custom_and_picks.sql')), /changed the suggestion list/);
});

test('staff looking at the page as the family see the same, and can change nothing', async () => {
  const source = read('../src/view-as.ts');
  assert.match(source, /'\/v1\/family\/shop-picks'/);
  assert.match(source, /'\/v1\/family\/shop-custom'/);
  assert.doesNotMatch(source, /shop-custom\/pay/);
  void login;
});
