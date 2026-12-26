/** The two sides of the CRM: what a login may switch to, the logins an owner names (232), and 220 and 232 with their undo. Invented logins only. */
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

// ---- 232: single logins an owner names, while the switch is open to the owners only ----

/** A staff login that signed in with a verified email, as the Firebase check marks it. */
const signedIn = (email: string, ...locationIds: string[]): Actor => ({ ...base, role: 'staff', email, emailVerified: true, locationIds });
const nameLogins = (...emails: string[]) => pool.query(`update crm_sides set also_logins = $1, updated_by = 'owner@example.test', updated_at = now()`, [emails]);
const OWNER_SIDES = {
  list: ['both', 'lvlup', 'goninja'], start: 'both', goninja: ['goninjaW', 'goninjaV'],
  lvlup: ['waunakee', 'verona', 'eastmad', 'deforest'], afterSchool: ['goninjaW'], camps: [],
};

test('owners, and the logins an owner named: each gets the sides of its own locations, and never Both', async () => {
  await setTo('owners');
  await nameLogins('robin@example.test', 'sam@example.test');
  const list = async (actor: Actor) => { const s = await sidesOf(pool, actor); return s && [s.list, s.start, s.goninja, s.lvlup, s.afterSchool]; };

  // Go Ninja locations only: the Go Ninja side, and nothing to switch to.
  assert.deepEqual(await list(signedIn('robin@example.test', 'goninjaW', 'goninjaV')), [['goninja'], 'goninja', ['goninjaW', 'goninjaV'], [], ['goninjaW']]);
  assert.deepEqual(await list(signedIn('robin@example.test', 'goninjaV')), [['goninja'], 'goninja', ['goninjaV'], [], []]);
  // Both brands: LVLUP and Go Ninja, as under 'staff'.
  assert.deepEqual(await list(signedIn('sam@example.test', 'verona', 'goninjaV')), [['lvlup', 'goninja'], 'lvlup', ['goninjaV'], ['verona'], []]);
  // Every school there is, and still no Both: that one is for the owners.
  const all = await sidesOf(pool, signedIn('sam@example.test', ...SIDE_LOCATIONS.lvlup, ...SIDE_LOCATIONS.goninja));
  assert.deepEqual([all?.list, all?.start], [['lvlup', 'goninja'], 'lvlup']);
  for (const email of ['robin@example.test', 'sam@example.test']) {
    for (const places of [['goninjaW'], ['waunakee', 'goninjaW'], [...SIDE_LOCATIONS.lvlup, ...SIDE_LOCATIONS.goninja]]) {
      assert.equal((await sidesOf(pool, signedIn(email, ...places)))?.list.includes('both'), false, `${email} ${places}`);
    }
  }
  // It is exactly what the same login gets when the switch is open to all staff.
  const asNamed = await sidesOf(pool, signedIn('sam@example.test', 'waunakee', 'goninjaW'));
  await setTo('staff');
  assert.deepEqual(await sidesOf(pool, signedIn('sam@example.test', 'waunakee', 'goninjaW')), asNamed);
  await setTo('owners');

  // A named login with no Go Ninja location has nothing to switch to.
  assert.equal(await list(signedIn('robin@example.test', 'waunakee', 'verona')), null);
  assert.equal(await list(signedIn('robin@example.test')), null);
  // Somebody else at the same locations is not named.
  assert.equal(await list(signedIn('desk@example.test', 'goninjaW', 'goninjaV')), null);
  assert.equal(await list(everySchool), null);
  // A parent with that email is no staff login.
  assert.equal(await list({ ...parent, email: 'robin@example.test', emailVerified: true }), null);
});

test('a named login: the whole sign-in email counts, in any case, and only a verified one', async () => {
  await setTo('owners');
  await nameLogins('robin@example.test');
  const has = async (actor: Actor) => !!(await sidesOf(pool, actor));
  // The request may carry other letters or spaces around it. The stored one is lowercase.
  for (const email of ['robin@example.test', 'Robin@Example.Test', 'ROBIN@EXAMPLE.TEST', '  robin@example.test ', '\tRobin@example.TEST\n']) {
    assert.equal(await has(signedIn(email, 'goninjaW')), true, JSON.stringify(email));
  }
  // Close is not the same.
  for (const email of ['robin@example.tes', 'robin@example.test.example', 'obin@example.test', 'xrobin@example.test', 'robin+1@example.test', 'r.obin@example.test',
    'robin@example.test,sam@example.test', 'robin @example.test', 'robin', '@example.test', '%', 'robin@example.%', '']) {
    assert.equal(await has(signedIn(email, 'goninjaW')), false, JSON.stringify(email));
  }
  // An email that Google did not call verified does not count, whatever else the login has.
  const { emailVerified: _none, ...plain } = signedIn('robin@example.test', 'goninjaW');
  assert.equal(await has(plain), false, 'no mark');
  for (const mark of [false, 'true', 1, null, undefined]) assert.equal(await has({ ...plain, emailVerified: mark as any }), false, String(mark));
  assert.equal(await has({ ...plain, emailVerified: true }), true);
});

test('a named login changes nothing for an owner, and off is off for everybody', async () => {
  await setTo('owners');
  await nameLogins('robin@example.test');
  assert.deepEqual(await sidesOf(pool, owner), OWNER_SIDES);
  // An owner who is on the list too is still an owner.
  await nameLogins('robin@example.test', 'owner@example.test');
  assert.deepEqual(await sidesOf(pool, { ...owner, emailVerified: true }), OWNER_SIDES);
  await nameLogins('robin@example.test');

  await setTo('off');
  assert.deepEqual((await pool.query('select also_logins from crm_sides')).rows[0].also_logins, ['robin@example.test'], 'the list is kept');
  for (const actor of [signedIn('robin@example.test', 'goninjaW'), signedIn('robin@example.test', 'waunakee', 'goninjaW'), owner]) assert.equal(await sidesOf(pool, actor), null);
  // No row at all is off too.
  await pool.query('delete from crm_sides');
  assert.equal(await sidesOf(pool, signedIn('robin@example.test', 'goninjaW')), null);
  await setTo('owners');
  assert.deepEqual((await pool.query('select also_logins from crm_sides')).rows[0].also_logins, [], 'a new row names nobody');
  assert.equal(await sidesOf(pool, signedIn('robin@example.test', 'goninjaW')), null);
});

test('the list takes only whole sign-in emails in lowercase', async () => {
  await setTo('owners');
  const put = (emails: unknown) => pool.query(`update crm_sides set also_logins = $1::text[]`, [emails]);
  for (const bad of [['Robin@example.test'], ['robin@example.test', 'SAM@EXAMPLE.TEST'], [' robin@example.test'], ['robin@example.test '], ['robin @example.test'], ['robin@example.test\n'], [''],
    ['robin@example.test', ''], ['robin'], ['@example.test'], ['robin@'], ['robin@@example.test'], ['robin@example.test,sam@example.test'], ['robin@example.test', null], [null]]) {
    await assert.rejects(put(bad), (err: any) => err.code === '23514' && err.constraint === 'crm_sides_also_logins_chk', JSON.stringify(bad));
  }
  await assert.rejects(pool.query(`update crm_sides set also_logins = null`), (err: any) => err.code === '23502');
  for (const good of [[], ['robin@example.test'], ['robin@example.test', 'sam.o-neil+desk@mail.example.test']]) {
    await put(good);
    assert.deepEqual((await pool.query('select also_logins from crm_sides')).rows[0].also_logins, good);
  }
  await put([]);
});

test('a database from before 232 names nobody, and the switch still answers for the owners', async () => {
  await setTo('owners');
  await nameLogins('robin@example.test');
  await pool.query('alter table crm_sides drop column also_logins');
  try {
    assert.deepEqual(await sidesOf(pool, owner), OWNER_SIDES);
    for (const actor of [signedIn('robin@example.test', 'goninjaW'), everySchool, staff('goninjaW'), staff('waunakee'), parent]) assert.equal(await sidesOf(pool, actor), null);
    await setTo('staff');
    assert.deepEqual((await sidesOf(pool, staff('goninjaW')))?.list, ['goninja']);
    await setTo('off');
    assert.equal(await sidesOf(pool, owner), null);
  } finally {
    await pool.query(sql('232_sides_named_logins.sql'));
  }
  // The column is back and empty: nobody is named until somebody is put on it again.
  await setTo('owners');
  assert.equal(await sidesOf(pool, signedIn('robin@example.test', 'goninjaW')), null);
});

test('232 can run twice, keeps who is named, and stays closed to the public', async () => {
  await setTo('owners');
  await nameLogins('robin@example.test', 'sam@example.test');
  const row = async () => (await pool.query('select * from crm_sides')).rows;
  const was = await row();
  for (const _ of [1, 2]) await pool.query(sql('232_sides_named_logins.sql'));
  assert.deepEqual(await row(), was);
  assert.equal((await pool.query(`select count(*)::int as n from pg_constraint where conrelid = 'crm_sides'::regclass and conname = 'crm_sides_also_logins_chk'`)).rows[0].n, 1);
  assert.ok((await pool.query(`select col_description('crm_sides'::regclass, attnum) as words from pg_attribute where attrelid = 'crm_sides'::regclass and attname = 'also_logins'`)).rows[0].words);
  assert.equal((await pool.query(`select relrowsecurity as rls from pg_class where oid = 'crm_sides'::regclass`)).rows[0].rls, true);
  const open = await pool.query(
    `select grantee from information_schema.role_table_grants where table_name = 'crm_sides' and grantee in ('anon', 'authenticated', 'PUBLIC')
     union all select grantee from information_schema.column_privileges where table_name = 'crm_sides' and grantee in ('anon', 'authenticated', 'PUBLIC')`);
  assert.equal(open.rowCount, 0);
  // 220 after 232 takes nothing away either.
  await pool.query(sql('220_two_sides.sql'));
  assert.deepEqual(await row(), was);
});

test('the undo of 232 stops while a login is named, then takes only the list away', async () => {
  await setTo('owners');
  await nameLogins('robin@example.test');
  await assert.rejects(pool.query(sql('undo/232_sides_named_logins.sql')), /STOP: a login is still named for the switch/);
  await pool.query('rollback');
  assert.deepEqual(await sidesOf(pool, signedIn('robin@example.test', 'goninjaW')).then(s => s?.list), ['goninja']);
  await nameLogins();
  await pool.query(sql('undo/232_sides_named_logins.sql'));
  assert.equal((await pool.query(`select 1 from schema_migrations where name = '232_sides_named_logins.sql'`)).rowCount, 0);
  assert.equal((await pool.query(`select 1 from information_schema.columns where table_name = 'crm_sides' and column_name = 'also_logins'`)).rowCount, 0);
  // The switch itself is as it was: on for the owners.
  assert.equal((await pool.query('select open_to from crm_sides')).rows[0].open_to, 'owners');
  assert.deepEqual(await sidesOf(pool, owner), OWNER_SIDES);
  // A second run of the undo has nothing left to do, and the migration brings the empty list back.
  await pool.query(sql('undo/232_sides_named_logins.sql'));
  await migrate(pool);
  assert.deepEqual((await pool.query('select also_logins from crm_sides')).rows[0].also_logins, []);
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
  // The list of named logins was a column of that table, so 232 is forgotten with it and comes back with it.
  assert.equal((await pool.query(`select 1 from schema_migrations where name = '232_sides_named_logins.sql'`)).rowCount, 0);
  await migrate(pool);
  assert.equal((await pool.query('select 1 from crm_sides')).rowCount, 0);
  assert.equal(await sidesOf(pool, owner), null);
  await setTo('owners');
  assert.deepEqual((await pool.query('select also_logins from crm_sides')).rows[0].also_logins, []);
});
