/**
 * Staff lead lookup for New membership and Free trial class.
 * Fake names only. The search list has no phone and no email.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { signToken, type Actor } from '../src/auth.ts';
import { CrmError } from '../src/errors.ts';
import { leadSearchLocations, searchLeadsForDesk } from '../src/lead-search.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';

const SECRET = 'lead-search-test-secret';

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

test('lead search uses the same school grants as member search', () => {
  assert.deepEqual(leadSearchLocations(staff()), ['waunakee']);
  assert.deepEqual(leadSearchLocations(staff({ locationIds: ['verona', 'not-a-school'] })), ['verona']);
  assert.throws(() => leadSearchLocations(staff({ role: 'guardian', locationIds: [] })), (err: unknown) => {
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
          id: '00000000-0000-4000-8000-0000000000c1',
          location_id: 'waunakee',
          guardian_name: 'Jordan Cole',
          guardian_first_name: 'Jordan',
          guardian_last_name: 'Cole',
          first_name: 'Avery',
          last_name: 'Cole',
          child_name: 'Avery Cole',
          source: 'meta_ad',
          stage: 'new',
          phone: '+15555550100',
          email: 'jordan@example.test',
        }],
        rowCount: 1,
      };
    },
  };

  await assert.rejects(
    () => searchLeadsForDesk(pool, staff(), { q: 'a' }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_query',
  );
  assert.equal(calls.length, 0);

  const res = await searchLeadsForDesk(pool, staff(), { q: 'co%', limit: 50 });
  assert.equal(res.status, 200);
  assert.equal(res.body.leads.length, 1);
  const hit = res.body.leads[0];
  assert.equal(hit.name, 'Avery Cole');
  assert.equal(hit.familyName, 'Jordan Cole');
  assert.equal(hit.guardianName, 'Jordan Cole');
  assert.equal(hit.locationId, 'waunakee');
  assert.equal(hit.source, 'Meta ad');
  assert.equal(hit.stage, 'New');
  assert.equal('phone' in hit, false);
  assert.equal('email' in hit, false);
  assert.match(calls[0].sql, /from leads l/);
  assert.match(calls[0].sql, /from lead_pipeline lp/);
  assert.match(calls[0].sql, /pipeline_status = any/);
  assert.equal(/phone|email/i.test(calls[0].sql), false);
  assert.deepEqual(calls[0].params[0], ['waunakee']);
  assert.equal(calls[0].params[1], '%co\\%%');
  assert.deepEqual(calls[0].params[2], ['new', 'trial_booked', 'trial_attended']);
  assert.equal(calls[0].params[4], 10);

  const empty = await searchLeadsForDesk(pool, staff({ locationIds: [] }), { q: 'cole' });
  assert.deepEqual(empty.body.leads, []);
});

test('GET /v1/leads/search is staff-only and returns the hit', async () => {
  const env: CrmWorkerEnv = {
    AUTHORIZENET_MODE: 'sandbox',
    BILLING_CHARGES_ENABLED: '0',
    CRM_ALLOW_LOCAL_TOKENS: '1',
    CRM_TOKEN_SECRET: SECRET,
  };
  const pool = {
    query: async () => ({
      rows: [{
        id: '00000000-0000-4000-8000-0000000000c1',
        location_id: 'waunakee',
        guardian_name: 'Jordan Cole',
        first_name: 'Avery',
        last_name: 'Cole',
        child_name: 'Avery Cole',
        source: 'lvlupma.com',
        stage: 'trial_booked',
      }],
      rowCount: 1,
    }),
    connect: async () => { throw new Error('connect unused'); },
  } as unknown as pg.Pool;

  const denied = await handleWorkerRequest(new Request('https://crm.test/v1/leads/search?q=co'), env, undefined, { pool });
  assert.equal(denied.status, 401);

  const guardian = signToken(staff({ role: 'guardian', email: 'parent@example.test' }), SECRET);
  const forbidden = await handleWorkerRequest(new Request('https://crm.test/v1/leads/search?q=co', {
    headers: { authorization: 'Bearer ' + guardian },
  }), env, undefined, { pool });
  assert.equal(forbidden.status, 403);

  const token = signToken(staff(), SECRET);
  const ok = await handleWorkerRequest(new Request('https://crm.test/v1/leads/search?q=co', {
    headers: { authorization: 'Bearer ' + token },
  }), env, undefined, { pool });
  assert.equal(ok.status, 200);
  const body = await ok.json() as { leads: Array<Record<string, unknown>> };
  assert.equal(body.leads[0].name, 'Avery Cole');
  assert.equal(body.leads[0].source, 'Website');
  assert.equal(body.leads[0].stage, 'Trial booked');
  assert.equal('phone' in body.leads[0], false);
  assert.equal('email' in body.leads[0], false);
  assert.equal(JSON.stringify(body).includes('555'), false);
});
