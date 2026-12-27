/**
 * Migrations 170 to 179 together, run the way production runs them: by one plain role that owns
 * everything (crm_owner there), on a database where Supabase hands every new public table to
 * anon and authenticated. The role has another name here because older migrations act on
 * crm_owner whenever a server has it, and other tests share this server.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { listMigrationFiles, migrationsDir } from '../src/migrate.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_readiness_migrations';
const files = await listMigrationFiles();
const NEW = files.filter(name => name >= '170');
const sql = (name: string) => readFileSync(join(migrationsDir, name), 'utf8');
let pool: pg.Pool;

async function run(names: string[]) {
  for (const name of names) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role crm_plain_owner');
      await client.query(sql(name));
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw new Error(`${name}: ${(err as Error).message}`);
    } finally {
      client.release();
    }
  }
}
const tables = async () => (await pool.query(`select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1`)).rows.map(row => String(row.relname));
let added: string[] = [];

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  for (const role of ['crm_plain_owner', 'anon', 'authenticated']) {
    await pool.query(`do $$ begin create role ${role} nologin; exception when duplicate_object then null; end $$`);
  }
  await pool.query(`grant crm_plain_owner to crm`).catch(() => undefined);
  await pool.query(`grant crm_app to crm_plain_owner with admin option`).catch(() => undefined);
  await pool.query(`grant create on database ${NAME} to crm_plain_owner; alter schema public owner to crm_plain_owner`);
  await run(files.filter(name => name < '170'));
  await pool.query(`begin; set local role crm_plain_owner; alter default privileges in schema public grant all on tables to anon, authenticated; commit`);
  const old = await tables();
  await run(NEW);
  added = (await tables()).filter(name => !old.includes(name));
});
after(async () => {
  await pool?.query(`begin; set local role crm_plain_owner; alter default privileges in schema public revoke all on tables from anon, authenticated; commit`).catch(() => undefined);
  await pool?.end();
});

test('every new table is closed to the public roles and open to the owner', async () => {
  assert.ok(added.length >= 12, added.join());
  for (const table of added) {
    const row = (await pool.query(
      `select c.relrowsecurity as rls, pg_get_userbyid(c.relowner) as owner,
              (select count(*)::int from aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a join pg_roles r on r.oid = a.grantee where r.rolname in ('anon', 'authenticated')) as open
         from pg_class c where c.oid = $1::regclass`, [table])).rows[0];
    assert.deepEqual(row, { rls: true, owner: 'crm_plain_owner', open: 0 }, table);
    await pool.query(`begin; set local role crm_plain_owner; select * from ${table} limit 1; delete from ${table} where false; commit`);
  }
});

test('running them all again changes nothing and keeps saved rows', async () => {
  const shape = async () => (await pool.query(
    `select table_name || '.' || column_name || ' ' || data_type || ' ' || coalesce(column_default, '') as line from information_schema.columns where table_schema = 'public'
     union all select conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'public'::regnamespace
     union all select indexdef from pg_indexes where schemaname = 'public' order by 1`)).rows.map(row => row.line);
  const saved = await shape();
  // A returned piece and a changed switch are the rows a careless second run would refuse or reset.
  await pool.query(`update waiver_settings set paused = true`);
  const item = (await pool.query(`select id from pro_shop_items limit 1`)).rows[0].id;
  await pool.query(`insert into pro_shop_stock_moves (item_id, location_id, delta, reason) values ($1, 'waunakee', 1, 'returned')`, [item]);
  await run(NEW);
  assert.deepEqual(await shape(), saved);
  assert.equal((await pool.query(`select paused from waiver_settings`)).rows[0].paused, true);
});

test('no two of them define the same thing', () => {
  const seen = new Map<string, string>();
  const twice: string[] = [];
  for (const name of NEW) {
    const text = sql(name).replace(/--.*$/gm, '');
    const found = new Set([
      ...[...text.matchAll(/create table if not exists (\w+)/gi)].map(row => 'table ' + row[1]),
      ...[...text.matchAll(/alter table (\w+) add column (?:if not exists )?(\w+)/gi)].map(row => `column ${row[1]}.${row[2]}`),
      ...[...text.matchAll(/add constraint (\w+)/gi)].map(row => 'constraint ' + row[1]).filter(name => name !== 'constraint crm_feature_flags_key_check'),
      ...[...text.matchAll(/create (?:unique )?index if not exists (\w+)/gi)].map(row => 'index ' + row[1]),
      ...[...text.matchAll(/function ([\w.]+)\(\)\s*returns/gi)].map(row => 'function ' + row[1]),
      ...[...text.matchAll(/comment on (?:column|table) ([\w.]+)/gi)].map(row => 'comment ' + row[1]),
    ]);
    for (const thing of found) {
      if (seen.has(thing)) twice.push(`${thing}: ${seen.get(thing)} and ${name}`);
      seen.set(thing, name);
    }
  }
  assert.deepEqual(twice, []);
});
