/**
 * "In class today" on a birthday, on a real database: it needs a booking in a class that is
 * still on that day, or a check-in. The weekly timetable alone (a holiday, a closed day, a
 * student who did not book) never shows it.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { hqSummary } from '../src/hq-kpis.ts';
import { migrate } from '../src/migrate.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const DB = 'crm_birthday_badge_test';
const TODAY = '2026-12-25'; // a Friday
const FAMILY = '00000000-0000-4000-8000-0000000000a1';
const MEMBER = '00000000-0000-4000-8000-0000000000c1';
const PLAN = '00000000-0000-4000-8000-000000000201';
const ACTOR = { role: 'admin', email: 'owner@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 } as any;

let pool: pg.Pool;
const badge = async () => {
  const rows = (await hqSummary(pool as any, { actor: ACTOR, asOf: TODAY })).birthdaysInClass;
  assert.equal(rows.length, 1, 'the birthday itself stays on the list');
  return rows[0].inClass;
};
async function session(startsAt: string, status = 'scheduled') {
  return (await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status)
     values ('waunakee', 'All Ranks', $1::timestamptz, $1::timestamptz + interval '45 minutes', 20, $2) returning id`, [startsAt, status])).rows[0].id;
}
const book = (id: string, status = 'booked') => pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, $3)`, [id, MEMBER, status]);

before(async () => {
  bootstrapDatabase(DB);
  grantCrmApp();
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/' + DB });
  await migrate(pool);
  await pool.query('insert into families (id) values ($1)', [FAMILY]);
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status, birth_date) values ($1, $2, 'waunakee', 'Riley', 'Sample', 'active', '2015-12-25')`, [MEMBER, FAMILY]);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', 'Standard', 'taekwondo', 10000, 'monthly')`, [PLAN]);
  const membership = await pool.query(`insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', '2026-01-01', '2026-01-01') returning id`, [FAMILY, PLAN]);
  await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership.rows[0].id, MEMBER]);
  // The usual Friday class is on the weekly timetable.
  await pool.query(`insert into class_templates (location_id, program, title, weekday, start_local, duration_min, capacity) values ('waunakee', 'taekwondo', 'All Ranks', 5, '17:00', 45, 20)`);
});
after(async () => { await pool.end(); });
beforeEach(async () => {
  await pool.query('delete from attendance');
  await pool.query('delete from bookings');
  await pool.query('delete from class_sessions');
});

test('a holiday: the class is on the timetable but nothing runs, so no badge', async () => {
  assert.equal(await badge(), false);
});
test('a class runs but the student did not book: no badge', async () => {
  await session('2026-12-25T17:00:00-06:00');
  assert.equal(await badge(), false);
});
test('booked into a class that is on today: badge', async () => {
  await book(await session('2026-12-25T17:00:00-06:00'));
  assert.equal(await badge(), true);
});
test('a late class counts on the school’s own day, not the UTC day', async () => {
  await book(await session('2026-12-25T19:00:00-06:00'));
  assert.equal(await badge(), true);
  await pool.query('delete from bookings');
  await book(await session('2026-12-24T19:00:00-06:00'));
  assert.equal(await badge(), false);
});
test('a canceled class, a canceled booking, and a waitlist spot: no badge', async () => {
  await book(await session('2026-12-25T17:00:00-06:00', 'cancelled'));
  await book(await session('2026-12-25T17:00:00-06:00'), 'cancelled');
  await book(await session('2026-12-25T18:00:00-06:00'), 'waitlist');
  assert.equal(await badge(), false);
});
test('checked in without a booking: badge; marked absent: no badge', async () => {
  const mark = (status: string) => pool.query(`insert into attendance (member_id, location_id, attended_on, status, source) values ($1, 'waunakee', $2, $3::attendance_status, 'staff')`, [MEMBER, TODAY, status]);
  await mark('absent');
  assert.equal(await badge(), false);
  await pool.query('delete from attendance');
  await mark('present');
  assert.equal(await badge(), true);
});
