/** The classes a student usually comes to, on GET /v1/family/schedule. Invented people, a blank database. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { addDays, mondayOf } from '../src/class-access.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { classNameKey } from '../src/usual-classes.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_usual_classes';
const SECRET = 'test-only-secret';
let serial = 0;
const next = () => '00000000-0000-4000-8000-' + String(++serial).padStart(12, '0');
const today = chicagoToday();
/** Monday of next week, so the whole week is ahead. History is on the same weekdays before it, from last week back: this week's class can still be to come. */
const MON = addDays(mondayOf(today), 7);
const WED = addDays(MON, 2);
const SUN = addDays(MON, 6);
const back = (day: string, weeks: number) => addDays(day, -7 * (weeks + 1));
let pool: pg.Pool;
let FAMILY = ''; let LEO = ''; let MAYA = ''; let OTHER_FAMILY = ''; let SAM = '';

const env = { AUTHORIZENET_MODE: 'sandbox', BOOKING_ENABLED: '1', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' } as CrmWorkerEnv;
const parent = (family: string) => signToken({ role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: [family], memberId: null, canFinance: false } as never, SECRET);
async function api(method: string, path: string, who: string, body?: unknown) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { authorization: 'Bearer ' + who, 'content-type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body),
  }), env, undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}
const usual = async (family = FAMILY, from = today, to = SUN) => {
  const res = await api('GET', `/v1/family/schedule?from=${from}&to=${to}`, parent(family));
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.usual as { memberId: string; sessionId: string; full?: true }[];
};
async function student(family: string, first: string, school = 'waunakee'): Promise<string> {
  const id = next();
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name) values ($1, $2, $3, $4, 'Test')`, [id, family, school, first]);
  return id;
}
async function lesson(day: string, over: { title?: string; time?: string; school?: string; capacity?: number; status?: string } = {}): Promise<string> {
  const id = next();
  await pool.query(
    `insert into class_sessions (id, location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status)
     values ($1, $2, $3, ($4::date + $5::time) at time zone 'America/Chicago', (($4::date + $5::time) at time zone 'America/Chicago') + interval '45 minutes', $6, 5, $7)`,
    [id, over.school || 'waunakee', over.title || 'LVLUP - Beginners', day, over.time || '16:30', over.capacity || 20, over.status || 'scheduled'],
  );
  return id;
}
const seat = (sessionId: string, memberId: string, status = 'booked', how: string | null = null) =>
  pool.query(`insert into bookings (id, session_id, kind, member_id, status, cancelled_with_class) values ($1, $2, 'member', $3, $4, $5)`, [next(), sessionId, memberId, status, how]);
const door = (sessionId: string, memberId: string, day: string) => pool.query(
  `insert into checkins (member_id, location_id, checked_in_at, checkin_on, class_session_id, dedupe_key) values ($1, 'waunakee', now(), $2, $3, $4)`, [memberId, day, sessionId, next()]);
const copied = (memberId: string, day: string, over: { name?: string; time?: string | null; status?: string; school?: string } = {}) => pool.query(
  `insert into imported_bookings (location_id, gymdesk_member_id, member_id, gymdesk_ref, booked_on, class_name, kind, status, class_time) values ($1, 'g1', $2, $3, $4, $5, 'member', $6, $7)`,
  [over.school || 'waunakee', memberId, next(), day, over.name ?? 'LVLUP - Beginners', over.status || 'booked', over.time === undefined ? '16:30' : over.time]);

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
});
after(async () => { if (pool) await pool.end(); });
beforeEach(async () => {
  for (const table of ['checkins', 'imported_bookings', 'bookings', 'class_sessions']) await pool.query(`delete from ${table}`);
  await pool.query(`update locations set class_limits_on = false`);
  FAMILY = next(); OTHER_FAMILY = next();
  await pool.query(`insert into families (id) values ($1), ($2)`, [FAMILY, OTHER_FAMILY]);
  LEO = await student(FAMILY, 'Leo'); MAYA = await student(FAMILY, 'Maya'); SAM = await student(OTHER_FAMILY, 'Sam');
});

test('a class booked twice in the last five weeks is usual, once is not, and nothing is booked by asking', async () => {
  for (const weeks of [1, 2]) await seat(await lesson(back(MON, weeks)), LEO);
  await seat(await lesson(back(WED, 1)), LEO);
  const [monday, , ] = [await lesson(MON), await lesson(WED), await lesson(MON, { time: '17:30' }), await lesson(MON, { title: 'Weapons' })];
  assert.deepEqual(await usual(), [{ memberId: LEO, sessionId: monday }]);
  assert.equal((await pool.query(`select count(*)::int as n from bookings where session_id = $1`, [monday])).rows[0].n, 0);
});

test('check-ins and classes copied from the old system count too, and the same day counts once', async () => {
  const last = await lesson(back(MON, 1));
  await seat(last, LEO); await door(last, LEO, back(MON, 1)); await copied(LEO, back(MON, 1));
  const monday = await lesson(MON);
  assert.deepEqual(await usual(), [], 'one day, three records');
  await copied(LEO, back(MON, 3), { name: ' lvlup \u2013  BEGINNERS' });
  assert.deepEqual(await usual(), [{ memberId: LEO, sessionId: monday }]);
  await copied(MAYA, back(WED, 1), { time: null }); await copied(MAYA, back(WED, 2), { status: 'canceled' }); await copied(MAYA, back(WED, 3));
  await lesson(WED);
  assert.deepEqual((await usual()).map(row => row.memberId), [LEO], 'no time and canceled never count');
});

test('a class the family gave up does not count, one the school called off does, and old ones are forgotten', async () => {
  const wednesday = await lesson(WED); const monday = await lesson(MON);
  await seat(await lesson(back(WED, 1)), LEO, 'cancelled'); await seat(await lesson(back(WED, 2)), LEO, 'cancelled'); await seat(await lesson(back(WED, 3)), LEO, 'waitlist');
  assert.deepEqual(await usual(), []);
  await seat(await lesson(back(MON, 1), { status: 'cancelled' }), LEO, 'cancelled', 'booked'); await seat(await lesson(back(MON, 2)), LEO, 'no_show');
  assert.deepEqual(await usual(), [{ memberId: LEO, sessionId: monday }]);
  await seat(await lesson(back(WED, 7)), MAYA); await seat(await lesson(back(WED, 8)), MAYA);
  assert.ok(!(await usual()).some(row => row.sessionId === wednesday));
});

test('only the family\u2019s own children, only at their own school, and only what is not booked yet', async () => {
  for (const weeks of [1, 2]) { const id = await lesson(back(MON, weeks)); for (const who of [LEO, MAYA, SAM]) await seat(id, who); }
  const monday = await lesson(MON); await lesson(MON, { school: 'verona' });
  assert.deepEqual((await usual()).map(row => [row.memberId, row.sessionId]).sort(), [[LEO, monday], [MAYA, monday]].sort());
  assert.deepEqual((await usual(OTHER_FAMILY)).map(row => row.memberId), [SAM]);
  await seat(monday, LEO); await seat(monday, MAYA, 'waitlist');
  assert.deepEqual(await usual(), []);
  await pool.query(`update members set status = 'cancelled' where id = $1`, [SAM]);
  assert.deepEqual(await usual(OTHER_FAMILY), [], 'a student who left');
});

test('a class that was canceled for a student is not offered again, unless the school called it off', async () => {
  for (const weeks of [1, 2]) { const id = await lesson(back(MON, weeks)); for (const who of [LEO, MAYA]) await seat(id, who); }
  const monday = await lesson(MON);
  assert.equal((await usual()).length, 2);
  const booked = await api('POST', '/v1/family/class-bookings', parent(FAMILY), { sessionId: monday, memberIds: [LEO] });
  assert.equal(booked.json.booking.results[0].result, 'booked', JSON.stringify(booked.json));
  const canceled = await api('POST', `/v1/bookings/${booked.json.booking.results[0].bookingId}/cancel`, parent(FAMILY), {});
  assert.equal(canceled.status, 200, JSON.stringify(canceled.json));
  assert.deepEqual(await usual(), [{ memberId: MAYA, sessionId: monday }], 'the parent took Leo off this one');
  await seat(monday, MAYA, 'late_cancel');
  assert.deepEqual(await usual(), []);
  await pool.query(`delete from bookings where session_id = $1`, [monday]);
  await seat(monday, LEO, 'cancelled', 'booked');
  assert.deepEqual((await usual()).map(row => row.memberId).sort(), [LEO, MAYA].sort(), 'the school called it off, and it is on again');
});

test('a full class is marked full, a canceled or far one is never offered', async () => {
  for (const weeks of [1, 2]) await seat(await lesson(back(MON, weeks)), LEO);
  const monday = await lesson(MON, { capacity: 1 }); await seat(monday, SAM);
  await lesson(addDays(MON, 7), { status: 'cancelled' }); await lesson(addDays(MON, 35));
  assert.deepEqual(await usual(FAMILY, today, addDays(MON, 60)), [{ memberId: LEO, sessionId: monday, full: true }]);
});

test('a student on hold, or not allowed in the class by membership, is not offered it', async () => {
  const membership = next(); const plan = next();
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', 'Standard', 'taekwondo', 4000, 'monthly')`, [plan]);
  await pool.query(`insert into memberships (id, family_id, plan_id, location_id, status, started_on, anchor_on) values ($1, $2, $3, 'waunakee', 'active', $4, $4)`, [membership, FAMILY, plan, back(MON, 8)]);
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, LEO]);
  for (const weeks of [1, 2]) { await seat(await lesson(back(MON, weeks)), LEO); await seat(await lesson(back(WED, weeks)), LEO); }
  const monday = await lesson(MON); const wednesday = await lesson(WED);
  assert.deepEqual((await usual()).map(row => row.sessionId), [monday, wednesday]);
  await pool.query(`insert into holds (membership_id, start_on, end_on, status, reason) values ($1, $2, $3, 'approved', 'injury')`, [membership, today, addDays(MON, 1)]);
  assert.deepEqual((await usual()).map(row => row.sessionId), [wednesday], 'the hold ends on Tuesday');
  await pool.query(`update locations set class_limits_on = true where id = 'waunakee'`);
  await pool.query(`insert into class_access_titles (title_key, title, kind, counts) values (public.class_name_key('LVLUP - Beginners'), 'LVLUP - Beginners', 'legacy', true)
    on conflict (title_key) do update set kind = 'legacy', counts = true`);
  await pool.query(`insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, gymdesk_next_bill_on, gymdesk_subscription_id) values ('waunakee', 'g1', $1, 'Grandfathered Basic', 4000, $2, 's1')`, [membership, addDays(today, 20)]);
  const seen = await api('GET', `/v1/family/schedule?from=${MON}&to=${SUN}`, parent(FAMILY));
  const access = seen.json.sessions.find((row: any) => row.id === wednesday).access.find((row: any) => row.memberId === LEO);
  assert.equal(access.allowed, false);
  assert.deepEqual(seen.json.usual, [], 'a class for Legacy members only');
  assert.ok('pool' in access);
});

test('one class of three that fails leaves the other two booked', async () => {
  const ids = [await lesson(MON), await lesson(WED), await lesson(addDays(MON, 3))];
  await pool.query(`update class_sessions set status = 'cancelled' where id = $1`, [ids[1]]);
  const answers = [];
  for (const sessionId of ids) {
    const res = await api('POST', '/v1/family/class-bookings', parent(FAMILY), { sessionId, memberIds: [LEO] });
    answers.push(res.json.booking?.results?.[0]?.result || res.json.error?.message);
  }
  assert.deepEqual([answers[0], answers[2]], ['booked', 'booked'], JSON.stringify(answers));
  assert.ok(answers[1] && answers[1] !== 'booked', 'the one that failed says why');
  assert.equal((await pool.query(`select count(*)::int as n from bookings where member_id = $1 and status = 'booked'`, [LEO])).rows[0].n, 2);
});

test('the class name is matched however the spaces, dashes and capitals are typed', () => {
  assert.equal(classNameKey(' LVLUP \u2014  Beginners\u00a0'), 'lvlup - beginners');
});
