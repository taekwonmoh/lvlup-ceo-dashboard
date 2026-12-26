import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createSign, type KeyObject } from 'node:crypto';
import type pg from 'pg';
import { signToken } from '../src/auth.ts';
import { assertFinance, assertStaff } from '../src/auth.ts';
import { firebaseActor } from '../src/firebase-identity.ts';
import { verifyFirebaseIdToken } from '../src/firebase-auth.ts';
import {
  createFirebaseVerifier,
  createGoogleCertProvider,
  spkiPemFromX509,
} from '../worker/src/firebase-certs.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';

const PROJECT = 'lvlup-members-app';
const SECRET = 'test-only-secret';

// ---- tiny DER encoder, only enough to wrap a real SPKI in a parseable X.509 ----
function len(n: number): number[] {
  if (n < 0x80) return [n];
  const out: number[] = [];
  while (n > 0) { out.unshift(n & 0xff); n = n >> 8; }
  return [0x80 | out.length, ...out];
}
function tlv(tag: number, content: number[]): number[] {
  return [tag, ...len(content.length), ...content];
}
function ascii(s: string): number[] { return [...s].map(c => c.charCodeAt(0)); }

// Build a structurally-valid (v1) certificate whose SubjectPublicKeyInfo is the real
// SPKI of `publicKey`. The cert's own signature is a dummy — spkiPemFromX509 only
// locates the key, and verifyFirebaseIdToken checks the *token* signature, not the
// cert's, so this exercises the real extraction + RS256 path with no network.
function certPemFor(publicKey: KeyObject): string {
  const spki = [...new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }))];
  const serial = tlv(0x02, [0x01]);
  const sha256WithRsa = tlv(0x30, [...tlv(0x06, [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), ...tlv(0x05, [])]);
  const emptyName = tlv(0x30, []);
  const validity = tlv(0x30, [...tlv(0x17, ascii('250101000000Z')), ...tlv(0x17, ascii('350101000000Z'))]);
  const tbs = tlv(0x30, [...serial, ...sha256WithRsa, ...emptyName, ...validity, ...emptyName, ...spki]);
  const sigValue = tlv(0x03, [0x00, 0xde, 0xad, 0xbe, 0xef]);
  const cert = tlv(0x30, [...tbs, ...sha256WithRsa, ...sigValue]);
  const b64 = Buffer.from(cert).toString('base64').replace(/(.{64})/g, '$1\n');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

function makeKeyPair() {
  return generateKeyPairSync('rsa', { modulusLength: 2048 });
}

function idToken(privateKey: KeyObject, kid: string, claims: Record<string, unknown>, opts: { projectId?: string; expIn?: number } = {}) {
  const projectId = opts.projectId ?? PROJECT;
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: 'uid-' + kid,
    email: claims.email ?? 'person@example.test',
    email_verified: true,
    exp: now + (opts.expIn ?? 600),
    iat: now,
    ...claims,
  })).toString('base64url');
  const sig = createSign('RSA-SHA256').update(`${header}.${payload}`).end().sign(privateKey).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

function certResponse(body: Record<string, string>, maxAge = 3600) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${maxAge}` },
  });
}

// --- spkiPemFromX509 + real RS256 verification ---------------------------------

test('spkiPemFromX509 extracts a usable key and verifies a real token', async () => {
  const { publicKey, privateKey } = makeKeyPair();
  const pem = spkiPemFromX509(certPemFor(publicKey));
  assert.match(pem, /-----BEGIN PUBLIC KEY-----/);
  const token = idToken(privateKey, 'kid-a', { email: 'staff@example.test' });
  const claims = await verifyFirebaseIdToken(token, { projectId: PROJECT, certs: { 'kid-a': pem } });
  assert.equal(claims.email, 'staff@example.test');
});

// --- cert provider: fetch, cache, kid-miss + expiry refetch, stale-on-error ----

test('cert provider caches by Cache-Control and refetches on kid miss or expiry', async () => {
  const { publicKey } = makeKeyPair();
  const cert = certPemFor(publicKey);
  let fetches = 0;
  let clock = 1_000_000;
  let rotated = false;
  const provider = createGoogleCertProvider({
    now: () => clock,
    fetch: (async () => {
      fetches += 1;
      return certResponse(rotated ? { 'kid-2': cert } : { 'kid-1': cert }, 100);
    }) as unknown as typeof fetch,
  });

  await provider.getCerts('kid-1');
  await provider.getCerts('kid-1');
  assert.equal(fetches, 1, 'second call within max-age and known kid is served from cache');

  // A kid the cache does not know forces exactly one refetch even before expiry.
  rotated = true;
  const after = await provider.getCerts('kid-2');
  assert.equal(fetches, 2);
  assert.ok('kid-2' in after);

  // Past max-age, the next call refetches.
  clock += 200_000;
  await provider.getCerts('kid-2');
  assert.equal(fetches, 3);
});

test('cert provider serves the last good certs through a fetch failure', async () => {
  const { publicKey } = makeKeyPair();
  const cert = certPemFor(publicKey);
  let fail = false;
  let clock = 0;
  const provider = createGoogleCertProvider({
    now: () => clock,
    fetch: (async () => {
      if (fail) throw new Error('network down');
      return certResponse({ 'kid-1': cert }, 1);
    }) as unknown as typeof fetch,
  });
  const first = await provider.getCerts('kid-1');
  assert.ok('kid-1' in first);
  fail = true;
  clock += 10_000; // force expiry so it tries to refetch and fails
  const stale = await provider.getCerts('kid-1');
  assert.ok('kid-1' in stale, 'stale certs are returned rather than locking everyone out');
});

// --- firebaseActor claim mapping -----------------------------------------------

test('firebaseActor derives role/scope only from signed custom claims', async () => {
  const { publicKey, privateKey } = makeKeyPair();
  const certs = { k: spkiPemFromX509(certPemFor(publicKey)) };
  const actorFor = async (claims: Record<string, unknown>) =>
    firebaseActor(await verifyFirebaseIdToken(idToken(privateKey, 'k', claims), { projectId: PROJECT, certs }));

  const admin = await actorFor({ email: 'owner@example.test', crm: { role: 'admin' } });
  assert.equal(admin.role, 'admin');
  assert.equal(admin.platformRole, 'owner');
  assert.equal(admin.canFinance, true);
  assert.doesNotThrow(() => assertFinance(admin));

  const lead = await actorFor({ crm: { role: 'staff', platformRole: 'school_lead', schools: ['waunakee', 'nope', 'verona'] } });
  assert.equal(lead.role, 'staff');
  assert.equal(lead.platformRole, 'school_lead');
  assert.deepEqual(lead.locationIds, ['waunakee', 'verona'], 'unknown school ids are dropped');
  assert.equal(lead.canFinance, false);
  assert.throws(() => assertFinance(lead), /Finance/);
  assert.doesNotThrow(() => assertStaff(lead));

  const financeStaff = await actorFor({ crm: { role: 'staff', finance: true, schools: ['eastmad'] } });
  assert.equal(financeStaff.canFinance, true);

  // No crm claim, or a non-staff role value, => unprivileged member, every gate shut.
  for (const claims of [{}, { crm: { role: 'member' } }, { crm: 'nope' }, { crm: { role: 'staff', finance: 'true' } }]) {
    const a = await actorFor(claims as Record<string, unknown>);
    if (JSON.stringify(claims).includes('"finance":"true"')) {
      assert.equal(a.canFinance, false, 'finance must be a real boolean, not a string');
      continue;
    }
    assert.equal(a.role, 'member');
    assert.equal(a.platformRole, 'family');
    assert.deepEqual(a.locationIds, []);
    assert.throws(() => assertStaff(a), /Staff/);
  }
});

// --- end-to-end through the Worker: the local-token lockout --------------------

function flags(extra: Partial<CrmWorkerEnv> = {}): CrmWorkerEnv {
  return {
    AUTHORIZENET_MODE: 'sandbox',
    CRM_ALLOW_LOCAL_TOKENS: '0',
    CRM_TOKEN_SECRET: SECRET,
    FIREBASE_PROJECT_ID: PROJECT,
    ...extra,
  };
}

function localToken(role: 'admin' | 'staff') {
  return signToken({
    role, email: role + '@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null,
    canFinance: role === 'admin',
  }, SECRET);
}

async function call(path: string, env: CrmWorkerEnv, init: { token?: string; verifyFirebase?: any } = {}) {
  const res = await handleWorkerRequest(
    new Request('https://crm.test' + path, {
      headers: { ...(init.token ? { authorization: 'Bearer ' + init.token } : {}), 'content-type': 'application/json' },
    }),
    env, undefined,
    { pool: null as unknown as pg.Pool, verifyFirebase: init.verifyFirebase },
  );
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : {} };
}

test('with local tokens off, only a real Firebase token is accepted', async () => {
  const { publicKey, privateKey } = makeKeyPair();
  const certs = { k: spkiPemFromX509(certPemFor(publicKey)) };
  const verifyFirebase = createFirebaseVerifier({
    projectId: PROJECT,
    certProvider: { getCerts: async () => certs },
  });

  // (1) Prod default: a locally-minted HMAC token is rejected even though a verifier
  //     is wired — it is not a valid Firebase JWT, and no network fetch happens.
  const forged = await call('/v1/me', flags(), { token: localToken('admin'), verifyFirebase });
  assert.equal(forged.status, 401);
  assert.equal(forged.json.error.code, 'unauthorized');

  // (2) A real Firebase staff token authenticates.
  const staffTok = idToken(privateKey, 'k', { email: 'lead@example.test', crm: { role: 'staff', platformRole: 'school_lead', schools: ['waunakee'] } });
  const ok = await call('/v1/me', flags(), { token: staffTok, verifyFirebase });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.role, 'staff');
  assert.equal(ok.json.email, 'lead@example.test');

  // (3) An admin Firebase token carries finance; a verified non-staff user is shut
  //     out of staff routes server-side.
  const adminTok = idToken(privateKey, 'k', { email: 'owner@example.test', crm: { role: 'admin' } });
  const admin = await call('/v1/me', flags(), { token: adminTok, verifyFirebase });
  assert.equal(admin.json.canFinance, true);

  const visitorTok = idToken(privateKey, 'k', { email: 'parent@example.test' });
  const visitorMe = await call('/v1/me', flags(), { token: visitorTok, verifyFirebase });
  assert.equal(visitorMe.status, 200);
  assert.equal(visitorMe.json.role, 'member');
  const visitorRanks = await call('/v1/ranks?program=songahm', flags(), { token: visitorTok, verifyFirebase });
  assert.equal(visitorRanks.status, 403);

  // (4) A tampered Firebase token (payload swapped, signature no longer matches) fails.
  const parts = staffTok.split('.');
  const tampered = parts[0] + '.' + Buffer.from(JSON.stringify({ aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`, sub: 'x', email: 'attacker@example.test', email_verified: true, exp: Math.floor(Date.now() / 1000) + 600, crm: { role: 'admin' } })).toString('base64url') + '.' + parts[2];
  const bad = await call('/v1/me', flags(), { token: tampered, verifyFirebase });
  assert.equal(bad.status, 401);
});

test('local tokens are accepted only when CRM_ALLOW_LOCAL_TOKENS is 1', async () => {
  const token = localToken('staff');
  // Flag on (sandbox/dev): local token works, no Firebase verifier consulted.
  const on = await call('/v1/me', flags({ CRM_ALLOW_LOCAL_TOKENS: '1' }), { token });
  assert.equal(on.status, 200);
  assert.equal(on.json.role, 'staff');
  // Flag off, no Firebase verifier wired at all (e.g. FIREBASE_PROJECT_ID unset):
  // every protected request is denied.
  const off = await call('/v1/me', flags({ FIREBASE_PROJECT_ID: '' }), { token });
  assert.equal(off.status, 401);
});

test('a parent token with no staff claim gets family ids from the directory', async () => {
  const { publicKey, privateKey } = makeKeyPair();
  const certs = { k: spkiPemFromX509(certPemFor(publicKey)) };
  let lookups = 0;
  const verifyFirebase = createFirebaseVerifier({
    projectId: PROJECT,
    certProvider: { getCerts: async () => certs },
    lookupParent: async (email) => {
      lookups += 1;
      if (email !== 'parent@example.test' && email !== 'lead@example.test') return null;
      return { role: 'guardian', familyIds: ['fam_sample', 'fam_other'], memberId: 'mem_sample' };
    },
  });

  const parentTok = idToken(privateKey, 'k', { email: 'parent@example.test' });
  const parent = await call('/v1/me', flags(), { token: parentTok, verifyFirebase });
  assert.equal(parent.status, 200);
  assert.equal(parent.json.role, 'guardian');
  assert.deepEqual(parent.json.familyIds, ['fam_sample', 'fam_other']);
  assert.equal(parent.json.memberId, 'mem_sample');
  assert.equal(parent.json.canFinance, false);
  assert.equal(lookups, 1);

  const unknownTok = idToken(privateKey, 'k', { email: 'visitor@example.test' });
  const unknown = await call('/v1/me', flags(), {
    token: unknownTok,
    verifyFirebase: createFirebaseVerifier({
      projectId: PROJECT,
      certProvider: { getCerts: async () => certs },
      lookupParent: async () => null,
    }),
  });
  assert.equal(unknown.json.role, 'member');
  assert.deepEqual(unknown.json.familyIds, []);
  assert.equal(unknown.json.memberId, null);

  lookups = 0;
  const staffTok = idToken(privateKey, 'k', { email: 'lead@example.test', crm: { role: 'staff', schools: ['waunakee'] } });
  const staff = await call('/v1/me', flags(), { token: staffTok, verifyFirebase });
  assert.equal(staff.json.role, 'staff');
  assert.deepEqual(staff.json.locationIds, ['waunakee']);
  assert.deepEqual(staff.json.familyIds, ['fam_sample', 'fam_other']);
  assert.equal(lookups, 1, 'a staff claim still loads family ids for a parent who is also staff');
});

test('only email_verified true in the signed token marks the sign-in email as verified, on every way to a login', async () => {
  const { publicKey, privateKey } = makeKeyPair();
  const certs = { k: spkiPemFromX509(certPemFor(publicKey)) };
  const staffRow = (email: string) => ({ role: 'staff' as const, email, locationIds: ['goninjaW'], familyIds: [], memberId: null, canFinance: false, platformRole: 'school_lead' as const, exp: 0 });
  const ways = {
    claim: createFirebaseVerifier({ projectId: PROJECT, certProvider: { getCerts: async () => certs } }),
    staffRow: createFirebaseVerifier({ projectId: PROJECT, certProvider: { getCerts: async () => certs }, lookupStaff: async email => staffRow(email) }),
    parent: createFirebaseVerifier({ projectId: PROJECT, certProvider: { getCerts: async () => certs }, lookupParent: async () => ({ role: 'guardian', familyIds: ['fam_sample'], memberId: null }) }),
    parked: createFirebaseVerifier({ projectId: PROJECT, certProvider: { getCerts: async () => certs }, parkedAllowlist: new Set(['lead@example.test']) }),
  };
  const claims = { email: 'Lead@Example.test', crm: { role: 'staff', schools: ['goninjaW'] } };
  for (const [name, verify] of Object.entries(ways)) {
    const actor = await verify(idToken(privateKey, 'k', claims));
    assert.deepEqual([actor.email, actor.emailVerified], ['lead@example.test', true], name);
    // Sign-in still takes a token without the claim, as before. It is only not marked.
    for (const mark of [undefined, null, 'true', 1]) {
      const plain = await verify(idToken(privateKey, 'k', { ...claims, email_verified: mark }));
      assert.deepEqual([plain.email, 'emailVerified' in plain], ['lead@example.test', false], `${name} ${String(mark)}`);
    }
    await assert.rejects(verify(idToken(privateKey, 'k', { ...claims, email_verified: false })), (err: any) => err.status === 401, name);
  }
  // The mark is for the Worker's own checks. /v1/me answers with the keys it had before.
  const me = await call('/v1/me', flags(), { token: idToken(privateKey, 'k', claims), verifyFirebase: ways.claim });
  assert.deepEqual([me.status, me.json.email, 'emailVerified' in me.json], [200, 'lead@example.test', false]);
  assert.deepEqual(Object.keys(me.json).sort(), ['canFinance', 'email', 'exp', 'familyIds', 'locationIds', 'memberId', 'platformRole', 'role', 'roleAssumed']);
});
