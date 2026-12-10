import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { migrate, migrationsDir } from '../src/migrate.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_rls_check';
const URL = `postgres://crm:crm@127.0.0.1:5432/${NAME}`;
const MIGRATION = '135_revoke_default_privileges_public.sql';
const PROBE = 'default_priv_probe';

let pool: pg.Pool;

function psql(database: string, sql: string, input?: string): string {
  const args = ['-v', 'ON_ERROR_STOP=1', '-d', database];
  if (input === undefined) args.push('-tA', '-c', sql);
  else args.push('-f', '-');
  if (process.env.PGHOST) {
    return execFileSync('psql', [
      '-h', process.env.PGHOST,
      '-p', process.env.PGPORT || '5432',
      '-U', process.env.PGUSER || 'postgres',
      ...args,
    ], { encoding: 'utf8', input });
  }
  return execFileSync('sudo', ['-u', 'postgres', 'psql', ...args], { encoding: 'utf8', input });
}

function migrationSql(): string {
  return readFileSync(join(migrationsDir, MIGRATION), 'utf8');
}

function grantCount(grantor: string): number {
  if (!/^[a-z_]+$/.test(grantor)) throw new Error('bad grantor');
  const count = psql(NAME, `
    select count(*)::int
    from pg_default_acl d
    join pg_namespace n on n.oid = d.defaclnamespace
    join pg_roles grantor on grantor.oid = d.defaclrole
    join lateral aclexplode(d.defaclacl) acl on true
    join pg_roles grantee on grantee.oid = acl.grantee
    where n.nspname = 'public'
      and grantor.rolname = '${grantor}'
      and grantee.rolname in ('anon', 'authenticated')
  `);
  return Number(count.trim());
}

function grantDefaults(grantor: string) {
  if (!/^[a-z_]+$/.test(grantor)) throw new Error('bad grantor');
  psql(NAME, `
    alter default privileges for role ${grantor} in schema public grant all on tables to anon, authenticated;
    alter default privileges for role ${grantor} in schema public grant all on sequences to anon, authenticated;
    alter default privileges for role ${grantor} in schema public grant all on functions to anon, authenticated;
  `);
}

function ensureRole(name: string) {
  if (!/^[a-z_]+$/.test(name)) throw new Error('bad role');
  psql(NAME, `
    do $$ begin
      create role ${name} nologin;
    exception when duplicate_object then null;
    end $$;
  `);
}

function dropRole(name: string) {
  if (!/^[a-z_]+$/.test(name)) throw new Error('bad role');
  psql(NAME, `
    do $$ begin
      if exists (select 1 from pg_roles where rolname = '${name}') then
        execute 'alter default privileges for role ${name} in schema public revoke all on tables from anon, authenticated';
        execute 'alter default privileges for role ${name} in schema public revoke all on sequences from anon, authenticated';
        execute 'alter default privileges for role ${name} in schema public revoke all on functions from anon, authenticated';
      end if;
    end $$;
    drop role if exists ${name};
  `);
}

describe('blank database after migrate', { concurrency: false }, () => {
  before(async () => {
    bootstrapDatabase(NAME);
    ensureRole('anon');
    ensureRole('authenticated');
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

  test('after migrating a blank database, public defaults grant nothing to anon or authenticated', async (t) => {
    t.after(() => {
      psql(NAME, `set client_min_messages to warning; drop table if exists public.${PROBE}`);
      for (const role of ['crm_owner', 'crm_priv_limited', 'supabase_admin']) dropRole(role);
    });

    const applied = await pool.query(`select 1 from schema_migrations where name = $1`, [MIGRATION]);
    assert.equal(applied.rowCount, 1);
    const roles = await pool.query<{ n: number }>(`
      select count(*)::int as n from pg_roles where rolname in ('anon', 'authenticated')
    `);
    assert.equal(roles.rows[0].n, 2);
    assert.equal(grantCount('postgres'), 0);

    await pool.query(`create table public.${PROBE} (id integer)`);
    const granted = await pool.query<{ n: number }>(`
      select count(*)::int as n
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join lateral aclexplode(c.relacl) acl on true
      join pg_roles grantee on grantee.oid = acl.grantee
      where n.nspname = 'public'
        and c.relname = $1
        and grantee.rolname in ('anon', 'authenticated')
    `, [PROBE]);
    assert.equal(granted.rows[0].n, 0);
    const usable = await pool.query<{ any_priv: boolean }>(`
      select bool_or(has_table_privilege(role, $1, priv)) as any_priv
      from (values ('anon'), ('authenticated')) as roles(role)
      cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) as privs(priv)
    `, [`public.${PROBE}`]);
    assert.equal(usable.rows[0].any_priv, false);
    await pool.query(`drop table public.${PROBE}`);

    grantDefaults('postgres');
    assert.ok(grantCount('postgres') > 0);
    psql(NAME, '', migrationSql());
    assert.equal(grantCount('postgres'), 0);
    psql(NAME, '', migrationSql());
    assert.equal(grantCount('postgres'), 0);

    psql(NAME, `create table public.${PROBE} (id integer)`);
    assert.equal(psql(NAME, `
      select count(*)::int
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join lateral aclexplode(c.relacl) acl on true
      join pg_roles grantee on grantee.oid = acl.grantee
      where n.nspname = 'public'
        and c.relname = '${PROBE}'
        and grantee.rolname in ('anon', 'authenticated')
    `).trim(), '0');
    assert.equal(psql(NAME, `
      select case when bool_or(has_table_privilege(role, 'public.${PROBE}', priv)) then 'yes' else 'no' end
      from (values ('anon'), ('authenticated')) as roles(role)
      cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) as privs(priv)
    `).trim(), 'no');
    psql(NAME, `drop table public.${PROBE}`);

    ensureRole('crm_owner');
    grantDefaults('crm_owner');
    assert.ok(grantCount('crm_owner') > 0);
    psql(NAME, '', migrationSql());
    assert.equal(grantCount('crm_owner'), 0);
    assert.equal(grantCount('postgres'), 0);

    ensureRole('supabase_admin');
    grantDefaults('supabase_admin');
    const adminGrants = grantCount('supabase_admin');
    assert.ok(adminGrants > 0);
    psql(NAME, '', migrationSql());
    assert.equal(grantCount('supabase_admin'), adminGrants);
    assert.equal(grantCount('postgres'), 0);

    grantDefaults('postgres');
    assert.ok(grantCount('postgres') > 0);
    ensureRole('crm_priv_limited');
    psql(NAME, '', `set role crm_priv_limited;\n${migrationSql()}`);
    assert.ok(grantCount('postgres') > 0);
    psql(NAME, '', migrationSql());
    assert.equal(grantCount('postgres'), 0);
  });
});

test('migration 135 revokes privileges without policies, row security, or row changes', () => {
  const sql = migrationSql().toLowerCase();
  assert.match(sql, /revoke all on all tables in schema public from anon, authenticated/);
  assert.match(sql, /revoke all on all sequences in schema public from anon, authenticated/);
  assert.match(sql, /revoke all on all functions in schema public from anon, authenticated/);
  assert.match(sql, /alter default privileges for role %i in schema public revoke all on %s from anon, authenticated/);
  assert.equal(sql.includes('for role supabase_admin'), false);
  assert.equal(sql.includes('create policy'), false);
  assert.equal(sql.includes('row level security'), false);
  assert.equal(sql.includes('insert into'), false);
  assert.equal(sql.includes('update '), false);
  assert.equal(sql.includes('delete from'), false);
});
