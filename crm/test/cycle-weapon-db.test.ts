/**
 * The weapon of the cycle in the family shop's catalog answer (GET /v1/shop/catalog), and
 * migration 273 with its undo. A real local database. No network, nothing is charged.
 */
import { after, afterEach, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import { createApp } from '../src/server.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const DATABASE = 'crm_cycle_weapon_test';
process.env.CRM_TOKEN_SECRET = 'dev-only-secret';
process.env.AUTHORIZENET_MODE = 'sandbox';
process.env.BILLING_CHARGES_ENABLED = '0';

const KAMAS = 'Weapons - Ssahng Nat (Kama/Sickle)';
const BO = 'Weapons - Jahng Bong (Bo Staff)';
const sql = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
const UP = sql('273_cycle_weapon.sql');
const UNDO = sql('undo/273_cycle_weapon.sql');
/** Every field the answer had before the weapon was added, in its order. */
const BEFORE = ['categories', 'groups', 'itemCount', 'shippingCents', 'charges', 'preview'];

let pool: pg.Pool;
let base = '';
let close: () => Promise<void>;

/** The catalog as a family's app asks for it, on a day in Chicago (noon). No sign-in. */
async function catalog(day?: string) {
  if (day) mock.timers.enable({ apis: ['Date'], now: new Date(`${day}T18:00:00Z`) });
  try {
    const res = await fetch(base + '/v1/shop/catalog');
    return { status: res.status, body: await res.json() as Record<string, any> };
  } finally {
    if (day) mock.timers.reset();
  }
}
const weapons = async () => (await pool.query(`select start_on::text as start_on, shop_weapon_category as weapon from curriculum_cycles where shop_weapon_category is not null order by start_on`)).rows;
const hasColumn = async () => (await pool.query(`select 1 from information_schema.columns where table_name = 'curriculum_cycles' and column_name = 'shop_weapon_category'`)).rowCount === 1;
const without = (body: Record<string, any>) => { const { cycleWeapon: _weapon, ...rest } = body; return rest; };

before(async () => {
  bootstrapDatabase(DATABASE);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DATABASE}` });
  await migrate(pool);
  grantCrmApp();
  await pool.query(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, stock_qty, active, sort_order) values
       ('kama-foam-s', 'Foam Kamas', 'lvlup', $1, 'A pair for class.', 2500, '{studio_pickup}', '["Small"]', 4, true, 10),
       ('kama-foam-l', 'Foam Kamas', 'lvlup', $1, 'A pair for class.', 2500, '{studio_pickup}', '["Large"]', 0, true, 11),
       ('kama-wood', 'Wood Kamas', 'lvlup', $1, 'A pair for black belts.', 4500, '{studio_pickup}', '[]', null, true, 12),
       ('kama-old', 'Old Kamas', 'lvlup', 'Weapons', 'Not sold now.', 1000, '{studio_pickup}', '[]', null, false, 13),
       ('bo-oak-5', 'Oak Bo Staff', 'lvlup', $2, 'Five feet.', 3500, '{studio_pickup}', '["5 ft"]', 3, true, 20),
       ('tee-black', 'Team Shirt', 'lvlup', 'Apparel - Shirts & Jerseys', 'Black.', 2000, '{studio_pickup,ship_to_home}', '["YM","AL"]', null, true, 30),
       ('camp-fee', 'Camp fee', 'lvlup', 'x-Events', 'Staff only.', 9900, '{studio_pickup}', '[]', null, true, 40)`,
    [KAMAS, BO],
  );
  const app = createApp(pool);
  const server = createServer((req, res) => { void app.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  base = 'http://127.0.0.1:' + (typeof addr === 'object' && addr ? addr.port : 0);
  close = () => new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
});

afterEach(() => mock.timers.reset());

after(async () => {
  if (close) await close();
  if (pool) await pool.end();
});

test('migration 273 names the kamas on the cycle of January 2, 2027 and on no other, twice over', async () => {
  // migrate() ran it once already.
  assert.deepEqual(await weapons(), [{ start_on: '2027-01-02', weapon: KAMAS }]);
  await pool.query(UP);
  await pool.query(UP);
  assert.deepEqual(await weapons(), [{ start_on: '2027-01-02', weapon: KAMAS }]);
  assert.equal((await pool.query(`select count(*)::int as n from curriculum_cycles`)).rows[0].n, 11);
  // A weapon changed by hand stays changed when the file runs again.
  await pool.query(`update curriculum_cycles set shop_weapon_category = $1 where start_on = '2027-01-02'`, [BO]);
  await pool.query(UP);
  assert.deepEqual(await weapons(), [{ start_on: '2027-01-02', weapon: BO }]);
  await pool.query(`update curriculum_cycles set shop_weapon_category = $1 where start_on = '2027-01-02'`, [KAMAS]);
  // Spaces around the words, or no words, are not saved.
  for (const bad of ['', '  ', ` ${KAMAS}`, `${KAMAS} `, 'x'.repeat(81)]) {
    await assert.rejects(pool.query(`update curriculum_cycles set shop_weapon_category = $1 where start_on = '2027-03-15'`, [bad]), /curriculum_cycles_shop_weapon_chk/, JSON.stringify(bad));
  }
  // The table stays closed to every role but its owner: no grant, no row rule.
  assert.equal((await pool.query(`select count(*)::int as n from pg_policies where tablename = 'curriculum_cycles'`)).rows[0].n, 0);
  assert.equal((await pool.query(`select has_table_privilege('crm_app', 'curriculum_cycles', 'select') as ok`)).rows[0].ok, false);
});

test('the catalog names the weapon by the day, and every field it had before is the same', async () => {
  assert.deepEqual((await catalog('2026-12-18')).body.cycleWeapon, null);
  const shown = await catalog('2026-12-19');
  assert.equal(shown.status, 200);
  assert.deepEqual(shown.body.cycleWeapon, { category: KAMAS, startsOn: '2027-01-02' });
  assert.deepEqual(Object.keys(shown.body), [...BEFORE, 'cycleWeapon']);
  for (const day of ['2027-01-01', '2027-01-02', '2027-03-13', '2027-03-14']) {
    assert.deepEqual((await catalog(day)).body.cycleWeapon, { category: KAMAS, startsOn: '2027-01-02' }, day);
  }
  const none = await catalog('2027-03-15');
  assert.equal(none.body.cycleWeapon, null);
  assert.deepEqual(Object.keys(none.body), [...BEFORE, 'cycleWeapon']);
  // With a weapon or with none, the rest of the answer is the same, item for item.
  assert.deepEqual(without(shown.body), without(none.body));
  // And it is what the shop sent before: the kamas and the staff under their own category, in the
  // order of the shop, the staff-only item and the item that is off left out.
  const groups = Object.fromEntries(shown.body.groups.map((group: any) => [group.category, group.items.map((item: any) => item.sku)]));
  assert.deepEqual(groups, { [KAMAS]: ['kama-foam-s', 'kama-foam-l', 'kama-wood'], [BO]: ['bo-oak-5'], 'Apparel - Shirts & Jerseys': ['tee-black'] });
  assert.equal(shown.body.itemCount, 5);
  assert.equal(shown.body.charges, false);
  assert.equal(shown.body.preview, true);
  assert.ok([KAMAS, BO, 'Apparel - Shirts & Jerseys'].every(name => shown.body.categories.includes(name)));
  const small = shown.body.groups.find((group: any) => group.category === KAMAS).items[0];
  assert.deepEqual(Object.keys(small), ['id', 'sku', 'name', 'brand', 'category', 'description', 'priceCents', 'photoUrl', 'fulfillmentModes', 'pickup', 'shipToHome', 'variants', 'productGroup', 'stockStatus', 'available']);
  assert.deepEqual({ ...small, id: '' }, {
    id: '', sku: 'kama-foam-s', name: 'Foam Kamas', brand: 'lvlup', category: KAMAS, description: 'A pair for class.', priceCents: 2500, photoUrl: null,
    fulfillmentModes: ['studio_pickup'], pickup: true, shipToHome: false, variants: ['Small'], productGroup: null, stockStatus: 'low', available: true,
  });
});

test('a category no item has is still sent, and the app decides', async () => {
  await pool.query(`update curriculum_cycles set shop_weapon_category = 'Weapons - Not In The Shop' where start_on = '2027-03-15'`);
  try {
    const answer = await catalog('2027-04-01');
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.cycleWeapon, { category: 'Weapons - Not In The Shop', startsOn: '2027-03-15' });
    assert.equal(answer.body.categories.includes('Weapons - Not In The Shop'), false);
    // It also takes over from the kamas 14 days before its cycle starts.
    assert.deepEqual((await catalog('2027-02-28')).body.cycleWeapon, { category: KAMAS, startsOn: '2027-01-02' });
    assert.deepEqual((await catalog('2027-03-01')).body.cycleWeapon, { category: 'Weapons - Not In The Shop', startsOn: '2027-03-15' });
  } finally {
    await pool.query(`update curriculum_cycles set shop_weapon_category = null where start_on = '2027-03-15'`);
  }
});

test('a read that is stuck does not hold the catalog: the items come, with no weapon', async () => {
  const held = await pool.connect();
  try {
    // What a person does while changing the table in an open transaction.
    await held.query('begin');
    await held.query('lock table curriculum_cycles in access exclusive mode');
    const began = Date.now();
    const answer = await catalog();
    assert.ok(Date.now() - began < 3000, `took ${Date.now() - began} ms`);
    assert.equal(answer.status, 200);
    assert.equal(answer.body.cycleWeapon, null);
    assert.equal(answer.body.itemCount, 5);
  } finally {
    await held.query('rollback');
    held.release();
  }
  assert.deepEqual((await catalog('2027-01-02')).body.cycleWeapon, { category: KAMAS, startsOn: '2027-01-02' });
});

test('the undo stops for a weapon named by hand, then takes the column away, and the catalog answers as before', async () => {
  const withColumn = await catalog('2027-01-02');
  assert.deepEqual(withColumn.body.cycleWeapon, { category: KAMAS, startsOn: '2027-01-02' });
  await pool.query(`update curriculum_cycles set shop_weapon_category = $1 where start_on = '2027-03-15'`, [BO]);
  await assert.rejects(pool.query(UNDO), /Keep 273\. A cycle has a weapon that was named by hand\./);
  assert.equal(await hasColumn(), true);
  await pool.query(`update curriculum_cycles set shop_weapon_category = null where start_on = '2027-03-15'`);
  await pool.query(UNDO);
  assert.equal(await hasColumn(), false);
  await pool.query(UNDO);
  assert.equal((await pool.query(`select count(*)::int as n from curriculum_cycles`)).rows[0].n, 11);
  try {
    // A database where 273 has not run: the same answer as before, and no error.
    const noColumn = await catalog('2027-01-02');
    assert.equal(noColumn.status, 200);
    assert.equal(noColumn.body.cycleWeapon, null);
    assert.deepEqual(without(noColumn.body), without(withColumn.body));
    // No table at all.
    await pool.query(`alter table curriculum_cycles rename to curriculum_cycles_away`);
    try {
      const noTable = await catalog('2027-01-02');
      assert.equal(noTable.status, 200);
      assert.equal(noTable.body.cycleWeapon, null);
      assert.deepEqual(without(noTable.body), without(withColumn.body));
    } finally {
      await pool.query(`alter table curriculum_cycles_away rename to curriculum_cycles`);
    }
  } finally {
    await pool.query(UP);
  }
  await pool.query(UP);
  assert.deepEqual(await weapons(), [{ start_on: '2027-01-02', weapon: KAMAS }]);
  assert.deepEqual((await catalog('2027-01-02')).body, withColumn.body);
});
