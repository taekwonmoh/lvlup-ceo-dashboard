/**
 * Setting private lessons up before families book them in the app (switch private_lesson_setup):
 * My lessons works for staff, and nothing a family sees changes until private_lessons_online is on.
 * A pretend Authorize.net and a pretend staff schedule; no network. Every person here is invented.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chicagoInstant } from '../src/dates.ts';
import { setScheduleReader } from '../src/private-lesson-schedule.ts';
import { lessonSwitches } from '../src/private-lesson-setup.ts';
import { dispatchCrm } from '../worker/src/routes.ts';
import { samplePng } from '../src/photo-bytes.ts';
import { call as rawCall, clearMoney, closeDesk, ENV, FAMILY, gateway, login, MEMBER, openDesk, pool, saveCard, TODAY } from './money-desk.ts';

const FLAGS = { EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', CARD_ON_FILE_ENABLED: '1', STAFF_REFUNDS_ENABLED: '1' };
const parent = login({ role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: [FAMILY], platformRole: 'family' });
const teacher = login({ email: 'robin.teach@example.test', platformRole: 'coach', emailVerified: true });
const newTeacher = login({ email: 'jo.teach@example.test', platformRole: 'coach', emailVerified: true });
const owner = login({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner', emailVerified: true });

const inDays = (days: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
const call: typeof rawCall = (who, method, path, body, opts = {}) => rawCall(who, method, path, body, { ...opts, env: { ...FLAGS, ...opts.env } });
async function ask(who: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  try { return await call(who, method, path, body); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}

let n = 0;
let ROBIN = '', JO = '';
const flags = (setup: boolean, online: boolean) => pool.query(
  `update crm_feature_flags set enabled = case key when 'private_lesson_setup' then $1::boolean else $2::boolean end where key in ('private_lesson_setup', 'private_lessons_online')`, [setup, online]);
/** A lesson time as GymDesk brought it over: families see these today. */
async function imported(over: Record<string, unknown> = {}): Promise<{ id: string }> {
  const row: Record<string, unknown> = {
    name: 'Private Lesson with Robin Sample', brand: 'lvlup', location_id: 'waunakee', event_type: 'other', starts_on: inDays(10), ends_on: inDays(10),
    start_time: '16:00', end_time: '16:30', capacity: 1, registered: 0, published: false, instructor_id: ROBIN, ...over,
  };
  const keys = Object.keys(row);
  return (await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id::text as id`, Object.values(row))).rows[0];
}
const seen = async () => (await call(parent, 'GET', '/v1/family/private-lessons')).body as { instructors: any[]; slots: any[]; online?: boolean };
const desk = (who: string, query = '') => ask(who, 'GET', '/v1/private-lessons/desk' + query);
const add = (who: string, body: Record<string, unknown>) => ask(who, 'POST', '/v1/private-lessons/desk/slots', { instructorId: ROBIN, locationId: 'waunakee', day: inDays(12), startTime: '16:00', ...body });
const save = (who: string, body: Record<string, unknown>, id = ROBIN) => ask(who, 'PATCH', `/v1/private-lessons/desk/instructors/${id}`, body);
const takeOff = (who: string, id: string, body: Record<string, unknown> = {}) => ask(who, 'POST', `/v1/private-lessons/desk/slots/${id}/remove`, body);

const clock = { timeoff: {} as Record<string, unknown>, staff: {} as Record<string, unknown> };

before(async () => {
  await openDesk('crm_private_lesson_setup');
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-')`);
  await pool.query(`update private_lesson_instructors set active = false`);
  const staff = async (email: string) => (await pool.query(`insert into staff_users (email, name) values ($1, $1) returning id`, [email])).rows[0].id;
  ROBIN = (await pool.query(
    `insert into private_lesson_instructors (slug, display_name, staff_user_id, location_ids, default_price_cents, default_duration_min, bio, title, active)
     values ('robin-sample', 'Robin Sample', $1, '{waunakee,verona}', 6000, 30, 'The bio families know.', 'Instructor', true) returning id::text as id`, [await staff('robin.teach@example.test')])).rows[0].id;
  // As a new instructor row is made by hand: a name, a login, one school, no rate.
  JO = (await pool.query(
    `insert into private_lesson_instructors (slug, display_name, staff_user_id, location_ids, active)
     values ('jo-sample', 'Jo Sample', $1, '{waunakee}', true) returning id::text as id`, [await staff('jo.teach@example.test')])).rows[0].id;
});
after(async () => { setScheduleReader(undefined); await closeDesk(); });
beforeEach(async () => {
  await clearMoney();
  for (const table of ['private_lesson_desk_times', 'private_lesson_family_view', 'private_lesson_moves', 'event_registrations', 'event_orders', 'events', 'class_sessions',
    'payment_profile_links', 'payment_profiles', 'public_rate_events', 'event_payment_settings', 'private_lesson_photos', 'private_lesson_schedule_copy']) await pool.query(`delete from ${table}`);
  await pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 300, card_fee_fixed_cents = 0`);
  await pool.query(`update private_lesson_instructors set default_price_cents = 6000, default_duration_min = 30, bio = 'The bio families know.', title = 'Instructor', photo_url = null, location_ids = '{waunakee,verona}' where id = $1`, [ROBIN]);
  await pool.query(`update private_lesson_instructors set default_price_cents = null, default_duration_min = 30, bio = null, title = null, photo_url = null, location_ids = '{waunakee}' where id = $1`, [JO]);
  await pool.query(`insert into event_payment_settings (location_id, take_payment_online) values ('waunakee', true) on conflict (location_id) do update set take_payment_online = true`);
  clock.timeoff = {}; clock.staff = {};
  setScheduleReader(async path => (path === 'timeoff' ? clock.timeoff : path === 'staff' ? clock.staff : null));
  await flags(true, false);
});

test('migration 313 runs twice, undoes, and comes back with the switch off; booking on means setup on', async () => {
  const up = readFileSync(new URL('../migrations/313_private_lesson_setup.sql', import.meta.url), 'utf8');
  const down = readFileSync(new URL('../migrations/undo/313_private_lesson_setup.sql', import.meta.url), 'utf8');
  await pool.query(up);
  await pool.query(up);
  await pool.query(down);
  await pool.query(down);
  assert.equal((await pool.query(`select 1 from crm_feature_flags where key = 'private_lesson_setup'`)).rowCount, 0);
  assert.equal((await pool.query(`select to_regclass('private_lesson_desk_times') as a, to_regclass('private_lesson_family_view') as b`)).rows[0].a, null);
  assert.equal((await pool.query(`select 1 from crm_feature_flags where key = 'private_lessons_online'`)).rowCount, 1, 'the other switch is left alone');
  assert.deepEqual(await lessonSwitches(pool), { online: false, desk: false, setupKnown: false });
  await pool.query(up);
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'private_lesson_setup'`)).rows[0].enabled, false);
  assert.deepEqual(await lessonSwitches(pool), { online: false, desk: false, setupKnown: true });
  await flags(true, false);
  assert.deepEqual(await lessonSwitches(pool), { online: false, desk: true, setupKnown: true });
  await flags(false, true);
  assert.deepEqual(await lessonSwitches(pool), { online: true, desk: true, setupKnown: true });
});

test('both switches off: My lessons is off and nothing can be changed', async () => {
  await flags(false, false);
  assert.deepEqual((await desk(teacher)).body, { on: false, charges: false });
  assert.deepEqual((await save(teacher, { bio: 'New' })).body.error.code, 'lessons_off');
  assert.deepEqual((await add(teacher, {})).body.error.code, 'lessons_off');
  assert.equal((await pool.query(`select count(*)::int as n from events`)).rows[0].n, 0);
});

test('setting up: staff change the profile and add times with every check, and a family sees exactly what it saw before', async () => {
  const old = await imported();
  const before = await seen();
  assert.deepEqual([before.instructors.map(one => one.displayName), before.slots.map(one => one.id), before.online], [['Robin Sample'], [old.id], undefined]);

  const page = (await desk(teacher)).body;
  assert.deepEqual([page.on, page.booking, page.instructor.id], [true, false, ROBIN]);
  assert.equal((await save(teacher, { title: 'Master Instructor', bio: 'A new bio.', defaultPriceCents: 7500, defaultDurationMin: 45, locationIds: ['waunakee', 'deforest'] })).status, 200);
  const sent = await dispatchCrm({
    method: 'PUT', url: new URL(`https://crm.example.test/v1/private-lessons/desk/instructors/${ROBIN}/photo`), authorization: teacher, readBody: async () => '{}',
    readRawBody: async () => samplePng(), contentType: 'image/png', pool, env: { ...ENV, ...FLAGS }, tokenSecret: 'local-secret', allowLocalTokens: true,
  } as any) as any;
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.match((await pool.query(`select photo_url from private_lesson_instructors where id = $1`, [ROBIN])).rows[0].photo_url, /\/v1\/public\/private-lessons\/photos\//);
  // The checks are the real ones.
  await pool.query(`insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status) values ('waunakee', 'All Ranks', $1, $2, 20, 'scheduled')`,
    [chicagoInstant(inDays(12), '17:00'), chicagoInstant(inDays(12), '17:45')]);
  clock.staff = { tc_robin: { name: 'Robin', email: 'robin.teach@example.test', loc: 'waunakee' } };
  clock.timeoff = { t1: { empId: 'tc_robin', start: inDays(13), end: inDays(13), type: 'pto', status: 'approved' } };
  assert.match((await add(teacher, { startTime: '16:45' })).body.error.message, /All Ranks is on the class schedule/);
  assert.match((await add(teacher, { day: inDays(13) })).body.error.message, /approved time off that day \(PTO\)/);
  assert.match((await add(teacher, { day: inDays(10), startTime: '16:15' })).body.error.message, /The instructor has another lesson/);
  assert.deepEqual((await add(teacher, { locationId: 'verona' })).body.error.code, 'wrong_school');
  const added = await add(teacher, { startTime: '15:00', weeks: 2 });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const mine = added.body.added.map((one: any) => one.id) as string[];
  assert.equal(mine.length, 2);
  assert.equal((await pool.query(`select count(*)::int as n from private_lesson_desk_times where event_id = any($1::uuid[])`, [mine])).rows[0].n, 2);
  const week = (await desk(teacher, `?from=${inDays(12)}`)).body;
  assert.deepEqual(week.lessons.filter((row: any) => row.id === mine[0]).map((row: any) => [row.added, row.state, row.priceCents]), [[true, 'open', 7500]]);

  // The family: the same answer, to the letter. Old price, old bio, old schools, old times.
  assert.deepEqual(await seen(), before);
  // By its id, on every way in, a time added in setup is not there.
  for (const res of [
    await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: mine[0], memberIds: [MEMBER] }),
    await ask(parent, 'POST', '/v1/family/event-checkout/quote', { eventId: mine[0], memberIds: [MEMBER] }),
    await ask(parent, 'POST', '/v1/family/event-checkout/pay', { eventId: mine[0], memberIds: [MEMBER], key: 'setup-press-of-pay-000001', methodId: await saveCard(FAMILY, 'waunakee', '01'), expectedTotalCents: 7725 }),
  ]) assert.deepEqual([res.status, res.body.error?.code], [404, 'not_found'], JSON.stringify(res.body));
  assert.equal(gateway.moneySent().length, 0);
  assert.equal((await pool.query(`select count(*)::int as n from event_registrations`)).rows[0].n, 0);
  // The old time still answers as it did: the old price, and call the school.
  const call1 = await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: old.id, memberIds: [MEMBER] });
  assert.deepEqual(call1.body.error.code, 'call_school');
  assert.match(call1.body.error.message, /This lesson is \$60(\.00)?\. Call the school/);
  // The family's own lesson pages are for booking in the app, which is off.
  assert.equal((await ask(parent, 'GET', `/v1/family/private-lessons/bookings/${mine[0]}`)).status, 404);
});

test('setting up: only a time added on My lessons is taken off from there; what families can see stays', async () => {
  const old = await imported();
  const booked = await imported({ starts_on: inDays(11), ends_on: inDays(11), registered: 1 });
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, 'registered')`, [booked.id, MEMBER, FAMILY]);
  const mine = (await add(teacher, { startTime: '15:00' })).body.added[0].id as string;
  assert.deepEqual((await takeOff(teacher, old.id)).body.error.code, 'setup_only');
  assert.deepEqual((await takeOff(owner, old.id)).body.error.code, 'setup_only');
  assert.deepEqual((await takeOff(teacher, booked.id, { booked: true })).body.error.code, 'setup_only');
  assert.equal((await pool.query(`select count(*)::int as n from events where cancelled_at is not null`)).rows[0].n, 0);
  assert.equal((await pool.query(`select count(*)::int as n from billing_staff_tasks`)).rows[0].n, 0);
  assert.equal((await takeOff(teacher, mine)).status, 200);
  assert.equal((await pool.query(`select cancelled_at is not null as gone from events where id = $1`, [mine])).rows[0].gone, true);
  // With booking on, the same press works on a time from before.
  await flags(true, true);
  assert.equal((await takeOff(teacher, old.id)).status, 200);
});

test('booking turned on: the times added in setup and the new profile show, and a family books one; off again hides them again', async () => {
  const old = await imported();
  assert.equal((await save(teacher, { bio: 'A new bio.', defaultPriceCents: 7500 })).status, 200);
  const mine = (await add(teacher, { startTime: '15:00' })).body.added[0].id as string;
  const before = await seen();
  assert.deepEqual([before.slots.map(one => one.id), before.instructors[0].bio, before.instructors[0].defaultPriceCents, before.slots[0].priceCents], [[old.id], 'The bio families know.', 6000, 6000]);
  await flags(true, true);
  const now = await seen();
  assert.deepEqual([now.online, now.slots.map(one => one.id).sort(), now.instructors[0].bio, now.instructors[0].defaultPriceCents], [true, [old.id, mine].sort(), 'A new bio.', 7500]);
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const paid = await ask(parent, 'POST', '/v1/family/event-checkout/pay', { eventId: mine, memberIds: [MEMBER], key: 'setup-press-of-pay-000002', methodId: card, expectedTotalCents: 7725 });
  assert.deepEqual([paid.status, paid.body.status], [200, 'paid'], JSON.stringify(paid.body));
  // Only the setup switch on, or booking: the staff page works the same.
  await flags(false, true);
  assert.deepEqual([(await desk(teacher)).body.on, (await desk(teacher)).body.booking], [true, true]);
  assert.equal((await add(teacher, { day: inDays(14) })).status, 201);
  // Booking off again: as before setup.
  await flags(true, false);
  const back = await seen();
  assert.deepEqual([back.slots.map(one => one.id), back.instructors[0].bio, back.instructors[0].defaultPriceCents], [[old.id], 'The bio families know.', 6000]);
});

test('an instructor with no rate and no time coming up is never shown to families; setting up does not show them either', async () => {
  for (const online of [false, true]) {
    await flags(true, online);
    assert.deepEqual((await seen()).instructors.map(one => one.displayName), ['Robin Sample'], `online ${online}`);
  }
  await flags(true, false);
  // The new instructor sets a rate, a bio and a time. Still not there for a family.
  assert.deepEqual([(await desk(newTeacher)).body.instructor?.id, (await desk(newTeacher)).body.link], [JO, 'linked']);
  assert.equal((await save(newTeacher, { bio: 'Hello.', defaultPriceCents: 5000 }, JO)).status, 200);
  const time = await add(newTeacher, { instructorId: JO });
  assert.equal(time.status, 201, JSON.stringify(time.body));
  assert.deepEqual([(await seen()).instructors.map(one => one.displayName), (await seen()).slots], [['Robin Sample'], []]);
  // Booking on: there, with the time.
  await flags(true, true);
  const now = await seen();
  assert.deepEqual([now.instructors.map(one => one.displayName).sort(), now.slots.map(one => one.instructorId)], [['Jo Sample', 'Robin Sample'], [JO]]);
  // A rate and no time: shown. A time and no rate: shown. Neither: not.
  await pool.query(`update events set cancelled_at = now()`);
  assert.deepEqual((await seen()).instructors.map(one => one.displayName).sort(), ['Jo Sample', 'Robin Sample']);
  await pool.query(`update private_lesson_instructors set default_price_cents = null where id = $1`, [JO]);
  assert.deepEqual((await seen()).instructors.map(one => one.displayName), ['Robin Sample']);
  await flags(false, false);
  await pool.query(`update private_lesson_instructors set default_price_cents = null where id = $1`, [ROBIN]);
  assert.deepEqual((await seen()).instructors, [], 'with every switch off too');
  await imported();
  assert.deepEqual((await seen()).instructors.map(one => one.displayName), ['Robin Sample'], 'a time coming up and no rate');
});

test('a database without migration 313: booking in the app works as it did, and nothing asks for the new tables', async () => {
  const down = readFileSync(new URL('../migrations/undo/313_private_lesson_setup.sql', import.meta.url), 'utf8');
  const up = readFileSync(new URL('../migrations/313_private_lesson_setup.sql', import.meta.url), 'utf8');
  await pool.query(down);
  try {
    const old = await imported();
    assert.deepEqual((await seen()).slots.map(one => one.id), [old.id]);
    assert.deepEqual((await desk(teacher)).body, { on: false, charges: false });
    assert.deepEqual((await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: old.id, memberIds: [MEMBER] })).body.error.code, 'call_school');
    await pool.query(`update crm_feature_flags set enabled = true where key = 'private_lessons_online'`);
    assert.equal((await save(teacher, { bio: 'A new bio.' })).status, 200);
    const mine = await add(teacher, { startTime: '15:00' });
    assert.equal(mine.status, 201, JSON.stringify(mine.body));
    assert.equal((await takeOff(teacher, old.id)).status, 200);
    assert.deepEqual((await seen()).slots.map(one => one.id), [mine.body.added[0].id]);
    assert.equal((await desk(teacher)).body.lessons.length >= 0, true);
  } finally {
    await pool.query(`update crm_feature_flags set enabled = false where key = 'private_lessons_online'`);
    await pool.query(up);
  }
});
