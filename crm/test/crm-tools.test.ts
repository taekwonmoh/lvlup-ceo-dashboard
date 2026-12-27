/**
 * Newsletter flag, participant lists, and selected session copy.
 * Synthetic names, local database, no send.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_tools_flags';
const SECRET = 'test-only-secret';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAMILY, MEMBER, SESSION, EVENT, LEAD] = [1, 2, 3, 4, 5].map(uuid);

let pool: pg.Pool;
const env = () => ({ AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' }) as unknown as CrmWorkerEnv;

async function api(method: string, path: string, body?: unknown, token?: string) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body == null ? undefined : JSON.stringify(body),
  }), env(), undefined, { pool });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const staff = () => signToken({
  role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true,
} as never, SECRET);

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1)`, [FAMILY]);
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'waunakee', 'Riley', 'Sample', 'active')`, [MEMBER, FAMILY]);
  const guardian = (await pool.query(`insert into guardians (email, first_name, last_name) values ('pat.sample@example.test', 'Pat', 'Sample') returning id`)).rows[0].id;
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [FAMILY, guardian]);
  await pool.query(
    `insert into class_sessions (id, location_id, title, starts_at, ends_at, capacity, status) values ($1, 'waunakee', 'Belt test', '2027-03-20T22:00:00Z', '2027-03-20T23:00:00Z', 20, 'scheduled')`,
    [SESSION],
  );
  await pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`, [SESSION, MEMBER]);
  await pool.query(`insert into leads (id, location_id, guardian_name, email, child_name, source) values ($1, 'waunakee', 'Jordan Guest', 'jordan.guest@example.test', 'Jordan Guest', 'desk')`, [LEAD]);
  await pool.query(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, 'booked')`, [SESSION, LEAD]);
  await pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'cancelled')`, [SESSION, MEMBER]).catch(() => undefined);
  await pool.query(`insert into events (id, location_id, name, event_type) values ($1, 'waunakee', 'Sample clinic', 'clinic')`, [EVENT]);
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, 'registered')`, [EVENT, MEMBER, FAMILY]);
});

after(async () => { await pool.end(); });

test('newsletter, participant email, and session copy start off', async () => {
  const news = await api('POST', '/v1/messages/newsletter', { subject: 'Week', html: '<p>Hi</p>', text: 'Hi', memberIds: [MEMBER], sendId: uuid(9) }, staff());
  assert.equal(news.status, 409);
  const people = await api('GET', '/v1/schedule/sessions/' + SESSION + '/participants', undefined, staff());
  assert.equal(people.status, 409);
  const copy = await api('POST', '/v1/schedule/sessions/copy/preview', { sessionIds: [SESSION], toLocationIds: ['verona'] }, staff());
  assert.equal(copy.status, 409);
});

test('participant lists include guests, drop canceled bookings, and split attended', async () => {
  await pool.query(`update crm_feature_flags set enabled = true where key = 'participant_email'`);
  await pool.query(
    `insert into attendance (session_id, member_id, location_id, attended_on, status, source) values ($1, $2, 'waunakee', '2027-03-20', 'present', 'staff')`,
    [SESSION, MEMBER],
  );
  await pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'waitlist')`, [SESSION, MEMBER]).catch(() => undefined);
  const confirmed = await api('GET', '/v1/schedule/sessions/' + SESSION + '/participants', undefined, staff());
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  assert.equal(confirmed.json.group, 'confirmed');
  assert.equal(confirmed.json.participants.some((row: { kind: string }) => row.kind === 'guest'), true);
  assert.equal(confirmed.json.participants.some((row: { kind: string }) => row.kind === 'member'), true);
  assert.equal(confirmed.json.participants.every((row: { status: string }) => row.status === 'booked'), true);
  const attended = await api('GET', '/v1/schedule/sessions/' + SESSION + '/participants?group=attended', undefined, staff());
  assert.equal(attended.json.participants.length, 1);
  const preview = await api('POST', '/v1/schedule/sessions/' + SESSION + '/participants/email?group=confirmed', {
    subject: 'Class note', body: 'See you Saturday.', sendId: uuid(8), confirm: false,
  }, staff());
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.sent, false);
  assert.equal(preview.json.ready.length >= 2, true);
});

test('session copy preview does not write, and a second copy is skipped', async () => {
  await pool.query(`update crm_feature_flags set enabled = true where key = 'session_copy'`);
  const preview = await api('POST', '/v1/schedule/sessions/copy/preview', { sessionIds: [SESSION], toLocationIds: ['verona'] }, staff());
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.persisted, false);
  const before = Number((await pool.query(`select count(*)::int as n from class_sessions where location_id = 'verona'`)).rows[0].n);
  const copied = await api('POST', '/v1/schedule/sessions/copy', { sessionIds: [SESSION], toLocationIds: ['verona'], confirm: true }, staff());
  assert.equal(copied.status, 200, JSON.stringify(copied.json));
  const after = Number((await pool.query(`select count(*)::int as n from class_sessions where location_id = 'verona'`)).rows[0].n);
  assert.equal(after, before + 1);
  const bookings = Number((await pool.query(`select count(*)::int as n from bookings b join class_sessions s on s.id = b.session_id where s.location_id = 'verona'`)).rows[0].n);
  assert.equal(bookings, 0);
  const again = await api('POST', '/v1/schedule/sessions/copy', { sessionIds: [SESSION], toLocationIds: ['verona'], confirm: true }, staff());
  assert.equal(again.json.copied, 0);
  const cross = await api('POST', '/v1/schedule/sessions/copy/preview', { sessionIds: [SESSION], toLocationIds: ['goninjaW'] }, staff());
  assert.equal(cross.status, 400);
});

test('a copied session keeps the Chicago clock time across daylight saving', async () => {
  await pool.query(`update crm_feature_flags set enabled = true where key = 'session_copy'`);
  const preview = await api('POST', '/v1/schedule/sessions/copy/preview', {
    sessionIds: [SESSION], toLocationIds: ['eastmad'], dates: { [SESSION]: '2027-03-14' },
  }, staff());
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  const row = preview.json.copies[0];
  const clock = new Date(row.startsAt).toLocaleTimeString('en-GB', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hour12: false });
  const day = new Date(row.startsAt).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  assert.equal(day, '2027-03-14');
  assert.equal(clock, '17:00');
});

test('newsletter preview sanitizes HTML and does not send', async () => {
  await pool.query(`update crm_feature_flags set enabled = true where key = 'html_newsletter'`);
  const preview = await api('POST', '/v1/messages/newsletter', {
    subject: 'This week',
    html: '<p>Belt testing</p><img src="https://staff.lvlupma.com/images/lvlup-logo.png" alt="LVLUP"><script>x</script>',
    text: 'Belt testing',
    memberIds: [MEMBER],
    sendId: uuid(7),
  }, staff());
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.sent, false);
  assert.equal(String(preview.json.html).includes('script'), false);
  assert.match(String(preview.json.html), /https:\/\/staff\.lvlupma\.com/);
});
