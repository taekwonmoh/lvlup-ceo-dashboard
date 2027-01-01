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
import { willNotCheckIn } from '../src/auto-checkin-ahead.ts';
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

/** Only a manager or an owner cancels a class or closes a day. owner-rules-db.test.ts holds who is refused. */
const CLASS_OFF = /\/schedule\/(sessions\/[^/]+\/(cancel|restore)|(close|open)-day)$/;
async function api(method: string, path: string, body?: unknown, who = CLASS_OFF.test(path) ? LEADER : DESK) {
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

test('while the automatic check-in is off, Undo puts back what was there before Did not come', async () => {
  const id = await makeClass();
  const before = await one(`select status, auto_checkin_at, auto_checkin_note from bookings where id = $1`, [await book(id, CAL)]);
  const [ana, ben] = [await book(id, ANA), await book(id, BEN)];
  const seat = (booking: string) => one(`select status, auto_checkin_at, auto_checkin_note from bookings where id = $1`, [booking]);
  // Ana had no check-in. Two desks said it, and one took it back.
  await came(ana, false);
  await came(ana, false);
  assert.equal((await seat(ana)).status, 'no_show');
  assert.equal((await came(ana, true)).status, 200);
  assert.deepEqual(await seat(ana), before, 'the reservation is as it was');
  assert.equal((await checkins()).length, 0, 'nobody checked her in, so Undo does not either');
  // Ben had one. It comes back, and the second time around too.
  assert.equal((await api('POST', '/v1/checkins', { memberId: BEN, locationId: 'waunakee', sessionId: id, source: 'kiosk' })).status, 201);
  for (let turn = 0; turn < 2; turn += 1) {
    await came(ben, false);
    assert.equal((await checkins()).length, 0);
    await came(ben, true);
    assert.deepEqual((await checkins()).map(row => row.member_id), [BEN]);
  }
  // Checked in and then taken back by hand: Ana has nothing again, and a mark on a class sheet comes back as it was.
  await pool.query(`insert into attendance (session_id, member_id, location_id, attended_on, status, source) values ($1, $2, 'waunakee', $3, 'late', 'staff')`, [id, CAL, dayOf(ago(0.5))]);
  const cal = String((await one(`select id from bookings where member_id = $1`, [CAL])).id);
  await came(cal, false);
  assert.equal((await one(`select status from attendance`)).status, 'absent');
  await came(cal, true);
  assert.equal((await one(`select status from attendance`)).status, 'late');
  assert.deepEqual((await checkins()).map(row => row.member_id), [BEN], 'a mark is not a check-in');
  // The switch goes on the same day. The reservation Undo gave back is checked in like any other.
  await turnOn();
  await run();
  assert.deepEqual((await checkins()).map(row => [row.member_id, row.source]).sort(), [[ANA, 'system'], [BEN, 'staff']]);
});

test('with the automatic check-in on, Undo checks the student in even before the timer came', async () => {
  await turnOn();
  const booking = await book(await makeClass({ hours: 0.01 }));
  await came(booking, false);
  assert.equal((await came(booking, true)).status, 200);
  assert.deepEqual((await checkins()).map(row => row.member_id), [ANA]);
  // From the first day on. A class before that day has nothing to do with it.
  await pool.query(`delete from checkins`);
  await turnOn(plus(chicagoToday(), 3));
  const early = await book(await makeClass(), BEN);
  await came(early, false);
  await came(early, true);
  assert.equal((await checkins()).length, 0);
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
  const owner = { role: 'admin', platformRole: 'owner', email: 'o@example.test', locationIds: [], familyIds: [], canFinance: true } as unknown as Actor;
  // Just after midnight the tap is on the next day, and is its own visit.
  if (door.json.checkinOn === day) {
    assert.equal(await countClassCredits(pool, ANA), 1);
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
  const fresh = await book(id); // as a GymDesk file would add it
  assert.deepEqual(await run(), { checkedIn: 0, already: 0, refused: 1, failed: 0 }, 'staff said no, so a person decides');
  assert.equal(await countClassCredits(pool, ANA), 0);
  assert.equal((await roster(id)).roster[0].notInBecause, 'booked_again');
  for (const value of [true, false]) {
    const tried = await came(old, value);
    assert.deepEqual([tried.status, tried.json.error.code], [409, 'booked_again']);
    assert.match(tried.json.error.message, /newer reservation/);
  }
  assert.equal((await came(fresh, true)).status, 200);
  assert.deepEqual((await roster(id)).roster.map((row: any) => [row.id, row.inThisClass, row.bySystem]), [[fresh, true, false]]);
  assert.equal(await countClassCredits(pool, ANA), 1);
});

/** Families may book after class starts here, as at East Madison, Verona, and DeForest. */
const bookLate = () => pool.query(
  `insert into school_settings (location_id, section, saved) values ('waunakee', 'booking', $1::jsonb)`,
  [JSON.stringify({ limitFutureBooking: false, daysInAdvance: 14, bookingCutoffMinutes: 0, allowBookAfterStart: true, allowMemberCancel: true, cancelNoticeMinutes: 0, requireCardOnFile: false, blockWhenOverdue: false, familiesSeeWhoBooked: true })]);

/** Every way a seat is taken: [name, who asks, ask]. */
const WAYS_IN: [string, 'family' | 'staff', (id: string, member?: string) => Promise<{ status: number; json: any }>][] = [
  ['the family list', 'family', (id, member = ANA) => api('POST', '/v1/family/class-bookings', { sessionId: id, memberIds: [member] }, PARENT)],
  ['the hardened path', 'family', (id, member = ANA) => api('POST', '/v1/class-bookings', { sessionId: id, memberId: member }, PARENT)],
  ['the class page', 'family', (id, member = ANA) => api('POST', `/v1/sessions/${id}/bookings`, { memberId: member }, PARENT)],
  ['the profile', 'staff', (id, member = ANA) => api('POST', `/v1/sessions/${id}/bookings`, { memberId: member })],
  ['the hardened path', 'staff', (id, member = ANA) => api('POST', '/v1/class-bookings', { sessionId: id, memberId: member })],
  ['the schedule', 'staff', (id, member = ANA) => api('POST', '/v1/bookings', { sessionId: id, memberIds: [member] })],
];

test('after Did not come a family cannot book the class again, and staff who do decide the check-in themselves', async () => {
  await turnOn();
  await bookLate();
  for (const [way, by, ask] of WAYS_IN) {
    const id = await makeClass();
    const label = `${by}, ${way}`;
    const other = await ask(id, BEN);
    assert.ok([200, 201].includes(other.status), label + JSON.stringify(other.json));
    assert.equal((await run()).checkedIn, 1, `${label}: a late booking is still checked in`);
    await came(await book(id), false);
    const again = await ask(id);
    const says = JSON.stringify(again.json);
    const seats = (await pool.query(`select id, auto_checkin_note from bookings where session_id = $1 and member_id = $2 and status = 'booked'`, [id, ANA])).rows;
    assert.equal((await run()).checkedIn, 0, label);
    assert.equal(await countClassCredits(pool, ANA), 0, label);
    if (by === 'family') {
      assert.equal(seats.length, 0, label);
      assert.match(says, /The school marked this student as not at this class, so it cannot be booked again/);
      assert.equal((await roster(id)).roster.find((row: any) => row.memberId === ANA).status, 'no_show', 'the staff mark stays on the list');
    } else {
      assert.equal(again.status, 201, label + says);
      assert.deepEqual(seats.map(row => row.auto_checkin_note), ['booked_again'], label);
      const inNow = await api('POST', '/v1/checkins', { memberId: ANA, locationId: 'waunakee', sessionId: id, source: 'staff' });
      assert.equal(inNow.status, 201, label);
      assert.equal(await countClassCredits(pool, ANA), 1, label);
    }
    await pool.query(`delete from checkins`);
    await pool.query(`delete from bookings`);
  }
  // With booking turned off the family sees a preview. It says the same.
  const id = await makeClass();
  await came(await book(id), false);
  const res = await handleWorkerRequest(new Request('https://crm.test/v1/family/class-bookings', {
    method: 'POST', headers: { authorization: 'Bearer ' + PARENT, 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: id, memberIds: [ANA] }),
  }), env({ BOOKING_ENABLED: '0' }), undefined, { pool });
  assert.match(JSON.stringify(await res.json()), /not at this class, so it cannot be booked again/);
});

test('where classes are limited: a check-in by the system is one class, and a missed class staff cancel stays "Did not come"', async () => {
  await turnOn();
  await bookLate();
  await pool.query(`update locations set class_limits_on = true where id = 'waunakee'`);
  await pool.query(`insert into class_access_plans (name_key, name, plan_group, per_week) values ('kids', 'Kids', 'standard', 1)`);
  await pool.query(`insert into class_access_titles (title_key, title, kind) values ('kids', 'Kids', 'regular')`);
  try {
    // Both in the same week, and long enough over that nobody can still come.
    const [first, second] = [await makeClass({ hours: 2 }), await makeClass({ hours: 1.9 })];
    const seats = [await book(first), await book(second)];
    assert.deepEqual(await run(), { checkedIn: 2, already: 0, refused: 0, failed: 0 }, 'a full week never keeps a booked student out');
    const row = async (id: string) => (await roster(id)).roster[0];
    const at = async (id: string) => { const { bySystem, accessNote, missed } = await row(id); return [bySystem, accessNote, missed]; };
    assert.deepEqual([await at(first), await at(second)], [[true, '', false], [true, 'Class 2 this week. The membership gives 1.', false]]);
    assert.equal((await api('POST', `/v1/bookings/${seats[0]}/cancel`, {})).json.error.code, 'already_attended');
    // A missed class still uses up a class of the week.
    assert.equal((await came(seats[0], false)).status, 200);
    assert.deepEqual([(await row(first)).status, await at(first), (await at(second))[1]], ['no_show', [false, '', true], 'Class 2 this week. The membership gives 1.']);
    // Staff cancel it: the week has room again, and nobody can book their way back in.
    assert.equal((await api('POST', `/v1/bookings/${seats[0]}/cancel`, {})).status, 200);
    assert.equal((await at(second))[1], '');
    assert.equal(await countClassCredits(pool, ANA), 1);
    await pool.query(`update class_sessions set ends_at = now() + interval '10 minutes' where id = $1`, [first]);
    await came(seats[1], false);
    await api('POST', `/v1/bookings/${seats[1]}/cancel`, {});
    for (const [way, by, ask] of WAYS_IN.filter(([, who]) => who === 'family')) {
      assert.match(JSON.stringify((await ask(first)).json), /not at this class, so it cannot be booked again/, `${by}, ${way}`);
    }
    // A newer seat, as from a GymDesk file, is not checked in.
    await book(first);
    assert.deepEqual(await run(), { checkedIn: 0, already: 0, refused: 1, failed: 0 });
    assert.deepEqual([(await row(first)).notInBecause, await countClassCredits(pool, ANA)], ['booked_again', 0]);
  } finally {
    await pool.query(`update locations set class_limits_on = false`);
    await pool.query(`delete from class_access_plans where name_key = 'kids'`);
    await pool.query(`delete from class_access_titles where title_key = 'kids'`);
  }
});

test('nobody books a class that is over', async () => {
  await turnOn();
  await bookLate();
  const over = await makeClass({ hours: 0.76 }); // 45 minutes long
  for (const [way, by, ask] of WAYS_IN) {
    const tried = await ask(over);
    assert.deepEqual([tried.status, tried.json.error?.code], [409, 'class_over'], `${by}, ${way}: ${JSON.stringify(tried.json)}`);
    assert.match(tried.json.error.message, /already over, so it cannot be booked/);
  }
  assert.equal((await pool.query(`select 1 from bookings`)).rowCount, 0);
});

/** Until somebody in this database waits for a lock. By the real clock, because a busy computer takes many looks. */
const waiting = async (people: number) => {
  for (const start = performance.now(); performance.now() - start < 2500;) {
    if (Number((await one(`select count(distinct pid)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).n) >= people) return;
    await new Promise(done => { setImmediate(done); });
  }
  assert.fail(`${people} did not wait`);
};

test('closing or opening a day in the middle of a check-in waits for it instead of failing', async () => {
  await turnOn();
  const id = await makeClass({ hours: 0.01 });
  await book(id);
  const day = { locationId: 'waunakee', on: chicagoToday() };
  const away = await makeClass({ hours: -0.1 }); // canceled with the day, so opening it has a class to lock
  const holdUp = async (path: string, session: string, start: () => Promise<unknown>) => {
    const blocker = await pool.connect();
    try {
      // The check-in has its class and stops at the student. Then the day changes and stops at the class.
      await blocker.query('begin');
      await blocker.query(`select 1 from members where id = $1 for update`, [ANA]);
      const checkin = start();
      await waiting(1);
      const change = api('POST', path, { ...day, reason: 'Snow' });
      await waiting(2);
      await blocker.query('commit');
      const [saved, res] = await Promise.all([checkin, change]);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      return saved;
    } finally { await blocker.query('rollback'); blocker.release(); }
  };
  assert.deepEqual(await holdUp('/v1/schedule/close-day', id, () => run()), { checkedIn: 1, already: 0, refused: 0, failed: 0 });
  assert.equal((await checkins()).length, 0, 'the day is closed, so the check-in was taken back');
  assert.equal((await run()).checkedIn, 0);
  // Opening: another class of the same day is being saved by hand while the canceled one is put back.
  const byHand = async () => {
    const db = await pool.connect();
    try {
      await db.query('begin');
      await db.query(`select 1 from class_sessions where id = $1 for share`, [away]);
      await db.query(`insert into checkins (member_id, family_id, location_id, checkin_on, source, class_session_id, dedupe_key) values ($1, $2, 'waunakee', $3, 'staff', $4, 'x')`, [ANA, FAMILY, chicagoToday(), away]);
      await db.query('commit');
      return true;
    } catch (err) { await db.query('rollback'); throw err; } finally { db.release(); }
  };
  assert.equal(await holdUp('/v1/schedule/open-day', away, byHand), true);
  await pool.query(`delete from checkins`);
  assert.equal((await run()).checkedIn, 1, 'and the class that started is checked in again');
});

test('a class moved later the same day is checked in at the new time, and staff marks stay', async () => {
  await turnOn();
  await pool.query(`update memberships set billing_starts_on_first_checkin = true where id = $1`, [membershipOf(ANA)]);
  const local = (at: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit' }).format(at);
  const later = ago(-0.5);
  if (chicagoToday(later) !== chicagoToday(ago(0.2))) return; // within half an hour of midnight there is no later time today
  const id = await makeClass({ hours: 0.2 });
  const [ana, ben, cal] = [await book(id, ANA), await book(id, BEN), await book(id, CAL)];
  assert.equal((await run()).checkedIn, 3);
  await came(ben, false);
  await came(cal, false);
  await came(cal, true);
  assert.ok(await anchor());
  const moved = await api('PATCH', `/v1/schedule/sessions/${id}`, { startLocal: local(later) });
  assert.equal(moved.status, 200, JSON.stringify(moved.json));
  assert.deepEqual((await checkins()).map(row => [row.member_id, row.source]), [[CAL, 'staff']], 'only what the system did is taken back');
  assert.equal(await anchor(), null, 'no class was taken yet, so nothing started');
  assert.equal(await countClassCredits(pool, ANA), 0);
  assert.equal((await run()).checkedIn, 0, 'not before the new time');
  const starts = new Date(moved.json.startsAt);
  assert.deepEqual(await run(new Date(starts.getTime() + 60_000)), { checkedIn: 1, already: 1, refused: 0, failed: 0 });
  const mine = (await checkins()).find(row => row.member_id === ANA);
  assert.deepEqual([mine.source, mine.checked_in_at.toISOString()], ['system', starts.toISOString()]);
  assert.equal((await one(`select status from bookings where id = $1`, [ben])).status, 'no_show');
  // Before class the seat can be given up again.
  await pool.query(`update class_sessions set starts_at = $2, ends_at = $3 where id = $1`, [id, ago(0.2), ago(-0.6)]);
  const early = await api('PATCH', `/v1/schedule/sessions/${id}`, { startLocal: local(later) });
  assert.equal(early.status, 200);
  assert.equal((await api('POST', `/v1/class-bookings/${ana}/cancel`)).status, 200);
  // A new time that has passed already only corrects the clock.
  await pool.query(`update class_sessions set starts_at = $2, ends_at = $3 where id = $1`, [id, ago(0.3), ago(-0.6)]);
  await pool.query(`delete from checkins`);
  await pool.query(`update bookings set status = 'booked', auto_checkin_at = null where id = $1`, [ana]);
  await run();
  const fixed = await api('PATCH', `/v1/schedule/sessions/${id}`, { startLocal: local(ago(0.1)) });
  assert.equal((await checkins()).find(row => row.member_id === ANA).checked_in_at.toISOString(), fixed.json.startsAt);
});

test('owners and leads see which coming bookings will not check in, and why, and nothing changes', async () => {
  const OWNER = token({ role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [] });
  const list = async (who = LEADER, query = '') => (await api('GET', '/v1/schedule/will-not-check-in' + query, undefined, who));
  const names = (res: any) => res.json.students.map((row: any) => [row.name, row.reason, row.lastDay, row.classes.length]);
  const today = chicagoToday();
  const [soon, next, far] = [await makeClass({ hours: -24 }), await makeClass({ hours: -72, title: 'Leadership' }), await makeClass({ hours: -24 * 16 })];
  for (const session of [soon, next, far]) for (const member of [ANA, BEN, CAL]) await book(session, member);
  assert.deepEqual((await list()).json, { days: 14, more: false, students: [] }, 'everyone can be checked in');
  // Ana has no membership here, Ben is on hold for the second class only, Cal leaves between the two.
  await pool.query(`update memberships set status = 'cancelled' where id = $1`, [membershipOf(ANA)]);
  await pool.query(`insert into holds (membership_id, status, start_on, end_on, reason) values ($1, 'approved', $2, $3, 'travel')`, [membershipOf(BEN), plus(today, 2), plus(today, 40)]);
  await pool.query(`update memberships set status = 'pending_cancel', ends_on = $2 where id = $1`, [membershipOf(CAL), plus(today, 1)]);
  // None of these is the system's to check in.
  await book(await makeClass({ hours: -30, title: 'Color Belt Testing' }), ANA);
  await book(await makeClass({ hours: -31 }), ANA, 'waitlist');
  await book(await makeClass({ hours: -32, status: 'cancelled' }), ANA);
  await book(await makeClass({ hours: -33, school: 'goninjaW' }), ANA);
  await book(await makeClass({ hours: 0.5 }), ANA);
  const before = await one(`select (select json_agg(b order by b.id) from bookings b)::text || (select count(*) from checkins) || (select count(*) from audit_log) as all`);
  try {
    const found = await list();
    assert.equal(found.status, 200, JSON.stringify(found.json));
    assert.deepEqual(names(found).sort(), [
      ['Ana Test', 'inactive_membership', null, 2], ['Ben Test', 'membership_frozen', plus(today, 40), 1], ['Cal Test', 'inactive_membership', plus(today, 1), 1],
    ]);
    assert.deepEqual(found.json.students[0].classes.map((row: any) => row.title), ['Kids', 'Leadership'], 'the soonest first');
    assert.deepEqual(await one(`select (select json_agg(b order by b.id) from bookings b)::text || (select count(*) from checkins) || (select count(*) from audit_log) as all`), before);
    // The list and the check-in agree, class by class.
    await turnOn(today);
    for (const [session, at] of [[soon, ago(-24.1)], [next, ago(-72.1)]] as const) {
      const said = found.json.students.filter((row: any) => row.classes.some((cls: any) => Math.abs(new Date(cls.startsAt).getTime() - at.getTime()) < HOUR)).length;
      const was = await run(at);
      assert.deepEqual([was.refused, was.checkedIn], [said, 3 - said]);
      await pool.query(`update bookings set auto_checkin_at = null, auto_checkin_note = null where session_id = $1`, [session]);
      await pool.query(`delete from checkins`);
    }
    // Once there is a first day, classes before it are not on the list.
    await turnOn(plus(today, 2));
    assert.deepEqual(names(await list()).map((row: any) => row[3]), [1, 1, 1]);
    assert.equal((await list(OWNER, '?locationId=waunakee')).json.students.length, 3);
    assert.equal((await list(OWNER, '?locationId=verona')).json.students.length, 0);
    assert.equal((await list(OWNER)).json.students.length, 3);
    // A GymDesk hold is only a status, with the day the student is back.
    await pool.query(`delete from holds`);
    await pool.query(`update memberships set status = 'hold' where id = $1`, [membershipOf(BEN)]);
    await pool.query(`update members set hold_resume_on = $2 where id = $1`, [BEN, plus(today, 1)]);
    assert.deepEqual(names(await list()).find((row: any) => row[0] === 'Ben Test'), ['Ben Test', 'membership_frozen', today, 1]);
  } finally {
    await pool.query(`update members set hold_resume_on = null`);
    await pool.query(`update memberships set ends_on = null`);
  }
  for (const who of [DESK, token({ platformRole: 'coach' }), token({ platformRole: 'ops' }), PARENT]) assert.equal((await list(who)).status, 403);
  assert.equal((await list(token({ locationIds: ['verona'], platformRole: 'school_lead' }))).json.students.length, 0);
  assert.equal((await list(LEADER, '?locationId=eastmad')).status, 404);
});

test('the list also names students who still have to sign, the same ones the check-in would stop', async () => {
  const strict = { ...ON, WAIVER_ENFORCEMENT_ENABLED: '1' };
  const lead = { role: 'staff', platformRole: 'school_lead', email: 'l@example.test', locationIds: ['waunakee'], familyIds: [] } as unknown as Actor;
  const reasons = async () => (await willNotCheckIn(pool, lead, new URLSearchParams(), strict)).body.students.map(row => row.reason);
  await book(await makeClass({ hours: -24 }));
  await pool.query(`update waiver_settings set paused = false, accept_older = false`);
  assert.deepEqual(await reasons(), ['waiver_required']);
  await pool.query(`update waiver_settings set paused = true`);
  assert.deepEqual(await reasons(), [], 'waivers are paused, so nobody is turned away');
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
  // Nor does it bring back a missed class that staff canceled, so it would use up a class again.
  await pool.query(`update bookings set status = 'cancelled'`);
  await load(id, 's1');
  assert.equal((await one(`select status from bookings`)).status, 'cancelled');
  await load(next, 's2');
  assert.deepEqual(await one(`select status, auto_checkin_at from bookings`), { status: 'booked', auto_checkin_at: null });
});

test('the 5 minute timer never runs the daily jobs, and an unknown timer runs nothing', async () => {
  const seen: string[] = [];
  const keys: unknown[] = [];
  const watched = { query: async (sql: string, params?: unknown[]) => { seen.push(String(sql)); if (/crm_feature_flags/.test(String(sql))) keys.push(...(params || [])); return { rows: [], rowCount: 0 }; }, connect: async () => { throw new Error('no'); } } as any;
  const [log, error] = [console.log, console.error];
  console.log = console.error = () => {};
  try {
    await runTimer({ cron: AUTO_CHECKIN_CRON }, watched, env());
    // Who to check in, whether a free class message is on, whether first-class follow-ups are on, whether member messages are on, whether newsletters are on, whether
    // messages to instructors are on, then whether family requests and the family account emails are on, then whether billing is on so a leftover run can continue, then whether badges are on.
    // The daily jobs themselves are not started.
    assert.deepEqual(
      [seen.length, /auto_checkin_on/.test(seen[0]), /from first_class_settings/.test(seen[1]), /select enabled from crm_feature_flags where key = \$1/.test(seen[2] || ''), /select enabled from crm_feature_flags where key = \$1/.test(seen[3] || ''), /select enabled from crm_feature_flags where key = \$1/.test(seen[4] || ''), /select enabled, .* from crm_feature_flags where key = \$1/.test(seen[5] || ''),
        seen.slice(6, 8).every(sql => /from crm_feature_flags/.test(sql)), /from recurring_billing_config/.test(seen[8] || ''), /select enabled from crm_feature_flags where key = \$1/.test(seen[9] || '')],
      [10, true, true, true, true, true, true, true, true, true]);
    // The family-account read asks for all switches at once. The last is badges, which stops there while its switch is off.
    assert.deepEqual(keys.slice(0, 5), ['first_class_followups', 'member_automations', 'newsletter_studio', 'lesson_alerts', 'family_links']);
    assert.ok((keys[5] as string[]).includes('family_logins'));
    assert.deepEqual(keys.slice(6), ['achievements']);
    assert.ok(!seen.some(sql => /job_runs|recurring_billing_runs/.test(sql)));
    seen.length = 0;
    for (const cron of ['*/15 * * * *', '* * * * *', undefined]) await runTimer({ cron }, watched, env());
    assert.equal(seen.length, 0);
    await runTimer({ cron: '0 12 * * *' }, watched, env(), { now: new Date('2027-01-05T12:00:05Z') }).catch(() => undefined);
    assert.ok(seen.length > 0 && !seen.some(sql => /auto_checkin_on/.test(sql)));
  } finally { console.log = log; console.error = error; }
  for (const file of ['wrangler.jsonc', 'wrangler.production.jsonc.example']) {
    assert.match(readFileSync(new URL('../worker/' + file, import.meta.url), 'utf8'), /"crons": \["0 11 \* \* \*", "0 12 \* \* \*", "\*\/5 \* \* \* \*"\]/);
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
  // Always the same day: the version code is made from it, and for some days it is all digits, which the card check refuses.
  await pool.query(`update locations set auto_checkin_from = '2026-12-01' where id = 'waunakee'`);
  assert.equal((await save({ daysInAdvance: 20 })).status, 200);
  assert.equal((await save({ autoCheckin: false })).status, 200);
  assert.match((await save({ autoCheckin: true })).json.error.message, /today or later/);
  // The version is our own hash. One that is all digits by chance is not a card number, and a card number is still refused.
  const digits = '1234' + '5678'.repeat(3);
  const patch = async (version: string, changes: unknown) => (await api('PATCH', '/v1/settings/waunakee/booking', { version, changes }, OWNER)).json.error.code;
  assert.equal(await patch(digits, { daysInAdvance: 21 }), 'settings_changed');
  assert.equal(await patch(digits, { note: digits }), 'card_not_allowed');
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

test('the day’s classes say how many are in, by the same rule as the class list, and only for today', async () => {
  const [id, other] = [await makeClass({ hours: 0 }), await makeClass({ hours: 0, title: 'Other' })];
  const yesterday = await makeClass({ hours: 24 });
  for (const member of [ANA, BEN, CAL]) await book(id, member, member === CAL ? 'waitlist' : 'booked');
  await book(other, ANA);
  const list = async () => {
    const rows = (await api('GET', `/v1/schedule/sessions?from=${plus(chicagoToday(), -2)}&through=${chicagoToday()}`)).json.sessions as any[];
    return [id, other, yesterday].map(session => rows.find(row => row.id === session)?.checkedIn);
  };
  const seen = async (session: string) => (await roster(session)).roster.filter((row: any) => row.status === 'booked' && (row.inThisClass || row.checkedInAt)).length;
  assert.deepEqual(await list(), [0, 0, undefined]);
  assert.equal((await api('POST', '/v1/checkins', { memberId: ANA, locationId: 'waunakee', source: 'staff', sessionId: id })).status < 300, true);
  assert.deepEqual(await list(), [1, 0, undefined], 'in for one class is not in for the other');
  await api('POST', '/v1/checkins', { memberId: BEN, locationId: 'waunakee', source: 'staff' });
  await api('POST', '/v1/checkins', { memberId: CAL, locationId: 'waunakee', source: 'staff', sessionId: id });
  assert.deepEqual(await list(), [2, 0, undefined], 'at the door counts, the waitlist does not');
  assert.deepEqual([await seen(id), await seen(other)], [2, 0]);
});
