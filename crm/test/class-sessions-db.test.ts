/**
 * Classes staff cancel, close, restore, edit, and copy, against a blank database, and what
 * families, class credits, and the GymDesk import see afterwards. Invented people.
 */
import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { handleClassSession } from '../src/class-sessions.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { statementsFor, type RegistrationDiff, type RegistrationPlan } from '../src/registrations-import.ts';
import { presetAccess } from '../src/staff-access.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_class_sessions';
const SECRET = 'test-only-secret';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAMILY, GUARDIAN, PLAN, ANA, BEN] = Array.from({ length: 5 }, (_, i) => uuid(i + 1));
const today = chicagoToday();
const plus = (n: number) => new Date(Date.parse(today + 'T12:00:00Z') + n * 86400_000).toISOString().slice(0, 10);
const dow = (day: string) => new Date(day + 'T12:00:00Z').getUTCDay();
const DAY = plus(3);
const realFetch = globalThis.fetch;
let sent: string[] = [];
let pool: pg.Pool;

const env = (over: Partial<CrmWorkerEnv> = {}) => ({
  AUTHORIZENET_MODE: 'sandbox', SCHEDULE_BUILDER_ENABLED: '1', BOOKING_ENABLED: '1', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', ...over,
}) as CrmWorkerEnv;
const token = (over: Record<string, unknown>) => signToken({
  role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, ...over,
} as never, SECRET);
/** Canceling a class and closing a day are for a manager or an owner. owner-rules-db.test.ts holds who is refused. */
const LEAD = token({ platformRole: 'school_lead' });
const OWNER = token({ role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [] });
const PARENT = token({ role: 'guardian', platformRole: undefined, email: 'parent@example.test', locationIds: [], familyIds: [FAMILY] });

async function api(method: string, path: string, body?: unknown, who = LEAD, over: Partial<CrmWorkerEnv> = {}) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { authorization: 'Bearer ' + who, 'content-type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body),
  }), env(over), undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}
const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const template = (over: Record<string, unknown> = {}) => ({
  locationId: 'waunakee', program: 'taekwondo', title: 'Kids', weekdays: [0, 1, 2, 3, 4, 5, 6], startLocal: '17:00', durationMin: 45,
  capacity: 20, waitlistCapacity: 4, instructors: ['Casey Coach'], from: today, through: plus(10), startsOn: today, ...over,
});
const makeClass = async (over: Record<string, unknown> = {}) => {
  const made = await api('POST', '/v1/schedule/templates', template(over), OWNER);
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return String(made.json.id);
};
const sessionOn = async (templateId: string, day = DAY) =>
  one(`select *, to_char(starts_at at time zone 'America/Chicago', 'HH24:MI') as at from class_sessions where template_id = $1 and occurrence_on = $2::date`, [templateId, day]);
const book = async (sessionId: string, ...memberIds: string[]) => {
  const res = await api('POST', '/v1/bookings', { sessionId, memberIds });
  assert.equal(res.status, 201, JSON.stringify(res.json));
};
const used = async () => Number((await one(`select coalesce(sum(used), 0)::int as n from session_credit_ledger`)).n);

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1)`, [FAMILY]);
  await pool.query(`insert into guardians (id, email, first_name, phone) values ($1, 'parent@example.test', 'Pat', '6085550101')`, [GUARDIAN]);
  await pool.query(`insert into guardian_families (guardian_id, family_id, role) values ($1, $2, 'payer')`, [GUARDIAN, FAMILY]);
  await pool.query(
    `insert into plans (id, location_id, name, program, amount_cents, interval, sessions_per_period) values ($1, 'waunakee', 'Two classes', 'taekwondo', 4000, 'monthly', 2)`,
    [PLAN],
  );
  for (const [index, [id, first]] of ([[ANA, 'Ana'], [BEN, 'Ben']] as const).entries()) {
    await pool.query(`insert into members (id, family_id, location_id, first_name, last_name) values ($1, $2, 'waunakee', $3, 'Test')`, [id, FAMILY, first]);
    const membership = uuid(100 + index);
    await pool.query(`insert into memberships (id, family_id, plan_id, location_id, status, started_on, anchor_on) values ($1, $2, $3, 'waunakee', 'active', $4, $4)`, [membership, FAMILY, PLAN, today]);
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, id]);
  }
});
after(async () => { if (pool) await pool.end(); });
beforeEach(async () => {
  sent = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    sent.push(String(init?.body || ''));
    return new Response(JSON.stringify({ id: 'p1', sid: 'SM1' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  for (const table of ['outbound_message_log', 'attendance', 'checkins', 'bookings', 'class_sessions', 'class_closures', 'class_templates', 'session_credit_ledger', 'staff_users']) {
    await pool.query(`delete from ${table}`);
  }
});
afterEach(() => { globalThis.fetch = realFetch; });

test('canceling a class is saved, frees the seats, gives the credit back, and tells no one by itself', async () => {
  const id = String((await sessionOn(await makeClass())).id);
  await book(id, ANA, BEN);
  assert.equal(await used(), 2);
  const res = await api('POST', `/v1/schedule/sessions/${id}/cancel`, { reason: 'Weather' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual([res.json.persisted, res.json.people], [true, 2]);
  assert.equal(await used(), 0);
  assert.equal(sent.length, 0);
  const seen = await api('GET', `/v1/family/schedule?from=${DAY}&to=${DAY}`, undefined, PARENT);
  assert.equal(seen.json.sessions.length, 0);
  assert.deepEqual(seen.json.canceled.map((row: any) => [row.title, row.reason]), [['Kids', 'Weather']]);
  const again = await api('POST', `/v1/schedule/sessions/${id}/cancel`, { reason: 'Weather' });
  assert.equal(again.json.people, 0);
  assert.equal(await used(), 0, 'a second press returns nothing twice');
  assert.equal((await api('POST', '/v1/bookings', { sessionId: id, memberIds: [ANA] })).status, 409, 'no one can book it');
});

test('restoring a class puts people back, and names anyone whose month ran out', async () => {
  const kids = await makeClass();
  const [first, second, third] = await Promise.all([plus(3), plus(4), plus(5)].map(day => sessionOn(kids, day)));
  await book(first.id, ANA, BEN);
  await api('POST', `/v1/schedule/sessions/${first.id}/cancel`, { reason: 'Holiday' });
  await book(second.id, ANA);
  await book(third.id, ANA);
  const back = await api('POST', `/v1/schedule/sessions/${first.id}/restore`);
  assert.equal(back.json.rebooked, 1, JSON.stringify(back.json));
  assert.deepEqual(back.json.notRebooked, ['Ana Test']);
  assert.equal((await one(`select status from class_sessions where id = $1`, [first.id])).status, 'scheduled');
  assert.equal(await used(), 3);
});

test('a class with students checked in, or already over, cannot be canceled', async () => {
  const id = String((await sessionOn(await makeClass())).id);
  await pool.query(`insert into attendance (session_id, member_id, location_id, attended_on, status, source) values ($1, $2, 'waunakee', $3, 'present', 'staff')`, [id, ANA, DAY]);
  assert.equal((await api('POST', `/v1/schedule/sessions/${id}/cancel`, {})).json.error.code, 'has_checkins');
  await pool.query(`update class_sessions set starts_at = now() - interval '2 hours', ends_at = now() - interval '1 hour' where id = $1`, [id]);
  assert.equal((await api('POST', `/v1/schedule/sessions/${id}/cancel`, {})).json.error.code, 'class_over');
});

test('another school and families cannot change a class', async () => {
  const id = String((await sessionOn(await makeClass())).id);
  const verona = token({ locationIds: ['verona'] });
  assert.equal((await api('POST', `/v1/schedule/sessions/${id}/cancel`, {}, verona)).status, 404);
  assert.equal((await api('PATCH', `/v1/schedule/sessions/${id}`, { capacity: 1 }, verona)).status, 404);
  assert.equal((await api('POST', '/v1/schedule/close-day', { locationId: 'waunakee', on: DAY }, verona)).status, 404);
  assert.equal((await api('POST', `/v1/schedule/sessions/${id}/cancel`, {}, PARENT)).status, 403);
  assert.equal((await one(`select status from class_sessions where id = $1`, [id])).status, 'scheduled');
});

test('closing a day cancels every class at that school only, and opening it brings them back', async () => {
  const kids = await makeClass();
  const teens = await makeClass({ title: 'Teens', startLocal: '18:00' });
  const away = await makeClass({ locationId: 'verona' });
  const id = String((await sessionOn(kids)).id);
  await book(id, ANA);
  const closed = await api('POST', '/v1/schedule/close-day', { locationId: 'waunakee', on: DAY, reason: 'Holiday break' });
  assert.equal(closed.json.sessions.length, 2, JSON.stringify(closed.json));
  assert.equal(closed.json.people, 1);
  await api('POST', '/v1/schedule/close-day', { locationId: 'waunakee', on: DAY, reason: 'Holiday break' });
  assert.equal((await one(`select count(*)::int as n from class_closures`)).n, 1);
  assert.equal((await sessionOn(teens)).status, 'cancelled');
  assert.equal((await sessionOn(away)).status, 'scheduled');
  // A class added to a closed day stays closed until the day is opened.
  const late = await makeClass({ title: 'Adults', startLocal: '19:00' });
  assert.deepEqual([(await sessionOn(late)).status, (await sessionOn(late)).cancel_reason], ['cancelled', 'Holiday break']);
  assert.deepEqual((await api('GET', '/v1/schedule/closures')).json.closures, [{ locationId: 'waunakee', on: DAY, reason: 'Holiday break' }]);
  const opened = await api('POST', '/v1/schedule/open-day', { locationId: 'waunakee', on: DAY });
  assert.deepEqual([opened.json.restored, opened.json.rebooked], [3, 1]);
  assert.equal((await one(`select status from bookings where session_id = $1`, [id])).status, 'booked');
  assert.equal(await used(), 1);
});

test('a class canceled on its own stays canceled when the closed day opens', async () => {
  const kids = await makeClass();
  const id = String((await sessionOn(kids)).id);
  await api('POST', `/v1/schedule/sessions/${id}/cancel`, { reason: 'Weather' });
  await api('POST', '/v1/schedule/close-day', { locationId: 'waunakee', on: DAY });
  await api('POST', '/v1/schedule/open-day', { locationId: 'waunakee', on: DAY });
  assert.equal((await sessionOn(kids)).status, 'cancelled');
});

test('one day can change without touching the other days, and spots never drop below bookings', async () => {
  const kids = await makeClass();
  const id = String((await sessionOn(kids)).id);
  await book(id, ANA, BEN);
  assert.equal((await api('PATCH', `/v1/schedule/sessions/${id}`, { capacity: 1 })).json.error.code, 'below_booked');
  const res = await api('PATCH', `/v1/schedule/sessions/${id}`, { startLocal: '18:15', durationMin: 30, substitute: 'Jo Cover' });
  assert.equal(res.json.persisted, true, JSON.stringify(res.json));
  const day = await sessionOn(kids);
  assert.deepEqual([day.at, day.substitute_instructor, day.detached], ['18:15', 'Jo Cover', true]);
  assert.equal((await sessionOn(kids, plus(4))).at, '17:00');
  const seen = await api('GET', `/v1/family/schedule?from=${DAY}&to=${DAY}`, undefined, PARENT);
  assert.equal(seen.json.sessions[0].instructor, 'Jo Cover');
  // An "every class from now on" change leaves that day alone.
  await api('PATCH', `/v1/schedule/templates/${kids}`, { ...template({ startLocal: '16:00' }), applyTo: 'future', from: today }, OWNER);
  assert.equal((await sessionOn(kids)).at, '18:15');
  assert.equal((await sessionOn(kids, plus(4))).at, '16:00');
});

test('a change to all future classes starts on the chosen day, drops days it no longer runs, and brings them back', async () => {
  const kids = await makeClass();
  const from = plus(4);
  const gone = dow(plus(5));
  const booked = String((await sessionOn(kids, plus(5))).id);
  await book(booked, ANA);
  const days = [0, 1, 2, 3, 4, 5, 6].filter(day => day !== gone);
  const change = (weekdays: number[]) => api('PATCH', `/v1/schedule/templates/${kids}`, { ...template({ weekdays, startLocal: '16:30', instructors: ['Jo Cover'], capacity: 12 }), applyTo: 'future', from }, OWNER);
  const res = await change(days);
  assert.equal(res.json.sessions.canceled, 1, JSON.stringify(res.json));
  assert.equal(res.json.sessions.people, 1);
  assert.equal((await sessionOn(kids, plus(3))).at, '17:00', 'before the chosen day');
  assert.deepEqual([(await sessionOn(kids, from)).at, (await sessionOn(kids, from)).capacity], ['16:30', 12]);
  assert.equal((await sessionOn(kids, plus(5))).status, 'cancelled');
  assert.equal(await used(), 0);
  await change([0, 1, 2, 3, 4, 5, 6]);
  assert.equal((await sessionOn(kids, plus(5))).status, 'scheduled');
  assert.equal((await one(`select status from bookings where session_id = $1`, [booked])).status, 'booked');
  const listed = await api('GET', `/v1/schedule/sessions?from=${from}&through=${from}`);
  assert.equal(listed.json.sessions[0].instructor, 'Jo Cover');
});

test('staff are told who still expects the old time, and which days were left alone', async () => {
  const kids = await makeClass();
  const day = async (n: number) => String((await sessionOn(kids, plus(n))).id);
  const [third, fourth, fifth, sixth] = [await day(3), await day(4), await day(5), await day(6)];
  await book(third, ANA, BEN);
  await book(fourth, ANA);
  const moved = await api('PATCH', `/v1/schedule/sessions/${fourth}`, { startLocal: '17:30' });
  assert.equal(moved.json.oldTime, 1);
  assert.equal((await api('PATCH', `/v1/schedule/sessions/${fourth}`, { durationMin: 60 })).json.oldTime, 0);
  // Its own spots alone does not stop a day from following the weekly class.
  await api('PATCH', `/v1/schedule/sessions/${fifth}`, { capacity: 8 });
  await api('PATCH', `/v1/schedule/sessions/${sixth}`, { startLocal: '18:15' });
  const gone = dow(plus(6));
  const change = (over: Record<string, unknown>) => api('PATCH', `/v1/schedule/templates/${kids}`, { ...template(over), applyTo: 'future', from: today }, OWNER);
  const later = (await change({ startLocal: '19:30' })).json.sessions;
  assert.equal(later.oldTime, 2, JSON.stringify(later));
  assert.deepEqual(later.leftAlone, [plus(4), plus(6)]);
  assert.deepEqual([(await sessionOn(kids, plus(5))).at, (await sessionOn(kids, plus(5))).capacity], ['19:30', 8]);
  assert.equal((await sessionOn(kids, plus(4))).at, '17:30');
  const fewer = (await change({ startLocal: '19:30', weekdays: [0, 1, 2, 3, 4, 5, 6].filter(d => d !== gone) })).json.sessions;
  assert.deepEqual([fewer.oldTime, fewer.leftAlone], [0, [plus(4)]]);
  assert.equal((await sessionOn(kids, plus(6))).status, 'cancelled', 'a day the class no longer runs is canceled even with its own time');
});

test('copying adds classes at the other school once, with no teacher, and never across brands', async () => {
  await makeClass();
  await makeClass({ title: 'Teens', startLocal: '18:00' });
  const copy = (toLocationId: string, who = OWNER) => api('POST', '/v1/schedule/copy', { fromLocationId: 'waunakee', toLocationId, through: plus(10) }, who);
  const res = await copy('verona');
  assert.deepEqual([res.json.copied, res.json.skipped], [2, 0], JSON.stringify(res.json));
  assert.ok(res.json.sessions > 10);
  assert.equal((await copy('verona')).json.copied, 0);
  assert.equal((await one(`select count(*)::int as n from class_templates where location_id = 'verona' and instructor is null`)).n, 2);
  assert.equal((await copy('goninjaW')).json.error.code, 'other_brand');
  assert.equal((await copy('eastmad', LEAD)).status, 403, 'staff copy only between their own schools');
});

test('the teacher list is the active staff at the schools this person can see', async () => {
  await pool.query(`insert into staff_users (id, email, name, firebase_role, active) values
    ($1, 'casey@example.test', 'Casey Coach', 'staff', true), ($2, 'vera@example.test', 'Vera Verona', 'staff', true), ($3, 'gone@example.test', 'Gone Away', 'staff', false)`, [uuid(201), uuid(202), uuid(203)]);
  await pool.query(`insert into staff_location_grants (staff_id, location_id) values ($1, 'waunakee'), ($2, 'verona')`, [uuid(201), uuid(202)]);
  assert.deepEqual((await api('GET', '/v1/schedule/staff')).json.staff.map((row: any) => row.name), ['Casey Coach']);
  await pool.query(`delete from staff_location_grants`);
});

test('families are told only when staff ask, once each', async () => {
  const id = String((await sessionOn(await makeClass())).id);
  await book(id, ANA);
  const on = { EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_API_KEY: 'test' } as never;
  assert.equal((await api('POST', `/v1/schedule/sessions/${id}/notify`, {}, LEAD, on)).json.error.code, 'not_canceled');
  await api('POST', `/v1/schedule/sessions/${id}/cancel`, { reason: 'Weather' }, LEAD, on);
  assert.equal(sent.length, 0);
  const told = await api('POST', `/v1/schedule/sessions/${id}/notify`, {}, LEAD, on);
  assert.deepEqual([told.json.reached, told.json.notReached], [1, 0], JSON.stringify(told.json));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Kids on .* at 5:00 PM is canceled/);
  await api('POST', `/v1/schedule/sessions/${id}/notify`, {}, LEAD, on);
  assert.equal(sent.length, 1);
  const back = await api('POST', `/v1/schedule/sessions/${id}/restore`);
  assert.deepEqual(back.json.told, [{ memberId: ANA, name: 'Ana Test' }], 'staff are told who still thinks it is off');
  await api('POST', `/v1/schedule/sessions/${id}/cancel`, { reason: 'Weather' });
  assert.deepEqual((await api('POST', `/v1/schedule/sessions/${id}/restore`)).json.told, [], 'nobody was told the second time');
});

test('canceling one seat gives the credit back, moves the waitlist up, and is refused after check-in or from another school', async () => {
  const kids = await makeClass({ capacity: 1 });
  const id = String((await sessionOn(kids)).id);
  await book(id, ANA);
  await book(id, BEN);
  const seat = await one(`select id from bookings where member_id = $1`, [ANA]);
  assert.equal((await api('POST', `/v1/bookings/${seat.id}/cancel`, {}, token({ locationIds: ['verona'] }))).status, 404);
  assert.equal((await api('POST', `/v1/bookings/${seat.id}/cancel`, {}, token({ role: 'member', platformRole: undefined, locationIds: [], familyIds: [FAMILY], memberId: BEN }))).status, 404, 'a student cancels only their own seat');
  const res = await api('POST', `/v1/bookings/${seat.id}/cancel`, {});
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.ok(res.json.promotedBookingId);
  assert.equal(await used(), 0);
  await pool.query(`insert into attendance (session_id, member_id, location_id, attended_on, status, source) values ($1, $2, 'waunakee', $3, 'present', 'staff')`, [id, BEN, DAY]);
  assert.equal((await api('POST', `/v1/bookings/${res.json.promotedBookingId}/cancel`, {})).json.error.code, 'already_attended');
});

test('a GymDesk import does not open a class on a closed day', async () => {
  const none = { insert: [], update: [], unchanged: 0 };
  await pool.query(`delete from external_ids where value = 'k2'`);
  const made = await one(
    `insert into class_templates (location_id, program, title, weekday, weekdays, start_local, duration_min, capacity)
     values ('waunakee', 'taekwondo', 'Kids', 1, '{0,1,2,3,4,5,6}', '17:00', 45, 20) returning id`,
  );
  await pool.query(`insert into external_ids (entity_type, entity_id, system, value) values ('class', $1, 'gymdesk', 'k2')`, [made.id]);
  const run = async (status = 'scheduled') => {
    const days = [plus(5), plus(6)];
    const row = { key: 'k2', templateKey: 'k2', sessionRef: 'ref2', locationId: 'waunakee', program: 'taekwondo', title: 'Kids', startLocal: '17:00', endLocal: '17:45', capacity: 20, waitlistCapacity: 4, feeMode: 'free', priceCents: 0, signature: 's' };
    const diff = new Proxy({
      sessions: { ...none, insert: days.map(day => ({ ...row, occurrenceOn: day, status })) },
      bookings: { ...none, insert: days.map((day, i) => ({ ref: String(i + 5).repeat(64), locationId: 'waunakee', sessionRef: 'ref2', occurrenceOn: day, startLocal: '17:00', kind: 'member', memberId: ANA, leadId: null, status: 'booked', bookedAt: today + ' 09:00:00', recurrenceGroup: null, signature: 's' })) },
    } as Record<string, unknown>, { get: (target, key: string) => target[key] || none }) as unknown as RegistrationDiff;
    const plan = new Proxy({ batch: 'test' } as Record<string, unknown>, { get: (target, key: string) => target[key] || [] }) as unknown as RegistrationPlan;
    for (const statement of statementsFor(plan, diff)) await pool.query(statement.sql, statement.params);
  };
  await api('POST', '/v1/schedule/close-day', { locationId: 'waunakee', on: plus(5), reason: 'Holiday break' });
  await run();
  await run();
  const shut = await sessionOn(made.id, plus(5));
  assert.deepEqual([shut.status, shut.cancel_reason, Boolean(shut.desk_edited_at)], ['cancelled', 'Holiday break', true]);
  assert.equal((await sessionOn(made.id, plus(6))).status, 'scheduled', 'the day after is open');
  assert.equal((await api('POST', '/v1/bookings', { sessionId: shut.id, memberIds: [BEN] })).status, 409);
  assert.equal((await one(`select status from bookings where session_id = $1`, [shut.id])).status, 'cancelled');
  const opened = await api('POST', '/v1/schedule/open-day', { locationId: 'waunakee', on: plus(5) });
  assert.deepEqual([opened.json.restored, opened.json.rebooked], [1, 1], JSON.stringify(opened.json));
  await run();
  assert.equal((await sessionOn(made.id, plus(5))).status, 'scheduled');
  // Classes GymDesk already sent as canceled stay canceled when the day opens, and one it puts back stays closed.
  await pool.query(`delete from bookings`);
  await pool.query(`delete from class_sessions`);
  await run('cancelled');
  await api('POST', '/v1/schedule/close-day', { locationId: 'waunakee', on: plus(5), reason: 'Holiday break' });
  await run();
  assert.deepEqual([(await sessionOn(made.id, plus(5))).status, (await sessionOn(made.id, plus(6))).status], ['cancelled', 'scheduled']);
});

test('a GymDesk import does not undo what staff changed here', async () => {
  const none = { insert: [], update: [], unchanged: 0 };
  const row = { key: 'k1', locationId: 'waunakee', program: 'taekwondo', title: 'Kids', startLocal: '17:00', capacity: 20, waitlistCapacity: 4, feeMode: 'free', priceCents: 0, signature: 's' };
  const run = async (capacity: number) => {
    const days = [plus(1), plus(2), plus(3), plus(4)];
    const diff = new Proxy({
      templates: { ...none, update: [{ ...row, capacity, weekday: 1, durationMin: 45, instructor: 'Import Name', startsOn: today, endsOn: plus(60), active: true }] },
      sessions: { ...none, update: days.map(day => ({ ...row, capacity, templateKey: 'k1', sessionRef: 'ref1', occurrenceOn: day, endLocal: '17:45', status: 'scheduled' })) },
      bookings: { ...none, update: days.map((day, i) => ({ ref: String(i).repeat(64), locationId: 'waunakee', sessionRef: 'ref1', occurrenceOn: day, startLocal: '17:00', kind: 'member', memberId: ANA, leadId: null, status: 'booked', bookedAt: today + ' 09:00:00', recurrenceGroup: null, signature: 's' })) },
    } as Record<string, unknown>, { get: (target, key: string) => target[key] || none }) as unknown as RegistrationDiff;
    const plan = new Proxy({ batch: 'test' } as Record<string, unknown>, { get: (target, key: string) => target[key] || [] }) as unknown as RegistrationPlan;
    for (const statement of statementsFor(plan, diff)) await pool.query(statement.sql, statement.params);
  };
  const made = await one(
    `insert into class_templates (location_id, program, title, weekday, weekdays, start_local, duration_min, capacity, instructor)
     values ('waunakee', 'taekwondo', 'Kids', 1, '{0,1,2,3,4,5,6}', '17:00', 45, 20, 'Import Name') returning id`,
  );
  await pool.query(`delete from external_ids where value = 'k1'`);
  await pool.query(`insert into external_ids (entity_type, entity_id, system, value) values ('class', $1, 'gymdesk', 'k1')`, [made.id]);
  await api('POST', `/v1/schedule/templates/${made.id}/publish`, { from: plus(1), through: plus(2) }, OWNER);
  await run(20);
  assert.equal((await one(`select count(*)::int as n from class_sessions where template_id = $1`, [made.id])).n, 4, 'classes added here are matched, not doubled');
  assert.equal((await one(`select count(*)::int as n from bookings where status = 'booked'`)).n, 4);

  const [canceled, moved] = [await sessionOn(made.id, plus(1)), await sessionOn(made.id, plus(2))];
  await api('POST', `/v1/schedule/sessions/${canceled.id}/cancel`, { reason: 'Weather' });
  await api('PATCH', `/v1/schedule/sessions/${moved.id}`, { startLocal: '18:30', substitute: 'Jo Cover' });
  await run(25);
  assert.equal((await one(`select count(*)::int as n from class_sessions where template_id = $1`, [made.id])).n, 4);
  assert.deepEqual([(await sessionOn(made.id, plus(1))).status, (await sessionOn(made.id, plus(1))).cancel_reason], ['cancelled', 'Weather']);
  assert.deepEqual([(await sessionOn(made.id, plus(2))).at, (await sessionOn(made.id, plus(2))).substitute_instructor], ['18:30', 'Jo Cover']);
  assert.equal((await sessionOn(made.id, plus(3))).capacity, 25, 'classes nobody changed here still follow the import');
  assert.equal((await one(`select status from bookings where session_id = $1`, [canceled.id])).status, 'cancelled');
  assert.equal((await one(`select status from bookings where session_id = $1`, [moved.id])).status, 'booked');

  await api('PATCH', `/v1/schedule/templates/${made.id}`, { ...template({ title: 'Kids A' }), applyTo: 'future', from: today }, OWNER);
  await run(30);
  assert.deepEqual([(await sessionOn(made.id, plus(3))).title, (await sessionOn(made.id, plus(3))).capacity], ['Kids A', 20]);
  assert.equal((await one(`select instructor from class_templates where id = $1`, [made.id])).instructor, 'Casey Coach');
});

test('a login without the messages switch cannot email or text a class', async () => {
  const id = String((await sessionOn(await makeClass())).id);
  await book(id, ANA);
  const on = { EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_API_KEY: 'test' } as never;
  const actor = { role: 'staff', platformRole: 'coach', email: 'coach@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false } as any;
  const notify = (messaging: boolean) => handleClassSession({
    method: 'POST', parts: ['v1', 'schedule', 'sessions', id, 'notify'], actor: { ...actor, access: { ...presetAccess('instructor'), messaging } }, pool: pool as any, env: env(on) as any, search: new URLSearchParams(), body: {},
  });
  await api('POST', `/v1/schedule/sessions/${id}/cancel`, { reason: 'Weather' });
  await assert.rejects(notify(false), (err: any) => err.status === 403);
  assert.equal(sent.length, 0);
  assert.equal((await notify(true)).status, 200);
  assert.equal(sent.length, 1);
});
