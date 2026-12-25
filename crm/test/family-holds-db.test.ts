/** Who may place a hold, the rules, two people at once, and the staff side. Invented families, no network. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { registerFamilyForEvent } from '../src/family-booking.ts';
import { handleFamilyHolds } from '../src/family-holds.ts';
import { membershipFrozenOn } from '../src/hold-gate.ts';
import { addDays, addMonths } from '../src/hold-proration.ts';
import { familyContactEmail } from '../src/school-senders.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let world: World;
before(async () => { world = await makeWorld('family_holds_test'); });
after(async () => { await world.pool.end(); });

// The routes read the real clock, so the days are counted from today.
const today = chicagoToday();
const day = (n: number) => addDays(today, n);
const START = day(20);

beforeEach(async () => {
  await world.reset();
  await world.pool.query(`truncate api_rate_limits, view_as_sessions, school_settings, school_settings_history`).catch(async () => { await world.pool.query(`delete from school_settings`); });
  for (const school of ['waunakee', 'eastmad']) { await settings(school, {}); await world.startOn(school, day(-10)); }
});
async function settings(school: string, over: Record<string, unknown>) {
  await world.pool.query(
    `insert into school_settings (location_id, section, saved) values ($1, 'memberships', $2::jsonb) on conflict (location_id, section) do update set saved = excluded.saved`,
    [school, JSON.stringify({ familyHolds: true, familyEmail: school + '@example.test', ...over })],
  );
}
const emailOf = async (kid: Kid) => (await world.one(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 order by g.email limit 1`, [kid.family])).email as string;
const login = (over: Record<string, unknown>) => world.login({ canFinance: false, platformRole: 'family', ...over });
const parentLogin = async (kid: Kid) => login({ role: 'guardian', email: await emailOf(kid), familyIds: [kid.family] });
const deskLogin = (locationIds = ['waunakee']) => world.login({ role: 'staff', email: 'desk@example.test', locationIds, canFinance: false, platformRole: undefined });
const count = async (table: string) => (await world.one(`select count(*)::int as n from ${table}`)).n as number;
const ask = (who: string, method: string, path: string, body: Record<string, unknown> = {}) => world.call(who, method, path, body) as Promise<{ status: number; body: any }>;
const code = (res: { status: number; body: any }) => [res.status, res.body?.error?.code];

test('a parent places a hold for their own child, and it stops class but not the account', async () => {
  const kid = await world.kid({ dueOn: day(30), name: 'Ana' });
  const session = async (n: number) => (await world.one(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity) values ('waunakee', 'Tigers', ($1::text || ' 17:00')::timestamp at time zone 'America/Chicago', ($1::text || ' 17:45')::timestamp at time zone 'America/Chicago', 20) returning id::text as id`, [day(n)])).id;
  for (const n of [19, 25, 60]) await world.pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`, [await session(n), kid.member]);
  const who = await parentLogin(kid);
  const before = await ask(who, 'GET', '/v1/me/holds');
  assert.equal(before.status, 200, JSON.stringify(before.body));
  const [student] = before.body.students;
  assert.deepEqual([student.canHold, student.earliestStartOn, student.latestStartOn, student.holds], [true, day(7), day(365), []]);
  assert.deepEqual(before.body.schools, [{
    id: 'waunakee', name: before.body.schools[0].name, familyHolds: true, rules: { minMonths: 1, maxDays: 70, noticeDays: 7, perYear: 1, cycleDays: 70 },
    email: 'waunakee@example.test', cancelNoticeDays: 30,
  }]);

  const input = { memberId: kid.member, startOn: START, length: 'month' };
  const seen = await ask(who, 'POST', '/v1/me/holds/preview', input);
  assert.deepEqual([seen.status, seen.body.saved, seen.body.preview.effect.classes.count], [200, false, 1]);
  assert.match(seen.body.preview.text.stops.join(' '), /1 class booked in that time is canceled/);
  assert.deepEqual([await count('holds'), await count('family_holds'), await count('membership_freezes')], [0, 0, 0]);
  const done = await ask(who, 'POST', '/v1/me/holds', input);
  assert.deepEqual([done.status, done.body.charged, done.body.message, done.body.hold.state, done.body.hold.placedBy], [201, false, 'Your hold is saved.', 'upcoming', 'you']);
  assert.equal(done.body.hold.returnOn, addMonths(START, 1));
  assert.deepEqual((await world.rows(`select status from bookings order by status`)).map(row => row.status), ['booked', 'booked', 'cancelled']);
  assert.equal((await membershipFrozenOn(world.pool as any, kid.member, day(19))).frozen, false);
  assert.equal((await membershipFrozenOn(world.pool as any, kid.member, START)).frozen, true);
  assert.equal((await membershipFrozenOn(world.pool as any, kid.member, addMonths(START, 1))).frozen, false);
  const note = await world.one(`select actor_email, detail from audit_log where action = 'family_hold_placed'`);
  assert.deepEqual([note.actor_email, note.detail.sent, note.detail.charged], [await emailOf(kid), false, false]);

  // Nobody tests while on hold.
  const event = async (type: string) => (await world.one(
    `insert into events (name, slug, brand, location_id, event_type, starts_on, published, price_cents) values ($1, replace($1, '_', '-'), 'lvlup', 'waunakee', $1, $2::date, true, 0) returning id::text as id`, [type, day(22)])).id;
  const actor = { role: 'guardian', email: await emailOf(kid), locationIds: [], familyIds: [kid.family], memberId: null, exp: 9e9 } as unknown as Actor;
  await assert.rejects(registerFamilyForEvent(world.pool as any, {}, { actor, eventId: await event('belt_test'), memberIds: [kid.member] }), { code: 'on_hold' });
});

test('no private lesson can be booked for a day on hold, and one already booked is named in the preview', async () => {
  const kid = await world.kid({ dueOn: day(30), name: 'Ana' });
  const who = await parentLogin(kid);
  const lesson = async (n: number) => (await world.one(
    `insert into events (name, slug, brand, location_id, event_type, starts_on, published, price_cents, capacity) values ($1, $2, 'lvlup', 'waunakee', 'other', $3::date, true, 0, 1) returning id::text as id`,
    ['Private lesson with Coach Lee', `lesson-${n}`, day(n)])).id as string;
  const book = (eventId: string) => world.call(who, 'POST', '/v1/family/event-registrations', { eventId, memberIds: [kid.member] }, { EVENT_REGISTRATION_ENABLED: '1' }) as Promise<{ status: number; body: any }>;
  const early = await book(await lesson(24));
  assert.deepEqual([early.status, early.body.registration.registered], [200, 1], JSON.stringify(early.body));
  const input = { memberId: kid.member, startOn: START, length: 'month' };
  const seen = (await ask(who, 'POST', '/v1/me/holds/preview', input)).body.preview;
  assert.equal(seen.effect.events[0].lesson, true);
  assert.match(seen.text.stops.join(' '), /Ana has a private lesson on .*, and nobody trains while on hold\. Email the school to move it\./);
  assert.doesNotMatch(seen.text.stops.join(' '), /stays signed up/);
  assert.equal((await ask(who, 'POST', '/v1/me/holds', input)).status, 201);
  const during = await book(await lesson(25));
  assert.deepEqual(code(during), [409, 'on_hold']);
  assert.match(during.body.error.message, /on hold that day and cannot take a private lesson/);
  assert.equal((await book(await lesson(10))).status, 200, 'a day before the hold is fine');
});

test('only a parent of the household or the adult member: never another family, a child’s login, or a staff view', async () => {
  const kid = await world.kid({ dueOn: day(30) });
  const other = await world.kid({ dueOn: day(30) });
  const input = { memberId: kid.member, startOn: START, length: 'month' };
  const stranger = await parentLogin(other);
  assert.deepEqual(code(await ask(stranger, 'POST', '/v1/me/holds', input)), [404, 'not_found']);
  assert.deepEqual(code(await ask(stranger, 'POST', '/v1/me/holds/preview', input)), [404, 'not_found']);
  // A token that still names a household the parent has since been taken off.
  const old = login({ role: 'guardian', email: await emailOf(other), familyIds: [kid.family] });
  assert.equal((await ask(old, 'POST', '/v1/me/holds', input)).status, 403);
  // The child's own login, an adult's, and one with no birth date on file.
  const self = login({ role: 'member', email: 'student@example.test', memberId: kid.member });
  for (const [birth, want] of [[null, 'age_unknown'], [addMonths(today, -12 * 12), 'guardian_only'], [addDays(addMonths(today, -18 * 12), 1), 'guardian_only']] as const) {
    await world.pool.query(`update members set birth_date = $2::date where id = $1`, [kid.member, birth]);
    assert.deepEqual(code(await ask(self, 'POST', '/v1/me/holds', input)), [403, want]);
    const page = await ask(self, 'GET', '/v1/me/holds');
    if (birth) { assert.deepEqual(code(page), [403, want]); continue; }
    // Nobody knows if this is an adult, so they place nothing. They still see who to email, to hold or to cancel.
    const [student] = page.body.students;
    assert.deepEqual([page.status, student.canHold, student.why, student.holds], [200, false, 'age_unknown', []]);
    assert.match(student.message, /We do not have your date of birth.*Email us at waunakee@example\.test and we can add it/);
    assert.deepEqual([page.body.schools[0].email, page.body.schools[0].cancelNoticeDays], ['waunakee@example.test', 30]);
    for (const path of ['/v1/me/holds/preview', `/v1/me/holds/${kid.member}/withdraw`]) assert.deepEqual(code(await ask(self, 'POST', path, input)), [403, want]);
  }
  await world.pool.query(`update members set birth_date = $2::date where id = $1`, [kid.member, addMonths(today, -18 * 12)]);
  assert.deepEqual(code(await ask(self, 'POST', '/v1/me/holds', { ...input, memberId: other.member })), [404, 'not_found']);
  // Staff without a family of their own use their own hold screen.
  assert.deepEqual(code(await ask(deskLogin(), 'POST', '/v1/me/holds', input)), [403, 'guardian_only']);
  // View as family: reads, and nothing else.
  const opened = await ask(deskLogin(), 'POST', '/v1/desk/view-as', { memberId: kid.member });
  const view = String(opened.body.url).split('#viewas=')[1];
  const page = await ask('Bearer ' + view, 'GET', '/v1/me/holds');
  assert.deepEqual([page.status, page.body.readOnly, page.body.students.map((row: any) => row.memberId)], [200, true, [kid.member]]);
  for (const path of ['/v1/me/holds', '/v1/me/holds/preview', `/v1/me/holds/${kid.member}/withdraw`]) assert.deepEqual(code(await ask('Bearer ' + view, 'POST', path, input)), [403, 'view_only']);
  assert.equal(await count('family_holds'), 0);
  assert.equal((await ask('', 'GET', '/v1/me/holds')).status, 401);

  const done = await ask(self, 'POST', '/v1/me/holds', input);
  assert.equal(done.status, 201, JSON.stringify(done.body));
  // Another family cannot see it or take it back. The other parent of this one can.
  assert.deepEqual(code(await ask(stranger, 'POST', `/v1/me/holds/${done.body.hold.id}/withdraw`)), [404, 'not_found']);
  assert.ok(!JSON.stringify((await ask(stranger, 'GET', '/v1/me/holds')).body).includes(kid.member));
  const parent = await parentLogin(kid);
  assert.equal((await ask(parent, 'GET', '/v1/me/holds')).body.students[0].holds[0].placedBy, 'family');
  assert.equal((await ask(parent, 'POST', `/v1/me/holds/${done.body.hold.id}/withdraw`)).status, 200);
});

test('the dates: a week’s notice, one month to ten weeks, nothing backdated', async () => {
  const kid = await world.kid({ dueOn: day(30) });
  const who = await parentLogin(kid);
  const tryIt = async (body: Record<string, unknown>) => code(await ask(who, 'POST', '/v1/me/holds/preview', { memberId: kid.member, ...body }));
  assert.deepEqual(await tryIt({ startOn: day(6), length: 'month' }), [409, 'too_soon']);
  assert.deepEqual(await tryIt({ startOn: day(-3), length: 'month' }), [409, 'too_soon']);
  assert.deepEqual(await tryIt({ startOn: day(7), length: 'month' }), [200, undefined]);
  assert.deepEqual(await tryIt({ startOn: day(366), length: 'month' }), [409, 'too_far']);
  assert.deepEqual(await tryIt({ startOn: START, returnOn: addDays(addMonths(START, 1), -1) }), [409, 'too_short']);
  assert.deepEqual(await tryIt({ startOn: START, returnOn: addMonths(START, 1) }), [200, undefined]);
  assert.deepEqual(await tryIt({ startOn: START, returnOn: addDays(START, 70) }), [200, undefined]);
  assert.deepEqual(await tryIt({ startOn: START, returnOn: addDays(START, 71) }), [409, 'too_long']);
  assert.deepEqual(await tryIt({ startOn: START, returnOn: START }), [400, 'bad_date']);
  assert.deepEqual(await tryIt({ startOn: '2027-02-30', length: 'month' }), [400, 'bad_date']);
  assert.deepEqual(await tryIt({ startOn: START, length: 'year' }), [400, 'bad_length']);
  assert.deepEqual(await tryIt({ startOn: START }), [400, 'bad_date']);
  // The school's own numbers.
  await settings('waunakee', { familyHoldNoticeDays: 3, familyHoldMaxDays: 60 });
  assert.deepEqual(await tryIt({ startOn: day(3), length: 'month' }), [200, undefined]);
  assert.deepEqual(await tryIt({ startOn: START, returnOn: addDays(START, 61) }), [409, 'too_long']);
  assert.equal((await ask(who, 'GET', '/v1/me/holds')).body.schools[0].rules.cycleDays, null, 'no testing cycle when it does not fit');
});

test('off until the school turns it on, and then the page says who to email', async () => {
  const kid = await world.kid({ dueOn: day(30) });
  await world.pool.query(`delete from school_settings`);
  const who = await parentLogin(kid);
  const page = (await ask(who, 'GET', '/v1/me/holds')).body;
  assert.deepEqual([page.students[0].canHold, page.students[0].why, page.schools[0].familyHolds, page.schools[0].email], [false, 'off', false, null]);
  assert.equal(page.students[0].message, 'Email the school to put this membership on hold.');
  assert.deepEqual(code(await ask(who, 'POST', '/v1/me/holds', { memberId: kid.member, startOn: START, length: 'month' })), [409, 'off']);
  // Only a real address is ever shown.
  assert.equal(familyContactEmail({ RESEND_FROM_WAUNAKEE: 'LVLUP <hello@mail.example.test>' } as any, 'waunakee', {}), null);
  assert.equal(familyContactEmail({ RESEND_REPLY_TO_WAUNAKEE: 'school@example.test' } as any, 'waunakee', {}), 'school@example.test');
});

test('one a year for each student: a staff hold counts, one that never began does not', async () => {
  const hold = (kid: Kid, startOn: string, endOn: string, status = 'ended') => world.pool.query(
    `insert into holds (membership_id, start_on, end_on, reason, status) values ($1, $2::date, $3::date, 'travel', $4::hold_status)`, [kid.membership, startOn, endOn, status]);
  const kid = await world.kid({ dueOn: day(30) });
  const who = await parentLogin(kid);
  const year = Number(START.slice(0, 4));
  const place = (startOn: string) => ask(who, 'POST', '/v1/me/holds', { memberId: kid.member, startOn, length: 'month' });
  await hold(kid, `${year}-01-02`, `${year}-01-03`, 'denied');
  assert.equal((await ask(who, 'POST', '/v1/me/holds/preview', { memberId: kid.member, startOn: START, length: 'month' })).status, 200);
  // A staff hold later in the same year as the start.
  await hold(kid, `${year}-12-01`, `${year}-12-20`, 'approved');
  assert.deepEqual(code(await place(START)), [409, 'year_used']);
  const page = (await ask(who, 'GET', '/v1/me/holds')).body.students[0];
  const shown = page.holds.find((row: any) => row.startOn === `${year}-12-01`);
  assert.deepEqual([shown.placedBy, shown.canWithdraw, shown.id], ['school', false, null]);
  await settings('waunakee', { familyHoldsPerYear: 2 });
  assert.equal((await place(START)).status, 201);
  assert.deepEqual(code(await place(day(120))), [409, 'year_used']);
  // Two is still not a free pass for two in a row.
  const twin = await world.kid({ dueOn: day(30) });
  await hold(twin, day(-20), day(5), 'active');
  const other = await parentLogin(twin);
  assert.deepEqual(code(await ask(other, 'POST', '/v1/me/holds', { memberId: twin.member, startOn: START, length: 'month' })), [409, 'too_close']);
  assert.equal((await ask(other, 'GET', '/v1/me/holds')).body.students[0].earliestStartOn >= day(36), true);
});

test('two presses, or two parents, at the same moment make one hold', async () => {
  for (const differ of [false, true]) {
    const kid = await world.kid({ dueOn: day(30) });
    const second = (await world.one(`insert into guardians (first_name, last_name, email) values ('Sam', 'Sample', $1) returning id::text as id`, [`second-${differ}@example.test`])).id;
    await world.pool.query(`insert into guardian_families (guardian_id, family_id, role) values ($1, $2, 'contact')`, [second, kid.family]);
    const logins = [await parentLogin(kid), login({ role: 'guardian', email: `second-${differ}@example.test`, familyIds: [kid.family] })];
    const all = await Promise.all([0, 1, 2, 3, 4, 5].map(n => ask(logins[n % 2], 'POST', '/v1/me/holds', { memberId: kid.member, startOn: differ ? day(20 + n) : START, length: 'month' })));
    const made = all.filter(res => res.status === 201);
    assert.equal(made.length, 1, JSON.stringify(all.map(code)));
    for (const res of all) if (res !== made[0]) assert.ok(differ ? res.status === 409 : res.status === 200 && res.body.already && res.body.hold.id === made[0].body.hold.id, JSON.stringify(res.body));
    assert.equal((await world.one(`select count(*)::int as n from holds where membership_id = $1`, [kid.membership])).n, 1);
    assert.equal(await world.nextBill(kid), addDays(day(30), made[0].body.result.days), 'moved once');
  }
  // Even with the rules out of the way, the database holds the line.
  const kid = await world.kid({ dueOn: day(30) });
  const add = async () => {
    const id = (await world.one(`insert into family_holds (family_id, location_id, member_id, start_on, end_on, placed_by_email) values ($1, 'waunakee', $2, $3, $3, 'x@example.test') returning id`, [kid.family, kid.member, START])).id;
    await world.pool.query(`insert into family_hold_students (family_hold_id, member_id, hold_year) values ($1, $2, 2027)`, [id, kid.member]);
  };
  await add();
  await assert.rejects(add(), { code: '23505' });
});

test('what the family has to email about instead', async () => {
  const input = (kid: Kid) => ({ memberId: kid.member, startOn: START, length: 'month' });
  const cases: Array<[string, (kid: Kid) => Promise<unknown>]> = [
    ['on_hold', kid => world.pool.query(`update members set status = 'hold' where id = $1`, [kid.member])],
    ['ending', kid => world.pool.query(`update memberships set status = 'pending_cancel' where id = $1`, [kid.membership])],
    ['trial', kid => world.pool.query(`update members set status = 'trial' where id = $1`, [kid.member])],
    ['ends_first', kid => world.pool.query(`update memberships set ends_on = $2 where id = $1`, [kid.membership, day(10)])],
    ['payment_changed', kid => world.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, skip, created_by) values ($1, $2, 10000, true, 'lead@example.test')`, [kid.membership, day(30)])],
    ['overlap', kid => world.pool.query(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, $2, $3, 'travel', 'approved')`, [kid.membership, day(25), day(90)])],
  ];
  for (const [want, change] of cases) {
    const kid = await world.kid({ dueOn: day(30) });
    await change(kid);
    const res = await ask(await parentLogin(kid), 'POST', '/v1/me/holds', input(kid));
    assert.deepEqual(code(res), [409, want]);
    assert.match(res.body.error.message, /[Ee]mail us at waunakee@example\.test/);
    assert.equal(await count('family_holds'), 0);
  }
});

test('no family login can cancel a membership or plan a cancellation, on any route', async () => {
  const kid = await world.kid({ dueOn: day(30) });
  const parent = await parentLogin(kid);
  const self = login({ role: 'member', email: 'student@example.test', memberId: kid.member });
  const was = JSON.stringify(await world.rows(`select status, ends_on, cancelled_on from memberships`).catch(() => world.rows(`select status, ends_on from memberships`)));
  const body = { membershipId: kid.membership, memberId: kid.member, memberIds: [kid.member], effectiveOn: day(40), endOn: day(40), reason: 'moving', cancelOn: day(40), locationId: 'waunakee', status: 'cancelled' };
  const tries: Array<[string, string]> = [
    ['POST', `/v1/memberships/${kid.membership}/cancel`], ['POST', `/v1/memberships/${kid.membership}/schedule-cancel`], ['POST', `/v1/memberships/${kid.membership}/scheduled-cancel`],
    ['POST', `/v1/memberships/${kid.membership}/freeze`], ['POST', `/v1/memberships/${kid.membership}/resume`], ['POST', `/v1/memberships/${kid.membership}/reactivate`],
    ['PATCH', `/v1/memberships/${kid.membership}`], ['DELETE', `/v1/memberships/${kid.membership}`], ['POST', '/v1/members/pipeline/cancel'], ['POST', '/v1/members/pipeline/hold'],
    ['POST', '/v1/members/pipeline/resume'], ['POST', '/v1/scheduled-cancellations'], ['POST', '/v1/hold-cancel-requests'], ['PATCH', `/v1/members/${kid.member}`],
    ['POST', '/v1/me/cancel'], ['POST', '/v1/me/holds/cancel'], ['POST', `/v1/me/memberships/${kid.membership}/cancel`],
    ['GET', '/v1/family-holds'], ['POST', `/v1/family-holds/${kid.member}/change`], ['POST', `/v1/family-holds/${kid.member}/gymdesk`],
  ];
  for (const who of [parent, self]) {
    for (const [method, path] of tries) {
      const res = await ask(who, method, path, body);
      assert.ok(res.status >= 400 && res.status < 500, `${method} ${path} answered ${res.status} ${JSON.stringify(res.body)}`);
    }
  }
  assert.equal(JSON.stringify(await world.rows(`select status, ends_on, cancelled_on from memberships`).catch(() => world.rows(`select status, ends_on from memberships`))), was);
  assert.equal(await count('scheduled_cancellations'), 0);
  assert.equal((await world.one(`select status from members where id = $1`, [kid.member])).status, 'active');
});

test('staff see who placed it and when, only at their schools, and can change or cancel it', async () => {
  const kid = await world.kid({ dueOn: day(30), name: 'Ana' });
  const away = await world.kid({ dueOn: day(30), location: 'eastmad' });
  for (const row of [kid, away]) assert.equal((await ask(await parentLogin(row), 'POST', '/v1/me/holds', { memberId: row.member, startOn: START, length: 'month' })).status, 201);
  const desk = deskLogin();
  const list = (await ask(desk, 'GET', '/v1/family-holds')).body.holds;
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].memberId, list[0].placedByEmail, list[0].startOn, list[0].state, list[0].gymdesk, list[0].changedByStaff], [kid.member, await emailOf(kid), START, 'upcoming', null, false]);
  assert.ok(Date.now() - Date.parse(list[0].placedAt) < 60000);
  const foreign = (await world.one(`select id::text as id from family_holds where location_id = 'eastmad'`)).id;
  assert.deepEqual((await ask(desk, 'GET', `/v1/family-holds?memberId=${away.member}`)).body.holds, []);
  assert.deepEqual(code(await ask(desk, 'GET', '/v1/family-holds?locationId=eastmad')), [404, 'not_found']);
  assert.deepEqual(code(await ask(desk, 'POST', `/v1/family-holds/${foreign}/change`, { cancel: true })), [404, 'not_found']);
  const path = `/v1/family-holds/${list[0].id}`;
  assert.deepEqual(code(await ask(desk, 'POST', path + '/gymdesk', { done: true })), [409, 'nothing_to_do']);
  assert.deepEqual(code(await ask(desk, 'POST', path + '/change', { returnOn: START })), [400, 'bad_date']);
  const longer = await ask(desk, 'POST', path + '/change', { returnOn: addDays(START, 100) });
  assert.deepEqual([longer.status, longer.body.hold.returnOn, longer.body.hold.changedByStaff], [200, addDays(START, 100), true], 'staff may go past the family limit');
  assert.equal(await world.nextBill(kid), day(130));
  assert.equal((await ask(await parentLogin(kid), 'GET', '/v1/me/holds')).body.students[0].holds[0].returnOn, addDays(START, 100));
  const gone = (await ask(desk, 'POST', path + '/change', { cancel: true })).body.hold;
  assert.deepEqual([gone.state, gone.canceledBySchool, gone.withdrawnBy, gone.returnOn, gone.changedByStaff], ['withdrawn', true, 'desk@example.test', addDays(START, 100), true], 'the last dates it had, and who canceled it');
  assert.equal(await world.nextBill(kid), day(30));
  assert.equal((await world.one(`select count(*)::int as n from audit_log where actor_email = 'desk@example.test' and entity_type = 'family_hold'`)).n, 2);
  assert.equal((await ask(await parentLogin(kid), 'POST', '/v1/me/holds', { memberId: kid.member, startOn: START, length: 'cycle' })).status, 201, 'the year is free again');
});

test('take one back and place another: GymDesk has one job for the student, and the tick closes both', async () => {
  // GymDesk still collects here.
  await world.pool.query(`update merchant_accounts set billing_start_on = null where location_id = 'waunakee'`);
  const kid = await world.kid({ dueOn: day(30), name: 'Ana' });
  const who = await parentLogin(kid);
  const desk = deskLogin();
  const place = async (startOn: string) => (await ask(who, 'POST', '/v1/me/holds', { memberId: kid.member, startOn, length: 'month' })).body.hold.id as string;
  const seen = async (query = '') => (await ask(desk, 'GET', '/v1/family-holds' + query)).body.holds as any[];
  const jobs = (rows: any[]) => rows.map(row => [row.id, row.state, row.gymdesk?.task, row.gymdesk?.earlier, !!row.gymdesk?.doneAt]);
  const first = await place(START);
  assert.equal((await ask(who, 'POST', `/v1/me/holds/${first}/withdraw`)).status, 200);
  assert.deepEqual(jobs(await seen()), [[first, 'withdrawn', 'unfreeze', false, false]], 'on its own it is still a job');
  assert.equal((await seen())[0].canceledBySchool, false);
  const second = await place(day(40));
  assert.deepEqual(jobs(await seen()), [[second, 'upcoming', 'freeze', true, false]]);
  assert.deepEqual(jobs(await seen(`?memberId=${kid.member}`)), [[second, 'upcoming', 'freeze', true, false], [first, 'withdrawn', undefined, undefined, false]]);
  // Taken back twice is still one freeze to take off.
  assert.equal((await ask(who, 'POST', `/v1/me/holds/${second}/withdraw`)).status, 200);
  assert.deepEqual(jobs(await seen()), [[second, 'withdrawn', 'unfreeze', true, false]]);
  const third = await place(day(50));
  assert.deepEqual(jobs(await seen()), [[third, 'upcoming', 'freeze', true, false]]);
  const tick = (id: string, done: boolean, task = 'freeze') => ask(desk, 'POST', `/v1/family-holds/${id}/gymdesk`, { done, task });
  assert.equal((await tick(third, true)).body.hold.gymdesk.doneBy, 'desk@example.test');
  assert.deepEqual(jobs(await seen()), [[third, 'upcoming', 'freeze', false, true]]);
  assert.equal((await tick(third, false)).body.hold.gymdesk.earlier, true, 'not done after all, for all of them');
  await tick(third, true);
  // The freeze is in GymDesk now, so new dates change it there.
  const moved = (await ask(desk, 'POST', `/v1/family-holds/${third}/change`, { returnOn: day(100) })).body.hold;
  assert.deepEqual([moved.gymdesk.doneAt, moved.gymdesk.frozenBefore, moved.lastDay], [null, true, day(99)]);
  await tick(third, true);
  await tick(third, false);
  assert.equal((await seen())[0].gymdesk.frozenBefore, false, 'staff said it was not done');
});

test('a family hold counts as on hold from its first day, in the number, the list, and the members list', async () => {
  const kid = await world.kid({ dueOn: day(30), name: 'Ana' });
  const later = await world.kid({ dueOn: day(30), name: 'Bo' });
  await settings('waunakee', { familyHoldNoticeDays: 0 });
  for (const [row, startOn] of [[kid, today], [later, START]] as const) assert.equal((await ask(await parentLogin(row), 'POST', '/v1/me/holds', { memberId: row.member, startOn, length: 'month' })).status, 201);
  const owner = world.login();
  const stage = async (status: string) => { const { counts, rows } = (await ask(owner, 'GET', `/v1/members/pipeline?status=${status}&locationId=waunakee`)).body; return [counts.active, counts.hold, rows.map((row: any) => [row.id, row.status, row.familyHold, row.holdResumeOn])]; };
  assert.deepEqual(await stage('hold'), [1, 1, [[kid.member, 'hold', true, addMonths(today, 1)]]]);
  assert.deepEqual(await stage('active'), [1, 1, [[later.member, 'active', false, null]]]);
  const members = (await ask(owner, 'GET', '/v1/members?scope=staff')).body.members;
  assert.deepEqual(Object.fromEntries(members.map((row: any) => [row.id, row.status])), { [kid.member]: 'hold', [later.member]: 'active' });
  assert.equal((await world.one(`select status::text as status from members where id = $1`, [kid.member])).status, 'active', 'only what is shown');
});

test('the pipeline’s own hold and resume buttons work on a family hold that has started, without a second hold or a second move', async () => {
  const kid = await world.kid({ dueOn: day(30) });
  await world.pool.query(`update memberships set paid_through_on = $2 where id = $1`, [kid.membership, day(29)]);
  await settings('waunakee', { familyHoldNoticeDays: 0 });
  assert.equal((await ask(await parentLogin(kid), 'POST', '/v1/me/holds', { memberId: kid.member, startOn: today, length: 'month' })).status, 201);
  const owner = world.login();
  const paid = async () => (await world.one(`select paid_through_on::text as on from memberships where id = $1`, [kid.membership])).on;
  // Staff make it ten days: the same hold, with another end.
  const held = await ask(owner, 'POST', '/v1/members/pipeline/hold', { memberId: kid.member, reason: 'travel', resumeOn: day(10) });
  assert.equal(held.status, 200, JSON.stringify(held.body));
  assert.equal(await count('holds'), 1);
  assert.deepEqual([await world.nextBill(kid), await paid()], [day(40), day(39)]);
  assert.equal((await ask(owner, 'POST', '/v1/members/pipeline/resume', { memberId: kid.member })).status, 200);
  assert.deepEqual(await world.rows(`select count(*)::int as n from holds where status in ('approved', 'active')`), [{ n: 0 }]);
  const moved = Number((await world.one(`select $1::date - $2::date as n`, [await world.nextBill(kid), day(30)])).n);
  assert.ok(moved <= 1, `back the same day, so at most today is moved: ${moved}`);
  assert.equal(await paid(), addDays(day(29), moved));
});

test('nothing here sends an email or a text', async () => {
  const kid = await world.kid({ dueOn: day(30) });
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; throw new Error('no network'); }) as any;
  try {
    const actor = { role: 'guardian', email: await emailOf(kid), locationIds: [], familyIds: [kid.family], memberId: null, exp: 9e9 } as unknown as Actor;
    const res = await handleFamilyHolds({ method: 'POST', parts: ['v1', 'me', 'holds'], actor, body: { memberId: kid.member, startOn: START, length: 'month' }, pool: world.pool as any, env: ENV as any });
    assert.equal(res.status, 201);
  } finally { globalThis.fetch = real; }
  assert.equal(calls, 0);
  assert.equal(world.charges.length, 0);
});

test('an instructor’s profile says on hold and until when, and the family holds themselves are refused', async () => {
  const kid = await world.kid({ dueOn: day(30), name: 'Ana' });
  const placed = await ask(await parentLogin(kid), 'POST', '/v1/me/holds', { memberId: kid.member, startOn: START, length: 'month' });
  const id = placed.body.hold.id as string;
  const coach = world.login({ role: 'staff', email: 'coach@example.test', locationIds: ['waunakee'], canFinance: false, platformRole: 'coach' });
  const seen = async (who: string) => (await ask(who, 'GET', '/v1/desk/members/' + kid.member)).body;
  assert.deepEqual([(await seen(coach)).profile.status, (await seen(coach)).profile.holdResumeOn], ['active', ''], 'not before it starts');
  await world.pool.query(`update holds set start_on = $1::date`, [day(-3)]);
  await world.pool.query(`update membership_freezes set start_on = $1::date`, [day(-3)]);
  const back = addMonths(START, 1);
  const profile = await seen(coach);
  assert.deepEqual([profile.profile.status, profile.profile.holdResumeOn, profile.profile.holdReason, profile.canSeeFamilyHolds, profile.canSeeMoney], ['hold', back, '', false, false]);
  assert.equal(profile.upcoming.nextBillOn, null);
  assert.deepEqual([(await seen(deskLogin())).profile.holdResumeOn, (await seen(deskLogin())).canSeeFamilyHolds], [back, true]);
  for (const [method, path] of [['GET', `/v1/family-holds?memberId=${kid.member}`], ['GET', '/v1/family-holds?locationId=waunakee'], ['POST', `/v1/family-holds/${id}/gymdesk`], ['POST', `/v1/family-holds/${id}/change`]]) {
    assert.deepEqual(code(await ask(coach, method, path)), [403, 'forbidden'], path);
  }
  await world.pool.query(`update membership_freezes set auto_resume = false`);
  assert.deepEqual([(await seen(coach)).profile.status, (await seen(coach)).profile.holdResumeOn], ['hold', ''], 'no return date');
  assert.equal((await world.one(`select status::text as status from members where id = $1`, [kid.member])).status, 'active', 'reading changes nothing');
});
