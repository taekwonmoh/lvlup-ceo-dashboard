/**
 * What an unsigned visitor can and cannot write: trial seats, leads, party times and signup
 * forms, plus the plain error text a bad link gets. Real Postgres, invented people, no network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_public_writes';
const SECRET = 'test-only-secret';
let pool: pg.Pool;
let seq = 0;

const login = (platformRole: string) => signToken({
  role: platformRole === 'owner' ? 'admin' : 'staff', platformRole, email: platformRole + '@example.test', locationIds: ['waunakee'],
  familyIds: [], memberId: null, canFinance: false,
} as never, SECRET);

async function api(method: string, path: string, body?: unknown, token?: string) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body == null ? undefined : JSON.stringify(body),
  }), { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' } as CrmWorkerEnv, undefined, { pool });
  return { status: res.status, json: await res.json() as any };
}
const count = async (sql: string, params: unknown[] = []) => Number((await pool.query(sql, params)).rows[0].n);
async function trialClass(over: { capacity?: number; status?: string; hours?: number } = {}) {
  const starts = new Date(Date.now() + (over.hours ?? 48 + seq++) * 3600000);
  return String((await pool.query(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status, trial_open, trial_program, age_min, age_max)
     values ('waunakee', 'Trial class', $1, $2, $3, $4, true, 'beginners', 7, 12) returning id`,
    [starts.toISOString(), new Date(starts.getTime() + 2700000).toISOString(), over.capacity ?? 5, over.status || 'scheduled'],
  )).rows[0].id);
}
const trial = (sessionId: string, n: number, over: Record<string, unknown> = {}) => api('POST', '/v1/public/trials', {
  sessionId, guardianName: 'Pat Parent', email: `pat${n}@example.test`, childName: 'Kit Child' + 'abcdefgh'[n], childAge: '7', ...over,
});

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`update first_class_settings set booking_on = true where location_id = 'waunakee'`);
});
beforeEach(() => pool.query(`delete from public_rate_events`));
after(() => pool.end());

test('two visitors cannot both take the last trial seat', async () => {
  const id = await trialClass({ capacity: 1 });
  const got = await Promise.all([trial(id, 1), trial(id, 2)]);
  assert.deepEqual(got.map(r => r.status).sort(), [201, 409]);
  assert.equal(await count(`select count(*)::int n from bookings where session_id = $1`, [id]), 1);
  // The one who missed out is a family the desk can call, not a booked trial.
  assert.deepEqual((await pool.query(`select pipeline_status, count(*)::int n from leads where email in ('pat1@example.test', 'pat2@example.test') group by 1 order by 1`)).rows, [{ pipeline_status: 'new', n: 1 }, { pipeline_status: 'trial_booked', n: 1 }]);
});

test('a trial cannot be booked into a canceled or finished class, or twice for one child', async () => {
  for (const id of [await trialClass({ status: 'cancelled' }), await trialClass({ hours: -2 })]) {
    const got = await trial(id, 3);
    assert.equal(got.status, 409);
    assert.equal(got.json.error.code, 'class_closed');
  }
  const id = await trialClass();
  const first = await trial(id, 4);
  assert.equal(first.status, 201);
  const again = await trial(id, 4, { email: 'PAT4@example.test' });
  assert.equal(again.json.bookingId, first.json.bookingId, 'asking twice is the same spot, not a second one');
  assert.equal((await trial(id, 4, { childName: 'Second Child' })).status, 201, 'a brother or sister is fine');
});

test('one email cannot flood the lead list, and another family still gets through', async () => {
  const send = (email: string) => api('POST', '/v1/public/enroll', { locationId: 'waunakee', guardianName: 'Pat Parent', email, childName: 'Kit Child' });
  const got = [];
  for (let i = 0; i < 14; i++) got.push((await send('flood@example.test')).status);
  assert.equal(got.filter(s => s === 201).length, 12);
  assert.equal(got.at(-1), 429);
  assert.equal((await send('other@example.test')).status, 201);
});

test('a party request needs a real future slot, and one email is limited', async () => {
  const pack = (await pool.query(`insert into party_packages (location_id, name, duration_min, price_cents, deposit_cents) values ('goninjaW', 'Party', 90, 1000, 100) returning id`)).rows[0].id;
  const slot = async (days: number) => (await pool.query(
    `insert into party_slots (location_id, starts_at, ends_at) values ('goninjaW', now() + $1::int * interval '1 day', now() + $1::int * interval '1 day' + interval '1 hour') returning id`, [days],
  )).rows[0].id;
  const book = (slotId: string, hostEmail = 'host@example.test') => api('POST', '/v1/public/goninja/bookings', { slotId, packageId: pack, hostName: 'Pat Host', hostEmail, childName: 'Kit', childAge: '6' });
  assert.equal((await book(await slot(-1))).status, 404);
  assert.equal((await book('nope')).status, 400);
  const got = [];
  for (let i = 1; i <= 13; i++) got.push((await book(await slot(i))).status);
  assert.equal(got.at(-1), 429);
});

test('typing a known parent’s email into a signup form changes nothing about that parent', async () => {
  const guardian = (await pool.query(`insert into guardians (email, first_name, last_name) values ('Known@example.test', 'Real', 'Parent') returning id`)).rows[0].id;
  const family = (await pool.query(`insert into families (display_name) values ('Parent') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [family, guardian]);
  await pool.query(`insert into notification_preferences (guardian_id, marketing) values ($1, false)`, [guardian]);
  await pool.query(`insert into forms (location_id, brand, kind, slug, title, email_optin_enabled) values ('waunakee', 'lvlup', 'trial', 'trial-form', 'Trial', true)`);
  const send = (email: string) => api('POST', '/v1/public/forms/trial-form/submit', { firstName: 'Some', lastName: 'Adult', email, birthDate: '1990-01-01', emailOptIn: true });
  const got = await send('known@example.test');
  assert.equal(got.status, 201, JSON.stringify(got.json));
  assert.equal(got.json.memberId, null);
  assert.equal(await count(`select count(*)::int n from guardian_families where guardian_id = $1`, [guardian]), 1);
  assert.equal(await count(`select count(*)::int n from notification_preferences where guardian_id = $1 and marketing`, [guardian]), 0);
  assert.equal(await count(`select count(*)::int n from leads where email = 'known@example.test'`), 1, 'staff still get the lead');
  const fresh = await send('new.person@example.test');
  assert.ok(fresh.json.memberId);
  assert.equal(await count(`select count(*)::int n from notification_preferences np join guardians g on g.id = np.guardian_id where g.email = 'new.person@example.test' and marketing`), 1);
});

test('a bad link gets plain words, never database text', async () => {
  const owner = login('owner');
  for (const path of ['/v1/members/not-a-uuid', '/v1/families/not-a-uuid/statements?year=abc']) {
    const got = await api('GET', path, undefined, owner);
    assert.equal(got.status, 400, path + ' ' + JSON.stringify(got.json));
    assert.doesNotMatch(got.json.error.message, /uuid|syntax|invalid input/i);
  }
  const broken = { query: () => Promise.reject(Object.assign(new Error('relation "secret_table" is not active'), { code: '42P01' })) };
  const res = await handleWorkerRequest(new Request('https://crm.test/v1/members', { headers: { authorization: 'Bearer ' + owner } }),
    { CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' } as CrmWorkerEnv, undefined, { pool: broken as unknown as pg.Pool });
  assert.equal(res.status, 500);
  assert.equal((await res.json() as any).error.message, 'Something went wrong. Try again.');
});

test('the sample import is for the owner only', async () => {
  for (const role of ['front_desk', 'school_lead', 'coach']) {
    assert.equal((await api('POST', '/v1/imports/gymdesk-staging', {}, login(role))).status, 403, role);
  }
});
