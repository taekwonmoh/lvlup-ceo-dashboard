/**
 * The automatic check-in against a blank database: who is checked in, who is left alone, what the
 * class list says, and what it sets off. Invented people. A fetch fails the test: nothing is sent.
 */
import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { attendanceAnalytics } from '../src/reports.ts';
import { signToken, type Actor } from '../src/auth.ts';
import { canMarkCame, runAutoCheckins } from '../src/auto-checkin.ts';
import { countClassCredits } from '../src/class-credit.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { releaseNoShows } from '../src/schedule-booking.ts';
import { presetAccess } from '../src/staff-access.ts';
import { statementsFor, type RegistrationDiff, type RegistrationPlan } from '../src/registrations-import.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { AUTO_CHECKIN_CRON, runTimer } from '../worker/src/timers.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_auto_checkin';
const SECRET = 'test-only-secret';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAMILY, GUARDIAN, PLAN, ANA, BEN, CAL, LEAD] = Array.from({ length: 7 }, (_, i) => uuid(i + 1));
const membershipOf = (member: string) => member.replace('-8000-', '-9000-');
const HOUR = 3_600_000;
const ON = { CHECKIN_ENABLED: '1' };
const realFetch = globalThis.fetch;
let fetched = 0;
let pool: pg.Pool;

const env = (over: Record<string, unknown> = {}) => ({
  AUTHORIZENET_MODE: 'sandbox', SCHEDULE_BUILDER_ENABLED: '1', BOOKING_ENABLED: '1', CHECKIN_ENABLED: '1', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', ...over,
}) as CrmWorkerEnv;
const token = (over: Record<string, unknown>) => signToken({
  role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, ...over,
} as never, SECRET);
const DESK = token({});
const LEADER = token({ platformRole: 'school_lead', email: 'lead@example.test' });
const PARENT = token({ role: 'guardian', platformRole: undefined, email: 'parent@example.test', locationIds: [], familyIds: [FAMILY] });

async function api(method: string, path: string, body?: unknown, who = DESK) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { authorization: 'Bearer ' + who, 'content-type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body),
  }), env(), undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}
const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const dayOf = (at: Date) => chicagoToday(at);
const plus = (day: string, n: number) => new Date(Date.parse(day + 'T12:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);

/** A class that started this many hours ago. Half an hour ago unless a test says so. */
async function makeClass(over: { hours?: number; title?: string; kind?: string | null; school?: string; status?: string } = {}) {
  const at = ago(over.hours ?? 0.5);
  return String((await one(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status, session_kind, program) values ($1, $2, $3, $4, 20, $5, $6, 'taekwondo') returning id`,
    [over.school || 'waunakee', over.title || 'Kids', at, new Date(at.getTime() + 0.75 * HOUR), over.status || 'scheduled', over.kind ?? null],
  )).id);
}
async function book(session: string, member = ANA, status = 'booked') {
  return String((await one(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, $3) returning id`, [session, member, status])).id);
}
const turnOn = (from = plus(chicagoToday(), -3), school = 'waunakee') =>
  pool.query(`update locations set auto_checkin_on = true, auto_checkin_from = $2 where id = $1`, [school, from]);
const run = (now = new Date()) => runAutoCheckins(pool, ON, now);
const checkins = async () => (await pool.query(`select member_id, class_session_id, source, checkin_on::text as on_day, checked_in_at from checkins order by checked_in_at`)).rows;
const roster = async (session: string, who = DESK) => (await api('GET', `/v1/schedule/sessions/${session}/roster`, undefined, who)).json;
const came = (booking: string, value: boolean, who = DESK, more = {}) => api('POST', `/v1/schedule/bookings/${booking}/came`, { came: value, ...more }, who);
const anchor = async (member = ANA) => (await one(`select (first_checkin_at at time zone 'America/Chicago')::date::text as day from memberships where id = $1`, [membershipOf(member)])).day;

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1)`, [FAMILY]);
  await pool.query(`insert into guardians (id, email, first_name, phone) values ($1, 'parent@example.test', 'Pat', '6085550101')`, [GUARDIAN]);
  await pool.query(`insert into guardian_families (guardian_id, family_id, role) values ($1, $2, 'payer')`, [GUARDIAN, FAMILY]);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', 'Kids', 'taekwondo', 4000, 'monthly')`, [PLAN]);
  await pool.query(`insert into leads (id, location_id, guardian_name, child_name) values ($1, 'waunakee', 'Robin', 'Lee')`, [LEAD]);
  for (const [id, first] of [[ANA, 'Ana'], [BEN, 'Ben'], [CAL, 'Cal']]) {
    await pool.query(`insert into members (id, family_id, location_id, first_name, last_name) values ($1, $2, 'waunakee', $3, 'Test')`, [id, FAMILY, first]);
    await pool.query(`insert into memberships (id, family_id, plan_id, location_id, status, started_on, anchor_on) values ($1, $2, $3, 'waunakee', 'active', '2026-01-01', '2026-01-01')`, [membershipOf(id), FAMILY, PLAN]);
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membershipOf(id), id]);
  }
});
after(async () => { if (pool) await pool.end(); });
beforeEach(async () => {
  fetched = 0;
  globalThis.fetch = (async () => { fetched += 1; throw new Error('nothing may be sent'); }) as typeof fetch;
  for (const table of ['holds', 'attendance', 'checkins', 'imported_checkins', 'imported_first_checkins', 'bookings', 'class_sessions', 'class_closures', 'class_templates', 'audit_log', 'school_settings', 'school_settings_history']) {
    await pool.query(`delete from ${table}`);
  }
  await pool.query(`update locations set auto_checkin_on = false, auto_checkin_from = null, no_show_grace_min = null`);
  await pool.query(`update memberships set status = 'active', first_checkin_at = null, billing_starts_on_first_checkin = false`);
});
afterEach(() => { globalThis.fetch = realFetch; assert.equal(fetched, 0, 'nothing is sent or charged'); });

test('nothing happens until an owner turns it on, and never while check-in is off', async () => {
  await book(await makeClass());
  assert.deepEqual(await run(), { checkedIn: 0, already: 0, refused: 0, failed: 0 });
  await turnOn();
  await runAutoCheckins(pool, { CHECKIN_ENABLED: '0' });
  assert.equal((await checkins()).length, 0);
  await assert.rejects(pool.query(`update locations set auto_checkin_on = true, auto_checkin_from = null where id = 'verona'`), /locations_auto_checkin_chk/);
});

test('a booked student is checked in once, on the day of the class, and the list says who did it', async () => {
  await turnOn();
  const id = await makeClass({ hours: 2 });
  await book(id);
  const later = await makeClass({ hours: -1 });
  await book(later, ANA);
  assert.deepEqual(await run(), { checkedIn: 1, already: 0, refused: 0, failed: 0 });
  assert.deepEqual(await run(), { checkedIn: 0, already: 0, refused: 0, failed: 0 }, 'a second run finds nothing');
  const rows = await checkins();
  assert.deepEqual(rows.map(row => [row.member_id, row.class_session_id, row.source, row.on_day]), [[ANA, id, 'system', dayOf(ago(2))]]);
  assert.ok(Math.abs(rows[0].checked_in_at.getTime() - ago(2).getTime()) < 60_000, 'the time shown is when class started');
  const list = await roster(id);
  assert.deepEqual([list.canMark, list.roster[0].bySystem, list.roster[0].inThisClass, list.roster[0].notInBecause], [true, true, true, '']);
  assert.equal((await one(`select count(*)::int as n from dry_run_events`)).n, 0, 'no automation starts');
  assert.equal((await one(`select count(*)::int as n from outbound_message_log`)).n, 0);
  assert.equal((await one(`select count(*)::int as n from charges`)).n, 0);
});

test('runs that overlap check a student in once', async () => {
  await turnOn();
  const classes = await Promise.all([0.5, 0.6, 0.7, 0.8].map(hours => makeClass({ hours })));
  for (const id of classes) for (const member of [ANA, BEN, CAL]) await book(id, member);
  const runs = await Promise.all([run(), run(), run(), run()]);
  assert.equal(runs.reduce((sum, row) => sum + row.checkedIn, 0), 12);
  assert.equal(runs.reduce((sum, row) => sum + row.failed, 0), 0);
  assert.equal((await checkins()).length, 12);
});

test('a missed run is caught up for 24 hours, and never before the first day', async () => {
  const now = new Date('2027-01-03T18:00:00Z');
  const classAt = async (iso: string) => {
    const id = await makeClass();
    await pool.query(`update class_sessions set starts_at = $2, ends_at = $2::timestamptz + interval '45 minutes' where id = $1`, [id, iso]);
    await book(id);
    return id;
  };
  await classAt('2027-01-02T17:00:00Z'); // 25 hours before the run
  const inside = await classAt('2027-01-02T19:00:00Z'); // 23 hours before
  await turnOn('2027-01-02');
  await run(now);
  assert.deepEqual((await checkins()).map(row => row.class_session_id), [inside]);
  // 11 PM on January 1 in Wisconsin is already January 2 in UTC. It is still before the first day.
  const before = await classAt('2027-01-02T05:00:00Z');
  await run(new Date('2027-01-02T06:00:00Z'));
  assert.equal((await one(`select auto_checkin_at from bookings where session_id = $1`, [before])).auto_checkin_at, null);
});

test('someone the desk, the kiosk, or a class mark already has is left as they are', async () => {
  await turnOn();
  const id = await makeClass();
  for (const member of [ANA, BEN, CAL]) await book(id, member);
  const desk = await api('POST', '/v1/checkins', { memberId: ANA, locationId: 'waunakee', sessionId: id, source: 'staff' });
  assert.equal(desk.status, 201, JSON.stringify(desk.json));
  await pool.query(`insert into attendance (session_id, member_id, location_id, attended_on, status, source) values ($1, $2, 'waunakee', $3, 'present', 'kiosk'), ($1, $4, 'waunakee', $3, 'absent', 'staff')`, [id, BEN, dayOf(ago(0.5)), CAL]);
  assert.deepEqual(await run(), { checkedIn: 0, already: 3, refused: 0, failed: 0 });
  assert.deepEqual((await checkins()).map(row => row.source), ['staff']);
  const again = await api('POST', '/v1/checkins', { memberId: ANA, locationId: 'waunakee', sessionId: id, source: 'kiosk' });
  assert.equal(again.json.result, 'duplicate');
});

test('it leaves canceled seats and classes, closed days, waitlists, leads, private lessons, and belt tests alone', async () => {
  await turnOn();
  await book(await makeClass(), ANA, 'waitlist');
  await book(await makeClass(), ANA, 'cancelled');
  await book(await makeClass({ status: 'cancelled' }));
  await book(await makeClass({ kind: 'private' }));
  await book(await makeClass({ title: 'Private Lesson with Casey' }));
  await book(await makeClass({ kind: 'belt_test' }));
  await book(await makeClass({ title: 'Color Belt Testing' }));
  await book(await makeClass({ school: 'verona' }));
  await pool.query(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, 'booked')`, [await makeClass(), LEAD]);
  assert.deepEqual(await run(), { checkedIn: 0, already: 0, refused: 0, failed: 0 });
  await book(await makeClass({ title: 'Belt test prep' }));
  assert.equal((await run()).checkedIn, 1, 'a prep class is a class');
  await pool.query(`insert into class_closures (location_id, closed_on, bookings_policy) values ('waunakee', $1, 'keep')`, [dayOf(ago(0.5))]);
  await book(await makeClass({ hours: 0.4 }), BEN);
  assert.equal((await run()).checkedIn, 0, 'the school is closed that day');
});

test('a hold or an ended membership keeps the student out, and the list says why until a person decides', async () => {
  await turnOn();
  const id = await makeClass();
  const [ana, ben] = [await book(id, ANA), await book(id, BEN)];
  await pool.query(`insert into holds (membership_id, status, start_on, end_on, reason) values ($1, 'approved', $2, $3, 'travel')`, [membershipOf(ANA), plus(dayOf(ago(0.5)), -1), plus(dayOf(ago(0.5)), 9)]);
  await pool.query(`update memberships set status = 'cancelled' where id = $1`, [membershipOf(BEN)]);
  assert.deepEqual(await run(), { checkedIn: 0, already: 0, refused: 2, failed: 0 });
  assert.deepEqual((await roster(id)).roster.map((row: any) => [row.firstName, row.notInBecause, row.inThisClass]), [['Ana', 'membership_frozen', false], ['Ben', 'inactive_membership', false]]);
  assert.equal(await countClassCredits(pool, ANA), 0, 'a refused class does not count toward a belt');
  const mine = (await api('GET', '/v1/family/reservations', undefined, PARENT)).json;
  assert.deepEqual([...mine.upcoming.bookings, ...mine.past.bookings].map((row: any) => [row.checkedIn, row.notCheckedIn]), [[false, true], [false, true]]);
  assert.equal((await came(ben, true)).json.error.code, 'inactive_membership', 'the desk rules still hold');
  assert.equal((await came(ana, true)).json.error.code, 'membership_frozen');
  assert.equal((await came(ana, true, DESK, { checkinOverride: true })).status, 200);
  assert.deepEqual((await checkins()).map(row => [row.member_id, row.source]), [[ANA, 'staff']]);
  assert.equal(await countClassCredits(pool, ANA), 1);
});

test('a missing waiver keeps the student out exactly when it would at the desk', async () => {
  await turnOn();
  const [first, second] = [await makeClass({ hours: 0.5 }), await makeClass({ hours: 0.4 })];
  await book(first);
  await pool.query(`update waiver_settings set paused = false, accept_older = false`);
  const strict = { ...ON, WAIVER_ENFORCEMENT_ENABLED: '1' };
  assert.deepEqual(await runAutoCheckins(pool, strict), { checkedIn: 0, already: 0, refused: 1, failed: 0 });
  assert.equal((await roster(first)).roster[0].notInBecause, 'waiver_required');
  await pool.query(`update waiver_settings set paused = true`);
  await book(second);
  assert.equal((await runAutoCheckins(pool, strict)).checkedIn, 1, 'checking waivers is paused, so nobody is turned away');
});

test('Did not come takes the class away for good, and one more tap puts it back', async () => {
  await turnOn();
  const id = await makeClass();
  const booking = await book(id);
  await run();
  assert.equal(await countClassCredits(pool, ANA), 1);
  assert.equal((await came(booking, false)).status, 200);
  assert.equal((await run()).checkedIn, 0, 'the system does not check that student in again');
  assert.equal((await checkins()).length, 0);
  assert.equal(await countClassCredits(pool, ANA), 0);
  const row = (await roster(id)).roster[0];
  assert.deepEqual([row.status, row.inThisClass, row.checkedInAt], ['no_show', false, null]);
  const mine = (await api('GET', '/v1/family/reservations', undefined, PARENT)).json;
  assert.deepEqual([...mine.upcoming.bookings, ...mine.past.bookings].map((seat: any) => [seat.status, seat.checkedIn]), [['no_show', false]]);
  assert.equal((await came(booking, true)).status, 200);
  assert.deepEqual((await checkins()).map(seat => seat.source), ['staff']);
  assert.equal(await countClassCredits(pool, ANA), 1);
  assert.deepEqual((await pool.query(`select action from audit_log order by at`)).rows.map(entry => entry.action), ['class.did_not_come', 'class.came']);
});

test('staff can say it until the end of the next day, and a lead after that', async () => {
  const at = (platformRole: string) => ({ role: 'staff', platformRole, locationIds: ['waunakee'] }) as unknown as Actor;
  assert.deepEqual(['2027-01-02', '2027-01-03', '2027-01-04'].map(day => canMarkCame(at('front_desk'), '2027-01-02', day)), [true, true, false]);
  assert.deepEqual([canMarkCame(at('coach'), '2027-01-02', '2027-01-03'), canMarkCame(at('school_lead'), '2027-01-02', '2027-03-01')], [true, true]);
  const old = await makeClass({ hours: 72 });
  const booking = await book(old);
  assert.equal((await came(booking, false)).json.error.code, 'too_late');
  assert.deepEqual([(await roster(old)).canMark, (await roster(old, LEADER)).canMark], [false, true]);
  assert.equal((await came(booking, false, LEADER)).status, 200);
  assert.equal((await came(booking, true, token({ locationIds: ['verona'], platformRole: 'school_lead' }))).status, 404);
  assert.equal((await came(booking, true, PARENT)).status, 403);
  const soon = await book(await makeClass({ hours: -2 }), BEN);
  assert.equal((await came(soon, false)).json.error.code, 'not_started');
  const wait = await book(await makeClass(), BEN, 'waitlist');
  assert.equal((await came(wait, false)).json.error.code, 'not_booked');
  const test = await makeClass({ kind: 'belt_test' });
  assert.equal((await came(await book(test, BEN), false)).json.error.code, 'not_a_class');
  assert.equal((await roster(test)).canMark, false);
});

test('a first class that starts a membership is the same as at the desk, and Did not come takes it back', async () => {
  await turnOn();
  await pool.query(`update memberships set billing_starts_on_first_checkin = true where id = $1`, [membershipOf(ANA)]);
  const day = dayOf(ago(0.5));
  const booking = await book(await makeClass());
  await run();
  assert.equal(await anchor(), day);
  await came(booking, false);
  assert.equal(await anchor(), null, 'nobody came, so nothing started');
  await came(booking, true);
  assert.equal(await anchor(), day);
  // A later real visit takes over when the first one turns out not to have happened.
  await pool.query(`insert into imported_first_checkins (location_id, gymdesk_member_id, member_id, first_checkin_on, last_checkin_on) values ('waunakee', 'g1', $1, $2, $2)`, [ANA, plus(day, 2)]);
  await came(booking, false);
  assert.equal(await anchor(), plus(day, 2));
});

test('a class the student walked into, GymDesk also has, or tapped in at the door for, counts once', async () => {
  await turnOn();
  const day = dayOf(ago(0.5));
  const booking = await book(await makeClass());
  await pool.query(`insert into imported_checkins (location_id, gymdesk_ref, gymdesk_member_id, member_id, checkin_on, class_name) values ('waunakee', 'r1', 'g1', $1, $2, 'Kids')`, [ANA, day]);
  const door = await api('POST', '/v1/checkins', { memberId: ANA, locationId: 'waunakee', source: 'kiosk' });
  assert.equal(door.status, 201, 'a tap at the door works with no reservation');
  await run();
  assert.equal(await countClassCredits(pool, ANA), 1);
  const owner = { role: 'admin', platformRole: 'owner', email: 'o@example.test', locationIds: [], familyIds: [], canFinance: true } as unknown as Actor;
  if (door.json.checkinOn === day) {
    assert.equal((await attendanceAnalytics(pool, { actor: owner, from: day, to: day })).totalCheckins, 1);
    await came(booking, false);
    assert.equal((await checkins()).length, 0, 'the tap at the door was for this class');
  }
  assert.equal((await pool.query(`select 1 from imported_checkins`)).rowCount, 1, 'GymDesk history is never changed');
  const walkIn = await api('POST', '/v1/checkins', { memberId: BEN, locationId: 'waunakee', sessionId: await makeClass(), source: 'staff' });
  assert.equal(walkIn.status, 201, 'a student with no reservation is still checked in by staff');
});

test('a class the desk takes back after it started stays taken back', async () => {
  await turnOn();
  const id = await makeClass({ hours: 0.01 });
  await book(id);
  const saved = await api('POST', '/v1/checkins', { memberId: ANA, locationId: 'waunakee', sessionId: id, source: 'staff' });
  assert.equal((await api('DELETE', '/v1/checkins/' + saved.json.id)).status, 200);
  assert.equal((await run()).checkedIn, 0);
});

test('Did not come leaves the check-in of someone who missed this class and walked in to a later one', async () => {
  await turnOn();
  const day = dayOf(ago(3));
  const tap = (hours: number) => pool.query(
    `insert into checkins (member_id, family_id, location_id, checked_in_at, checkin_on, source, dedupe_key) values ($1, $2, 'waunakee', $3, $4, 'staff', 'day:tap')`, [ANA, FAMILY, ago(hours), day]);
  const missed = await makeClass({ hours: 3 }); // over 2.25 hours ago
  const booking = await book(missed);
  const later = await makeClass({ hours: 2 });
  // In the door after the first class ended, then in its last minutes but nearer to the next one.
  for (const hours of [2.1, 2.3]) {
    await run();
    await tap(hours);
    assert.equal((await came(booking, false)).status, 200);
    assert.deepEqual((await checkins()).map(row => [row.source, row.class_session_id]), [['staff', null]], `in the door ${hours} hours ago`);
    assert.equal(await countClassCredits(pool, ANA), 1, 'the later class still counts');
    assert.equal((await came(booking, true)).status, 200);
    await pool.query(`delete from checkins`);
    await pool.query(`update bookings set status = 'booked', auto_checkin_at = null`);
  }
  // At the door for the class staff say they missed: early, and a little late.
  for (const hours of [3.2, 2.8]) {
    await tap(hours);
    await came(booking, false);
    assert.equal((await checkins()).length, 0, `in the door ${hours} hours ago`);
    await pool.query(`update bookings set status = 'booked'`);
  }
  await pool.query(`update class_sessions set status = 'cancelled' where id = $1`, [later]);
  await tap(4.5);
  await came(booking, false);
  assert.equal((await checkins()).length, 1, 'here long before this class');
});

test('undoing a check-in takes the class away, and puts back why the system refused it', async () => {
  await turnOn();
  const id = await makeClass({ hours: 0.01 });
  await book(id, ANA);
  await book(id, BEN);
  await pool.query(`insert into holds (membership_id, status, start_on, end_on, reason) values ($1, 'approved', $2, $3, 'travel')`, [membershipOf(ANA), plus(chicagoToday(), -2), plus(chicagoToday(), 9)]);
  assert.deepEqual(await run(), { checkedIn: 1, already: 0, refused: 1, failed: 0 });
  await pool.query(`delete from checkins`);
  for (const member of [ANA, BEN]) {
    const saved = await api('POST', '/v1/checkins', { memberId: member, locationId: 'waunakee', sessionId: id, source: 'staff', checkinOverride: true });
    assert.equal(saved.status, 201, JSON.stringify(saved.json));
    assert.equal(await countClassCredits(pool, member), 1);
    assert.equal((await api('DELETE', '/v1/checkins/' + saved.json.id)).status, 200);
    assert.equal(await countClassCredits(pool, member), 0);
  }
  assert.deepEqual((await roster(id)).roster.map((row: any) => [row.firstName, row.status, row.notInBecause]), [['Ana', 'booked', 'membership_frozen'], ['Ben', 'no_show', '']]);
  assert.equal((await run()).checkedIn, 0);
  // Before class it is only a double tap: the reservation stands.
  const soon = await makeClass({ hours: -1 });
  await book(soon, CAL);
  const early = await api('POST', '/v1/checkins', { memberId: CAL, locationId: 'waunakee', sessionId: soon, source: 'staff' });
  await api('DELETE', '/v1/checkins/' + early.json.id);
  assert.deepEqual(await one(`select status, auto_checkin_at from bookings where session_id = $1`, [soon]), { status: 'booked', auto_checkin_at: null });
});

test('closing the day after a class started cancels it when only the system checked students in', async () => {
  await turnOn();
  const id = await makeClass({ hours: 0.01 });
  const kept = await makeClass({ hours: 0.01, title: 'Tigers' });
  await book(id);
  await book(kept, BEN);
  await run();
  await pool.query(`update checkins set source = 'staff' where class_session_id = $1`, [kept]);
  const shut = await api('POST', '/v1/schedule/close-day', { locationId: 'waunakee', on: chicagoToday(), reason: 'Snow' });
  assert.equal(shut.status, 200, JSON.stringify(shut.json));
  assert.deepEqual([shut.json.sessions, shut.json.kept], [[id], ['Tigers']]);
  assert.deepEqual((await checkins()).map(row => row.class_session_id), [kept]);
  assert.equal(await countClassCredits(pool, ANA), 0);
  assert.equal((await run()).checkedIn, 0);
  assert.equal((await api('POST', '/v1/schedule/open-day', { locationId: 'waunakee', on: chicagoToday() })).status, 200);
  assert.equal((await run()).checkedIn, 1);
});

test('a student whose family gave notice is checked in through the last day, and not after it', async () => {
  await turnOn();
  const day = dayOf(ago(0.5));
  const leave = (member: string, endsOn: string | null) => pool.query(`update memberships set status = 'pending_cancel', ends_on = $2 where id = $1`, [membershipOf(member), endsOn]);
  await leave(ANA, day);
  await leave(BEN, plus(day, -1));
  await leave(CAL, plus(day, 20));
  await pool.query(`update members set status = 'hold' where id = $1`, [CAL]); // on hold in GymDesk when they gave notice
  const id = await makeClass();
  try {
    for (const member of [ANA, BEN, CAL]) await book(id, member);
    assert.deepEqual(await run(), { checkedIn: 1, already: 0, refused: 2, failed: 0 });
    assert.deepEqual((await roster(id)).roster.map((row: any) => [row.firstName, row.bySystem, row.notInBecause]), [['Ana', true, ''], ['Ben', false, 'inactive_membership'], ['Cal', false, 'membership_frozen']]);
    assert.deepEqual([await countClassCredits(pool, ANA), await countClassCredits(pool, BEN)], [1, 0]);
  } finally {
    await pool.query(`update members set status = 'active' where id = $1`, [CAL]);
    await pool.query(`update memberships set ends_on = null`);
  }
});

test('the profile lists each class once and says what happened', async () => {
  await turnOn();
  const list = async () => (await api('GET', '/v1/desk/members/' + ANA)).json.attendance.map((row: any) => [row.className, row.source, row.status || '', row.notCheckedIn === true]);
  const [first, second] = [await makeClass({ hours: 0.6 }), await makeClass({ hours: 0.5, title: 'Leadership' })];
  const booking = await book(first);
  await book(second);
  await run();
  assert.deepEqual((await list()).sort(), [['Kids', 'checkin', '', false], ['Leadership', 'checkin', '', false]]);
  await came(booking, false);
  assert.deepEqual((await list()).sort(), [['Kids', 'booking', 'no_show', false], ['Leadership', 'checkin', '', false]]);
  await pool.query(`delete from checkins`);
  await pool.query(`delete from bookings`);
  // GymDesk or the door has the same day, with no class on it.
  await book(first);
  await pool.query(`insert into imported_checkins (location_id, gymdesk_ref, gymdesk_member_id, member_id, checkin_on, class_name) values ('waunakee', 'r9', 'g1', $1, $2, 'Kids Class')`, [ANA, dayOf(ago(0.6))]);
  assert.deepEqual(await list(), [['Kids', 'checkin', 'booked', false]]);
  await pool.query(`update bookings set auto_checkin_at = now(), auto_checkin_note = 'membership_frozen'`);
  assert.deepEqual((await list()).sort(), [['Kids Class', 'checkin', '', false], ['Kids', 'booking', 'booked', true]]);
});

test('a seat freed after class started moves nobody up to be checked in', async () => {
  await turnOn();
  const cancel = (id: string) => api('POST', `/v1/class-bookings/${id}/cancel`);
  const status = async (id: string) => (await one(`select status from bookings where id = $1`, [id])).status;
  const started = await makeClass();
  const [ana, ben] = [await book(started, ANA), await book(started, BEN, 'waitlist')];
  assert.equal((await cancel(ana)).json.promotedBookingId, null);
  assert.deepEqual([await status(ana), await status(ben), (await run()).checkedIn], ['cancelled', 'waitlist', 0]);
  const again = await book(started, ANA);
  assert.equal((await run()).checkedIn, 1);
  assert.equal((await cancel(again)).json.error.code, 'already_attended');
  assert.equal(await status(again), 'booked');
  const soon = await makeClass({ hours: -2 });
  const [early, next] = [await book(soon, ANA), await book(soon, BEN, 'waitlist')];
  assert.equal((await cancel(early)).json.promotedBookingId, next, 'before class the next student still gets the seat');
  // Giving a no-show's seat away happens after class started, so staff say if the next student is there.
  await pool.query(`update locations set no_show_grace_min = 10 where id = 'waunakee'`);
  await pool.query(`delete from checkins`);
  const owner = { role: 'admin', email: 'o@example.test', locationIds: [], familyIds: [] } as unknown as Actor;
  assert.deepEqual((await releaseNoShows(pool, owner, new Date())).body.promoted, [ben]);
  assert.equal((await run()).checkedIn, 0);
  assert.equal(await countClassCredits(pool, BEN), 0);
  assert.equal((await roster(started)).roster.find((row: any) => row.memberId === BEN).notInBecause, 'moved_up');
  assert.equal((await came(ben, true)).status, 200);
  assert.equal(await countClassCredits(pool, BEN), 1);
});

test('a student marked Did not come and then booked in again has one place on the list, and the old one cannot be changed', async () => {
  await turnOn();
  const id = await makeClass();
  const old = await book(id);
  await run();
  await came(old, false);
  const fresh = await book(id);
  assert.equal((await run()).checkedIn, 1);
  for (const value of [true, false]) {
    const tried = await came(old, value);
    assert.deepEqual([tried.status, tried.json.error.code], [409, 'booked_again']);
    assert.match(tried.json.error.message, /newer reservation/);
  }
  assert.equal((await checkins()).length, 1);
  assert.deepEqual((await roster(id)).roster.map((row: any) => [row.id, row.bySystem]), [[fresh, true]]);
});

test('a class canceled just after it started loses the automatic check-ins, and gets them again when it is put back', async () => {
  await turnOn();
  const id = await makeClass({ hours: 0.2 });
  await book(id);
  await run();
  const off = await api('POST', `/v1/schedule/sessions/${id}/cancel`, { reason: 'Power out' });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  assert.equal((await checkins()).length, 0);
  assert.equal((await run()).checkedIn, 0);
  assert.equal((await api('POST', `/v1/schedule/sessions/${id}/restore`)).status, 200);
  assert.equal((await run()).checkedIn, 1);
  await pool.query(`update checkins set source = 'staff'`);
  assert.equal((await api('POST', `/v1/schedule/sessions/${id}/cancel`, {})).json.error.code, 'has_checkins');
});

test('releasing no-shows keeps a student the system checked in', async () => {
  await turnOn();
  await pool.query(`update locations set no_show_grace_min = 10 where id = 'waunakee'`);
  await book(await makeClass());
  await run();
  const owner = { role: 'admin', email: 'o@example.test', locationIds: [], familyIds: [] } as unknown as Actor;
  assert.equal((await releaseNoShows(pool, owner, new Date())).body.released, 0);
});

test('another GymDesk file does not undo Did not come, and a seat moved to a new class starts over', async () => {
  await turnOn();
  const id = await makeClass();
  const next = await makeClass({ hours: -30 });
  for (const [session, ref] of [[id, 's1'], [next, 's2']]) {
    await pool.query(`update class_sessions set gymdesk_session_ref = $2, occurrence_on = (starts_at at time zone 'America/Chicago')::date, desk_edited_at = now() where id = $1`, [session, ref]);
  }
  const row = async (session: string, sessionRef: string) => ({
    ref: 'b'.repeat(64), locationId: 'waunakee', sessionRef, kind: 'member', memberId: ANA, leadId: null, status: 'booked', bookedAt: '2026-12-01 10:00', recurrenceGroup: null, memberKey: '',
    startLocal: '17:00', occurrenceOn: (await one(`select occurrence_on::text as d from class_sessions where id = $1`, [session])).d,
  });
  const load = async (session: string, ref: string) => {
    const none = { insert: [], update: [], unchanged: 0 };
    const diff = new Proxy({ bookings: { ...none, update: [await row(session, ref)] } } as Record<string, unknown>, { get: (target, key: string) => target[key] || none }) as unknown as RegistrationDiff;
    const plan = new Proxy({ batch: 'test' } as Record<string, unknown>, { get: (target, key: string) => target[key] || [] }) as unknown as RegistrationPlan;
    for (const statement of statementsFor(plan, diff)) await pool.query(statement.sql, statement.params);
  };
  await load(id, 's1');
  const booking = String((await one(`select id from bookings`)).id);
  await run();
  await came(booking, false);
  await load(id, 's1');
  assert.equal((await one(`select status from bookings`)).status, 'no_show');
  await load(next, 's2');
  assert.deepEqual(await one(`select status, auto_checkin_at from bookings`), { status: 'booked', auto_checkin_at: null });
});

test('the 5 minute timer never runs the daily jobs, and an unknown timer runs nothing', async () => {
  const seen: string[] = [];
  const watched = { query: async (sql: string) => { seen.push(String(sql)); return { rows: [], rowCount: 0 }; }, connect: async () => { throw new Error('no'); } } as any;
  const [log, error] = [console.log, console.error];
  console.log = console.error = () => {};
  try {
    await runTimer(AUTO_CHECKIN_CRON, watched, env());
    assert.deepEqual([seen.length, /auto_checkin_on/.test(seen[0])], [1, true]);
    seen.length = 0;
    for (const cron of ['*/15 * * * *', '* * * * *', undefined]) await runTimer(cron, watched, env());
    assert.equal(seen.length, 0);
    await runTimer('0 12 * * *', watched, env()).catch(() => undefined);
    assert.ok(seen.length > 0 && !seen.some(sql => /auto_checkin_on/.test(sql)));
  } finally { console.log = log; console.error = error; }
  for (const file of ['wrangler.jsonc', 'wrangler.production.jsonc.example']) {
    assert.match(readFileSync(new URL('../worker/' + file, import.meta.url), 'utf8'), /"crons": \["0 12 \* \* \*", "\*\/5 \* \* \* \*"\]/);
  }
});

test('the owner sets the switch and the first day, and nobody else can', async () => {
  const OWNER = token({ role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [] });
  const read = async (who: string) => {
    const res = await api('GET', '/v1/settings/waunakee', undefined, who);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json.sections.booking;
  };
  const save = async (changes: unknown, who = OWNER) => api('PATCH', '/v1/settings/waunakee/booking', { version: (await read(OWNER)).version, changes }, who);
  const start = await read(OWNER);
  assert.deepEqual([start.values.autoCheckin, start.values.autoCheckinFrom, start.saved, start.ownerOnly], [false, null, false, []]);
  assert.ok(!start.notes.some((note: any) => /autoCheckin/.test(note.key)));
  const boss = token({ platformRole: 'school_lead', email: 'boss@example.test', canFinance: true, access: { ...presetAccess('manager'), settings: true } });
  assert.deepEqual((await read(boss)).ownerOnly, ['autoCheckin', 'autoCheckinFrom']);
  const day = plus(chicagoToday(), 1);
  assert.equal((await save({ autoCheckin: true, autoCheckinFrom: day }, boss)).json.error.code, 'owner_only');
  assert.match((await save({ autoCheckin: true })).json.error.message, /Pick the first day/);
  assert.match((await save({ autoCheckin: true, autoCheckinFrom: plus(chicagoToday(), -1) })).json.error.message, /today or later/);
  assert.match((await save({ autoCheckinFrom: '2027-02-31' })).json.error.message, /does not look right/);
  const saved = await save({ autoCheckin: true, autoCheckinFrom: day });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.deepEqual([saved.json.section.values.autoCheckin, saved.json.section.values.autoCheckinFrom], [true, day]);
  assert.equal(saved.json.section.saved, false, 'the booking rules are not saved along with it');
  await save({ familiesSeeWhoBooked: false }, boss);
  assert.deepEqual(await one(`select auto_checkin_on, auto_checkin_from::text as day from locations where id = 'waunakee'`), { auto_checkin_on: true, day });
  assert.ok(!('autoCheckin' in (await one(`select saved from school_settings where section = 'booking'`)).saved));
  assert.equal((await one(`select count(*)::int as n from locations where auto_checkin_on`)).n, 1, 'one school at a time');
  assert.deepEqual((await one(`select changes from school_settings_history order by changed_at limit 1`)).changes.map((row: any) => row.key), ['autoCheckin', 'autoCheckinFrom']);
  // The first day has passed by now: other settings still save, and turning it on again needs a new day.
  await pool.query(`update locations set auto_checkin_from = $1 where id = 'waunakee'`, [plus(chicagoToday(), -5)]);
  assert.equal((await save({ daysInAdvance: 20 })).status, 200);
  assert.equal((await save({ autoCheckin: false })).status, 200);
  assert.match((await save({ autoCheckin: true })).json.error.message, /today or later/);
});

test('the change can run twice, and undoing it stops while it is in use', async () => {
  const sql = (path: string) => readFileSync(new URL('../migrations/' + path, import.meta.url), 'utf8');
  await pool.query(sql('198_auto_checkin.sql'));
  const undo = sql('undo/198_auto_checkin.sql');
  const attempt = async () => { const db = await pool.connect(); try { await db.query(undo); } catch (err) { await db.query('rollback'); throw err; } finally { db.release(); } };
  await turnOn();
  await assert.rejects(attempt(), /STOP: automatic check-in is on/);
  await book(await makeClass());
  await run();
  await pool.query(`update locations set auto_checkin_on = false`);
  await assert.rejects(attempt(), /STOP: the system has checked students in/);
  for (const table of ['checkins', 'bookings']) await pool.query(`delete from ${table}`);
  await attempt();
  assert.equal((await pool.query(`select 1 from information_schema.columns where column_name like 'auto_checkin%'`)).rowCount, 0);
  await migrate(pool);
  assert.equal((await pool.query(`select 1 from information_schema.columns where column_name like 'auto_checkin%'`)).rowCount, 4);
});
