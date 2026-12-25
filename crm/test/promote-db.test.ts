/** One promotion path, from testing, events, the profile and bulk. Real Postgres, invented people. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { portalBeltKey } from '../src/member-portal-rank.ts';
import { RANKS } from '../src/ranks.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DB = 'crm_promote';
const SECRET = 'test-only-secret';
const env = {
  CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', BELT_TESTING_ENABLED: '1', RANK_EVENT_APPLY_ENABLED: '1', PROFILE_EDIT_ENABLED: '1',
};
let pool: pg.Pool;
let fam = '';

const token = (locationIds: string[]) => signToken({
  role: 'staff', platformRole: 'school_lead', email: 'lead@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999,
} as never, SECRET);
async function api(method: string, path: string, body?: unknown, schools = ['waunakee']) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token(schools) },
    body: body == null ? undefined : JSON.stringify(body),
  }), env as never, undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}
async function person(first: string, belt: string, on: string, school = 'waunakee', program = 'Taekwondo') {
  const id = String((await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, status, program_label, rank_label) values ($1, $2, $3, 'Vale', '2014-05-01', 'active', $4, 'Old label') returning id`,
    [fam, school, first, program],
  )).rows[0].id);
  await pool.query(`insert into member_rank_events (member_id, rank_id, awarded_on, source) select $1, id, $3, 'gymdesk_import' from ranks where canonical_id = $2`, [id, belt, on]);
  return id;
}
const belt = async (id: string) => (await pool.query(
  `select m.rank_label, (select count(*)::int from member_rank_events where member_id = m.id) as awards,
          (select max(awarded_on)::text from member_rank_events where member_id = m.id) as last from members m where id = $1`, [id],
)).rows[0];

before(async () => {
  bootstrapDatabase(DB);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DB}` });
  await migrate(pool);
  fam = String((await pool.query(`insert into families (display_name) values ('Vale') returning id`)).rows[0].id);
});
after(() => pool.end());

test('every belt in the member app key list exists in the database', async () => {
  const known = new Set((await pool.query(`select belt_system || '|' || rank_key as k from belt_ranks`)).rows.map(row => row.k));
  for (const rank of RANKS) {
    const key = portalBeltKey(rank.canonicalId);
    if (key) assert.ok(known.has(key.system + '|' + key.key), rank.canonicalId);
  }
});

test('promoting at a test moves the belt once, and taking it back restores it', async () => {
  const id = await person('Ivy', 'songahm.yellow', '2026-03-01');
  await pool.query(`insert into member_belt_status (member_id, belt_system, verified_rank_key, stripes_earned) values ($1, 'taekwondo', 'yellow', 3)`, [id]);
  const eventId = (await api('POST', '/v1/testing-events', { name: 'Fall test', testOn: '2026-06-20', locationId: 'waunakee' })).json.event.id;
  const rid = (await api('POST', `/v1/testing-events/${eventId}/registrations`, { memberId: id, override: true })).json.registration.id;
  const path = `/v1/testing-events/${eventId}/registrations/${rid}`;

  const both = await Promise.all([api('PATCH', path, { promoted: true }), api('PATCH', path, { promoted: true })]);
  assert.deepEqual(both.map(res => res.status).sort(), [200, 409]);
  assert.deepEqual(await belt(id), { rank_label: 'Camo - Recommended', awards: 2, last: '2026-06-20' });
  const portal = (await pool.query(`select verified_rank_key, stripes_earned from member_belt_status where member_id = $1`, [id])).rows[0];
  assert.deepEqual(portal, { verified_rank_key: 'camo_recommended', stripes_earned: 0 });
  const shown = (await api('GET', `/v1/desk/members/${id}`)).json;
  assert.match(JSON.stringify(shown), /Camo - Recommended/);

  assert.equal((await api('PATCH', path, { promoted: false })).status, 200);
  assert.deepEqual(await belt(id), { rank_label: 'Yellow', awards: 1, last: '2026-03-01' });
});

test('a student who did not pass, a future test, and an unknown belt promote nobody', async () => {
  const id = await person('Omar', 'songahm.orange', '2026-03-01');
  const past = (await api('POST', '/v1/testing-events', { name: 'Test', testOn: '2026-06-20', locationId: 'waunakee' })).json.event.id;
  const later = (await api('POST', '/v1/testing-events', { name: 'Test', testOn: '2099-06-20', locationId: 'waunakee' })).json.event.id;
  const add = async (eventId: string, nextRank: string) => `/v1/testing-events/${eventId}/registrations/` + (await api('POST', `/v1/testing-events/${eventId}/registrations`, { memberId: id, nextRank, override: true })).json.registration.id;
  const path = await add(past, 'Plaid');
  assert.equal((await api('PATCH', path, { promoted: true })).status, 409);
  assert.equal((await api('PATCH', path, { promoted: true, nextRank: 'Yellow', status: 'not_passed' })).status, 409);
  assert.match((await api('PATCH', await add(later, 'Yellow'), { promoted: true })).json.error.message, /not happened yet/);
  assert.equal((await pool.query(`select bool_or(promoted) as any from testing_registrations where member_id = $1`, [id])).rows[0].any, false);
  assert.equal((await belt(id)).awards, 1);
});

test('event results promote who came, once, and hold a black belt who is not ready', async () => {
  const ivy = await person('Ira', 'songahm.white', '2026-01-05');
  const bb = await person('Bea', 'songahm.bb1', '2025-01-05');
  const absent = await person('Abe', 'songahm.white', '2026-01-05');
  const eventId = String((await pool.query(
    `insert into events (name, event_type, location_id, brand, starts_on, rank_advancement, tournament, published, show_in_lvlup_member_portal)
     values ('Belt test', 'belt_test', 'waunakee', 'lvlup', '2026-06-20', true, true, true, false) returning id`,
  )).rows[0].id);
  for (const id of [ivy, bb, absent]) await pool.query(`insert into event_registrations (event_id, member_id, family_id) values ($1, $2, $3)`, [eventId, id, fam]);
  const attended = [{ memberId: ivy }, { memberId: bb, division: 'champion', requirement: 'tourB' }];
  const first = await api('POST', '/v1/rank-events/results', { eventId, attended });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.persisted, true);
  assert.equal(first.json.skipped[0].memberId, bb);
  assert.equal(first.json.results.filter((row: any) => row.kind === 'rank_advancement').length, 1);
  await api('POST', '/v1/rank-events/results', { eventId, attended });
  assert.deepEqual(await belt(ivy), { rank_label: 'Orange', awards: 2, last: '2026-06-20' });
  assert.equal((await belt(bb)).awards, 1);
  assert.equal((await belt(absent)).awards, 1);

  const stranger = await person('Sam', 'songahm.white', '2026-01-05');
  assert.equal((await api('POST', '/v1/rank-events/results', { eventId, attended: [{ memberId: stranger }] })).status, 409);
  assert.equal((await api('POST', '/v1/rank-events/results', { eventId, attended }, ['verona'])).status, 404);
});

test('one test saved on the roster and on the event moves a student up one belt, in either order', async () => {
  const setup = async (first: string) => {
    const id = await person(first, 'songahm.orange', '2026-03-01');
    const eventId = String((await pool.query(
      `insert into events (name, event_type, location_id, brand, starts_on, rank_advancement, published, show_in_lvlup_member_portal)
       values ('Belt test', 'belt_test', 'waunakee', 'lvlup', '2026-06-20', true, true, false) returning id`,
    )).rows[0].id);
    await pool.query(`insert into event_registrations (event_id, member_id, family_id) values ($1, $2, $3)`, [eventId, id, fam]);
    const testing = (await api('POST', '/v1/testing-events', { name: 'June test', testOn: '2026-06-20', locationId: 'waunakee' })).json.event.id;
    const rid = (await api('POST', `/v1/testing-events/${testing}/registrations`, { memberId: id, override: true })).json.registration.id;
    return {
      id,
      roster: (promoted: boolean) => api('PATCH', `/v1/testing-events/${testing}/registrations/${rid}`, { promoted }),
      event: () => api('POST', '/v1/rank-events/results', { eventId, attended: [{ memberId: id }] }),
    };
  };
  const yellow = { rank_label: 'Yellow', awards: 2, last: '2026-06-20' };

  const a = await setup('Ana');
  assert.equal((await a.roster(true)).json.award.already, false);
  const saved = await a.event();
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.deepEqual(saved.json.already, [{ memberId: a.id, name: 'Ana Vale', to: 'Yellow' }]);
  assert.deepEqual([saved.json.skipped.length, saved.json.results[0].from, saved.json.results[0].to], [0, 'Orange', 'Yellow']);
  assert.deepEqual(await belt(a.id), yellow);
  assert.equal((await a.roster(false)).json.beltKept, false);
  assert.equal((await belt(a.id)).rank_label, 'Orange', 'taking it back gives the belt from before');
  assert.deepEqual((await a.event()).json.already, [], 'and the event can move them up again');
  assert.deepEqual(await belt(a.id), yellow);

  const b = await setup('Bo');
  assert.deepEqual((await b.event()).json.already, []);
  const late = await b.roster(true);
  assert.equal(late.status, 200, JSON.stringify(late.json));
  assert.deepEqual([late.json.award.already, late.json.award.changed, late.json.award.to], [true, false, 'Yellow']);
  assert.deepEqual(await belt(b.id), yellow);
  assert.equal((await b.roster(false)).json.beltKept, true, 'the event gave this belt, so staff are told it stays');
  assert.deepEqual(await belt(b.id), yellow);

  const c = await setup('Cy');
  await Promise.all([c.roster(true), c.event()]);
  assert.deepEqual(await belt(c.id), yellow, 'both at once');
});

test('a belt changed on the profile is what the profile shows, and other edits leave it alone', async () => {
  const id = await person('Kai', 'songahm.green_decided', '2026-02-01');
  const edit = (patch: unknown) => api('POST', '/v1/profile/edit', { memberId: id, patch });
  const changed = await edit({ rank: 'Purple - Recommended' });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
  assert.equal((await belt(id)).rank_label, 'Purple - Recommended');
  await edit({ rank: 'Blue - Recommended' });
  assert.deepEqual({ ...(await belt(id)), last: '' }, { rank_label: 'Blue - Recommended', awards: 2, last: '' }, 'a same-day fix replaces the first try');
  await edit({ rank: 'Blue - Recommended', beltSize: '3' });
  assert.equal((await belt(id)).awards, 2);
  assert.equal((await edit({ rank: 'Sparkle' })).status, 400);
  assert.equal((await belt(id)).rank_label, 'Blue - Recommended');
});

test('bulk promotions stay inside the lead’s schools and save all or none', async () => {
  const mine = await person('Moe', 'songahm.white', '2026-01-05');
  const theirs = await person('Tia', 'songahm.white', '2026-01-05', 'verona');
  const send = (ids: string[]) => api('POST', '/v1/promotions/bulk', { promotions: ids.map(memberId => ({ memberId, canonicalId: 'songahm.orange', awardedOn: '2026-06-20' })) });
  assert.equal((await send([mine, theirs])).status, 404);
  assert.equal((await belt(mine)).awards, 1);
  assert.equal((await send([mine])).status, 201);
  await send([mine]);
  assert.deepEqual(await belt(mine), { rank_label: 'Orange', awards: 2, last: '2026-06-20' });
});
