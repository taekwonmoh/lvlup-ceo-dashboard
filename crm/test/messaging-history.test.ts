import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createServer } from 'node:http';
import { signToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { createApp } from '../src/server.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const URL = 'postgres://crm:crm@127.0.0.1:5432/crm_msg_history_test';
const SECRET = 'dev-only-secret';
process.env.CRM_TOKEN_SECRET = SECRET;
process.env.AUTHORIZENET_MODE = 'sandbox';
process.env.BILLING_CHARGES_ENABLED = '0';
process.env.AUTOMATION_DELIVERY_ENABLED = '0';
process.env.PUSH_DELIVERY_ENABLED = '0';
process.env.WEBHOOK_DELIVERY_ENABLED = '0';

let pool: pg.Pool;
let base = '';
let close: () => Promise<void>;

function token(role: 'admin' | 'staff', extra: Record<string, unknown> = {}) {
  return signToken({
    role,
    email: role + '@example.test',
    locationIds: ['waunakee'],
    familyIds: [],
    memberId: null,
    canFinance: role === 'admin',
    ...extra,
  }, SECRET);
}

async function api(method: string, path: string, tok?: string) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(tok ? { authorization: 'Bearer ' + tok } : {}), 'content-type': 'application/json' },
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

before(async () => {
  bootstrapDatabase('crm_msg_history_test');
  pool = new pg.Pool({ connectionString: URL });
  await migrate(pool);
  const app = createApp(pool);
  const server = createServer((req, res) => { void app.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  base = 'http://127.0.0.1:' + port;
  close = () => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));

  // Seed one of each source, with explicit timestamps so order is deterministic.
  // Outbound automation email step (oldest).
  const wf = await pool.query(`select id from automation_workflows order by code limit 1`);
  const step = await pool.query(`select id from automation_steps where workflow_id = $1 order by sort_order limit 1`, [wf.rows[0].id]);
  const enr = await pool.query(
    `insert into automation_enrollments (workflow_id, location_id, status) values ($1, 'waunakee', 'active') returning id`,
    [wf.rows[0].id],
  );
  await pool.query(
    `insert into automation_step_runs (enrollment_id, step_id, status, rendered, created_at)
     values ($1, $2, 'sent', $3::jsonb, '2026-12-01T10:00:00-06:00')`,
    [enr.rows[0].id, step.rows[0].id, JSON.stringify({ channel: 'email', subject: 'Welcome aboard', body: 'Hi there' })],
  );
  // Outbound transactional email + SMS.
  await pool.query(
    `insert into transactional_messages (kind, channel, idempotency_key, location_id, status, created_at)
     values ('receipt', 'email', 'hist-key-1', 'waunakee', 'sent', '2026-12-02T10:00:00-06:00')`,
  );
  await pool.query(
    `insert into transactional_messages (kind, channel, idempotency_key, location_id, status, created_at)
     values ('payment_failed', 'sms', 'hist-key-2', 'waunakee', 'sent', '2026-12-03T10:00:00-06:00')`,
  );
  // Inbound SMS reply (newest). Non-numeric fake sender keeps fixtures scan-clean.
  await pool.query(
    `insert into inbound_messages (channel, from_address, body, keyword, received_at)
     values ('sms', 'inbound-sample-sender', 'Thanks, see you Monday', 'none', '2026-12-04T10:00:00-06:00')`,
  );
});

after(async () => {
  if (close) await close();
  if (pool) await pool.end();
});

test('unified history shows outbound email + SMS and inbound SMS, newest first', async () => {
  const admin = token('admin', { locationIds: ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'] });
  const res = await api('GET', '/v1/messages/history', admin);
  assert.equal(res.status, 200);
  const items = res.json.items as Array<Record<string, any>>;
  assert.ok(Array.isArray(items));
  assert.ok(items.length >= 4);

  // Newest first → the inbound SMS reply leads.
  assert.equal(items[0].direction, 'received');
  assert.equal(items[0].channel, 'sms');
  assert.equal(items[0].party, 'inbound-sample-sender');

  const outboundEmail = items.find(i => i.direction === 'sent' && i.channel === 'email');
  const outboundSms = items.find(i => i.direction === 'sent' && i.channel === 'sms');
  const inboundSms = items.find(i => i.direction === 'received' && i.channel === 'sms');
  assert.ok(outboundEmail, 'an outbound email appears');
  assert.ok(outboundSms, 'an outbound SMS appears');
  assert.ok(inboundSms, 'an inbound SMS appears as received');

  // Normalized shape is present.
  for (const field of ['id', 'direction', 'channel', 'subjectOrPreview', 'status', 'at']) {
    assert.ok(field in items[0], 'item has ' + field);
  }
  // Transactional outbound is labeled by kind; recipient is not stored.
  assert.equal(outboundEmail!.subjectOrPreview, 'Payment receipt');
});

test('channel filter narrows to one channel', async () => {
  const admin = token('admin', { locationIds: ['waunakee'] });
  const res = await api('GET', '/v1/messages/history?channel=sms', admin);
  assert.equal(res.status, 200);
  const items = res.json.items as Array<Record<string, any>>;
  assert.ok(items.length >= 2);
  assert.ok(items.every(i => i.channel === 'sms'), 'every item is SMS');
  assert.ok(!items.some(i => i.channel === 'email'), 'no email leaks through');
});

test('direction filter narrows to received only', async () => {
  const admin = token('admin', { locationIds: ['waunakee'] });
  const res = await api('GET', '/v1/messages/history?direction=received', admin);
  assert.equal(res.status, 200);
  const items = res.json.items as Array<Record<string, any>>;
  assert.ok(items.length >= 1);
  assert.ok(items.every(i => i.direction === 'received'), 'every item is received');
});

test('empty history renders cleanly', async () => {
  // No inbound email exists, so received+email is an empty but well-formed page.
  const admin = token('admin', { locationIds: ['waunakee'] });
  const res = await api('GET', '/v1/messages/history?direction=received&channel=email', admin);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.items, []);
  assert.equal(res.json.nextBefore, null);
});

test('history rejects bad filter values and requires staff', async () => {
  const admin = token('admin', { locationIds: ['waunakee'] });
  assert.equal((await api('GET', '/v1/messages/history?channel=carrier-pigeon', admin)).status, 400);
  assert.equal((await api('GET', '/v1/messages/history?direction=sideways', admin)).status, 400);
  // Unauthenticated callers get no history.
  assert.equal((await api('GET', '/v1/messages/history')).status, 401);
});
