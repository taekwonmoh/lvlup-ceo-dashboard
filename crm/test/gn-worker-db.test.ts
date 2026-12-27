/**
 * The Go Ninja side through the Worker, the way the page asks: a sign-in, a path, an answer.
 * Real Postgres, invented people, no network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { actorFromStaffRow } from '../src/staff-access.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { addDate, addStudent, clearGn, closeGn, day, newKey, openGn, pool, putKid, TODAY } from './gn-desk.ts';

const LOGINS = {
  owner: ['admin', 'owner', []], front: ['staff', 'front_desk', ['goninjaW', 'goninjaV']], coach: ['staff', 'instructor', ['goninjaW']], lvlup: ['staff', 'manager', ['waunakee']],
  // Payments per school (staff_location_grants.money_access): at the Go Ninja location, at no school, and only at the LVLUP school.
  paid: ['staff', 'manager', ['waunakee', 'goninjaW'], ['waunakee', 'goninjaW']], nowhere: ['staff', 'manager', ['goninjaW'], []], home: ['staff', 'manager', ['waunakee', 'goninjaW'], ['waunakee']],
  // The same three kinds, signed in with an email that Google calls verified (VERIFIED below), for the logins an owner names (232).
  robin: ['staff', 'manager', ['goninjaW'], ['goninjaW']], sam: ['staff', 'manager', ['goninjaW'], []], kim: ['staff', 'manager', ['waunakee', 'goninjaW'], ['waunakee']], lee: ['staff', 'front_desk', ['goninjaW', 'goninjaV']],
} as const;
const VERIFIED = new Set(['robin', 'sam', 'kim', 'lee']);
type Who = keyof typeof LOGINS;
const env = { AUTHORIZENET_MODE: 'sandbox', BILLING_CHARGES_ENABLED: '0', FIREBASE_PROJECT_ID: 'test' } as unknown as CrmWorkerEnv;
/** The token is the name of the login. Without one, the real check answers. Its rights come from staff_users, as in production. */
const verifyFirebase = async (token: string) => {
  const [role, preset, schools, money] = LOGINS[token as Who] as readonly [string, string, readonly string[], (readonly string[])?];
  const actor = actorFromStaffRow({ email: `${token}@example.test`, firebase_role: role, dash_role: role === 'admin' ? 'admin' : 'frontdesk', access_preset: preset, active: true, schools: [...schools],
    // A login with its payments set per school has every switch of a manager on, so only the school decides.
    ...(money ? { money_schools: [...money], ...Object.fromEntries(['revenue', 'billing', 'payroll', 'reports', 'pos', 'events', 'messaging'].map(key => ['access_' + key, true])) } : {}),
  } as any, 4_000_000_000);
  // The real check (worker/src/firebase-certs.ts) puts this mark on after the staff row, from Google's token.
  return VERIFIED.has(token) ? { ...actor, emailVerified: true } : actor;
};
async function ask(who: Who | '', method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string; headers: Headers }> {
  const res = await handleWorkerRequest(new Request('https://crm.test/v1/' + path, {
    method, headers: { origin: 'https://staff.lvlupma.com', 'content-type': 'application/json', ...(who ? { authorization: 'Bearer ' + who } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, undefined, { pool, ...(who ? { verifyFirebase } : { certProvider: { getCerts: async () => { throw new Error('no network in tests'); } } }) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text, headers: res.headers };
}
const code = (reply: { status: number; body: any }) => [reply.status, reply.body?.error?.code];
const turn = (openTo: string) => pool.query(`update crm_sides set open_to = $1`, [openTo]);
const nameLogins = (...emails: string[]) => pool.query(`update crm_sides set also_logins = $1`, [emails]);

before(() => openGn('crm_gn_worker'));
after(closeGn);
beforeEach(clearGn);

test('with the switch off the login answers as before, and every path says it is not on', async () => {
  const week = await addDate();
  for (const setOff of [() => turn('off'), () => pool.query('delete from crm_sides')]) {
    await setOff();
    for (const who of ['owner', 'front'] as const) {
      const me = await ask(who, 'GET', 'staff/me');
      assert.deepEqual([me.status, 'sides' in me.body], [200, false]);
      for (const [method, path] of [['GET', 'goninja/after-school'], ['GET', 'goninja/sessions?side=goninja'], ['GET', `goninja/sessions/${week}`], ['POST', `goninja/sessions/${week}/spots`], ['POST', 'goninja/visits'], ['GET', 'goninja/switches'], ['PUT', 'goninja/switches']] as const) {
        assert.deepEqual(code(await ask(who, method, path, method === 'GET' ? undefined : { was: 40, spots: 41, locationId: 'goninjaW', camps: true })), [404, 'not_on'], `${who} ${path}`);
      }
    }
  }
  assert.equal((await ask('', 'GET', 'goninja/after-school')).status, 401);
});

test('owners first: only an owner has the side, and only an owner turns camps on for a location', async () => {
  await turn('owners');
  await pool.query('delete from gn_settings');
  assert.deepEqual((await ask('owner', 'GET', 'staff/me')).body.sides, { list: ['both', 'lvlup', 'goninja'], start: 'both', goninja: ['goninjaW', 'goninjaV'], lvlup: ['waunakee', 'verona', 'eastmad', 'deforest'], afterSchool: ['goninjaW'], camps: [] });
  assert.equal('sides' in (await ask('front', 'GET', 'staff/me')).body, false);
  assert.deepEqual(code(await ask('front', 'GET', 'goninja/after-school')), [404, 'not_on']);
  assert.deepEqual(code(await ask('owner', 'GET', 'goninja/sessions?side=goninja')), [404, 'not_on']);
  const on = await ask('owner', 'PUT', 'goninja/switches', { locationId: 'goninjaV', camps: true });
  assert.deepEqual([on.status, on.body], [200, { sides: 'owners', camps: { goninjaW: false, goninjaV: true } }]);
  assert.deepEqual((await ask('owner', 'GET', 'staff/me')).body.sides.camps, ['goninjaV']);
});

test('the number of spots is changed by any Go Ninja login, by nobody else, and the page may ask', async () => {
  const week = await addDate({ on: [day(20)] });
  for (let i = 0; i < 3; i += 1) await putKid(week);
  const lower = await ask('coach', 'POST', `goninja/sessions/${week}/spots`, { was: 40, spots: 2 });
  assert.deepEqual([lower.status, lower.body.session.spots, lower.body.session.taken, lower.body.session.words], [200, 2, 3, '3 kids are signed up. Nobody is removed. Sign-up is closed.']);
  assert.equal(lower.headers.get('access-control-allow-origin'), 'https://staff.lvlupma.com');
  const add = { key: newKey(), new: { first: 'Avery', last: 'Sample', age: 7, parentName: 'Jordan Sample', parentPhone: '555 010 0101' } };
  assert.deepEqual(code(await ask('front', 'POST', `goninja/sessions/${week}/kids`, add)), [409, 'full']);
  // The refusal reaches the page with the number as it is now.
  const late = await ask('front', 'POST', `goninja/sessions/${week}/spots`, { was: 40, spots: 50 });
  assert.deepEqual([...code(late), late.body.session.spots], [409, 'changed', 2]);
  assert.match(late.body.error.message, /^coach@example\.test changed this from 40 to 2 at .* Nothing was saved\./);
  assert.equal((await ask('front', 'POST', `goninja/sessions/${week}/spots`, { was: 2, spots: 4 })).status, 200);
  const added = await ask('front', 'POST', `goninja/sessions/${week}/kids`, add);
  assert.deepEqual([added.status, added.body.session.words], [201, 'Full. Sign-up is closed.']);
  assert.deepEqual(code(await ask('lvlup', 'POST', `goninja/sessions/${week}/spots`, { was: 4, spots: 9 })), [404, 'not_on']);
  assert.deepEqual((await ask('owner', 'GET', `goninja/sessions/${week}`)).body.changes.map((row: any) => [row.from, row.to, row.by]), [[2, 4, 'Sam Test'], [40, 2, 'coach@example.test']]);
  const row = added.body.row;
  assert.equal((await ask('front', 'PATCH', `goninja/spots/${row.spotId}`, { version: row.version, arrives: 'Dropped off' })).body.row.arrives, 'Dropped off');
});

test('one child in After School and at Parent Night Out on one day, and a sister at LVLUP who stays out of it', async () => {
  const noa = await addStudent({ first: 'Noa', last: 'Alder' });
  await addStudent({ first: 'Lee', last: 'Alder', locationId: 'waunakee', familyId: noa.familyId, plan: null });
  const night = await addDate({ kind: 'parent_night_out', name: 'Parent Night Out' });
  const verona = await addDate({ kind: 'parent_night_out', name: 'Parent Night Out', locationId: 'goninjaV', on: [day(9)] });
  const spot = (await ask('front', 'POST', `goninja/sessions/${night}/kids`, { key: newKey(), memberId: noa.memberId, version: null })).body.row.spotId;
  const school = await ask('front', 'POST', 'goninja/visits', { program: 'after_school', memberId: noa.memberId });
  assert.equal(school.status, 201);
  assert.deepEqual(code(await ask('front', 'POST', `goninja/visits/${school.body.visit.id}/left`, { name: 'Kim Test' })), [409, 'not_on_list']);
  const left = await ask('front', 'POST', `goninja/visits/${school.body.visit.id}/left`, { name: 'Jordan Alder' });
  assert.deepEqual([left.status, left.body.visit.pickedUpBy, left.body.visit.releasedBy], [200, 'Jordan Alder', 'Sam Test']);
  assert.equal((await ask('front', 'POST', 'goninja/visits', { program: 'session', spotId: spot })).status, 201);
  const [after, list, roster] = [await ask('owner', 'GET', 'goninja/after-school'), await ask('owner', 'GET', 'goninja/sessions?side=goninja'), await ask('owner', 'GET', `goninja/sessions/${night}?on=${TODAY}`)];
  assert.deepEqual([after.body.count, after.body.here, after.body.pickedUp], [1, 0, 1]);
  assert.deepEqual(list.body.sessions.map((row: any) => [row.id, row.here]), [[night, { in: 1, pickedUp: 0 }], [verona, null]]);
  assert.equal(roster.body.kids[0].kid.visit.leftAt, null);
  for (const answer of [after, list, roster]) assert.equal(/"Lee"|"waunakee"/.test(answer.text), false);
  // The front desk of Go Ninja cannot find the sister. An owner can, and adds her on purpose.
  assert.deepEqual((await ask('front', 'GET', 'goninja/kids?q=Lee')).body.kids, []);
  assert.equal((await ask('owner', 'GET', 'goninja/kids?q=Lee')).body.kids.length, 1);
});

test('a login without payments at the Go Ninja location checks children in and out, and reads or writes nothing about money', async () => {
  const noa = await addStudent({ first: 'Noa', last: 'Alder' });
  const week = await addDate();
  const { spotId } = await putKid(week);
  await pool.query(`update gn_spots set paid_how = 'gymdesk', paid_cents = 7000, paid_note = 'Paid in May' where id = $1`, [spotId]);
  const spotNow = async () => (await pool.query(`select paid_how, paid_cents, paid_note, arrives from gn_spots where id = $1`, [spotId])).rows[0];

  // With payments at the location, everything about money is there.
  const full = { after: await ask('paid', 'GET', 'goninja/after-school'), roster: await ask('paid', 'GET', `goninja/sessions/${week}`) };
  assert.deepEqual([full.after.body.may.money, full.after.body.kids[0].tuition.weeklyCents], [true, 12900]);
  assert.deepEqual([full.roster.body.may.paid, full.roster.body.kids[0].paid], [true, { how: 'gymdesk', cents: 7000, note: 'Paid in May' }]);

  for (const who of ['nowhere', 'home'] as const) {
    assert.deepEqual((await ask(who, 'GET', 'staff/me')).body.sides.goninja, ['goninjaW'], who);
    // Every page of the Go Ninja menu opens.
    const after = await ask(who, 'GET', 'goninja/after-school');
    assert.deepEqual([after.status, after.body.count, after.body.may.money, after.body.kids[0].tuition], [200, 1, false, null], who);
    const list = await ask(who, 'GET', 'goninja/sessions?side=goninja');
    assert.deepEqual([list.status, list.body.sessions.length], [200, 1], who);
    assert.equal((await ask(who, 'GET', 'goninja/find?q=Noa')).status, 200, who);
    const roster = await ask(who, 'GET', `goninja/sessions/${week}`);
    assert.deepEqual([roster.status, roster.body.may.paid, roster.body.kids.some((row: any) => row.spotId === spotId), roster.body.kids.filter((row: any) => row.paid !== null)], [200, false, true, []], who);
    for (const answer of [after, list, roster]) assert.equal(/12900|7000|Paid in May|gymdesk|weeklyCents/.test(answer.text), false, who);

    // After School: here, picked up, and undone.
    const here = await ask(who, 'POST', 'goninja/visits', { program: 'after_school', memberId: noa.memberId });
    assert.equal(here.status, 201, `${who} ${here.text}`);
    assert.equal((await ask(who, 'POST', `goninja/visits/${here.body.visit.id}/left`, { name: 'Jordan Alder' })).status, 200, who);
    assert.equal((await ask(who, 'POST', `goninja/visits/${here.body.visit.id}/undo`, { what: 'left' })).status, 200, who);
    await pool.query('delete from gn_visits');
    // A camp: here, a new child, how they get here, and how many fit.
    const camp = await ask(who, 'POST', 'goninja/visits', { program: 'session', spotId });
    assert.equal(camp.status, 201, `${who} ${camp.text}`);
    await pool.query('delete from gn_visits');
    assert.equal((await ask(who, 'POST', `goninja/sessions/${week}/spots`, { was: 40, spots: 41 })).status, 200, who);
    await pool.query(`update gn_sessions set spots = 40 where id = $1`, [week]);
    const child = { new: { first: 'Avery', last: who === 'home' ? 'Home' : 'Sample', age: 7, parentName: 'Jordan Sample', parentPhone: '555 010 0101' } };
    // The page of this login has no Paid box, and sends "not paid yet".
    const added = await ask(who, 'POST', `goninja/sessions/${week}/kids`, { key: newKey(), ...child, paidHow: 'not_paid', paidCents: null, paidNote: '' });
    assert.deepEqual([added.status, added.body.row.paid], [201, null], `${who} ${added.text}`);
    const version = roster.body.kids.find((row: any) => row.spotId === spotId).version;
    const walked = await ask(who, 'PATCH', `goninja/spots/${spotId}`, { version, arrives: 'Walks' });
    assert.deepEqual([walked.status, walked.body.row.arrives, walked.body.row.paid], [200, 'Walks', null], who);

    // Nothing about how it was paid is written, not for a new child and not a guess at what is on file.
    const before = (await pool.query('select count(*)::int as n from gn_spots')).rows[0].n;
    const other = { new: { ...child.new, first: 'Blake' } };
    assert.deepEqual(code(await ask(who, 'POST', `goninja/sessions/${week}/kids`, { key: newKey(), ...other, paidHow: 'gymdesk', paidCents: 7000 })), [403, 'no_money_here'], who);
    assert.deepEqual(code(await ask(who, 'POST', `goninja/sessions/${week}/kids`, { key: newKey(), ...other, paidNote: 'Paid at the desk' })), [403, 'no_money_here'], who);
    assert.equal((await pool.query('select count(*)::int as n from gn_spots')).rows[0].n, before, who);
    for (const guess of [{ paidHow: 'not_paid' }, { paidHow: 'gymdesk' }, { paidCents: 7000 }, { paidNote: 'Paid in May' }]) {
      assert.deepEqual(code(await ask(who, 'PATCH', `goninja/spots/${spotId}`, { version: walked.body.row.version, ...guess })), [403, 'no_money_here'], `${who} ${JSON.stringify(guess)}`);
    }
    assert.deepEqual(await spotNow(), { paid_how: 'gymdesk', paid_cents: 7000, paid_note: 'Paid in May', arrives: 'Walks' }, who);
    await pool.query(`update gn_spots set arrives = null where id = $1`, [spotId]);
  }

  // The rest of the money rule is as before: these logins get no payments page, and the one with payments in Waunakee keeps it there.
  assert.deepEqual(code(await ask('nowhere', 'GET', 'payments')), [403, 'no_money_here']);
  assert.deepEqual(code(await ask('home', 'GET', 'payments?locationId=goninjaW')), [403, 'no_money_here']);
  // With payments at the location the desk writes how it was paid, as before.
  const row = (await ask('paid', 'GET', `goninja/sessions/${week}`)).body.kids.find((one: any) => one.spotId === spotId);
  const note = await ask('paid', 'PATCH', `goninja/spots/${spotId}`, { version: row.version, paidNote: 'Paid in June' });
  assert.deepEqual([note.status, note.body.row.paid], [200, { how: 'gymdesk', cents: 7000, note: 'Paid in June' }]);
});

// ---- 232: single logins an owner names, while the switch is open to the owners only ----

test('owners, with logins named: each named login has the Go Ninja side of its own locations, and nobody else has', async () => {
  await turn('owners');
  // 'paid' is on the list too, but its sign-in has no verified mark. 'lee' is verified and not on the list.
  await nameLogins('robin@example.test', 'sam@example.test', 'kim@example.test', 'paid@example.test');
  try {
    const me = async (who: Who) => (await ask(who, 'GET', 'staff/me')).body;
    assert.deepEqual((await me('robin')).sides, { list: ['goninja'], start: 'goninja', goninja: ['goninjaW'], lvlup: [], afterSchool: ['goninjaW'], camps: ['goninjaW'] });
    assert.deepEqual([(await me('kim')).sides.list, (await me('kim')).sides.lvlup], [['lvlup', 'goninja'], ['waunakee']]);
    assert.deepEqual((await me('owner')).sides.list, ['both', 'lvlup', 'goninja']);
    // Naming a login changes nothing else in its answer: the same keys and values as a login that is not named.
    const { sides: _sides, ...named } = await me('robin');
    await nameLogins('sam@example.test', 'kim@example.test', 'paid@example.test');
    assert.deepEqual(await me('robin'), named);
    await nameLogins('robin@example.test', 'sam@example.test', 'kim@example.test', 'paid@example.test');

    for (const who of ['lee', 'front', 'coach', 'paid', 'nowhere', 'home', 'lvlup'] as const) {
      assert.equal('sides' in await me(who), false, who);
      assert.deepEqual(code(await ask(who, 'GET', 'goninja/after-school')), [404, 'not_on'], who);
      assert.deepEqual(code(await ask(who, 'POST', 'goninja/visits', { program: 'after_school', memberId: '00000000-0000-4000-8000-000000000000' })), [404, 'not_on'], who);
    }

    // What only an owner does stays with the owners.
    for (const who of ['robin', 'sam', 'kim'] as const) {
      assert.deepEqual(code(await ask(who, 'GET', 'goninja/switches')), [403, 'forbidden'], who);
      assert.deepEqual(code(await ask(who, 'PUT', 'goninja/switches', { locationId: 'goninjaW', camps: false })), [403, 'forbidden'], who);
    }
    assert.deepEqual((await ask('owner', 'GET', 'goninja/switches')).body, { sides: 'owners', camps: { goninjaW: true, goninjaV: true } });
    // A location the named login does not have is not there for it.
    const verona = await addDate({ locationId: 'goninjaV' });
    assert.deepEqual(code(await ask('robin', 'GET', `goninja/sessions/${verona}`)), [404, 'not_found']);
    assert.deepEqual(code(await ask('robin', 'POST', `goninja/sessions/${verona}/spots`, { was: 40, spots: 41 })), [404, 'not_found']);

    // Off is off for a named login too, and the list is kept for the day it is on again.
    await turn('off');
    for (const who of ['robin', 'kim', 'owner'] as const) {
      assert.equal('sides' in await me(who), false, who);
      assert.deepEqual(code(await ask(who, 'GET', 'goninja/after-school')), [404, 'not_on'], who);
    }
    await turn('owners');
    assert.deepEqual((await me('robin')).sides.list, ['goninja']);
  } finally {
    await nameLogins();
  }
});

test('a named login sees money on the Go Ninja side only where it has payments at that location', async () => {
  await turn('owners');
  await nameLogins('robin@example.test', 'sam@example.test', 'kim@example.test');
  try {
    const noa = await addStudent({ first: 'Noa', last: 'Alder' });
    const week = await addDate();
    const { spotId } = await putKid(week);
    await pool.query(`update gn_spots set paid_how = 'gymdesk', paid_cents = 7000, paid_note = 'Paid in May' where id = $1`, [spotId]);

    // Payments at the Go Ninja location: the weekly tuition and how a camp was paid are there.
    const after = await ask('robin', 'GET', 'goninja/after-school');
    assert.deepEqual([after.status, after.body.may.money, after.body.kids[0].tuition.weeklyCents], [200, true, 12900]);
    const roster = await ask('robin', 'GET', `goninja/sessions/${week}`);
    assert.deepEqual([roster.body.may.paid, roster.body.kids[0].paid], [true, { how: 'gymdesk', cents: 7000, note: 'Paid in May' }]);

    // Payments at no school, or only at the LVLUP school: the lists and the check-in, and nothing about money.
    for (const who of ['sam', 'kim'] as const) {
      const list = await ask(who, 'GET', 'goninja/after-school');
      assert.deepEqual([list.status, list.body.count, list.body.may.money, list.body.kids[0].tuition], [200, 1, false, null], who);
      const camp = await ask(who, 'GET', `goninja/sessions/${week}`);
      assert.deepEqual([camp.status, camp.body.may.paid, camp.body.kids.filter((row: any) => row.paid !== null)], [200, false, []], who);
      for (const answer of [list, camp]) assert.equal(/12900|7000|Paid in May|gymdesk|weeklyCents/.test(answer.text), false, who);
      const here = await ask(who, 'POST', 'goninja/visits', { program: 'after_school', memberId: noa.memberId });
      assert.equal(here.status, 201, `${who} ${here.text}`);
      assert.equal((await ask(who, 'POST', `goninja/visits/${here.body.visit.id}/left`, { name: 'Jordan Alder' })).status, 200, who);
      await pool.query('delete from gn_visits');
      const version = camp.body.kids.find((row: any) => row.spotId === spotId).version;
      assert.deepEqual(code(await ask(who, 'PATCH', `goninja/spots/${spotId}`, { version, paidNote: 'Paid in June' })), [403, 'no_money_here'], who);
      assert.deepEqual(code(await ask(who, 'GET', 'payments?locationId=goninjaW')), [403, 'no_money_here'], who);
      const today = await ask(who, 'GET', 'desk/today?side=goninja');
      assert.equal(today.status, 200, who);
      assert.equal(today.body.revenueCents, null, who);
      assert.equal('revenueCents' in today.body.months[0], false, who);
      assert.equal(/"revenueCents":\s*[1-9]/.test(today.text), false, who);
    }
    const paidToday = await ask('robin', 'GET', 'desk/today?side=goninja');
    assert.equal(paidToday.status, 200);
    assert.equal(typeof paidToday.body.revenueCents, 'number');
    assert.deepEqual(code(await ask('lvlup', 'GET', 'desk/today?side=goninja')), [404, 'not_found']);
    assert.deepEqual((await pool.query(`select paid_how, paid_cents, paid_note from gn_spots where id = $1`, [spotId])).rows[0], { paid_how: 'gymdesk', paid_cents: 7000, paid_note: 'Paid in May' });
  } finally {
    await nameLogins();
  }
});

test('a database from before 232 answers every login as before: the owners have the switch, and nobody is named', async () => {
  await turn('owners');
  await nameLogins('robin@example.test');
  await pool.query('alter table crm_sides drop column also_logins');
  try {
    const owner = await ask('owner', 'GET', 'staff/me');
    assert.deepEqual([owner.status, owner.body.sides.list], [200, ['both', 'lvlup', 'goninja']]);
    assert.equal((await ask('owner', 'GET', 'goninja/after-school')).status, 200);
    for (const who of ['front', 'coach', 'lvlup', 'robin', 'lee'] as const) {
      const me = await ask(who, 'GET', 'staff/me');
      assert.deepEqual([me.status, me.body.email, 'sides' in me.body], [200, `${who}@example.test`, false], who);
      assert.deepEqual(code(await ask(who, 'GET', 'goninja/after-school')), [404, 'not_on'], who);
    }
    await turn('staff');
    assert.deepEqual((await ask('front', 'GET', 'staff/me')).body.sides.list, ['goninja']);
    await turn('off');
    for (const who of ['owner', 'front'] as const) assert.deepEqual([(await ask(who, 'GET', 'staff/me')).status, 'sides' in (await ask(who, 'GET', 'staff/me')).body], [200, false], who);
  } finally {
    await pool.query(readFileSync(new URL('../migrations/232_sides_named_logins.sql', import.meta.url), 'utf8'));
  }
  await turn('owners');
  assert.equal('sides' in (await ask('robin', 'GET', 'staff/me')).body, false, 'the new column is empty');
});
