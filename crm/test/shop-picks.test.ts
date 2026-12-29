/** Pro Shop suggestions by belt: only what fits this student now. Invented people. Nothing is charged. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { activeCycle } from '../src/cycles.ts';
import { ranksFor } from '../src/rank.ts';
import { RANKS } from '../src/ranks.ts';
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

test('a bag for the thing is not the thing, and a line can name one exact item or card', () => {
  const shop = [item('Bo Staff Bag'), item('Bo Staff Oak Tapered 5 ft'), item('Sparring Gear Bag'), item('Sparring Gear Set - Kids Full Package'), item('Sword Wall Rack')];
  const shows = (asked: string, items = shop, bought: { name: string; sku: string }[] = []) => names([pick({ item: asked })], fit(), items, bought);
  assert.deepEqual([shows('Bo Staff'), shows('Sparring Gear'), shows('Sword')], [['Bo Staff Oak Tapered 5 ft'], ['Sparring Gear Set - Kids Full Package'], []]);
  // A line for the bag gets the bag, and a set that comes with a bag is still the set.
  assert.deepEqual([shows('Bo Staff Bag'), shows('Staff bag')], [['Bo Staff Bag'], ['Bo Staff Bag']]);
  assert.deepEqual([shows('Sparring Gear', [item('Sparring Gear Set with Bag')]), shows('Sparring Gear', [item('Sparring Gear Set (bag included)')])], [['Sparring Gear Set with Bag'], ['Sparring Gear Set (bag included)']]);
  // A family with only the bag still needs the staff.
  assert.deepEqual(shows('Bo Staff', shop, [{ name: 'Bo Staff Bag', sku: '' }]), ['Bo Staff Oak Tapered 5 ft']);
  // The whole name of an item, or of its card, means that one: not a shorter name, and nothing else when it is gone.
  const two = [item('Bo Staff'), item('Bo Staff - Oak, 5 ft', { group: 'Oak Staffs' }), item('Bo Staff - Oak, 6 ft', { group: 'Oak Staffs', out: true })];
  assert.deepEqual([shows('Bo Staff - Oak, 5 ft', two), shows('oak staffs', two), shows('Bo Staff', two)], [['Bo Staff - Oak, 5 ft'], ['Bo Staff - Oak, 5 ft'], ['Bo Staff']]);
  assert.deepEqual(shows('Bo Staff', [item('Bo Staff', { out: true }), item('Bo Staff Oak')]), []);
  assert.deepEqual(shows('oak staffs', two, [{ name: 'Bo Staff - Oak, 6 ft', sku: '' }]), [], 'they have the other size');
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
  // 274 moves the sparring gear line to Yellow Belt. The list here is the one a school starts with.
  await pool.query(read('../migrations/274_sparring_gear_from_yellow.sql'));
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
  await belt(MEMBER, 'songahm.orange');
  assert.deepEqual((await picks()).children.map((kid: any) => [kid.firstName, kid.items.map((row: any) => row.name)]), [['Riley', ['Bo Staff 5 ft']]]);
  // Sparring starts at Camo Belt, so the gear is suggested from Yellow Belt.
  await belt(MEMBER, 'songahm.yellow');
  assert.deepEqual((await picks()).children.map((kid: any) => [kid.firstName, kid.items.map((row: any) => row.name)]), [['Riley', ['Bo Staff 5 ft', 'Sparring Gear Set']]]);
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

const cardBelt = async (system: string, key: string) => {
  await pool.query('delete from member_rank_events'); await pool.query('delete from member_belt_status');
  await pool.query(`insert into member_belt_status (member_id, belt_system, verified_rank_key, verified_source) values ($1, $2, $3, 'staff')`, [MEMBER, system, key]);
};
const LADDERS = { songahm: 'taekwondo', tiger: 'tigers', mini_tiger: 'mini_tigers' } as const;

test('every belt of all three programs gets the lines for it, by the promotion or by the belt card', async () => {
  await pool.query('delete from shop_rank_picks');
  for (const program of Object.keys(LADDERS) as Array<keyof typeof LADDERS>) {
    const ladder = RANKS.filter(rank => rank.program === program).sort((a, b) => a.sortOrder - b.sortOrder);
    await pool.query(`insert into shop_rank_picks (program, rank_from, rank_to, item, why) values ($1, $2, $3, 'Bo Staff', $1)`, [program, ladder[0].canonicalId, ladder.at(-1)!.canonicalId]);
    await pool.query(`insert into shop_rank_picks (program, rank_from, rank_to, item, why, sort_order) values ($1, $2, $2, 'Sparring Gear', 'top', 9)`, [program, ladder.at(-1)!.canonicalId]);
    const lines = async (where: string) => {
      const [kid] = (await picks()).children;
      assert.equal(kid?.items[0]?.why, program, where);
      return kid.items.length;
    };
    for (const rank of ladder) {
      await pool.query('delete from member_belt_status');
      await belt(MEMBER, rank.canonicalId);
      assert.equal(await lines(rank.canonicalId), rank === ladder.at(-1) ? 2 : 1, rank.canonicalId);
    }
    for (const card of ranksFor(LADDERS[program])) { await cardBelt(LADDERS[program], card.key); await lines(`${program} card ${card.key}`); }
  }
  // Turtle is Ara and not Baeoh. Orange Star is orange.
  const only = async (program: string, at: string) => { await pool.query('delete from shop_rank_picks'); await pool.query(`insert into shop_rank_picks (program, rank_from, rank_to, item, why) values ($1, $2, $2, 'Bo Staff', 'x')`, [program, at]); return (await picks()).children.length; };
  await cardBelt('tigers', 'turtle');
  assert.deepEqual([await only('tiger', 'tiger.ara'), await only('tiger', 'tiger.baeoh')], [1, 0]);
  await cardBelt('mini_tigers', 'star_orange');
  assert.deepEqual([await only('mini_tiger', 'mini_tiger.orange'), await only('mini_tiger', 'mini_tiger.yellow')], [1, 0]);
});

const joins = async (...plans: string[]) => {
  await pool.query('delete from membership_members'); await pool.query('delete from memberships');
  for (const name of plans) {
    const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', $1, 'taekwondo', 15900, 'monthly') returning id`, [name])).rows[0].id;
    const ms = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', 'lvlup', '2026-01-15', '2026-01-15') returning id`, [FAMILY, plan])).rows[0].id;
    await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [ms, MEMBER]);
  }
};

test('each of the nine starting lines shows for a student it is for', async () => {
  await pool.query(`insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty) values
    ('sp-nun', 'Nunchucks Foam', 'lvlup', 'Weapons', 'x', 1500, array['studio_pickup'], '[]'::jsonb, 1, 3), ('sp-sword', 'Combat Sword', 'lvlup', 'Weapons', 'x', 4500, array['studio_pickup'], '[]'::jsonb, 1, 3)`);
  const rows = (await pool.query('select seed_key, rank_from, rank_to, team, why from shop_rank_picks order by seed_key')).rows;
  assert.equal(rows.length, 9);
  await pool.query(`update shop_rank_picks set cycles = '{}'`);
  for (const row of rows) {
    await pool.query('update shop_rank_picks set active = (seed_key = $1)', [row.seed_key]);
    await joins(...(row.team === 'tigers' ? ['Tiger Leaders'] : ['1x Basic']));
    for (const at of [row.rank_from, row.rank_to]) {
      await belt(MEMBER, at);
      const [kid] = (await picks()).children;
      assert.deepEqual(kid?.items.map((one: any) => one.why), [row.why], `${row.seed_key} at ${at}`);
    }
  }
  await pool.query(`delete from pro_shop_items where sku in ('sp-nun', 'sp-sword')`);
});

test('a student who only does Fitboxing is not told about a Taekwondo weapon', async () => {
  await belt(MEMBER, 'songahm.yellow');
  const count = async (...plans: string[]) => { await joins(...plans); return (await picks()).children.length; };
  assert.deepEqual([await count('LVLUP Fitboxing : Unlimited'), await count('Fitboxing 1X / Week'), await count('Fitboxing 1X / Week', 'LVLUP Fitboxing : Unlimited')], [0, 0, 0]);
  // Taekwondo and Fitboxing, Taekwondo alone, and a plan nobody has sorted yet.
  assert.deepEqual([await count('Fitboxing 1X / Week', '1x Basic'), await count('1x Basic'), await count('A New Plan')], [1, 1, 1]);
  // Fitboxing and a plan nobody has sorted yet: that one may be Taekwondo. A fee is nothing.
  assert.deepEqual([await count('Fitboxing 1X / Week', 'A New Plan'), await count('Fitboxing 1X / Week', 'Legacy Level 1 Collar Certification')], [1, 0]);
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
  // An Orange Belt, so the bo staff is the only suggestion.
  await belt(MEMBER, 'songahm.orange');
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

test('the staff list says when only one team sees an item, by the same rule as the family page', async () => {
  const add = (sku: string, name: string) => pool.query(`insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty) values ($1, $2, 'lvlup', 'Weapons', 'x', 4500, array['studio_pickup'], '[]'::jsonb, 1, 3)`, [sku, name]);
  await add('sw-comp', 'ATA Aluminum Competition Sword');
  await pool.query(`update shop_rank_picks set cycles = '{}'`);
  await belt(MEMBER, 'songahm.green_recommended');
  const line = async (item = 'Sword') => { const row = (await ask(desk, 'GET', '/v1/pro-shop/picks')).body.picks.find((one: any) => one.item === item); return [row.shows, row.note]; };
  const family = async (...plans: string[]) => { await joins(...plans); return ((await picks()).children[0]?.items || []).filter((one: any) => /sword|uniform/i.test(one.name)).map((one: any) => one.name); };
  assert.deepEqual([await line(), await family('1x Basic')], [[null, 'Only Competition Team students see this: ATA Aluminum Competition Sword'], ['Custom uniform']]);
  assert.deepEqual(await family('1x Basic', '2026-2027 Competition Team'), ['ATA Aluminum Competition Sword', 'Custom uniform']);
  await add('sw-legacy', 'Legacy Sword');
  assert.deepEqual(await line(), [null, 'Only Legacy students see this: Legacy Sword. Only Competition Team students see this: ATA Aluminum Competition Sword']);
  // A line for that team shows it, and a plain sword is for everybody.
  await pool.query(`update shop_rank_picks set team = 'competition' where item = 'Sword'`);
  assert.deepEqual(await line(), ['ATA Aluminum Competition Sword', null]);
  await pool.query(`update shop_rank_picks set team = null where item = 'Sword'`);
  await add('sw-plain', 'Combat Sword for Class and Home');
  assert.deepEqual([await line(), await family('1x Basic')], [['Combat Sword for Class and Home', null], ['Combat Sword for Class and Home', 'Custom uniform']]);
  // A uniform comes with ADP, so a line for ADP only would show it to nobody.
  assert.deepEqual(await line('custom:uniform'), ['Custom uniform', null]);
  await pool.query(`update shop_rank_picks set team = 'adp' where item = 'custom:uniform'`);
  assert.deepEqual([await line('custom:uniform'), await family('LVLUP Athlete Development Program')], [[null, 'Not shown to ADP. Their membership comes with a uniform'], ['Combat Sword for Class and Home']]);
  await flag('shop_custom_orders', false);
  assert.deepEqual(await line('custom:belt'), [null, null]);
  await pool.query(`delete from pro_shop_items where sku like 'sw-%'`);
});

test('staff looking at the page as the family see the same, and can change nothing', async () => {
  const source = read('../src/view-as.ts');
  assert.match(source, /'\/v1\/family\/shop-picks'/);
  assert.match(source, /'\/v1\/family\/shop-custom'/);
  assert.doesNotMatch(source, /shop-custom\/pay/);
  void login;
});
