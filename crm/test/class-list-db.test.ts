/**
 * GET /v1/desk/class-list/:id against a blank database: what a class list says about each child, who may
 * read what, and that a class of 25 costs as many queries as a class of one. Invented people.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { migrate } from '../src/migrate.ts';
import { presetAccess } from '../src/staff-access.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_class_list';
const SECRET = 'test-only-secret';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAMILY, GUARDIAN, PLAN, LEAD, PROFILE] = [901, 902, 903, 904, 905].map(uuid);
const TODAY = chicagoToday();
const plus = (day: string, n: number) => new Date(Date.parse(day + 'T12:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const realFetch = globalThis.fetch;
let pool: pg.Pool;
let asked: string[] = [];

const env = { AUTHORIZENET_MODE: 'sandbox', CHECKIN_ENABLED: '1', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' } as unknown as CrmWorkerEnv;
const token = (over: Record<string, unknown>) => signToken({
  role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, access: presetAccess('front_desk'), ...over,
} as never, SECRET);
const DESK = token({});
const COACH = token({ platformRole: 'coach', email: 'coach@example.test', access: presetAccess('instructor') });

async function list(session: string, who = DESK, query = '') {
  const counting = new Proxy(pool, { get: (target, key) => {
    const value = (target as any)[key];
    if (key !== 'query') return typeof value === 'function' ? value.bind(target) : value;
    return (...args: unknown[]) => { asked.push(String((args[0] as any)?.text ?? args[0])); return value.apply(target, args); };
  } });
  asked = [];
  const res = await handleWorkerRequest(new Request(`https://crm.test/v1/desk/class-list/${session}${query}`, { headers: { authorization: 'Bearer ' + who } }), env, undefined, { pool: counting });
  return { status: res.status, body: await res.json() as any };
}
const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];

async function makeClass(over: { minutes?: number; school?: string } = {}) {
  const at = new Date(Date.now() + (over.minutes ?? 5) * 60_000);
  return String((await one(`insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status, program) values ($1, 'Kids', $2, $3, 30, 'scheduled', 'taekwondo') returning id`,
    [over.school || 'waunakee', at, new Date(at.getTime() + 45 * 60_000)])).id);
}
async function child(n: number, over: Record<string, unknown> = {}) {
  const row = { id: uuid(n), first_name: 'Child', last_name: String(n).padStart(2, '0'), family_id: FAMILY, location_id: 'waunakee', ...over } as Record<string, unknown>;
  const keys = Object.keys(row);
  await pool.query(`insert into members (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')})`, keys.map(key => row[key]));
  return uuid(n);
}
const book = (session: string, member: string, status = 'booked') => pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, $3)`, [session, member, status]);
const came = (member: string, on: string, school = 'waunakee') => pool.query(`insert into checkins (member_id, location_id, checkin_on, dedupe_key) values ($1, $2, $3, $4)`, [member, school, on, member + on]);
const of = (body: any, last: string) => body.roster.find((row: any) => row.lastName === last);

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1)`, [FAMILY]);
  await pool.query(`insert into guardians (id, email, first_name, phone) values ($1, 'parent@example.test', 'Pat', '6085550101')`, [GUARDIAN]);
  await pool.query(`insert into guardian_families (guardian_id, family_id, role) values ($1, $2, 'payer')`, [GUARDIAN, FAMILY]);
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, 'waunakee', 'Kids', 'taekwondo', 4000, 'monthly')`, [PLAN]);
  await pool.query(`insert into leads (id, location_id, guardian_name, child_name, child_age, phone, pipeline_status) values ($1, 'waunakee', 'Robin Lee', 'Sky', '6', '6085550102', 'trial_booked')`, [LEAD]);
  globalThis.fetch = (async () => { throw new Error('nothing may be sent'); }) as typeof fetch;
});
after(async () => { globalThis.fetch = realFetch; if (pool) await pool.end(); });
beforeEach(async () => {
  for (const table of ['attendance', 'checkins', 'bookings', 'class_sessions', 'class_templates', 'member_notes', 'member_rank_events', 'holds', 'membership_members', 'memberships', 'payment_profiles', 'members']) await pool.query(`delete from ${table}`);
  await pool.query(`update locations set auto_checkin_on = false, auto_checkin_from = null`);
});

test('a class of 25 takes three queries, the same as a class of one', async () => {
  const small = await makeClass();
  const big = await makeClass();
  for (let n = 1; n <= 25; n += 1) {
    await child(n, { birth_date: '2017-05-04', rank_label: 'Orange Belt' });
    await came(uuid(n), plus(TODAY, -3));
    await book(big, uuid(n));
  }
  await book(small, uuid(1));
  assert.equal((await list(small)).body.roster.length, 1);
  assert.equal(asked.length, 3, asked.join('\n---\n'));
  const { body } = await list(big);
  assert.equal(body.roster.length, 25);
  assert.ok(asked.length <= 3, `${asked.length} queries`);
  assert.deepEqual([body.roster[0].belt, body.roster[0].status, body.roster[0].inThisClass], ['Orange Belt', 'booked', false]);
  assert.match(body.roster[0].age, /^\d+$/);
});

test('medical, birthday, first class, away, hold and a pinned note are each on the right child', async () => {
  const id = await makeClass();
  const born = (inDays: number) => String(Number(TODAY.slice(0, 4)) - 9) + plus(TODAY, inDays).slice(4);
  await child(1, { medical_notes: 'Peanuts. Pen is in the bag.' });
  await child(2, { medical_notes: 'None', birth_date: born(0) });
  await child(3);
  await child(4);
  await child(5, { status: 'hold' });
  await child(6);
  for (const n of [1, 2, 5, 6]) await came(uuid(n), plus(TODAY, -2));
  await came(uuid(4), plus(TODAY, -21));
  await pool.query(`insert into member_notes (member_id, body, pinned) values ($1, 'Ask about the new uniform.', true), ($1, 'An older note.', false)`, [uuid(6)]);
  for (let n = 1; n <= 6; n += 1) await book(id, uuid(n));
  const { body } = await list(id, COACH);
  assert.deepEqual([of(body, '01').marks.medical, of(body, '02').marks.medical], ['Peanuts. Pen is in the bag.', ''], 'an instructor sees it, and "None" is no note');
  assert.deepEqual([of(body, '02').marks.birthdayToday, of(body, '02').marks.birthday, of(body, '01').marks.birthday], [true, 'Turns 9 today.', '']);
  assert.deepEqual(body.roster.filter((row: any) => row.marks.firstClass).map((row: any) => row.lastName), ['03']);
  assert.deepEqual(body.roster.filter((row: any) => row.marks.awayDays).map((row: any) => [row.lastName, row.marks.awayDays]), [['04', 21]]);
  assert.deepEqual(body.roster.filter((row: any) => row.marks.onHold).map((row: any) => row.lastName), ['05']);
  assert.equal(of(body, '06').marks.note, 'Ask about the new uniform.');
});

test('a class from three weeks ago says what was true that day, and one next week what is true then', async () => {
  const then = plus(TODAY, -21);
  const id = await makeClass({ minutes: -21 * 1440 });
  const next = await makeClass({ minutes: 7 * 1440 });
  const born = String(Number(TODAY.slice(0, 4)) - 9) + TODAY.slice(4);
  await child(1, { birth_date: born });
  await child(2);
  await child(3, { status: 'hold' });
  await child(4, { status: 'hold', hold_resume_on: plus(TODAY, 5) });
  await came(uuid(1), plus(then, -2)); await came(uuid(1), plus(TODAY, -4));
  await came(uuid(2), plus(then, -16)); await came(uuid(2), plus(TODAY, -15));
  for (const n of [3, 4]) await came(uuid(n), plus(then, -2));
  for (const session of [id, next]) for (const n of [1, 2, 3, 4]) await book(session, uuid(n));
  const marks = async (session: string) => (await list(session)).body.roster.map((row: any) => [row.lastName, row.marks.awayDays, row.marks.birthdayToday, row.marks.birthday, row.marks.onHold]);
  assert.deepEqual(await marks(id), [['01', 0, false, '', false], ['02', 16, false, '', false], ['03', 0, false, '', false], ['04', 0, false, '', false]]);
  assert.deepEqual(await marks(next), [['01', 0, false, 'Turns 9 today.', false], ['02', 15, false, '', false], ['03', 0, false, '', true], ['04', 0, false, '', false]]);
});

test('Go Ninja has no away and no hold', async () => {
  const id = await makeClass({ school: 'goninjaW' });
  await child(1, { location_id: 'goninjaW', status: 'hold' });
  await child(2, { location_id: 'goninjaW' });
  for (const n of [1, 2]) { await came(uuid(n), plus(TODAY, -40), 'goninjaW'); await book(id, uuid(n)); }
  const { body } = await list(id, token({ locationIds: ['goninjaW'] }));
  assert.deepEqual(body.roster.map((row: any) => [row.marks.awayDays, row.marks.onHold]), [[0, false], [0, false]]);
});

test('a login without billing gets no cardProblem field at all', async () => {
  const id = await makeClass();
  await child(1);
  await book(id, uuid(1));
  await pool.query(`insert into memberships (id, family_id, plan_id, location_id, status, started_on, anchor_on) values ($1, $2, $3, 'waunakee', 'active', '2026-01-01', '2026-01-01')`, [uuid(801), FAMILY, PLAN]);
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [uuid(801), uuid(1)]);
  await pool.query(`insert into payment_profiles (id, location_id, family_id, customer_profile_id, payment_profile_id, exp_month, exp_year, link_status) values ($1, 'waunakee', $2, 'c1', 'p1', 1, 2024, 'confirmed')`, [PROFILE, FAMILY]);
  assert.equal((await list(id, DESK, '?cards=1')).body.roster[0].cardProblem, 'Card expired');
  assert.ok(!('cardProblem' in (await list(id)).body.roster[0]), 'the refresh does not ask for it again');
  const coach = await list(id, COACH, '?cards=1');
  assert.ok(!JSON.stringify(coach.body).includes('cardProblem'));
});

test('another school’s class is not there, and neither is a class nobody has', async () => {
  const id = await makeClass({ school: 'verona' });
  assert.equal((await list(id)).status, 404);
  assert.equal((await list(uuid(999))).status, 404);
  assert.equal((await list(id, token({ role: 'guardian', platformRole: undefined, access: undefined, locationIds: [], familyIds: [FAMILY] }))).status, 403);
});

test('a first-class child brings the parent’s name, and the phone only for a login that works the desk', async () => {
  const id = await makeClass();
  await pool.query(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, 'booked')`, [id, LEAD]);
  const [row] = (await list(id)).body.roster;
  assert.deepEqual([row.kind, row.firstName, row.age, row.parent, row.phone, row.leadId, row.marks.firstClass, row.memberId], ['lead', 'Sky', '6', 'Robin Lee', '6085550102', LEAD, true, '']);
  const seen = (await list(id, COACH)).body.roster[0];
  assert.equal(seen.parent, 'Robin Lee');
  assert.ok(!('phone' in seen));
});

test('a child in a free first class: Here, Did not come and Undo from the list, on both lists', async () => {
  const id = await makeClass({ minutes: -10 });
  const startsAt = (await list(id)).body.startsAt;
  await pool.query(`update leads set note = 'Shy at first. Call 608-555-0199.' where id = $1`, [LEAD]);
  await child(1);
  await book(id, uuid(1));
  const booking = String((await one(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, 'booked') returning id`, [id, LEAD])).id);
  const read = async (path: string, who = DESK) => (await (await handleWorkerRequest(new Request(`https://crm.test${path}`, { headers: { authorization: 'Bearer ' + who } }), env, undefined, { pool })).json() as any).roster.find((row: any) => row.id === booking);
  const press = async (how: string, who = DESK) => (await handleWorkerRequest(new Request(`https://crm.test/v1/first-classes/${booking}/${how}`, { method: 'POST', headers: { authorization: 'Bearer ' + who, 'content-type': 'application/json' }, body: JSON.stringify({ startsAt }) }), env, undefined, { pool })).status;
  const seen = async () => Promise.all([`/v1/desk/class-list/${id}`, `/v1/schedule/sessions/${id}/roster`].map(async path => { const row = await read(path); return [row.leadId, row.mark, row.status, row.inThisClass, row.waiver, row.enrolled, row.canceled, row.startsAt === startsAt]; }));
  const both = (mark: string, status: string, here: boolean) => Array(2).fill([LEAD, mark, status, here, false, false, false, true]);
  assert.deepEqual(await seen(), both('', 'booked', false));
  assert.equal(await press('here', COACH), 200, 'an instructor may say who came');
  assert.deepEqual(await seen(), both('here', 'booked', true));
  assert.equal(await press('undo'), 200);
  assert.deepEqual(await seen(), both('', 'booked', false));
  assert.equal(await press('absent'), 200);
  assert.deepEqual(await seen(), both('absent', 'no_show', false));
  assert.equal(await press('undo'), 200);
  assert.deepEqual(await seen(), both('', 'booked', false));
  assert.equal((await one(`select count(*)::int as n from checkins`)).n, 0, 'a child who is not a student yet has no check-in');
  assert.equal((await read(`/v1/desk/class-list/${id}`)).note, 'Shy at first. Call 608-555-0199.');
  assert.doesNotMatch((await read(`/v1/desk/class-list/${id}`, COACH)).note, /0199/);
  await pool.query(`update leads set note = null, pipeline_status = 'trial_booked' where id = $1`, [LEAD]);
});

test('a trial at Go Ninja is only a name on the list: families do not book those online', async () => {
  const id = await makeClass({ school: 'goninjaW' });
  await pool.query(`insert into leads (id, location_id, guardian_name, child_name) values ($1, 'goninjaW', 'Pat Example', 'Nim') on conflict do nothing`, [uuid(777)]);
  await pool.query(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, 'booked')`, [id, uuid(777)]);
  const [row] = (await list(id, token({ locationIds: ['goninjaW'] }))).body.roster;
  assert.equal(row.firstName, 'Nim');
  assert.ok(!('mark' in row) && !('startsAt' in row));
});

test('the list knows when the system checks the class in, and who said "Did not come"', async () => {
  const id = await makeClass({ minutes: -10 });
  // Keep the class on today's Chicago date even in the first minutes after midnight.
  await pool.query(
    `update class_sessions
        set starts_at = greatest(($1::date)::timestamp at time zone 'America/Chicago', now() - interval '10 minutes'),
            ends_at = now() + interval '35 minutes'
      where id = $2`,
    [TODAY, id],
  );
  await child(1); await child(2);
  await book(id, uuid(1), 'no_show'); await book(id, uuid(2), 'waitlist');
  assert.equal((await list(id)).body.autoCheckin, false);
  await pool.query(`update locations set auto_checkin_on = true, auto_checkin_from = $1 where id = 'waunakee'`, [plus(TODAY, 1)]);
  assert.equal((await list(id)).body.autoCheckin, false, 'not before its first day');
  await pool.query(`update locations set auto_checkin_from = $1 where id = 'waunakee'`, [TODAY]);
  const { body } = await list(id);
  assert.deepEqual([body.autoCheckin, body.canMark, of(body, '01').status, of(body, '02').status], [true, true, 'no_show', 'waitlist']);
});
