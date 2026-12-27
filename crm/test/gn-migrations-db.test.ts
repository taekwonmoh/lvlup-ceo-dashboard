/** 221 to 225: safe to run twice, closed to the public, off to start, and an undo that keeps records. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { maybeOneName, nameWords } from '../src/gn-words.ts';
import { migrate } from '../src/migrate.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const FILES = ['221_gn_sessions.sql', '222_gn_kids_and_spots.sql', '223_gn_visits.sql', '224_gn_booking.sql', '225_gn_book_email.sql'];
const TABLES = ['gn_book_stops', 'gn_credits', 'gn_kids', 'gn_order_items', 'gn_order_kids', 'gn_orders', 'gn_price_steps', 'gn_prices', 'gn_session_days', 'gn_sessions', 'gn_settings', 'gn_spots', 'gn_visits'];
/** The owner's prices are there from the start. Everything else is empty. */
const FULL: Record<string, number> = { gn_prices: 7, gn_price_steps: 4 };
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
    assert.equal((await pool.query(`select 1 from ${table}`)).rowCount, FULL[table] ?? 0, table);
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

  await pool.query(`update gn_settings set book_weeks_on = true`);
  await assert.rejects(undo(FILES[3]), /STOP/);
  await pool.query(`update gn_settings set book_weeks_on = false`);
  await pool.query(`insert into gn_orders (claim_key, location_id, merchant_location_id, channel, buyer_name, buyer_email, buyer_phone, quote, total_cents, invoice_number, recorded_by)
    values ('camp:0123456789abcdef', 'goninjaW', 'goninja_waunakee', 'online', 'Jordan Sample', 'jordan@example.test', '555', '{}', 100, 'cmp1', 'Online')`);
  await assert.rejects(undo(FILES[3]), /STOP/);
  await pool.query(`delete from gn_orders`);
  const joinWords = async () => (await pool.query(`select prosrc from pg_proc where proname = 'gn_join_kids'`)).rows[0].prosrc;
  const newer = await joinWords();
  // 225 comes off first, and never while its email is on or once one went out.
  await pool.query(`update gn_settings set book_email_on = true`);
  await assert.rejects(undo(FILES[4]), /STOP: the booking email is on/);
  await pool.query(`update gn_settings set book_email_on = false`);
  await pool.query(`insert into transactional_messages (kind, channel, idempotency_key, status) values ('camp_confirmation', 'email', 'camp-booked:1', 'sent')`);
  await assert.rejects(undo(FILES[4]), /STOP: booking emails went out/);
  await pool.query(`delete from transactional_messages where kind = 'camp_confirmation'`);
  await undo(FILES[4]);
  await assert.rejects(pool.query(`insert into transactional_messages (kind, channel, idempotency_key, status) values ('camp_confirmation', 'email', 'camp-booked:1', 'sent')`), /transactional_messages_kind_check/);
  await undo(FILES[3]);
  const back = await joinWords();
  assert.notEqual(back, newer);
  await pool.query(sql(FILES[2]));
  assert.equal(back, await joinWords(), 'the undo puts back the function of 223, word for word');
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

test('a price an owner changed stays when the migration runs again, and a card is never a note', async () => {
  await pool.query(`update gn_prices set cents = 30900, updated_by = 'owner@example.test' where location_id = 'goninjaW' and kind = 'summer_week' and from_day = '2000-01-01'`);
  await pool.query(`delete from gn_prices where location_id = 'goninjaW' and kind = 'summer_week' and from_day > '2000-01-01'`);
  await pool.query(`delete from gn_price_steps where location_id = 'goninjaW'`);
  await pool.query(sql(FILES[3]));
  assert.deepEqual((await pool.query(`select cents from gn_prices where location_id = 'goninjaW' and kind = 'summer_week'`)).rows, [{ cents: 30900 }]);
  assert.equal((await pool.query(`select 1 from gn_price_steps where location_id = 'goninjaW'`)).rowCount, 0);
  await assert.rejects(undo(FILES[3]), /STOP/);
  const id = (await pool.query(`insert into gn_sessions (location_id, kind, name) values ('goninjaW', 'summer_week', 'Week 1') returning id, book_open`)).rows[0];
  assert.equal(id.book_open, false);
  const kid = (await pool.query(`insert into gn_kids (location_id, first_name, last_name) values ('goninjaW', 'Avery', 'Sample') returning id`)).rows[0].id;
  await fails(`insert into gn_spots (session_id, kid_id, paid_how) values ('${id.id}', '${kid}', 'card')`, 'gn_spots_card_chk');
});

test('the database compares names the way the page does', async () => {
  const names = ['José  O’Test', 'Zoë Sample-Test III', 'Sample, Pat', 'Kai SØRENSEN', 'Łucja Đỗ', 'Mr. Pat Sample Jr.', 'ÆSA Straße', 'Avery  Rose Sample', 'Avery Sample', 'и́ван Test', 'Jo Van Dyke', 'jo vandyke', 'D. J. Test', 'Avery', '', '--', 'Pat (Trish) Sample', 'Sample , Pat', 'Œuvre Þor Ðan ılk'];
  const told = (await pool.query(`select x as name, gn_name(x) as folded from unnest($1::text[]) with ordinality u(x, n) order by n`, [names])).rows;
  assert.deepEqual(told.map(row => row.folded), names.map(name => nameWords(name).join(' ')));
  const pairs = (await pool.query(`select a, b, gn_one_name(a, b) as one from unnest($1::text[]) a, unnest($1::text[]) b`, [names])).rows;
  for (const { a, b, one } of pairs) assert.equal(one, maybeOneName(a, b), `${a} | ${b}`);
});

test('225: off at both locations, what was paid before is never written to, and the other messages keep working', async () => {
  await pool.query(`insert into gn_settings (location_id) values ('goninjaW'), ('goninjaV') on conflict (location_id) do nothing`);
  assert.equal((await pool.query(`select 1 from gn_settings where book_email_on`)).rowCount, 0);
  await undo(FILES[4]);
  const order = (key: string) => pool.query(`insert into gn_orders (claim_key, location_id, merchant_location_id, channel, buyer_name, buyer_email, buyer_phone, quote, total_cents, invoice_number, recorded_by, status)
    values ($1, 'goninjaW', 'goninja_waunakee', 'online', 'Jordan Sample', 'jordan@example.test', '555', '{}', 100, $1, 'Online', 'paid')`, [key]);
  await order('camp:before-the-email-01');
  await pool.query(sql(FILES[4]));
  await order('camp:after-the-email-001');
  // The second run changes neither.
  await pool.query(sql(FILES[4]));
  assert.deepEqual((await pool.query(`select book_email from gn_orders order by created_at`)).rows.map(row => row.book_email), ['before', null]);
  await fails(`update gn_orders set book_email = 'maybe'`, 'gn_orders_book_email_chk');
  for (const kind of ['receipt', 'payment_failed', 'waiver_request', 'camp_confirmation']) await pool.query(`insert into transactional_messages (kind, channel, idempotency_key, status) values ($1, 'email', 'one', 'sent')`, [kind]);
  await fails(`insert into transactional_messages (kind, channel, idempotency_key, status) values ('other', 'email', 'one', 'sent')`, 'transactional_messages_kind_check');
});

test('224 adds the columns the first 212 did not have, and the undo of 224 leaves them', async () => {
  const columns = async () => (await pool.query(`select column_name from information_schema.columns where table_name = 'party_rsvps' and column_name in ('desk_note', 'desk_note_for', 'listed_as') order by 1`)).rows.map(row => row.column_name);
  const all = await columns();
  assert.equal(all.length, 3);
  await pool.query(`alter table party_rsvps drop column desk_note, drop column desk_note_for, drop column listed_as`);
  for (const _ of [1, 2]) await pool.query(sql(FILES[3]));
  assert.deepEqual(await columns(), all);
  assert.doesNotMatch(sql('undo/' + FILES[3]), /party_rsvps/);
});
