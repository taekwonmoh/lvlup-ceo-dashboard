/** The two sides of the CRM: what a login may switch to, and 220 with its undo. Invented logins only. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { Actor } from '../src/auth.ts';
import { readSide, SIDE_LOCATIONS, sideOf, sideSchools, sidesOf } from '../src/brand-side.ts';
import { schoolsOfBrand } from '../src/inbound-match.ts';
import { migrate } from '../src/migrate.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const sql = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
let pool: pg.Pool;
before(async () => {
  bootstrapDatabase('crm_brand_side');
  grantCrmApp();
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/crm_brand_side' });
  await migrate(pool);
  // gn_settings comes with 221. These tests read it with and without.
  await pool.query('drop table if exists gn_settings cascade');
});
after(() => pool.end());

const base = { familyIds: [], memberId: null, canFinance: false, exp: 9_999_999_999 };
const owner: Actor = { ...base, role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true };
const staff = (...locationIds: string[]): Actor => ({ ...base, role: 'staff', email: 'desk@example.test', locationIds });
const parent: Actor = { ...base, role: 'guardian', email: 'parent@example.test', locationIds: ['goninjaW'] };
const everySchool = staff(...SIDE_LOCATIONS.lvlup, ...SIDE_LOCATIONS.goninja);

const setTo = (value: string) => pool.query(
  `insert into crm_sides (open_to, updated_by) values ($1, 'owner@example.test')
   on conflict (only_row) do update set open_to = excluded.open_to, updated_by = excluded.updated_by, updated_at = now()`, [value]);
const refused = (status: number, code: string, message?: string) => (err: any) => {
  assert.deepEqual([err.status, err.code], [status, code]);
  if (message) assert.equal(err.message, message);
  return true;
};

test('each side holds the locations of its brand', () => {
  for (const side of ['lvlup', 'goninja'] as const) assert.deepEqual([...SIDE_LOCATIONS[side]].sort(), schoolsOfBrand(side).sort());
});

test('a side is one of two words, and no side is no side', () => {
  assert.equal(readSide(new URLSearchParams('locationId=goninjaW')), null);
  assert.equal(readSide(new URLSearchParams('side=goninja')), 'goninja');
  assert.equal(sideOf(undefined), null);
  for (const word of ['', 'both', 'GONINJA', 'all']) {
    assert.throws(() => readSide(new URLSearchParams({ side: word })), refused(400, 'bad_side', 'Choose LVLUP or Go Ninja.'));
  }
  assert.throws(() => sideOf({}), refused(400, 'bad_side'));
});

test('a side narrows to what the login has, and never gives more', () => {
  assert.deepEqual(sideSchools(owner, 'goninja'), ['goninjaW', 'goninjaV']);
  assert.deepEqual(sideSchools(owner, 'lvlup'), ['waunakee', 'verona', 'eastmad', 'deforest']);
  assert.deepEqual(sideSchools(owner, 'goninja', 'all'), ['goninjaW', 'goninjaV']);
  assert.deepEqual(sideSchools(owner, 'goninja', 'goninjaV'), ['goninjaV']);
  assert.deepEqual(sideSchools(staff('verona', 'goninjaV'), 'goninja'), ['goninjaV']);
  assert.deepEqual(sideSchools(staff('verona', 'goninjaV'), 'lvlup'), ['verona']);

  const words = 'That location is not on this side.';
  assert.throws(() => sideSchools(owner, 'goninja', 'waunakee'), refused(400, 'bad_side', words));
  assert.throws(() => sideSchools(owner, 'lvlup', 'goninjaW'), refused(400, 'bad_side', words));
  assert.throws(() => sideSchools(owner, 'goninja', 'nowhere'), refused(400, 'bad_side', words));
  assert.throws(() => sideSchools(staff('goninjaV'), 'goninja', 'goninjaW'), refused(404, 'not_found', 'Not found.'));
  assert.throws(() => sideSchools(staff('waunakee'), 'goninja'), refused(404, 'not_found'));
  assert.throws(() => sideSchools(staff(), 'lvlup'), refused(404, 'not_found'));
  assert.throws(() => sideSchools(parent, 'goninja'), refused(404, 'not_found'));
});

test('no row and off: nobody has a side', async () => {
  assert.equal((await pool.query('select 1 from crm_sides')).rowCount, 0);
  for (const actor of [owner, everySchool, staff('goninjaW'), staff('waunakee'), parent]) assert.equal(await sidesOf(pool, actor), null);
  await setTo('off');
  for (const actor of [owner, everySchool, staff('goninjaW')]) assert.equal(await sidesOf(pool, actor), null);
});

test('owners: only the two owners', async () => {
  await setTo('owners');
  assert.deepEqual(await sidesOf(pool, owner), {
    list: ['both', 'lvlup', 'goninja'], start: 'both', goninja: ['goninjaW', 'goninjaV'],
    lvlup: ['waunakee', 'verona', 'eastmad', 'deforest'], afterSchool: ['goninjaW'], camps: [],
  });
  // Somebody who has every school is still not an owner.
  for (const actor of [everySchool, staff('goninjaW'), staff('waunakee'), parent]) assert.equal(await sidesOf(pool, actor), null);
});

test('staff: each login gets the sides it has locations on', async () => {
  await setTo('staff');
  const list = async (actor: Actor) => { const s = await sidesOf(pool, actor); return s && [s.list, s.start, s.goninja, s.lvlup, s.afterSchool]; };
  assert.deepEqual((await list(owner))?.slice(0, 2), [['both', 'lvlup', 'goninja'], 'both']);
  assert.deepEqual((await list(everySchool))?.slice(0, 2), [['lvlup', 'goninja'], 'lvlup']);
  assert.deepEqual(await list(staff('verona', 'goninjaV')), [['lvlup', 'goninja'], 'lvlup', ['goninjaV'], ['verona'], []]);
  assert.deepEqual(await list(staff('goninjaW')), [['goninja'], 'goninja', ['goninjaW'], [], ['goninjaW']]);
  assert.equal(await list(staff('waunakee', 'verona')), null);
  assert.equal(await list(staff()), null);
  assert.equal(await list(parent), null);
});

test('camps show only where they are on, and only for a login of that location', async () => {
  await pool.query('create table gn_settings (location_id text primary key, camps_on boolean not null default false)');
  try {
    assert.deepEqual((await sidesOf(pool, owner))?.camps, []);
    await pool.query(`insert into gn_settings values ('goninjaW', true), ('goninjaV', false)`);
    assert.deepEqual((await sidesOf(pool, owner))?.camps, ['goninjaW']);
    assert.deepEqual((await sidesOf(pool, staff('goninjaV')))?.camps, []);
    await pool.query('update gn_settings set camps_on = true');
    assert.deepEqual((await sidesOf(pool, owner))?.camps, ['goninjaW', 'goninjaV']);
  } finally {
    await pool.query('drop table gn_settings');
  }
});

test('an error that is not a missing table is not read as off', async () => {
  const down = { query: async () => { throw Object.assign(new Error('gone'), { code: '57P01' }); } };
  await assert.rejects(sidesOf(down, owner), /gone/);
});

test('220 can run twice, holds one row, and answers nobody without a login', async () => {
  await setTo('owners');
  const row = async () => (await pool.query('select * from crm_sides')).rows;
  const was = await row();
  for (const _ of [1, 2]) await pool.query(sql('220_two_sides.sql'));
  assert.deepEqual(await row(), was);
  await assert.rejects(pool.query(`insert into crm_sides (only_row, open_to) values (false, 'off')`), (err: any) => err.code === '23514');
  await assert.rejects(pool.query(`insert into crm_sides (open_to) values ('off')`), (err: any) => err.code === '23505');
  await assert.rejects(setTo('everyone'), (err: any) => err.code === '23514');
  assert.equal((await pool.query(`select relrowsecurity as rls from pg_class where oid = 'crm_sides'::regclass`)).rows[0].rls, true);
  // The same revoke as a real database runs, where these two roles exist.
  const open = await pool.query(
    `select grantee from information_schema.role_table_grants where table_name = 'crm_sides' and grantee in ('anon', 'authenticated', 'PUBLIC')`);
  assert.equal(open.rowCount, 0);
});

test('the undo stops while a side is on, then takes the table away and means off', async () => {
  await setTo('owners');
  await assert.rejects(pool.query(sql('undo/220_two_sides.sql')), /STOP: the two sides are still on/);
  await pool.query('rollback');
  assert.equal((await pool.query('select open_to from crm_sides')).rows[0].open_to, 'owners');
  await setTo('off');
  await pool.query(sql('undo/220_two_sides.sql'));
  assert.equal((await pool.query(`select 1 from schema_migrations where name = '220_two_sides.sql'`)).rowCount, 0);
  assert.equal(await sidesOf(pool, owner), null, 'no table is off');
  await migrate(pool);
  assert.equal((await pool.query('select 1 from crm_sides')).rowCount, 0);
  assert.equal(await sidesOf(pool, owner), null);
});
