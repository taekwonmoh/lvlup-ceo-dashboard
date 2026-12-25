/**
 * Who may change a login, against Postgres. Nobody gives more access than they
 * have, changes their own, adds an owner without being one, or removes the last
 * owner, and a one-school login stays inside its own school. Invented people only.
 */
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { handleAdminSettings } from '../src/admin-settings.ts';
import type { Actor } from '../src/auth.ts';
import { LOCATION_IDS } from '../src/automations.ts';
import { handleHouseholdDiscounts } from '../src/household-discount-rules.ts';
import { migrate } from '../src/migrate.ts';
import type { SqlPool } from '../src/query.ts';
import { handleSchoolSettings } from '../src/school-settings.ts';
import { ACCESS_KEYS, actorFromStaffRow, type AccessKey, type StaffAccessMap } from '../src/staff-access.ts';
import { handleTaxReceipts } from '../src/tax.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

let pool: pg.Pool;
let db: SqlPool;
const ids: Record<string, string> = {};

const flags = (...on: AccessKey[]) => Object.fromEntries(ACCESS_KEYS.map(key => [key, on.includes(key)])) as StaffAccessMap;
const actor = (role: 'admin' | 'staff', email: string, over: Partial<Actor> = {}): Actor => ({
  role, email, locationIds: [], familyIds: [], memberId: null, canFinance: role === 'admin', exp: Math.floor(Date.now() / 1000) + 3600, ...over,
});
/** An owner as the CRM sees one with the staff list on, and with it off. */
const OWNERS = [actor('admin', 'owner@example.test', { access: flags(...ACCESS_KEYS) }), actor('admin', 'owner@example.test')];
const LEAD = actor('staff', 'lead@example.test', { locationIds: ['waunakee'], access: flags('settings', 'pos') });

async function call(who: Actor, method: string, path: string, body: Record<string, unknown> = {}, on = '1', enforced = '1') {
  try {
    const res = await handleAdminSettings({ method, parts: ('v1/admin/' + path).split('/'), actor: who, body, pool: db, env: { ADMIN_SETTINGS_WRITE_ENABLED: on, STAFF_ACCESS_LOOKUP_ENABLED: enforced } });
    return { status: res.status, body: res.body as any };
  } catch (err) {
    const e = err as { status?: number; code?: string };
    if (!e.status) throw err;
    return { status: e.status, body: { code: e.code } as any };
  }
}
const row = async (name: string) => (await pool.query(`select * from staff_users where id = $1`, [ids[name]])).rows[0];

async function login(name: string, over: { role?: string; preset?: string; access?: AccessKey[]; schools?: string[] } = {}) {
  const on = over.access || [];
  const made = await pool.query(
    `insert into staff_users (email, name, firebase_role, dash_role, can_finance, active, access_preset,
       access_revenue, access_billing, access_payroll, access_reports, access_pos, access_events, access_messaging, access_settings)
     values ($1, $2, $3, $4, false, true, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`,
    [name + '@example.test', name, over.role || 'staff', over.role === 'admin' ? 'admin' : 'frontdesk', over.preset || 'front_desk',
      ...(['revenue', 'billing', 'payroll', 'reports', 'pos', 'events', 'messaging', 'settings'] as AccessKey[]).map(key => on.includes(key))],
  );
  ids[name] = String(made.rows[0].id);
  for (const school of over.schools || []) await pool.query(`insert into staff_location_grants (staff_id, location_id) values ($1, $2)`, [ids[name], school]);
}

before(async () => {
  bootstrapDatabase('crm_settings_staff_test');
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/crm_settings_staff_test' });
  db = pool as unknown as SqlPool;
  await migrate(pool);
  grantCrmApp();
});
after(async () => { if (pool) await pool.end(); });

beforeEach(async () => {
  await pool.query(`delete from staff_location_grants`);
  await pool.query(`delete from staff_users`);
  await pool.query(`delete from school_settings_history`);
  await login('owner', { role: 'admin', preset: 'owner', access: [...ACCESS_KEYS] });
  await login('lead', { access: ['settings', 'pos'], schools: ['waunakee'] });
  await login('desk', { access: ['pos'], schools: ['waunakee'] });
  await login('other', { access: ['pos'], schools: ['verona'] });
  await login('both', { access: ['pos'], schools: ['waunakee', 'verona'] });
  await login('money', { access: ['pos', 'revenue'], schools: ['waunakee'] });
});

test('a school login sees only its own school’s staff and no owner', async () => {
  const listed = await call(LEAD, 'GET', 'staff');
  assert.deepEqual(listed.body.staff.map((s: any) => [s.name, s.canEdit]).sort(), [['both', false], ['desk', true], ['lead', true], ['money', false]]);
  assert.deepEqual(listed.body.schools, ['waunakee']);
  assert.deepEqual(listed.body.canGrant.sort(), ['pos', 'settings']);
  assert.equal(listed.body.canAddOwner, false);
  for (const owner of OWNERS) assert.equal((await call(owner, 'GET', 'staff')).body.staff.length, 6);
  assert.deepEqual((await call(LEAD, 'GET', 'locations')).body.locations.map((l: any) => l.locationId), ['waunakee']);
});

test('a login without the Settings right gets nothing', async () => {
  for (const who of [
    actor('staff', 'desk@example.test', { locationIds: ['waunakee'] }),
    actor('staff', 'desk@example.test', { locationIds: ['waunakee'], canFinance: true, access: flags('revenue', 'billing', 'pos') }),
  ]) {
    assert.equal((await call(who, 'GET', 'staff')).status, 403);
    assert.equal((await call(who, 'POST', 'staff', { email: 'new@example.test', schools: ['waunakee'] })).status, 403);
    assert.equal((await call(who, 'PATCH', 'staff/' + ids.desk, { access: flags('settings') })).status, 403);
    assert.equal((await call(who, 'DELETE', 'staff/' + ids.other)).status, 403);
  }
});

test('nobody can give more access than they have, or work outside their schools', async () => {
  const before = await pool.query(`select count(*)::int as n from staff_users`);
  const add = (body: Record<string, unknown>) => call(LEAD, 'POST', 'staff', { email: 'new@example.test', name: 'New', ...body });
  const tries: Array<[Record<string, unknown>, string]> = [
    [{ role: 'admin', schools: ['waunakee'], access: flags('pos') }, 'owner_only'],
    [{ dashRole: 'admin', schools: ['waunakee'], access: flags('pos') }, 'owner_only'],
    [{ preset: 'owner', schools: ['waunakee'], access: flags('pos') }, 'owner_only'],
    [{ schools: ['waunakee'], access: flags('pos', 'revenue') }, 'more_access'],
    [{ schools: ['waunakee'], canFinance: true, access: flags('pos', 'revenue') }, 'more_access'],
    [{ schools: ['waunakee', 'verona'], access: flags('pos') }, 'other_school'],
    [{ schools: ['verona'], access: flags('pos') }, 'other_school'],
    [{ schools: [], access: flags('pos') }, 'school_required'],
  ];
  for (const [body, code] of tries) {
    const res = await add(body);
    assert.deepEqual([res.status, res.body.code], [403, code], JSON.stringify(body));
  }
  assert.equal((await pool.query(`select count(*)::int as n from staff_users`)).rows[0].n, before.rows[0].n, 'a refused login is not left behind');
  assert.equal((await add({ schools: ['waunakee'], access: flags('pos') })).status, 201);

  const edit = async (name: string, body: Record<string, unknown>) => (await call(LEAD, 'PATCH', 'staff/' + ids[name], body)).body.code;
  assert.equal(await edit('desk', { access: flags('pos', 'billing') }), 'more_access');
  assert.equal(await edit('desk', { schools: ['waunakee', 'verona'] }), 'other_school');
  assert.equal(await edit('desk', { schools: [] }), 'school_required');
  assert.equal(await edit('desk', { role: 'admin' }), 'owner_only');
  assert.equal(await edit('other', { name: 'Changed' }), 'other_school');
  assert.equal(await edit('both', { schools: ['waunakee'] }), 'other_school', 'a shared person is not theirs to move');
  assert.equal(await edit('money', { access: flags('pos') }), 'more_access');
  assert.equal(await edit('owner', { active: false }), 'owner_only');
  assert.equal((await call(LEAD, 'DELETE', 'staff/' + ids.owner)).body.code, 'owner_only');
  assert.equal((await call(LEAD, 'DELETE', 'staff/' + ids.other)).body.code, 'other_school');
  assert.equal((await row('owner')).active, true);
  assert.equal((await row('desk')).access_billing, false);
  assert.equal(await edit('desk', { name: 'Desk Sample' }), undefined);
  assert.equal((await row('desk')).name, 'Desk Sample');
});

test('the staff list says whether the Worker obeys it', async () => {
  assert.equal((await call(OWNERS[0], 'GET', 'staff')).body.switchesEnforced, true);
  assert.equal((await call(OWNERS[0], 'GET', 'staff', {}, '1', '0')).body.switchesEnforced, false);
});

test('a login with no name and no school can be turned off and back on', async () => {
  await login('blank');
  await pool.query(`update staff_users set name = null where id = $1`, [ids.blank]);
  for (const active of [false, true]) {
    assert.equal((await call(OWNERS[0], 'PATCH', 'staff/' + ids.blank, { active })).status, 200);
    assert.equal((await row('blank')).active, active);
  }
});

test('nobody changes their own access', async () => {
  const own = (body: Record<string, unknown>) => call(LEAD, 'PATCH', 'staff/' + ids.lead, body);
  assert.equal((await own({ access: flags('settings') })).body.code, 'own_access');
  assert.equal((await own({ access: flags('settings', 'pos', 'revenue') })).status, 403);
  assert.equal((await own({ role: 'admin' })).status, 403);
  assert.equal((await own({ active: false })).body.code, 'own_access');
  assert.equal((await own({ name: 'Lead Sample' })).status, 200);
  await login('second', { role: 'admin', preset: 'owner', access: [...ACCESS_KEYS] });
  for (const owner of OWNERS) {
    assert.equal((await call(owner, 'PATCH', 'staff/' + ids.owner, { schools: ['waunakee'] })).body.code, 'own_access');
    assert.equal((await call(owner, 'DELETE', 'staff/' + ids.owner)).body.code, 'own_access');
  }
});

test('the last owner cannot be removed, limited, or lowered, even by two people at once', async () => {
  // Someone signed in as an owner whose own login is not in the list yet.
  const listed = actor('admin', 'founder@example.test');
  const lower = (name: string, body: Record<string, unknown>) => call(listed, 'PATCH', 'staff/' + ids[name], body);
  for (const body of [{ active: false }, { schools: ['waunakee'] }, { access: flags('pos') }, { role: 'staff', dashRole: 'lead', preset: 'front_desk', access: flags('pos') }]) {
    assert.deepEqual([(await lower('owner', body)).status, (await lower('owner', body)).body.code], [409, 'last_owner'], JSON.stringify(body));
  }
  assert.equal((await call(listed, 'DELETE', 'staff/' + ids.owner)).body.code, 'last_owner');
  await login('second', { role: 'admin', preset: 'owner', access: [...ACCESS_KEYS] });
  const race = await Promise.all([lower('owner', { active: false }), lower('second', { active: false })]);
  assert.deepEqual(race.map(res => res.status).sort(), [200, 409]);
});

test('owners with every school listed run Settings, and the last one is kept', async () => {
  const every = [...LOCATION_IDS];
  await pool.query(`delete from staff_users where id = $1`, [ids.owner]);
  for (const name of ['first', 'second']) await login(name, { role: 'admin', preset: 'owner', access: [...ACCESS_KEYS], schools: every });
  await login('manager', { preset: 'manager', access: ['settings', 'pos'], schools: every });
  const load = async (name: string) => actorFromStaffRow({ ...await row(name), schools: every }, Math.floor(Date.now() / 1000) + 3600);
  const first = await load('first');

  const listed = await call(first, 'GET', 'staff');
  assert.equal(listed.body.staff.length, 8);
  assert.equal(listed.body.canAddOwner, true);
  assert.equal(listed.body.staff.find((s: any) => s.name === 'second').canEdit, true);
  assert.deepEqual(listed.body.staff.find((s: any) => s.name === 'second').schools.sort(), [...every].sort());
  const manager = await call(await load('manager'), 'GET', 'staff');
  assert.equal(manager.body.canAddOwner, false);
  assert.ok(!manager.body.staff.some((s: any) => ['first', 'second'].includes(s.name)));
  assert.equal((await call(await load('manager'), 'PATCH', 'staff/' + ids.second, { name: 'X' })).body.code, 'owner_only');

  // Their own name saves with all six schools still listed.
  const saved = await call(first, 'PATCH', 'staff/' + ids.first, { name: 'First Sample', preset: 'owner', schools: every, access: flags(...ACCESS_KEYS) });
  assert.deepEqual([saved.status, saved.body.staff.schools.length], [200, 6]);
  assert.equal((await call(first, 'PATCH', 'staff/' + ids.second, { schools: every.slice(1) })).status, 200);
  const founder = actor('admin', 'founder@example.test');
  for (const body of [{ schools: every.slice(1) }, { active: false }, { access: flags('pos') }]) {
    assert.equal((await call(founder, 'PATCH', 'staff/' + ids.first, body)).body.code, 'last_owner', JSON.stringify(body));
  }
  // None listed and all listed are the same thing.
  assert.equal((await call(founder, 'PATCH', 'staff/' + ids.first, { schools: [] })).status, 200);
});

test('an owner can add an owner, and every login change is in the history for owners only', async () => {
  const [owner] = OWNERS;
  assert.equal((await call(owner, 'POST', 'staff', { email: 'second@example.test', name: 'Second', role: 'admin', dashRole: 'admin', preset: 'owner' })).status, 201);
  await call(owner, 'PATCH', 'staff/' + ids.desk, { access: flags('pos', 'billing') });
  const history = async (who: Actor) => ((await handleSchoolSettings({ method: 'GET', parts: ['v1', 'settings', 'waunakee', 'history'], actor: who, body: {}, pool: db, env: {} })).body as any).history;
  const seen = await history(owner);
  assert.deepEqual(seen.map((line: any) => [line.section, line.subject, line.by]), [
    ['staff', 'desk@example.test', 'owner@example.test'], ['staff', 'second@example.test', 'owner@example.test'],
  ]);
  assert.equal(seen[0].changes.length, 1);
  assert.deepEqual([seen[0].changes[0].from, seen[0].changes[0].to], [false, true]);
  assert.equal((await history(LEAD)).length, 0);
});

test('staff writes still stop when the switch for them is off', async () => {
  for (const [method, path, body] of [['POST', 'staff', { email: 'new@example.test' }], ['PATCH', 'staff/' + ids.desk, { name: 'X' }], ['DELETE', 'staff/' + ids.desk, {}]] as const) {
    assert.equal((await call(OWNERS[0], method, path, body, '0')).status, 503);
  }
  assert.equal((await row('desk')).name, 'desk');
  assert.equal((await call(OWNERS[0], 'GET', 'staff', {}, '0')).body.staff.some((s: any) => s.canEdit), false);
});

test('a school login cannot rename another school, close one, or change tax or family discounts', async () => {
  assert.equal((await call(LEAD, 'PATCH', 'locations/verona', { name: 'X' })).status, 403);
  assert.equal((await call(LEAD, 'PATCH', 'locations/waunakee', { active: false })).status, 403);
  const tax = (who: Actor, locationId: string) => handleTaxReceipts({
    pool: db, method: 'PUT', parts: ['v1', 'tax-rates'], search: new URLSearchParams(), actor: who, env: {}, body: { locationId, ratePercent: 1, categories: { proshop: true } },
  });
  const money = actor('staff', 'money@example.test', { locationIds: ['waunakee'], access: flags('settings', 'revenue') });
  await assert.rejects(tax(LEAD, 'waunakee'), { status: 403 });
  await assert.rejects(tax(money, 'waunakee'), { code: 'owner_only' });
  await assert.rejects(tax(actor('staff', 'old@example.test', { locationIds: ['waunakee'], canFinance: true }), 'waunakee'), { status: 403 });
  assert.equal((await pool.query(`select 1 from sales_tax_settings`)).rowCount, 0);

  await pool.query('delete from household_discount_rules');
  const rule = (locationId: string, percentOff: number) => ({
    id: 'sample-rule', locationId, program: 'pno', mode: 'best',
    secondChild: { kind: 'percent', percentOff }, thirdPlus: { kind: 'percent', percentOff },
  });
  const put = (who: Actor, r: object) => handleHouseholdDiscounts({
    method: 'PUT', parts: ['v1', 'households', 'discount-rules'], actor: who, body: { rules: [r] }, pool: db, env: { HOUSEHOLD_DISCOUNTS_ENABLED: '1' },
  });
  const ninja = actor('staff', 'ninja@example.test', { locationIds: ['goninjaW'], access: flags('settings', 'revenue') });
  assert.equal((await put(OWNERS[0], rule('goninjaV', 10))).status, 200);
  await assert.rejects(put(ninja, rule('goninjaV', 50)), { status: 403 });
  await assert.rejects(put(ninja, rule('all', 50)), { status: 403 });
  await assert.rejects(put(LEAD, rule('goninjaW', 50)), { status: 403 });
  await put(ninja, rule('goninjaW', 50));
  const kept = await pool.query(`select location_id, second_percent from household_discount_rules where id = 'sample-rule'`);
  assert.deepEqual([kept.rows[0].location_id, Number(kept.rows[0].second_percent)], ['goninjaV', 10], 'another school’s rule is not taken over by its id');
});
