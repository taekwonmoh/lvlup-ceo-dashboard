/**
 * Cross-school class grants: listing, booking, scope, weekly cap, and no grant.
 * Invented people on a blank database. Nothing is charged or sent.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createServer } from 'node:http';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { createApp } from '../src/server.ts';
import { grantCoversClass, grantWeekMessage } from '../src/location-grant.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

const URL = 'postgres://crm:crm@127.0.0.1:5432/crm_cross_school_grant_test';
const SECRET = 'dev-only-secret';
process.env.CRM_TOKEN_SECRET = SECRET;
process.env.BOOKING_ENABLED = '1';
process.env.AUTHORIZENET_MODE = 'sandbox';

const root = dirname(fileURLToPath(import.meta.url));
let pool: pg.Pool;
let base = '';
let close: () => Promise<void>;

function token(role: 'admin' | 'guardian', extra: Record<string, unknown> = {}) {
  return signToken({
    role,
    email: role + '@example.test',
    locationIds: role === 'admin' ? [] : [],
    familyIds: [],
    memberId: null,
    canFinance: role === 'admin',
    ...extra,
  }, SECRET);
}

async function api(method: string, path: string, tok: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : {} };
}

let familyId = '';
let brandonId = '';
let membershipId = '';
let legacyMon = '';
let legacyWed = '';
let tigers = '';
let monSession = '';
let wedSession = '';
let otherSession = '';
let homeSession = '';
let homeSessionTwo = '';
let homeSessionThree = '';

before(async () => {
  bootstrapDatabase('crm_cross_school_grant_test');
  pool = new pg.Pool({ connectionString: URL });
  await migrate(pool);
  grantCrmApp();
  const app = createApp(pool);
  const server = createServer((req, res) => { void app.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  base = 'http://127.0.0.1:' + (typeof addr === 'object' && addr ? addr.port : 0);
  close = () => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));

  familyId = (await pool.query(`insert into families (display_name) values ('Coker') returning id`)).rows[0].id;
  await pool.query(`insert into guardians (email, first_name, last_name) values ('parent@example.test', 'Pat', 'Coker')`);
  const guardian = (await pool.query(`select id from guardians where email = 'parent@example.test'`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [familyId, guardian]);
  brandonId = (await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'deforest', 'Brandon', 'Coker', 'active') returning id`,
    [familyId],
  )).rows[0].id;
  const plan = (await pool.query(
    `insert into plans (location_id, name, program, amount_cents, interval) values ('deforest', 'Legacy', 'taekwondo', 6000, 'every_4_weeks') returning id`,
  )).rows[0].id;
  membershipId = (await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) values ($1, 'deforest', $2, 'active', '2026-01-01', '2026-01-01') returning id`,
    [familyId, plan],
  )).rows[0].id;
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membershipId, brandonId]);

  const template = async (title: string, weekday: number, start: string) => (await pool.query(
    `insert into class_templates (location_id, program, title, weekday, start_local, duration_min, capacity, active)
     values ('waunakee', 'taekwondo', $1, $2, $3::time, 45, 12, true) returning id`,
    [title, weekday, start],
  )).rows[0].id as string;
  legacyMon = await template('LVLUP - LEGACY', 1, '19:35');
  legacyWed = await template('LVLUP - LEGACY', 3, '19:00');
  tigers = await template('Tigers', 1, '17:00');

  const session = async (title: string, templateId: string | null, starts: string, school: string) => (await pool.query(
    `insert into class_sessions (location_id, template_id, title, starts_at, ends_at, capacity, waitlist_capacity, status, program)
     values ($1, $2, $3, $4::timestamptz, $4::timestamptz + interval '45 minutes', 12, 2, 'scheduled', 'taekwondo') returning id`,
    [school, templateId, title, starts],
  )).rows[0].id as string;
  // Monday Jan 4 2027 7:35 PM Chicago is 2027-01-05 01:35 UTC. Wednesday Jan 6 7:00 PM Chicago is 2027-01-07 01:00 UTC.
  monSession = await session('LVLUP - LEGACY', legacyMon, '2027-01-05T01:35:00Z', 'waunakee');
  wedSession = await session('LVLUP - LEGACY', legacyWed, '2027-01-07T01:00:00Z', 'waunakee');
  otherSession = await session('Tigers', tigers, '2027-01-04T23:00:00Z', 'waunakee');
  homeSession = await session('DeForest Tigers', null, '2027-01-05T23:00:00Z', 'deforest');
  homeSessionTwo = await session('DeForest Leaders', null, '2027-01-06T23:00:00Z', 'deforest');
  homeSessionThree = await session('DeForest Sparring', null, '2027-01-08T23:00:00Z', 'deforest');
});

after(async () => {
  if (close) await close();
  if (pool) await pool.end();
});

const parent = () => token('guardian', { familyIds: [familyId] });
const admin = () => token('admin');

test('a grant covers the named templates and the weekly message names Legacy', () => {
  const grant = {
    memberId: 'm', membershipId: 's', locationId: 'waunakee',
    classTemplateIds: ['mon', 'wed'], classNameMatch: 'Legacy', maxBookingsPerWeek: 1,
  };
  assert.equal(grantCoversClass(grant, { location_id: 'waunakee', template_id: 'mon', title: 'LVLUP - LEGACY' }), true);
  assert.equal(grantCoversClass(grant, { location_id: 'waunakee', template_id: 'tigers', title: 'Tigers' }), false);
  assert.equal(grantCoversClass(grant, { location_id: 'waunakee', template_id: 'other-legacy', title: 'LVLUP - LEGACY' }), false);
  assert.equal(grantCoversClass(grant, { location_id: 'deforest', template_id: 'mon', title: 'LVLUP - LEGACY' }), false);
  assert.equal(grantWeekMessage(grant), 'You can book 1 Legacy class per week at Waunakee.');
});

test('migration 321 is additive and can run twice', async () => {
  const sql = readFileSync(join(root, '../migrations/321_cross_school_class_grant.sql'), 'utf8');
  await pool.query(sql);
  const cols = await pool.query(
    `select column_name from information_schema.columns
      where table_name = 'membership_location_access' and column_name in ('class_template_ids', 'class_name_match', 'max_bookings_per_week')`,
  );
  assert.equal(cols.rowCount, 3);
});

test('with no grant the portal lists only the home school and refuses Waunakee', async () => {
  const schedule = await api('GET', '/v1/family/schedule?from=2027-01-04&to=2027-01-10', parent());
  assert.equal(schedule.status, 200, JSON.stringify(schedule.json));
  const ids = (schedule.json.sessions || []).map((row: { id: string }) => row.id);
  assert.equal(ids.includes(homeSession), true);
  assert.equal(ids.includes(monSession), false);
  const booked = await api('POST', '/v1/family/class-bookings', parent(), { sessionId: monSession, memberIds: [brandonId] });
  assert.equal(booked.status, 403);
  assert.equal(booked.json.error.code, 'wrong_school');
  assert.match(booked.json.error.message, /only book classes at their own school/);
});

test('staff can scope a Waunakee grant to the two Legacy classes and a weekly cap', async () => {
  const saved = await api('PUT', '/v1/members/' + brandonId + '/location-access', admin(), {
    grants: [{
      locationId: 'waunakee',
      classTemplateIds: [legacyMon, legacyWed],
      classNameMatch: 'Legacy',
      maxBookingsPerWeek: 1,
    }],
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.deepEqual(saved.json.locationIds, ['waunakee']);
  assert.equal(saved.json.grants[0].maxBookingsPerWeek, 1);
  assert.equal(saved.json.grants[0].classTemplateIds.length, 2);
  const read = await api('GET', '/v1/members/' + brandonId + '/location-access', admin());
  assert.equal(read.json.grants[0].classNameMatch, 'Legacy');
});

test('the portal lists the granted Legacy classes and labels them Waunakee', async () => {
  const schedule = await api('GET', '/v1/family/schedule?from=2027-01-04&to=2027-01-10', parent());
  const sessions = schedule.json.sessions as Array<{ id: string; locationId: string; title: string; eligibleMemberIds: string[] }>;
  const monday = sessions.find(row => row.id === monSession);
  const other = sessions.find(row => row.id === otherSession);
  assert.ok(monday, JSON.stringify(sessions));
  assert.equal(monday!.locationId, 'waunakee');
  assert.deepEqual(monday!.eligibleMemberIds, [brandonId]);
  assert.equal(other, undefined);
  assert.equal(sessions.some(row => row.id === homeSession), true);
});

test('the family can book one Legacy class, the other Waunakee class is refused, and the weekly cap holds', async () => {
  const booked = await api('POST', '/v1/family/class-bookings', parent(), { sessionId: monSession, memberIds: [brandonId] });
  assert.equal(booked.status, 200, JSON.stringify(booked.json));
  assert.equal(booked.json.booking.results[0].result, 'booked');

  const refused = await api('POST', '/v1/family/class-bookings', parent(), { sessionId: otherSession, memberIds: [brandonId] });
  assert.equal(refused.status, 200, JSON.stringify(refused.json));
  assert.equal(refused.json.booking.results[0].result, 'unavailable');
  assert.match(refused.json.booking.results[0].message, /not included/);

  const capped = await api('POST', '/v1/family/class-bookings', parent(), { sessionId: wedSession, memberIds: [brandonId] });
  assert.equal(capped.status, 200, JSON.stringify(capped.json));
  assert.equal(capped.json.booking.results[0].result, 'unavailable');
  assert.equal(capped.json.booking.results[0].message, 'You can book 1 Legacy class per week at Waunakee.');

  const reservations = await api('GET', '/v1/family/reservations', parent());
  const seat = (reservations.json.upcoming.bookings as Array<{ sessionId: string; id: string }>).find(row => row.sessionId === monSession);
  assert.ok(seat);
  const cancelled = await api('POST', '/v1/bookings/' + seat!.id + '/cancel', parent(), {});
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
});

test('Brandon keeps every DeForest class, and a staff Legacy booking uses the one Waunakee Legacy seat that week', async () => {
  const saved = await api('PUT', '/v1/members/' + brandonId + '/location-access', admin(), {
    grants: [{
      locationId: 'waunakee',
      classTemplateIds: [legacyMon, legacyWed],
      classNameMatch: 'Legacy',
      maxBookingsPerWeek: 1,
    }],
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  await pool.query(`update bookings set status = 'cancelled' where member_id = $1 and status in ('booked', 'waitlist')`, [brandonId]);

  const schedule = await api('GET', '/v1/family/schedule?from=2027-01-04&to=2027-01-10', parent());
  const listed = (schedule.json.sessions as Array<{ id: string; locationId: string }>).filter(row => row.locationId === 'deforest').map(row => row.id);
  assert.equal(listed.includes(homeSession) && listed.includes(homeSessionTwo) && listed.includes(homeSessionThree), true);

  const staffBooked = await api('POST', '/v1/bookings', admin(), { sessionId: monSession, memberIds: [brandonId] });
  assert.equal(staffBooked.status, 201, JSON.stringify(staffBooked.json));

  for (const sessionId of [homeSession, homeSessionTwo, homeSessionThree]) {
    const home = await api('POST', '/v1/family/class-bookings', parent(), { sessionId, memberIds: [brandonId] });
    assert.equal(home.status, 200, JSON.stringify(home.json));
    assert.equal(home.json.booking.results[0].result, 'booked', JSON.stringify(home.json));
  }

  const secondLegacy = await api('POST', '/v1/family/class-bookings', parent(), { sessionId: wedSession, memberIds: [brandonId] });
  assert.equal(secondLegacy.status, 200, JSON.stringify(secondLegacy.json));
  assert.equal(secondLegacy.json.booking.results[0].result, 'unavailable');
  assert.equal(secondLegacy.json.booking.results[0].message, 'You can book 1 Legacy class per week at Waunakee.');

  const other = await api('POST', '/v1/family/class-bookings', parent(), { sessionId: otherSession, memberIds: [brandonId] });
  assert.equal(other.status, 200, JSON.stringify(other.json));
  assert.equal(other.json.booking.results[0].result, 'unavailable');
  assert.match(other.json.booking.results[0].message, /not included/);

  const stillHome = await api('GET', '/v1/family/reservations', parent());
  const homeBooked = (stillHome.json.upcoming.bookings as Array<{ sessionId: string; status: string }>).filter(row => [homeSession, homeSessionTwo, homeSessionThree].includes(row.sessionId) && row.status === 'booked');
  assert.equal(homeBooked.length, 3);
});

test('staff UI names the other-school grant, the class picker, and the weekly cap', () => {
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  const ui = readFileSync(join(root, '../ui/location-access.js'), 'utf8');
  const html = readFileSync(join(root, '../index.html'), 'utf8');
  assert.match(staff, /CrmLocationAccess/);
  assert.match(staff, /locationAccessCtx/);
  assert.match(ui, /Classes at another school/);
  assert.match(ui, /Classes per week/);
  assert.match(ui, /classTemplateIds/);
  assert.match(html, /location-access\.js/);
});
