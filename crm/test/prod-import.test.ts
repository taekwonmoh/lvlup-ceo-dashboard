import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import {
  FORBIDDEN_TABLES,
  handleProdImport,
  planBatch,
  type ImportClient,
  type ImportPool,
} from '../src/prod-import.ts';

const execFileAsync = promisify(execFile);
const CRM_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TOKEN = 'fixture-import-token';
const FAMILY = '00000000-0000-4000-8000-000000000001';

function enabled(extra: Partial<CrmWorkerEnv> = {}): CrmWorkerEnv {
  return {
    CRM_IMPORT_ENABLED: '1',
    CRM_IMPORT_TOKEN: TOKEN,
    CRM_PARKED: '1',
    CRM_PARKED_ALLOWLIST: '',
    FIREBASE_PROJECT_ID: 'lvlup-members-app',
    ...extra,
  };
}

function familyRow(name = 'Fixture') {
  return { id: FAMILY, display_name: name };
}

function mockClient(role = 'postgres') {
  const sqls: string[] = [];
  const seen = new Set<string>();
  const client: ImportClient & { sqls: string[] } = {
    sqls,
    release() {},
    async query(sql: string, params: readonly unknown[] = []) {
      sqls.push(sql);
      if (sql.includes('current_user')) return { rows: [{ role }], rowCount: 1 };
      if (sql.includes('audit_log')) return { rows: [], rowCount: 1 };
      if (sql.includes('group by')) return { rows: [{ location_id: 'waunakee', n: 2 }], rowCount: 1 };
      if (sql.includes('count(*)')) return { rows: [{ n: 4 }], rowCount: 1 };
      if (sql.startsWith('insert into') && !sql.includes('audit_log')) {
        const key = sql + JSON.stringify(params);
        if (seen.has(key)) return { rows: [], rowCount: 0 };
        seen.add(key);
        const tuples = sql.split('), (').length;
        return { rows: [], rowCount: tuples };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return client;
}

function poolFrom(client: ImportClient, connects: { n: number } = { n: 0 }): ImportPool {
  return {
    async connect() {
      connects.n += 1;
      return client;
    },
  };
}

async function worker(
  path: string,
  env: CrmWorkerEnv,
  init: { method?: string; token?: string; body?: string; pool?: pg.Pool } = {},
) {
  const headers: Record<string, string> = {};
  if (init.token) headers.authorization = 'Bearer ' + init.token;
  if (init.body != null) headers['content-type'] = 'application/json';
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method: init.method || 'GET',
    headers,
    body: init.body,
  }), env, undefined, { pool: init.pool === undefined ? null : init.pool });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
  return { status: res.status, json, text };
}

test('import stays 404 until the flag and the token are both set', async () => {
  const connects = { n: 0 };
  const pool = poolFrom(mockClient(), connects);
  const off = await handleProdImport({
    method: 'POST',
    pathname: '/admin/import/batch',
    authorization: 'Bearer ' + TOKEN,
    bodyText: JSON.stringify({ table: 'families', rows: [familyRow()] }),
    env: { CRM_IMPORT_TOKEN: TOKEN },
    pool,
  });
  assert.equal(off.status, 404);
  assert.equal((off.body as { error: { code: string } }).error.code, 'not_found');
  const blank = await handleProdImport({
    method: 'GET',
    pathname: '/admin/import/counts',
    authorization: 'Bearer ' + TOKEN,
    env: { CRM_IMPORT_ENABLED: '1', CRM_IMPORT_TOKEN: '' },
    pool,
  });
  assert.equal(blank.status, 404);
  assert.equal(connects.n, 0);
});

test('a bad or missing token is 401 and does not touch the database', async () => {
  const connects = { n: 0 };
  const pool = poolFrom(mockClient(), connects);
  const env = { CRM_IMPORT_ENABLED: '1', CRM_IMPORT_TOKEN: TOKEN };
  const missing = await handleProdImport({
    method: 'POST', pathname: '/admin/import/batch', authorization: '', bodyText: '{}', env, pool,
  });
  const wrong = await handleProdImport({
    method: 'POST', pathname: '/admin/import/batch', authorization: 'Bearer other-token', bodyText: '{}', env, pool,
  });
  assert.equal(missing.status, 401);
  assert.equal(wrong.status, 401);
  assert.equal((wrong.body as { error: { code: string } }).error.code, 'unauthorized');
  assert.equal(JSON.stringify(wrong.body).includes(TOKEN), false);
  assert.equal(connects.n, 0);
});

test('parked mode does not block a valid import token, and a parked data route stays closed', async () => {
  const client = mockClient();
  const parked = await worker('/admin/import/batch', enabled(), {
    method: 'POST',
    token: TOKEN,
    body: JSON.stringify({ table: 'families', rows: [familyRow()] }),
    pool: { connect: async () => client, query: async () => { throw new Error('unused'); } } as unknown as pg.Pool,
  });
  assert.equal(parked.status, 200);
  assert.equal((parked.json as { inserted: number }).inserted, 1);
  assert.equal(parked.text.includes('Fixture'), false);
  assert.equal(parked.text.includes(TOKEN), false);
  const closed = await worker('/v1/members', enabled(), { method: 'GET', pool: { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => { throw new Error('unused'); } } as unknown as pg.Pool });
  assert.equal(closed.status, 403);
  assert.equal((closed.json as { error: { code: string } }).error.code, 'parked');
});

test('the worker returns 404 for the import paths when the flag is off, even while parked', async () => {
  const res = await worker('/admin/import/counts', enabled({ CRM_IMPORT_ENABLED: '0' }), {
    token: TOKEN,
    pool: { connect: async () => { throw new Error('connect'); } } as unknown as pg.Pool,
  });
  assert.equal(res.status, 404);
  assert.notEqual((res.json as { error?: { code?: string } }).error?.code, 'parked');
});

test('allowlist rejects unknown tables, forbidden tables, unknown columns, and instrument columns', () => {
  assert.throws(() => planBatch('not_a_table', [{ id: FAMILY }]), (err: unknown) => (err as { body: { error: { code: string } } }).body.error.code === 'unknown_table');
  for (const table of FORBIDDEN_TABLES) {
    assert.throws(() => planBatch(table, [{ id: FAMILY }]), (err: unknown) => (err as { body: { error: { code: string } } }).body.error.code === 'forbidden_table');
  }
  assert.throws(() => planBatch('families', [{ id: FAMILY, nickname: 'Fixture' }]), (err: unknown) => (err as { body: { error: { code: string; column?: string } } }).body.error.code === 'unknown_column');
  for (const column of ['checkin_code', 'gateway_txn_ref', 'method_label', 'autopay_method', 'payment_method_type', 'customer_profile_id', 'payment_profile_id']) {
    assert.throws(() => planBatch('members', [{ id: FAMILY, [column]: 'fixture' }]), (err: unknown) => {
      const body = (err as { body: { error: { code: string; column?: string } } }).body.error;
      return body.code === 'forbidden_column' && body.column === column;
    });
  }
  assert.throws(() => planBatch('external_ids', [{
    id: FAMILY, entity_type: 'member', entity_id: FAMILY, system: 'authorize_cim', value: 'fixture',
  }]), (err: unknown) => (err as { body: { error: { code: string } } }).body.error.code === 'forbidden_column');
});

test('inserts are parameterized ON CONFLICT DO NOTHING and do not copy the row into SQL', () => {
  const attack = "Fixture'); drop table families;--";
  const planned = planBatch('families', [{ id: FAMILY, display_name: attack }]);
  assert.equal(planned.inserts.length, 1);
  const sql = planned.inserts[0].sql;
  assert.match(sql, /^insert into public\.families \(id, display_name\) values \(\$1, \$2\) on conflict \(id\) do nothing$/);
  assert.equal(sql.includes(attack), false);
  assert.equal(sql.toLowerCase().includes('update'), false);
  assert.equal(sql.toLowerCase().includes('delete'), false);
  assert.deepEqual(planned.inserts[0].params, [FAMILY, attack]);

  const checkin = planBatch('imported_checkins', [{ gymdesk_ref: 'fixture-ref' }]);
  assert.match(checkin.inserts[0].sql, /on conflict \(gymdesk_ref\) do nothing$/);
  assert.equal(checkin.inserts[0].sql.includes('fixture-ref'), false);

  const membership = planBatch('memberships', [{
    id: FAMILY, location_id: 'waunakee', gymdesk_member_id: 'fixture', plan_id: FAMILY,
  }]);
  assert.match(membership.inserts[0].sql, /on conflict \(location_id, gymdesk_member_id, plan_id\) where gymdesk_member_id is not null do nothing$/);

  const schedule = planBatch('imported_billing_schedules', [{
    location_id: 'waunakee', gymdesk_member_id: 'fixture', gymdesk_subscription_id: null, plan_name: 'Fixture', amount_cents: 100,
  }]);
  assert.match(schedule.inserts[0].sql, /on conflict \(location_id, gymdesk_member_id, \(coalesce\(gymdesk_subscription_id, plan_name \|\| ':' \|\| amount_cents::text\)\)\) do nothing$/);

  const crosswalk = planBatch('identity_crosswalk', [{
    id: FAMILY, location_id: 'waunakee', merchant_location_id: 'waunakee', gymdesk_member_id: 'fixture',
  }]);
  assert.match(crosswalk.inserts[0].sql, /^insert into crm_private\.identity_crosswalk /);
  assert.equal(crosswalk.inserts[0].sql.includes('customer_profile_id'), false);
  assert.equal(crosswalk.inserts[0].sql.includes('payment_profile_id'), false);
});

test('a repeated natural key is skipped and an in-batch duplicate is not inserted twice', async () => {
  const client = mockClient('crm_owner');
  const pool = poolFrom(client);
  const env = { CRM_IMPORT_ENABLED: '1', CRM_IMPORT_TOKEN: TOKEN };
  const body = JSON.stringify({ table: 'imported_checkins', rows: [{ gymdesk_ref: 'fixture-ref' }, { gymdesk_ref: 'fixture-ref' }] });
  const first = await handleProdImport({
    method: 'POST', pathname: '/admin/import/batch', authorization: 'Bearer ' + TOKEN, bodyText: body, env, pool,
  });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, {
    table: 'imported_checkins', received: 2, inserted: 1, skipped: 1, audited: true,
  });
  assert.equal(client.sqls.some(sql => sql === 'set local role crm_owner'), false);
  assert.equal(client.sqls.some(sql => /on conflict \(gymdesk_ref\) do nothing/.test(sql)), true);
  assert.equal(client.sqls.some(sql => /\b(update|delete)\b/i.test(sql)), false);

  const second = await handleProdImport({
    method: 'POST', pathname: '/admin/import/batch', authorization: 'Bearer ' + TOKEN,
    bodyText: JSON.stringify({ table: 'imported_checkins', rows: [{ gymdesk_ref: 'fixture-ref' }] }),
    env, pool,
  });
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, {
    table: 'imported_checkins', received: 1, inserted: 0, skipped: 1, audited: true,
  });
});

test('the writer assumes crm_owner when the connection is some other role', async () => {
  const client = mockClient('postgres');
  const result = await handleProdImport({
    method: 'POST',
    pathname: '/admin/import/batch',
    authorization: 'Bearer ' + TOKEN,
    bodyText: JSON.stringify({ table: 'families', rows: [familyRow()] }),
    env: { CRM_IMPORT_ENABLED: '1', CRM_IMPORT_TOKEN: TOKEN },
    pool: poolFrom(client),
  });
  assert.equal(result.status, 200);
  assert.equal(client.sqls.includes('set local role crm_owner'), true);
  assert.equal(client.sqls.some(sql => sql.includes('set_actor')), false);
  const cross = mockClient('postgres');
  await handleProdImport({
    method: 'POST',
    pathname: '/admin/import/batch',
    authorization: 'Bearer ' + TOKEN,
    bodyText: JSON.stringify({
      table: 'identity_crosswalk',
      rows: [{ id: FAMILY, location_id: 'waunakee', merchant_location_id: 'waunakee', gymdesk_member_id: 'fixture' }],
    }),
    env: { CRM_IMPORT_ENABLED: '1', CRM_IMPORT_TOKEN: TOKEN },
    pool: poolFrom(cross),
  });
  assert.equal(cross.sqls.some(sql => sql.includes("crm_private.set_actor('import'")), true);
});

test('counts are numbers only, and logs carry the table and counts without the row', async () => {
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  try {
    const client = mockClient();
    const batch = await handleProdImport({
      method: 'POST',
      pathname: '/admin/import/batch',
      authorization: 'Bearer ' + TOKEN,
      bodyText: JSON.stringify({ table: 'families', rows: [familyRow('Fixture')] }),
      env: { CRM_IMPORT_ENABLED: '1', CRM_IMPORT_TOKEN: TOKEN },
      pool: poolFrom(client),
    });
    assert.equal(batch.status, 200);
    const counts = await handleProdImport({
      method: 'GET',
      pathname: '/admin/import/counts',
      authorization: 'Bearer ' + TOKEN,
      env: { CRM_IMPORT_ENABLED: '1', CRM_IMPORT_TOKEN: TOKEN },
      pool: poolFrom(client),
    });
    assert.equal(counts.status, 200);
    const body = counts.body as { tables: Record<string, number>; membersBySchool: Record<string, number> };
    assert.equal(body.tables.families, 4);
    assert.equal(body.tables.imported_checkins, 4);
    assert.equal(body.membersBySchool.waunakee, 2);
    assert.equal(body.membersBySchool.verona, 0);
    assert.equal(JSON.stringify(body).includes('Fixture'), false);
    assert.equal(logs.some(line => line.includes('Fixture')), false);
    assert.equal(logs.some(line => line.includes(TOKEN)), false);
    assert.equal(logs.some(line => line.includes('"table":"families"') && line.includes('"inserted":1')), true);
    assert.equal(client.sqls.some(sql => sql.startsWith('select count(*)::int as n from public.families')), true);
    assert.equal(client.sqls.some(sql => sql.includes('from crm_private.identity_crosswalk')), true);
  } finally {
    console.log = original;
  }
});

test('more than 500 rows is rejected before a connection', async () => {
  const connects = { n: 0 };
  const rows = Array.from({ length: 501 }, () => ({ id: FAMILY }));
  const result = await handleProdImport({
    method: 'POST',
    pathname: '/admin/import/batch',
    authorization: 'Bearer ' + TOKEN,
    bodyText: JSON.stringify({ table: 'families', rows }),
    env: { CRM_IMPORT_ENABLED: '1', CRM_IMPORT_TOKEN: TOKEN },
    pool: poolFrom(mockClient(), connects),
  });
  assert.equal(result.status, 400);
  assert.equal((result.body as { error: { code: string } }).error.code, 'too_many_rows');
  assert.equal(connects.n, 0);
});

test('a body over 1MB is rejected by the worker', async () => {
  const res = await worker('/admin/import/batch', enabled(), {
    method: 'POST',
    token: TOKEN,
    body: '{"table":"families","rows":[' + 'x'.repeat(1_000_001) + ']}',
    pool: { connect: async () => { throw new Error('connect'); } } as unknown as pg.Pool,
  });
  assert.equal(res.status, 413);
  assert.equal((res.json as { error: { code: string } }).error.code, 'body_too_large');
});

test('the pusher refuses a remote database URL and prints help without secrets', async () => {
  const help = await execFileAsync(process.execPath, ['--experimental-strip-types', 'scripts/push-import.mjs', '--help'], {
    cwd: CRM_ROOT,
  });
  assert.match(help.stdout, /--dry-run/);
  assert.match(help.stdout, /--verify/);
  assert.equal(help.stdout.includes(TOKEN), false);

  const blocked = 'postgres://local:local@127.0.0.1/ywyvprxxtbosdfsydhrg';
  const refused = await execFileAsync(process.execPath, ['--experimental-strip-types', 'scripts/push-import.mjs', '--dry-run'], {
    cwd: CRM_ROOT,
    env: { ...process.env, IMPORT_DATABASE_URL: blocked },
  }).then(() => ({ code: 0, stderr: '', stdout: '' }), (err: { code?: number; stderr?: string; stdout?: string }) => ({
    code: err.code || 1,
    stderr: String(err.stderr || ''),
    stdout: String(err.stdout || ''),
  }));
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /local mirror/);
  assert.equal(refused.stderr.includes('ywyvprxxtbosdfsydhrg'), false);
  assert.equal(refused.stdout.includes('ywyvprxxtbosdfsydhrg'), false);
});
