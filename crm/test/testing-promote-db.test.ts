/** Promote testers against Postgres. Invented people only. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DB = 'crm_testing_promote';
const SECRET = 'test-only-secret';
const env = {
  CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', BELT_TESTING_ENABLED: '1', RANK_EVENT_APPLY_ENABLED: '1',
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

async function person(first: string, belt: string, on: string, program = 'Taekwondo') {
  const id = String((await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, status, program_label, rank_label) values ($1, 'waunakee', $2, 'Hale', '2014-05-01', 'active', $3, 'Old label') returning id`,
    [fam, first, program],
  )).rows[0].id);
  await pool.query(`insert into member_rank_events (member_id, rank_id, awarded_on, source) select $1, id, $3, 'gymdesk_import' from ranks where canonical_id = $2`, [id, belt, on]);
  return id;
}

const beltOf = async (id: string) => (await pool.query(
  `select m.rank_label, (select count(*)::int from member_rank_events where member_id = m.id) as awards
     from members m where id = $1`, [id],
)).rows[0];

before(async () => {
  bootstrapDatabase(DB);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DB}` });
  await migrate(pool);
  fam = String((await pool.query(`insert into families (display_name) values ('Hale') returning id`)).rows[0].id);
});
after(() => pool.end());

test('310 applies twice, stores export columns, and the undo removes only this change', async () => {
  const sql = readFileSync(new URL('../migrations/310_testing_promotions.sql', import.meta.url), 'utf8');
  const undo = readFileSync(new URL('../migrations/undo/310_testing_promotions.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  await pool.query(sql);
  const cols = (await pool.query(`select column_name from information_schema.columns where table_name = 'testing_promotion_results'`)).rows.map(row => row.column_name);
  for (const name of ['current_rank_id', 'new_rank_id', 'test_type', 'outcome', 'test_on', 'location_id']) {
    assert.equal(cols.includes(name), true, name);
  }
  await pool.query(undo);
  await pool.query(undo);
  await pool.query(sql);
});

test('confirm promotes booked testers once, keeps exceptions, and undo restores belts', async () => {
  const white = await person('Ada', 'songahm.white', '2026-03-01');
  const tiger = await person('Noa', 'tiger.green', '2026-03-01', 'Tigers');
  const black = await person('Sloane', 'songahm.bb1', '2025-01-05');
  const miss = await person('Lux', 'songahm.orange', '2026-03-01');
  const eventId = (await api('POST', '/v1/testing-events', { name: 'December belt test', testOn: '2026-06-20', locationId: 'waunakee' })).json.event.id;
  for (const id of [white, tiger, black, miss]) {
    assert.equal((await api('POST', `/v1/testing-events/${eventId}/registrations`, { memberId: id, override: true })).status, 201);
  }

  const review = await api('GET', `/v1/testing-events/${eventId}/promotions`);
  assert.equal(review.status, 200, JSON.stringify(review.json));
  const byName = Object.fromEntries(review.json.testers.map((row: any) => [row.name.split(' ')[0], row]));
  assert.equal(byName.Ada.proposedRankId, 'songahm.orange');
  assert.equal(byName.Noa.proposedRankId, 'songahm.yellow');
  assert.equal(byName.Sloane.proposedRankId, 'songahm.bb2');

  const saved = await api('PUT', `/v1/testing-events/${eventId}/promotions`, {
    testers: [
      { memberId: miss, outcome: 'no_show', testType: 'color', newRankId: 'songahm.orange' },
      { memberId: black, outcome: 'midterm', testType: 'midterm', newRankId: 'songahm.bb1' },
    ],
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));

  const first = await api('POST', `/v1/testing-events/${eventId}/promotions/confirm`, {});
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.alreadyConfirmed, false);
  assert.equal((await beltOf(white)).rank_label, 'Orange');
  assert.equal((await beltOf(tiger)).rank_label, 'Yellow');
  assert.equal((await beltOf(black)).awards, 1);
  assert.equal((await beltOf(miss)).awards, 1);

  const history = (await pool.query(
    `select awarded_by, testing_event_id::text as testing_event_id from member_rank_events where member_id = $1 and source = 'testing'`,
    [white],
  )).rows[0];
  assert.equal(history.awarded_by, 'lead@example.test');
  assert.equal(history.testing_event_id, eventId);

  const exported = (await pool.query(
    `select current_rank_id, new_rank_id, test_type, outcome, test_on::text as test_on, location_id
       from testing_promotion_results where member_id = $1`,
    [tiger],
  )).rows[0];
  assert.deepEqual(exported, {
    current_rank_id: 'tiger.green', new_rank_id: 'songahm.yellow', test_type: 'tiger_to_tkd',
    outcome: 'pass', test_on: '2026-06-20', location_id: 'waunakee',
  });

  const second = await api('POST', `/v1/testing-events/${eventId}/promotions/confirm`, {});
  assert.equal(second.status, 200);
  assert.equal(second.json.alreadyConfirmed, true);
  assert.equal((await beltOf(white)).awards, 2);
  assert.equal(second.json.testers.find((row: any) => row.memberId === white).done, true);

  const undone = await api('POST', `/v1/testing-events/${eventId}/promotions/undo`, {});
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.equal((await beltOf(white)).rank_label, 'White');
  assert.equal((await beltOf(tiger)).rank_label, 'Green');
});

test('a class booking on the belt-test session is on the review, and another school cannot open it', async () => {
  const id = await person('Ben', 'songahm.yellow', '2026-03-01');
  const eventId = (await api('POST', '/v1/testing-events', { name: 'School belt test', testOn: '2026-06-21', locationId: 'waunakee' })).json.event.id;
  const session = (await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, occurrence_on, session_kind)
     values ('waunakee', 'Belt test', '2026-06-21T22:00:00Z', '2026-06-21T23:00:00Z', 40, '2026-06-21', 'belt_test') returning id`,
  )).rows[0].id;
  await pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`, [session, id]);
  const review = await api('GET', `/v1/testing-events/${eventId}/promotions`);
  assert.equal(review.json.testers.some((row: any) => row.memberId === id), true);
  assert.equal((await api('GET', `/v1/testing-events/${eventId}/promotions`, undefined, ['verona'])).status, 404);
});
