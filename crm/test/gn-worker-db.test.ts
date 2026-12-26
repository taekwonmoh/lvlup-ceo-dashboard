/**
 * The Go Ninja side through the Worker, the way the page asks: a sign-in, a path, an answer.
 * Real Postgres, invented people, no network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { actorFromStaffRow } from '../src/staff-access.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { addDate, addStudent, clearGn, closeGn, day, newKey, openGn, pool, putKid, TODAY } from './gn-desk.ts';

const LOGINS = { owner: ['admin', 'owner', []], front: ['staff', 'front_desk', ['goninjaW', 'goninjaV']], coach: ['staff', 'instructor', ['goninjaW']], lvlup: ['staff', 'manager', ['waunakee']] } as const;
type Who = keyof typeof LOGINS;
const env = { AUTHORIZENET_MODE: 'sandbox', BILLING_CHARGES_ENABLED: '0', FIREBASE_PROJECT_ID: 'test' } as unknown as CrmWorkerEnv;
/** The token is the name of the login. Without one, the real check answers. Its rights come from staff_users, as in production. */
const verifyFirebase = async (token: string) => {
  const [role, preset, schools] = LOGINS[token as Who];
  return actorFromStaffRow({ email: `${token}@example.test`, firebase_role: role, dash_role: role === 'admin' ? 'admin' : 'frontdesk', access_preset: preset, active: true, schools: [...schools] } as any, 4_000_000_000);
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
