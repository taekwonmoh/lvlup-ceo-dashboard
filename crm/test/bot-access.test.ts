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

test('a bot credential opens the newsletter studio to prepare a draft, and nothing else outside /v1/bot', async () => {
  const made = await api('POST', '/v1/owner/bots', { name: 'Draft writer', schools: ['waunakee'], scopes: ['messages.draft'] }, owner());
  assert.equal(made.status, 200, JSON.stringify(made.json));
  const token = made.json.token;
  const reader = (await api('POST', '/v1/owner/bots', { name: 'No drafts', schools: ['waunakee'], scopes: ['first_class.read'] }, owner())).json.token;

  // The studio has its own switch. While it is off the bot is told so, and nothing is saved.
  const status = await api('GET', '/v1/newsletters/status', undefined, token);
  assert.deepEqual([status.status, status.json.on], [200, false]);
  const early = await api('POST', '/v1/newsletters', { brand: 'lvlup', subject: 'Too early' }, token);
  assert.equal(early.status >= 400 && early.status < 500, true, JSON.stringify(early.json));
  assert.equal((await pool.query(`select count(*)::int as n from newsletter_studio_drafts`)).rows[0].n, 0);

  await pool.query(`update crm_feature_flags set enabled = true where key = 'newsletter_studio'`);
  try {
    const wrongScope = await api('POST', '/v1/newsletters', { brand: 'lvlup', subject: 'Not mine' }, reader);
    assert.deepEqual([wrongScope.status, wrongScope.json.error.code], [403, 'bot_scope']);
    const draft = await api('POST', '/v1/newsletters', { brand: 'lvlup', subject: 'This week at the school' }, token);
    assert.equal(draft.status < 300, true, JSON.stringify(draft.json));
    assert.equal(draft.json.draft.botPrepared, true);
    const send = await api('POST', '/v1/newsletters/' + draft.json.draft.id + '/send', {}, token);
    assert.deepEqual([send.status, send.json.error.code], [403, 'bot_cannot_send']);
    const test = await api('POST', '/v1/newsletters/' + draft.json.draft.id + '/test', {}, token);
    assert.deepEqual([test.status, test.json.error.code], [403, 'bot_cannot_send']);
    assert.equal((await pool.query(`select count(*)::int as n from newsletter_studio_sends`)).rows[0].n, 0);

    // A bot reads nothing about a family in the studio: the routes under /v1/bot strip email and
    // phone, and the preview here must not hand them back.
    const family = (await pool.query(`insert into families (display_name) values ('Studio family') returning id`)).rows[0].id;
    const other = (await pool.query(`insert into families (display_name) values ('Held family') returning id`)).rows[0].id;
    const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', 'Standard', 'taekwondo', 100, 'monthly') returning id`)).rows[0].id;
    for (const [fam, first, last, email] of [[family, 'Quinn', 'Harborview', 'quinn.parent@example.test'], [other, 'Rowan', 'Millbrook', 'rowan.parent@example.test']] as const) {
      const kid = (await pool.query(`insert into members (family_id, location_id, first_name, last_name, birth_date, status) values ($1, 'waunakee', $2, $3, '2016-05-01', 'active') returning id`, [fam, first, last])).rows[0].id;
      const guardian = (await pool.query(`insert into guardians (email, first_name, last_name) values ($1, 'Pat', $2) returning id`, [email, last])).rows[0].id;
      await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [fam, guardian]);
      const membership = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', '2026-01-01', '2026-01-01') returning id`, [fam, plan])).rows[0].id;
      await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, kid]);
    }
    await pool.query(`insert into message_suppressions (channel, address, reason) values ('email', 'rowan.parent@example.test', 'email_unsubscribe')`);
    const audience = { locationIds: ['waunakee'], presets: ['active_taekwondo'], includeMembers: false, includeLeads: false };
    const saved = await api('PATCH', '/v1/newsletters/' + draft.json.draft.id, { html: '<p>Hi {first}, see you at class.</p>', audience }, token);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    // A person sees who the sample is and who is held. That is what the bot must not get.
    const mine = await api('POST', '/v1/newsletters/' + draft.json.draft.id + '/preview', { audience }, owner());
    assert.equal(mine.status, 200, JSON.stringify(mine.json));
    assert.match(JSON.stringify(mine.json), /quinn\.parent@example\.test/);
    assert.match(JSON.stringify(mine.json.held), /rowan\.parent@example\.test/);
    const preview = await api('POST', '/v1/newsletters/' + draft.json.draft.id + '/preview', { audience }, token);
    assert.equal(preview.status, 200, JSON.stringify(preview.json));
    const read = JSON.stringify(preview.json);
    for (const word of ['example.test', 'Quinn', 'Harborview', 'Rowan', 'Millbrook', family, other]) {
      assert.equal(read.includes(word), false, 'the bot preview must not hold ' + word);
    }
    assert.equal(preview.json.sample, null);
    assert.deepEqual(preview.json.held, [{ reason: 'opted_out' }]);
    assert.equal(preview.json.recipientCount, 1, 'the counts are still there');
    assert.match(preview.json.html, /Hi Alex/, 'filled with a made-up person');
    assert.equal(/unsubscribe\?[^"]*quinn/i.test(preview.json.html), false);
    // Only what a draft needs. History holds recipients, images and copies are for people.
    for (const [method, path] of [
      ['GET', '/v1/newsletters/history'], ['GET', '/v1/newsletters/history/' + draft.json.draft.id],
      ['GET', '/v1/newsletters/images/' + draft.json.draft.id], ['POST', '/v1/newsletters/' + draft.json.draft.id + '/duplicate'],
      ['POST', '/v1/newsletters/templates'],
    ] as const) {
      const refused = await api(method, path, method === 'POST' ? { name: 'x' } : undefined, token);
      assert.deepEqual([refused.status, refused.json.error.code], [403, 'bot_scope'], path);
    }
    // A draft cannot name a school the bot was not given.
    const wide = await api('POST', '/v1/newsletters', { brand: 'lvlup', subject: 'Wide', audience: { locationIds: ['verona'] } }, token);
    assert.equal(wide.status, 404, JSON.stringify(wide.json));
    // Every studio action of the bot is written down, and the credential shows it was used.
    const actions = (await pool.query(`select action, entity_id from crm_bot_audit where bot_name = 'Draft writer' order by at`)).rows;
    for (const action of ['bot_newsletter_status', 'bot_newsletter_create', 'bot_newsletter_save', 'bot_newsletter_preview']) {
      assert.equal(actions.some(row => row.action === action), true, action + ' is in the bot audit');
    }
    assert.equal(actions.find(row => row.action === 'bot_newsletter_preview').entity_id, draft.json.draft.id);
    assert.equal(actions.some(row => /send|test|history|duplicate/.test(row.action)), false, 'a refused action is not written as done');
    assert.notEqual((await pool.query(`select last_used_at from crm_bot_credentials where name = 'Draft writer'`)).rows[0].last_used_at, null);
    // The scope name the studio once also accepted cannot be granted, so it opens nothing.
    const dead = await api('POST', '/v1/owner/bots', { name: 'Dead scope', schools: ['waunakee'], scopes: ['newsletter.draft'] }, owner());
    assert.deepEqual([dead.status, dead.json.error.code], [400, 'bad_scope']);
    // The pasted-HTML newsletter of the other pull request is a staff route, like every other one.
    for (const [method, path] of [['POST', '/v1/messages/newsletter'], ['GET', '/v1/messages'], ['GET', '/v1/members'], ['GET', '/v1/owner/bots']] as const) {
      const refused = await api(method, path, method === 'POST' ? {} : undefined, token);
      assert.equal(refused.status, 403, path + ' ' + JSON.stringify(refused.json));
    }
  } finally {
    await pool.query(`update crm_feature_flags set enabled = false where key = 'newsletter_studio'`);
  }
  // With bot access off, the same credential is refused at the studio too.
  await pool.query(`update crm_feature_flags set enabled = false where key = 'bot_access'`);
  try {
    const off = await api('GET', '/v1/newsletters/status', undefined, token);
    assert.deepEqual([off.status, off.json.error.code], [409, 'bot_access_off']);
  } finally {
    await pool.query(`update crm_feature_flags set enabled = true where key = 'bot_access'`);
  }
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
