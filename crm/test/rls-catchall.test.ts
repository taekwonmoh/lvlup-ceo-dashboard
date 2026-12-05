import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_rls_check';
const URL = `postgres://crm:crm@127.0.0.1:5432/${NAME}`;

let pool: pg.Pool;

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: URL });
  await migrate(pool);
});

after(async () => {
  if (pool) await pool.end();
});

test('after migrating a blank database, every public table has row level security', async () => {
  const missing = await pool.query<{ relname: string }>(`
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
      and c.relrowsecurity = false
    order by c.relname
  `);
  assert.deepEqual(missing.rows, []);
  const total = await pool.query<{ n: number }>(`
    select count(*)::int as n
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
  `);
  assert.ok(total.rows[0].n > 10);
});
