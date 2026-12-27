import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstNameOf, isStaffMePath, staffMe, staffMeFromActor } from '../src/staff-me.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const owner: Actor = {
  role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [],
  memberId: null, canFinance: true, exp: 9_999_999_999,
};

test('staff me path is GET /v1/staff/me', () => {
  assert.equal(isStaffMePath('GET', ['v1', 'staff', 'me']), true);
  assert.equal(isStaffMePath('POST', ['v1', 'staff', 'me']), false);
});

test('first name comes from the staff row, then the email local part', () => {
  assert.equal(firstNameOf('Mike Owner', 'mike@example.test'), 'Mike');
  assert.equal(firstNameOf('', 'alex.sample@example.test'), 'Alex');
  assert.equal(firstNameOf('', 'desk1@example.test'), '');
});

test('owner with no school grants sees every school', () => {
  const me = staffMeFromActor(owner, { name: 'Mike Owner', homeLocationId: null });
  assert.equal(me.firstName, 'Mike');
  assert.equal(me.allSchools, true);
  assert.deepEqual(me.locationIds, []);
});

test('staff me reads the staff_users name and never invents a sample name', async () => {
  const db = {
    query: async () => ({ rows: [{ name: 'Mike Owner', home_location_id: 'waunakee' }], rowCount: 1 }),
  };
  const res = await staffMe(db as unknown as SqlPool, owner);
  assert.equal(res.body.name, 'Mike Owner');
  assert.equal(res.body.firstName, 'Mike');
  assert.equal(res.body.homeLocationId, 'waunakee');
  assert.equal(JSON.stringify(res.body).includes('Alex'), false);
});

test('staff me refuses a signed-out caller', async () => {
  await assert.rejects(() => staffMe({ query: async () => ({ rows: [], rowCount: 0 }) } as unknown as SqlPool, null), (err: unknown) => {
    assert.equal(err instanceof CrmError, true);
    assert.equal((err as CrmError).status, 401);
    return true;
  });
});

test('staff me names the schools with free class booking on, and none before the table is there', async () => {
  const db = (rows: unknown) => ({ query: async (sql: string) => (/first_class_settings/.test(sql) ? (typeof rows === 'function' ? rows() : { rows }) : { rows: [], rowCount: 0 }) }) as unknown as SqlPool;
  assert.deepEqual((await staffMe(db([{ location_id: 'verona' }, { location_id: 'goninjaW' }]), owner)).body.freeClassSchools, ['verona']);
  assert.deepEqual((await staffMe(db(() => { throw Object.assign(new Error('no table'), { code: '42P01' }); }), owner)).body.freeClassSchools, []);
});
