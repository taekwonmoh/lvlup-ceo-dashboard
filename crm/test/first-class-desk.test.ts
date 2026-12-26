/** The front desk's side of free first classes: who came, moves, phone bookings, the call list, the mark on a series, and settings. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { signToken } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { noteForCoach } from '../src/first-class-desk.ts';
import { firstClassKit, SECRET, type Kit } from './first-class-kit.ts';

let kit: Kit; let desk: string; let coach: string; let owner: string;
before(async () => { kit = await firstClassKit('crm_fc_desk'); desk = kit.login('front_desk'); coach = kit.login('coach'); owner = kit.login('owner'); });
beforeEach(() => kit.wipe());
after(() => kit.pool.end());
const api = (path: string, body?: unknown, token = desk, method = body === undefined ? 'GET' : 'POST') => kit.api(method, '/v1/first-classes/' + path, body, token);
const list = async (token = desk, school = 'verona') => (await api('desk?locationId=' + school, undefined, token)).json;
const state = () => kit.one(
  `select b.status as booking, l.pipeline_status as lead, l.trial_on::text as day, (select count(*)::int from attendance a where a.lead_id = l.id) as came,
          (select attended_on::text from attendance a where a.lead_id = l.id limit 1) as came_on
     from bookings b join leads l on l.id = b.lead_id order by b.created_at desc limit 1`);
async function booked(over: Record<string, unknown> = {}, student: Record<string, unknown> = {}) {
  const classId = await kit.klass(over);
  const got = await kit.book([{ last: 'Example', classId, ...student }]);
  assert.equal(got.status, 200, got.text);
  return { classId, id: String((await kit.one(`select id from bookings where session_id = $1 order by created_at desc limit 1`, [classId])).id), link: got.json.classes[0].link as string };
}
const startedAt = (id: string, ago: string) => kit.pool.query(`update class_sessions set starts_at = now() - $2::interval, ends_at = now() - $2::interval + interval '45 minutes' where id = (select session_id from bookings where id = $1)`, [id, ago]);

test('Here, undo, Did not come, undo: the booking, the attendance and the lead always agree', async () => {
  const { id } = await booked();
  const day = (await state()).day;
  assert.equal((await api(`${id}/here`, {})).json.error.code, 'too_early');
  await startedAt(id, '10 minutes');
  const today = (await kit.one(`select (now() at time zone 'America/Chicago')::date::text as d, ((now() - interval '10 minutes') at time zone 'America/Chicago')::date::text as c`)).c;
  const both = await Promise.all([api(`${id}/here`, {}), api(`${id}/here`, {})]);
  assert.deepEqual(both.map(row => row.json.mark), ['here', 'here']);
  let now = await state();
  assert.deepEqual([now.booking, now.lead, now.came, now.came_on], ['booked', 'trial_attended', 1, today]);
  await api(`${id}/undo`, {});
  now = await state();
  assert.deepEqual([now.booking, now.lead, now.came], ['booked', 'trial_booked', 0]);
  assert.ok(now.day && day);
  await api(`${id}/absent`, {});
  now = await state();
  assert.deepEqual([now.booking, now.lead, now.day, now.came], ['no_show', 'trial_booked', null, 0]);
  await api(`${id}/undo`, {});
  now = await state();
  assert.deepEqual([now.booking, now.lead, now.day], ['booked', 'trial_booked', today]);
});

test('marked the next day, the day is still the class day', async () => {
  const { id } = await booked();
  await startedAt(id, '26 hours');
  const day = (await kit.one(`select (starts_at at time zone 'America/Chicago')::date::text as d from class_sessions`)).d;
  await kit.pool.query(`update class_sessions set occurrence_on = $1`, [day]);
  assert.equal((await list()).unmarked.length, 1);
  await api(`${id}/here`, {});
  assert.equal((await state()).came_on, day);
  assert.equal((await list()).unmarked.length, 0);
});

test('one booking is one thing to do, and it closes when confirmed', async () => {
  const classId = await kit.klass();
  await kit.book([{ classId }, { first: 'Ben', classId }]);
  let tasks = (await list()).tasks;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].kind, 'new');
  assert.deepEqual(tasks[0].people.map((row: any) => row.name).sort(), ['Ava', 'Ben']);
  assert.equal(tasks[0].people[0].phone, '+16085550100');
  await api(`${tasks[0].id}/confirm`, {});
  tasks = (await list()).tasks;
  assert.equal(tasks.length, 0);
});

test('a family that moves or cancels online is on the list, and a stale Here is stopped', async () => {
  const { id, link } = await booked();
  const shown = (await kit.one(`select starts_at from class_sessions`)).starts_at.toISOString();
  await api(`${id}/confirm`, {});
  const other = await kit.klass();
  await kit.api('POST', '/v1/public/first-classes/mine/move', { link, classId: other });
  let tasks = (await list()).tasks;
  assert.deepEqual(tasks.map((row: any) => row.kind), ['moved']);
  const late = await api(`${id}/here`, { startsAt: shown });
  assert.equal(late.json.error.code, 'moved');
  assert.match(late.json.error.message, /moved to/);
  await kit.api('POST', '/v1/public/first-classes/mine/cancel', { link });
  tasks = (await list()).tasks;
  assert.deepEqual(tasks.map((row: any) => row.kind), ['canceled']);
  await api(`${id}/called`, {});
  assert.equal((await list()).tasks.length, 0);
});

test('missed: on the call list until a new time is booked', async () => {
  const { id } = await booked();
  await startedAt(id, '1 hour');
  await api(`${id}/absent`, {});
  const [task] = (await list()).tasks;
  assert.equal(task.kind, 'missed');
  const next = await kit.klass();
  const got = await api('book', { leadId: task.people[0].leadId, classId: next });
  assert.equal(got.status, 200, got.text);
  assert.equal(got.json.kind, 'booked');
  assert.equal((await list()).tasks.length, 0);
  assert.equal(await kit.count(`bookings where status = 'no_show'`), 1, 'the missed class stays on record');
});

test('an old class nobody marked must be marked before a new one is booked', async () => {
  const { id } = await booked();
  await startedAt(id, '3 days');
  const lead = await kit.one(`select id from leads`);
  const next = await kit.klass();
  const got = await api('book', { leadId: lead.id, classId: next });
  assert.equal(got.status, 409);
  assert.equal(got.json.error.code, 'mark_first');
  assert.equal(got.json.mark.bookingId, id);
  assert.match(got.json.error.message, /Did Ava come/);
  await api(`${id}/absent`, {});
  assert.equal((await api('book', { leadId: lead.id, classId: next })).status, 200);
});

test('a class from three weeks ago that nobody marked can be marked Here, and then the desk can book', async () => {
  const { id } = await booked();
  await startedAt(id, '20 days');
  const day = (await kit.one(`select (starts_at at time zone 'America/Chicago')::date::text as d from class_sessions`)).d;
  const lead = await kit.one(`select id from leads`);
  const next = await kit.klass({ hours: 1.5 });
  const asked = await api('book', { leadId: lead.id, classId: next });
  assert.equal(asked.json.error.code, 'mark_first', asked.text);
  const here = await api(`${asked.json.mark.bookingId}/here`, { startsAt: asked.json.mark.startsAt });
  assert.equal(here.status, 200, here.text);
  assert.equal((await state()).came_on, day);
  assert.equal((await api('book', { leadId: lead.id, classId: next })).status, 200);
  // One marked "Did not come" long ago is not asked about, so that answer stands.
  await kit.wipe();
  const old = await booked();
  await startedAt(old.id, '20 days');
  await api(`${old.id}/absent`, {});
  assert.equal((await api(`${old.id}/here`, {})).json.error.code, 'too_late');
});

test('booking by phone and a walk-in, a full class, the wrong age, and the same child twice', async () => {
  const classId = await kit.klass({ capacity: 1 });
  const person = { parent: { first: 'Sam', last: 'Sample', phone: '608 555 0142' }, student: { first: 'Kit', last: 'Sample', age: '6' } };
  const first = await api('book', { ...person, classId });
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(first.json.told, { email: false, text: false });
  assert.equal((await list()).tasks.length, 0, 'staff talked to them, so there is no first call');
  const other = { parent: { first: 'Lee', phone: '6085550143' }, student: { first: 'Max', age: '6' } };
  const full = await api('book', { ...other, classId });
  assert.equal(full.json.error.code, 'full');
  assert.equal(await kit.count(`leads`), 1, 'nothing is left behind');
  assert.equal((await api('book', { ...other, classId, overFull: true })).status, 200);
  const old = { parent: { first: 'Pat', phone: '6085550144' }, student: { first: 'Zoe', age: '11' } };
  assert.equal((await api('book', { ...old, classId, overFull: true })).json.error.code, 'wrong_age');
  const now = await kit.klass({ at: new Date(Date.now() - 5 * 60_000), capacity: 4 });
  const walk = await api('book', { parent: { first: 'Ira', phone: '6085550145' }, student: { first: 'Joy', age: '5' }, classId: now, here: true });
  assert.equal(walk.status, 200, walk.text);
  assert.equal(walk.json.mark, 'here');
  assert.equal((await kit.one(`select pipeline_status from leads where child_name = 'Joy'`)).pipeline_status, 'trial_attended');
});

test('another school, a coach, an owner and nobody', async () => {
  const { id } = await booked();
  await startedAt(id, '5 minutes');
  const elsewhere = kit.login('front_desk', ['waunakee']);
  assert.equal((await api(`${id}/here`, {}, elsewhere)).status, 404);
  assert.equal((await api('desk?locationId=verona', undefined, elsewhere)).status, 404);
  assert.equal((await api('desk?locationId=all', undefined, elsewhere)).json.today.length, 0);
  assert.equal((await kit.api('GET', '/v1/first-classes/desk')).status, 401);
  const seen = await api('desk?locationId=verona', undefined, coach);
  assert.equal(seen.json.today.length, 1);
  assert.deepEqual(seen.json.tasks, []);
  assert.doesNotMatch(seen.text, /555-?01\d\d|example\.test|Dana/);
  assert.equal((await api(`${id}/cancel`, {}, coach)).status, 403);
  assert.equal((await api(`${id}/here`, {}, coach)).status, 200);
  assert.equal((await api('desk?locationId=all', undefined, owner)).json.today.length, 1);
});

test('a coach reads the family’s note without a phone or an email in it. The desk reads all of it', async () => {
  const { classId, id } = await booked();
  await kit.pool.query(`update leads set note = 'Shy at first. Born 2020. Call grandma at 6085550999, (608) 555.0998 or 555-0997, or gran.x@example.test'`);
  await startedAt(id, '5 minutes');
  const roster = async (token: string) => (await kit.api('GET', `/v1/schedule/sessions/${classId}/roster`, undefined, token)).json.roster[0].note;
  const today = async (token: string) => (await list(token)).today[0].note;
  for (const read of [roster, today]) {
    assert.equal(await read(coach), 'Shy at first. Born 2020. Call grandma at (phone hidden), (phone hidden) or (phone hidden), or (email hidden)');
    assert.match(await read(desk), /6085550999.*gran\.x@example\.test/);
  }
});

test('a call after a class says when the child may be a member already', async () => {
  await kit.pool.query(`update first_class_settings set booking_on_at = now() - interval '60 days' where location_id = 'verona'`);
  const { id } = await booked();
  await startedAt(id, '26 hours');
  assert.equal((await api(`${id}/here`, {})).status, 200);
  assert.deepEqual((await list()).tasks.map((row: any) => [row.kind, row.people[0].flags]), [['came', []]]);
  await kit.pool.query(
    `with f as (insert into families default values returning id), g as (insert into guardians (first_name, last_name, email) values ('Dana', 'Example', 'dana@example.test') returning id),
      gf as (insert into guardian_families (guardian_id, family_id, role) select g.id, f.id, 'payer' from g, f) insert into members (family_id, location_id, first_name, last_name) select id, 'verona', 'Ava', 'Example' from f`);
  assert.deepEqual((await list()).tasks.map((row: any) => [row.kind, row.people[0].flags]), [['came', ['May already be a member']]]);
});

test('members cannot see or take a free first class spot. The desk can still put one in, and Go Ninja is as it was', async () => {
  const env = { env: { BOOKING_ENABLED: '1' } };
  const plan = (await kit.one(`insert into plans (location_id, name, program, interval, amount_cents) values ('verona', 'Taekwondo', 'taekwondo', 'monthly', 20900) returning id`)).id;
  const family = async (school: string) => {
    const f = (await kit.one(`insert into families default values returning id`)).id;
    const m = (await kit.one(`insert into members (family_id, location_id, first_name, last_name) values ($1, $2, 'Mia', 'Member') returning id`, [f, school])).id;
    await kit.pool.query(`with ms as (insert into memberships (family_id, plan_id, location_id, status, started_on, anchor_on) values ($1, $2, $3, 'active', '2026-01-01', '2026-01-01') returning id) insert into membership_members (membership_id, member_id) select id, $4 from ms`, [f, plan, school, m]);
    return { m, token: signToken({ role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: [f], memberId: null, canFinance: false } as never, SECRET) };
  };
  const { m, token } = await family('verona');
  const first = await kit.klass({ capacity: 1, title: 'First Class: Mini-Tigers (ages 3-4)', hours: 48 });
  const regular = await kit.klass({ title: 'Mini Tigers', hours: 48, open: false });
  const day = chicagoToday(new Date(Date.now() + 48 * 3600e3));
  const schedule = async (who: string) => (await kit.api('GET', `/v1/family/schedule?from=${day}&to=${day}`, undefined, who, env)).json;
  assert.deepEqual((await schedule(token)).sessions.map((row: any) => row.id), [regular]);
  const tries: Array<[string, unknown]> = [['/v1/family/class-bookings', { sessionId: first, memberIds: [m] }], [`/v1/sessions/${first}/bookings`, { memberIds: [m] }], ['/v1/class-bookings', { sessionId: first, memberId: m }]];
  for (const [path, body] of tries) {
    const got = await kit.api('POST', path, body, token, env);
    assert.match(got.text, /for new students trying a free class/, path + ' ' + got.text);
  }
  assert.match((await kit.api('POST', '/v1/family/class-bookings', { sessionId: first, memberIds: [m] }, token)).text, /for new students trying a free class/, 'the preview says it too');
  assert.equal(await kit.count('bookings'), 0);
  assert.equal((await kit.api('GET', '/v1/public/first-classes?school=verona')).json.classes.length, 1, 'the spot is there for a new family');
  await kit.pool.query(`update class_sessions set status = 'cancelled', cancelled_at = now(), cancel_reason = 'x' where id = $1`, [first]);
  assert.deepEqual((await schedule(token)).canceled, [], 'nor is a canceled one news to a member');
  await kit.pool.query(`update class_sessions set status = 'scheduled' where id = $1`, [first]);
  const kept = await kit.api('POST', '/v1/family/class-bookings', { sessionId: regular, memberIds: [m] }, token, env);
  assert.equal(kept.json.booking.booked, 1, kept.text);
  assert.equal((await kit.api('POST', `/v1/sessions/${first}/bookings`, { memberIds: [m] }, desk, env)).status, 201);
  const ninja = await family('goninjaW');
  const theirs = await kit.klass({ school: 'goninjaW', title: 'Ninja Movement', hours: 48 });
  assert.deepEqual((await schedule(ninja.token)).sessions.map((row: any) => row.id), [theirs]);
});

test('the class roster carries what the desk needs, and only for a free first class', async () => {
  const { classId, id } = await booked();
  const got = await kit.api('GET', `/v1/schedule/sessions/${classId}/roster`, undefined, desk);
  assert.equal(got.status, 200, got.text);
  const row = got.json.roster[0];
  assert.deepEqual([row.id, row.firstName, row.lastName, row.age, row.mark, row.waiver], [id, 'Ava', 'Example', '6', '', false]);
});

test('Here today asks about an older class nobody marked, whatever its age, so the credit is not lost', async () => {
  const old = await booked();
  await startedAt(old.id, '20 days');
  assert.equal((await list()).unmarked.length, 0, 'too old to ask about on its own');
  // They book again online, which is not stopped, and come.
  const today = await booked({ hours: 2 });
  assert.equal((await list()).unmarked[0]?.bookingId, old.id, 'a class today makes the old one matter');
  await startedAt(today.id, '10 minutes');
  const asked = await api(`${today.id}/here`, {});
  assert.equal(asked.json.error?.code, 'mark_first', asked.text);
  assert.equal(asked.json.mark.bookingId, old.id);
  assert.equal(await kit.count(`attendance`), 0);
  // The old one can be marked Here although it was more than two weeks ago.
  const was = await api(`${old.id}/here`, { startsAt: asked.json.mark.startsAt });
  assert.equal(was.status, 200, was.text);
  await api(`${old.id}/undo`, {});
  assert.equal((await api(`${old.id}/absent`, {})).status, 200);
  assert.equal((await api(`${today.id}/here`, {})).status, 200);
});

test('a new time for a missed class is a new class', async () => {
  const { id, classId } = await booked();
  await startedAt(id, '5 minutes');
  await api(`${id}/absent`, {});
  const lead = (await kit.one(`select id from leads`)).id;
  const open = (await api(`open?locationId=verona&leadId=${lead}`)).json.classes;
  assert.ok(!open.some((row: any) => row.id === classId));
  const again = await api('book', { leadId: lead, classId });
  assert.equal(again.json.error?.code, 'marked_absent', again.text);
  assert.equal(await kit.count(`bookings`), 1);
});

test('move, cancel and not real from the desk', async () => {
  const { id, link } = await booked();
  const other = await kit.klass();
  const moved = await api(`${id}/move`, { classId: other });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(await kit.count(`bookings`), 1);
  assert.equal((await list()).tasks.length, 0);
  await api(`${id}/cancel`, {});
  assert.equal((await state()).booking, 'cancelled');
  assert.equal((await kit.api('POST', '/v1/public/first-classes/mine/move', { link, classId: other })).json.state, 'booked', 'the family may pick again');
  assert.equal((await api(`${id}/not-real`, {})).status, 200);
  assert.equal((await kit.one(`select pipeline_status from leads`)).pipeline_status, 'lost');
  assert.equal((await kit.api('POST', '/v1/public/first-classes/mine', { link })).status, 404);
});

test('a canceled class frees the seat and lists the family. Bringing it back seats them again', async () => {
  const { classId } = await booked();
  const manager = kit.login('school_lead');
  assert.equal((await kit.api('POST', `/v1/schedule/sessions/${classId}/cancel`, { reason: 'Snow' }, manager)).status, 200);
  let now = await state();
  assert.deepEqual([now.booking, now.lead, now.day], ['cancelled', 'new', null]);
  assert.deepEqual((await list()).tasks.map((row: any) => row.kind), ['school_canceled']);
  assert.equal((await kit.api('POST', `/v1/schedule/sessions/${classId}/restore`, {}, manager)).status, 200);
  now = await state();
  assert.deepEqual([now.booking, now.lead], ['booked', 'trial_booked']);
  assert.ok(now.day);
});

test('marking a series marks its coming classes, and later edits and new weeks keep it', async () => {
  const manager = kit.login('school_lead');
  const made = await kit.api('POST', '/v1/schedule/templates', { location_id: 'verona', program: 'tigers', title: 'New student class', weekdays: [2], start_local: '16:30', duration_min: 45, capacity: 2 }, manager, { env: { SCHEDULE_BUILDER_ENABLED: '1' } });
  assert.ok([200, 201].includes(made.status), made.text);
  const id = String((await kit.one(`select id from class_templates where title = 'New student class'`)).id);
  const future = await kit.klass({ template: id, open: false, program: undefined, ageMin: null, ageMax: null });
  assert.equal((await api('series/' + id, { on: true, program: 'tigers', ageMin: 5, ageMax: 7 }, desk, 'PATCH')).status, 403);
  assert.equal((await api('series/' + id, { on: true, program: 'tigers', ageMin: '' }, manager, 'PATCH')).status, 400);
  const got = await api('series/' + id, { on: true, program: 'tigers', ageMin: 5, ageMax: 7 }, manager, 'PATCH');
  assert.equal(got.status, 200, got.text);
  const row = await kit.one(`select trial_open, trial_program, age_min, age_max from class_sessions where id = $1`, [future]);
  assert.deepEqual(row, { trial_open: true, trial_program: 'tigers', age_min: 5, age_max: 7 });
  assert.equal((await api('series/' + id, undefined, manager)).json.on, true);
  const sessions = await kit.api('GET', '/v1/schedule/sessions?locationId=verona&from=2026-01-01&through=2099-01-01', undefined, desk);
  assert.equal(sessions.json.sessions.find((item: any) => item.id === future)?.firstClass, true, sessions.text.slice(0, 200));
});

test('only the owner switches booking on, steps left undone are named, and the change is on record', async () => {
  const at = 'settings/waunakee';
  const lead = kit.login('school_lead', ['waunakee']);
  const seen = (await api(at, undefined, lead)).json;
  assert.equal(seen.on, false);
  assert.equal(seen.canChange, false);
  assert.ok(seen.messages.length >= 8 && seen.messages.every((row: any) => row.on === false));
  assert.equal((await api(at, { version: seen.version, booking: true }, lead, 'PATCH')).status, 403);
  assert.equal((await api(at, { version: seen.version, booking: true }, owner, 'PATCH')).json.error.code, 'no_classes');
  await kit.klass({ school: 'waunakee' });
  assert.equal((await api(at, { version: seen.version, booking: true }, owner, 'PATCH')).json.error.code, 'not_done');
  // Without a confirmation email that really goes out, the owner has to say so.
  const turn = (over: object, env = {}) => kit.api('PATCH', '/v1/first-classes/' + at, { version: seen.version, booking: true, anyway: true, ...over }, owner, { env });
  const LIVE = { EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live' };
  assert.equal((await turn({}, LIVE)).json.error.code, 'no_confirmation');
  assert.equal((await turn({ messages: { confirm_email: true } })).json.error.code, 'no_confirmation', 'on, but the CRM sends no emails');
  assert.equal((await turn({ messages: { confirm_email: true, changed: true } }, LIVE)).json.error.code, 'not_approved');
  assert.equal((await kit.one(`select booking_on from first_class_settings where location_id = 'waunakee'`)).booking_on, false);
  const on = await turn({ messages: { confirm_email: true } }, LIVE);
  assert.equal(on.status, 200, on.text);
  assert.equal(on.json.on, true);
  assert.deepEqual(on.json.messages.filter((row: any) => row.on).map((row: any) => row.key), ['confirm_email']);
  assert.equal((await api(at, { version: seen.version, booking: false }, owner, 'PATCH')).json.error.code, 'changed');
  assert.equal(await kit.count(`school_settings_history where section = 'free_classes'`), 1);
  await api(at, { version: on.json.version, booking: false, messages: { confirm_email: false } }, owner, 'PATCH');
  const without = await api(at, { version: on.json.version + 1, booking: true, anyway: true, noConfirmation: true }, owner, 'PATCH');
  assert.equal(without.json.on, true, 'the owner said so');
  await api(at, { version: without.json.version, booking: false }, owner, 'PATCH');
  assert.equal((await api('settings/goninjaW', undefined, owner)).status, 404);
});

test('the pipeline shows each lead’s own first class, and the class list says whether a confirmation would go out', async () => {
  const id = await kit.klass();
  const made = (await kit.api('POST', '/v1/first-classes/book', { classId: id, locationId: 'verona', parent: { first: 'Dana', last: 'Example', phone: '6085550100' }, student: { first: 'Ava', last: 'Example', age: '6' } }, desk)).json;
  assert.equal(made.ok, true, JSON.stringify(made));
  const rows = (await kit.api('GET', '/v1/members/pipeline?status=trials&locationId=verona', undefined, desk)).json.rows;
  const mine = rows.find((row: any) => row.id === made.leadId);
  assert.deepEqual([mine.firstClass.bookingId, mine.firstClass.mark, mine.firstClass.when], [made.bookingId, '', made.when]);
  await kit.api('POST', `/v1/first-classes/${made.bookingId}/cancel`, {}, desk);
  const after = (await kit.api('GET', '/v1/members/pipeline?status=leads&locationId=verona', undefined, desk)).json.rows.find((row: any) => row.id === made.leadId);
  assert.equal(after.firstClass, null, 'a canceled class is not shown as coming');

  const mini = await kit.klass({ program: 'mini_tigers' });
  const said = async (env = {}, klass = id) => (await kit.api('GET', '/v1/first-classes/open?locationId=verona', undefined, desk, { env })).json.classes.find((row: any) => row.id === klass);
  const confirms = async (env = {}) => (await said(env)).confirms;
  assert.deepEqual(await confirms(), { email: false, text: false });
  await kit.pool.query(`update first_class_settings set messages = '{"confirm_email": true}' where location_id = 'verona'`);
  assert.deepEqual(await confirms(), { email: false, text: false }, 'email is off for the whole CRM');
  assert.deepEqual(await confirms({ EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'redirect' }), { email: false, text: false }, 'a test copy is not the family');
  assert.deepEqual(await confirms({ EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live' }), { email: true, text: false });
  assert.deepEqual((await said({ EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live' }, mini)).confirms, { email: false, text: false }, 'the Mini Tigers words are not approved');
  await kit.pool.query(`update first_class_settings set messages = '{}' where location_id = 'verona'`);
});

test('the calls after a first class come on day 1, 3 and 7, and stop when the family is told no more', async () => {
  await kit.pool.query(`update first_class_settings set booking_on_at = now() - interval '60 days' where location_id = 'verona'`);
  const seen = async () => (await list()).tasks.map((row: any) => [row.kind, row.call]);
  const daysAgo = async (id: string, days: number) => kit.pool.query(
    `update class_sessions set starts_at = d.at, ends_at = d.at + interval '45 minutes', occurrence_on = (now() at time zone 'America/Chicago')::date - $2::int
       from (select (((now() at time zone 'America/Chicago')::date - $2::int + time '00:01') at time zone 'America/Chicago') as at) d where class_sessions.id = (select session_id from bookings where id = $1)`, [id, days]);
  // Came.
  const { id } = await booked();
  await startedAt(id, '5 minutes');
  assert.equal((await api(`${id}/here`, {})).status, 200);
  assert.deepEqual(await seen(), [], 'nothing the same day');
  await daysAgo(id, 1);
  assert.deepEqual(await seen(), [['came', 1]]);
  await api(`${id}/called`, {});
  assert.deepEqual(await seen(), []);
  await daysAgo(id, 3);
  assert.deepEqual(await seen(), [['came', 2]]);
  await daysAgo(id, 7);
  assert.deepEqual(await seen(), [['came', 3]], 'a call nobody made is asked for once');
  await api(`${id}/called`, {});
  assert.deepEqual(await seen(), []);
  await kit.pool.query(`update bookings set calls_done = 0`);
  await api(`${id}/called`, { stop: true });
  assert.deepEqual(await seen(), []);
  // Joined.
  await kit.pool.query(`update bookings set calls_done = 0`);
  assert.equal((await seen()).length, 1);
  await kit.pool.query(`update leads set pipeline_status = 'lost'`);
  assert.deepEqual(await seen(), [], 'a closed lead is left alone');
});

test('somebody who did not come is called the same day, then on day 3 and 7, until they book again', async () => {
  await kit.pool.query(`update first_class_settings set booking_on_at = now() - interval '60 days' where location_id = 'verona'`);
  const { id, classId } = await booked();
  await startedAt(id, '5 minutes');
  await api(`${id}/absent`, {});
  let now = await list();
  assert.deepEqual(now.tasks.map((row: any) => [row.kind, row.call]), [['missed', 1]]);
  assert.equal([...now.today, ...(now.unmarked || [])].find((row: any) => row.bookingId === id)?.onCallList, true);
  await api(`${id}/called`, {});
  assert.deepEqual((await list()).tasks, []);
  await kit.pool.query(`update class_sessions set starts_at = starts_at - interval '3 days', ends_at = ends_at - interval '3 days' where id = $1`, [classId]);
  assert.deepEqual((await list()).tasks.map((row: any) => [row.kind, row.call]), [['missed', 2]]);
  const lead = (await kit.one(`select lead_id from bookings where id = $1`, [id])).lead_id;
  const next = await kit.klass();
  assert.equal((await api('book', { leadId: lead, classId: next })).status, 200);
  assert.deepEqual((await list()).tasks, []);
});

test('canceling a class while the desk books it never breaks either one', async () => {
  const manager = kit.login('school_lead');
  for (let n = 0; n < 6; n++) {
    await kit.wipe();
    const { id } = await booked();
    const classId = (await kit.one(`select session_id from bookings where id = $1`, [id])).session_id;
    const lead = (await kit.one(`select id from leads`)).id;
    const other = await kit.klass();
    const answers = await Promise.all([
      kit.api('POST', `/v1/schedule/sessions/${classId}/cancel`, { reason: 'Snow' }, manager), api('book', { leadId: lead, classId: other }), api(`${id}/move`, { classId: other }),
    ]);
    for (const answer of answers) assert.ok(answer.status < 500, answer.text);
    assert.equal(await kit.count(`bookings b join class_sessions s on s.id = b.session_id where b.status = 'booked' and s.status = 'cancelled'`), 0, 'nobody is left in the canceled class');
    assert.ok(await kit.count(`bookings where status = 'booked'`) <= 1);
  }
});

test('a child who enrolled before the class is not one to confirm. The desk is asked if they still need the spot', async () => {
  const { classId, id } = await booked({ capacity: 1 });
  const lead = (await kit.one(`select id from leads`)).id;
  assert.equal((await kit.api('POST', `/v1/leads/${lead}/convert`, {}, desk)).status, 200);
  const enrolled = async () => (await list()).tasks.map((row: any) => [row.kind, row.id, row.people[0].first, row.people[0].enrolled]);
  assert.deepEqual(await enrolled(), [['enrolled', id, 'Ava', true]]);
  assert.equal((await kit.api('GET', '/v1/public/first-classes?school=verona')).json.classes.length, 0);
  // Still coming: asked once. A new time brings the question back.
  assert.equal((await api(`${id}/called`, { stop: true })).status, 200);
  assert.deepEqual(await enrolled(), []);
  await kit.pool.query(`update bookings set call_done_at = null`);
  // A class the school moved comes first: nobody told them the new time.
  await kit.pool.query(`update bookings set call_reason = 'school_moved'`);
  assert.deepEqual((await list()).tasks.map((row: any) => [row.kind, row.people[0].flags.includes('Already enrolled')]), [['school_moved', true]]);
  await kit.pool.query(`update bookings set call_reason = null`);
  assert.equal((await api(`${id}/cancel`, {})).status, 200);
  assert.deepEqual(await enrolled(), []);
  assert.deepEqual((await kit.api('GET', '/v1/public/first-classes?school=verona')).json.classes.map((row: any) => row.id), [classId], 'the spot is open again');
  assert.equal((await kit.one(`select pipeline_status from leads`)).pipeline_status, 'converted', 'and the child stays enrolled');
});

test('a brother booked in the same press is still one to confirm when the other child enrolled', async () => {
  const classId = await kit.klass({ capacity: 5 });
  assert.equal((await kit.book([{ first: 'Ava', classId }, { first: 'Ben', classId }])).status, 200);
  const ava = (await kit.one(`select id from leads where first_name = 'Ava'`)).id;
  assert.equal((await kit.api('POST', `/v1/leads/${ava}/convert`, {}, desk)).status, 200);
  assert.deepEqual((await list()).tasks.map((row: any) => [row.kind, row.people.map((p: any) => p.first)]).sort(), [['enrolled', ['Ava']], ['new', ['Ben']]]);
});

test('a phone number in a note is hidden from a coach however it is written, and dates, ages and addresses are not', () => {
  for (const written of ['608/555/0999', '608 – 555 – 0999', '608—555—0999', '(608) / 555 / 0999', '1-608/555-0999', '608_555_0999', '608·555·0999', '555/0999', '608‑555‑0999', '+1 608.555.0999']) {
    assert.equal(noteForCoach(`Call ${written} first`), 'Call (phone hidden) first', written);
  }
  for (const fine of ['Born 12/05/2019', 'Born 1/12/2020', 'Since 01–02–2026', 'School year 2025/2026', 'School year 2025–2026', 'Age 6, was at 1100 Frank H Street, Suite 8', 'On 2026-12-28 at 4:30', '3/4 of the class', 'Ages 5–7, 4/5/2026']) {
    assert.equal(noteForCoach(fine), fine);
  }
});

test('a coach sees the families in the People list without an email, and cannot find one by email', async () => {
  await booked();
  const people = async (token: string, more = '') => (await kit.api('GET', '/v1/members/pipeline?status=trials&location=verona' + more, undefined, token));
  assert.equal((await people(desk)).json.rows[0].email, 'dana@example.test');
  const seen = await people(coach);
  assert.deepEqual([seen.json.rows.length, seen.json.rows[0].name, seen.json.rows[0].email], [1, 'Ava Example', null]);
  assert.doesNotMatch(seen.text, /example\.test|555/);
  assert.deepEqual([(await people(desk, '&q=dana@')).json.rows.length, (await people(coach, '&q=dana@')).json.rows.length, (await people(coach, '&q=ava')).json.rows.length], [1, 0, 1]);
});

test('a regular class with members in it is marked only when staff say so, and one that has the mark is not asked about again', async () => {
  const manager = kit.login('school_lead');
  const id = String((await kit.one(`insert into class_templates (location_id, program, title, weekday, start_local, duration_min, capacity) values ('verona', 'taekwondo', 'Beginners', 2, '17:05', 30, 20) returning id`)).id);
  const klass = await kit.klass({ template: id, open: false, title: 'Beginners', capacity: 20 });
  const f = (await kit.one(`insert into families default values returning id`)).id;
  const m = (await kit.one(`insert into members (family_id, location_id, first_name, last_name) values ($1, 'verona', 'Mia', 'Member') returning id`, [f])).id;
  await kit.pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`, [klass, m]);
  const mark = (over = {}) => api('series/' + id, { on: true, program: 'beginners', ageMin: 8, ageMax: '', ...over }, manager, 'PATCH');
  assert.equal((await api('series/' + id, undefined, manager)).json.membersBooked, 1);
  const first = await mark();
  assert.deepEqual([first.status, first.json.error?.code], [409, 'members_booked'], first.text);
  assert.match(first.json.error.message, /^1 student who is a member is booked/);
  assert.equal(await kit.count(`class_sessions where trial_open`), 0, 'nothing was changed');
  assert.equal((await mark({ membersBooked: true })).status, 200);
  assert.equal(await kit.count(`bookings where status = 'booked'`), 1, 'the member keeps the spot');
  assert.equal((await mark({ ageMin: 7 })).status, 200, 'a class that has the mark already is not asked about again');
  assert.equal((await mark({ on: false })).status, 200);
});
