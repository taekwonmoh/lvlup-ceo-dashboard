import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import type pg from 'pg';
import { parkedAllowlistAdmin } from '../src/firebase-identity.ts';
import type { FirebaseClaims } from '../src/firebase-auth.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import type { CertProvider } from '../worker/src/firebase-certs.ts';

const PROJECT = 'lvlup-members-app';
const OWNER = 'owner@example.test';
const OTHER = 'other@example.test';

function spkiPem(publicKey: KeyObject): string {
  return publicKey.export({ type: 'spki', format: 'pem' }).toString();
}

function idToken(privateKey: KeyObject, claims: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    aud: PROJECT,
    iss: `https://securetoken.google.com/${PROJECT}`,
    sub: 'uid-parked',
    email: OWNER,
    email_verified: true,
    exp: now + 600,
    iat: now,
    ...claims,
  })).toString('base64url');
  const sig = createSign('RSA-SHA256').update(`${header}.${payload}`).end().sign(privateKey).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

function pair() {
  return generateKeyPairSync('rsa', { modulusLength: 2048 });
}

function certsFor(publicKey: KeyObject): CertProvider {
  const pem = spkiPem(publicKey);
  return { getCerts: async () => ({ k: pem }) };
}

function env(extra: Partial<CrmWorkerEnv> = {}): CrmWorkerEnv {
  return {
    AUTHORIZENET_MODE: 'sandbox',
    BILLING_CHARGES_ENABLED: '0',
    CRM_ALLOW_LOCAL_TOKENS: '0',
    CRM_PARKED: '1',
    CRM_PARKED_ALLOWLIST: 'Owner@example.test',
    FIREBASE_PROJECT_ID: PROJECT,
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

function claims(emailVerified: unknown, email = OWNER): FirebaseClaims {
  return {
    email,
    sub: 'uid-parked',
    aud: PROJECT,
    iss: `https://securetoken.google.com/${PROJECT}`,
    exp: 1,
    claims: { email: email, email_verified: emailVerified },
  };
}

async function call(
  path: string,
  workerEnv: CrmWorkerEnv,
  init: { token?: string; origin?: string; certs: CertProvider; db?: pg.Pool & { queries: number } },
) {
  const headers: Record<string, string> = {};
  if (init.token) headers.authorization = 'Bearer ' + init.token;
  if (init.origin) headers.origin = init.origin;
  const db = init.db || pool();
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, { headers }), workerEnv, undefined, {
    pool: db,
    certProvider: init.certs,
  });
  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
  return { status: res.status, json, headers: res.headers, db };
}

test('parkedAllowlistAdmin requires a boolean verified email on the list', () => {
  const allow = new Set([OWNER]);
  assert.equal(parkedAllowlistAdmin(claims(true), allow)?.role, 'admin');
  assert.equal(parkedAllowlistAdmin(claims(true), allow)?.canFinance, true);
  assert.equal(parkedAllowlistAdmin(claims(true), allow)?.platformRole, 'owner');
  assert.equal(parkedAllowlistAdmin(claims(false), allow), null);
  assert.equal(parkedAllowlistAdmin(claims(undefined), allow), null);
  assert.equal(parkedAllowlistAdmin(claims('true'), allow), null);
  assert.equal(parkedAllowlistAdmin(claims(true, OTHER), allow), null);
});

test('a parked allowlisted Firebase token with no crm claim is an admin', async () => {
  const { publicKey, privateKey } = pair();
  const certs = certsFor(publicKey);
  const token = idToken(privateKey, {});
  const db = pool();
  const me = await call('/v1/me', env(), {
    token,
    origin: 'https://staff.lvlupma.com',
    certs,
    db,
  });
  assert.equal(me.status, 200);
  assert.equal(me.json.role, 'admin');
  assert.equal(me.json.email, OWNER);
  assert.equal(me.json.canFinance, true);
  assert.equal(me.json.platformRole, 'owner');
  assert.deepEqual(me.json.familyIds, []);
  assert.equal(me.headers.get('access-control-allow-origin'), 'https://staff.lvlupma.com');

  const ranks = await call('/v1/ranks?program=songahm', env(), { token, certs });
  assert.equal(ranks.status, 200);

  const staffClaim = idToken(privateKey, { crm: { role: 'staff', schools: ['waunakee'] } });
  const upgraded = await call('/v1/me', env(), { token: staffClaim, certs });
  assert.equal(upgraded.status, 200);
  assert.equal(upgraded.json.role, 'admin');

  const workerOrigin = await call('/v1/me', env(), {
    token,
    origin: 'https://copy.workers.dev',
    certs,
  });
  assert.equal(workerOrigin.status, 200);
  assert.equal(workerOrigin.headers.get('access-control-allow-origin'), null);
});

test('a parked token that is not allowlisted stays refused', async () => {
  const { publicKey, privateKey } = pair();
  const certs = certsFor(publicKey);
  const outsider = await call('/v1/me', env(), { token: idToken(privateKey, { email: OTHER }), certs });
  assert.equal(outsider.status, 403);
  assert.equal(outsider.json.error.code, 'parked');
  assert.equal(outsider.json.role, undefined);

  const staff = await call('/v1/me', env(), {
    token: idToken(privateKey, { email: OTHER, crm: { role: 'staff', schools: ['waunakee'] } }),
    certs,
  });
  assert.equal(staff.status, 403);
  assert.equal(staff.json.error.code, 'parked');
});

test('a parked token with an unverified email is refused', async () => {
  const { publicKey, privateKey } = pair();
  const certs = certsFor(publicKey);
  const unverified = await call('/v1/me', env(), {
    token: idToken(privateKey, { email_verified: false }),
    certs,
  });
  assert.equal(unverified.status, 403);
  assert.equal(unverified.json.error.code, 'parked');

  const omitted = await call('/v1/me', env(), {
    token: idToken(privateKey, { email_verified: undefined }),
    certs,
  });
  assert.equal(omitted.status, 403);
  assert.equal(omitted.json.error.code, 'parked');
});

test('a parked invalid Firebase token is refused', async () => {
  const { publicKey, privateKey } = pair();
  const other = pair();
  const certs = certsFor(publicKey);
  const token = idToken(privateKey, {});
  const parts = token.split('.');
  const tampered = parts[0] + '.' + Buffer.from(JSON.stringify({
    aud: PROJECT,
    iss: `https://securetoken.google.com/${PROJECT}`,
    sub: 'uid-parked',
    email: OWNER,
    email_verified: true,
    exp: Math.floor(Date.now() / 1000) + 600,
    crm: { role: 'admin' },
  })).toString('base64url') + '.' + parts[2];
  const badSig = await call('/v1/me', env(), { token: tampered, certs });
  assert.equal(badSig.status, 403);
  assert.equal(badSig.json.error.code, 'parked');

  const wrongKey = await call('/v1/me', env(), { token: idToken(other.privateKey, {}), certs });
  assert.equal(wrongKey.status, 403);
  assert.equal(wrongKey.json.error.code, 'parked');

  const garbage = await call('/v1/me', env(), { token: 'not-a-token', certs });
  assert.equal(garbage.status, 403);
  assert.equal(garbage.json.error.code, 'parked');
});

test('a parked allowlisted token stays admin when staff lookup is on', async () => {
  const { publicKey, privateKey } = pair();
  const certs = certsFor(publicKey);
  const token = idToken(privateKey, {});
  const db = pool();
  const me = await call('/v1/me', env({ STAFF_ACCESS_LOOKUP_ENABLED: '1' }), { token, certs, db });
  assert.equal(me.status, 200);
  assert.equal(me.json.role, 'admin');
  assert.equal(me.json.canFinance, true);
  assert.deepEqual(me.json.familyIds, []);
});

test('staff lookup replaces a missing claim only when the flag is on', async () => {
  const { publicKey, privateKey } = pair();
  const certs = certsFor(publicKey);
  const token = idToken(privateKey, {});
  const row = {
    email: OWNER,
    active: true,
    firebase_role: 'staff',
    dash_role: 'frontdesk',
    can_finance: false,
    access_preset: 'front_desk',
    access_revenue: false,
    access_billing: true,
    access_payroll: false,
    access_reports: false,
    access_pos: true,
    access_events: true,
    access_messaging: true,
    access_settings: false,
    schools: ['verona'],
  };
  const db = pool();
  (db as { query: (sql: string) => Promise<unknown> }).query = async (sql: string) => {
    db.queries += 1;
    if (String(sql).includes('from staff_users')) return { rows: [row], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const on = await call('/v1/me', env({ CRM_PARKED: '0', STAFF_ACCESS_LOOKUP_ENABLED: '1' }), { token, certs, db });
  assert.equal(on.status, 200);
  assert.equal(on.json.role, 'staff');
  assert.equal(on.json.canFinance, false);
  assert.equal(on.json.access.pos, true);
  assert.equal(on.json.access.revenue, false);
  assert.deepEqual(on.json.locationIds, ['verona']);

  const offDb = pool();
  (offDb as { query: (sql: string) => Promise<unknown> }).query = async () => {
    offDb.queries += 1;
    return { rows: [row], rowCount: 1 };
  };
  const off = await call('/v1/me', env({ CRM_PARKED: '0', STAFF_ACCESS_LOOKUP_ENABLED: '0' }), { token, certs, db: offDb });
  assert.equal(off.status, 200);
  assert.equal(off.json.role, 'member');
  assert.equal(off.json.access, undefined);
});

test('the allowlist does not grant admin when the copy is not parked', async () => {
  const { publicKey, privateKey } = pair();
  const certs = certsFor(publicKey);
  const token = idToken(privateKey, {});
  for (const parked of ['0', '', undefined, 'true'] as const) {
    const workerEnv = env(parked === undefined ? { CRM_PARKED: undefined } : { CRM_PARKED: parked });
    const me = await call('/v1/me', workerEnv, { token, certs });
    assert.equal(me.status, 200, String(parked));
    assert.equal(me.json.role, 'member', String(parked));
    assert.equal(me.json.canFinance, false, String(parked));
    const ranks = await call('/v1/ranks?program=songahm', workerEnv, { token, certs });
    assert.equal(ranks.status, 403, String(parked));
    assert.equal(ranks.json.error.code, 'forbidden', String(parked));
  }

  const staffTok = idToken(privateKey, { crm: { role: 'staff', schools: ['waunakee'] } });
  const staff = await call('/v1/me', env({ CRM_PARKED: '0' }), { token: staffTok, certs });
  assert.equal(staff.status, 200);
  assert.equal(staff.json.role, 'staff');
  assert.equal(staff.json.canFinance, false);

  const bad = await call('/v1/me', env({ CRM_PARKED: '0' }), { token: 'not-a-token', certs });
  assert.equal(bad.status, 401);
  assert.equal(bad.json.role, undefined);
});
