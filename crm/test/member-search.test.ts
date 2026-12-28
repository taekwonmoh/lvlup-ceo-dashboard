/**
 * Staff member lookup for the upgrade sheet. Fake names only.
 * No phone, email, or card fields leave this endpoint.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { signToken, type Actor } from '../src/auth.ts';
import { CrmError } from '../src/errors.ts';
import { memberSearchLocations, searchMembersForDesk } from '../src/member-search.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';

const SECRET = 'member-search-test-secret';

function staff(extra: Partial<Actor> = {}): Actor {
  return {
    role: 'staff',
    email: 'ada@example.test',
    locationIds: ['waunakee'],
    familyIds: [],
    memberId: null,
    canFinance: false,
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...extra,
  };
}

const switches = {
  revenue: false,
  billing: true,
  payroll: false,
  reports: false,
  pos: true,
  events: true,
  messaging: true,
  settings: false,
};

test('location grants follow staff access, including a narrowed owner', () => {
  assert.deepEqual(memberSearchLocations(staff()), ['waunakee']);
  assert.deepEqual(memberSearchLocations(staff({ locationIds: ['verona', 'not-a-school'] })), ['verona']);
  assert.deepEqual(memberSearchLocations(staff({ role: 'admin', locationIds: [], canFinance: true })), [
    'waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV',
  ]);
  assert.deepEqual(
    memberSearchLocations(staff({
      role: 'admin',
      locationIds: ['verona'],
      canFinance: true,
      access: { ...switches, revenue: true, payroll: true, reports: true, settings: true },
    })),
    ['verona'],
  );
  assert.throws(() => memberSearchLocations(staff({ role: 'guardian', locationIds: [] })), (err: unknown) => {
    return err instanceof CrmError && err.status === 403;
  });
});

test('search requires two characters, stays inside granted schools, and returns no contact fields', async () => {
  const calls: { sql: string; params: unknown[] }[] = [];
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params: params || [] });
      return {
        rows: [{
          id: '00000000-0000-4000-8000-0000000000a1',
          family_id: '00000000-0000-4000-8000-0000000000b1',
          location_id: 'waunakee',
          first_name: 'Riley',
          last_name: 'Sample',
          family_name: 'Sample',
          plan_name: 'Core',
          rank_name: 'Yellow',
        }],
        rowCount: 1,
      };
    },
  };

  await assert.rejects(
    () => searchMembersForDesk(pool, staff(), { q: 'r' }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_query',
  );
  assert.equal(calls.length, 0);

  const res = await searchMembersForDesk(pool, staff({ access: switches }), { q: 'ri%', limit: 50 });
  assert.equal(res.status, 200);
  assert.equal(res.body.members.length, 1);
  const hit = res.body.members[0];
  assert.equal(hit.name, 'Riley Sample');
  assert.equal(hit.familyName, 'Sample');
  assert.equal(hit.locationId, 'waunakee');
  assert.equal(hit.membership, 'Core');
  assert.equal(hit.rank, 'Yellow');
  assert.equal('phone' in hit, false);
  assert.equal('email' in hit, false);
  assert.match(calls[0].sql, /m\.location_id = any\(\$1::text\[\]\)/);
  assert.deepEqual(calls[0].params[0], ['waunakee']);
  assert.deepEqual(calls[0].params[1], ['%ri%'], 'a sign is not a letter of a name');
  assert.equal(calls[0].params[2], '% ri%');
  assert.equal(calls[0].params[3], null); // not a phone number, so phones are not searched
  assert.equal(calls[0].params[4], 'ri\\%%'); // an email address that starts like this
  assert.equal(calls[0].params[6], 26, 'at most 25, and one more to know whether somebody is left out');
  assert.equal(res.body.more, false);
  assert.equal(/phone|email|birth_date|gymdesk/i.test(calls[0].sql.split(/\bfrom members\b/)[0]), false);

  const empty = await searchMembersForDesk(pool, staff({ locationIds: [] }), { q: 'riley' });
  assert.deepEqual(empty.body.members, []);
});

test('GET /v1/members/search is staff-only and returns the hit', async () => {
  const env: CrmWorkerEnv = {
    AUTHORIZENET_MODE: 'sandbox',
    BILLING_CHARGES_ENABLED: '0',
    CRM_ALLOW_LOCAL_TOKENS: '1',
    CRM_TOKEN_SECRET: SECRET,
  };
  const pool = {
    query: async () => ({
      rows: [{
        id: '00000000-0000-4000-8000-0000000000a1',
        family_id: '00000000-0000-4000-8000-0000000000b1',
        location_id: 'waunakee',
        first_name: 'Nia',
        last_name: 'Sample',
        family_name: 'Sample',
        plan_name: 'Athlete Development',
        rank_name: 'Green',
      }],
      rowCount: 1,
    }),
    connect: async () => { throw new Error('connect unused'); },
  } as unknown as pg.Pool;

  const denied = await handleWorkerRequest(new Request('https://crm.test/v1/members/search?q=ni'), env, undefined, { pool });
  assert.equal(denied.status, 401);

  const guardian = signToken(staff({ role: 'guardian', email: 'parent@example.test' }), SECRET);
  const forbidden = await handleWorkerRequest(new Request('https://crm.test/v1/members/search?q=ni', {
    headers: { authorization: 'Bearer ' + guardian },
  }), env, undefined, { pool });
  assert.equal(forbidden.status, 403);

  const token = signToken(staff(), SECRET);
  const ok = await handleWorkerRequest(new Request('https://crm.test/v1/members/search?q=ni', {
    headers: { authorization: 'Bearer ' + token },
  }), env, undefined, { pool });
  assert.equal(ok.status, 200);
  const body = await ok.json() as { members: Array<Record<string, unknown>> };
  assert.equal(body.members[0].name, 'Nia Sample');
  assert.equal(body.members[0].membership, 'Athlete Development');
  assert.equal(body.members[0].rank, 'Green');
  assert.equal('phone' in body.members[0], false);
  assert.equal('email' in body.members[0], false);
});
