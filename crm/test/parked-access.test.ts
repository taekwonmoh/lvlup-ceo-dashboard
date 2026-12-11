import { test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { CrmError } from '../src/errors.ts';
import { sendEmail } from '../src/email-send.ts';
import { sendSms } from '../src/sms-send.ts';
import type { Actor } from '../src/auth.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';

const ALLOW = 'ada@example.test, Blair@example.test, +15555550100';

function actor(role: Actor['role'], email: string): Actor {
  return {
    role,
    email,
    locationIds: ['waunakee'],
    familyIds: [],
    memberId: null,
    canFinance: role === 'admin',
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

function env(extra: Partial<CrmWorkerEnv> = {}): CrmWorkerEnv {
  return {
    AUTHORIZENET_MODE: 'sandbox',
    BILLING_CHARGES_ENABLED: '0',
    CRM_PARKED: '1',
    CRM_PARKED_ALLOWLIST: ALLOW,
    FIREBASE_PROJECT_ID: 'lvlup-members-app',
    ...extra,
  };
}

function pool(): pg.Pool & { queries: number } {
  const stub = {
    queries: 0,
    query: async () => {
      stub.queries += 1;
      return { rows: [], rowCount: 0 };
    },
    connect: async () => {
      throw new Error('connect unused');
    },
  };
  return stub as unknown as pg.Pool & { queries: number };
}

function verifier(map: Record<string, Actor | 'bad'>) {
  return async (token: string) => {
    const found = map[token];
    if (!found || found === 'bad') throw new Error('bad token');
    return found;
  };
}

async function call(
  path: string,
  workerEnv: CrmWorkerEnv,
  init: {
    method?: string;
    token?: string;
    verify?: ReturnType<typeof verifier>;
    pool?: pg.Pool | null;
    body?: string;
    headers?: Record<string, string>;
  } = {},
) {
  const headers: Record<string, string> = { ...(init.headers || {}) };
  if (init.token) headers.authorization = 'Bearer ' + init.token;
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method: init.method || 'GET',
    headers,
    body: init.body,
  }), workerEnv, undefined, {
    pool: init.pool === undefined ? pool() : init.pool,
    verifyFirebase: init.verify,
  });
  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
  return { status: res.status, json };
}

test('parked health and OPTIONS stay open, and health reports parked', async () => {
  const closed = env({ CRM_PARKED_ALLOWLIST: '' });
  const health = await call('/v1/health', closed, { pool: null });
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.parked, true);
  assert.equal(health.json.billingFlag, '0');
  const options = await handleWorkerRequest(new Request('https://crm.test/v1/members', { method: 'OPTIONS' }), closed, undefined, { pool: null });
  assert.equal(options.status, 204);
  const open = await call('/v1/health', env({ CRM_PARKED: '0' }), { pool: null });
  assert.equal(open.status, 200);
  assert.equal(open.json.parked, undefined);
});

test('an empty allowlist still parks staff routes', async () => {
  const closed = env({ CRM_PARKED_ALLOWLIST: ' , ' });
  const members = await call('/v1/members', closed, { token: 'staff', verify: verifier({ staff: actor('staff', 'ada@example.test') }) });
  assert.equal(members.status, 403);
  assert.equal(members.json.error.code, 'parked');
});

test('parked requests require an allowlisted admin or staff Firebase user', async () => {
  const verify = verifier({
    staff: actor('staff', 'Ada@example.test'),
    admin: actor('admin', 'blair@example.test'),
    outsider: actor('staff', 'cam@example.test'),
    guardian: actor('guardian', 'ada@example.test'),
    member: actor('member', 'ada@example.test'),
    bad: 'bad',
  });
  const db = pool();
  const staff = await call('/v1/members', env(), { token: 'staff', verify, pool: db });
  assert.notEqual(staff.status, 403);
  assert.ok(db.queries > 0);

  const admin = await call('/v1/members', env(), { token: 'admin', verify, pool: pool() });
  assert.notEqual(admin.status, 403);

  for (const token of ['outsider', 'guardian', 'member', 'bad', '']) {
    const db2 = pool();
    const res = await call('/v1/members', env(), { token: token || undefined, verify, pool: db2 });
    assert.equal(res.status, 403, token || 'missing');
    assert.equal(res.json.error.code, 'parked');
    assert.equal(db2.queries, 0);
  }

  const local = await call('/v1/members', env({ CRM_ALLOW_LOCAL_TOKENS: '1', CRM_TOKEN_SECRET: 'test-only-secret' }), {
    token: 'not-a-firebase-token',
    verify,
    pool: pool(),
  });
  assert.equal(local.status, 403);
});

test('parked ads intake stays open and keeps its own auth', async () => {
  const closed = env({ CRM_PARKED_ALLOWLIST: '' });
  const members = await call('/v1/members', closed);
  assert.equal(members.status, 403);
  assert.equal(members.json.error.code, 'parked');
  const report = await call('/v1/ads/report', closed);
  assert.equal(report.status, 403);
  assert.equal(report.json.error.code, 'parked');
  const staffFacebook = await call('/v1/leads/facebook', closed, { method: 'POST', body: '{}' });
  assert.equal(staffFacebook.status, 403);
  assert.equal(staffFacebook.json.error.code, 'parked');
  const googleGet = await call('/v1/webhooks/google-ads', closed);
  assert.equal(googleGet.status, 403);

  const facebook = await call('/v1/webhooks/facebook', closed);
  assert.equal(facebook.status, 404);
  assert.equal(facebook.json.error.code, 'not_found');
  const facebookPost = await call('/v1/webhooks/facebook', closed, { method: 'POST', body: '{}' });
  assert.equal(facebookPost.status, 404);

  const signed = await call('/v1/webhooks/facebook', env({ FB_APP_SECRET: 'app-secret-test' }), {
    method: 'POST',
    body: '{}',
    headers: { 'x-hub-signature-256': 'sha256=00' },
  });
  assert.equal(signed.status, 401);
  assert.equal(signed.json.error.code, 'bad_signature');

  const google = await call('/v1/webhooks/google-ads', closed, { method: 'POST', body: '{}' });
  assert.equal(google.status, 404);
  assert.equal(google.json.error.code, 'not_found');
  const googleKey = await call('/v1/webhooks/google-ads', env({ GOOGLE_ADS_WEBHOOK_KEY: 'webhook-key-test' }), {
    method: 'POST',
    body: JSON.stringify({ google_key: 'nope' }),
  });
  assert.equal(googleKey.status, 401);
  assert.equal(googleKey.json.error.code, 'bad_key');

  const intake = await call('/v1/integrations/ads/intake', closed, {
    method: 'POST',
    body: JSON.stringify({ school: 'waunakee', guardianName: 'Sample' }),
  });
  assert.equal(intake.status, 401);
  assert.equal(intake.json.error.code, 'unauthorized');
  const disabled = await call('/v1/integrations/ads/intake', env({ ADS_INTAKE_TOKEN: 'intake-token-test', ADS_INTAKE_ENABLED: '0' }), {
    method: 'POST',
    body: JSON.stringify({ school: 'waunakee', guardianName: 'Sample' }),
    headers: { 'x-ads-intake-token': 'intake-token-test' },
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.json.disabled, true);
  assert.equal(disabled.json.persisted, false);
  const wrongToken = await call('/v1/integrations/ads/intake', env({ ADS_INTAKE_TOKEN: 'intake-token-test' }), {
    method: 'POST',
    body: JSON.stringify({ school: 'waunakee', guardianName: 'Sample' }),
    headers: { 'x-ads-intake-token': 'other-token' },
  });
  assert.equal(wrongToken.status, 401);
});

test('parked view-as-family loads member routes as that family and is audited', async () => {
  const family = '11111111-1111-4111-8111-111111111111';
  const verify = verifier({ admin: actor('admin', 'ada@example.test'), staff: actor('staff', 'blair@example.test') });
  const db = pool();
  const asFamily = await call('/v1/me', env(), {
    token: 'admin',
    verify,
    pool: db,
    headers: { 'x-crm-view-as-family': family },
  });
  assert.equal(asFamily.status, 200);
  assert.equal(asFamily.json.role, 'guardian');
  assert.deepEqual(asFamily.json.familyIds, [family]);
  assert.ok(db.queries >= 1);

  const byQuery = await call('/v1/me?viewAsFamily=' + family, env(), { token: 'staff', verify, pool: pool() });
  assert.equal(byQuery.status, 200);
  assert.equal(byQuery.json.role, 'guardian');

  const open = await call('/v1/me', env({ CRM_PARKED: '0' }), {
    token: 'admin',
    verify,
    pool: pool(),
    headers: { 'x-crm-view-as-family': family },
  });
  assert.equal(open.json.role, 'admin');

  const bad = await call('/v1/me', env(), {
    token: 'admin',
    verify,
    pool: pool(),
    headers: { 'x-crm-view-as-family': 'not-a-family' },
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'bad_family');
});

test('parked email and SMS stay on the allowlist when delivery is on', async () => {
  let sent = 0;
  const sender = async () => {
    sent += 1;
    return { providerMessageId: 'sample' };
  };
  const parked = {
    AUTOMATION_DELIVERY_ENABLED: '1',
    CRM_PARKED: '1',
    CRM_PARKED_ALLOWLIST: ALLOW,
    OUTBOUND_ALLOWED_RECIPIENTS: ALLOW,
    OUTBOUND_MODE: 'test',
  };
  const email = {
    to: 'ada@example.test',
    from: 'desk@example.test',
    subject: 'Hello',
    text: 'Sample',
    kind: 'transactional' as const,
  };
  const ok = await sendEmail(parked, email, { sender });
  assert.equal(ok.sent, true);
  assert.equal(sent, 1);
  await assert.rejects(
    () => sendEmail(parked, { ...email, to: 'cam@example.test' }, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'parked_recipient',
  );
  assert.equal(sent, 1);

  const off = await assert.rejects(
    () => sendEmail({ ...parked, AUTOMATION_DELIVERY_ENABLED: '0' }, { ...email, to: 'cam@example.test' }, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'email_delivery_disabled',
  );
  assert.equal(off, undefined);
  assert.equal(sent, 1);

  const text = await sendSms(parked, { to: '+15555550100', body: 'Hello', kind: 'transactional' }, { sender });
  assert.equal(text.sent, true);
  await assert.rejects(
    () => sendSms(parked, { to: '+15555550199', body: 'Hello', kind: 'transactional' }, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'parked_recipient',
  );
  const open = await sendEmail(
    { AUTOMATION_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', CRM_PARKED: '0' },
    { ...email, to: 'cam@example.test' },
    { sender },
  );
  assert.equal(open.sent, true);
  assert.equal(sent, 3);
});
