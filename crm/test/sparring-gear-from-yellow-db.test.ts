/**
 * 274: the Pro Shop suggests sparring gear from Yellow Belt, because sparring starts at Camo Belt
 * and the gear has to be ordered before that. Invented people. Nothing is charged.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { migrate } from '../src/migrate.ts';
import { call, clearMoney, closeDesk, desk, MEMBER, openDesk, parent, pool } from './money-desk.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const SEED = read('../migrations/264_shop_custom_and_picks.sql');
const UP = read('../migrations/274_sparring_gear_from_yellow.sql');
const DOWN = read('../migrations/undo/274_sparring_gear_from_yellow.sql');

const OLD = { rank_from: 'songahm.camo_recommended', why: 'From camo belt on, students spar in their own gear.' };
const NEW = { rank_from: 'songahm.yellow', why: 'Sparring starts at Camo Belt. Order now so the gear is ready.' };

const line = async (key = 'sparring-songahm') => (await pool.query(`select rank_from, why from shop_rank_picks where seed_key = $1`, [key])).rows[0];
const whole = async () => (await pool.query(`select seed_key, program, rank_from, rank_to, item, cycles, team, why, sort_order, active, updated_by from shop_rank_picks where seed_key <> 'sparring-songahm' order by seed_key`)).rows;
const flag = (key: string, on: boolean) => pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
/** The list as 264 seeds it, before 274. */
const seeded = async () => { await pool.query('delete from shop_rank_picks'); await pool.query(SEED); };
const belt = async (canonical: string) => {
  await pool.query('delete from member_rank_events'); await pool.query('delete from member_belt_status');
  await pool.query(`insert into member_rank_events (member_id, rank_id, awarded_on, source) select $1, id, '2026-06-01', 'staff' from ranks where canonical_id = $2`, [MEMBER, canonical]);
};
const card = async (key: string) => {
  await pool.query('delete from member_rank_events'); await pool.query('delete from member_belt_status');
  await pool.query(`insert into member_belt_status (member_id, belt_system, verified_rank_key, verified_source) values ($1, 'taekwondo', $2, 'staff')`, [MEMBER, key]);
};
/** What the family is shown for sparring gear, or nothing. */
const gear = async () => {
  const body = (await call(parent, 'GET', '/v1/family/shop-picks')).body;
  const rows = (body.children || []).flatMap((kid: any) => kid.items).filter((row: any) => row.name === 'Sparring Gear Set');
  return rows.map((row: any) => row.why);
};

before(async () => {
  await openDesk('crm_sparring_yellow');
  await pool.query(`insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty) values
    ('sy-gear', 'Sparring Gear Set', 'lvlup', 'Gear', 'x', 29900, array['studio_pickup'], '[]'::jsonb, 1, null)`);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  if ((await pool.query(`select to_regclass('public.shop_rank_picks') as t`)).rows[0].t) await pool.query('delete from shop_rank_picks');
  await pool.query(SEED);
  await pool.query(UP);
  await flag('shop_rank_picks', true);
  for (const table of ['member_rank_events', 'member_belt_status', 'membership_members', 'holds', 'memberships', 'imported_pro_shop_sales']) await pool.query(`delete from ${table}`);
});

test('a new database has the line from Yellow Belt, and the switch is still off', async () => {
  // openDesk() ran every migration in order on an empty database.
  await pool.query('delete from shop_rank_picks');
  await pool.query(`delete from schema_migrations where name in ('264_shop_custom_and_picks.sql', '274_sparring_gear_from_yellow.sql')`);
  await flag('shop_rank_picks', false);
  await migrate(pool);
  assert.deepEqual(await line(), NEW);
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'shop_rank_picks'`)).rows[0].enabled, false, '274 turns nothing on');
  assert.deepEqual((await call(parent, 'GET', '/v1/family/shop-picks')).body, { on: false });
});

test('only the one line moves, and every other line stays as 264 seeded it', async () => {
  await seeded();
  const others = await whole();
  assert.deepEqual(await line(), OLD);
  await pool.query(UP);
  assert.deepEqual(await line(), NEW);
  assert.deepEqual(await whole(), others);
  assert.equal(others.length, 8);
  assert.deepEqual(await line('sparring-tiger-leaders'), { rank_from: 'tiger.white', why: 'Tiger Leaders need their own full set.' });
  const row = (await pool.query(`select rank_to, item, active, updated_by from shop_rank_picks where seed_key = 'sparring-songahm'`)).rows[0];
  assert.deepEqual(row, { rank_to: 'songahm.bb9', item: 'Sparring Gear', active: true, updated_by: null });
  assert.ok(NEW.why.length <= 120);
});

test('a Yellow Belt is shown the gear, an Orange Belt is not, and Camo Belt and up still are', async () => {
  await belt('songahm.orange');
  assert.deepEqual(await gear(), []);
  await belt('songahm.white');
  assert.deepEqual(await gear(), []);
  for (const at of ['songahm.yellow', 'songahm.camo_recommended', 'songahm.camo_decided', 'songahm.green_recommended', 'songahm.bb1']) {
    await belt(at);
    assert.deepEqual(await gear(), [NEW.why], at);
  }
  // The belt saved on the member's own card counts the same way.
  await card('orange');
  assert.deepEqual(await gear(), []);
  await card('yellow');
  assert.deepEqual(await gear(), [NEW.why]);
});

test('before 274 a Yellow Belt was shown no gear', async () => {
  await seeded();
  await belt('songahm.yellow');
  assert.deepEqual(await gear(), []);
  await belt('songahm.camo_recommended');
  assert.deepEqual(await gear(), [OLD.why]);
});

test('a Yellow Belt who has the gear is not asked again', async () => {
  await belt('songahm.yellow');
  assert.deepEqual(await gear(), [NEW.why]);
  await pool.query(`insert into imported_pro_shop_sales (location_id, gymdesk_ref, member_id, sold_on, sku, item_name, qty, amount_cents, status) values ('waunakee', 'sy1', $1, '2026-11-01', '', 'Sparring Gear Set', 1, 29900, 'paid')`, [MEMBER]);
  assert.deepEqual(await gear(), []);
});

test('a second run changes nothing', async () => {
  const first = (await pool.query(`select rank_from, why, updated_at from shop_rank_picks where seed_key = 'sparring-songahm'`)).rows[0];
  await pool.query(UP);
  await pool.query(UP);
  const again = (await pool.query(`select rank_from, why, updated_at from shop_rank_picks where seed_key = 'sparring-songahm'`)).rows[0];
  assert.deepEqual(again, first);
  assert.equal((await pool.query('select 1 from shop_rank_picks')).rowCount, 9);
});

test('a line staff changed is left as they made it', async () => {
  const cases: Array<[string, string]> = [
    ['saved by staff with the same words', `update shop_rank_picks set updated_by = 'desk@example.test' where seed_key = 'sparring-songahm'`],
    ['other words', `update shop_rank_picks set why = 'Ask the front desk about gear.' where seed_key = 'sparring-songahm'`],
    ['another first belt', `update shop_rank_picks set rank_from = 'songahm.green_recommended' where seed_key = 'sparring-songahm'`],
    ['another last belt', `update shop_rank_picks set rank_to = 'songahm.bb5' where seed_key = 'sparring-songahm'`],
    ['another item', `update shop_rank_picks set item = 'Sparring Gear Set' where seed_key = 'sparring-songahm'`],
    // Changed by hand in SQL, or saved by a login with no email: nobody is written down, and it still stays.
    ['turned off, nobody written down', `update shop_rank_picks set active = false where seed_key = 'sparring-songahm'`],
    ['only for a team', `update shop_rank_picks set team = 'adp' where seed_key = 'sparring-songahm'`],
    ['only some cycles', `update shop_rank_picks set cycles = '{2,3}' where seed_key = 'sparring-songahm'`],
    ['from an age', `update shop_rank_picks set min_age = 8 where seed_key = 'sparring-songahm'`],
    ['up to an age', `update shop_rank_picks set max_age = 12 where seed_key = 'sparring-songahm'`],
    ['another place in the list', `update shop_rank_picks set sort_order = 5 where seed_key = 'sparring-songahm'`],
  ];
  for (const [what, change] of cases) {
    await seeded();
    await pool.query(change);
    const made = await line();
    await pool.query(UP);
    assert.deepEqual(await line(), made, what);
  }
  // Turned off on the page: the save writes who did it, so it stays off and where it was.
  await seeded();
  await flag('shop_rank_picks', true);
  const id = (await pool.query(`select id::text as id from shop_rank_picks where seed_key = 'sparring-songahm'`)).rows[0].id;
  const saved = await call(desk, 'POST', '/v1/pro-shop/picks', { id, program: 'songahm', rankFrom: OLD.rank_from, rankTo: 'songahm.bb9', item: 'Sparring Gear', why: OLD.why, cycles: [], team: null, active: false });
  assert.equal(saved.status, 200);
  await pool.query(UP);
  assert.deepEqual(await line(), OLD);
  await belt('songahm.yellow');
  assert.deepEqual(await gear(), []);
});

test('a line staff deleted or never had is not put back', async () => {
  await seeded();
  await pool.query(`delete from shop_rank_picks where seed_key = 'sparring-songahm'`);
  await pool.query(UP);
  assert.equal(await line(), undefined);
  assert.equal((await pool.query('select 1 from shop_rank_picks')).rowCount, 8);
});

test('the undo puts Camo Belt back, twice is fine, and it leaves a changed line alone', async () => {
  await pool.query(DOWN);
  assert.deepEqual(await line(), OLD);
  await pool.query(DOWN);
  assert.deepEqual(await line(), OLD);
  await pool.query(UP);
  assert.deepEqual(await line(), NEW);
  await pool.query(`update shop_rank_picks set updated_by = 'desk@example.test' where seed_key = 'sparring-songahm'`);
  await pool.query(DOWN);
  assert.deepEqual(await line(), NEW, 'staff saved it after 274');
  await pool.query(`update shop_rank_picks set updated_by = null, why = 'Get sized at the front desk.' where seed_key = 'sparring-songahm'`);
  await pool.query(DOWN);
  assert.deepEqual(await line(), { rank_from: NEW.rank_from, why: 'Get sized at the front desk.' });
  // Turned off, or narrowed, by hand after 274: the undo leaves that alone too.
  for (const change of [`active = false`, `team = 'adp'`, `cycles = '{1}'`, `min_age = 8`, `max_age = 12`, `sort_order = 5`]) {
    await seeded();
    await pool.query(UP);
    await pool.query(`update shop_rank_picks set ${change} where seed_key = 'sparring-songahm'`);
    await pool.query(DOWN);
    assert.deepEqual(await line(), NEW, change);
  }
});

test('the words of the line are true and plain: sparring starts at Camo Belt, with the belt names written as the page writes them', () => {
  assert.equal(NEW.why, 'Sparring starts at Camo Belt. Order now so the gear is ready.');
  assert.ok(UP.includes(`why = '${NEW.why}'`) && DOWN.includes(`and why = '${NEW.why}'`), 'the migration and its undo use the same words');
  assert.doesNotMatch(NEW.why, /yellow|[;!–—]| - /i);
});

test('274 does not stand in the way of the undo of 264, and does nothing once the list is gone', async () => {
  await flag('shop_rank_picks', false); await flag('shop_custom_orders', false);
  await pool.query(read('../migrations/undo/264_shop_custom_and_picks.sql'));
  assert.equal((await pool.query(`select to_regclass('public.shop_rank_picks') as t`)).rows[0].t, null);
  await pool.query(UP);
  await pool.query(DOWN);
  assert.equal((await pool.query(`select to_regclass('public.shop_rank_picks') as t`)).rows[0].t, null);
  await pool.query(SEED);
  await pool.query(UP);
  assert.deepEqual(await line(), NEW);
});
