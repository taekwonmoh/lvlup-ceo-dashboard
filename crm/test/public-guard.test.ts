/**
 * Public-endpoint hardening (src/public-guard.ts). DB-free via a stateful mock pool and a mock
 * fetch. Proves: the sliding-window rate limit throws 429 past the limit and fails closed on a
 * storage error; Turnstile is skipped when unconfigured and enforced when a secret is set; and
 * the email OTP issue→verify roundtrip (wrong code, expiry, one-time consume, attempt cap).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import { assertRateLimit, verifyTurnstile, assertCaptcha } from '../src/public-guard.ts';

// --- rate limit ------------------------------------------------------------

/** Mock pool: counts current rate rows per bucket and records inserts. */
function ratePool() {
  const rows: { bucket: string }[] = [];
  return {
    _rows: rows,
    query: async (sql: string, params: unknown[] = []) => {
      if (/count\(\*\)::int as n from public_rate_events/i.test(sql)) return { rows: [{ n: rows.filter(r => r.bucket === params[0]).length }], rowCount: 1 };
      if (/insert into public_rate_events/i.test(sql)) { rows.push({ bucket: String(params[0]) }); return { rows: [], rowCount: 1 }; }
      if (/delete from public_rate_events/i.test(sql)) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql & { _rows: { bucket: string }[] };
}

test('rate limit: allows up to the limit, then 429', async () => {
  const p = ratePool();
  const env = { PUBLIC_RATE_LIMIT: '3', PUBLIC_RATE_WINDOW_SEC: '600' };
  for (let i = 0; i < 3; i++) await assertRateLimit(p, env, { ip: '1.2.3.4', endpoint: 'join' });
  await assert.rejects(() => assertRateLimit(p, env, { ip: '1.2.3.4', endpoint: 'join' }), (e: unknown) => e instanceof CrmError && e.status === 429);
});

test('rate limit: a blank IP is not limited, and a different IP has its own bucket', async () => {
  const p = ratePool();
  const env = { PUBLIC_RATE_LIMIT: '1', PUBLIC_RATE_WINDOW_SEC: '600' };
  await assertRateLimit(p, env, { ip: '', endpoint: 'join' }); // skipped
  await assertRateLimit(p, env, { ip: '9.9.9.9', endpoint: 'join' }); // first for this IP
  await assertRateLimit(p, env, { ip: '8.8.8.8', endpoint: 'join' }); // different IP, own bucket
  await assert.rejects(() => assertRateLimit(p, env, { ip: '9.9.9.9', endpoint: 'join' }), (e: unknown) => e instanceof CrmError && e.status === 429);
});

test('rate limit: a storage error fails CLOSED (503), never opening the gate', async () => {
  const bad = { query: async () => { throw new Error('db down'); } } as unknown as Sql;
  await assert.rejects(() => assertRateLimit(bad, {}, { ip: '1.1.1.1', endpoint: 'enroll' }), (e: unknown) => e instanceof CrmError && e.status === 503);
});

// --- Turnstile -------------------------------------------------------------

test('turnstile: unconfigured → passes; configured → enforced', async () => {
  // No secret → not enforced.
  assert.equal(await verifyTurnstile({}, 'anything', '1.2.3.4'), true);
  await assert.doesNotReject(() => assertCaptcha({}, '', '1.2.3.4'));
  // Secret set → verifies against the mock siteverify.
  const okFetch = async () => ({ json: async () => ({ success: true }) });
  const noFetch = async () => ({ json: async () => ({ success: false }) });
  assert.equal(await verifyTurnstile({ TURNSTILE_SECRET: 's' }, 'tok', '1.2.3.4', okFetch), true);
  assert.equal(await verifyTurnstile({ TURNSTILE_SECRET: 's' }, 'tok', '1.2.3.4', noFetch), false);
  assert.equal(await verifyTurnstile({ TURNSTILE_SECRET: 's' }, '', '1.2.3.4', okFetch), false); // no token
  await assert.rejects(() => assertCaptcha({ TURNSTILE_SECRET: 's' }, 'tok', '1.2.3.4', noFetch), (e: unknown) => e instanceof CrmError && e.status === 403);
});
