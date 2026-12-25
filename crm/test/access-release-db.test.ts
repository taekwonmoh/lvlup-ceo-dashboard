/**
 * Who can see and change what: pay rates, party times, waivers, events, plans, and the limits on
 * public forms. Real Postgres, invented people, no network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { handleCampRegistration } from '../src/camp-registration.ts';
import { chicagoToday } from '../src/dates.ts';
import { assertPublicWriteLimits } from '../src/public-guard.ts';
import { dispatchCrm } from '../worker/src/routes.ts';
import { ENV, makeWorld, type World } from './billing-world.ts';

const FLAGS: Record<string, string> = {
  ...ENV, PAYROLL_ENABLED: '1', EVENT_REGISTRATION_ENABLED: '1', WAIVER_BINDING_ENABLED: '1', CONTENT_LIBRARY_ENABLED: '1',
  REFERRALS_ENABLED: '1', PUBLIC_ENROLL_ENABLED: '1', TIMECLOCK_ENABLED: '1',
};
let w: World;
const HERE = '203.0.113.5';
async function call(who: string, method: string, path: string, body?: unknown, over: { ip?: string; env?: Record<string, string>; pool?: unknown } = {}) {
  return await dispatchCrm({
    method, url: new URL('http://127.0.0.1' + path), authorization: who, readBody: async () => JSON.stringify(body ?? {}),
    pool: over.pool || w.pool, env: { ...FLAGS, ...over.env }, tokenSecret: 'local-secret', allowLocalTokens: true, clientIp: over.ip ?? HERE,
  } as any) as { status: number; body: any };
}
const lead = (locationIds: string[], over: Record<string, unknown> = {}) => w.login({ role: 'staff', platformRole: 'school_lead', email: 'lead@example.test', locationIds, ...over });
const coach = () => w.login({ role: 'staff', platformRole: 'coach', email: 'coach@example.test', locationIds: ['waunakee'], canFinance: false });
const codeOf = (res: { status: number; body: any }) => [res.status, res.body?.error?.code];

before(async () => { w = await makeWorld('crm_access_release_test'); });
beforeEach(async () => { await w.reset(); await w.pool.query('delete from public_rate_events'); });
after(() => w.pool.end());

test('a pay rate is read and changed only for people at the schools on the login, and never your own', async () => {
  const person = async (email: string, schools: string[], role = 'staff') => {
    const id = (await w.one(`insert into staff_users (email, name, firebase_role, can_finance) values ($1, $1, $2, true) returning id::text as id`, [email, role])).id;
    for (const school of schools) await w.pool.query('insert into staff_location_grants (staff_id, location_id) values ($1, $2)', [id, school]);
    await w.pool.query(`insert into staff_pay_rates (staff_id, hourly_rate_cents, effective_on) values ($1, 1500, '2026-01-01')`, [id]);
    return id as string;
  };
  const [me, near, both, far, boss] = [
    await person('lead@example.test', ['waunakee']), await person('near@example.test', ['waunakee']), await person('both@example.test', ['waunakee', 'verona']),
    await person('far@example.test', ['verona']), await person('boss@example.test', ['waunakee'], 'admin'),
  ];
  const manager = lead(['waunakee']);
  const seen = (await call(manager, 'GET', '/v1/payroll/rates')).body.rates.map((row: any) => row.staffId);
  assert.equal(seen.includes(near) && seen.includes(both) && !seen.includes(far), true);
  assert.deepEqual((await call(manager, 'GET', '/v1/payroll/rates?staffId=' + far)).body.rates, []);
  const set = (staffId: string, who = manager) => call(who, 'PUT', '/v1/payroll/rates', { staffId, hourlyRateCents: 9900, effectiveOn: '2026-12-01' });
  assert.equal((await set(near)).status, 200);
  assert.deepEqual([codeOf(await set(me)), codeOf(await set(both)), codeOf(await set(far)), codeOf(await set(boss))],
    [[403, 'own_rate'], [404, 'staff_not_found'], [404, 'staff_not_found'], [404, 'staff_not_found']]);
  assert.equal((await set(far, w.login())).status, 200, 'an owner sets anybody');
  assert.equal((await w.rows(`select 1 from staff_pay_rates where hourly_rate_cents = 9900`)).length, 2);
});

const slot = async (days: number) => (await w.one(
  `insert into party_slots (location_id, starts_at, ends_at, status) values ('goninjaW', now() + $1::int * interval '1 day', now() + $1::int * interval '1 day' + interval '105 minutes', 'open') returning id::text as id`, [days],
)).id as string;
const hold = (slotId: string, hostEmail: string, ip = HERE) => call('', 'POST', '/v1/public/party-booking/hold', { locationId: 'goninjaW', slotId, hostName: 'Pat Host', hostEmail, hostPhone: ['555', '010', '0100'].join('') }, { ip });

test('a party time whose hold ran out can be booked again, and one person cannot hold them all', async () => {
  const first = await slot(20);
  assert.equal((await hold(first, 'one@example.test')).status, 201, 'held');
  assert.deepEqual(codeOf(await hold(first, 'two@example.test', '203.0.113.6')), [409, 'slot_taken']);
  // The hold is 16 minutes old.
  await w.pool.query(`update party_slots set held_at = now() - interval '16 minutes'`);
  await w.pool.query(`update party_bookings set held_at = now() - interval '16 minutes', flow_json = jsonb_set(flow_json, '{heldAt}', to_jsonb(to_char(now() at time zone 'utc' - interval '16 minutes', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))`);
  assert.equal((await hold(first, 'two@example.test', '203.0.113.6')).status, 201, 'the next family can take it');
  assert.deepEqual((await w.rows(`select host_email, status::text as status from party_bookings where slot_id = $1 order by created_at`, [first])).map(row => [row.host_email, row.status]),
    [['one@example.test', 'canceled'], ['two@example.test', 'booked']]);

  assert.equal((await hold(await slot(21), 'TWO@example.test', '203.0.113.6')).status, 201);
  assert.deepEqual(codeOf(await hold(await slot(22), 'two@example.test', '203.0.113.6')), [409, 'too_many_holds']);
  const statuses = [];
  for (let n = 0; n < 8; n++) statuses.push((await hold(await slot(30 + n), `many${n}@example.test`, '203.0.113.7')).status);
  assert.deepEqual([statuses.filter(status => status === 201).length, statuses.at(-1)], [6, 429], 'new emails do not get past the limit on one address');
});

test('two people holding the same party time at once leave one booking', async () => {
  const one = await slot(25);
  const got = await Promise.all([hold(one, 'a@example.test', '203.0.113.8'), hold(one, 'b@example.test', '203.0.113.9')]);
  assert.deepEqual(got.map(res => res.status).sort(), [201, 409]);
  assert.equal((await w.rows(`select 1 from party_bookings where slot_id = $1 and status = 'booked'`, [one])).length, 1);
});

test('the staff party list answers from the real tables, with a time for every kind of booking', async () => {
  await w.pool.query('truncate party_bookings cascade');
  const id = await slot(26);
  assert.equal((await hold(id, 'list@example.test')).status, 201);
  const list = await call(w.login(), 'GET', '/v1/parties/bookings');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.bookings.length, 1);
  assert.match(list.body.bookings[0].when, /\d{1,2}:\d{2} [AP]M/, 'the time comes from the slot');
});

test('only the family or their school can sign a waiver that names a real student', async () => {
  const text = (await call(w.login(), 'GET', '/v1/waivers/text')).body.templates.find((row: any) => row.code === 'lvlup_membership');
  assert.equal((await call(w.login(), 'PUT', '/v1/waivers/text/lvlup_membership', { versionId: text.versionId, body: 'I agree that {participant_name} may train at {school}.', sections: {}, requireResign: true })).status, 201);
  const marks = (kind: string, value: unknown) => Object.fromEntries(text.sections.filter((row: any) => row.mark === kind).map((row: any) => [row.id, value]));
  const kid = await w.kid({ name: 'Kit' });
  const body = (id: string) => ({
    guardianName: 'Pat Sample', relationship: 'Parent', method: 'drawn', typedName: 'Pat Sample', consent: true, ip: '10.9.9.9', signedAt: '2020-01-01T00:00:00.000Z', userAgent: 'Test tablet',
    points: Array.from({ length: 12 }, (_, n) => [8 + n * 6, 30 + (n % 4) * 4]),
    children: [{
      participant: { id, name: 'Kit Sample', first: 'Kit', last: 'Sample', age: 9, minor: true }, templateCode: 'lvlup_membership', subjectKind: 'membership', subjectId: id,
      locationId: 'waunakee', brand: 'lvlup', initials: marks('initials', 'PS'), checks: marks('checkbox', true),
    }],
  });
  const family = (familyId: string) => w.login({ role: 'member', platformRole: 'family', email: 'pat@example.test', familyIds: [familyId], canFinance: false });
  for (const who of ['', family('00000000-0000-4000-8000-000000000009')]) {
    for (const id of [kid.member, ` ${kid.member.toUpperCase()} `]) {
      assert.deepEqual(codeOf(await call(who, 'POST', '/v1/public/waivers/sign', body(id))), [403, 'sign_in_to_sign']);
    }
  }
  assert.deepEqual(codeOf(await call(lead(['verona']), 'POST', '/v1/waivers/sign', body(kid.member))), [403, 'sign_in_to_sign']);
  assert.equal((await w.rows('select 1 from waiver_signed_records')).length, 0);
  const signed = await call(family(kid.family), 'POST', '/v1/public/waivers/sign', body(kid.member));
  assert.equal(signed.status, 200, JSON.stringify(signed.body));
  const record = await w.one(`select ip_address, signed_at > now() - interval '5 minutes' as fresh from waiver_signed_records`);
  assert.deepEqual(record, { ip_address: HERE, fresh: true }, 'the time and address are the server’s, not the page’s');
});

test('old waiver copies are listed and saved only for the schools on the login', async () => {
  const [near, far] = [await w.kid(), await w.kid({ location: 'verona' })];
  const save = (who: string, memberId: string) => call(who, 'POST', '/v1/waivers/imports', { memberId, archiveKey: 'gymdesk/2026/' + memberId.slice(0, 8), label: 'Old waiver', signedOn: '2026-01-02' });
  const manager = lead(['waunakee']);
  assert.deepEqual(codeOf(await save(manager, far.member)), [404, 'not_found']);
  assert.equal((await save(manager, near.member)).status, 201);
  assert.equal((await save(w.login(), far.member)).status, 201);
  const list = async (who: string) => (await call(who, 'GET', '/v1/waivers/imports')).body.imports?.length ?? (await call(who, 'GET', '/v1/waivers/imports')).body.rows?.length;
  assert.deepEqual([await list(manager), await list(w.login())], [1, 2]);
});

test('a database error on a waiver page never shows the database’s own words', async () => {
  const kid = await w.kid();
  const pool = { query: async () => { throw Object.assign(new Error('relation "secret_table" does not exist'), { code: '42P01' }); }, connect: () => w.pool.connect() };
  const res = await call(lead(['waunakee']), 'GET', '/v1/waivers/member/' + kid.member, undefined, { pool });
  assert.ok(res.status >= 500, JSON.stringify(res));
  assert.doesNotMatch(JSON.stringify(res.body), /secret_table|relation/);
});

test('an instructor sees the student but none of the money', async () => {
  const kid = await w.kid({ cents: 12300 });
  await w.gymdeskPaid(kid, '2026-12-01', 12300);
  await w.pool.query(`insert into account_credits (family_id, location_id, amount_cents, reason) values ($1, 'waunakee', 500, 'test')`, [kid.family]).catch(() => null);
  const mine = await call(coach(), 'GET', '/v1/desk/members/' + kid.member);
  assert.equal(mine.status, 200);
  assert.deepEqual([mine.body.canSeeMoney, mine.body.payments, mine.body.upcoming.amountCents, mine.body.upcoming.nextBillOn], [false, [], null, null]);
  assert.doesNotMatch(JSON.stringify(mine.body), /12300/);
  assert.equal((await call(coach(), 'GET', `/v1/families/${kid.family}/credits`)).status, 403);
  const manager = await call(lead(['waunakee']), 'GET', '/v1/desk/members/' + kid.member);
  assert.deepEqual([manager.body.canSeeMoney, manager.body.payments.length], [true, 1]);
  assert.equal((await call(lead(['waunakee']), 'GET', `/v1/families/${kid.family}/credits`)).status, 200);
});

test('event sign-ups stay with the event’s school, and taking one off is recorded', async () => {
  const event = async (name: string, school: string | null) => (await w.one(
    `insert into events (slug, name, brand, location_id, event_type, starts_on, ends_on, capacity, registered, published)
     values ($1, $1, 'lvlup', $2, 'camp', $3::date + 20, $3::date + 20, 10, 1, true) returning id::text as id`, [name + Date.now(), school, chicagoToday()],
  )).id as string;
  const kid = await w.kid({ location: 'verona' });
  const [far, near, shared] = [await event('far', 'verona'), await event('near', 'waunakee'), await event('shared', null)];
  const reg = async (eventId: string) => (await w.one(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, 'registered') returning id::text as id`, [eventId, kid.member, kid.family])).id as string;
  const [farReg, sharedReg] = [await reg(far), await reg(shared)];
  const other = await event('other', 'verona');
  const manager = lead(['waunakee']);
  assert.deepEqual([(await call(manager, 'GET', `/v1/events/${far}/roster`)).status, (await call(manager, 'GET', `/v1/events/${near}/roster`)).status, (await call(manager, 'GET', `/v1/events/${shared}/roster`)).status], [404, 200, 200]);
  assert.equal((await call(manager, 'POST', `/v1/events/${far}/registrations/${farReg}/cancel`)).status, 404);
  assert.equal((await call(manager, 'POST', `/v1/events/${far}/register`, { guestName: 'Pat Guest' })).status, 404);
  assert.equal((await call(manager, 'GET', `/v1/events/registrations/${farReg}/targets`)).status, 404);
  const targets = (await call(manager, 'GET', `/v1/events/registrations/${sharedReg}/targets`));
  assert.equal(JSON.stringify(targets.body).includes(other), false, 'another school’s event is not offered');
  assert.equal((await call(manager, 'POST', `/v1/events/registrations/${sharedReg}/move`, { targetEventId: other, confirm: true })).status, 404);
  assert.equal((await w.one('select status from event_registrations where id = $1', [farReg])).status, 'registered');

  const off = () => call(lead(['verona']), 'POST', `/v1/events/${far}/registrations/${farReg}/cancel`);
  assert.equal((await off()).status, 200);
  await off();
  assert.equal((await w.one('select registered from events where id = $1', [far])).registered, 0, 'the seat is given back once');
  const audit = await w.rows(`select actor_email, location_id from audit_log where action = 'registration_cancelled'`);
  assert.deepEqual(audit, [{ actor_email: 'lead@example.test', location_id: 'verona' }]);
});

test('a referral is only moved along by its own school', async () => {
  const kid = await w.kid({ location: 'verona' });
  const invite = (await w.one(`insert into referral_invites (referrer_family_id, location_id, channel, contact) values ($1, 'verona', 'email', 'friend@example.test') returning id::text as id`, [kid.family])).id;
  for (const hook of ['enrolled', 'payment-success']) {
    assert.deepEqual(codeOf(await call(lead(['waunakee']), 'POST', '/v1/referrals/hooks/' + hook, { inviteId: invite })), [404, 'not_found'], hook);
  }
  assert.equal((await w.one('select status from referral_invites where id = $1', [invite])).status, 'sent');
});

test('hours, instructor listings, and videos follow the school and the job', async () => {
  const ops = w.login({ role: 'staff', platformRole: 'ops', email: 'ops@example.test', locationIds: ['waunakee'] });
  const range = 'from=2026-12-01&to=2026-12-31';
  assert.equal((await call(ops, 'GET', `/v1/timeclock/timesheet?locationId=verona&${range}`)).status, 404);
  assert.equal((await call(ops, 'GET', `/v1/timeclock/timesheet?locationId=waunakee&${range}`)).status, 200);
  const worker = (await w.one(`insert into staff_users (email, name) values ('punch@example.test', 'Punch') returning id::text as id`)).id;
  for (const school of ['waunakee', 'verona']) {
    await w.pool.query(`insert into staff_time_punches (staff_id, location_id, clock_in_at, clock_out_at) values ($1, $2, '2026-12-10T18:00:00Z', '2026-12-10T20:00:00Z')`, [worker, school]);
  }
  assert.equal((await call(ops, 'GET', `/v1/timeclock/timesheet?staffId=${worker}&${range}`)).body.totalHours, 2, 'only the hours at this school');
  assert.equal((await call(w.login(), 'GET', `/v1/timeclock/timesheet?staffId=${worker}&${range}`)).body.totalHours, 4);

  const listing = (who: string, locationIds: string[], displayName: string) => call(who, 'POST', '/v1/private-lessons/instructors', { displayName, locationIds, defaultPriceCents: 6000 });
  assert.equal((await listing(coach(), ['waunakee'], 'Coach One')).status, 403);
  assert.equal((await listing(lead(['waunakee']), ['waunakee', 'verona'], 'Lead Two')).status, 403);
  const made = await listing(w.login(), ['verona'], 'Owner Three');
  assert.ok(made.status === 200 || made.status === 201, JSON.stringify(made.body));
  assert.equal((await listing(lead(['waunakee']), ['waunakee'], 'Lead Four')).status, made.status);
  const id = (await w.one(`select id::text as id from private_lesson_instructors where display_name = 'Owner Three'`)).id;
  for (const change of [{ defaultPriceCents: 1 }, { locationIds: ['waunakee'] }]) {
    assert.equal((await call(lead(['waunakee']), 'PATCH', '/v1/private-lessons/instructors/' + id, change)).status, 403);
  }
  assert.equal((await call(coach(), 'POST', '/v1/content', { title: 'Form one', kind: 'video', url: 'https://example.test/v' })).status, 403);
});

test('camp and hold forms are limited by address, email, and in all, but the website’s own proxy is not one visitor', async () => {
  const send = (n: number, ip: string) => call('', 'POST', '/v1/public/hold-cancel', { kind: 'cancel', locationId: 'waunakee', name: 'Pat', email: `p${n}@example.test`, reason: 'moving' }, { ip });
  const probe = await send(0, '203.0.113.40');
  assert.notEqual(probe.status, 429);
  const got = [];
  for (let n = 1; n < 14; n++) got.push((await send(n, '203.0.113.40')).status);
  assert.equal(got.at(-1), 429);
  assert.notEqual((await send(99, '203.0.113.41')).status, 429);

  const limits = (ip: string, email: string) => assertPublicWriteLimits(w.pool as any, {}, { endpoint: 't', ip, email, target: 'all', perTarget: 40 });
  for (let n = 0; n < 20; n++) await limits('2a06:98c0:3600::103', `site${n}@example.test`);
  for (let n = 0; n < 20; n++) await limits(`198.51.100.${n}`, `more${n}@example.test`);
  await assert.rejects(limits('198.51.100.99', 'last@example.test'), (err: any) => err.status === 429);
});

test('a camp sign-up that fails half way leaves nothing behind', async () => {
  const camp = (await w.one(
    `insert into events (slug, name, brand, location_id, event_type, starts_on, ends_on, capacity, registered, published, non_member_price_cents)
     values ('camp-half', 'Camp week', 'goninja', 'goninjaW', 'camp', $1::date + 30, $1::date + 34, 10, 0, true, 17900) returning id::text as id`, [chicagoToday()],
  )).id;
  const broken = {
    query: (sql: string, params: any) => w.pool.query(sql, params),
    connect: async () => {
      const client = await w.pool.connect();
      return { query: (sql: string, params: any) => { if (/insert into camp_registration_items/.test(sql)) throw new Error('lost the database'); return client.query(sql, params); }, release: () => client.release() };
    },
  };
  const send = (pool: any) => handleCampRegistration({
    method: 'POST', parts: ['v1', 'public', 'camps', 'register'], search: new URLSearchParams(), env: {}, pool, clientIp: HERE,
    body: { eventIds: [camp], children: [{ name: 'Riley Sample', age: 8 }], contact: { name: 'Pat Sample', email: 'camp@example.test' } },
  } as any);
  await assert.rejects(send(broken));
  assert.equal((await w.rows('select 1 from camp_registrations')).length, 0);
  assert.equal((await send(w.pool)).status, 201);
});

test('the website lists and accepts only plans an owner put there', async () => {
  const plan = async (name: string, over: { sale?: boolean; cents?: number; old?: boolean } = {}) => (await w.one(
    `insert into plans (location_id, name, program, amount_cents, interval, public_sale, grandfathered) values ('waunakee', $1, 'taekwondo', $2, 'monthly', $3, $4) returning id::text as id`,
    [name, over.cents ?? 15000, over.sale === true, over.old === true],
  )).id as string;
  assert.equal((await w.one(`select column_default from information_schema.columns where table_name = 'plans' and column_name = 'public_sale'`)).column_default, 'false');
  const [open, hidden, old, free] = [await plan('Open', { sale: true }), await plan('Family rate from GymDesk'), await plan('Old rate', { sale: true, old: true }), await plan('Free', { sale: true, cents: 0 })];
  const listed = await call('', 'GET', '/v1/public/enroll/plans?school=waunakee');
  assert.deepEqual(listed.body.plans.map((row: any) => row.planId), [open]);
  const join = (planId: string, n: number) => call('', 'POST', '/v1/public/enroll/member', { school: 'waunakee', planId, term: 'monthly', guardianName: 'Pat Web', email: `web${n}@example.test`, childName: 'Kit Web' });
  for (const [n, id] of [hidden, old, free, 'not-a-plan'].entries()) assert.deepEqual(codeOf(await join(id, n)), [404, 'plan_not_found']);
  assert.equal((await join(open, 9)).status, 201);

  const family = w.login({ role: 'member', platformRole: 'family', familyIds: ['00000000-0000-4000-8000-000000000009'], canFinance: false });
  assert.deepEqual((await call(family, 'GET', '/v1/enroll/plans?locationId=waunakee')).body.plans?.map((row: any) => row.planId) ?? [], [open], 'a family sees no more than the website');
  assert.ok((await call(lead(['waunakee']), 'GET', '/v1/enroll/plans?locationId=waunakee')).body.plans.length >= 3, 'staff still see them all');
});

test('the plan and add-on lists can be filtered by brand', async () => {
  await w.plan('waunakee', 'Standard', 10000);
  for (const kind of ['plans', 'addons']) {
    const res = await call(w.login(), 'GET', `/v1/plan-catalog/${kind}?brand=lvlup`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
});

test('moving a party gives back the old time for the next family', async () => {
  const [from, to] = [await slot(60), await slot(61)];
  const step = (path: string, body: unknown, who = '') => call(who, 'POST', path, body, { env: { AUTHORIZENET_MODE: 'sandbox', AUTHORIZENET_LIVE: '0', BILLING_CHARGES_ENABLED: '0', CRM_TOKEN_SECRET: 'local-secret' } });
  const key = (await hold(from, 'mover@example.test')).body.bookingKey;
  const book = '/v1/public/party-booking/book/' + key;
  assert.equal((await step(book + '/details', { childFirst: 'Riley', childLast: 'Sample', childAge: '8', guestCount: 12 })).status, 200);
  const paid = await step(book + '/pay', { opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-token-sample' } });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  const token = String(paid.body.hostLink).replace(/^\/host\//, '');
  const asked = await step(`/v1/public/party-booking/host/${token}/change`, { kind: 'reschedule', slotId: to });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  const done = await step(`/v1/parties/change-requests/${asked.body.change.id}/approve`, {}, w.login());
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await w.one('select slot_id::text as id from party_bookings where booking_key = $1', [key])).id, to);
  assert.deepEqual([(await w.one('select status::text as s from party_slots where id = $1', [from])).s, (await w.one('select status::text as s from party_slots where id = $1', [to])).s], ['open', 'closed']);
  assert.equal((await hold(from, 'next@example.test')).status, 201);
});
