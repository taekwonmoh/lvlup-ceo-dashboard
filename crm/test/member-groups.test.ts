/**
 * Member groups (bulk-member-actions backend). DB-free and network-free — an in-memory
 * pg mock stands in for Postgres, and no path here sends a message or writes a charge.
 *
 * What is proven:
 *   - createGroup: a STATIC group from a hand-picked selection (and seeded from a saved
 *     basket), and a RULE group from an audience filter (no members stored; filter kept).
 *   - location scope: a member outside the actor's schools can never be added (404).
 *   - list / get / rename / add / remove / delete round-trip; add de-dupes across calls.
 *   - resolveGroup returns static ids or the live rule filter for the dispatcher.
 *   - the BULK_ACTIONS_ENABLED write gate: every write refused while off; reads still work.
 *   - staff guard (401/403); a rule group refuses hand-picked member edits.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addGroupMembers,
  bulkActionsEnabled,
  createGroup,
  deleteGroup,
  getGroup,
  handleMemberGroups,
  isMemberGroupsPath,
  listGroups,
  removeGroupMember,
  resolveGroup,
  updateGroup,
  type MemberGroupsEnv,
} from '../src/member-groups.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const ON: MemberGroupsEnv = { BULK_ACTIONS_ENABLED: '1' };
const OFF: MemberGroupsEnv = { BULK_ACTIONS_ENABLED: '0' };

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

type Row = Record<string, any>;

/** Any marker that would mean a charge, a gateway/send call, or a sync. */
function sendOrChargeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s => /authorize|gateway|resend|intuit|\bcharge\b|twilio/i.test(s));
}

function makeMock(seed: { members?: Row[]; basketItems?: Record<string, string[]>; basketOwner?: string } = {}) {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const members = new Map((seed.members ?? []).map(m => [String(m.id), m]));
  const groups: Row[] = [];
  const groupMembers: Row[] = []; // { group_id, member_id, added_at }
  const baskets = new Map(Object.keys(seed.basketItems ?? {}).map(id => [id, { id, owner: seed.basketOwner ?? 'lead@lvlupma.com' }]));
  const basketItems = seed.basketItems ?? {};
  const seenSql: string[] = [];

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // --- member scope check ---
    if (q.startsWith('select id, location_id from members where id = any')) {
      const ids = (params[0] as string[]) ?? [];
      const rows = ids.map(id => members.get(id)).filter(Boolean)
        .map(m => ({ id: String(m!.id), location_id: m!.location_id }));
      return { rows, rowCount: rows.length };
    }

    // --- basket seed ---
    if (q.startsWith('select i.member_id') && q.includes('from email_recipient_basket_items i')) {
      const [basketId, owner] = params as [string, string];
      const b = baskets.get(basketId);
      const ids = b && b.owner === owner ? (basketItems[basketId] ?? []) : [];
      return { rows: ids.map(member_id => ({ member_id })), rowCount: ids.length };
    }
    if (q.startsWith('select 1 from email_recipient_baskets')) {
      const [basketId, owner] = params as [string, string];
      const b = baskets.get(basketId);
      const hit = !!b && b.owner === owner;
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 };
    }

    // --- member_groups writes/reads ---
    if (q.startsWith('insert into member_groups')) {
      const isRule = q.includes("'rule'");
      const row: Row = isRule
        ? { id: uuid(), created_by: params[0], location_id: params[1], brand: params[2], name: params[3], kind: 'rule', rule_json: JSON.parse(String(params[4])), created_at: 't0', updated_at: 't0' }
        : { id: uuid(), created_by: params[0], location_id: params[1], brand: params[2], name: params[3], kind: 'static', rule_json: null, created_at: 't0', updated_at: 't0' };
      groups.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (q.startsWith('select g.id') && q.includes('from member_groups g')) {
      const owner = String(params[0]);
      const rows = groups.filter(g => g.created_by === owner).map(g => ({
        ...g, member_count: groupMembers.filter(m => m.group_id === g.id).length,
      }));
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith('select id, created_by, location_id, brand, name, kind, rule_json') && q.includes('from member_groups where id = $1')) {
      const g = groups.find(x => x.id === String(params[0]));
      return { rows: g ? [{ ...g }] : [], rowCount: g ? 1 : 0 };
    }
    if (q.startsWith('update member_groups') && q.includes('set name =')) {
      const [id, owner] = params as any[];
      const g = groups.find(x => x.id === id && x.created_by === owner);
      if (!g) return { rows: [], rowCount: 0 };
      const [, , hasName, name, hasBrand, brand, hasLoc, location] = params as any[];
      if (hasName) g.name = name;
      if (hasBrand) g.brand = brand;
      if (hasLoc) g.location_id = location;
      g.updated_at = 't1';
      return { rows: [{ ...g }], rowCount: 1 };
    }
    if (q.startsWith('update member_groups set updated_at = now()')) {
      const g = groups.find(x => x.id === String(params[0]));
      if (g) g.updated_at = 't1';
      return { rows: [], rowCount: g ? 1 : 0 };
    }
    if (q.startsWith('delete from member_groups')) {
      const idx = groups.findIndex(x => x.id === String(params[0]) && x.created_by === String(params[1]));
      if (idx >= 0) {
        const [removed] = groups.splice(idx, 1);
        for (let i = groupMembers.length - 1; i >= 0; i--) if (groupMembers[i].group_id === removed.id) groupMembers.splice(i, 1);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // --- member_group_members writes/reads ---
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
    if (q.startsWith('delete from member_group_members')) {
      const groupId = String(params[0]);
      const memberId = String(params[1]);
      const idx = groupMembers.findIndex(m => m.group_id === groupId && m.member_id === memberId);
      if (idx >= 0) groupMembers.splice(idx, 1);
      return { rows: [], rowCount: idx >= 0 ? 1 : 0 };
    }
    if (q.startsWith('select member_id from member_group_members')) {
      const groupId = String(params[0]);
      const rows = groupMembers.filter(m => m.group_id === groupId)
        .sort((a, b) => String(a.added_at).localeCompare(String(b.added_at)))
        .map(m => ({ member_id: m.member_id }));
      return { rows, rowCount: rows.length };
    }

    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, groups, groupMembers, seenSql };
}

function memberRow(id: string, over: Partial<Row> = {}): Row {
  return { id, family_id: 'fam-' + id, location_id: 'waunakee', birth_date: null, status: 'active', first_name: 'Kid', last_name: 'One', ...over };
}

// ===========================================================================
// Routes
// ===========================================================================

test('isMemberGroupsPath matches the CRUD + member routes', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  assert.equal(isMemberGroupsPath('GET', ['v1', 'member-groups']), true);
  assert.equal(isMemberGroupsPath('POST', ['v1', 'member-groups']), true);
  assert.equal(isMemberGroupsPath('GET', ['v1', 'member-groups', id]), true);
  assert.equal(isMemberGroupsPath('PATCH', ['v1', 'member-groups', id]), true);
  assert.equal(isMemberGroupsPath('DELETE', ['v1', 'member-groups', id]), true);
  assert.equal(isMemberGroupsPath('POST', ['v1', 'member-groups', id, 'members']), true);
  assert.equal(isMemberGroupsPath('DELETE', ['v1', 'member-groups', id, 'members', M1]), true);
  assert.equal(isMemberGroupsPath('GET', ['v1', 'members', 'pipeline']), false);
});

test('bulkActionsEnabled is on only for the exact string "1"', () => {
  assert.equal(bulkActionsEnabled({ BULK_ACTIONS_ENABLED: '1' }), true);
  assert.equal(bulkActionsEnabled({ BULK_ACTIONS_ENABLED: '0' }), false);
  assert.equal(bulkActionsEnabled({ BULK_ACTIONS_ENABLED: 'true' }), false);
  assert.equal(bulkActionsEnabled(undefined), false);
});

// ===========================================================================
// Create — static from a selection + a basket, and a rule group
// ===========================================================================

test('createGroup makes a STATIC group from a hand-picked selection', async () => {
  const { pool, groups, groupMembers, seenSql } = makeMock({ members: [memberRow(M1), memberRow(M2)] });
  const res = await createGroup(pool, staff(), ON, { name: 'Testing invitees', memberIds: [M1, M2] });
  assert.equal(res.status, 201);
  const group = (res.body as any).group;
  assert.equal(group.kind, 'static');
  assert.equal(group.name, 'Testing invitees');
  assert.deepEqual(group.memberIds.sort(), [M1, M2].sort());
  assert.equal(groups.length, 1);
  assert.equal(groupMembers.length, 2);
  assert.equal(sendOrChargeMarkers(seenSql), false);
});

test('createGroup seeds a STATIC group from a saved basket and de-dupes', async () => {
  const basketId = '00000000-0000-4000-8000-0000000000b1';
  const { pool } = makeMock({
    members: [memberRow(M1), memberRow(M2), memberRow(M3)],
    basketItems: { [basketId]: [M2, M3] },
    basketOwner: 'lead@lvlupma.com',
  });
  const res = await createGroup(pool, staff(), ON, { name: 'Combo', memberIds: [M1, M2], basketId });
  const group = (res.body as any).group;
  assert.deepEqual(group.memberIds.sort(), [M1, M2, M3].sort(), 'union of selection + basket, de-duped');
});

test('createGroup makes a RULE group from an audience filter, storing no members', async () => {
  const { pool, groupMembers } = makeMock();
  const res = await createGroup(pool, staff(), ON, { name: 'Active Waunakee', rule: { location: 'waunakee', status: 'active' } });
  assert.equal(res.status, 201);
  const group = (res.body as any).group;
  assert.equal(group.kind, 'rule');
  assert.equal(group.rule.location, 'waunakee');
  assert.equal(groupMembers.length, 0, 'a rule group stores no members');
});

test('createGroup refuses a member outside the actor location scope (404)', async () => {
  const { pool } = makeMock({ members: [memberRow(M1), memberRow(M_VERONA, { location_id: 'verona' })] });
  await assert.rejects(
    () => createGroup(pool, staff(['waunakee']), ON, { name: 'Mixed', memberIds: [M1, M_VERONA] }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

// ===========================================================================
// Write gate
// ===========================================================================

test('every group WRITE is refused while BULK_ACTIONS_ENABLED is off', async () => {
  const { pool, groups, groupMembers } = makeMock({ members: [memberRow(M1)] });
  const gid = '00000000-0000-4000-8000-0000000000c1';
  for (const call of [
    () => createGroup(pool, staff(), OFF, { name: 'x', memberIds: [M1] }),
    () => updateGroup(pool, staff(), OFF, gid, { name: 'y' }),
    () => addGroupMembers(pool, staff(), OFF, gid, { memberIds: [M1] }),
    () => removeGroupMember(pool, staff(), OFF, gid, M1),
    () => deleteGroup(pool, staff(), OFF, gid),
  ]) {
    await assert.rejects(call, (e: unknown) => e instanceof CrmError && e.status === 403 && e.code === 'bulk_actions_disabled');
  }
  assert.equal(groups.length, 0);
  assert.equal(groupMembers.length, 0);
});

// ===========================================================================
// List / get / rename / add / remove / delete + resolveGroup
// ===========================================================================

test('a group round-trips: create, list, add (de-dupe), remove, rename, resolve, delete', async () => {
  const { pool } = makeMock({ members: [memberRow(M1), memberRow(M2), memberRow(M3)] });
  const a = staff();
  const created = (await createGroup(pool, a, ON, { name: 'Group A', memberIds: [M1] })).body as any;
  const id = created.group.id;

  // list
  const listed = (await listGroups(pool, a)).body as any;
  assert.equal(listed.groups.length, 1);
  assert.equal(listed.groups[0].memberCount, 1);

  // add (M1 again de-dupes, M2 + M3 added)
  const added = (await addGroupMembers(pool, a, ON, id, { memberIds: [M1, M2, M3] })).body as any;
  assert.deepEqual(added.group.memberIds.sort(), [M1, M2, M3].sort());

  // remove
  const removed = (await removeGroupMember(pool, a, ON, id, M2)).body as any;
  assert.deepEqual(removed.group.memberIds.sort(), [M1, M3].sort());

  // rename
  const renamed = (await updateGroup(pool, a, ON, id, { name: 'Group A2' })).body as any;
  assert.equal(renamed.group.name, 'Group A2');

  // resolveGroup for the dispatcher
  const resolution = await resolveGroup(pool, a, id);
  assert.equal(resolution.kind, 'static');
  assert.deepEqual((resolution as any).memberIds.sort(), [M1, M3].sort());

  // get
  const got = ((await getGroup(pool, a, id)) as any).body;
  assert.deepEqual(got.group.memberIds.sort(), [M1, M3].sort());

  // delete
  const del = (await deleteGroup(pool, a, ON, id)).body as any;
  assert.equal(del.deleted, true);
  assert.equal(((await listGroups(pool, a)) as any).body.groups.length, 0);
});

test('resolveGroup returns the live filter for a rule group', async () => {
  const { pool } = makeMock();
  const a = staff();
  const created = (await createGroup(pool, a, ON, { name: 'Rule', rule: { location: 'waunakee' } })).body as any;
  const resolution = await resolveGroup(pool, a, created.group.id);
  assert.equal(resolution.kind, 'rule');
  assert.equal((resolution as any).filter.location, 'waunakee');
});

test('a rule group refuses hand-picked member edits', async () => {
  const { pool } = makeMock({ members: [memberRow(M1)] });
  const a = staff();
  const created = (await createGroup(pool, a, ON, { name: 'Rule', rule: { location: 'waunakee' } })).body as any;
  await assert.rejects(
    () => addGroupMembers(pool, a, ON, created.group.id, { memberIds: [M1] }),
    (e: unknown) => e instanceof CrmError && e.status === 409 && e.code === 'rule_group',
  );
});

test('a group is private to its creator — another staffer gets 404', async () => {
  const { pool } = makeMock({ members: [memberRow(M1)] });
  const created = (await createGroup(pool, staff(), ON, { name: 'Mine', memberIds: [M1] })).body as any;
  const other = { ...staff(), email: 'other@lvlupma.com' };
  await assert.rejects(
    () => getGroup(pool, other, created.group.id),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

// ===========================================================================
// Auth guards via the handler
// ===========================================================================

test('handleMemberGroups: unauthenticated → 401, guardian → 403', async () => {
  const { pool } = makeMock();
  await assert.rejects(
    () => handleMemberGroups({ method: 'GET', parts: ['v1', 'member-groups'], actor: null, body: {}, pool, env: ON }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
  await assert.rejects(
    () => handleMemberGroups({ method: 'GET', parts: ['v1', 'member-groups'], actor: guardian(), body: {}, pool, env: ON }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});
