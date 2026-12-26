/**
 * Files 187, 188, 190 and 192 have lower numbers than the ones that went live before them (198 to 212).
 * They must run on a database that already has those, twice, and leave every switch off.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { bootstrapDatabase } from './bootstrap.ts';
import { listMigrationFiles, migrate } from '../src/migrate.ts';

const NAME = 'crm_release_three_files';
const LATE = ['187_intro_credit.sql', '188_free_class_booking.sql', '190_money_per_school.sql', '192_cycles_2027.sql'];
const read = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
let pool: pg.Pool;

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await pool.query(`create table schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
  for (const name of (await listMigrationFiles()).filter(name => !LATE.includes(name))) {
    await pool.query('begin;' + read(name) + ';commit;');
    await pool.query(`insert into schema_migrations (name) values ($1)`, [name]);
  }
});
after(async () => { if (pool) await pool.end(); });

const switches = async () => (await pool.query(`
  select l.id, l.auto_checkin_on as auto_checkin, l.class_limits_on as limits, l.desk_new_card_on as new_card,
         coalesce(f.booking_on, false) as free_class, coalesce(f.messages, '{}'::jsonb) as messages, i.is_on as credit,
         (select bool_or(p.booking_on) from party_settings p where p.location_id = l.id) as parties
    from locations l left join first_class_settings f on f.location_id = l.id left join intro_credit_settings i on i.location_id = l.id
   where l.id in ('waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV') order by l.id`)).rows;
const columns = async () => (await pool.query(`select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema = 'public' order by 1, 2`)).rows;

test('the four older files run after 212, each once, and every switch is still off', async () => {
  const done = (await pool.query(`select name from schema_migrations order by name`)).rows.map(row => row.name);
  assert.ok(done.includes('212_party_bookings.sql') && !done.some(name => LATE.includes(name)));
  await migrate(pool);
  assert.deepEqual((await pool.query(`select name from schema_migrations where name = any($1) order by name`, [LATE])).rows.map(row => row.name), LATE);
  const rows = await switches();
  assert.equal(rows.length, 6);
  for (const row of rows) {
    assert.deepEqual([row.auto_checkin, row.limits, row.new_card, row.free_class, row.credit, row.parties === true, row.messages], [false, false, false, false, false, false, {}], row.id);
  }
});

test('running them a second time changes nothing', async () => {
  const [before, on] = [await columns(), await switches()];
  await pool.query(`update first_class_settings set booking_on = true where location_id = 'verona'`);
  await pool.query(`update intro_credit_settings set is_on = true, amount_cents = 5000 where location_id = 'verona'`);
  for (const name of LATE) await pool.query('begin;' + read(name) + ';commit;');
  assert.deepEqual(await columns(), before);
  const verona = (await switches()).find(row => row.id === 'verona')!;
  assert.deepEqual([verona.free_class, verona.credit], [true, true], 'what an owner turned on stays on');
  await pool.query(`update first_class_settings set booking_on = false; update intro_credit_settings set is_on = false, amount_cents = 10000`);
  assert.deepEqual(await switches(), on);
  assert.equal((await pool.query(`select count(*)::int as n from curriculum_cycles where start_on >= '2027-01-01'`)).rows[0].n, 5);
});
