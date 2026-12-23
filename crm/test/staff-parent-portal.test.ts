/**
 * Staff or owner who is also a parent.
 * Mocked SQL and synthetic names only. No live database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createSign, type KeyObject } from 'node:crypto';
import { signToken, type Actor } from '../src/auth.ts';
import { applyParentMatch, familyHouseholdActor } from '../src/parent-identity.ts';
import { actorFromStaffRow } from '../src/staff-access.ts';
import { familyScopedMemberList, staffCrmRequest } from '../src/portal-scope.ts';
import { loadPortalRanks } from '../src/member-portal-rank.ts';
import { createFirebaseVerifier, spkiPemFromX509 } from '../worker/src/firebase-certs.ts';
import { dispatchCrm } from '../worker/src/routes.ts';

const SECRET = 'test-only-secret';
const PROJECT = 'lvlup-members-app';
const FAMILY = '00000000-0000-4000-8000-00000000f101';
const OTHER_FAMILY = '00000000-0000-4000-8000-00000000f202';
const CHILD_A = '00000000-0000-4000-8000-00000000a101';
const CHILD_B = '00000000-0000-4000-8000-00000000a102';
const OTHER_KID = '00000000-0000-4000-8000-00000000a201';
const NINJA_KID = '00000000-0000-4000-8000-00000000a301';
const LVLUP_MISLABEL = '00000000-0000-4000-8000-00000000a401';

type Row = Record<string, unknown>;

function token(role: Actor['role'], extra: Partial<Actor> = {}) {
  return signToken({
    role,
    email: role + '@example.test',
    locationIds: role === 'staff' ? ['waunakee'] : [],
    familyIds: [],
    memberId: null,
    canFinance: role === 'admin',
    ...extra,
  }, SECRET);
}

function mockPool() {
  const members: Record<string, Row> = {
    [CHILD_A]: {
      id: CHILD_A, family_id: FAMILY, location_id: 'waunakee', first_name: 'Ada', last_name: 'Sample',
      status: 'active', plan_name: 'Core',
    },
    [CHILD_B]: {
      id: CHILD_B, family_id: FAMILY, location_id: 'verona', first_name: 'Ben', last_name: 'Sample',
      status: 'active', plan_name: 'Core',
    },
    [OTHER_KID]: {
      id: OTHER_KID, family_id: OTHER_FAMILY, location_id: 'eastmad', first_name: 'Alex', last_name: 'Sample',
      status: 'active', plan_name: 'Core',
    },
    [NINJA_KID]: {
      id: NINJA_KID, family_id: OTHER_FAMILY, location_id: 'goninjaW', first_name: 'Riley', last_name: 'Sample',
      status: 'active', plan_name: 'Core', rank_label: 'Recruit',
    },
    [LVLUP_MISLABEL]: {
      id: LVLUP_MISLABEL, family_id: OTHER_FAMILY, location_id: 'waunakee', first_name: 'Jordan', last_name: 'Sample',
      status: 'active', plan_name: 'Core', rank_label: 'Recruit',
    },
  };

  const query = async (sql: string, params: unknown[] = []) => {
    const q = sql.toLowerCase().replace(/\s+/g, ' ').trim();
    const empty = { rows: [] as Row[], rowCount: 0 };
    if (q.includes('from families where id')) {
      const id = String(params[0]);
      return { rows: [{ id, display_name: 'Sample Family' }], rowCount: 1 };
    }
    if (q.includes('from members where family_id')) {
      const id = String(params[0]);
      const rows = Object.values(members).filter(row => row.family_id === id);
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from members m') && q.includes('where m.id')) {
      const row = members[String(params[0])];
      return row ? { rows: [{ ...row }], rowCount: 1 } : empty;
    }
    if (q.includes('from members m')) {
      const locationId = params[0] ? String(params[0]) : '';
      const rows = Object.values(members).filter(row => !locationId || row.location_id === locationId);
      return { rows, rowCount: rows.length };
    }
    if (q.includes('rank_label') && q.includes('from members')) {
      const ids = (params[0] as string[]) || [];
      const rows = ids.map(id => ({
        id,
        rank_label: members[id]?.rank_label ?? null,
        location_id: members[id]?.location_id ?? null,
      }));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from members where id = any')) {
      const ids = (params[0] as string[]) || [];
      const rows = ids.map(id => members[id]).filter(Boolean);
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from members where id =')) {
      const row = members[String(params[0])];
      return row ? { rows: [{ ...row }], rowCount: 1 } : empty;
    }
    return empty;
  };

  return { query, connect: async () => ({ query, release() {} }) };
}

async function call(path: string, pool: ReturnType<typeof mockPool>, tok: string, headers: Record<string, string> = {}) {
  return dispatchCrm({
    method: 'GET',
    url: new URL('https://crm.test' + path),
    authorization: 'Bearer ' + tok,
    origin: headers.origin || '',
    referer: headers.referer || '',
    portalHeader: headers.portal || '',
    readBody: async () => '',
    pool: pool as never,
    env: {
      AUTHORIZENET_MODE: 'sandbox',
      BILLING_CHARGES_ENABLED: '0',
      AUTOMATION_DELIVERY_ENABLED: '0',
      PUSH_DELIVERY_ENABLED: '0',
      WEBHOOK_DELIVERY_ENABLED: '0',
      QBO_ENABLED: '0',
    },
    tokenSecret: SECRET,
    allowLocalTokens: true,
  });
}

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
function certPemFor(publicKey: KeyObject): string {
  const spki = [...new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }))];
  const serial = tlv(0x02, [0x01]);
  const sha256WithRsa = tlv(0x30, [...tlv(0x06, [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), ...tlv(0x05, [])]);
  const emptyName = tlv(0x30, []);
  const validity = tlv(0x30, [...tlv(0x17, ascii('250101000000Z')), ...tlv(0x17, ascii('350101000000Z'))]);
  const tbs = tlv(0x30, [
    ...tlv(0xa0, tlv(0x02, [0x02])),
    ...serial,
    ...sha256WithRsa,
    ...emptyName,
    ...validity,
    ...emptyName,
    ...spki,
  ]);
  const der = tlv(0x30, [...tbs, ...sha256WithRsa, ...tlv(0x03, [0x00, 0x00])]);
  const b64 = Buffer.from(der).toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}
function idToken(privateKey: KeyObject, kid: string, extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    aud: PROJECT,
    iss: `https://securetoken.google.com/${PROJECT}`,
    sub: 'uid-staff-parent',
    email: 'owner@example.test',
    email_verified: true,
    exp: now + 600,
    iat: now,
    ...extra,
  })).toString('base64url');
  const sig = createSign('RSA-SHA256').update(`${header}.${payload}`).end().sign(privateKey).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

test('staff lookup keeps the staff role and attaches parent family ids', async () => {
  const staff = actorFromStaffRow({
    email: 'owner@example.test',
    active: true,
    firebase_role: 'admin',
    dash_role: 'admin',
    access_preset: 'owner',
    access_revenue: true,
    schools: [],
  }, 9_999_999_999);
  assert.equal(staff.role, 'admin');
  assert.deepEqual(staff.familyIds, []);
  const matched = applyParentMatch(staff, { role: 'guardian', familyIds: [FAMILY], memberId: null });
  assert.equal(matched.role, 'admin');
  assert.deepEqual(matched.familyIds, [FAMILY]);
  assert.equal(matched.canFinance, staff.canFinance);

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const certs = { k: spkiPemFromX509(certPemFor(publicKey)) };
  const verify = createFirebaseVerifier({
    projectId: PROJECT,
    certProvider: { getCerts: async () => certs },
    lookupStaff: async () => staff,
    lookupParent: async (email) => {
      assert.equal(email, 'owner@example.test');
      return { role: 'guardian', familyIds: [FAMILY], memberId: null };
    },
  });
  const actor = await verify(idToken(privateKey, 'k'));
  assert.equal(actor.role, 'admin');
  assert.deepEqual(actor.familyIds, [FAMILY]);
  assert.equal(actor.canFinance, true);
});

test('Members Portal returns only the staff-parent household', async () => {
  const pool = mockPool();
  const owner = token('admin', { familyIds: [FAMILY], email: 'owner@example.test' });
  const portal = await call('/v1/members', pool, owner);
  assert.equal(portal.status, 200, JSON.stringify(portal.body));
  const ids = ((portal.body as { members: Row[] }).members || []).map(row => row.id).sort();
  assert.deepEqual(ids, [CHILD_A, CHILD_B].sort());
  assert.equal(ids.includes(OTHER_KID), false);
  assert.equal(ids.includes(NINJA_KID), false);

  const scoped = await call('/v1/members?scope=family', pool, owner);
  const scopedIds = ((scoped.body as { members: Row[] }).members || []).map(row => row.id).sort();
  assert.deepEqual(scopedIds, [CHILD_A, CHILD_B].sort());
});

test('Staff CRM All Schools and one school still return the staff roster', async () => {
  const pool = mockPool();
  const owner = token('admin', { familyIds: [FAMILY], email: 'owner@example.test' });
  const all = await call('/v1/members?scope=staff', pool, owner, { origin: 'https://staff.lvlupma.com' });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  const allIds = ((all.body as { members: Row[] }).members || []).map(row => row.id);
  assert.equal(allIds.includes(CHILD_A), true);
  assert.equal(allIds.includes(OTHER_KID), true);
  assert.equal(allIds.includes(NINJA_KID), true);

  const one = await call('/v1/members?scope=staff&locationId=waunakee', pool, owner, { origin: 'https://staff.lvlupma.com' });
  const oneIds = ((one.body as { members: Row[] }).members || []).map(row => row.id);
  assert.equal(oneIds.includes(CHILD_A), true);
  assert.equal(oneIds.includes(LVLUP_MISLABEL), true);
  assert.equal(oneIds.includes(CHILD_B), false);
  assert.equal(oneIds.includes(NINJA_KID), false);

  const originOnly = await call('/v1/members', pool, owner, { origin: 'https://staff.lvlupma.com' });
  const originIds = ((originOnly.body as { members: Row[] }).members || []).map(row => row.id);
  assert.equal(originIds.includes(OTHER_KID), true);
});

test('family booking routes use the staff-parent household', async () => {
  const pool = mockPool();
  const owner = token('admin', { familyIds: [FAMILY], email: 'owner@example.test' });
  const listed = await call('/v1/family/reservations', pool, owner);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const staffOnly = token('admin', { familyIds: [], email: 'desk@example.test' });
  const denied = await call('/v1/family/reservations', pool, staffOnly);
  assert.equal(denied.status, 403);
});

test('LVLUP students never show Go Ninja level labels', async () => {
  const pool = mockPool();
  const ranks = await loadPortalRanks(pool as never, [LVLUP_MISLABEL, NINJA_KID]);
  assert.equal(ranks.get(LVLUP_MISLABEL)?.rankName, null);
  assert.equal(ranks.get(LVLUP_MISLABEL)?.beltRank, null);
  assert.equal(ranks.get(NINJA_KID)?.rankName, 'Recruit');

  const owner = token('admin', { familyIds: [OTHER_FAMILY], email: 'owner@example.test' });
  const list = await call('/v1/members', pool, owner);
  const people = (list.body as { members: Row[] }).members;
  const lvlup = people.find(row => row.id === LVLUP_MISLABEL);
  const ninja = people.find(row => row.id === NINJA_KID);
  assert.equal(lvlup?.rankName ?? null, null);
  assert.equal(ninja?.rankName, 'Recruit');
});

test('portal scope helpers distinguish Staff CRM from the Members Portal', () => {
  assert.equal(staffCrmRequest({ origin: 'https://staff.lvlupma.com' }), true);
  assert.equal(staffCrmRequest({ scope: 'staff' }), true);
  const parent: Actor = {
    role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [FAMILY],
    memberId: null, canFinance: true, exp: 9_999_999_999,
  };
  assert.equal(familyScopedMemberList(parent, {}), true);
  assert.equal(familyScopedMemberList(parent, { scope: 'staff' }), false);
  assert.equal(familyHouseholdActor(parent)?.role, 'guardian');
});
