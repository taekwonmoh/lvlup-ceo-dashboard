/** 221 to 223: safe to run twice, closed to the public, off to start, and an undo that keeps records. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { maybeOneName, nameWords } from '../src/gn-words.ts';
import { migrate } from '../src/migrate.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const FILES = ['221_gn_sessions.sql', '222_gn_kids_and_spots.sql', '223_gn_visits.sql'];
const TABLES = ['gn_kids', 'gn_session_days', 'gn_sessions', 'gn_settings', 'gn_spots', 'gn_visits'];
const sql = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
let pool: pg.Pool;

before(async () => {
  bootstrapDatabase('crm_gn_migrations');
  grantCrmApp();
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/crm_gn_migrations', max: 1 });
  await migrate(pool);
});
after(() => pool.end());

const undo = async (name: string) => { try { await pool.query(sql('undo/' + name)); } catch (err) { await pool.query('rollback'); throw err; } };
const there = async () => (await pool.query(`select relname from pg_class where relkind = 'r' and relname like 'gn\\_%' and relrowsecurity order by 1`)).rows.map(row => row.relname);
const fails = (text: string, constraint: string) => assert.rejects(pool.query(text), (err: any) => err.constraint === constraint, text);

test('every table is closed to the public, has words that say what it is, and is empty', async () => {
  assert.deepEqual(await there(), TABLES);
  for (const table of TABLES) {
    assert.equal((await pool.query(`select 1 from ${table}`)).rowCount, 0);
    assert.ok((await pool.query(`select obj_description($1::regclass) as words`, [table])).rows[0].words, table);
  }
  const open = await pool.query(`select grantee, table_name from information_schema.role_table_grants where table_name like 'gn\\_%' and grantee in ('anon', 'authenticated', 'PUBLIC')`);
  assert.deepEqual(open.rows, []);
  const runs = await pool.query(`select grantee from information_schema.role_routine_grants where routine_name like 'gn\\_%' and grantee in ('anon', 'authenticated', 'PUBLIC')`);
  assert.deepEqual(runs.rows, []);
});

test('a date starts at 40, and the database itself refuses what makes no sense', async () => {
  const id = (await pool.query(`insert into gn_sessions (location_id, kind, name) values ('goninjaW', 'summer_week', 'Week 1') returning id, spots`)).rows[0];
  assert.equal(id.spots, 40);
  await assert.rejects(pool.query(`update gn_sessions set spots = 501`), /check/);
  await assert.rejects(pool.query(`insert into gn_sessions (location_id, kind, name) values ('waunakee', 'summer_week', 'Week 1')`), /check/);
  await fails(`insert into gn_session_days values ('${id.id}', '2027-06-14', null, '16:00')`, 'gn_session_days_times_chk');
  const kid = (await pool.query(`insert into gn_kids (location_id, first_name, last_name) values ('goninjaW', 'Avery', 'Sample') returning id`)).rows[0].id;
  await fails(`update gn_kids set allergies = 'Milk', no_allergies_on = '2027-01-05'`, 'gn_kids_allergy_answer_chk');
  const visit = `insert into gn_visits (kid_id, location_id, on_day, program, arrived_by`;
  await fails(`${visit}, left_at) values ('${kid}', 'goninjaW', '2027-01-19', 'after_school', 'a@example.test', now())`, 'gn_visits_left_chk');
  await fails(`${visit}) values ('${kid}', 'goninjaW', '2027-01-19', 'session', 'a@example.test')`, 'gn_visits_program_chk');
  // Twice on one day is only for a child who was picked up in between.
  await fails(`${visit}) values ('${kid}', 'goninjaW', '2027-01-19', 'after_school', 'a@example.test'), ('${kid}', 'goninjaW', '2027-01-19', 'after_school', 'b@example.test')`, 'gn_visits_one_uidx');
});

test('a second run changes nothing, and each undo stops while there are records', async () => {
  const kid = (await pool.query(`select id from gn_kids`)).rows[0].id;
  await pool.query(`insert into gn_visits (kid_id, location_id, on_day, program, arrived_by) values ($1, 'goninjaW', '2027-01-19', 'after_school', 'a@example.test')`, [kid]);
  await pool.query(`insert into gn_settings (location_id, camps_on) values ('goninjaW', true)`);
  const all = async () => Promise.all(TABLES.map(async table => (await pool.query(`select * from ${table}`)).rows));
  const was = await all();
  for (const _ of [1, 2]) for (const name of FILES) await pool.query(sql(name));
  assert.deepEqual(await all(), was);

  await assert.rejects(undo(FILES[2]), /STOP: children were checked in/);
  await pool.query(`delete from gn_visits`);
  await undo(FILES[2]);
  await assert.rejects(undo(FILES[1]), /STOP: there are children/);
  await pool.query(`delete from gn_kids`);
  await undo(FILES[1]);
  await assert.rejects(undo(FILES[0]), /STOP: camps are on/);
  await pool.query(`update gn_settings set camps_on = false`);
  await assert.rejects(undo(FILES[0]), /STOP: there are camp/);
  await pool.query(`delete from gn_sessions`);
  await undo(FILES[0]);
  assert.deepEqual(await there(), []);
  assert.equal((await pool.query(`select 1 from schema_migrations where name = any($1::text[])`, [FILES])).rowCount, 0);
  await migrate(pool);
  assert.deepEqual(await there(), TABLES);
});

test('the database compares names the way the page does', async () => {
  const names = ['José  O’Test', 'Zoë Sample-Test III', 'Sample, Pat', 'Kai SØRENSEN', 'Łucja Đỗ', 'Mr. Pat Sample Jr.', 'ÆSA Straße', 'Avery  Rose Sample', 'Avery Sample', 'и́ван Test', 'Jo Van Dyke', 'jo vandyke', 'D. J. Test', 'Avery', '', '--', 'Pat (Trish) Sample', 'Sample , Pat', 'Œuvre Þor Ðan ılk'];
  const told = (await pool.query(`select x as name, gn_name(x) as folded from unnest($1::text[]) with ordinality u(x, n) order by n`, [names])).rows;
  assert.deepEqual(told.map(row => row.folded), names.map(name => nameWords(name).join(' ')));
  const pairs = (await pool.query(`select a, b, gn_one_name(a, b) as one from unnest($1::text[]) a, unnest($1::text[]) b`, [names])).rows;
  for (const { a, b, one } of pairs) assert.equal(one, maybeOneName(a, b), `${a} | ${b}`);
});
