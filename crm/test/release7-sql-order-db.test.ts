/**
 * The database changes of releases 6 and 7 are run by hand, one at a time. Whatever the order, and also
 * when one is run again later, every list that says which names are allowed has to stay complete.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { FEATURE_KEYS } from '../src/feature-flags.ts';
import { listMigrationFiles, migrationsDir } from '../src/migrate.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_release_order_test';
const files = await listMigrationFiles();
const NEW = files.filter(name => name >= '251' && name < '271');
const byNumber = (order: number[]) => order.map(no => NEW.find(name => name.startsWith(`${no}_`))!);
/** The order they are run in on the live database. 251 and 252 are of release 5 and may come at any time. */
const LIVE = byNumber([252, 251, 258, 259, 261, 254, 262, 263, 267, 253, 260, 256, 257, 264, 265, 270]);
const ORDERS: Record<string, string[]> = {
  'by number': NEW,
  'live': LIVE,
  'the last one first': [...LIVE].reverse(),
  'release 7 before release 6': byNumber([270, 265, 264, 267, 257, 263, 253, 260, 256, 258, 259, 261, 254, 262, 252, 251]),
  'mixed': byNumber([256, 264, 261, 267, 253, 262, 251, 265, 257, 263, 254, 260, 259, 270, 252, 258]),
};
const sql = (name: string) => readFileSync(join(migrationsDir, name), 'utf8');
let pool: pg.Pool;
before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  for (const name of files.filter(name => name < '251')) await pool.query(`begin; ${sql(name)}\n; commit`);
});
after(async () => { await pool?.end(); });

/** Runs these, tells what the database looks like, and takes everything back. */
async function stateAfter(names: string[]): Promise<{ lists: string[]; columns: string[]; on: string[] }> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    for (const name of names) await client.query(sql(name)).catch(err => { throw new Error(`${name}: ${err.message}`); });
    const lists = (await client.query(
      `select t.relname as table, c.conname as name, pg_get_constraintdef(c.oid) as def from pg_constraint c join pg_class t on t.oid = c.conrelid where c.contype = 'c' and t.relnamespace = 'public'::regnamespace order by 1, 2`)).rows
      .map(row => `${row.table} ${row.name} ${[...String(row.def).matchAll(/'([^']*)'/g)].map(hit => hit[1]).sort().join(' ')}`);
    const columns = (await client.query(`select table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable as one from information_schema.columns where table_schema = 'public' order by 1`)).rows.map(row => String(row.one));
    const on = (await client.query(`select key from crm_feature_flags where enabled order by key`)).rows.map(row => String(row.key));
    return { lists, columns, on };
  } finally {
    await client.query('rollback');
    client.release();
  }
}

test('the changes give the same lists and tables in any order, and turn nothing on', async () => {
  assert.equal(LIVE.filter(Boolean).length, NEW.length, 'every file is in the order');
  const [was, right] = [await stateAfter([]), await stateAfter(NEW)];
  const flags = right.lists.find(line => line.startsWith('crm_feature_flags crm_feature_flags_key_check '))!.split(' ');
  for (const key of FEATURE_KEYS) assert.ok(flags.includes(key), key);
  assert.deepEqual(right.on, was.on);
  for (const [name, order] of Object.entries(ORDERS)) assert.deepEqual(await stateAfter(order), right, name);
});

test('running any of them again, also an older one that widens the same list, loses nothing', async () => {
  const right = await stateAfter(NEW);
  const older = files.filter(name => /^(241|242|243|250)_/.test(name));
  assert.equal(older.length, 4);
  for (const name of [...older, ...NEW]) assert.deepEqual(await stateAfter([...LIVE, name]), right, name);
  assert.deepEqual(await stateAfter(LIVE.flatMap(name => [name, name])), right, 'each one twice');
});
