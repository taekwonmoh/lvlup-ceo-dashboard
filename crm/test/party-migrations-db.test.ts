/** 210 to 212: safe to run twice, and none of the made-up party times can be booked. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const FILES = ['210_party_times.sql', '211_party_orders.sql', '212_party_bookings.sql'];
const sql = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
let pool: pg.Pool;

before(async () => {
  bootstrapDatabase('crm_party_migrations');
  grantCrmApp();
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/crm_party_migrations' });
  await migrate(pool);
});
after(() => pool.end());

const open = async () => (await pool.query(`select id, starts_at from party_slots where status in ('open', 'held') and starts_at > now()`)).rows;
const undoAll = async () => { for (const name of ['252_party_short_links.sql', ...[...FILES].reverse()]) await pool.query(sql('undo/' + name)); };

test('no made-up time or extra is left, no location is on, and nothing answers without a login', async () => {
  assert.equal((await open()).length, 0);
  assert.ok(Number((await pool.query(`select count(*) from party_slots where status = 'inactive'`)).rows[0].count) > 10);
  assert.equal((await pool.query(`select 1 from party_addons where active and location_id like 'goninja%'`)).rowCount, 0);
  assert.equal((await pool.query(`select 1 from party_settings`)).rowCount, 0);
  const safe = await pool.query(`select relname from pg_class where relname in ('party_settings', 'party_orders') and relrowsecurity order by 1`);
  assert.deepEqual(safe.rows.map(row => row.relname), ['party_orders', 'party_settings']);
});

test('a second run changes nothing, and a real time added later stays open', async () => {
  const made = await pool.query(
    `insert into party_slots (location_id, starts_at, ends_at) values ('goninjaW', '2027-05-15 13:00 America/Chicago', '2027-05-15 14:45 America/Chicago') returning id`);
  const all = async () => (await pool.query(`select * from party_slots order by id`)).rows;
  const was = await all();
  for (const _ of [1, 2]) for (const name of FILES) await pool.query(sql(name));
  assert.deepEqual(await all(), was);
  assert.deepEqual((await open()).map(row => row.id), [made.rows[0].id]);
  // The same start twice is refused; a removed time does not block it.
  await assert.rejects(pool.query(
    `insert into party_slots (location_id, starts_at, ends_at, status) values ('goninjaW', '2027-05-15 13:00 America/Chicago', '2027-05-15 14:45 America/Chicago', 'closed')`),
  (err: any) => err.constraint === 'party_slots_one_start');
  await pool.query(`update party_slots set status = 'inactive' where id = $1`, [made.rows[0].id]);
  await pool.query(`insert into party_slots (location_id, starts_at, ends_at) values ('goninjaW', '2027-05-15 13:00 America/Chicago', '2027-05-15 14:45 America/Chicago')`);
  await pool.query(`delete from party_slots where status = 'open'`);
});

test('on a database from before: parties keep their time, made-up ones go, and two parties at one start stop it', async () => {
  await undoAll();
  assert.equal((await pool.query(`select 1 from schema_migrations where name like '21_\\_party%'`)).rowCount, 0);
  const slot = async (at: string, status = 'open', loc = 'goninjaW') => (await pool.query(
    `insert into party_slots (location_id, starts_at, ends_at, status) values ($3, ($1 || ' America/Chicago')::timestamptz, ($1 || ' America/Chicago')::timestamptz + interval '105 minutes', $2) returning id`, [at, status, loc])).rows[0].id;
  const party = async (id: string, source: string | null, status = 'booked') => (await pool.query(
    `insert into party_bookings (slot_id, location_id, host_name, host_email, child_name, child_age, guest_count, access_key_hash, status, source)
     values ($1, 'goninjaW', 'Pat Sample', 'pat@example.test', 'Casey', '7', 10, 'x', $3, $2) returning id`, [id, source, status])).rows[0].id;
  const [sample, held, canceled, gym, sold, past, closed, closedToo] = [
    await slot('2027-06-05 10:45'), await slot('2027-06-05 13:00', 'held'), await slot('2027-06-05 15:15'), await slot('2027-06-06 10:45', 'closed'),
    await slot('2027-06-06 13:00', 'held'), await slot('2026-06-06 13:00'), await slot('2027-06-06 15:15', 'closed'), await slot('2027-06-06 15:15')];
  await party(canceled, null, 'canceled');
  const old = [await party(gym, 'gymdesk_import'), await party(sold, null)];
  for (const name of FILES) await pool.query(sql(name));
  const now = new Map((await pool.query(`select id, status, closed_reason from party_slots`)).rows.map(row => [row.id, [row.status, row.closed_reason]]));
  assert.deepEqual([sample, held, canceled, gym, sold, past, closed, closedToo].map(id => now.get(id)), [
    ['inactive', null], ['inactive', null], ['inactive', null], ['closed', 'gymdesk'], ['closed', 'booked'], ['open', null], ['closed', null], ['inactive', null]]);
  const rows = (await pool.query(`select payment_source, payment_status, charged, guest_code, host_code from party_bookings where id = any($1::uuid[]) order by source nulls last`, [old])).rows;
  assert.deepEqual(rows.map(row => [row.payment_source, row.payment_status, row.charged]), [['gymdesk', 'paid', false], [null, 'unpaid', false]]);
  const codes = rows.flatMap(row => [row.guest_code, row.host_code]);
  assert.equal(new Set(codes).size, 4);
  for (const code of codes) assert.match(code, /^[0-9a-f]{32}$/);

  // Paid by card always has its order.
  await assert.rejects(pool.query(`update party_bookings set payment_source = 'card', payment_status = 'paid' where id = $1`, [old[1]]), (err: any) => err.constraint === 'party_bookings_paid_how_chk');

  await assert.rejects(undoAll(), /STOP: there are paid parties/);
  await pool.query('rollback');
  await pool.query(`update party_bookings set payment_source = null, source = null`);
  await undoAll();
  await pool.query(`update party_slots set status = 'closed' where id = $1`, [closedToo]);
  const twin = await slot('2027-06-06 13:00', 'closed');
  await party(twin, null);
  await assert.rejects(pool.query(sql(FILES[0])), (err: any) => /two booked parties at goninjaW start at 2027-06-06 13:00/.test(err.message) && !/Sample|Casey/.test(err.message));
});
