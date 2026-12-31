/**
 * Private lessons booked and paid in the app: the switch, who may change what, what blocks a time,
 * one student for each time, and the cancel and move rule. A pretend Authorize.net; no network.
 * Every person here is invented.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dispatchCrm } from '../worker/src/routes.ts';
import { chicagoInstant } from '../src/dates.ts';
import { samplePng, sampleJpeg } from '../src/photo-bytes.ts';
import { clockMinutes, overlaps } from '../src/private-lesson-conflicts.ts';
import { lessonChoices } from '../src/private-lesson-family.ts';
import { lessonRuleWords } from '../src/private-lesson-rules.ts';
import { approvedOff, clockLink, setScheduleReader } from '../src/private-lesson-schedule.ts';
import {
  allowRefunds, call as rawCall, clearMoney, closeDesk, ENV, FAMILY, gateway, login, MEMBER, openDesk, pool, saveCard, TODAY,
} from './money-desk.ts';

const FLAGS = { EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', CARD_ON_FILE_ENABLED: '1', STAFF_REFUNDS_ENABLED: '1' };
const SIBLING = '00000000-0000-4000-8000-0000000000c3';
const OTHER_FAMILY = '00000000-0000-4000-8000-0000000000a9';
const OTHER_MEMBER = '00000000-0000-4000-8000-0000000000c9';
const parent = login({ role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: [FAMILY], platformRole: 'family' });
const otherParent = login({ role: 'guardian', email: 'other@example.test', locationIds: [], familyIds: [OTHER_FAMILY], platformRole: 'family' });
const owner = login({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner', emailVerified: true });
const teacher = login({ email: 'robin.teach@example.test', platformRole: 'coach', emailVerified: true });
const otherTeacher = login({ email: 'sky.teach@example.test', platformRole: 'coach', emailVerified: true });
const notVerified = login({ email: 'robin.teach@example.test', platformRole: 'coach' });
const lead = login({ email: 'lead@example.test', platformRole: 'school_lead', emailVerified: true });
const veronaLead = login({ email: 'verona.lead@example.test', platformRole: 'school_lead', emailVerified: true, locationIds: ['verona'] });
const frontDesk = login({ email: 'desk@example.test', platformRole: 'front_desk', emailVerified: true });

const inDays = (days: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
/** The Chicago day and clock of a moment. */
const wall = (at: Date) => {
  const text = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  return { day: text.slice(0, 10), time: text.slice(11, 16) };
};
const hoursFromNow = (hours: number) => wall(new Date(Date.now() + hours * 3600000));

const call: typeof rawCall = (who, method, path, body, opts = {}) => rawCall(who, method, path, body, { ...opts, env: { ...FLAGS, ...opts.env } });
async function ask(who: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  try { return await call(who, method, path, body); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message, details: err.details } } };
  }
}
/** A picture goes up as bytes, not JSON. */
async function upload(who: string, method: string, path: string, bytes: Uint8Array, contentType: string): Promise<{ status: number; body: any; bytes?: Uint8Array; contentType?: string }> {
  try {
    return await dispatchCrm({
      method, url: new URL('https://crm.example.test' + path), authorization: who, readBody: async () => '{}', readRawBody: async () => bytes, contentType,
      pool, env: { ...ENV, ...FLAGS }, tokenSecret: 'local-secret', allowLocalTokens: true,
    } as any) as any;
  } catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}

let n = 0;
const newKey = () => `lesson-press-of-pay-${String(++n).padStart(6, '0')}`;
let ROBIN = '', SKY = '';
const flag = (on: boolean) => pool.query(`update crm_feature_flags set enabled = $1 where key = 'private_lessons_online'`, [on]);

async function addLesson(over: Record<string, unknown> = {}): Promise<{ id: string }> {
  const row: Record<string, unknown> = {
    name: 'Private Lesson with Robin Sample', brand: 'lvlup', location_id: 'waunakee', event_type: 'other', starts_on: inDays(10), ends_on: inDays(10),
    start_time: '16:00', end_time: '16:30', capacity: 1, registered: 0, published: false, instructor_id: ROBIN, ...over,
  };
  const keys = Object.keys(row);
  return (await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id::text as id`, Object.values(row))).rows[0];
}
const addClass = (day: string, start: string, end: string, over: { status?: string; school?: string } = {}) => pool.query(
  `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status) values ($1, 'All Ranks', $2, $3, 20, $4)`,
  [over.school || 'waunakee', chicagoInstant(day, start), chicagoInstant(day, end), over.status || 'scheduled']);
const addEvent = (day: string, start: string | null, end: string | null, over: Record<string, unknown> = {}) => addLesson({
  name: 'Board Breaking Seminar', instructor_id: null, event_type: 'seminar', starts_on: day, ends_on: day, start_time: start, end_time: end, capacity: 30, published: true, slug: `seminar-${++n}`, ...over,
});
const turnOn = (...schools: string[]) => Promise.all(schools.map(school => pool.query(
  `insert into event_payment_settings (location_id, take_payment_online) values ($1, true) on conflict (location_id) do update set take_payment_online = true`, [school])));

const quote = (who: string, lesson: { id: string }, body: Record<string, unknown> = {}) =>
  ask(who, 'POST', '/v1/family/event-checkout/quote', { eventId: lesson.id, memberIds: [MEMBER], ...body });
const pay = (who: string, lesson: { id: string }, body: Record<string, unknown> = {}) =>
  ask(who, 'POST', '/v1/family/event-checkout/pay', { eventId: lesson.id, memberIds: [MEMBER], key: newKey(), ...body });
const charges = () => gateway.moneySent().filter((txn: any) => txn.transactionType !== 'refundTransaction');
const taken = async (id: string) => Number((await pool.query(`select registered from events where id = $1`, [id])).rows[0].registered);
const signUps = async (id: string) => (await pool.query(`select * from event_registrations where event_id = $1 and status = 'registered'`, [id])).rows;
const tasks = async () => (await pool.query(`select title, body from billing_staff_tasks order by created_at`)).rows;
const slots = async (who = parent) => (await call(who, 'GET', '/v1/family/private-lessons')).body.slots as Array<Record<string, any>>;
const desk = (who: string, query = '') => ask(who, 'GET', '/v1/private-lessons/desk' + query);
const add = (who: string, body: Record<string, unknown>) => ask(who, 'POST', '/v1/private-lessons/desk/slots', { instructorId: ROBIN, locationId: 'waunakee', day: inDays(10), startTime: '16:00', ...body });

/** A pretend staff schedule. Nothing here reaches the real one. */
const clock = { timeoff: {} as Record<string, unknown>, staff: {} as Record<string, unknown>, posted: {} as Record<string, unknown>, down: false, asked: [] as string[] };
const clockReader = async (path: string) => {
  clock.asked.push(path);
  if (clock.down) throw new Error('down');
  if (path === 'timeoff') return clock.timeoff;
  if (path === 'staff') return clock.staff;
  return clock.posted[path] ?? null;
};
const mondayOf = (day: string) => { const at = new Date(day + 'T12:00:00Z'); return new Date(at.getTime() - ((at.getUTCDay() + 6) % 7) * 86400000).toISOString().slice(0, 10); };
/** The copy of the schedule is a minute old, so the next listing reads again. */
const aMinuteLater = () => pool.query(`update private_lesson_schedule_copy set read_at = read_at - interval '2 minutes', tried_at = tried_at - interval '2 minutes'`);

/** Riley's family pays for a lesson with its saved card. $60 and the 3% card fee. */
async function book(lesson: { id: string }): Promise<string> {
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const res = await pay(parent, lesson, { methodId: card, expectedTotalCents: 6180 });
  assert.deepEqual([res.status, res.body.status, res.body.charged], [200, 'paid', true], JSON.stringify(res.body));
  return String((await signUps(lesson.id))[0].id);
}

before(async () => {
  await openDesk('crm_private_lessons_online');
  await pool.query(`insert into families (id) values ($1)`, [OTHER_FAMILY]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, status) values
       ($1, $2, 'waunakee', 'Morgan', 'Sample', 'active'), ($3, $4, 'waunakee', 'Quinn', 'Second', 'active')`, [SIBLING, FAMILY, OTHER_MEMBER, OTHER_FAMILY]);
  const guardian = await pool.query(`insert into guardians (email, first_name, last_name) values ('other@example.test', 'Lee', 'Second') returning id`);
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [OTHER_FAMILY, guardian.rows[0].id]);
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-')`);
  await pool.query(`update private_lesson_instructors set active = false`);
  const staff = async (email: string) => (await pool.query(`insert into staff_users (email, name) values ($1, $1) returning id`, [email])).rows[0].id;
  const instructor = async (slug: string, name: string, staffId: string, schools: string[]) => (await pool.query(
    `insert into private_lesson_instructors (slug, display_name, staff_user_id, location_ids, default_price_cents, default_duration_min, active)
     values ($1, $2, $3, $4, 6000, 30, true) returning id::text as id`, [slug, name, staffId, schools])).rows[0].id;
  ROBIN = await instructor('robin-sample', 'Robin Sample', await staff('robin.teach@example.test'), ['waunakee', 'verona']);
  SKY = await instructor('sky-sample', 'Sky Sample', await staff('sky.teach@example.test'), ['waunakee']);
});
after(async () => { setScheduleReader(undefined); await closeDesk(); });
beforeEach(async () => {
  await clearMoney();
  for (const table of ['private_lesson_moves', 'event_registrations', 'event_orders', 'events', 'class_closures', 'class_sessions', 'class_templates',
    'payment_profile_links', 'payment_profiles', 'public_rate_events', 'event_payment_settings', 'private_lesson_photos', 'private_lesson_settings', 'private_lesson_schedule_copy']) await pool.query(`delete from ${table}`);
  await pool.query(`update private_lesson_instructors set clock_staff_id = null`);
  await pool.query(`update private_lesson_instructors set location_ids = case when id = $1 then array['waunakee', 'verona'] else array['waunakee'] end where id = any($2::uuid[])`, [ROBIN, [ROBIN, SKY]]);
  await pool.query(`update staff_users set clock_staff_id = null`);
  clock.timeoff = {}; clock.staff = {}; clock.posted = {}; clock.down = false; clock.asked.length = 0;
  setScheduleReader(clockReader);
  await pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 300, card_fee_fixed_cents = 0`);
  await pool.query(`update private_lesson_instructors set default_price_cents = 6000, default_duration_min = 30, bio = null, title = null, photo_url = null, active = true where id = any($1::uuid[])`, [[ROBIN, SKY]]);
  await flag(true);
  await turnOn('waunakee', 'verona');
});

// ---------------------------------------------------------------------------
// The switch
// ---------------------------------------------------------------------------

test('the migration runs twice, undoes, and comes back with the switch off', async () => {
  const up = readFileSync(new URL('../migrations/311_private_lessons_online.sql', import.meta.url), 'utf8');
  const down = readFileSync(new URL('../migrations/undo/311_private_lessons_online.sql', import.meta.url), 'utf8');
  await pool.query(up);
  await pool.query(up);
  await pool.query(down);
  assert.equal((await pool.query(`select 1 from crm_feature_flags where key = 'private_lessons_online'`)).rowCount, 0);
  assert.equal((await pool.query(`select to_regclass('private_lesson_photos') as t`)).rows[0].t, null);
  await pool.query(up);
  assert.equal((await pool.query(`select enabled from crm_feature_flags where key = 'private_lessons_online'`)).rows[0].enabled, false);
});

test('with the switch off everything answers as it did before', async () => {
  await flag(false);
  const lesson = await addLesson();
  // A class in the way changes nothing while the switch is off: the time is still listed.
  await addClass(inDays(10), '16:00', '16:45');
  const list = (await call(parent, 'GET', '/v1/family/private-lessons')).body;
  assert.deepEqual(Object.keys(list).sort(), ['charges', 'instructors', 'slots']);
  assert.equal(list.slots.length, 1);
  assert.equal('payOnline' in list.slots[0], false);
  const card = await saveCard(FAMILY, 'waunakee', '01');
  for (const res of [
    await quote(parent, lesson),
    await pay(parent, lesson, { methodId: card, expectedTotalCents: 6180 }),
    await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: lesson.id, memberIds: [MEMBER] }),
  ]) assert.deepEqual([res.status, res.body.error.code], [409, 'call_school']);
  assert.equal(charges().length, 0);
  assert.equal(await taken(lesson.id), 0);
  // The new addresses are not there.
  const missing = await ask(parent, 'GET', `/v1/family/private-lessons/bookings/${lesson.id}`);
  assert.equal(missing.status, 404);
  const page = await desk(teacher);
  assert.deepEqual(page.body, { on: false, charges: false });
  assert.deepEqual((await desk(owner)).body, { on: false, charges: false });
  for (const res of [
    await add(teacher, {}),
    await ask(teacher, 'PATCH', `/v1/private-lessons/desk/instructors/${ROBIN}`, { bio: 'Hello.' }),
    await ask(teacher, 'POST', `/v1/private-lessons/desk/slots/${lesson.id}/remove`, {}),
    await upload(teacher, 'PUT', `/v1/private-lessons/desk/instructors/${ROBIN}/photo`, samplePng(), 'image/png'),
  ]) assert.deepEqual([res.status, res.body.error.code], [409, 'lessons_off']);
  assert.equal((await pool.query(`select count(*)::int as n from events`)).rows[0].n, 1);
  assert.equal((await pool.query(`select bio from private_lesson_instructors where id = $1`, [ROBIN])).rows[0].bio, null);
  // A reservation list of before has no lesson marks.
  const mine = (await call(parent, 'GET', '/v1/family/reservations')).body;
  assert.equal('lessonChoices' in (mine.upcoming || {}), false);
});

// ---------------------------------------------------------------------------
// Who may change what
// ---------------------------------------------------------------------------

test('an instructor changes their own bio, rate and picture, and nobody else\'s', async () => {
  const page = (await desk(teacher)).body;
  assert.deepEqual([page.link, page.instructor.id, page.instructor.own, page.instructors.length, page.canManage], ['linked', ROBIN, true, 1, false]);
  const saved = await ask(teacher, 'PATCH', `/v1/private-lessons/desk/instructors/${ROBIN}`, {
    title: 'Instructor', bio: 'I teach forms and sparring.', defaultPriceCents: 7500, defaultDurationMin: 45,
    // Not theirs to change, and not read.
    displayName: 'Somebody Else', location_ids: ['deforest'], active: false, staffUserId: null,
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const row = (await pool.query(`select display_name, bio, default_price_cents, default_duration_min, location_ids, active, staff_user_id is not null as linked from private_lesson_instructors where id = $1`, [ROBIN])).rows[0];
  assert.deepEqual(row, { display_name: 'Robin Sample', bio: 'I teach forms and sparring.', default_price_cents: 7500, default_duration_min: 45, location_ids: ['waunakee', 'verona'], active: true, linked: true });
  // Somebody else's record, by its id.
  for (const res of [
    await ask(teacher, 'PATCH', `/v1/private-lessons/desk/instructors/${SKY}`, { bio: 'Mine now.' }),
    await add(teacher, { instructorId: SKY }),
    await upload(teacher, 'PUT', `/v1/private-lessons/desk/instructors/${SKY}/photo`, samplePng(), 'image/png'),
    await ask(teacher, 'DELETE', `/v1/private-lessons/desk/instructors/${SKY}/photo`),
  ]) assert.deepEqual([res.status, res.body.error.code], [403, 'forbidden']);
  const theirs = await addLesson({ instructor_id: SKY, name: 'Private Lesson with Sky Sample' });
  assert.equal((await ask(teacher, 'POST', `/v1/private-lessons/desk/slots/${theirs.id}/remove`, {})).status, 403);
  // Asking for another instructor's page shows their own.
  assert.equal((await desk(teacher, `?instructorId=${SKY}`)).body.instructor.id, ROBIN);
  assert.deepEqual((await ask(teacher, 'PATCH', `/v1/private-lessons/desk/instructors/${ROBIN}`, { bio: 'Text me at 608-555-0100' })).body.error.code, 'no_contact');
  assert.deepEqual((await ask(teacher, 'PATCH', `/v1/private-lessons/desk/instructors/${ROBIN}`, { defaultPriceCents: -5 })).body.error.code, 'bad_price');
});

test('a login is an instructor only through its linked staff login, never by a name or an unverified email', async () => {
  // Google did not verify the email on this sign-in.
  const unverified = (await desk(notVerified)).body;
  assert.deepEqual([unverified.link, unverified.instructor], ['email_not_verified', null]);
  assert.equal((await add(notVerified, {})).status, 403);
  // A login whose name matches an instructor and who is not linked.
  await pool.query(`insert into staff_users (email, name) values ('sky.lookalike@example.test', 'Sky Sample')`);
  const lookalike = login({ email: 'sky.lookalike@example.test', name: 'Sky Sample', platformRole: 'coach', emailVerified: true });
  assert.deepEqual([(await desk(lookalike)).body.link, (await desk(lookalike)).body.instructor], ['not_linked', null]);
  assert.equal((await ask(lookalike, 'PATCH', `/v1/private-lessons/desk/instructors/${SKY}`, { bio: 'Hi.' })).status, 403);
  // A staff login that was turned off.
  await pool.query(`update staff_users set active = false where email = 'robin.teach@example.test'`);
  assert.equal((await ask(teacher, 'PATCH', `/v1/private-lessons/desk/instructors/${ROBIN}`, { bio: 'Hi.' })).status, 403);
  await pool.query(`update staff_users set active = true where email = 'robin.teach@example.test'`);
  // The front desk and a family have no page.
  assert.equal((await add(frontDesk, {})).status, 403);
  assert.equal((await desk(parent)).status, 403);
});

test('an owner or a manager of every one of the instructor\'s schools may change any of it', async () => {
  // Sky teaches at Waunakee only; Robin at Waunakee and Verona.
  assert.equal((await ask(lead, 'PATCH', `/v1/private-lessons/desk/instructors/${SKY}`, { bio: 'Kind and patient.' })).status, 200);
  assert.equal((await ask(lead, 'PATCH', `/v1/private-lessons/desk/instructors/${ROBIN}`, { bio: 'No.' })).status, 403, 'a Waunakee manager does not manage Verona');
  assert.equal((await ask(veronaLead, 'PATCH', `/v1/private-lessons/desk/instructors/${ROBIN}`, { bio: 'No.' })).status, 403);
  assert.equal((await ask(owner, 'PATCH', `/v1/private-lessons/desk/instructors/${ROBIN}`, { bio: 'Yes.' })).status, 200);
  assert.equal((await add(owner, {})).status, 201);
  assert.equal((await add(lead, { instructorId: SKY, startTime: '17:00' })).status, 201);
  const page = (await desk(owner, `?instructorId=${SKY}`)).body;
  assert.deepEqual([page.canManage, page.instructor.id, page.instructor.own], [true, SKY, false]);
  assert.ok(page.instructors.some((one: any) => one.id === ROBIN), 'an owner may open any instructor');
  // The two numbers of the rule are the owner's.
  assert.deepEqual((await ask(lead, 'PUT', '/v1/private-lessons/desk/settings', { refundHours: 1, moveDays: 5 })).body.error.code, 'owner_only');
  assert.deepEqual((await ask(owner, 'PUT', '/v1/private-lessons/desk/settings', { refundHours: 24, moveDays: 30 })).body, { saved: true, refundHours: 24, moveDays: 30 });
  assert.match((await call(parent, 'GET', '/v1/family/private-lessons')).body.rule[0], /^Cancel 24 hours or more/);
});

test('a picture: JPEG, PNG or WebP under 2 MB, cleaned, and shown only for a listed instructor', async () => {
  const path = `/v1/private-lessons/desk/instructors/${ROBIN}/photo`;
  assert.deepEqual((await upload(teacher, 'PUT', path, new TextEncoder().encode('<svg onload=alert(1)>'), 'image/svg+xml')).body.error.code, 'bad_type');
  assert.equal((await upload(teacher, 'PUT', path, new TextEncoder().encode('not a picture at all'), 'image/png')).status, 400);
  assert.deepEqual((await upload(teacher, 'PUT', path, new Uint8Array(2 * 1024 * 1024 + 1), 'image/jpeg')).body.error.code, 'too_large');
  const saved = await upload(teacher, 'PUT', path, sampleJpeg({ gps: true }), 'image/jpeg');
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.photoUrl, `https://crm.example.test/v1/public/private-lessons/photos/${ROBIN}?v=1`);
  const shown = await upload('', 'GET', `/v1/public/private-lessons/photos/${ROBIN}`, new Uint8Array(), '');
  assert.deepEqual([shown.status, shown.contentType], [200, 'image/jpeg']);
  assert.equal(Buffer.from(shown.bytes!).includes(Buffer.from('GPS')), false, 'where it was taken is gone');
  assert.equal((await call(parent, 'GET', '/v1/family/private-lessons')).body.instructors.find((one: any) => one.id === ROBIN).photoUrl, saved.body.photoUrl);
  // Not listed: no picture for anyone.
  await pool.query(`update private_lesson_instructors set active = false where id = $1`, [ROBIN]);
  assert.equal((await upload('', 'GET', `/v1/public/private-lessons/photos/${ROBIN}`, new Uint8Array(), '')).status, 404);
  await pool.query(`update private_lesson_instructors set active = true where id = $1`, [ROBIN]);
  assert.equal((await upload('', 'GET', `/v1/public/private-lessons/photos/${SKY}`, new Uint8Array(), '')).status, 404);
  assert.equal((await upload('', 'GET', `/v1/public/private-lessons/photos/not-an-id`, new Uint8Array(), '')).status, 404);
  const gone = await ask(teacher, 'DELETE', path);
  assert.deepEqual(gone.body, { saved: true, photoUrl: null });
  assert.equal((await pool.query(`select count(*)::int as n from private_lesson_photos`)).rows[0].n, 0);
});

// ---------------------------------------------------------------------------
// What blocks a time
// ---------------------------------------------------------------------------

test('overlap: touching ends are fine, and clock times are read in every form they are stored in', () => {
  const span = (start: string, end: string) => ({ start: clockMinutes(start)!, end: clockMinutes(end)! });
  assert.equal(overlaps(span('16:00', '16:30'), span('16:30', '17:15')), false);
  assert.equal(overlaps(span('16:00', '16:30'), span('15:15', '16:00')), false);
  assert.equal(overlaps(span('16:00', '16:30'), span('16:29', '17:15')), true);
  assert.equal(overlaps(span('16:00', '17:00'), span('16:15', '16:30')), true);
  assert.deepEqual([clockMinutes('4:30 PM'), clockMinutes('16:30:00'), clockMinutes('12:05 am'), clockMinutes('noon'), clockMinutes('25:00')], [990, 990, 5, null, null]);
});

test('a lesson cannot be added over a class or an event at that school, and can right next to one', async () => {
  const day = inDays(10);
  await addClass(day, '16:30', '17:15');
  await addClass(day, '18:00', '18:45', { status: 'cancelled' });
  await addClass(day, '19:00', '19:45', { school: 'verona' });
  await addEvent(day, '13:00', '15:00');
  await addEvent(day, '10:00', '11:00', { published: false });
  const no = async (startTime: string, why: RegExp, over: Record<string, unknown> = {}) => {
    const res = await add(teacher, { startTime, ...over });
    assert.deepEqual([res.status, res.body.error.code], [409, 'lesson_blocked'], startTime);
    assert.match(res.body.error.message, why);
  };
  await no('16:15', /All Ranks is on the class schedule from 4:30 PM to 5:15 PM\. Nothing was added\./);
  await no('17:00', /All Ranks/);
  await no('14:45', /Board Breaking Seminar is at the school from 1:00 PM to 3:00 PM/);
  assert.equal((await add(teacher, { startTime: '16:00' })).status, 201, 'ends as the class starts');
  assert.equal((await add(teacher, { startTime: '17:15' })).status, 201, 'starts as the class ends');
  assert.equal((await add(teacher, { startTime: '18:00' })).status, 201, 'the class was called off');
  assert.equal((await add(teacher, { startTime: '19:00' })).status, 201, 'that class is at another school');
  assert.equal((await add(teacher, { startTime: '10:15' })).status, 201, 'the event is not published');
  assert.equal((await add(teacher, { startTime: '15:00' })).status, 201, 'the event ended');
  // The same instructor, at any school, taken or not.
  await no('16:15', /The instructor has another lesson from 4:00 PM to 4:30 PM/, { locationId: 'verona' });
  // Another instructor may teach at the same time.
  assert.equal((await add(otherTeacher, { instructorId: SKY, startTime: '16:00' })).status, 201);
  // A new time is one student, not published, and ends when its length says.
  const row = (await pool.query(`select capacity, published, start_time, end_time, name from events where instructor_id = $1 and start_time = '17:15'`, [ROBIN])).rows[0];
  assert.deepEqual(row, { capacity: 1, published: false, start_time: '17:15', end_time: '17:45', name: 'Private Lesson with Robin Sample' });
  // A school the instructor is not listed at, the past, and a time outside the day.
  assert.deepEqual((await add(teacher, { locationId: 'deforest' })).body.error.code, 'wrong_school');
  assert.deepEqual((await add(teacher, { day: inDays(-1) })).body.error.code, 'bad_day');
  assert.deepEqual((await add(teacher, { startTime: '21:45' })).body.error.code, 'bad_time');
});

test('a weekly class blocks dates the calendar does not reach yet, unless the school is closed that day', async () => {
  // A Tuesday class at 5:00 PM, on the calendar through its last made date only.
  const base = new Date(TODAY + 'T12:00:00Z');
  const lastMade = inDays(((2 - base.getUTCDay() + 7) % 7) + 7);
  const template = (await pool.query(
    `insert into class_templates (location_id, program, title, weekday, weekdays, start_local, duration_min, capacity) values ('waunakee', 'taekwondo', 'Tigers', 2, '{2}', '17:00', 30, 20) returning id`)).rows[0].id;
  await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status, template_id, occurrence_on) values ('waunakee', 'Tigers', $1, $2, 20, 'scheduled', $3, $4)`,
    [chicagoInstant(lastMade, '17:00'), chicagoInstant(lastMade, '17:30'), template, lastMade]);
  const plus = (days: number) => new Date(Date.parse(lastMade + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
  const later = plus(70);
  const res = await add(teacher, { day: later, startTime: '17:15' });
  assert.deepEqual([res.status, res.body.error.code], [409, 'lesson_blocked']);
  assert.match(res.body.error.message, /Tigers is on the class schedule from 5:00 PM to 5:30 PM/);
  assert.equal((await add(teacher, { day: plus(71), startTime: '17:15' })).status, 201, 'a Wednesday');
  // The school is closed on one of those Tuesdays.
  await pool.query(`insert into class_closures (location_id, closed_on, bookings_policy) values ('waunakee', $1, 'cancel')`, [plus(77)]);
  assert.equal((await add(teacher, { day: plus(77), startTime: '17:15' })).status, 201);
  // The class was changed for one day: the dated class is what counts, not the weekly time.
  await pool.query(`update class_sessions set starts_at = $1, ends_at = $2`, [chicagoInstant(lastMade, '18:00'), chicagoInstant(lastMade, '18:30')]);
  const moved = await add(teacher, { day: lastMade, startTime: '17:00' });
  assert.equal(moved.status, 201, JSON.stringify(moved.body));
  assert.equal((await add(teacher, { day: lastMade, startTime: '18:15' })).status, 409);
  // A weekly class with an end date stops blocking after it.
  await pool.query(`update class_templates set ends_on = $1`, [plus(80)]);
  assert.equal((await add(teacher, { day: plus(84), startTime: '17:15' })).status, 201);
  // Repeating for weeks adds the free ones and names the others.
  const many = await add(teacher, { day: plus(56), startTime: '16:45', weeks: 4 });
  assert.equal(many.status, 201);
  assert.deepEqual([many.body.added.map((one: any) => one.day), many.body.skipped.map((one: any) => one.day)], [[plus(77), ], [plus(56), plus(63), plus(70)]]);
});

test('a time that was there before and is now in the way is kept, hidden from families, refused at booking, and listed for staff', async () => {
  const day = inDays(10);
  const blocked = await addLesson({ start_time: '16:00', end_time: '16:30' });
  const free = await addLesson({ start_time: '17:30', end_time: '18:00' });
  const hosted = await addLesson({ location_id: 'verona', name: 'Private Lesson with Robin Sample (at Waunakee)', start_time: '12:00', end_time: '12:30' });
  const atVerona = await addLesson({ location_id: 'verona', start_time: '13:00', end_time: '13:30' });
  const noClock = await addLesson({ start_time: null, end_time: null, starts_on: inDays(11), ends_on: inDays(11) });
  await addClass(day, '16:15', '17:00');
  // A Waunakee class at noon blocks the lesson Waunakee hosts, and not the one that is really at Verona at 1:00.
  await addClass(day, '12:00', '13:30');
  assert.deepEqual((await slots()).map(slot => slot.id).sort(), [free.id, atVerona.id].sort());
  const card = await saveCard(FAMILY, 'waunakee', '01');
  for (const lesson of [blocked, hosted, noClock]) {
    assert.deepEqual((await quote(parent, lesson)).body.error.code, 'lesson_blocked');
    const res = await pay(parent, lesson, { methodId: card, expectedTotalCents: 6180 });
    assert.deepEqual([res.status, res.body.error.code], [409, 'lesson_blocked']);
  }
  assert.equal(charges().length, 0);
  // Nothing was deleted or canceled.
  assert.equal((await pool.query(`select count(*)::int as n from events where instructor_id is not null and cancelled_at is null`)).rows[0].n, 5);
  const page = (await desk(teacher, `?from=${day}`)).body;
  assert.deepEqual(page.blocked.map((row: any) => row.id).sort(), [blocked.id, hosted.id, noClock.id].sort());
  assert.match(page.blocked.find((row: any) => row.id === hosted.id).blocks[0], /All Ranks is on the class schedule from 12:00 PM to 1:30 PM/);
  assert.equal(page.lessons.find((row: any) => row.id === free.id).blocks.length, 0);
  assert.ok(page.busy.some((one: any) => one.kind === 'class' && one.startTime === '16:15' && one.locationId === 'waunakee'));
});

test('a lesson that is already booked stays booked when a class lands on it, and staff see it first', async () => {
  const lesson = await addLesson();
  const open = await addLesson({ start_time: '10:00', end_time: '10:30' });
  await book(lesson);
  await addClass(inDays(10), '16:00', '16:45');
  await addClass(inDays(10), '10:00', '10:45');
  assert.equal((await signUps(lesson.id)).length, 1);
  // The family still sees its own lesson, and not the open one that is blocked.
  assert.deepEqual((await slots()).map(slot => [slot.id, slot.alreadyRegistered]), [[lesson.id, true]]);
  const page = (await desk(teacher)).body;
  assert.deepEqual(page.blocked.map((row: any) => [row.id, row.state, row.student]), [[lesson.id, 'booked', 'Riley S'], [open.id, 'open', null]]);
});

// ---------------------------------------------------------------------------
// Booking and paying
// ---------------------------------------------------------------------------

test('a family sees the price, the time and the rule, pays, and has the lesson', async () => {
  const lesson = await addLesson();
  const [slot] = await slots();
  assert.deepEqual([slot.startTime, slot.endTime, slot.priceCents, slot.capacity, slot.spotsLeft, slot.payOnline], ['16:00', '16:30', 6000, 1, 1, true]);
  // The app of before, which books without paying, gets told to pay.
  const old = await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: lesson.id, memberIds: [MEMBER] });
  assert.deepEqual([old.status, old.body.error.code], [409, 'pay_online']);
  assert.match(old.body.error.message, /^This lesson is \$60\.00\. Pay for it to book it\./);
  const seen = (await quote(parent, lesson)).body;
  assert.deepEqual([seen.quote.subtotalCents, seen.quote.feeCents, seen.quote.totalCents, seen.full], [6000, 180, 6180, false]);
  assert.deepEqual([seen.lesson.instructorName, seen.lesson.timeWords, seen.lesson.refundHours, seen.lesson.moveDays], ['Robin Sample', '4:00 PM to 4:30 PM', 12, 60]);
  assert.deepEqual(seen.lesson.rule, lessonRuleWords({ refundHours: 12, moveDays: 60 }));
  assert.match(seen.lesson.rule[0], /^Cancel 12 hours or more before the lesson and you get a full refund\.$/);
  await book(lesson);
  assert.equal(charges().length, 1);
  assert.equal(charges()[0].amount, '61.80');
  assert.deepEqual([await taken(lesson.id), (await signUps(lesson.id)).map(row => row.member_id)], [1, [MEMBER]]);
  const lines = (await pool.query(`select * from manual_payments order by line_no`)).rows;
  assert.equal(lines[0].kind ?? lines[0].category, 'private_lessons', JSON.stringify(lines[0]));
  assert.equal(gateway.emails.length, 1, 'one receipt');
  const [mine] = await slots();
  assert.deepEqual([mine.alreadyRegistered, mine.spotsLeft, mine.payOnline], [true, 0, false]);
  const upcoming = (await call(parent, 'GET', '/v1/family/reservations')).body;
  const row = [...(upcoming.upcoming?.events || []), ...(upcoming.events || [])].find((one: any) => one.eventId === lesson.id || one.id === lesson.id);
  assert.equal(row?.lessonOnline, true, JSON.stringify(Object.keys(upcoming)));
});

test('one student for each time: the second family is refused and never charged', async () => {
  const lesson = await addLesson({ capacity: 4 });
  await book(lesson);
  gateway.sent.length = 0;
  const theirs = await saveCard(OTHER_FAMILY, 'waunakee', '02');
  assert.deepEqual((await slots(otherParent)).map(slot => slot.id), [lesson.id].filter(() => false), 'a taken time is not offered');
  const res = await pay(otherParent, lesson, { memberIds: [OTHER_MEMBER], methodId: theirs, expectedTotalCents: 6180 });
  assert.deepEqual([res.status, res.body.error.code], [409, 'lesson_taken']);
  assert.equal(charges().length, 0);
  assert.equal(await taken(lesson.id), 1);
  // Two students of one family on one lesson.
  const two = await addLesson({ start_time: '18:00', end_time: '18:30', capacity: 4 });
  const mine = (await pool.query(`select id from payment_profiles where family_id = $1`, [FAMILY])).rows[0].id;
  assert.deepEqual((await quote(parent, two, { memberIds: [MEMBER, SIBLING] })).body.error.code, 'one_student');
  assert.deepEqual((await pay(parent, two, { memberIds: [MEMBER, SIBLING], methodId: mine, expectedTotalCents: 12360 })).body.error.code, 'one_student');
  assert.equal(charges().length, 0);
});

test('two families press Pay for the same time at once: one charge, one lesson', async () => {
  const lesson = await addLesson();
  const mine = await saveCard(FAMILY, 'waunakee', '01');
  const theirs = await saveCard(OTHER_FAMILY, 'waunakee', '02');
  gateway.slowMs = 60;
  const [a, b] = await Promise.all([
    pay(parent, lesson, { methodId: mine, expectedTotalCents: 6180 }),
    pay(otherParent, lesson, { memberIds: [OTHER_MEMBER], methodId: theirs, expectedTotalCents: 6180 }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], JSON.stringify([a.body, b.body]));
  assert.equal([a, b].find(res => res.status === 409)!.body.error.code, 'lesson_taken');
  assert.equal(charges().length, 1);
  assert.deepEqual([await taken(lesson.id), (await signUps(lesson.id)).length], [1, 1]);
});

test('the same press of Pay twice is one charge', async () => {
  const lesson = await addLesson();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const key = newKey();
  const [a, b] = await Promise.all([1, 2].map(() => pay(parent, lesson, { methodId: card, expectedTotalCents: 6180, key })));
  assert.deepEqual([a.status, b.status], [200, 200], JSON.stringify([a.body, b.body]));
  const again = await pay(parent, lesson, { methodId: card, expectedTotalCents: 6180, key });
  assert.deepEqual([again.status, again.body.status], [200, 'paid']);
  assert.equal(charges().length, 1);
  assert.equal(await taken(lesson.id), 1);
});

test('one instructor is never booked twice at the same time, at any school', async t => {
  const here = await addLesson({ start_time: '16:00', end_time: '17:00' });
  const there = await addLesson({ location_id: 'verona', start_time: '16:30', end_time: '17:00' });
  const mine = await saveCard(FAMILY, 'waunakee', '01');
  const theirs = await saveCard(OTHER_FAMILY, 'verona', '02');
  await pool.query(`update members set location_id = 'verona' where id = $1`, [OTHER_MEMBER]);
  t.after(() => pool.query(`update members set location_id = 'waunakee' where id = $1`, [OTHER_MEMBER]));
  gateway.slowMs = 60;
  const [a, b] = await Promise.all([
    pay(parent, here, { methodId: mine, expectedTotalCents: 6180 }),
    pay(otherParent, there, { memberIds: [OTHER_MEMBER], methodId: theirs, expectedTotalCents: 6180 }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], JSON.stringify([a.body, b.body]));
  assert.equal([a, b].find(res => res.status === 409)!.body.error.code, 'lesson_blocked');
  assert.equal(charges().length, 1);
  assert.equal(await taken(here.id) + await taken(there.id), 1);
  // The one that lost is hidden from every family now.
  const lost = a.status === 409 ? here.id : there.id;
  assert.equal((await slots(otherParent)).some(slot => slot.id === lost), false);
});

test('a declined card books nothing and leaves the time open', async () => {
  const lesson = await addLesson();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  gateway.answer = 'decline';
  const res = await pay(parent, lesson, { methodId: card, expectedTotalCents: 6180 });
  assert.notEqual(res.body.status, 'paid');
  assert.deepEqual([await taken(lesson.id), (await signUps(lesson.id)).length], [0, 0]);
  gateway.answer = 'approve';
  await book(lesson);
});

test('a family that owes money, or a student on hold that day, does not book a lesson, as for events', async t => {
  const lesson = await addLesson();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const plan = (await pool.query(`insert into plans (location_id, name, program, interval, amount_cents) values ('waunakee', 'Hold test plan', 'taekwondo', 'monthly', 10000) returning id`)).rows[0].id;
  const membership = (await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', $3::date - 30, $3::date - 30) returning id`, [FAMILY, plan, TODAY])).rows[0].id;
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, MEMBER]);
  await pool.query(`insert into imported_account_balances (family_id, location_id, gymdesk_account_key, balance_cents, owed_cents, as_of) values ($1, 'waunakee', 'sample', -2500, 2500, '2026-01-01')`, [FAMILY]);
  t.after(() => pool.query(`delete from imported_account_balances`));
  for (const res of [await quote(parent, lesson), await pay(parent, lesson, { methodId: card, expectedTotalCents: 6180 })]) {
    assert.deepEqual([res.status, res.body.error?.code], [409, 'past_due'], JSON.stringify(res.body));
  }
  await pool.query(`delete from imported_account_balances`);
  await pool.query(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, $2::date, $3::date, 'other', 'approved')`, [membership, inDays(5), inDays(45)]);
  t.after(async () => { for (const table of ['holds', 'membership_members', 'memberships', 'plans']) await pool.query(`delete from ${table}`); });
  for (const res of [await quote(parent, lesson), await pay(parent, lesson, { methodId: card, expectedTotalCents: 6180 })]) {
    assert.deepEqual([res.status, res.body.error?.code], [409, 'on_hold'], JSON.stringify(res.body));
    assert.match(res.body.error.message, /Riley Sample is on hold that day and cannot take a private lesson\. Nothing was booked\./);
  }
  assert.equal(charges().length, 0);
  assert.equal(await taken(lesson.id), 0);
});

test('a school that does not take payment online still says call the school', async () => {
  const lesson = await addLesson();
  await pool.query(`delete from event_payment_settings`);
  assert.equal((await slots())[0].payOnline, false);
  assert.deepEqual((await quote(parent, lesson)).body.error.code, 'call_school');
  assert.deepEqual((await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: lesson.id, memberIds: [MEMBER] })).body.error.code, 'call_school');
  assert.equal(await taken(lesson.id), 0);
});

// ---------------------------------------------------------------------------
// Canceling and moving
// ---------------------------------------------------------------------------

test('the rule at each moment', () => {
  const settings = { refundHours: 12, moveDays: 60 };
  const now = new Date('2027-03-10T18:00:00Z');
  const at = (hours: number) => { const w = wall(new Date(now.getTime() + hours * 3600000)); return { id: null, instructorId: null, hostId: null, day: w.day, start: clockMinutes(w.time)!, end: clockMinutes(w.time)! + 30 }; };
  const of = (hours: number, over: Record<string, unknown> = {}) => lessonChoices({ status: 'registered', imported: false, canceledBySchool: false, time: at(hours), movedLate: false, ...over }, settings, now);
  assert.deepEqual([of(12).cancel, of(12).move], [{ allowed: true, refund: 'full' }, { allowed: true, reason: 'early' }], 'exactly 12 hours is in time');
  assert.deepEqual([of(11.5).cancel, of(11.5).move], [{ allowed: true, refund: 'none' }, { allowed: true, reason: 'late' }]);
  assert.deepEqual([of(0).cancel.allowed, of(0).move.allowed, of(-3).cancel.allowed, of(-3).move.allowed], [false, false, false, false], 'it started: a no-show gets nothing');
  assert.deepEqual([of(30, { movedLate: true }).cancel.allowed, of(30, { movedLate: true }).move.allowed], [false, false]);
  assert.deepEqual([of(-48, { canceledBySchool: true }).cancel, of(-48, { canceledBySchool: true }).move], [{ allowed: true, refund: 'full' }, { allowed: true, reason: 'school' }]);
  assert.deepEqual(of(40, { imported: true }).cancel.allowed, false);
});

test('canceled 12 hours or more ahead: the time opens again and the school is told to refund in full', async () => {
  const lesson = await addLesson();
  const id = await book(lesson);
  const view = (await call(parent, 'GET', `/v1/family/private-lessons/bookings/${id}`)).body;
  assert.deepEqual([view.cancel, view.move.allowed, view.timeWords, view.instructorName], [{ allowed: true, refund: 'full' }, true, '4:00 PM to 4:30 PM', 'Robin Sample']);
  // Another family's lesson is not theirs to see or cancel.
  assert.equal((await ask(otherParent, 'GET', `/v1/family/private-lessons/bookings/${id}`)).status, 404);
  assert.equal((await ask(otherParent, 'POST', `/v1/family/private-lessons/bookings/${id}/cancel`, { refund: 'full' })).status, 404);
  const res = await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/cancel`, { refund: 'full' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.cancelled, res.body.lesson], [true, { refund: 'full', refundCents: 6180 }]);
  assert.match(res.body.message, /^Canceled\. That is 12 hours or more before the lesson\. Your refund is \$61\.80\./);
  assert.deepEqual([await taken(lesson.id), (await signUps(lesson.id)).length], [0, 0]);
  assert.equal((await slots(otherParent)).some(slot => slot.id === lesson.id), true, 'the time is open again');
  const [task] = await tasks();
  assert.equal(task.title, 'Refund a private lesson');
  assert.match(task.body, /the rule gives it back in full\. Nothing was refunded yet/);
  // No money moved by itself.
  assert.equal(gateway.moneySent().filter((txn: any) => txn.transactionType === 'refundTransaction').length, 0);
  // The owner refunds it from the payment, with the tool that was always there.
  await allowRefunds();
  for (const txn of gateway.transactions.values()) txn.status = 'settledSuccessfully';
  const payment = { ...(await pool.query(`select payment_ref from manual_payments limit 1`)).rows[0], cents: 6180 };
  const refund = await ask(owner, 'POST', `/v1/billing/payments/${payment.payment_ref}/refund`, { confirm: true, amountCents: payment.cents, reason: 'Lesson canceled in time', idempotencyKey: 'refund-a-lesson-0001' });
  assert.equal(refund.status, 201, JSON.stringify(refund.body));
  assert.deepEqual(gateway.moneySent().filter((txn: any) => txn.transactionType === 'refundTransaction').map((txn: any) => txn.amount), ['61.80']);
  const twice = await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/cancel`, { refund: 'full' });
  assert.deepEqual([twice.status, twice.body.already], [200, true]);
});

test('canceled later than that: no refund, and the page has to have said so', async () => {
  const soon = hoursFromNow(3);
  const lesson = await addLesson({ starts_on: soon.day, ends_on: soon.day, start_time: soon.time, end_time: null });
  const id = await book(lesson);
  const view = (await call(parent, 'GET', `/v1/family/private-lessons/bookings/${id}`)).body;
  assert.deepEqual([view.cancel, view.move], [{ allowed: true, refund: 'none' }, { allowed: true, reason: 'late' }]);
  assert.match(view.words, /^It is less than 12 hours before the lesson, so there is no refund\./);
  // A page that still showed a refund.
  const stale = await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/cancel`, { refund: 'full' });
  assert.deepEqual([stale.status, stale.body.error.code], [409, 'rule_changed']);
  assert.match(stale.body.error.message, /there is no refund.*Nothing was changed\. Look at it again before you cancel\.$/);
  assert.equal((await signUps(lesson.id)).length, 1);
  const res = await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/cancel`, { refund: 'none' });
  assert.deepEqual([res.status, res.body.lesson], [200, { refund: 'none', refundCents: 0 }]);
  assert.match(res.body.message, /There is no refund\.$/);
  assert.deepEqual(await tasks(), [], 'nothing for the school to refund');
  assert.equal(await taken(lesson.id), 0);
});

test('a late lesson moves one time, free, to an open time with the same instructor, and then it is final', async () => {
  const soon = hoursFromNow(3);
  const lesson = await addLesson({ starts_on: soon.day, ends_on: soon.day, start_time: soon.time, end_time: null });
  const open = await addLesson({ starts_on: inDays(20), ends_on: inDays(20) });
  const other = await addLesson({ starts_on: inDays(21), ends_on: inDays(21) });
  const tooFar = await addLesson({ starts_on: inDays(75), ends_on: inDays(75) });
  const dearer = await addLesson({ starts_on: inDays(22), ends_on: inDays(22), member_price_cents: 9000 });
  const blocked = await addLesson({ starts_on: inDays(23), ends_on: inDays(23) });
  await addClass(inDays(23), '16:00', '16:45');
  const someoneElse = await addLesson({ starts_on: inDays(24), ends_on: inDays(24), instructor_id: SKY, name: 'Private Lesson with Sky Sample' });
  const id = await book(lesson);
  const view = (await call(parent, 'GET', `/v1/family/private-lessons/bookings/${id}`)).body;
  assert.deepEqual(view.moveTo.map((one: any) => one.id), [open.id, other.id]);
  for (const bad of [tooFar, dearer, blocked, someoneElse]) {
    const res = await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/move`, { toSlotId: bad.id });
    assert.deepEqual([res.status, res.body.error.code], [409, 'lesson_blocked']);
  }
  assert.equal((await ask(otherParent, 'POST', `/v1/family/private-lessons/bookings/${id}/move`, { toSlotId: open.id })).status, 404);
  gateway.sent.length = 0;
  const res = await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/move`, { toSlotId: open.id });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.body.message, /It cannot be refunded or moved again here\.$/);
  assert.deepEqual([await taken(lesson.id), await taken(open.id), (await signUps(open.id)).map(row => row.id)], [0, 1, [id]]);
  assert.equal(gateway.moneySent().length, 0, 'a move is free');
  assert.deepEqual((await pool.query(`select reason, from_event_id::text as f, to_event_id::text as t from private_lesson_moves`)).rows, [{ reason: 'late', f: lesson.id, t: open.id }]);
  assert.equal((await pool.query(`select count(*)::int as n from audit_log where action = 'registration_moved'`)).rows[0].n, 1);
  // Twenty days out now, and still no refund and no second move: a late cancel cannot be turned into a refund.
  const after = (await call(parent, 'GET', `/v1/family/private-lessons/bookings/${id}`)).body;
  assert.deepEqual([after.cancel.allowed, after.move.allowed, after.moveTo], [false, false, []]);
  assert.deepEqual((await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/cancel`, { refund: 'full' })).body.error.code, 'too_late');
  assert.deepEqual((await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/move`, { toSlotId: other.id })).body.error.code, 'no_move');
  assert.equal((await signUps(open.id)).length, 1);
});

test('two families move to the same open time at once: one of them gets it', async () => {
  const a = await addLesson({ start_time: '09:00', end_time: '09:30' });
  const b = await addLesson({ start_time: '10:00', end_time: '10:30' });
  const open = await addLesson({ starts_on: inDays(12), ends_on: inDays(12) });
  const mine = await book(a);
  const theirs = await saveCard(OTHER_FAMILY, 'waunakee', '02');
  assert.equal((await pay(otherParent, b, { memberIds: [OTHER_MEMBER], methodId: theirs, expectedTotalCents: 6180 })).status, 200);
  const other = String((await signUps(b.id))[0].id);
  const [x, y] = await Promise.all([
    ask(parent, 'POST', `/v1/family/private-lessons/bookings/${mine}/move`, { toSlotId: open.id }),
    ask(otherParent, 'POST', `/v1/family/private-lessons/bookings/${other}/move`, { toSlotId: open.id }),
  ]);
  assert.deepEqual([x.status, y.status].sort(), [200, 409], JSON.stringify([x.body, y.body]));
  assert.deepEqual([await taken(open.id), (await signUps(open.id)).length], [1, 1]);
  assert.equal(await taken(a.id) + await taken(b.id), 1, 'the other family still has its own time');
});

/** Every lesson time counts exactly the sign-ups that are on it. */
const countsAgree = async () => (await pool.query(
  `select e.id::text as id, coalesce(e.registered, 0)::int as says, (select count(*)::int from event_registrations r where r.event_id = e.id and r.status = 'registered') as has
     from events e where e.instructor_id is not null`)).rows.filter(row => row.says !== row.has);

test('a move that lands while a cancel waits: the cancel is refused, and the new time is not left stuck', async () => {
  const soon = hoursFromNow(3);
  const lesson = await addLesson({ starts_on: soon.day, ends_on: soon.day, start_time: soon.time, end_time: null });
  const open = await addLesson({ starts_on: inDays(20), ends_on: inDays(20) });
  const id = await book(lesson);
  // Somebody holds the lesson row, as a move does. The cancel has read "it is on this lesson" and waits.
  const holder = await pool.connect();
  let res: { status: number; body: any };
  try {
    await holder.query('begin');
    await holder.query(`select 1 from events where id = any($1::uuid[]) order by id for update`, [[lesson.id, open.id]]);
    const waiting = ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/cancel`, { refund: 'none' });
    await new Promise(resolve => setTimeout(resolve, 300));
    await holder.query(`update event_registrations set event_id = $2 where id = $1`, [id, open.id]);
    await holder.query(`update events set registered = 0 where id = $1`, [lesson.id]);
    await holder.query(`update events set registered = 1 where id = $1`, [open.id]);
    await holder.query('commit');
    res = await waiting;
  } finally { holder.release(); }
  assert.deepEqual([res.status, res.body.error?.code], [409, 'moved'], JSON.stringify(res.body));
  assert.deepEqual([(await signUps(open.id)).map(row => row.id), await taken(open.id), await taken(lesson.id)], [[id], 1, 0]);
  assert.deepEqual(await countsAgree(), []);
  assert.equal((await tasks()).length, 0);
});

test('a family moves and cancels the same lesson at once, many times: one of them happens and every count is right', async () => {
  const outcomes = new Set<string>();
  for (let round = 0; round < 8; round++) {
    await pool.query(`delete from private_lesson_moves`); await pool.query(`delete from event_registrations`); await pool.query(`delete from event_orders`); await pool.query(`delete from events`);
    await clearMoney();
    const soon = hoursFromNow(3);
    const lesson = await addLesson({ starts_on: soon.day, ends_on: soon.day, start_time: soon.time, end_time: null });
    const open = await addLesson({ starts_on: inDays(20), ends_on: inDays(20) });
    const id = await book(lesson);
    const [moved, canceled] = await Promise.all(round % 2
      ? [ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/move`, { toSlotId: open.id }), ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/cancel`, { refund: 'none' })]
      : [ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/cancel`, { refund: 'none' }), ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/move`, { toSlotId: open.id })].reverse());
    const what = `${moved.status}/${canceled.status}`;
    outcomes.add(what);
    assert.ok(what === '200/409' || what === '409/200', `${what} ${JSON.stringify([moved.body, canceled.body])}`);
    assert.deepEqual(await countsAgree(), [], what);
    const status = (await pool.query(`select status, event_id::text as event_id from event_registrations where id = $1`, [id])).rows[0];
    assert.deepEqual(status, moved.status === 200 ? { status: 'registered', event_id: open.id } : { status: 'cancelled', event_id: lesson.id });
    // Whichever lost, the open time is bookable again or held by this family: never hidden with nobody on it.
    assert.equal(await taken(open.id), moved.status === 200 ? 1 : 0);
  }
});

test('a lesson that has started cannot be refunded or moved by the family', async () => {
  const past = hoursFromNow(-2);
  const lesson = await addLesson({ starts_on: past.day, ends_on: past.day, start_time: past.time, end_time: null, registered: 1 });
  const id = (await pool.query(`insert into event_registrations (event_id, member_id, family_id, status, payment_status) values ($1, $2, '00000000-0000-4000-8000-0000000000a1', 'registered', 'paid') returning id::text as id`, [lesson.id, MEMBER])).rows[0].id;
  const open = await addLesson({ starts_on: inDays(5), ends_on: inDays(5) });
  const view = (await call(parent, 'GET', `/v1/family/private-lessons/bookings/${id}`)).body;
  assert.deepEqual([view.cancel.allowed, view.move.allowed, view.moveTo], [false, false, []]);
  for (const refund of ['full', 'none']) assert.deepEqual((await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/cancel`, { refund })).body.error.code, 'too_late');
  assert.deepEqual((await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/move`, { toSlotId: open.id })).body.error.code, 'no_move');
  assert.equal((await signUps(lesson.id)).length, 1);
});

test('the instructor cancels a booked lesson: the family chooses a full refund or another time', async () => {
  const soon = hoursFromNow(4);
  const lesson = await addLesson({ starts_on: soon.day, ends_on: soon.day, start_time: soon.time, end_time: null });
  const second = await addLesson({ starts_on: inDays(9), ends_on: inDays(9) });
  const open = await addLesson({ starts_on: inDays(30), ends_on: inDays(30) });
  const id = await book(lesson);
  const card = (await pool.query(`select id from payment_profiles where family_id = $1`, [FAMILY])).rows[0].id;
  assert.equal((await pay(parent, second, { memberIds: [SIBLING], methodId: card, expectedTotalCents: 6180 })).status, 200);
  const siblingId = String((await signUps(second.id))[0].id);
  // It asks first, because a family has it.
  const asked = await ask(teacher, 'POST', `/v1/private-lessons/desk/slots/${lesson.id}/remove`, {});
  assert.deepEqual([asked.status, asked.body.error.code], [409, 'lesson_booked']);
  assert.match(asked.body.error.message, /^Riley Sample has booked this lesson\./);
  for (const one of [lesson, second]) assert.equal((await ask(teacher, 'POST', `/v1/private-lessons/desk/slots/${one.id}/remove`, { booked: true })).status, 200);
  assert.equal((await signUps(lesson.id)).length, 1, 'the sign-up is kept until the family chooses');
  assert.deepEqual((await tasks()).map(task => task.title), ['A booked private lesson was canceled', 'A booked private lesson was canceled']);
  const mine = (await call(parent, 'GET', '/v1/family/reservations')).body;
  assert.deepEqual(mine.upcoming.lessonChoices.map((row: any) => row.registrationId ?? row.id).sort(), [id, siblingId].sort(), JSON.stringify(mine.upcoming.lessonChoices[0]));
  // Inside 12 hours, and still a full refund, because the school canceled.
  const view = (await call(parent, 'GET', `/v1/family/private-lessons/bookings/${id}`)).body;
  assert.deepEqual([view.canceledBySchool, view.cancel, view.move, view.moveTo.map((one: any) => one.id)], [true, { allowed: true, refund: 'full' }, { allowed: true, reason: 'school' }, [open.id]]);
  const refund = await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/cancel`, { refund: 'full' });
  assert.deepEqual([refund.status, refund.body.lesson], [200, { refund: 'full', refundCents: 6180 }]);
  assert.ok((await tasks()).some(task => task.title === 'Refund a private lesson'));
  // The other student takes another time instead, and keeps every right on it.
  const moved = await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${siblingId}/move`, { toSlotId: open.id });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const next = (await call(parent, 'GET', `/v1/family/private-lessons/bookings/${siblingId}`)).body;
  assert.deepEqual([next.cancel, next.move.reason], [{ allowed: true, refund: 'full' }, 'early']);
  // An open time comes off with one press and no question.
  const free = await addLesson({ starts_on: inDays(40), ends_on: inDays(40) });
  assert.deepEqual((await ask(teacher, 'POST', `/v1/private-lessons/desk/slots/${free.id}/remove`, {})).body.message, 'The lesson time was taken off.');
  assert.equal((await slots(otherParent)).some(slot => slot.id === free.id), false);
});


// ---------------------------------------------------------------------------
// Events with no clock time
// ---------------------------------------------------------------------------

test('an event with no time blocks the whole day at its school, and one with only a start blocks to the end of the day', async () => {
  const [whole, half, everywhere, noSchool, camp] = [10, 11, 12, 13, 14].map(inDays);
  await addEvent(whole, null, null, { name: 'Belt Test' });
  await addEvent(half, '13:00', null, { name: 'Tournament' });
  await addEvent(everywhere, null, null, { name: 'Invitational', location_id: 'verona', all_schools: true });
  await addEvent(noSchool, null, null, { name: 'Company Day', location_id: null });
  await addEvent(camp, null, null, { name: 'Spring Camp', ends_on: inDays(16) });
  const no = async (body: Record<string, unknown>, why: RegExp) => {
    const res = await add(teacher, body);
    assert.deepEqual([res.status, res.body.error?.code], [409, 'lesson_blocked'], JSON.stringify(body));
    assert.match(res.body.error.message, why);
  };
  await no({ day: whole, startTime: '07:00' }, /Belt Test is at the school all day\. Nothing was added\./);
  await no({ day: whole, startTime: '20:00' }, /Belt Test is at the school all day/);
  assert.equal((await add(teacher, { day: whole, locationId: 'verona' })).status, 201, 'the event is at another school');
  assert.equal((await add(teacher, { day: half, startTime: '12:30' })).status, 201, 'ends as the event starts');
  await no({ day: half, startTime: '13:00' }, /Tournament is at the school from 1:00 PM on/);
  await no({ day: half, startTime: '20:30' }, /Tournament is at the school from 1:00 PM on/);
  await no({ day: everywhere }, /Invitational is at the school all day/);
  await no({ day: everywhere, locationId: 'verona' }, /Invitational/);
  await no({ day: noSchool }, /Company Day is at the school all day/);
  await no({ day: inDays(15) }, /Spring Camp is at the school all day/);
  await no({ day: inDays(16) }, /Spring Camp/);
  assert.equal((await add(teacher, { day: inDays(17) })).status, 201, 'the day after the camp');
});

test('an event that is not published, was canceled, or is at Go Ninja blocks nothing, with or without a time', async () => {
  const day = inDays(10);
  await addEvent(day, null, null, { published: false });
  await addEvent(day, null, null, { cancelled_at: new Date() });
  await addEvent(day, null, null, { name: 'Ninja Day', brand: 'goninja', location_id: null, visible_to_brands: ['goninja'], show_in_lvlup_member_portal: false });
  await addEvent(day, null, null, { name: 'Ninja Party', brand: 'goninja', location_id: 'goninjaW', all_schools: true, visible_to_brands: ['goninja'], show_in_lvlup_member_portal: false });
  assert.equal((await add(teacher, { day })).status, 201);
});

test('a lesson under an all-day event is kept, hidden from families, refused at booking and moving, and listed for staff', async () => {
  const soon = hoursFromNow(3);
  const late = await addLesson({ starts_on: soon.day, ends_on: soon.day, start_time: soon.time, end_time: null });
  const id = await book(late);
  const under = await addLesson({ starts_on: inDays(10), ends_on: inDays(10) });
  const booked = await addLesson({ starts_on: inDays(10), ends_on: inDays(10), start_time: '18:00', end_time: '18:30', registered: 1 });
  const free = await addLesson({ starts_on: inDays(11), ends_on: inDays(11) });
  await addEvent(inDays(10), null, null, { name: 'Belt Test' });
  assert.deepEqual((await slots()).map(one => one.id).filter(one => one !== late.id), [free.id]);
  assert.deepEqual((await quote(parent, under)).body.error.code, 'lesson_blocked');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  gateway.sent.length = 0;
  assert.deepEqual((await pay(parent, under, { methodId: card, expectedTotalCents: 6180 })).body.error.code, 'lesson_blocked');
  assert.equal(charges().length, 0);
  assert.deepEqual((await call(parent, 'GET', `/v1/family/private-lessons/bookings/${id}`)).body.moveTo.map((one: any) => one.id), [free.id]);
  assert.deepEqual((await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/move`, { toSlotId: under.id })).body.error.code, 'lesson_blocked');
  const view = (await desk(teacher, `?from=${inDays(10)}`)).body;
  assert.deepEqual(view.blocked.map((row: any) => [row.id, row.state, row.blocks[0]]), [
    [booked.id, 'booked', 'Belt Test is at the school all day.'], [under.id, 'open', 'Belt Test is at the school all day.']]);
  assert.deepEqual(view.busy.filter((one: any) => one.day === inDays(10)).map((one: any) => [one.title, one.allDay, one.endTime]), [['Belt Test', true, null]]);
  assert.equal((await pool.query(`select count(*)::int as n from events where cancelled_at is null and instructor_id = $1`, [ROBIN])).rows[0].n, 4, 'nothing was taken down');
});

// ---------------------------------------------------------------------------
// The staff schedule: approved time off
// ---------------------------------------------------------------------------

test('reading the schedule: approved only, whole days, and a person is never matched by name', () => {
  assert.deepEqual(approvedOff({
    a: { empId: 'tc_robin', start: '2027-03-01', end: '2027-03-03', type: 'pto', status: 'approved' },
    b: { empId: 'tc_robin', start: '2027-03-05', type: 'unpaid', status: 'approved' },
    c: { empId: 'tc_robin', start: '2027-03-08', status: 'pending' },
    d: { empId: 'tc_robin', start: '2027-03-09', status: 'denied' },
    e: { empId: 'tc_robin', start: '2027-03-10' },
    f: { empId: 'tc_robin', start: 'soon', status: 'approved' },
    g: { empId: 'tc_robin', start: '2027-03-12', end: '2027-03-11', status: 'approved' },
    h: null,
  }), [{ empId: 'tc_robin', start: '2027-03-01', end: '2027-03-03', type: 'pto' }, { empId: 'tc_robin', start: '2027-03-05', end: '2027-03-05', type: 'unpaid' }]);
  const staff = [{ id: 'tc_a', name: 'Robin Sample', email: 'robin.teach@example.test', loc: 'waunakee' }, { id: 'tc_b', name: 'Sky Sample', email: '', loc: 'waunakee' },
    { id: 'tc_c', name: 'Twin', email: 'twin@example.test', loc: '' }, { id: 'tc_d', name: 'Twin', email: 'twin@example.test', loc: 'verona' }];
  assert.deepEqual(clockLink({ email: 'Robin.Teach@example.test' }, staff), { id: 'tc_a', how: 'email' });
  assert.deepEqual(clockLink({ email: 'sky.teach@example.test' }, staff), { id: null, how: 'none' }, 'the same name is not enough');
  assert.deepEqual(clockLink({ email: 'twin@example.test' }, staff), { id: null, how: 'many' });
  assert.deepEqual(clockLink({ email: 'twin@example.test', login: 'tc_d' }, staff), { id: 'tc_d', how: 'login' });
  assert.deepEqual(clockLink({ email: 'twin@example.test', login: 'tc_d', picked: 'tc_b' }, staff), { id: 'tc_b', how: 'picked' });
  assert.deepEqual(clockLink({}, staff), { id: null, how: 'none' });
});

test('approved time off blocks the instructor\'s lessons that day: not added, not booked, hidden, and listed for staff', async () => {
  const [off, off2, asked, denied, fine] = [10, 11, 12, 13, 14].map(inDays);
  clock.staff = { tc_robin: { name: 'Robin', email: 'Robin.Teach@example.test', loc: 'waunakee', ptoDays: 10 }, tc_sky: { name: 'Sky Sample', loc: 'waunakee' } };
  clock.timeoff = {
    t1: { empId: 'tc_robin', start: off, end: off2, days: 2, type: 'pto', status: 'approved' },
    t2: { empId: 'tc_robin', start: asked, end: asked, type: 'pto', status: 'pending' },
    t3: { empId: 'tc_robin', start: denied, end: denied, type: 'unpaid', status: 'denied' },
    // The same name as the other instructor and no email: not that instructor.
    t4: { empId: 'tc_sky', start: fine, end: fine, type: 'unpaid', status: 'approved' },
  };
  const hidden = await addLesson({ starts_on: off, ends_on: off });
  const booked = await addLesson({ starts_on: off2, ends_on: off2, registered: 1 });
  const open = await addLesson({ starts_on: asked, ends_on: asked });
  const skys = await addLesson({ starts_on: fine, ends_on: fine, instructor_id: SKY, name: 'Private Lesson with Sky Sample' });
  for (const day of [off, off2]) {
    const res = await add(teacher, { day, startTime: '09:00' });
    assert.deepEqual([res.status, res.body.error.code], [409, 'lesson_blocked']);
    assert.match(res.body.error.message, /The instructor has approved time off that day \(PTO\)\. Nothing was added\./);
  }
  assert.equal((await add(teacher, { day: asked, startTime: '09:00' })).status, 201, 'a request that is not approved blocks nothing');
  assert.equal((await add(teacher, { day: denied, startTime: '09:00' })).status, 201, 'a denied request blocks nothing');
  assert.equal((await add(otherTeacher, { instructorId: SKY, day: off })).status, 201, 'another instructor is not off');
  assert.deepEqual((await slots()).map(one => one.id).includes(hidden.id), false);
  assert.deepEqual((await slots()).map(one => one.id).includes(open.id), true);
  assert.deepEqual((await slots()).map(one => one.id).includes(skys.id), true, 'not connected by a name');
  assert.deepEqual((await quote(parent, hidden)).body.error.code, 'lesson_blocked');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  gateway.sent.length = 0;
  assert.deepEqual((await pay(parent, hidden, { methodId: card, expectedTotalCents: 6180 })).body.error.code, 'lesson_blocked');
  assert.equal(charges().length, 0);
  const view = (await desk(teacher, `?from=${off}`)).body;
  assert.deepEqual(view.blocked.map((row: any) => [row.id, row.state, row.blocks[0]]), [
    [booked.id, 'booked', 'The instructor has approved time off that day (PTO).'], [hidden.id, 'open', 'The instructor has approved time off that day (PTO).']]);
  assert.deepEqual([view.schedule.linked, view.schedule.clockId, view.schedule.failedAt, view.schedule.people], ['email', 'tc_robin', null, []]);
  assert.deepEqual(view.schedule.off.filter((one: any) => [off, off2].includes(one.day)), [{ day: off, words: 'PTO' }, { day: off2, words: 'PTO' }].filter(one => view.days.includes(one.day)));
  assert.equal(await taken(booked.id), 1, 'the booked lesson is still booked');
  // Only time off, the people, and one person's posted week were asked for. Never PINs, punches or pay.
  assert.deepEqual([...new Set(clock.asked)].filter(path => !/^(timeoff|staff|schedulePublished\/\d{4}-\d{2}-\d{2}\/snap\/tc_robin)$/.test(path)), []);
  assert.equal(JSON.stringify((await pool.query(`select staff from private_lesson_schedule_copy`)).rows[0].staff).includes('ptoDays'), false);
});

test('shifts show on the instructor\'s calendar and block nothing', async () => {
  const day = inDays(10);
  clock.staff = { tc_robin: { name: 'Robin', email: 'robin.teach@example.test', loc: 'waunakee' } };
  clock.posted[`schedulePublished/${mondayOf(day)}/snap/tc_robin`] = [`${day}|15:30|20:00|waunakee|Instructor`, `${inDays(40)}|09:00|12:00|verona|`];
  assert.equal((await add(teacher, { day, startTime: '16:00' })).status, 201, 'in the middle of a shift');
  const view = (await desk(teacher, `?from=${day}`)).body;
  assert.deepEqual(view.schedule.shifts, [{ day, startTime: '15:30', endTime: '20:00', locationId: 'waunakee', role: 'Instructor' }]);
  assert.deepEqual(view.lessons.map((row: any) => row.blocks), [[]]);
  assert.equal((await slots()).length, 1);
});

test('a manager picks who the instructor is on the schedule; the instructor cannot, and a made-up id is refused', async () => {
  const day = inDays(10);
  clock.staff = { tc_sky: { name: 'Sky Sample', loc: 'waunakee' } };
  clock.timeoff = { t1: { empId: 'tc_sky', start: day, end: day, type: 'unpaid', status: 'approved' } };
  const lesson = await addLesson({ starts_on: day, ends_on: day, instructor_id: SKY, name: 'Private Lesson with Sky Sample' });
  const path = `/v1/private-lessons/desk/instructors/${SKY}/clock`;
  assert.equal((await desk(otherTeacher)).body.schedule.linked, 'none');
  assert.equal((await ask(otherTeacher, 'PUT', path, { clockStaffId: 'tc_sky' })).status, 403);
  assert.equal((await ask(frontDesk, 'PUT', path, { clockStaffId: 'tc_sky' })).status, 403);
  assert.deepEqual((await ask(lead, 'PUT', path, { clockStaffId: 'tc_nobody' })).body.error.code, 'not_on_schedule');
  assert.equal((await slots()).some(one => one.id === lesson.id), true);
  const view = (await desk(lead, `?instructorId=${SKY}`)).body;
  assert.deepEqual(view.schedule.people, [{ id: 'tc_sky', name: 'Sky Sample', locationId: 'waunakee' }]);
  assert.equal((await ask(lead, 'PUT', path, { clockStaffId: 'tc_sky' })).status, 200);
  assert.equal((await slots()).some(one => one.id === lesson.id), false, 'off, now that the school said who it is');
  const after = (await desk(otherTeacher, `?from=${day}`)).body;
  assert.deepEqual([after.schedule.linked, after.schedule.off, after.blocked.map((row: any) => row.blocks[0])], ['picked', [{ day, words: 'Unpaid' }], ['The instructor has approved time off that day (Unpaid).']]);
  assert.equal((await ask(lead, 'PUT', path, { clockStaffId: null })).status, 200);
  assert.equal((await slots()).some(one => one.id === lesson.id), true);
  // The clock record stored on the staff login counts too.
  await pool.query(`update staff_users set clock_staff_id = 'tc_sky' where email = 'sky.teach@example.test'`);
  assert.equal((await desk(otherTeacher)).body.schedule.linked, 'login');
  assert.equal((await slots()).some(one => one.id === lesson.id), false);
});

test('booking reads the schedule again: time off approved a moment ago stops the payment', async () => {
  const day = inDays(10);
  clock.staff = { tc_robin: { name: 'Robin', email: 'robin.teach@example.test', loc: 'waunakee' } };
  const lesson = await addLesson({ starts_on: day, ends_on: day });
  assert.equal((await slots()).length, 1);
  clock.timeoff = { t1: { empId: 'tc_robin', start: day, end: day, type: 'pto', status: 'approved' } };
  const card = await saveCard(FAMILY, 'waunakee', '01');
  gateway.sent.length = 0;
  const res = await pay(parent, lesson, { methodId: card, expectedTotalCents: 6180 });
  assert.deepEqual([res.status, res.body.error.code], [409, 'lesson_blocked']);
  assert.deepEqual([charges().length, await taken(lesson.id)], [0, 0]);
});

test('when the schedule cannot be read: whoever was known to be off stays blocked, and no other lesson comes down', async () => {
  const [off, later] = [10, 12].map(inDays);
  clock.staff = { tc_robin: { name: 'Robin', email: 'robin.teach@example.test', loc: 'waunakee' } };
  clock.timeoff = { t1: { empId: 'tc_robin', start: off, end: off, type: 'pto', status: 'approved' } };
  const onOff = await addLesson({ starts_on: off, ends_on: off });
  const open = await addLesson({ starts_on: later, ends_on: later });
  assert.deepEqual((await slots()).map(one => one.id), [open.id]);
  clock.down = true;
  // Approved while it cannot be read: not known.
  clock.timeoff.t2 = { empId: 'tc_robin', start: later, end: later, type: 'pto', status: 'approved' };
  await aMinuteLater();
  assert.deepEqual((await slots()).map(one => one.id), [open.id], 'the known day stays hidden, the rest stays up');
  assert.deepEqual((await quote(parent, onOff)).body.error.code, 'lesson_blocked');
  assert.deepEqual((await add(teacher, { day: off, startTime: '09:00' })).body.error.code, 'lesson_blocked');
  assert.equal((await quote(parent, open)).status, 200);
  const view = (await desk(teacher)).body;
  assert.ok(view.schedule.readAt && view.schedule.failedAt, 'staff are told since when');
  assert.equal(view.schedule.shifts, null);
  // It comes back: the new day is known at once.
  clock.down = false;
  assert.deepEqual((await slots()).map(one => one.id), [open.id], 'a read that failed is not tried again on every page');
  await aMinuteLater();
  assert.deepEqual((await slots()).map(one => one.id), []);
  assert.equal((await desk(teacher)).body.schedule.failedAt, null);
});

test('a schedule that has never been read blocks nobody, and staff are told', async () => {
  clock.down = true;
  const lesson = await addLesson();
  assert.deepEqual((await slots()).map(one => one.id), [lesson.id]);
  const view = (await desk(teacher)).body;
  assert.deepEqual([view.schedule.readAt, !!view.schedule.failedAt, view.schedule.linked], [null, true, 'none']);
  await book(lesson);
  // Outside the Worker, with no reader handed in, nothing is asked of the real schedule.
  setScheduleReader(undefined);
  await pool.query(`delete from private_lesson_schedule_copy`);
  assert.equal((await desk(teacher)).body.schedule.readAt, null);
});

// ---------------------------------------------------------------------------
// The schools an instructor takes lessons at
// ---------------------------------------------------------------------------

test('an instructor turns a school off: open times there are hidden and refused, booked ones stay and are listed, and on again brings them back', async () => {
  const set = (who: string, locationIds: unknown) => ask(who, 'PATCH', `/v1/private-lessons/desk/instructors/${ROBIN}`, { locationIds });
  const soon = hoursFromNow(3);
  const late = await addLesson({ starts_on: soon.day, ends_on: soon.day, start_time: soon.time, end_time: null });
  const id = await book(late);
  const there = await addLesson();
  const booked = await addLesson({ starts_on: inDays(11), ends_on: inDays(11), registered: 1 });
  const shown = async () => (await slots()).map(one => one.id).filter(one => one !== late.id);
  assert.deepEqual(await shown(), [there.id]);
  assert.equal((await set(teacher, ['verona'])).status, 200);
  assert.deepEqual((await pool.query(`select location_ids from private_lesson_instructors where id = $1`, [ROBIN])).rows[0].location_ids, ['verona']);
  assert.deepEqual(await shown(), []);
  assert.deepEqual((await quote(parent, there)).body.error.code, 'lesson_blocked');
  const card = await saveCard(FAMILY, 'waunakee', '02');
  gateway.sent.length = 0;
  assert.deepEqual((await pay(parent, there, { methodId: card, expectedTotalCents: 6180 })).body.error.code, 'lesson_blocked');
  assert.equal(charges().length, 0);
  assert.deepEqual((await call(parent, 'GET', `/v1/family/private-lessons/bookings/${id}`)).body.moveTo, []);
  assert.deepEqual((await ask(parent, 'POST', `/v1/family/private-lessons/bookings/${id}/move`, { toSlotId: there.id })).body.error.code, 'lesson_blocked');
  const off = await add(teacher, { startTime: '09:00' });
  assert.deepEqual([off.status, off.body.error.code], [403, 'wrong_school']);
  assert.match(off.body.error.message, /is not taking lessons at Waunakee\. Turn the school on first\./);
  assert.equal((await add(teacher, { locationId: 'verona', startTime: '09:00' })).status, 201);
  const view = (await desk(teacher)).body;
  assert.deepEqual(view.instructor.locationIds, ['verona']);
  assert.deepEqual(view.blocked.filter((row: any) => row.id !== late.id).map((row: any) => [row.id, row.state, row.blocks[0]]), [
    [booked.id, 'booked', 'The instructor is not taking lessons at this school right now.'], [there.id, 'open', 'The instructor is not taking lessons at this school right now.']]);
  assert.deepEqual([await taken(booked.id), await taken(late.id)], [1, 1], 'booked lessons stay booked');
  assert.equal((await pool.query(`select count(*)::int as n from events where instructor_id = $1 and cancelled_at is null and location_id = 'waunakee'`, [ROBIN])).rows[0].n, 3, 'nothing was deleted');
  // On again.
  assert.equal((await set(teacher, ['verona', 'waunakee'])).status, 200);
  assert.equal((await shown()).includes(there.id), true);
  assert.equal((await quote(parent, there)).status, 200);
});

test('schools: at least one, only the four LVLUP schools, and only by the instructor, an owner, or a lead for their own school', async () => {
  const set = (who: string, locationIds: unknown, id = ROBIN) => ask(who, 'PATCH', `/v1/private-lessons/desk/instructors/${id}`, { locationIds });
  const now = async (id = ROBIN) => (await pool.query(`select location_ids from private_lesson_instructors where id = $1`, [id])).rows[0].location_ids;
  assert.deepEqual((await set(teacher, [])).body.error.code, 'no_school');
  assert.deepEqual((await set(teacher, 'waunakee')).body.error.code, 'no_school');
  assert.deepEqual((await set(teacher, ['waunakee', 'goninjaW'])).body.error.code, 'bad_location');
  assert.equal((await set(otherTeacher, ['waunakee'])).status, 403);
  assert.equal((await set(frontDesk, ['waunakee'])).status, 403);
  assert.deepEqual(await now(), ['waunakee', 'verona']);
  // Their own record: any of the four.
  assert.equal((await set(teacher, ['deforest', 'eastmad', 'waunakee', 'waunakee'])).status, 200);
  assert.deepEqual(await now(), ['waunakee', 'eastmad', 'deforest']);
  // A profile save that says nothing about schools leaves them alone.
  assert.equal((await ask(teacher, 'PATCH', `/v1/private-lessons/desk/instructors/${ROBIN}`, { title: 'Instructor' })).status, 200);
  assert.deepEqual(await now(), ['waunakee', 'eastmad', 'deforest']);
  // A lead of one school: only an instructor who is at that school alone, and no school that is not theirs.
  assert.equal((await set(veronaLead, ['verona'])).status, 403);
  assert.equal((await set(owner, ['verona'])).status, 200);
  assert.deepEqual((await set(veronaLead, ['verona', 'waunakee'])).body.error.code, 'forbidden');
  assert.equal((await set(veronaLead, ['verona'])).status, 200);
  assert.equal((await set(owner, ['verona', 'waunakee'])).status, 200);
  assert.equal((await pool.query(`select count(*)::int as n from audit_log where action = 'private_lesson_profile_changed' and detail ? 'schoolsTo'`)).rows[0].n >= 4, true);
  await flag(false);
  assert.deepEqual((await set(teacher, ['waunakee'])).body.error.code, 'lessons_off');
  assert.deepEqual(await now(), ['waunakee', 'verona']);
});
