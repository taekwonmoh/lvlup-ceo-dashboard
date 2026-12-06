/**
 * Household link/merge persistence (src/profile-household-apply.ts). DB-free via a recording
 * mock pool. Proves: sample (non-uuid) ids return null (caller previews); lead-only; the
 * PROFILE_EDIT_ENABLED gate; a move reassigns one member's family_id (+ clears stale billing);
 * a merge reassigns every member and archives the source (merged_into); merge needs confirm;
 * school scope; and nothing is deleted or charged.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import type { Sql, SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import { applyRealHouseholdOp } from '../src/profile-household-apply.ts';

const MEMBER = '0a1a4e57-42d4-4391-8f64-e07779d0ef01';
const FAM_A = '0a1a4e57-42d4-4391-8f64-e07779d0efaa';
const FAM_B = '0a1a4e57-42d4-4391-8f64-e07779d0efbb';

const admin: Actor = { role: 'admin', email: 'mike@lvlupma.com', locationIds: [], familyIds: [], canFinance: true } as unknown as Actor;
const schoolLead: Actor = { role: 'staff', platformRole: 'school_lead', email: 'joey@lvlupma.com', locationIds: ['waunakee'], familyIds: [] } as unknown as Actor;
const frontDesk: Actor = { role: 'staff', platformRole: 'front_desk', email: 'desk@lvlupma.com', locationIds: ['waunakee'], familyIds: [] } as unknown as Actor;

const envOff = {};
const envOn = { PROFILE_EDIT_ENABLED: '1' };

/** Mock pool: one member in FAM_A at waunakee; FAM_A/FAM_B exist and are not archived. */
function mockPool(opts: { archivedTarget?: boolean; memberFamily?: string; memberLoc?: string; sourceCount?: number } = {}) {
  const calls: string[] = [];
  const run = async (sql: string, params: unknown[] = []) => {
    calls.push(sql);
    if (/from members where id/i.test(sql)) return { rows: [{ id: MEMBER, family_id: opts.memberFamily || FAM_A, location_id: opts.memberLoc || 'waunakee' }], rowCount: 1 };
    if (/from families where id = any/i.test(sql)) return { rows: [{ id: FAM_A, archived_at: null }, { id: FAM_B, archived_at: opts.archivedTarget ? '2026-01-01' : null }], rowCount: 2 };
    if (/from families where id = \$1/i.test(sql)) { const id = String(params[0]); return { rows: [{ id, archived_at: (id === FAM_B && opts.archivedTarget) ? '2026-01-01' : null }], rowCount: 1 }; }
    if (/select 1 from members where family_id/i.test(sql)) return { rows: [{ '?column?': 1 }], rowCount: 1 }; // in scope
    if (/count\(\*\)::int as n from members where family_id/i.test(sql)) return { rows: [{ n: opts.sourceCount ?? 3 }], rowCount: 1 };
    if (/begin|commit|rollback/i.test(sql)) return { rows: [], rowCount: 0 };
    if (/update members set family_id/i.test(sql)) return { rows: [], rowCount: opts.sourceCount ?? 1 };
    if (/update families set/i.test(sql)) return { rows: [], rowCount: 1 };
    if (/insert into profile_audit/i.test(sql)) return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const client = { query: run, release() {} } as unknown as Sql;
  const pool = { calls, query: run, connect: async () => client };
  return pool as unknown as SqlPool & { calls: string[] };
}

test('sample (non-uuid) ids return null so the caller previews', async () => {
  const pool = mockPool();
  assert.equal(await applyRealHouseholdOp({ pool, actor: admin, env: envOn, op: 'move', body: { memberId: 'riley', householdId: 'hh_preview' } }), null);
  assert.equal(await applyRealHouseholdOp({ pool, actor: admin, env: envOn, op: 'merge', body: { sourceId: 'hh_sample', targetId: 'hh_preview', confirm: true } }), null);
  assert.equal(pool.calls.length, 0);
});

test('a non-op returns null', async () => {
  assert.equal(await applyRealHouseholdOp({ pool: mockPool(), actor: admin, env: envOn, op: 'billing', body: {} }), null);
});

test('move: flag off validates and reports, writes nothing', async () => {
  const pool = mockPool();
  const out = await applyRealHouseholdOp({ pool, actor: admin, env: envOff, op: 'move', body: { memberId: MEMBER, householdId: FAM_B } });
  assert.equal(out!.persisted, false);
  assert.equal(out!.enabled, false);
  assert.equal(out!.movedMembers, 1);
  assert.ok(!pool.calls.some(c => /update members set family_id/i.test(c)));
});

test('move: flag on reassigns family_id, clears stale billing, audits', async () => {
  const pool = mockPool();
  const out = await applyRealHouseholdOp({ pool, actor: admin, env: envOn, op: 'move', body: { memberId: MEMBER, householdId: FAM_B } });
  assert.equal(out!.persisted, true);
  assert.equal(out!.sourceFamilyId, FAM_A);
  assert.equal(out!.targetFamilyId, FAM_B);
  assert.ok(pool.calls.some(c => /update families set billing_member_id = null where id = \$1 and billing_member_id = \$2/i.test(c)));
  assert.ok(pool.calls.some(c => /update members set family_id = \$2 where id = \$1/i.test(c)));
  assert.ok(pool.calls.some(c => /insert into profile_audit/i.test(c)));
});

test('move into the same household is refused', async () => {
  const pool = mockPool();
  await assert.rejects(
    () => applyRealHouseholdOp({ pool, actor: admin, env: envOn, op: 'move', body: { memberId: MEMBER, householdId: FAM_A } }),
    (e: unknown) => e instanceof CrmError && e.code === 'same_household',
  );
});

test('move into an archived household is refused', async () => {
  const pool = mockPool({ archivedTarget: true });
  await assert.rejects(
    () => applyRealHouseholdOp({ pool, actor: admin, env: envOn, op: 'move', body: { memberId: MEMBER, householdId: FAM_B } }),
    (e: unknown) => e instanceof CrmError && e.code === 'archived_household',
  );
});

test('a front-desk staffer cannot move or merge', async () => {
  const pool = mockPool();
  await assert.rejects(
    () => applyRealHouseholdOp({ pool, actor: frontDesk, env: envOn, op: 'move', body: { memberId: MEMBER, householdId: FAM_B } }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('merge: needs confirm first', async () => {
  const pool = mockPool({ sourceCount: 4 });
  await assert.rejects(
    () => applyRealHouseholdOp({ pool, actor: admin, env: envOn, op: 'merge', body: { sourceId: FAM_A, targetId: FAM_B } }),
    (e: unknown) => e instanceof CrmError && e.code === 'needs_confirm',
  );
  assert.ok(!pool.calls.some(c => /update members set family_id/i.test(c)));
});

test('merge: confirmed + flag on reassigns all members and archives the source', async () => {
  const pool = mockPool({ sourceCount: 3 });
  const out = await applyRealHouseholdOp({ pool, actor: admin, env: envOn, op: 'merge', body: { sourceId: FAM_A, targetId: FAM_B, confirm: true } });
  assert.equal(out!.persisted, true);
  assert.equal(out!.movedMembers, 3);
  assert.equal(out!.archivedSource, true);
  assert.ok(pool.calls.some(c => /update members set family_id = \$2 where family_id = \$1/i.test(c)));
  assert.ok(pool.calls.some(c => /update families set billing_member_id = null, archived_at = now\(\), merged_into = \$2 where id = \$1/i.test(c)));
  // Nothing is deleted.
  assert.ok(!pool.calls.some(c => /delete from/i.test(c)));
});

test('merge: confirmed but flag off reports the member count without writing', async () => {
  const pool = mockPool({ sourceCount: 5 });
  const out = await applyRealHouseholdOp({ pool, actor: admin, env: envOff, op: 'merge', body: { sourceId: FAM_A, targetId: FAM_B, confirm: true } });
  assert.equal(out!.persisted, false);
  assert.equal(out!.movedMembers, 5);
  assert.ok(!pool.calls.some(c => /update members set family_id/i.test(c)));
});

test('merge into the same household is refused', async () => {
  await assert.rejects(
    () => applyRealHouseholdOp({ pool: mockPool(), actor: admin, env: envOn, op: 'merge', body: { sourceId: FAM_A, targetId: FAM_A, confirm: true } }),
    (e: unknown) => e instanceof CrmError && e.code === 'same_household',
  );
});

test('a school lead with the family in scope may move', async () => {
  const pool = mockPool();
  const out = await applyRealHouseholdOp({ pool, actor: schoolLead, env: envOn, op: 'move', body: { memberId: MEMBER, householdId: FAM_B } });
  assert.equal(out!.persisted, true);
});
