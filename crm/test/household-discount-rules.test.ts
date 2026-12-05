/**
 * Go Ninja household sibling-discount RULES config backend. DB-free via a mock pool.
 * Proves: staff guard; GET reads rules; PUT validates every rule; the
 * HOUSEHOLD_DISCOUNTS_ENABLED write gate (off ⇒ disabled, nothing written); duplicate
 * ids and bad specs refused. Config only — nothing charges.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import { handleHouseholdDiscounts, isHouseholdDiscountsPath, householdDiscountsEnabled, cleanRule } from '../src/household-discount-rules.ts';
import type { Actor } from '../src/auth.ts';

const root = dirname(fileURLToPath(import.meta.url));

function actor(role: Actor['role']): Actor {
  return { role, email: role + '@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

const ROW = {
  id: 'gnw-all', location_id: 'goninjaW', program: 'all', active: true, mode: 'stackable',
  second_kind: 'percent', second_percent: 10, second_amount_cents: null,
  third_kind: 'percent', third_percent: 20, third_amount_cents: null,
  multi_week_min: null, multi_week_kind: null, multi_week_percent: null, multi_week_amount_cents: null,
};

function pool(onWrite?: (sql: string, params: unknown[]) => void): Sql {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      if (/^\s*insert into household_discount_rules/i.test(sql)) { if (onWrite) onWrite(sql, params); return { rows: [], rowCount: 1 }; }
      if (/from household_discount_rules/i.test(sql)) return { rows: [ROW], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Sql;
}

const RULE = {
  id: 'gnw-all', locationId: 'goninjaW', program: 'all', active: true, mode: 'stackable',
  secondChild: { kind: 'percent', percentOff: 10 }, thirdPlus: { kind: 'percent', percentOff: 20 }, multiWeek: null,
};

test('path + flag helpers', () => {
  assert.equal(isHouseholdDiscountsPath('GET', ['v1', 'households', 'discount-rules']), true);
  assert.equal(isHouseholdDiscountsPath('PUT', ['v1', 'households', 'discount-rules']), true);
  assert.equal(isHouseholdDiscountsPath('POST', ['v1', 'households', 'discount-rules']), false);
  assert.equal(householdDiscountsEnabled({ HOUSEHOLD_DISCOUNTS_ENABLED: '1' }), true);
  assert.equal(householdDiscountsEnabled({ HOUSEHOLD_DISCOUNTS_ENABLED: '0' }), false);
});

test('a non-staff actor is refused', async () => {
  await assert.rejects(
    () => handleHouseholdDiscounts({ method: 'GET', parts: ['v1', 'households', 'discount-rules'], actor: actor('member'), body: {}, pool: pool(), env: {} }),
    (e: unknown) => e instanceof CrmError && (e.status === 401 || e.status === 403),
  );
});

test('GET returns the published rules', async () => {
  const res = await handleHouseholdDiscounts({ method: 'GET', parts: ['v1', 'households', 'discount-rules'], actor: actor('admin'), body: {}, pool: pool(), env: {} });
  const body = res.body as { rules: unknown[]; enabled: boolean; charged: boolean };
  assert.equal(body.rules.length, 1);
  assert.equal(body.charged, false);
});

test('PUT is gated: off ⇒ disabled, nothing written', async () => {
  let wrote = false;
  const res = await handleHouseholdDiscounts({
    method: 'PUT', parts: ['v1', 'households', 'discount-rules'], actor: actor('admin'),
    body: { rules: [RULE] }, pool: pool(() => { wrote = true; }), env: { HOUSEHOLD_DISCOUNTS_ENABLED: '0' },
  });
  const body = res.body as { disabled: boolean; persisted: boolean; charged: boolean };
  assert.equal(body.disabled, true);
  assert.equal(body.persisted, false);
  assert.equal(body.charged, false);
  assert.equal(wrote, false, 'must not write while gated off');
});

test('PUT persists when enabled', async () => {
  let wrote = false;
  const res = await handleHouseholdDiscounts({
    method: 'PUT', parts: ['v1', 'households', 'discount-rules'], actor: actor('admin'),
    body: { rules: [RULE] }, pool: pool(() => { wrote = true; }), env: { HOUSEHOLD_DISCOUNTS_ENABLED: '1' },
  });
  const body = res.body as { persisted: boolean };
  assert.equal(body.persisted, true);
  assert.equal(wrote, true);
});

test('validation: bad spec, duplicate id, empty payload are refused (before the gate)', async () => {
  // bad percent
  await assert.rejects(() => handleHouseholdDiscounts({
    method: 'PUT', parts: ['v1', 'households', 'discount-rules'], actor: actor('admin'),
    body: { rules: [{ ...RULE, secondChild: { kind: 'percent', percentOff: 200 } }] }, pool: pool(), env: { HOUSEHOLD_DISCOUNTS_ENABLED: '0' },
  }), /0 to 100/);
  // duplicate id
  await assert.rejects(() => handleHouseholdDiscounts({
    method: 'PUT', parts: ['v1', 'households', 'discount-rules'], actor: actor('admin'),
    body: { rules: [RULE, RULE] }, pool: pool(), env: { HOUSEHOLD_DISCOUNTS_ENABLED: '0' },
  }), /Duplicate/);
  // empty
  await assert.rejects(() => handleHouseholdDiscounts({
    method: 'PUT', parts: ['v1', 'households', 'discount-rules'], actor: actor('admin'),
    body: { rules: [] }, pool: pool(), env: { HOUSEHOLD_DISCOUNTS_ENABLED: '1' },
  }), /Send the discount rules/);
});

test('cleanRule mirrors the client lib shape', () => {
  const r = cleanRule(RULE);
  assert.equal(r.secondChild.kind, 'percent');
  assert.equal(r.secondChild.percentOff, 10);
  assert.equal(r.secondChild.amountOffCents, null);
});

test('migration 094 is additive, dev-only, and never deploys / never charges', () => {
  const sql = readFileSync(join(root, '../migrations/094_household_discount_rules.sql'), 'utf8');
  assert.match(sql, /create table if not exists household_discount_rules/i);
  assert.match(sql, /do NOT apply to the live DB/i);
  assert.match(sql, /do NOT deploy/i);
  assert.match(sql, /Performs no deletion/i);
  assert.match(sql, /enable row level security/i);
  assert.equal(/drop table/i.test(sql), false);
  assert.equal(/\bdelete from\b/i.test(sql), false);
});
