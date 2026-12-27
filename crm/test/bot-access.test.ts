/**
 * Scoped bot credentials. Synthetic data, local database, no messages.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { hashBotToken } from '../src/bot-auth.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_bot_access';
const SECRET = 'test-only-secret';

let pool: pg.Pool;

const env = () => ({
  AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1',
}) as unknown as CrmWorkerEnv;

async function api(method: string, path: string, body?: unknown, token?: string) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body == null ? undefined : JSON.stringify(body),
  }), env(), undefined, { pool });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const owner = () => signToken({
  role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true,
} as never, SECRET);

const desk = () => signToken({
  role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false,
} as never, SECRET);

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
});

after(async () => { await pool.end(); });

test('bot access starts off and staff sign-in still works', async () => {
  const flag = (await pool.query(`select enabled from crm_feature_flags where key = 'bot_access'`)).rows[0];
  assert.equal(flag.enabled, false);
  const refused = await api('GET', '/v1/owner/bots', undefined, owner());
  assert.equal(refused.status, 409);
  const staff = await api('GET', '/v1/crm-flags', undefined, owner());
  assert.equal(staff.status, 200);
  assert.equal(staff.json.flags.waiver_easy_sign, false);
  assert.equal(staff.json.flags.bot_access, false);
});

test('only an owner can create a credential, and the hash is stored', async () => {
  await pool.query(`update crm_feature_flags set enabled = true where key = 'bot_access'`);
  const denied = await api('POST', '/v1/owner/bots', { name: 'Desk bot', schools: ['waunakee'], scopes: ['first_class.read'] }, desk());
  assert.equal(denied.status, 403);
  const schoolAdmin = signToken({
    role: 'admin', platformRole: 'school_lead', email: 'lead@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false,
  } as never, SECRET);
  const adminDenied = await api('POST', '/v1/owner/bots', { name: 'Lead bot', schools: ['waunakee'], scopes: ['first_class.read'] }, schoolAdmin);
  assert.equal(adminDenied.status, 403);
  const made = await api('POST', '/v1/owner/bots', {
    name: 'Desk bot', schools: ['waunakee'], scopes: ['first_class.read', 'first_class.attendance'],
  }, owner());
  assert.equal(made.status, 200, JSON.stringify(made.json));
  assert.equal(made.json.shownOnce, true);
  assert.match(made.json.token, /^lvlupbot_/);
  const stored = (await pool.query(`select token_hash, token_prefix from crm_bot_credentials where id = $1`, [made.json.bot.id])).rows[0];
  assert.equal(stored.token_hash, hashBotToken(made.json.token));
  assert.equal(JSON.stringify(stored).includes(made.json.token), false);
  const listed = await api('GET', '/v1/owner/bots', undefined, owner());
  assert.equal(listed.json.bots[0].token, undefined);
});

test('a bot cannot use a staff route, another school, or an action it was not given', async () => {
  const made = await api('POST', '/v1/owner/bots', {
    name: 'Waunakee reader', schools: ['waunakee'], scopes: ['first_class.read'],
  }, owner());
  const token = made.json.token;
  const staffRoute = await api('GET', '/v1/hold-cancel-requests', undefined, token);
  assert.equal(staffRoute.status, 403);
  const otherSchool = await api('GET', '/v1/bot/first-classes?locationId=verona', undefined, token);
  assert.equal(otherSchool.status, 404);
  const mark = await api('POST', '/v1/bot/first-classes/00000000-0000-4000-8000-000000000099/here', {}, token);
  assert.equal(mark.status, 403);
  const own = await api('GET', '/v1/bot/first-classes?locationId=waunakee', undefined, token);
  assert.equal(own.status, 200, JSON.stringify(own.json));
  const audit = (await pool.query(`select bot_name, action from crm_bot_audit where bot_name = 'Waunakee reader'`)).rows;
  assert.equal(audit.some(row => row.action === 'bot_first_class_read'), true);
});

test('revoke and the off switch stop the bot', async () => {
  const made = await api('POST', '/v1/owner/bots', {
    name: 'Short lived', schools: ['waunakee'], scopes: ['inbox.read'],
  }, owner());
  const revoked = await api('POST', '/v1/owner/bots/' + made.json.bot.id + '/revoke', {}, owner());
  assert.equal(revoked.status, 200);
  const after = await api('GET', '/v1/bot/inbox?locationId=waunakee', undefined, made.json.token);
  assert.equal(after.status, 401);
  await pool.query(`update crm_feature_flags set enabled = false where key = 'bot_access'`);
  const again = await api('POST', '/v1/owner/bots', { name: 'Nope', schools: ['waunakee'], scopes: ['inbox.read'] }, owner());
  assert.equal(again.status, 409);
});

test('feature flag keys still include waiver_easy_sign', async () => {
  const keys = (await pool.query(`select key from crm_feature_flags order by key`)).rows.map(row => row.key);
  for (const key of ['profile_edit', 'member_self_edit', 'waiver_easy_sign', 'bot_access', 'html_newsletter', 'participant_email', 'session_copy', 'party_concierge', 'first_class_followups']) {
    assert.equal(keys.includes(key), true, key);
  }
  const check = (await pool.query(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'crm_feature_flags_key_check'`)).rows[0].def;
  assert.match(check, /waiver_easy_sign/);
  assert.match(check, /public_enroll_checkout/);
});
