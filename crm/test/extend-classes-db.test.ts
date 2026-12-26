/** Weekly classes that keep themselves on the calendar, against a blank database. Invented classes. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { DAYS_AHEAD, extendClasses } from '../src/extend-classes.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_extend_classes';
const SECRET = 'test-only-secret';
const today = chicagoToday();
const plus = (n: number) => new Date(Date.parse(today + 'T12:00:00Z') + n * 86400_000).toISOString().slice(0, 10);
const dow = (day: string) => new Date(day + 'T12:00:00Z').getUTCDay();
const END = plus(DAYS_AHEAD);
let pool: pg.Pool;
const env = (over: Partial<CrmWorkerEnv> = {}) => ({
  AUTHORIZENET_MODE: 'sandbox', SCHEDULE_BUILDER_ENABLED: '1', BOOKING_ENABLED: '1', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', ...over,
}) as CrmWorkerEnv;
const token = (platformRole: string, locationIds: string[]) => signToken({
  role: platformRole === 'owner' ? 'admin' : 'staff', platformRole, email: platformRole + '@example.test', locationIds, familyIds: [], memberId: null, canFinance: false,
} as never, SECRET);
const OWNER = token('owner', []);
const LEAD = token('school_lead', ['waunakee']);
const DESK = token('front_desk', ['waunakee']);

async function api(method: string, path: string, body?: unknown, who = OWNER, over: Partial<CrmWorkerEnv> = {}) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { authorization: 'Bearer ' + who, 'content-type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body),
  }), env(over), undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}
/** A weekly class that is on the calendar for the next `days` days. */
async function makeClass(days = 21, over: Record<string, unknown> = {}) {
  const made = await api('POST', '/v1/schedule/templates', {
    locationId: 'waunakee', program: 'taekwondo', title: 'Kids', weekdays: [dow(plus(3))], startLocal: '17:00', durationMin: 45, capacity: 20, waitlistCapacity: 4, instructors: [], startsOn: today, from: today, through: plus(days), ...over,
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return String(made.json.id);
}
const days = async (id: string, status = 'scheduled') => (await pool.query(
  `select occurrence_on::text as on_day from class_sessions where template_id = $1 and status = $2 order by 1`, [id, status])).rows.map(row => row.on_day as string);
const idOn = async (id: string, day: string) => String((await pool.query(`select id from class_sessions where template_id = $1 and occurrence_on = $2::date`, [id, day])).rows[0].id);
const cancel = async (id: string, ...on: string[]) => { for (const day of on) assert.equal((await api('POST', `/v1/schedule/sessions/${await idOn(id, day)}/cancel`, { reason: 'Weather' })).status, 200); };
const weekly = (first: number) => Array.from({ length: 20 }, (_, i) => plus(first + i * 7)).filter(day => day <= END);
const turn = (on: boolean, school = 'waunakee') => pool.query(`update locations set extend_classes_on = $2 where id = $1`, [school, on]);

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
});
beforeEach(async () => {
  await pool.query(`delete from class_sessions`);
  await pool.query(`delete from class_closures`);
  await pool.query(`delete from class_templates`);
  await pool.query(`update locations set extend_classes_on = false`);
  await pool.query(`delete from job_runs`);
});
after(async () => { await pool.end(); });

test('off is the start, and nothing is added while it is off', async () => {
  const id = await makeClass();
  assert.deepEqual(await extendClasses(pool, env()), { schools: {}, classes: 0, failed: [] });
  assert.equal((await days(id)).length, 3);
});

test('on, the class is on the calendar 8 weeks ahead, and a second run adds nothing', async () => {
  await turn(true);
  const id = await makeClass();
  assert.deepEqual(await extendClasses(pool, env()), { schools: { waunakee: 5 }, classes: 5, failed: [] });
  assert.deepEqual(await days(id), weekly(3));
  assert.equal((await extendClasses(pool, env())).classes, 0);
  assert.deepEqual(await days(id), weekly(3));
  const row = (await pool.query(`select title, capacity, to_char(starts_at at time zone 'America/Chicago', 'HH24:MI') as at from class_sessions where template_id = $1 order by occurrence_on desc limit 1`, [id])).rows[0];
  assert.deepEqual(row, { title: 'Kids', capacity: 20, at: '17:00' });
});

test('a closed day stays without a class, for the school and for one class by itself', async () => {
  await turn(true);
  const id = await makeClass();
  assert.equal((await api('POST', '/v1/schedule/close-day', { locationId: 'waunakee', on: plus(31), reason: 'Holiday break' })).status, 200);
  await pool.query(`insert into class_closures (location_id, template_id, closed_on, bookings_policy) values ('waunakee', $1, $2, 'cancel')`, [id, plus(38)]);
  await extendClasses(pool, env());
  assert.deepEqual(await days(id), weekly(3).filter(day => day !== plus(31) && day !== plus(38)));
  assert.equal((await api('POST', '/v1/schedule/open-day', { locationId: 'waunakee', on: plus(31) })).status, 200);
  assert.ok((await days(id)).includes(plus(31)), 'opening the day brings its class back');
});

test('a day somebody canceled stays canceled', async () => {
  await turn(true);
  const id = await makeClass();
  await cancel(id, plus(10));
  await extendClasses(pool, env());
  assert.deepEqual(await days(id, 'cancelled'), [plus(10)]);
  assert.deepEqual(await days(id), weekly(3).filter(day => day !== plus(10)));
});

test('a class whose last two were canceled ended, and one put back goes on', async () => {
  await turn(true);
  const id = await makeClass();
  await cancel(id, plus(10), plus(17));
  assert.equal((await extendClasses(pool, env())).classes, 0);
  assert.deepEqual((await api('GET', '/v1/schedule/extend')).json.leftAlone, [{ id, why: 'canceled', days: [] }]);
  assert.equal((await api('POST', `/v1/schedule/sessions/${await idOn(id, plus(17))}/restore`)).status, 200);
  assert.equal((await extendClasses(pool, env())).classes, 5);
});

test('taking off one of its two days keeps that day off and the other going', async () => {
  await turn(true);
  const id = await makeClass(21, { weekdays: [dow(plus(3)), dow(plus(5))] });
  await cancel(id, plus(12), plus(19));
  await extendClasses(pool, env());
  assert.deepEqual(await days(id), [...weekly(3), plus(5)].sort());
  assert.deepEqual((await api('GET', '/v1/schedule/extend')).json.leftAlone, [{ id, why: 'canceled', days: [dow(plus(5))] }]);
});

test('a day of the week that was off and is put back gets the weeks it missed, and nothing else changes', async () => {
  await turn(true);
  const id = await makeClass(21, { weekdays: [dow(plus(3)), dow(plus(5))] });
  await cancel(id, plus(10), plus(17));
  await extendClasses(pool, env());
  assert.deepEqual(await days(id), [plus(3), ...weekly(5)].sort());
  assert.equal((await api('POST', `/v1/schedule/sessions/${await idOn(id, plus(17))}/restore`)).status, 200);
  assert.equal((await extendClasses(pool, env())).classes, 5);
  assert.deepEqual(await days(id), [...weekly(3).filter(day => day !== plus(10)), ...weekly(5)].sort());
  assert.deepEqual(await days(id, 'cancelled'), [plus(10)], 'the other canceled day stays canceled');
  assert.deepEqual((await api('GET', '/v1/schedule/extend')).json.leftAlone, []);
  assert.equal((await extendClasses(pool, env())).classes, 0);
});

test('a class whose last day was moved to another time or day does not come back on the old one', async () => {
  await turn(true);
  const id = await makeClass(21, { weekdays: [dow(plus(3)), dow(plus(5))] });
  await pool.query(`update class_sessions set starts_at = starts_at + interval '1 day', ends_at = ends_at + interval '1 day' where id = $1`, [await idOn(id, plus(17))]);
  await extendClasses(pool, env());
  assert.deepEqual(await days(id), [...weekly(3), ...weekly(5)].sort());
  const on = (await pool.query(`select count(*)::int as n from class_sessions where template_id = $1 and (starts_at at time zone 'America/Chicago')::date = $2::date`, [id, plus(17)])).rows[0].n;
  assert.equal(on, 0);
});

test('a class that moved to another weekday goes on there, and nothing is said about its old day', async () => {
  await turn(true);
  const id = await makeClass(40);
  const moved = await api('PATCH', `/v1/schedule/templates/${id}`, {
    locationId: 'waunakee', program: 'taekwondo', title: 'Kids', weekdays: [dow(plus(5))], startLocal: '17:00', durationMin: 45, capacity: 20, waitlistCapacity: 4, instructors: [], startsOn: today, applyTo: 'future', from: plus(1),
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.json));
  assert.ok((await days(id, 'cancelled')).length >= 2, 'the old days are off the calendar');
  await extendClasses(pool, env());
  const on = await days(id);
  assert.deepEqual([...new Set(on.map(dow))], [dow(plus(5))]);
  assert.ok(on[on.length - 1] > plus(DAYS_AHEAD - 7));
  assert.deepEqual((await api('GET', '/v1/schedule/extend')).json.leftAlone, []);
});

test('a class whose only date left was canceled stays off, and is named; adding weeks by hand keeps it going', async () => {
  await turn(true);
  const id = await makeClass(3, { title: 'No longer offered' });
  await cancel(id, plus(3));
  const both = await makeClass(6, { title: 'Two days', weekdays: [dow(plus(3)), dow(plus(5))] });
  await cancel(both, plus(5));
  await extendClasses(pool, env());
  assert.deepEqual(await days(id), []);
  assert.deepEqual(await days(both), weekly(3), 'only the day that was taken off stays off');
  assert.deepEqual((await api('GET', '/v1/schedule/extend')).json.leftAlone.sort((a: any, b: any) => a.days.length - b.days.length), [{ id, why: 'canceled', days: [] }, { id: both, why: 'canceled', days: [dow(plus(5))] }]);
  assert.equal((await api('POST', `/v1/schedule/templates/${id}/publish`, { from: plus(1), through: plus(20) })).status, 200);
  await extendClasses(pool, env());
  assert.deepEqual(await days(id), weekly(10));
});

test('two weeks the school was closed do not end a class', async () => {
  await turn(true);
  const id = await makeClass();
  for (const day of [plus(10), plus(17)]) await api('POST', '/v1/schedule/close-day', { locationId: 'waunakee', on: day, reason: 'Holiday break' });
  assert.equal((await extendClasses(pool, env())).classes, 5);
  assert.deepEqual(await days(id, 'cancelled'), [plus(10), plus(17)]);
});

test('a last day, a class that is off, a belt test, and a class that stopped are left alone', async () => {
  await turn(true);
  const ending = await makeClass(21, { title: 'Until spring', endsOn: plus(30) });
  const off = await makeClass(21, { title: 'Off' });
  await pool.query(`update class_templates set active = false where id = $1`, [off]);
  const exam = await makeClass(21, { title: 'Test', sessionKind: 'belt_test' });
  const old = await makeClass(3, { title: 'Old' });
  await pool.query(`update class_sessions set occurrence_on = $2::date, starts_at = starts_at - interval '30 days', ends_at = ends_at - interval '30 days' where template_id = $1`, [old, plus(-27)]);
  assert.equal((await extendClasses(pool, env())).classes, 0);
  for (const id of [ending, off, exam]) assert.equal((await days(id)).length, 3);
  assert.deepEqual((await api('GET', '/v1/schedule/extend')).json.leftAlone, [{ id: old, why: 'stopped' }]);
});

test('a class that ran out last week goes on from tomorrow, and a new time stays the new time', async () => {
  await turn(true);
  const id = await makeClass(3);
  await pool.query(`update class_sessions set occurrence_on = occurrence_on - 7, starts_at = starts_at - interval '7 days', ends_at = ends_at - interval '7 days' where template_id = $1`, [id]);
  await pool.query(`update class_templates set start_local = '18:15' where id = $1`, [id]);
  await extendClasses(pool, env());
  assert.deepEqual(await days(id), [plus(-4), ...weekly(3)]);
  assert.equal((await pool.query(`select count(*)::int as n from class_sessions where template_id = $1 and to_char(starts_at at time zone 'America/Chicago', 'HH24:MI') = '18:15'`, [id])).rows[0].n, weekly(3).length);
});

test('one class that fails is named, and the others go on', async () => {
  await turn(true);
  const bad = await makeClass(21, { title: 'Broken' });
  const good = await makeClass();
  await pool.query(`create function pg_temp_fail() returns trigger language plpgsql as $$ begin if new.title = 'Broken' then raise exception 'no'; end if; return new; end $$`);
  await pool.query(`create trigger fail_broken before insert on class_sessions for each row execute function pg_temp_fail()`);
  const quiet = console.error;
  console.error = () => undefined;
  try {
    assert.deepEqual(await extendClasses(pool, env()), { schools: { waunakee: 5 }, classes: 5, failed: [bad] });
  } finally {
    console.error = quiet;
    await pool.query(`drop trigger fail_broken on class_sessions`);
    await pool.query(`drop function pg_temp_fail()`);
  }
  assert.deepEqual(await days(good), weekly(3));
});

test('only an owner turns it on, and it starts right away; a lead, ops, and the desk see it and cannot change it', async () => {
  const id = await makeClass();
  const other = await makeClass(21, { locationId: 'verona' });
  for (const who of [LEAD, token('ops', ['waunakee']), DESK]) {
    const refused = await api('POST', '/v1/schedule/extend', { locationId: 'waunakee', on: true }, who);
    assert.deepEqual([refused.status, refused.json.error.message], [403, 'Only an owner changes this.']);
    assert.equal((await api('GET', '/v1/schedule/extend', undefined, who)).json.mayChange, false);
  }
  assert.equal((await days(id)).length, 3, 'nothing was added');
  assert.equal((await api('POST', '/v1/schedule/extend', { locationId: 'waunakee' }, OWNER)).status, 400);
  const on = await api('POST', '/v1/schedule/extend', { locationId: 'waunakee', on: true }, OWNER);
  assert.deepEqual([on.status, on.json.added, on.json.schools.filter((row: any) => row.on), on.json.mayChange], [200, 5, [{ locationId: 'waunakee', on: true }], true]);
  assert.deepEqual([(await days(id)).length, (await days(other)).length], [8, 3]);
  const offAgain = await api('POST', '/v1/schedule/extend', { locationId: 'waunakee', on: false }, OWNER);
  assert.deepEqual([offAgain.json.schools.some((row: any) => row.on), (await days(id)).length], [false, 8]);
  assert.deepEqual((await pool.query(`select action from audit_log where entity_type = 'location' and location_id = 'waunakee' order by at`)).rows.map(row => row.action), ['weekly_classes_on', 'weekly_classes_off']);
});

test('with the class builder off, nothing is written', async () => {
  await turn(true);
  const id = await makeClass();
  assert.equal((await extendClasses(pool, env({ SCHEDULE_BUILDER_ENABLED: '0' }))).classes, 0);
  assert.equal((await api('GET', '/v1/schedule/extend', undefined, OWNER, { SCHEDULE_BUILDER_ENABLED: '0' })).json.available, false);
  assert.equal((await days(id)).length, 3);
});

test('the migration runs twice, and its undo stops while a school has it on', async () => {
  const forward = readFileSync(new URL('../migrations/202_extend_classes.sql', import.meta.url), 'utf8');
  const undo = readFileSync(new URL('../migrations/undo/202_extend_classes.sql', import.meta.url), 'utf8');
  await turn(true);
  await pool.query(forward);
  assert.equal((await pool.query(`select extend_classes_on as is_on from locations where id = 'waunakee'`)).rows[0].is_on, true);
  const db = await pool.connect();
  try {
    await assert.rejects(db.query(undo), /STOP: a school still keeps/);
    await db.query('rollback');
    await db.query(`update locations set extend_classes_on = false`);
    await db.query(undo);
  } finally { db.release(); }
  assert.deepEqual(await extendClasses(pool, env()), { schools: {}, classes: 0, failed: [] }, 'the Worker runs before the column is there');
  await pool.query(forward);
});
