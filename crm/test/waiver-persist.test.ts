/**
 * Waiver signing persistence (gated).
 *
 * Signing runs through the shared engine; when WAIVER_SIGN_PERSIST_ENABLED is on
 * and a pool is present, the engine's signature records are written to
 * waiver_signatures as dry_run=true rows (the table's preview guard). DB-free: a
 * recording mock pool asserts the gate and that the write stays dry-run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql, SqlPool } from '../src/query.ts';
import { handleWaivers } from '../src/waiver-routes.ts';

function signBody() {
  return {
    guardianName: 'Jordan Sample', relationship: 'Parent', method: 'typed',
    signature: 'Jordan Sample', consent: true, signedAt: '2026-12-05T18:30:00.000Z',
    ip: '203.0.113.10', locationId: 'goninjaW', brand: 'goninja',
    children: [{
      participant: { id: 'avery', name: 'Avery Sample', first: 'Avery', last: 'Sample', age: 9, minor: true },
      templateCode: 'goninja_membership', initials: { risk: 'JS' }, checks: { medical: true, rules: true },
      subjectKind: 'membership', subjectId: 'avery', locationId: 'goninjaW', brand: 'goninja',
    }],
  };
}

function mockPool(): SqlPool & { calls: Array<{ sql: string; params: unknown[] }> } {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const run = async (sql: string, params: unknown[] = []) => { calls.push({ sql, params }); return { rows: [], rowCount: 1 }; };
  const pool = { calls, query: (s: string, p: unknown[]) => run(s, p), connect: async () => ({ query: (s: string, p: unknown[]) => run(s, p), release() {} } as unknown as Sql) };
  return pool as unknown as SqlPool & { calls: Array<{ sql: string; params: unknown[] }> };
}

const publicSign = (over: Record<string, unknown>) => ({
  method: 'POST', parts: ['v1', 'public', 'waivers', 'sign'], actor: null,
  body: signBody(), public: true, ...over,
});

test('flag OFF: signing validates but writes nothing', async () => {
  const pool = mockPool();
  const res = await handleWaivers(publicSign({ env: {}, pool }));
  const body = res.body as { persisted: boolean; records: unknown[] };
  assert.equal(body.persisted, false);
  assert.equal(body.records.length, 1);
  assert.equal(pool.calls.length, 0);
});

test('flag ON: signing persists a dry_run row to waiver_signatures', async () => {
  const pool = mockPool();
  const res = await handleWaivers(publicSign({ env: { WAIVER_SIGN_PERSIST_ENABLED: '1' }, pool }));
  const body = res.body as { persisted: boolean; dryRun: boolean };
  assert.equal(body.persisted, true);
  assert.equal(body.dryRun, true);
  const insert = pool.calls.find(c => /insert into waiver_signatures/i.test(c.sql));
  assert.ok(insert, 'a waiver_signatures insert was issued');
  // The write is hard-coded dry_run=true in the SQL — never a binding signature.
  assert.match(insert!.sql, /dry_run[\s\S]*true\s*\)/i);
  assert.match(insert!.sql, /on conflict \(id\) do nothing/i);
});

test('flag ON but no pool: still a safe no-op', async () => {
  const res = await handleWaivers(publicSign({ env: { WAIVER_SIGN_PERSIST_ENABLED: '1' } }));
  assert.equal((res.body as { persisted: boolean }).persisted, false);
});
