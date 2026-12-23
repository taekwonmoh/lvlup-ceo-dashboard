/**
 * Booked classes count as attendance credit without a QR check-in.
 * Historical check-ins still count, and a session with both records counts once.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { countClassCredits, uniqueClassCredits } from '../src/class-credit.ts';
import { migrate } from '../src/migrate.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const root = dirname(fileURLToPath(import.meta.url));
const URL = 'postgres://crm:crm@127.0.0.1:5432/crm_class_credit_test';

test('booked classes count once even when a historical check-in exists for the same session', () => {
  assert.equal(uniqueClassCredits([
    { on: '2026-12-01', sessionId: 'sess-a' },
  ]), 1);
  assert.equal(uniqueClassCredits([
    { on: '2026-12-01', sessionId: 'sess-a' },
    { on: '2026-12-01', sessionId: 'sess-a' },
  ]), 1);
  assert.equal(uniqueClassCredits([
    { on: '2026-12-01', sessionId: 'sess-a' },
    { on: '2026-12-01', sessionId: null },
  ]), 1);
  assert.equal(uniqueClassCredits([
    { on: '2026-12-01', sessionId: 'sess-a' },
    { on: '2026-12-02', sessionId: null },
  ]), 2);
  assert.equal(uniqueClassCredits([
    { on: '2026-12-01', sessionId: 'sess-a' },
    { on: '2026-12-01', sessionId: 'sess-b' },
  ]), 2);
});

test('staff CRM no longer offers QR check-in or a class kiosk launcher', () => {
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  const studio = readFileSync(join(root, '../ui/studio-ops.js'), 'utf8');
  const scheduler = readFileSync(join(root, '../ui/class-scheduler.js'), 'utf8');
  assert.equal(staff.includes('Lobby QR'), false);
  assert.equal(staff.includes('Lock kiosk'), false);
  assert.equal(studio.includes('Lobby QR'), false);
  assert.equal(studio.includes('Fast Class Check-In'), false);
  assert.equal(studio.includes('Simulate scan'), false);
  assert.equal(scheduler.includes('Kiosk check-in'), false);
});

let pool: pg.Pool;

before(async () => {
  bootstrapDatabase('crm_class_credit_test');
  pool = new pg.Pool({ connectionString: URL });
  await migrate(pool);
  grantCrmApp();
});

after(async () => {
  if (pool) await pool.end();
});

async function seedMember() {
  const family = await pool.query(`insert into families (display_name) values ('Sample credit household') returning id`);
  const member = await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, status)
     values ($1, 'waunakee', 'Riley', 'Sample', 'active') returning id`,
    [family.rows[0].id],
  );
  return { familyId: family.rows[0].id as string, memberId: member.rows[0].id as string };
}

async function seedSession(startsAt: string, status = 'scheduled') {
  const ends = new Date(Date.parse(startsAt) + 45 * 60 * 1000).toISOString();
  const session = await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status)
     values ('waunakee', 'Beginners', $1::timestamptz, $2::timestamptz, 12, $3) returning id`,
    [startsAt, ends, status],
  );
  return session.rows[0].id as string;
}

test('an occurred booking counts as class credit, and a matching check-in does not double it', async () => {
  const { familyId, memberId } = await seedMember();
  const past = await seedSession('2026-12-01T22:00:00.000Z');
  await pool.query(
    `insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`,
    [past, memberId],
  );
  assert.equal(await countClassCredits(pool, memberId), 1);

  await pool.query(
    `insert into attendance (session_id, member_id, location_id, attended_on, status, source)
     values ($1, $2, 'waunakee', '2026-12-01', 'present', 'qr_scan')`,
    [past, memberId],
  );
  await pool.query(
    `insert into checkins (member_id, family_id, location_id, checkin_on, source, class_session_id, dedupe_key)
     values ($1, $2, 'waunakee', '2026-12-01', 'qr', $3, $4)`,
    [memberId, familyId, past, 'sess:' + memberId + ':' + past],
  );
  assert.equal(await countClassCredits(pool, memberId), 1);

  const future = await seedSession('2027-06-15T22:00:00.000Z');
  await pool.query(
    `insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`,
    [future, memberId],
  );
  assert.equal(await countClassCredits(pool, memberId), 1);

  const cancelledClass = await seedSession('2026-12-02T22:00:00.000Z', 'cancelled');
  await pool.query(
    `insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`,
    [cancelledClass, memberId],
  );
  const cancelledBooking = await seedSession('2026-12-03T22:00:00.000Z');
  await pool.query(
    `insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'cancelled')`,
    [cancelledBooking, memberId],
  );
  assert.equal(await countClassCredits(pool, memberId), 1);

  await pool.query(
    `insert into attendance (member_id, location_id, attended_on, status, source)
     values ($1, 'waunakee', '2026-11-20', 'present', 'import')`,
    [memberId],
  );
  assert.equal(await countClassCredits(pool, memberId), 2);
  assert.equal(await countClassCredits(pool, memberId, '2026-12-01'), 1);
});
