/** Go Ninja classes are sold by the session: no family hold there. Invented families, no network. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import { willNotCheckIn } from '../src/auto-checkin-ahead.ts';
import { runAutoCheckins } from '../src/auto-checkin.ts';
import { bookClassSeat } from '../src/booking-capacity.ts';
import { chicagoToday } from '../src/dates.ts';
import { recordCheckin } from '../src/door-checkin.ts';
import { membershipFrozenOn } from '../src/hold-gate.ts';
import { addDays } from '../src/hold-proration.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';

let world: World;
before(async () => { world = await makeWorld('go_ninja_families_test'); });
after(async () => { await world.pool.end(); });

const today = chicagoToday();
const day = (n: number) => addDays(today, n);

beforeEach(async () => {
  await world.reset();
  await world.pool.query(`delete from school_settings`);
  // The switch is on everywhere, Go Ninja too, as if somebody had saved it past the settings screen.
  for (const school of ['waunakee', 'eastmad', 'goninjaW', 'goninjaV']) {
    await world.pool.query(`insert into school_settings (location_id, section, saved) values ($1, 'memberships', $2::jsonb)`,
      [school, JSON.stringify({ familyHolds: true, familyEmail: school + '@example.test' })]);
    await world.startOn(school, day(-10));
  }
  world.at(today);
});

const login = async (kid: Kid) => world.login({
  canFinance: false, platformRole: 'family', role: 'guardian', familyIds: [kid.family],
  email: (await world.one(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 limit 1`, [kid.family])).email,
});
const ask = (who: string, method: string, path: string, body: Record<string, unknown> = {}) => world.call(who, method, path, body) as Promise<{ status: number; body: any }>;
const code = (res: { status: number; body: any }) => [res.status, res.body?.error?.code];
const membership = (id: string) => world.one(`select status::text as status, ends_on::text as ends, next_bill_on::text as next from memberships where id = $1`, [id]);
const person = async (kid: Kid) => (await world.one(`select status::text as status from members where id = $1`, [kid.member])).status;
/** The same student gets a second membership, at Go Ninja. */
async function both(home: 'waunakee' | 'goninjaW' = 'waunakee') {
  const kid = await world.kid({ name: 'Ana', dueOn: day(40) });
  const ninja = await world.kid({ name: 'Extra', location: 'goninjaW', family: kid.family, dueOn: day(12), cents: 5000 });
  await world.pool.query(`update membership_members set member_id = $1 where membership_id = $2`, [kid.member, ninja.membership]);
  await world.pool.query(`delete from members where id = $1`, [ninja.member]);
  await world.pool.query(`update members set location_id = $2 where id = $1`, [kid.member, home]);
  return { kid, ninja: ninja.membership };
}
const session = async (school: string, on: string) => (await world.one(
  `insert into class_sessions (location_id, title, starts_at, ends_at, capacity) values ($1, 'Class', ($2::text || ' 17:00')::timestamp at time zone 'America/Chicago', ($2::text || ' 17:45')::timestamp at time zone 'America/Chicago', 20) returning id::text as id`, [school, on])).id as string;
const book = async (kid: Kid, school: string, on: string) => {
  const id = await session(school, on);
  await world.pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`, [id, kid.member]);
  return id;
};
const seats = async (kid: Kid) => (await world.rows(`select s.location_id, b.status::text as status from bookings b join class_sessions s on s.id = b.session_id where b.member_id = $1 order by s.location_id`, [kid.member])).map(row => `${row.location_id} ${row.status}`);
test('a family only at Go Ninja is shown nothing, and asking anyway is refused, whatever is saved', async () => {
  for (const school of ['goninjaW', 'goninjaV']) {
    const kid = await world.kid({ location: school, dueOn: day(20), name: 'Ana' });
    const who = await login(kid);
    const page = await ask(who, 'GET', '/v1/me/holds');
    assert.deepEqual([page.status, page.body.students, page.body.schools], [200, [], []]);
    for (const path of ['/v1/me/holds/preview', '/v1/me/holds']) {
      const res = await ask(who, 'POST', path, { memberId: kid.member, startOn: day(20), length: 'month' });
      assert.deepEqual(code(res), [409, 'go_ninja'], path);
      assert.match(res.body.error.message, /sold by the session/);
    }
    assert.deepEqual([(await membership(kid.membership)).status, await person(kid)], ['active', 'active']);
  }
  assert.equal((await world.one(`select count(*)::int as n from holds`)).n, 0);
});

test('one child in each program: the LVLUP child has a hold, the Go Ninja child is not there', async () => {
  const kid = await world.kid({ name: 'Ana', dueOn: day(40) });
  const ninja = await world.kid({ name: 'Ben', location: 'goninjaV', family: kid.family, dueOn: day(12) });
  const who = await login(kid);
  const { students, schools } = (await ask(who, 'GET', '/v1/me/holds')).body;
  assert.deepEqual([students.map((row: any) => row.firstName), schools.map((row: any) => row.id)], [['Ana'], ['waunakee']]);
  assert.deepEqual(code(await ask(who, 'POST', '/v1/me/holds', { memberId: ninja.member, startOn: day(20), length: 'month' })), [409, 'go_ninja']);
  assert.equal((await ask(who, 'POST', '/v1/me/holds', { memberId: kid.member, startOn: day(20), length: 'month' })).status, 201);
  const held = (await world.rows(`select membership_id::text as id from holds`)).map(row => row.id);
  assert.deepEqual(held, [kid.membership]);
});

test('one student in both programs, a hold: LVLUP stops and Go Ninja goes on, whichever school is their own', async () => {
  for (const home of ['waunakee', 'goninjaW'] as const) {
    const { kid, ninja } = await both(home);
    const who = await login(kid);
    await book(kid, 'waunakee', day(25));
    await book(kid, 'goninjaW', day(26));
    const [student] = (await ask(who, 'GET', '/v1/me/holds')).body.students;
    assert.deepEqual([student.canHold, student.schoolId], [true, 'waunakee']);
    const seen = await ask(who, 'POST', '/v1/me/holds/preview', { memberId: kid.member, startOn: day(20), length: 'month' });
    const words = JSON.stringify(seen.body.preview);
    assert.match(words, /cannot book LVLUP classes/);
    assert.match(words, /Go Ninja classes and payments do not change for Ana/);
    assert.equal(seen.body.preview.effect.classes.count, 1);
    assert.equal((await ask(who, 'POST', '/v1/me/holds', { memberId: kid.member, startOn: day(20), length: 'month' })).status, 201);
    assert.deepEqual((await world.rows(`select membership_id::text as id from holds where membership_id = any($1::uuid[])`, [[kid.membership, ninja]])).map(row => row.id), [kid.membership]);
    assert.deepEqual(await seats(kid), ['goninjaW booked', 'waunakee cancelled']);
    assert.equal((await membershipFrozenOn(world.pool as any, kid.member, day(25), 'waunakee')).frozen, true);
    assert.equal((await membershipFrozenOn(world.pool as any, kid.member, day(25), 'goninjaW')).frozen, false);
    assert.equal((await membershipFrozenOn(world.pool as any, kid.member, day(25))).frozen, true, 'nobody said where, so the hold counts');
  }
});

test('an LVLUP-only student on hold cannot use Go Ninja classes instead, and a staff hold stops both as before', async () => {
  const kid = await world.kid({ name: 'Ana', dueOn: day(40) });
  await ask(await login(kid), 'POST', '/v1/me/holds', { memberId: kid.member, startOn: day(20), length: 'month' });
  assert.equal((await membershipFrozenOn(world.pool as any, kid.member, day(25), 'goninjaW')).frozen, true);
  const two = await both();
  await world.pool.query(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, $2::date, $3::date, 'travel', 'approved')`, [two.kid.membership, day(20), day(40)]);
  assert.equal((await membershipFrozenOn(world.pool as any, two.kid.member, day(25), 'goninjaW')).frozen, true);
});

test('a student in both programs, on an LVLUP hold now, books and checks in at Go Ninja and not at LVLUP', async () => {
  const { kid } = await both('goninjaW');
  assert.equal((await ask(await login(kid), 'POST', '/v1/me/holds', { memberId: kid.member, startOn: day(20), length: 'month' })).status, 201);
  // The hold is running.
  await world.pool.query(`update holds set start_on = $1::date, end_on = $2::date`, [day(-1), day(20)]);
  const admin = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as unknown as Actor;
  const checkin = async (school: string) => {
    try { return (await recordCheckin(world.pool as any, admin, { memberId: kid.member, locationId: school, source: 'staff' }, { CHECKIN_ENABLED: '1' } as any)).status; } catch (err: any) { return err.code; }
  };
  const seat = async (school: string) => {
    try { return (await bookClassSeat(world.pool as any, admin, { sessionId: await session(school, day(3)), memberId: kid.member }, { BOOKING_ENABLED: '1' } as any)).status; } catch (err: any) { return err.code; }
  };
  assert.deepEqual([await checkin('goninjaW'), await seat('goninjaW')], [201, 201]);
  const [door, booked] = [await checkin('waunakee'), await seat('waunakee')];
  assert.ok(door !== 201 && booked !== 201, `${door} ${booked}`);
});

test('the automatic check-in follows the same rule: in at Go Ninja, left out at LVLUP, and the list says so', async () => {
  const { kid } = await both();
  assert.equal((await ask(await login(kid), 'POST', '/v1/me/holds', { memberId: kid.member, startOn: day(20), length: 'month' })).status, 201);
  // Booked again by staff during the hold.
  for (const school of ['waunakee', 'goninjaW']) await book(kid, school, day(5));
  await world.pool.query(`update holds set start_on = $1::date, end_on = $2::date`, [day(-1), day(20)]);
  await world.pool.query(`update locations set auto_checkin_on = true, auto_checkin_from = $1::date where id in ('waunakee', 'goninjaW')`, [today]);
  const list = (await willNotCheckIn(world.pool as any, { role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as unknown as Actor, new URLSearchParams(), {})).body.students;
  assert.deepEqual(list.map(row => [row.locationId, row.reason, row.lastDay]), [['waunakee', 'membership_frozen', day(20)]]);
  await runAutoCheckins(world.pool as any, { CHECKIN_ENABLED: '1' }, new Date(day(5) + 'T23:30:00Z'));
  assert.deepEqual((await world.rows(`select location_id, source from checkins`)).map(row => [row.location_id, row.source]), [['goninjaW', 'system']]);
  await world.pool.query(`update locations set auto_checkin_on = false, auto_checkin_from = null`);
});

test('staff can still put a Go Ninja membership on hold, and cancel one', async () => {
  const kid = await world.kid({ name: 'Ana', location: 'goninjaW', dueOn: day(20) });
  const owner = world.login();
  const held = await ask(owner, 'POST', '/v1/members/pipeline/hold', { memberId: kid.member, reason: 'travel', startOn: day(1), endOn: day(20) });
  assert.ok(held.status < 300, JSON.stringify(held.body));
  const other = await world.kid({ name: 'Ben', location: 'goninjaV', dueOn: day(20) });
  const gone = await ask(owner, 'POST', '/v1/members/pipeline/cancel', { memberId: other.member, reason: 'Moved away', canceledOn: today });
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.equal(await person(other), 'cancelled');
});
