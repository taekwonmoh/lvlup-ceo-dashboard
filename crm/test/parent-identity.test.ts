import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyParentMatch, lookupParentByEmail, type ParentQuery } from '../src/parent-identity.ts';
import type { Actor } from '../src/auth.ts';

function actor(role: Actor['role'] = 'member'): Actor {
  return {
    role,
    email: 'parent@example.test',
    locationIds: [],
    familyIds: [],
    memberId: null,
    canFinance: false,
    platformRole: 'family',
    exp: 9_999_999_999,
  };
}

function db(handlers: Record<string, Array<Record<string, unknown>>>): ParentQuery & { sql: string[] } {
  const sql: string[] = [];
  return {
    sql,
    async query(text: string) {
      sql.push(text);
      if (/from guardians/i.test(text)) return { rows: handlers.guardians || [] };
      if (/from members/i.test(text)) return { rows: handlers.members || [] };
      throw new Error('unexpected sql');
    },
  };
}

test('a claim-only actor has no family until the directory matches', () => {
  const empty = applyParentMatch(actor(), null);
  assert.deepEqual(empty.familyIds, []);
  assert.equal(empty.memberId, null);
  assert.equal(empty.role, 'member');
});

test('a guardian email fills family ids and does not require a staff claim', async () => {
  const client = db({
    guardians: [{ family_id: 'fam-1' }, { family_id: 'fam-1' }, { family_id: 'fam-2' }],
    members: [],
  });
  const match = await lookupParentByEmail(client, 'Parent@Example.Test');
  assert.deepEqual(match, { role: 'guardian', familyIds: ['fam-1', 'fam-2'], memberId: null });
  const signedIn = applyParentMatch(actor(), match);
  assert.equal(signedIn.role, 'guardian');
  assert.deepEqual(signedIn.familyIds, ['fam-1', 'fam-2']);
  assert.equal(signedIn.canFinance, false);
  assert.ok(client.sql.every(text => !/phone/i.test(text)));
});

test('one member row with the same email sets memberId on the guardian', async () => {
  const match = await lookupParentByEmail(db({
    guardians: [{ family_id: 'fam-1' }],
    members: [{ id: 'mem-1', family_id: 'fam-1' }],
  }), 'parent@example.test');
  assert.equal(match?.role, 'guardian');
  assert.equal(match?.memberId, 'mem-1');
});

test('a member email with no guardian becomes that member', async () => {
  const match = await lookupParentByEmail(db({
    guardians: [],
    members: [{ id: 'mem-9', family_id: 'fam-9' }],
  }), 'student@example.test');
  assert.deepEqual(match, { role: 'member', familyIds: ['fam-9'], memberId: 'mem-9' });
});

test('several member rows do not guess a member id', async () => {
  const match = await lookupParentByEmail(db({
    guardians: [],
    members: [
      { id: 'mem-1', family_id: 'fam-1' },
      { id: 'mem-2', family_id: 'fam-2' },
    ],
  }), 'shared@example.test');
  assert.equal(match?.role, 'member');
  assert.equal(match?.memberId, null);
  assert.deepEqual(match?.familyIds, ['fam-1', 'fam-2']);
});

test('an unknown email stays empty', async () => {
  const match = await lookupParentByEmail(db({ guardians: [], members: [] }), 'nobody@example.test');
  assert.equal(match, null);
});

test('a staff claim keeps staff access and still receives family ids', () => {
  const staff = actor('staff');
  staff.role = 'staff';
  staff.locationIds = ['waunakee'];
  staff.canFinance = true;
  const next = applyParentMatch(staff, { role: 'guardian', familyIds: ['fam-1'], memberId: 'mem-1' });
  assert.equal(next.role, 'staff');
  assert.deepEqual(next.familyIds, ['fam-1']);
  assert.equal(next.memberId, 'mem-1');
  assert.deepEqual(next.locationIds, ['waunakee']);
  assert.equal(next.canFinance, true);
});

test('a missing database leaves the parent with no family', async () => {
  const down: ParentQuery = {
    async query() {
      const err = new Error('Database is unavailable.') as Error & { code?: string };
      err.code = 'database_unconfigured';
      throw err;
    },
  };
  assert.equal(await lookupParentByEmail(down, 'parent@example.test'), null);
});

test('a lookup failure does not sign the parent in', async () => {
  const broken: ParentQuery = {
    async query() { throw new Error('connection refused'); },
  };
  await assert.rejects(
    () => lookupParentByEmail(broken, 'parent@example.test'),
    (err: unknown) => (err as { code?: string }).code === 'auth_unavailable',
  );
});
