/** The files the owner pastes for release 3 (docs/release-3) are the migrations themselves, and run in order, twice, by the role that owns the tables. No network. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { listMigrationFiles, migrationsDir } from '../src/migrate.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const STEPS = [['4-money-per-school', '190_money_per_school.sql'], ['5-cycles', '192_cycles_2027.sql'], ['6-class-limits', '199_class_access.sql'],
  ['7-membership-categories', '200_membership_categories.sql'], ['8-new-card-at-the-desk', '201_desk_new_card.sql'], ['9-weekly-classes', '202_extend_classes.sql']];
/** Production runs these as crm_owner. The role has another name here, for the reason in migrations-readiness-db.test.ts. */
const file = (name: string) => readFileSync(new URL(`../docs/release-3/${name}.sql`, import.meta.url), 'utf8').replaceAll("'crm_owner'", "'crm_plain_owner'").replaceAll('set local role crm_owner', 'set local role crm_plain_owner');
const migration = (name: string) => readFileSync(`${migrationsDir}/${name}`, 'utf8');

const NAME = 'crm_release_files';
let pool: pg.Pool;
async function run(text: string): Promise<Record<string, any>[]> {
  const db = await pool.connect();
  try {
    const out = await db.query(text) as unknown as pg.QueryResult | pg.QueryResult[];
    return (Array.isArray(out) ? out.filter(row => row.command === 'SELECT').at(-1) : out)?.rows ?? [];
  } catch (err) {
    await db.query('rollback');
    throw err;
  } finally {
    db.release();
  }
}
before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  for (const role of ['crm_plain_owner', 'anon', 'authenticated']) await pool.query(`do $$ begin create role ${role} nologin; exception when duplicate_object or unique_violation then null; end $$`);
  await pool.query('grant crm_plain_owner to crm').catch(() => undefined);
  await pool.query('grant crm_app to crm_plain_owner with admin option').catch(() => undefined);
  await pool.query(`grant create, temp on database ${NAME} to crm_plain_owner; alter schema public owner to crm_plain_owner`);
  await run('begin; set local role crm_plain_owner; create table schema_migrations (name text primary key, applied_at timestamptz not null default now()); commit');
  for (const name of (await listMigrationFiles()).filter(item => !STEPS.some(step => step[1] === item))) {
    await run(`begin; set local role crm_plain_owner;\n${migration(name)}\n; insert into schema_migrations (name) values ('${name}'); commit`);
  }
  await run('begin; set local role crm_plain_owner; alter default privileges in schema public grant all on tables to anon, authenticated; commit');
});
after(async () => {
  await pool.query('begin; set local role crm_plain_owner; alter default privileges in schema public revoke all on tables from anon, authenticated; commit').catch(() => undefined);
  await pool.end();
});

test('each file is the migration itself, word for word', () => {
  for (const [step, name] of STEPS) assert.equal(/-- migration:start\n([\s\S]*)\n-- migration:end/.exec(file(step))?.[1], migration(name).trimEnd(), step);
});

test('the files run in order after the party release, twice, and every switch stays as it was', async () => {
  await assert.rejects(run(file('6-class-limits')), /STOP\. 192_cycles_2027\.sql is not in yet/);
  const wrong = async () => (await run(file('10-check'))).filter(row => row.ok !== true).map(row => row.what);
  for (const [step] of STEPS) assert.match((await run(file(step)))[0].result, /is saved/);
  assert.deepEqual(await wrong(), []);
  await pool.query(`update locations set desk_new_card_on = true where id = 'verona'`);
  for (const [step] of STEPS) await run(file(step));
  assert.equal((await pool.query('select count(*)::int as n from locations where desk_new_card_on')).rows[0].n, 1);
  assert.deepEqual(await wrong(), ['every new switch is off at every school']);
});

test('the numbers check only reads, and answers with one row for each school', async () => {
  const text = file('numbers-before-and-after');
  assert.match(text, /^(--.*\n)+begin transaction read only;/);
  assert.equal((await run(text)).length, 6);
});
