/**
 * Waiver enforcement gate (src/waiver-enforcement.ts) + its check-in wiring. DB-free
 * via a mock pool. Proves the gate is INERT and query-free while
 * WAIVER_ENFORCEMENT_ENABLED is off (the shipped state), and that when on it blocks a
 * member whose required membership waiver is missing and allows a covered / not-
 * applicable member. The gate only reads; it never signs or writes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqlPool } from '../src/query.ts';
import { waiverGate, waiverEnforcementEnabled } from '../src/waiver-enforcement.ts';

const root = dirname(fileURLToPath(import.meta.url));
const MEMBER = '00000000-0000-4000-8000-0000000000aa';

// Mock pool whose rows depend on the SQL; counts queries so we can prove inertness.
function pool(opts: { signed?: boolean; applicable?: boolean } = {}) {
  const calls: string[] = [];
  const applicable = opts.applicable !== false;
  const query = async (sql: string) => {
    calls.push(sql);
    if (/from members m/i.test(sql)) return { rows: [{ id: MEMBER, location_id: 'waunakee', brand: 'lvlup', program: 'taekwondo' }], rowCount: 1 };
    if (/from waiver_rules/i.test(sql)) return { rows: applicable ? [{ subject_kind: 'membership', subject_type: 'tkd', template_code: 'lvlup_membership', location_id: null, brand: 'lvlup', required: true }] : [], rowCount: applicable ? 1 : 0 };
    if (/from waiver_template_versions/i.test(sql)) return { rows: [{ template_code: 'lvlup_membership', version_id: 'v1', version_number: 1, require_resign: false, published: true }], rowCount: 1 };
    if (/from waiver_signatures/i.test(sql)) return { rows: opts.signed ? [{ subject_id: MEMBER, template_code: 'lvlup_membership', version_id: 'v1', version_number: 1 }] : [], rowCount: opts.signed ? 1 : 0 };
    if (/from waiver_item_overrides/i.test(sql)) return { rows: [], rowCount: 0 };
    return { rows: [], rowCount: 0 };
  };
  return { calls, query } as unknown as SqlPool & { calls: string[] };
}

test('flag helper', () => {
  assert.equal(waiverEnforcementEnabled({ WAIVER_ENFORCEMENT_ENABLED: '1' }), true);
  assert.equal(waiverEnforcementEnabled({ WAIVER_ENFORCEMENT_ENABLED: '0' }), false);
  assert.equal(waiverEnforcementEnabled(undefined), false);
});

test('OFF: inert and query-free — never blocks', async () => {
  const p = pool() as SqlPool & { calls: string[] };
  const gate = await waiverGate(p, { WAIVER_ENFORCEMENT_ENABLED: '0' }, MEMBER);
  assert.deepEqual(gate, { enforced: false, allow: true });
  assert.equal(p.calls.length, 0, 'must not touch the database while gated off');
});

test('ON + missing required waiver: blocked', async () => {
  const p = pool({ signed: false });
  const gate = await waiverGate(p, { WAIVER_ENFORCEMENT_ENABLED: '1' }, MEMBER);
  assert.equal(gate.enforced, true);
  assert.equal(gate.allow, false);
  assert.ok((gate.missing || []).includes('lvlup_membership'));
  assert.match(String(gate.reason), /not signed/i);
});

test('ON + signed current version: allowed', async () => {
  const p = pool({ signed: true });
  const gate = await waiverGate(p, { WAIVER_ENFORCEMENT_ENABLED: '1' }, MEMBER);
  assert.equal(gate.allow, true);
  assert.equal(gate.status, 'covered');
});

test('ON + no applicable rule: allowed (not_applicable)', async () => {
  const p = pool({ applicable: false });
  const gate = await waiverGate(p, { WAIVER_ENFORCEMENT_ENABLED: '1' }, MEMBER);
  assert.equal(gate.allow, true);
  assert.equal(gate.status, 'not_applicable');
});

test('door check-in wires the gate and blocks on an unsigned waiver', () => {
  const js = readFileSync(join(root, '../src/door-checkin.ts'), 'utf8');
  assert.match(js, /waiverGate\(pool, env, visit\.memberId\)/);
  assert.match(js, /visitRefusal\(pool, env, \{ memberId: member\.id/);
  assert.match(js, /gate\.enforced && !gate\.allow/);
  assert.match(js, /waiver_required/);
});
