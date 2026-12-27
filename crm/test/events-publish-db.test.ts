/** Events against a real database: drafts, publishing, honest saves, and no unpaid booking. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const DB = 'crm_events_publish';
const SECRET = 'events-publish-secret';
const env = {
  CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', EVENTS_WRITE_ENABLED: '1', FAMILY_EVENT_WRITE_ENABLED: '1',
  EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', EVENTS_PUBLIC_LIST_ENABLED: '1', BILLING_CHARGES_ENABLED: '1',
};
let pool: any;
let family: any;
const kid: Record<string, string> = {};

const token = (role: string, locationIds: string[], extra = {}) => signToken({
  sub: role, role, email: `${role}@example.test`, locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999, ...extra,
} as any, SECRET);

async function api(method: string, path: string, body: unknown, auth: any) {
  const res = await handleWorkerRequest(new Request('https://crm.example.test' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + (await auth) } : {}) },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  }), env as any, undefined, { pool } as any);
  return { status: res.status, body: await res.json() as any };
}
const lead = () => token('staff', ['waunakee']);
const form = (extra = {}) => ({
  name: 'Buddy Night', eventType: 'Other', locationId: 'waunakee', startsOn: '2027-03-12', startTime: '18:00',
  memberPriceCents: 0, nonMemberPriceCents: 0, capacity: 1, ...extra,
});

before(async () => {
  bootstrapDatabase(DB);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${DB}` });
  await migrate(pool);
  const fam = (await pool.query(`insert into families (display_name) values ('Vale') returning id`)).rows[0].id;
  for (const first of ['Ivy', 'Omar']) {
    kid[first] = (await pool.query(
      `insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', $2, 'Vale', 'active') returning id`, [fam, first],
    )).rows[0].id;
  }
  family = token('guardian', [], { familyIds: [fam] });
});
after(async () => { await pool?.end(); });

test('a new event is a draft until a lead publishes it, and only at their school', async () => {
  const made = await api('POST', '/v1/events/admin', form(), lead());
  assert.equal(made.status, 201);
  assert.equal(made.body.persisted, true);
  assert.equal(made.body.event.published, false);
  const id = made.body.event.id;
  const seen = async () => (await api('GET', '/v1/family/events', null, family)).body.events.some((row: any) => row.id === id);
  assert.equal(await seen(), false);
  assert.equal((await api('GET', '/v1/public/events/' + made.body.event.slug, null, null)).status, 404);
  assert.equal((await api('POST', '/v1/family/event-registrations', { eventId: id, memberIds: [kid.Ivy] }, family)).status, 404);

  assert.equal((await api('PATCH', '/v1/events/admin/' + id, { published: true }, token('staff', ['verona']))).status, 403);
  assert.equal((await api('PATCH', '/v1/events/admin/' + id, { published: true }, token('staff', ['waunakee'], { platformRole: 'front_desk' }))).status, 403);
  assert.equal((await api('PATCH', '/v1/events/admin/' + id, { published: true }, lead())).status, 200);
  assert.equal(await seen(), true);

  const edited = await api('PATCH', '/v1/events/admin/' + id, form({ name: 'Buddy Night Out' }), lead());
  assert.equal(edited.body.event.published, true, 'an edit does not unpublish');
  assert.equal(edited.body.event.slug, made.body.event.slug, 'a shared link keeps working');
});

test('an edit keeps prices tiers and form fields it did not send', async () => {
  const made = await api('POST', '/v1/events/admin', form({
    name: 'Spring Camp', tiers: [{ name: 'Half day', amountCents: 9000 }],
    customFields: [{ key: 'shirt', label: 'Shirt size', type: 'text' }],
  }), lead());
  const id = made.body.event.id;
  await api('PATCH', '/v1/events/admin/' + id, form({ name: 'Spring Camp', capacity: 12 }), lead());
  const row = (await pool.query(`select capacity, jsonb_array_length(custom_fields) as fields, (select count(*)::int from event_price_tiers where event_id = e.id) as tiers from events e where id = $1`, [id])).rows[0];
  assert.deepEqual(row, { capacity: 12, fields: 1, tiers: 1 });
  const listed = (await api('GET', '/v1/desk/events', null, lead())).body.events.find((item: any) => item.id === id);
  assert.equal(listed.published, false);
  assert.equal(listed.tiers[0].amountCents, 9000);
});

test('the last spot goes to one child, and the other is told they are waiting', async () => {
  const id = (await api('POST', '/v1/events/admin', form({ name: 'Open Mat' }), lead())).body.event.id;
  await api('PATCH', '/v1/events/admin/' + id, { published: true }, lead());
  const [a, b] = await Promise.all([kid.Ivy, kid.Omar].map(memberId => api('POST', '/v1/family/event-registrations', { eventId: id, memberIds: [memberId] }, family)));
  const results = [a, b].map(res => (res.body.registration || res.body).results[0].result).sort();
  assert.deepEqual(results, ['registered', 'waitlisted']);
  const row = (await pool.query(`select registered, (select count(*)::int from event_registrations where event_id = e.id) as rows from events e where id = $1`, [id])).rows[0];
  assert.deepEqual(row, { registered: 1, rows: 2 });
  await api('POST', '/v1/family/event-registrations', { eventId: id, memberIds: [kid.Ivy] }, family);
  assert.equal((await pool.query(`select count(*)::int as n from event_registrations where event_id = $1`, [id])).rows[0].n, 2);

  const gone = await api('DELETE', '/v1/events/admin/' + id, {}, lead());
  assert.equal(gone.status, 409);
  assert.match(gone.body.error.message, /signed up/);
});

test('an event or lesson with a fee is never saved without payment', async () => {
  const camp = await api('POST', '/v1/events/admin', form({ name: 'Paid Camp', memberPriceCents: 14900, nonMemberPriceCents: 17900 }), lead());
  await api('PATCH', '/v1/events/admin/' + camp.body.event.id, { published: true }, lead());
  const lesson = (await pool.query(
    `insert into events (name, event_type, location_id, brand, starts_on, price_cents, published, show_in_lvlup_member_portal)
     values ('Private lesson - Open', 'other', 'waunakee', 'lvlup', '2027-03-13', 4000, false, false) returning id`,
  )).rows[0].id;
  for (const [eventId, words] of [[camp.body.event.id, /event is \$149/], [lesson, /lesson is \$40/]] as Array<[string, RegExp]>) {
    const res = await api('POST', '/v1/family/event-registrations', { eventId, memberId: kid.Ivy }, family);
    assert.equal(res.status, 409);
    assert.match(res.body.error.message, words);
    assert.match(res.body.error.message, /Call the school/);
  }
  const guest = await api('POST', '/v1/public/events/' + camp.body.event.slug + '/book', { name: 'Pat Guest', child: 'Kim', age: 8, email: 'pat@example.test' }, null);
  assert.equal(guest.status, 409);
  assert.match(guest.body.error.message, /text \(608\) 200-2480 and say it is for LVLUP Waunakee/);
  assert.doesNotMatch(guest.body.error.message, /call/i, 'the public page never says to call');
  const counts = (await pool.query(`select (select count(*)::int from event_registrations where event_id = any($1)) as signups, (select count(*)::int from leads where lower(email) = 'pat@example.test') as leads`, [[camp.body.event.id, lesson]])).rows[0];
  assert.deepEqual(counts, { signups: 0, leads: 0 });
});

test('a private booking cannot be put on the family list', async () => {
  const id = (await pool.query(
    `insert into events (name, event_type, location_id, brand, starts_on, published, show_in_lvlup_member_portal)
     values ('Birthday party - Vale', 'party', 'waunakee', 'lvlup', '2027-03-14', false, false) returning id`,
  )).rows[0].id;
  assert.equal((await api('PATCH', '/v1/events/admin/' + id, { published: true }, token('admin', []))).status, 409);
});
