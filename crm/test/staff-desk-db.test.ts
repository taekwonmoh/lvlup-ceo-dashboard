/**
 * The front desk's own writes and counts against a blank database: check-in, undo, today's
 * number, last class, class roster, and booking a member. Invented people, no network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_staff_desk';
const SECRET = 'test-only-secret';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAMILY, OTHER_FAMILY, PLAN, CREDIT_PLAN, ANA, BEN, HELD, FAR, CLASS_NOW, CLASS_LATER] =
  Array.from({ length: 10 }, (_, i) => uuid(i + 1));
const today = chicagoToday();
let pool: pg.Pool;

const env = (over: Partial<CrmWorkerEnv> = {}) => ({
  AUTHORIZENET_MODE: 'sandbox', BILLING_CHARGES_ENABLED: '1', CHECKIN_ENABLED: '1', CRM_TOKEN_SECRET: SECRET,
  CRM_ALLOW_LOCAL_TOKENS: '1', ...over,
}) as CrmWorkerEnv;

function login(platformRole: string, schools = ['waunakee']) {
  return signToken({
    role: platformRole === 'owner' ? 'admin' : 'staff', platformRole, email: platformRole + '@example.test', locationIds: schools,
    familyIds: [], memberId: null, canFinance: false,
  } as never, SECRET);
}
const DESK = login('front_desk');

async function api(method: string, path: string, body?: unknown, token = DESK, over: Partial<CrmWorkerEnv> = {}) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: body == null ? undefined : JSON.stringify(body),
  }), env(over), undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}
const checkIn = (memberId: string, extra: Record<string, unknown> = {}) =>
  api('POST', '/v1/checkins', { memberId, locationId: 'waunakee', source: 'staff', ...extra });
const count = async (sql: string, params: unknown[] = []) => Number((await pool.query(sql, params)).rows[0].n);

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1), ($2)`, [FAMILY, OTHER_FAMILY]);
  await pool.query(
    `insert into plans (id, location_id, name, program, amount_cents, interval, sessions_per_period) values
       ($1, 'waunakee', 'Standard', 'taekwondo', 17900, 'monthly', null), ($2, 'waunakee', 'One class', 'taekwondo', 4000, 'monthly', 1)`,
    [PLAN, CREDIT_PLAN],
  );
  const people: Array<[string, string, string, string, string, string]> = [
    [ANA, FAMILY, 'waunakee', 'Ana', PLAN, 'active'], [BEN, FAMILY, 'waunakee', 'Ben', CREDIT_PLAN, 'active'],
    [HELD, OTHER_FAMILY, 'waunakee', 'Hal', PLAN, 'active'], [FAR, OTHER_FAMILY, 'verona', 'Fay', PLAN, 'active'],
  ];
  for (const [index, [id, family, school, first, plan, status]] of people.entries()) {
    await pool.query(
      `insert into members (id, family_id, location_id, first_name, last_name, birth_date, status) values ($1, $2, $3, $4, 'Alder', '2016-01-01', 'active')`,
      [id, family, school, first],
    );
    await pool.query(
      `insert into memberships (id, family_id, plan_id, location_id, status, started_on, anchor_on, billing_starts_on_first_checkin)
       values ($1, $2, $3, $4, $5, $6::date - 40, $6::date - 40, true)`,
      [uuid(100 + index), family, plan, school, status, today],
    );
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [uuid(100 + index), id]);
  }
  await pool.query(
    `insert into holds (membership_id, start_on, end_on, status, reason) values ($1, $2::date - 5, $2::date + 20, 'active', 'injury')`, [uuid(102), today],
  );
  // Today's class lasts until midnight: one that is over cannot be booked, and these tests also run in the evening.
  await pool.query(
    `insert into class_sessions (id, location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status) values
       ($1, 'waunakee', 'Color belts', ($3::date + time '17:00') at time zone 'America/Chicago', ($3::date + time '23:59:59') at time zone 'America/Chicago', 12, 2, 'scheduled'),
       ($2, 'waunakee', 'Small class', ($3::date + 1 + time '17:00') at time zone 'America/Chicago', ($3::date + 1 + time '17:45') at time zone 'America/Chicago', 8, 1, 'scheduled')`,
    [CLASS_NOW, CLASS_LATER, today],
  );
});
beforeEach(async () => {
  for (const table of ['checkins', 'attendance', 'imported_checkins', 'bookings', 'session_credit_ledger', 'registration_block_overrides']) await pool.query(`delete from ${table}`);
  await pool.query(`update memberships set first_checkin_at = null`);
  await pool.query(`update recurring_billing_config set enabled = false, dry_run = true`);
});
after(async () => { await pool.end(); });

test('the lead report counts an evening lead on its own day', async () => {
  await pool.query(`insert into leads (location_id, guardian_name, child_name, created_at) values ('deforest', 'Pat Sample', 'Late Sample', '2026-12-31T19:30:00-06')`);
  const leads = async (from: string, to: string) =>
    (await api('GET', `/v1/reports/funnel?locationId=deforest&from=${from}&to=${to}`, undefined, login('owner', []))).json.leads;
  assert.deepEqual([await leads('2026-12-01', '2026-12-31'), await leads('2027-01-01', '2027-01-31')], [1, 0]);
});

test('an evening lead is listed, and an evening invoice ages, by the school day', async () => {
  // 7:30 in the evening here is already the next day in UTC.
  await pool.query(`insert into leads (location_id, guardian_name, child_name, trial_on, created_at) values
    ('deforest', 'Pat Sample', 'Evening Sample', null, '2026-11-30T19:30:00-06'), ('deforest', 'Pat Sample', 'Morning Sample', '2026-12-01', '2026-11-29T09:00:00-06')`);
  const { rows } = (await api('GET', '/v1/members/pipeline?status=leads&locationId=deforest', undefined, login('owner', []))).json;
  assert.deepEqual(rows.map((row: any) => row.name).filter((name: string) => /Morning|Evening/.test(name)), ['Morning Sample', 'Evening Sample']);
  await pool.query(`insert into invoices (location_id, family_id, status, total_cents, created_at) values ('waunakee', $1, 'open', 5000, '2026-11-30T19:30:00-06')`, [FAMILY]);
  const aging = (await api('GET', '/v1/reports/ar-aging?locationId=waunakee&asOf=2026-12-31', undefined, login('owner', []))).json;
  await pool.query(`delete from invoices where family_id = $1`, [FAMILY]);
  // 31 days old. By the UTC date it is 30.
  assert.deepEqual(aging.report.buckets.filter((row: any) => row.count).map((row: any) => row.bucket), ['31-60'], JSON.stringify(aging));
});

test('a check-in is saved once, counts today, and becomes the last class', async () => {
  const first = await checkIn(ANA);
  assert.equal(first.status, 201);
  assert.equal(first.json.result, 'recorded');
  const again = await checkIn(ANA);
  assert.equal(again.status, 200);
  assert.equal(again.json.result, 'duplicate');
  assert.equal(again.json.checkedInAt, first.json.checkedInAt);
  const board = await api('GET', '/v1/desk/today');
  assert.equal(board.json.attendanceToday, 1);
  assert.equal(board.json.recentCheckins[0].firstName, 'Ana');
  assert.equal(board.json.recentCheckins[0].at, first.json.checkedInAt);
  const profile = (await api('GET', '/v1/desk/members/' + ANA)).json.profile;
  assert.equal(profile.lastClassOn, today);
  assert.deepEqual([profile.totalClasses, profile.classesLast30], [1, 1]);
});

test('an evening class is on its own day in Attendance on the profile', async () => {
  const evening = (await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status)
     values ('waunakee', 'Evening class', '2026-12-29T18:30:00-06', '2026-12-29T19:15:00-06', 12, 'scheduled') returning id`)).rows[0].id;
  await pool.query(`insert into bookings (session_id, member_id, status, kind) values ($1, $2, 'booked', 'member')`, [evening, ANA]);
  const { attendance } = (await api('GET', '/v1/desk/members/' + ANA)).json;
  assert.deepEqual(attendance.filter((row: any) => row.className === 'Evening class').map((row: any) => row.date), ['2026-12-29']);
});

test('one person counts once a day, whichever of the three places it was written', async () => {
  await checkIn(ANA);
  await checkIn(ANA, { sessionId: CLASS_NOW });
  await pool.query(`insert into attendance (session_id, member_id, location_id, attended_on, status, source) values ($1, $2, 'waunakee', $3, 'present', 'staff')`, [CLASS_NOW, ANA, today]);
  await pool.query(`insert into attendance (session_id, member_id, location_id, attended_on, status, source) values ($1, $2, 'waunakee', $3, 'absent', 'staff')`, [CLASS_NOW, HELD, today]);
  await pool.query(
    `insert into imported_checkins (location_id, gymdesk_member_id, member_id, gymdesk_ref, checkin_on, class_name) values
       ('waunakee', '1', $1, 'a', $3, 'Old'), ('waunakee', '1', $1, 'b', $3::date - 1, 'Old'), ('waunakee', '2', $2, 'c', $3, 'Old')`,
    [ANA, BEN, today],
  );
  const board = (await api('GET', '/v1/desk/today')).json;
  assert.equal(board.attendanceToday, 2);
  assert.equal(board.recentCheckins.filter((row: any) => row.firstName === 'Ana' && row.date === today).length, 1);
  assert.equal((await api('GET', '/v1/desk/members/' + ANA)).json.profile.totalClasses, 2);
});

test('a hold, another school, an unknown person and a switched-off check-in save nothing', async () => {
  const held = await checkIn(HELD);
  assert.deepEqual([held.status, held.json.error.code], [409, 'membership_frozen']);
  const far = await checkIn(FAR);
  assert.deepEqual([far.status, far.json.error.code], [409, 'inactive_membership']);
  assert.equal((await checkIn(uuid(999))).status, 404);
  assert.equal((await api('POST', '/v1/checkins', { memberId: FAR, locationId: 'verona', source: 'staff' })).status, 404);
  assert.equal((await api('POST', '/v1/checkins', { memberId: ANA, locationId: 'waunakee' }, DESK, { CHECKIN_ENABLED: '0' })).status, 503);
  assert.equal(await count(`select count(*)::int as n from checkins`), 0);
  // Staff who know the family is back can still let them in.
  assert.equal((await checkIn(HELD, { checkinOverride: true })).status, 201);
});

test('a check-in can be undone today, and only by staff at that school', async () => {
  const { json } = await checkIn(ANA);
  assert.equal(await count(`select count(*)::int as n from memberships where first_checkin_at is not null`), 1);
  assert.equal((await api('DELETE', '/v1/checkins/' + json.id, null, login('front_desk', ['verona']))).status, 404);
  const undone = await api('DELETE', '/v1/checkins/' + json.id);
  assert.deepEqual([undone.status, undone.json.undone], [200, true]);
  assert.equal(await count(`select count(*)::int as n from checkins`), 0);
  // The mistake must not start this family's billing.
  assert.equal(await count(`select count(*)::int as n from memberships where first_checkin_at is not null`), 0);
  assert.equal((await api('DELETE', '/v1/checkins/' + json.id)).status, 404);
  assert.equal(await count(`select count(*)::int as n from audit_log where action = 'checkin.undo' and entity_id = $1`, [ANA]), 1);
  const old = await checkIn(ANA);
  await pool.query(`update checkins set checkin_on = checkin_on - 1 where id = $1`, [old.json.id]);
  assert.equal((await api('DELETE', '/v1/checkins/' + old.json.id)).json.error.code, 'not_today');
});

test('undo keeps a billing start that an earlier visit set', async () => {
  await pool.query(`update memberships set first_checkin_at = (($1::date - 9)::timestamp at time zone 'America/Chicago') where id = $2`, [today, uuid(100)]);
  const { json } = await checkIn(ANA);
  await api('DELETE', '/v1/checkins/' + json.id);
  assert.equal(await count(`select count(*)::int as n from memberships where first_checkin_at is not null`), 1);
});

test('the class roster says who is booked, who is waiting, and who is in', async () => {
  await api('POST', '/v1/sessions/' + CLASS_NOW + '/bookings', { memberId: ANA });
  await checkIn(ANA, { sessionId: CLASS_NOW });
  const roster = (await api('GET', '/v1/schedule/sessions/' + CLASS_NOW + '/roster')).json.roster;
  assert.equal(roster.length, 1);
  assert.equal(roster[0].memberId, ANA);
  assert.ok(roster[0].checkedInAt);
  await pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'waitlist')`, [CLASS_NOW, BEN]);
  const list = (await api('GET', `/v1/schedule/sessions?from=${today}&through=${today}`)).json.sessions;
  const row = list.find((item: any) => item.id === CLASS_NOW);
  assert.deepEqual([row.booked, row.waitlisted], [1, 1]);
});

test('the desk books a member with no card on file while GymDesk still bills', async () => {
  const booked = await api('POST', '/v1/sessions/' + CLASS_NOW + '/bookings', { memberId: ANA });
  assert.equal(booked.status, 201);
  assert.equal(booked.json.bookings[0].status, 'booked');
  const twice = await api('POST', '/v1/sessions/' + CLASS_NOW + '/bookings', { memberId: ANA });
  assert.deepEqual([twice.status, twice.json.error.code], [409, 'already_booked']);
});

test('once this CRM bills, the desk needs a card, and a lead can book with a reason', async () => {
  await pool.query(`update recurring_billing_config set enabled = true, dry_run = false`);
  await pool.query(`update merchant_accounts set environment = 'live', tuition_billing_on = true, billing_paused = false, billing_start_on = $1::date - 1 where location_id = 'waunakee'`, [today]);
  const live = { AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1' } as Partial<CrmWorkerEnv>;
  const path = '/v1/sessions/' + CLASS_NOW + '/bookings';
  assert.equal((await api('POST', path, { memberId: ANA, overrideReason: 'They asked nicely at the desk' }, DESK, live)).json.error.code, 'no_payment_method');
  const lead = login('school_lead');
  assert.equal((await api('POST', path, { memberId: ANA }, lead, live)).json.error.code, 'override_reason_required');
  assert.equal(await count(`select count(*)::int as n from bookings`), 0);
  assert.equal((await api('POST', path, { memberId: ANA, overrideReason: 'Paying at the desk today' }, lead, live)).status, 201);
  assert.equal(await count(`select count(*)::int as n from registration_block_overrides`), 1);
});

test('a refused booking saves no seat for anyone and uses no class credit', async () => {
  const path = '/v1/sessions/' + CLASS_NOW + '/bookings';
  const mixed = await api('POST', path, { memberIds: [BEN, HELD] });
  assert.deepEqual([mixed.status, mixed.json.error.code], [409, 'membership_frozen']);
  assert.equal(await count(`select count(*)::int as n from bookings`), 0);
  assert.equal(await count(`select coalesce(sum(used), 0)::int as n from session_credit_ledger`), 0);
  assert.equal((await api('POST', path, { memberId: BEN })).status, 201);
  const none = await api('POST', '/v1/sessions/' + CLASS_LATER + '/bookings', { memberId: BEN });
  assert.equal(await count(`select coalesce(sum(used), 0)::int as n from session_credit_ledger`), 1, JSON.stringify(none.json));
  assert.equal(none.json.error.code, 'session_credits');
  assert.equal(await count(`select count(*)::int as n from bookings where session_id = $1`, [CLASS_LATER]), 0);
  await pool.query(`update class_sessions set status = 'cancelled' where id = $1`, [CLASS_LATER]);
  assert.equal((await api('POST', '/v1/sessions/' + CLASS_LATER + '/bookings', { memberId: ANA })).json.error.code, 'session_closed');
  await pool.query(`update class_sessions set status = 'scheduled' where id = $1`, [CLASS_LATER]);
  assert.equal((await api('POST', '/v1/sessions/' + CLASS_LATER + '/bookings', { memberId: ANA }, login('school_lead', ['verona']))).status, 404);
});

test('sample-data importers and promo codes are for an admin', async () => {
  for (const path of ['/v1/imports/gymdesk', '/v1/tasks/import', '/v1/staff-schedule/import', '/v1/promo-codes']) {
    assert.equal((await api('POST', path, {})).status, 403, path);
  }
});

test('a member in two memberships is one row in the pipeline, and event dates are plain days', async () => {
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [uuid(101), ANA]);
  const people = (await api('GET', '/v1/members/pipeline?status=active')).json;
  assert.equal(people.rows.filter((row: any) => row.id === ANA || row.memberId === ANA).length, 1);
  await pool.query(`delete from membership_members where membership_id = $1 and member_id = $2`, [uuid(101), ANA]);
  await pool.query(`insert into events (location_id, name, event_type, starts_on, ends_on) values ('waunakee', 'Camp', 'camp', '2027-01-04', '2027-01-05')`);
  const events = (await api('GET', '/v1/events/admin', undefined, DESK, { EVENTS_WRITE_ENABLED: '1' })).json.events.filter((row: any) => row.name === 'Camp');
  assert.deepEqual([events[0].starts_on, events[0].ends_on], ['2027-01-04', '2027-01-05']);
});

const [PARENT, STEP] = [uuid(40), uuid(41)];
async function parents() {
  await pool.query(`delete from guardian_families`);
  await pool.query(`delete from guardians`);
  await pool.query(
    `insert into guardians (id, email, first_name, last_name, phone) values
       ($1, 'pat@example.test', 'Pat', 'Alder', '+16085550101'), ($2, 'sam@example.test', 'Sam', 'Other', '+16085550199')`, [PARENT, STEP],
  );
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer'), ($3, $4, 'payer')`, [FAMILY, PARENT, OTHER_FAMILY, STEP]);
}

test('Find works from a parent name or phone number, and never sends the number back', async () => {
  await parents();
  const names = async (q: string) => (await api('GET', '/v1/members/search?q=' + encodeURIComponent(q))).json.members;
  assert.deepEqual((await names('Pat Al')).map((row: any) => row.name), ['Ana Alder', 'Ben Alder']);
  const byPhone = await names('(608) 555-0101');
  assert.deepEqual(byPhone.map((row: any) => row.name), ['Ana Alder', 'Ben Alder']);
  assert.deepEqual([byPhone[0].parent, byPhone[0].status], ['Pat Alder', 'active']);
  assert.equal(JSON.stringify(byPhone).includes('555-0101') || JSON.stringify(byPhone).includes('6085550101'), false);
  assert.equal(byPhone.some((row: any) => 'phone' in row || 'email' in row), false);
  // Three digits would list half the school.
  assert.deepEqual(await names('608'), []);
  // The other family's students are at this school and at one this login cannot see.
  assert.deepEqual((await names('555-0199')).map((row: any) => row.name), ['Hal Alder']);
});

test('the desk fixes a parent phone; only a lead changes the email they sign in with', async () => {
  await parents();
  const path = '/v1/desk/members/' + ANA + '/guardians/' + PARENT;
  const phone = await api('PATCH', path, { phone: '608.555.0177' });
  assert.equal(phone.status, 200);
  assert.deepEqual([phone.json.changedFields, phone.json.guardian.phone], [['phone'], '+16085550177']);
  assert.equal((await api('PATCH', path, { phone: '12' })).json.error.code, 'bad_phone');
  // The form sends the whole card back. An email that did not change is not a change.
  assert.equal((await api('PATCH', path, { phone: '6085550177', email: 'pat@example.test' })).status, 200);
  assert.equal((await api('PATCH', path, { email: 'new@example.test' })).status, 403);
  const lead = login('school_lead');
  assert.equal((await api('PATCH', path, { email: 'SAM@example.test' }, lead)).json.error.code, 'email_in_use');
  assert.equal((await api('PATCH', path, { email: '' }, lead)).json.error.code, 'bad_email');
  assert.equal((await api('PATCH', path, { email: 'New@example.test' }, lead)).json.guardian.email, 'new@example.test');
  assert.equal(await count(`select count(*)::int as n from profile_audit where action = 'guardian.edit' and entity_id = $1`, [PARENT]), 2);
  // Another family's parent, and another school's login.
  assert.equal((await api('PATCH', '/v1/desk/members/' + ANA + '/guardians/' + STEP, { phone: '6085550111' })).status, 404);
  assert.equal((await api('PATCH', path, { phone: '6085550111' }, login('school_lead', ['verona']))).status, 404);
  assert.equal(await count(`select count(*)::int as n from guardians where phone = '+16085550111'`), 0);
});

test('Today counts families with a failed payment once, and only for staff who can see billing', async () => {
  const add = (n: number, member: string, school: string, status = 'open') => pool.query(
    `insert into billing_dunning (membership_id, member_id, location_id, invoice_number, attempt, first_failed_on, last_attempt_on, status, membership_status)
     values ($1, $2, $3, $4, 1, $5, $5, $6, 'active')`, ['ms-' + n, member, school, 'T-' + n, today, status],
  );
  await add(1, ANA, 'waunakee');
  await add(2, BEN, 'waunakee');
  await add(3, HELD, 'waunakee', 'resolved');
  await add(4, FAR, 'verona');
  assert.equal((await api('GET', '/v1/desk/today')).json.failedPayments, 1);
  assert.equal((await api('GET', '/v1/desk/today', undefined, login('owner', []))).json.failedPayments, 2);
  await pool.query(`delete from billing_dunning`);
});

test('a lead that comes in after 6 PM counts on that day and in that month', async () => {
  await pool.query(`insert into leads (location_id, guardian_name, child_name, pipeline_status, created_at) values ('verona', 'Pat Sample', 'Late Sample', 'trial_booked', '2026-12-31T19:30:00-06')`);
  const board = (await api('GET', '/v1/desk/today?asOf=2026-12-31&locationId=verona', undefined, login('owner', []))).json;
  const december = (rows: any[]) => rows.find(row => row.key === '2026-12');
  // No class and no date, so no trial is coming in the next seven days. The month still counts the lead as a trial.
  assert.equal(board.trialsThisWeek, 0);
  assert.deepEqual([december(board.months)?.trials, december(board.months)?.leads], [1, 1]);
});

test('a profile sends the address in parts, so an edit can change one of them', async () => {
  await pool.query(`update members set address_line1 = '1 Oak St', address_city = 'Waunakee', address_region = 'WI', address_postal = '53597' where id = $1`, [ANA]);
  const { profile } = (await api('GET', '/v1/desk/members/' + ANA)).json;
  assert.deepEqual([profile.addressLine1, profile.addressCity, profile.addressRegion, profile.addressPostal], ['1 Oak St', 'Waunakee', 'WI', '53597']);
  const edit = await api('POST', '/v1/profile/edit', { memberId: ANA, patch: { addressCity: 'Verona' } }, DESK, { PROFILE_EDIT_ENABLED: '1' });
  assert.deepEqual([edit.status, edit.json.persisted], [200, true]);
  const after = (await api('GET', '/v1/desk/members/' + ANA)).json.profile;
  assert.deepEqual([after.addressLine1, after.addressCity, after.addressPostal], ['1 Oak St', 'Verona', '53597']);
  const off = await api('POST', '/v1/profile/edit', { memberId: ANA, patch: { addressCity: 'Lodi' } });
  assert.equal(off.json.persisted, false);
});

/** What the GymDesk import leaves for a frozen student: the status alone, with no row in holds. */
async function importedHold() {
  await pool.query(`update members set status = 'hold' where id = $1`, [ANA]);
  await pool.query(`update memberships set status = 'hold' where id = $1`, [uuid(100)]);
}
async function endImportedHold() {
  await pool.query(`update members set status = 'active' where id = $1`, [ANA]);
  await pool.query(`update memberships set status = 'active' where id = $1`, [uuid(100)]);
}

test('a hold that came from GymDesk is refused as a hold, and staff can still let them in', async () => {
  await importedHold();
  try {
    const held = await checkIn(ANA);
    assert.deepEqual([held.status, held.json.error.code], [409, 'membership_frozen']);
    assert.equal(await count(`select count(*)::int as n from checkins`), 0);
    assert.equal((await checkIn(ANA, { checkinOverride: true })).status, 201);
    await pool.query(`update memberships set status = 'cancelled' where id = $1`, [uuid(100)]);
    assert.equal((await checkIn(ANA, { checkinOverride: true })).json.error.code, 'inactive_membership');
  } finally { await endImportedHold(); }
});

test('End hold puts the membership back to active, so the student gets in and is billed again', async () => {
  const on = { MEMBERS_PIPELINE_WRITE_ENABLED: '1' };
  await importedHold();
  try {
    const ended = await api('POST', '/v1/members/pipeline/resume', { memberId: ANA }, DESK, on);
    assert.deepEqual([ended.status, ended.json.status, ended.json.membershipActive], [200, 'active', true]);
    assert.equal(await count(`select count(*)::int as n from memberships where id = $1 and status = 'active'`, [uuid(100)]), 1);
    assert.equal((await checkIn(ANA)).status, 201);

    await pool.query(`update memberships set status = 'cancelled' where id = $1`, [uuid(100)]);
    await pool.query(`update members set status = 'hold' where id = $1`, [ANA]);
    const none = await api('POST', '/v1/members/pipeline/resume', { memberId: ANA }, DESK, on);
    assert.deepEqual([none.status, none.json.membershipActive], [200, false]);
  } finally { await endImportedHold(); }
});

test('a hold on an older membership ends too', async () => {
  const older = uuid(150);
  await pool.query(
    `insert into memberships (id, family_id, plan_id, location_id, status, started_on, anchor_on) values ($1, $2, $3, 'waunakee', 'active', $4::date - 400, $4::date - 400)`,
    [older, FAMILY, PLAN, today],
  );
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [older, ANA]);
  await pool.query(`insert into holds (membership_id, start_on, status, reason) values ($1, $2::date - 5, 'active', 'travel')`, [older, today]);
  await pool.query(`update members set status = 'hold' where id = $1`, [ANA]);
  assert.equal((await checkIn(ANA)).json.error.code, 'membership_frozen');
  assert.equal((await api('POST', '/v1/members/pipeline/resume', { memberId: ANA }, DESK, { MEMBERS_PIPELINE_WRITE_ENABLED: '1' })).status, 200);
  assert.equal((await checkIn(ANA)).status, 201);
  await pool.query(`delete from holds where membership_id = $1`, [older]);
  await pool.query(`delete from membership_members where membership_id = $1`, [older]);
  await pool.query(`delete from memberships where id = $1`, [older]);
});

test('the door desk lists everyone who came today, not the first dozen', async () => {
  const crowd = Array.from({ length: 20 }, (_, i) => uuid(200 + i));
  for (const id of crowd) {
    await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'waunakee', 'Kid', 'Crowd', 'active')`, [id, FAMILY]);
    await pool.query(`insert into checkins (member_id, family_id, location_id, checkin_on, source, dedupe_key) values ($1, $2, 'waunakee', $3, 'staff', $4)`, [id, FAMILY, today, id]);
  }
  const board = (await api('GET', '/v1/desk/today')).json;
  assert.deepEqual([board.attendanceToday, board.recentCheckins.length], [20, 20]);
  await pool.query(`delete from checkins`);
  await pool.query(`delete from members where last_name = 'Crowd'`);
});

test('only a lead changes a student email, and never to one another family signs in with', async () => {
  await parents();
  const edit = (email: string, token: string) => api('POST', '/v1/profile/edit', { memberId: ANA, patch: { email } }, token, { PROFILE_EDIT_ENABLED: '1' });
  const saved = async () => (await pool.query(`select email from members where id = $1`, [ANA])).rows[0].email;
  assert.equal((await edit('front_desk@example.test', DESK)).status, 403);
  assert.equal(await saved(), null);
  const lead = login('school_lead');
  assert.equal((await edit('SAM@example.test', lead)).json.error.code, 'email_in_use');
  await pool.query(`update members set email = 'hal@example.test' where id = $1`, [HELD]);
  assert.equal((await edit('hal@example.test', lead)).json.error.code, 'email_in_use');
  // A child often uses a parent's address.
  assert.equal((await edit('pat@example.test', lead)).status, 200);
  assert.equal(await saved(), 'pat@example.test');
  await pool.query(`update members set email = null where id = any ($1::uuid[])`, [[ANA, HELD]]);
});
