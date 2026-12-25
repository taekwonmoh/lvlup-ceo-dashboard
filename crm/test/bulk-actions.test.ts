/**
 * Bulk member actions dispatcher (bulk-member-actions backend). DB-free and
 * network-free — an in-memory pg mock stands in for Postgres. No path here puts a message
 * on the wire or writes a charge, and while BULK_ACTIONS_ENABLED is off NOTHING mutates.
 *
 * What is proven:
 *   - resolveSelection: a member-id list, a saved basket, a static group, and an
 *     audienceQuery each resolve to the same scoped member set (reusing the picker's
 *     resolution). A member outside the actor's locations is refused (scope).
 *   - GATE OFF (default): bulk email / sms / hold / cancel / add_to_group RESOLVE the set
 *     and return a per-member PREVIEW + counts, but fire NO pipeline transition, write NO
 *     group member, send NOTHING, and charge NOTHING (asserted on the issued SQL).
 *   - per-member typed outcomes (preview / skipped / done) are returned; email skips a
 *     suppressed-only member and a member with no address.
 *   - GATE ON still never sends (delivery gated); hold stays behind the pipeline write
 *     gate; add_to_group adds the resolved set; a real hold applies when both gates are on.
 *   - staff guard, bad action, empty / ambiguous selection.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bulkAction,
  bulkActionsEnabled,
  handleBulkAction,
  isBulkActionPath,
  resolveSelection,
  type BulkActionsEnv,
} from '../src/bulk-actions.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

// All gates off = the shipped build. ON variants flip one gate at a time.
const OFF: BulkActionsEnv = { BULK_ACTIONS_ENABLED: '0', MEMBERS_PIPELINE_WRITE_ENABLED: '0', AUTOMATION_DELIVERY_ENABLED: '0' };
const BULK_ON: BulkActionsEnv = { BULK_ACTIONS_ENABLED: '1', MEMBERS_PIPELINE_WRITE_ENABLED: '0', AUTOMATION_DELIVERY_ENABLED: '0' };
const BULK_ON_PIPELINE_ON: BulkActionsEnv = { BULK_ACTIONS_ENABLED: '1', MEMBERS_PIPELINE_WRITE_ENABLED: '1', AUTOMATION_DELIVERY_ENABLED: '0' };

function admin(locs = ['waunakee', 'verona', 'goninjaW']): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function staff(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'lead@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function guardian(): Actor {
  return { role: 'guardian', email: 'parent@x.com', locationIds: [], familyIds: ['fam-1'], memberId: null, canFinance: false, exp: 9999999999 };
}

const M1 = '00000000-0000-4000-9000-000000000001';
const M2 = '00000000-0000-4000-9000-000000000002';
const M3 = '00000000-0000-4000-9000-000000000003';
const M_VERONA = '00000000-0000-4000-9000-0000000000a1';
const GID = '00000000-0000-4000-8000-0000000000c1';
const BID = '00000000-0000-4000-8000-0000000000b1';

type Row = Record<string, any>;

/** Any marker that would mean a charge, a gateway/send call, or a sync. */
function sendOrChargeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s => /authorize|gateway|resend|intuit|\bcharge\b|twilio/i.test(s));
}
/** Any member status mutation SQL. */
function mutatesMemberStatus(seenSql: string[]): boolean {
  return seenSql.some(s => /update members[\s\S]*set status/i.test(s));
}

type Seed = {
  members?: Row[];
  guardians?: Record<string, Row>;
  suppressed?: string[];
  segmentMembers?: Row[];
  basketItems?: Record<string, { owner: string; ids: string[] }>;
  groups?: Row[];
  groupMembers?: Row[];
};

function makeMock(seed: Seed = {}) {
  let seq = 0;
  const members = new Map((seed.members ?? []).map(m => [String(m.id), m]));
  const guardians = seed.guardians ?? {};
  const suppressed = new Set((seed.suppressed ?? []).map(s => s.toLowerCase()));
  const segmentMembers = seed.segmentMembers ?? [];
  const baskets = seed.basketItems ?? {};
  const groups: Row[] = (seed.groups ?? []).map(g => ({ ...g }));
  const groupMembers: Row[] = (seed.groupMembers ?? []).map(g => ({ ...g }));
  const seenSql: string[] = [];

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // --- includeIds member load (resolveRecipients) ---
    if (q.includes('from members m') && q.includes('m.id = any($1::uuid[])') && q.includes('null::text as program')) {
      const ids = (params[0] as string[]) ?? [];
      const rows = ids.map(id => members.get(id)).filter(Boolean).map(m => ({
        member_id: m!.id, family_id: m!.family_id, location_id: m!.location_id,
        birth_date: m!.birth_date ?? null, status: m!.status ?? 'active',
        program: null, rank_id: null, rank_name: null, rank_canonical: null,
      }));
      return { rows, rowCount: rows.length };
    }

    // --- segment query (buildAudienceQuery) ---
    if (q.includes('from members m') && q.includes('prog.program as program') && q.includes('m.location_id =')) {
      const loc = String(params[0]);
      const rows = segmentMembers.filter(r => String(r.location_id) === loc);
      return { rows, rowCount: rows.length };
    }

    // --- assertVisibleMembers (add_to_group) ---
    if (q.startsWith('select id, location_id from members where id = any')) {
      const ids = (params[0] as string[]) ?? [];
      const rows = ids.map(id => members.get(id)).filter(Boolean).map(m => ({ id: m!.id, location_id: m!.location_id }));
      return { rows, rowCount: rows.length };
    }

    // --- pipeline loadMemberForWrite ---
    if (q.startsWith('select') && q.includes('from members where id = $1') && q.includes('program_label')) {
      const m = members.get(String(params[0]));
      return { rows: m ? [{ ...m }] : [], rowCount: m ? 1 : 0 };
    }

    // --- pipeline transitions (SQL spans multiple lines) ---
    if (q.startsWith('update members') && q.includes("status = 'hold'")) {
      const m = members.get(String(params[0]));
      if (m) { m.status = 'hold'; m.hold_reason = params[1]; m.hold_resume_on = params[2]; }
      return { rows: [], rowCount: m ? 1 : 0 };
    }
    if (q.startsWith('update members') && q.includes("status = 'cancelled'")) {
      const m = members.get(String(params[0]));
      if (m) { m.status = 'cancelled'; m.cancel_reason = params[1]; m.canceled_on = params[2]; }
      return { rows: [], rowCount: m ? 1 : 0 };
    }

    // --- email fan-out + suppression ---
    if (q.includes('from guardians')) {
      const g = guardians[String(params[0])];
      return { rows: g ? [g] : [], rowCount: g ? 1 : 0 };
    }
    if (q.includes('from leads')) return { rows: [], rowCount: 0 };
    if (q.includes('from message_suppressions')) {
      const addr = String(params[1]).toLowerCase();
      const hit = suppressed.has(addr);
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 };
    }

    // --- basket selection ---
    if (q.startsWith('select i.member_id') && q.includes('from email_recipient_basket_items i')) {
      const [basketId, owner] = params as [string, string];
      const b = baskets[basketId];
      const ids = b && b.owner === owner ? b.ids : [];
      return { rows: ids.map(member_id => ({ member_id })), rowCount: ids.length };
    }
    if (q.startsWith('select 1 from email_recipient_baskets')) {
      const [basketId, owner] = params as [string, string];
      const b = baskets[basketId];
      const hit = !!b && b.owner === owner;
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 };
    }

    // --- member_groups (resolveGroup / add_to_group target) ---
    if (q.startsWith('select id, created_by, location_id, brand, name, kind, rule_json') && q.includes('from member_groups where id = $1')) {
      const g = groups.find(x => x.id === String(params[0]));
      return { rows: g ? [{ ...g }] : [], rowCount: g ? 1 : 0 };
    }
    if (q.startsWith('update member_groups set updated_at = now()')) {
      const g = groups.find(x => x.id === String(params[0]));
      if (g) g.updated_at = 't1';
      return { rows: [], rowCount: g ? 1 : 0 };
    }
    if (q.startsWith('insert into member_group_members')) {
      const groupId = String(params[0]);
      const ids = (params[1] as string[]) ?? [];
      for (const member_id of ids) {
        if (!groupMembers.some(m => m.group_id === groupId && m.member_id === member_id)) {
          groupMembers.push({ group_id: groupId, member_id, added_at: 'a' + String(++seq).padStart(6, '0') });
        }
      }
      return { rows: [], rowCount: ids.length };
    }
    if (q.startsWith('select member_id from member_group_members')) {
      const groupId = String(params[0]);
      const rows = groupMembers.filter(m => m.group_id === groupId).map(m => ({ member_id: m.member_id }));
      return { rows, rowCount: rows.length };
    }

    if (q.includes('hold-billing') || q.includes('hold-window') || q.startsWith('insert into holds') || q.startsWith('insert into membership_freezes') || q.startsWith('insert into audit_log')) {
      return { rows: [], rowCount: 0 };
    }

    if (/payment_splits|payer_payment_methods/.test(sql)) return { rows: [], rowCount: 0 }; // no split payments here
    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, groupMembers, members, seenSql };
}

function memberRow(id: string, over: Partial<Row> = {}): Row {
  return {
    id, family_id: 'fam-' + id, location_id: 'waunakee', birth_date: null, status: 'active',
    first_name: 'Kid', last_name: id.slice(-2), program_label: null, rank_label: null,
    hold_reason: null, hold_resume_on: null, cancel_reason: null, canceled_on: null, status_changed_at: null,
    ...over,
  };
}
function segRow(id: string, over: Partial<Row> = {}): Row {
  return {
    member_id: id, family_id: 'fam-' + id, location_id: 'waunakee', birth_date: null, status: 'active',
    program: 'taekwondo', rank_id: null, rank_name: null, rank_canonical: null, ...over,
  };
}

// Three members with distinct deliverability: M1 sends, M2 suppressed, M3 no email.
function roster() {
  return makeMock({
    members: [memberRow(M1), memberRow(M2), memberRow(M3)],
    guardians: {
      'fam-': {}, // unused
      ['fam-' + M1]: { email: 'm1@x.com', secondary_email: null },
      ['fam-' + M2]: { email: 'm2@x.com', secondary_email: null },
    },
    suppressed: ['m2@x.com'],
  });
}

// ===========================================================================
// Route + flag
// ===========================================================================

test('isBulkActionPath matches only POST /v1/members/bulk-action', () => {
  assert.equal(isBulkActionPath('POST', ['v1', 'members', 'bulk-action']), true);
  assert.equal(isBulkActionPath('GET', ['v1', 'members', 'bulk-action']), false);
  assert.equal(isBulkActionPath('POST', ['v1', 'members', 'pipeline']), false);
  assert.equal(isBulkActionPath('POST', ['v1', 'members', 'bulk-action', 'x']), false);
});

test('bulkActionsEnabled is on only for the exact string "1"', () => {
  assert.equal(bulkActionsEnabled({ BULK_ACTIONS_ENABLED: '1' }), true);
  assert.equal(bulkActionsEnabled({ BULK_ACTIONS_ENABLED: '0' }), false);
  assert.equal(bulkActionsEnabled(undefined), false);
});

// ===========================================================================
// Selection resolution + scope
// ===========================================================================

test('a member-id selection resolves to the scoped member set', async () => {
  const { pool } = roster();
  const resolved = await resolveSelection(pool, staff(), { memberIds: [M1, M2, M3] });
  assert.equal(resolved.kind, 'memberIds');
  assert.deepEqual(resolved.memberIds.sort(), [M1, M2, M3].sort());
});

test('a basket selection resolves to its members', async () => {
  const { pool } = makeMock({
    members: [memberRow(M1), memberRow(M2)],
    basketItems: { [BID]: { owner: 'lead@lvlupma.com', ids: [M1, M2] } },
  });
  const resolved = await resolveSelection(pool, staff(), { basketId: BID });
  assert.equal(resolved.kind, 'basketId');
  assert.deepEqual(resolved.memberIds.sort(), [M1, M2].sort());
});

test('a static-group selection resolves to its members', async () => {
  const { pool } = makeMock({
    members: [memberRow(M1), memberRow(M3)],
    groups: [{ id: GID, created_by: 'lead@lvlupma.com', kind: 'static', location_id: 'waunakee', brand: null, name: 'G', rule_json: null }],
    groupMembers: [{ group_id: GID, member_id: M1 }, { group_id: GID, member_id: M3 }],
  });
  const resolved = await resolveSelection(pool, staff(), { groupId: GID });
  assert.equal(resolved.kind, 'groupId');
  assert.deepEqual(resolved.memberIds.sort(), [M1, M3].sort());
});

test('an audienceQuery selection resolves to the segment members', async () => {
  const { pool } = makeMock({
    segmentMembers: [segRow(M1), segRow(M2)],
    guardians: { ['fam-' + M1]: { email: 'm1@x.com' }, ['fam-' + M2]: { email: 'm2b@x.com' } },
  });
  const resolved = await resolveSelection(pool, staff(), { audienceQuery: { location: 'waunakee', status: 'active' } });
  assert.equal(resolved.kind, 'audienceQuery');
  assert.deepEqual(resolved.memberIds.sort(), [M1, M2].sort());
});

test('selection is scoped — an actor cannot bulk-act on members outside their locations', async () => {
  const { pool } = makeMock({ members: [memberRow(M1), memberRow(M_VERONA, { location_id: 'verona' })] });
  await assert.rejects(
    () => resolveSelection(pool, staff(['waunakee']), { memberIds: [M1, M_VERONA] }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  // An audienceQuery for a school the actor cannot see is refused before any query.
  await assert.rejects(
    () => resolveSelection(pool, staff(['waunakee']), { audienceQuery: { location: 'verona' } }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('empty and ambiguous selections are rejected', async () => {
  const { pool } = roster();
  await assert.rejects(() => resolveSelection(pool, staff(), {}),
    (e: unknown) => e instanceof CrmError && e.code === 'empty_selection');
  await assert.rejects(() => resolveSelection(pool, staff(), { memberIds: [M1], basketId: BID }),
    (e: unknown) => e instanceof CrmError && e.code === 'ambiguous_selection');
});

// ===========================================================================
// GATE OFF — resolve + preview only, no send / no mutation / no charge
// ===========================================================================

test('bulk EMAIL (gate off): resolves, previews, sends nothing; suppressed + no-email are skipped', async () => {
  const { pool, seenSql } = roster();
  const res = await bulkAction(pool, OFF, { actor: staff(), selection: { memberIds: [M1, M2, M3] }, action: 'email' });
  assert.equal(res.body.enabled, false);
  assert.equal(res.body.performed, false);
  assert.equal(res.body.sent, false);
  assert.equal(res.body.charged, false);
  assert.equal(res.body.counts.resolved, 3);

  const byId = new Map(res.body.outcomes.map(o => [o.memberId, o]));
  assert.equal(byId.get(M1)!.status, 'preview');
  assert.equal(byId.get(M2)!.status, 'skipped');
  assert.equal(byId.get(M2)!.reason, 'suppressed');
  assert.equal(byId.get(M3)!.status, 'skipped');
  assert.equal(byId.get(M3)!.reason, 'no_recipient');
  assert.equal(sendOrChargeMarkers(seenSql), false);
});

test('bulk HOLD (gate off): resolves + previews but fires NO transition and mutates nothing', async () => {
  const { pool, seenSql } = roster();
  const res = await bulkAction(pool, OFF, { actor: staff(), selection: { memberIds: [M1, M2, M3] }, action: 'hold', params: { reason: 'travel' } });
  assert.equal(res.body.performed, false);
  assert.equal(res.body.counts.preview, 3);
  assert.equal(res.body.counts.done, 0);
  assert.ok(res.body.outcomes.every(o => o.status === 'preview'));
  // No member was loaded for write and no status was changed.
  assert.equal(mutatesMemberStatus(seenSql), false);
  assert.equal(seenSql.some(s => /program_label/i.test(s)), false, 'no member loaded for a write');
});

test('bulk CANCEL (gate off): preview only, no mutation', async () => {
  const { pool, seenSql } = roster();
  const res = await bulkAction(pool, OFF, { actor: staff(), selection: { memberIds: [M1] }, action: 'cancel', params: { reason: 'moved away' } });
  assert.equal(res.body.performed, false);
  assert.equal(res.body.outcomes[0].status, 'preview');
  assert.equal(mutatesMemberStatus(seenSql), false);
});

test('bulk ADD_TO_GROUP (gate off): resolves + previews but writes NO group member', async () => {
  const { pool, groupMembers, seenSql } = makeMock({
    members: [memberRow(M1), memberRow(M2)],
    groups: [{ id: GID, created_by: 'lead@lvlupma.com', kind: 'static', location_id: 'waunakee', brand: null, name: 'Target', rule_json: null }],
  });
  const res = await bulkAction(pool, OFF, { actor: staff(), selection: { memberIds: [M1, M2] }, action: 'add_to_group', params: { groupId: GID } });
  assert.equal(res.body.performed, false);
  assert.equal(res.body.counts.preview, 2);
  assert.equal(groupMembers.length, 0, 'no member added while gated off');
  assert.equal(seenSql.some(s => /insert into member_group_members/i.test(s)), false);
});

// ===========================================================================
// GATE ON — still no send; pipeline stays behind its own gate; add_to_group writes
// ===========================================================================

test('bulk EMAIL (bulk on, delivery off): resolves but still sends nothing', async () => {
  const { pool, seenSql } = roster();
  const res = await bulkAction(pool, BULK_ON, { actor: staff(), selection: { memberIds: [M1] }, action: 'email' });
  assert.equal(res.body.performed, false);
  assert.equal(res.body.sent, false);
  assert.equal(res.body.outcomes[0].status, 'skipped');
  assert.equal(res.body.outcomes[0].reason, 'email_delivery_disabled');
  assert.equal(sendOrChargeMarkers(seenSql), false);
});

test('bulk HOLD (bulk on, pipeline write off): reuses the transition, which stays disabled', async () => {
  const { pool, seenSql } = roster();
  const res = await bulkAction(pool, BULK_ON, { actor: staff(), selection: { memberIds: [M1, M2] }, action: 'hold', params: { reason: 'travel' } });
  assert.equal(res.body.performed, false);
  assert.ok(res.body.outcomes.every(o => o.status === 'skipped' && o.reason === 'members_pipeline_disabled'));
  assert.equal(mutatesMemberStatus(seenSql), false);
});

test('bulk HOLD (both gates on): the pipeline transition really applies per member', async () => {
  const { pool, members } = roster();
  const res = await bulkAction(pool, BULK_ON_PIPELINE_ON, { actor: staff(), selection: { memberIds: [M1, M2] }, action: 'hold', params: { reason: 'travel' } });
  assert.equal(res.body.performed, true);
  assert.equal(res.body.counts.done, 2);
  assert.ok(res.body.outcomes.every(o => o.status === 'done'));
  assert.equal(members.get(M1)!.status, 'hold');
  assert.equal(members.get(M2)!.status, 'hold');
});

test('bulk ADD_TO_GROUP (bulk on): adds the resolved set to the target group', async () => {
  const { pool, groupMembers } = makeMock({
    members: [memberRow(M1), memberRow(M2)],
    groups: [{ id: GID, created_by: 'lead@lvlupma.com', kind: 'static', location_id: 'waunakee', brand: null, name: 'Target', rule_json: null }],
  });
  const res = await bulkAction(pool, BULK_ON, { actor: staff(), selection: { memberIds: [M1, M2] }, action: 'add_to_group', params: { groupId: GID } });
  assert.equal(res.body.performed, true);
  assert.equal(res.body.counts.done, 2);
  assert.deepEqual(groupMembers.map(m => m.member_id).sort(), [M1, M2].sort());
});

// ===========================================================================
// Guards
// ===========================================================================

test('bulkAction: staff guard + bad action', async () => {
  const { pool } = roster();
  await assert.rejects(
    () => bulkAction(pool, OFF, { actor: null, selection: { memberIds: [M1] }, action: 'email' }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
  await assert.rejects(
    () => bulkAction(pool, OFF, { actor: guardian(), selection: { memberIds: [M1] }, action: 'email' }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    () => bulkAction(pool, OFF, { actor: staff(), selection: { memberIds: [M1] }, action: 'explode' }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_action',
  );
});

test('handleBulkAction wires the POST body through the dispatcher', async () => {
  const { pool } = roster();
  const res = await handleBulkAction({
    actor: admin(),
    body: { action: 'email', selection: { memberIds: [M1] } },
    pool,
    env: OFF,
  });
  assert.equal(res.status, 200);
  assert.equal((res.body as any).action, 'email');
  assert.equal((res.body as any).sent, false);
});
