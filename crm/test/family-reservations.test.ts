/**
 * Live family reservations, schedule, and booking windows against Postgres.
 * Synthetic names only. BOOKING_ENABLED is turned on for this process.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createServer } from 'node:http';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { createApp } from '../src/server.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const URL = 'postgres://crm:crm@127.0.0.1:5432/crm_family_reservations_test';
const SECRET = 'dev-only-secret';
process.env.CRM_TOKEN_SECRET = SECRET;
process.env.AUTHORIZENET_MODE = 'sandbox';
process.env.BILLING_CHARGES_ENABLED = '0';
process.env.BOOKING_ENABLED = '1';
process.env.EVENT_REGISTRATION_ENABLED = '1';
process.env.GYMDESK_SETTINGS_ENABLED = '1';

let pool: pg.Pool;
let base = '';
let close: () => Promise<void>;

function token(role: 'admin' | 'staff' | 'guardian' | 'member', extra: Record<string, unknown> = {}) {
  return signToken({
    role,
    email: role + '@example.test',
    locationIds: role === 'staff' ? ['waunakee'] : [],
    familyIds: [],
    memberId: null,
    canFinance: role === 'admin',
    ...extra,
  }, SECRET);
}

async function api(method: string, path: string, tok?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(tok ? { authorization: 'Bearer ' + tok } : {}),
      'content-type': 'application/json',
    },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json: json as Record<string, any> };
}

before(async () => {
  bootstrapDatabase('crm_family_reservations_test');
  pool = new pg.Pool({ connectionString: URL });
  await migrate(pool);
  grantCrmApp();
  const app = createApp(pool);
  const server = createServer((req, res) => { void app.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  base = 'http://127.0.0.1:' + port;
  close = () => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
});

after(async () => {
  if (close) await close();
  if (pool) await pool.end();
});

test('family reservations include imported GymDesk rows and a new booking', async () => {
  const family = await pool.query(`insert into families (display_name) values ('Sample household') returning id`);
  const familyId = family.rows[0].id as string;
  const child = await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, status)
     values ($1, 'waunakee', 'Riley', 'Sample', '2016-04-02', 'active') returning id`,
    [familyId],
  );
  const memberId = child.rows[0].id as string;
  const guardian = token('guardian', { familyIds: [familyId], email: 'guardian@example.test' });
  const outsiderFamily = await pool.query(`insert into families (display_name) values ('Other household') returning id`);
  const outsider = token('guardian', { familyIds: [outsiderFamily.rows[0].id], email: 'other@example.test' });

  const upcomingStart = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
  const upcomingEnd = new Date(upcomingStart.getTime() + 45 * 60 * 1000);
  const pastStart = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
  const pastEnd = new Date(pastStart.getTime() + 45 * 60 * 1000);
  const upcoming = await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status, program)
     values ('waunakee', 'Imported class', $1, $2, 12, 4, 'scheduled', 'taekwondo') returning id`,
    [upcomingStart.toISOString(), upcomingEnd.toISOString()],
  );
  const past = await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status, program)
     values ('waunakee', 'Past class', $1, $2, 12, 4, 'scheduled', 'taekwondo') returning id`,
    [pastStart.toISOString(), pastEnd.toISOString()],
  );
  await pool.query(
    `insert into bookings (session_id, kind, member_id, status, source)
     values ($1, 'member', $2, 'booked', 'gymdesk_import')`,
    [upcoming.rows[0].id, memberId],
  );
  await pool.query(
    `insert into bookings (session_id, kind, member_id, status, source)
     values ($1, 'member', $2, 'booked', 'gymdesk_import')`,
    [past.rows[0].id, memberId],
  );

  const event = await pool.query(
    `insert into events (location_id, name, event_type, starts_on, published, member_price_cents)
     values ('waunakee', 'Sample clinic', 'clinic', $1, true, 0) returning id`,
    [upcomingStart.toISOString().slice(0, 10)],
  );
  await pool.query(
    `insert into event_registrations (event_id, member_id, family_id, status, source)
     values ($1, $2, $3, 'registered', 'gymdesk_import')`,
    [event.rows[0].id, memberId, familyId],
  );

  const listed = await api('GET', '/v1/family/reservations', guardian);
  assert.equal(listed.status, 200, JSON.stringify(listed.json));
  const upcomingBookings = listed.json.upcoming.bookings as Array<{ title: string; source: string; confirmed: boolean }>;
  const pastBookings = listed.json.past.bookings as Array<{ title: string; source: string }>;
  assert.equal(upcomingBookings.some(row => row.title === 'Imported class' && row.source === 'gymdesk_import' && row.confirmed), true);
  assert.equal(pastBookings.some(row => row.title === 'Past class' && row.source === 'gymdesk_import'), true);
  assert.equal((listed.json.upcoming.events as Array<{ source: string }>).some(row => row.source === 'gymdesk_import'), true);

  const hidden = await api('GET', '/v1/family/reservations', outsider);
  assert.equal(hidden.status, 200);
  assert.equal(hidden.json.upcoming.bookings.length, 0);

  const liveSessionStart = new Date(Date.now() + 6 * 24 * 60 * 60 * 1000);
  const liveSessionEnd = new Date(liveSessionStart.getTime() + 45 * 60 * 1000);
  const liveSession = await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status, program)
     values ('waunakee', 'Live class', $1, $2, 12, 4, 'scheduled', 'taekwondo') returning id`,
    [liveSessionStart.toISOString(), liveSessionEnd.toISOString()],
  );
  const booked = await api('POST', '/v1/family/class-bookings', guardian, {
    sessionId: liveSession.rows[0].id,
    memberIds: [memberId],
  });
  assert.equal(booked.status, 200, JSON.stringify(booked.json));
  assert.equal(booked.json.booking.persisted, true);
  assert.equal(booked.json.booking.results[0].result, 'booked');

  const after = await api('GET', '/v1/family/reservations', guardian);
  assert.equal((after.json.upcoming.bookings as Array<{ title: string; source: string | null }>).some(row => row.title === 'Live class' && row.source == null), true);

  const schedule = await api('GET', '/v1/family/schedule?from=2026-01-01&to=2028-01-01', guardian);
  assert.equal(schedule.status, 200);
  assert.equal((schedule.json.sessions as Array<{ id: string }>).some(row => row.id === liveSession.rows[0].id), true);

  const bookingId = booked.json.booking.results[0].bookingId;
  const cancelled = await api('POST', '/v1/class-bookings/' + bookingId + '/cancel', guardian, {});
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
  assert.equal(cancelled.json.cancelled, true);
});

test('booking windows and Go Ninja member-cancel block are enforced', async () => {
  const family = await pool.query(`insert into families (display_name) values ('Window household') returning id`);
  const familyId = family.rows[0].id as string;
  const child = await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, status)
     values ($1, 'waunakee', 'Avery', 'Sample', '2015-02-02', 'active') returning id`,
    [familyId],
  );
  const memberId = child.rows[0].id as string;
  const guardian = token('guardian', { familyIds: [familyId] });
  const admin = token('admin', { locationIds: ['waunakee', 'goninjaW'] });

  await pool.query(
    `insert into gymdesk_settings (location_id, settings, updated_at)
     values ('waunakee', $1::jsonb, now())
     on conflict (location_id) do update set settings = gymdesk_settings.settings || excluded.settings`,
    [JSON.stringify({ booking: { limitFutureBooking: true, daysInAdvance: 2, bookingCutoffHours: 0, allowBookAfterStart: false, allowMemberCancel: true, cancelNoticeHours: 0.2 } })],
  );

  const farStart = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
  const far = await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status)
     values ('waunakee', 'Far class', $1, $2, 8, 2, 'scheduled') returning id`,
    [farStart.toISOString(), new Date(farStart.getTime() + 45 * 60 * 1000).toISOString()],
  );
  const tooFar = await api('POST', '/v1/class-bookings', guardian, { sessionId: far.rows[0].id, memberId });
  assert.equal(tooFar.status, 409, JSON.stringify(tooFar.json));
  assert.equal(tooFar.json.error.code, 'booking_too_far');

  const started = new Date(Date.now() - 10 * 60 * 1000);
  const closed = await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status)
     values ('waunakee', 'Started class', $1, $2, 8, 2, 'scheduled') returning id`,
    [started.toISOString(), new Date(started.getTime() + 45 * 60 * 1000).toISOString()],
  );
  const afterStart = await api('POST', '/v1/class-bookings', guardian, { sessionId: closed.rows[0].id, memberId });
  assert.equal(afterStart.status, 409);
  assert.equal(afterStart.json.error.code, 'booking_closed');

  const ninja = await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, status)
     values ($1, 'goninjaW', 'Indy', 'Sample', '2016-05-05', 'active') returning id`,
    [familyId],
  );
  const ninjaStart = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000);
  const ninjaSession = await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status)
     values ('goninjaW', 'Ninja class', $1, $2, 8, 2, 'scheduled') returning id`,
    [ninjaStart.toISOString(), new Date(ninjaStart.getTime() + 45 * 60 * 1000).toISOString()],
  );
  const ninjaBook = await api('POST', '/v1/class-bookings', guardian, { sessionId: ninjaSession.rows[0].id, memberId: ninja.rows[0].id });
  assert.equal(ninjaBook.status, 201, JSON.stringify(ninjaBook.json));
  const blocked = await api('POST', '/v1/class-bookings/' + ninjaBook.json.id + '/cancel', guardian, {});
  assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
  assert.equal(blocked.json.error.code, 'member_cancel_disabled');
  const staffCancel = await api('POST', '/v1/class-bookings/' + ninjaBook.json.id + '/cancel', admin, {});
  assert.equal(staffCancel.status, 200, JSON.stringify(staffCancel.json));
});

test('Settings -> Bookings save round-trips days in advance', async () => {
  const admin = token('admin');
  const current = await api('GET', '/v1/gymdesk-settings?locationId=waunakee', admin);
  assert.equal(current.status, 200);
  const settings = current.json.settings || { booking: {} };
  settings.booking = { ...(settings.booking || {}), limitFutureBooking: true, daysInAdvance: 9, cancelNoticeUnit: 'hours', cancelNoticeValue: 0.2, cancelNoticeHours: 0.2 };
  const saved = await api('PUT', '/v1/gymdesk-settings', admin, { locationId: 'waunakee', settings });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.persisted, true);
  const again = await api('GET', '/v1/gymdesk-settings?locationId=waunakee', admin);
  assert.equal(again.json.settings.booking.daysInAdvance, 9);
  assert.equal(again.json.settings.booking.limitFutureBooking, true);
});

test('paid family event registration stays closed while charges are off', async () => {
  const family = await pool.query(`insert into families (display_name) values ('Paid household') returning id`);
  const familyId = family.rows[0].id as string;
  const child = await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, status)
     values ($1, 'waunakee', 'Parker', 'Sample', '2018-01-01', 'active') returning id`,
    [familyId],
  );
  const event = await pool.query(
    `insert into events (location_id, name, event_type, starts_on, published, member_price_cents)
     values ('waunakee', 'Paid clinic', 'clinic', '2027-01-10', true, 2500) returning id`,
  );
  const guardian = token('guardian', { familyIds: [familyId] });
  const paid = await api('POST', '/v1/family/event-registrations', guardian, {
    eventId: event.rows[0].id,
    memberIds: [child.rows[0].id],
  });
  assert.equal(paid.status, 409, JSON.stringify(paid.json));
  assert.equal(paid.json.error.code, 'charges_disabled');
});
