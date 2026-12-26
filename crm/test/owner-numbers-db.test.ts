/**
 * How we are doing, on a real local database: the rows add up, days are compared with the same
 * days, and every number opens a list that adds up to it. Invented families only. No network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { liveFinancialsSummary } from '../src/financials-live.ts';
import { howWeAreDoing, spansOf } from '../src/owner-numbers.ts';
import { makeWorld, type World } from './billing-world.ts';

let w: World;
let ref = 0;
const OWNER = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
const ALL = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
before(async () => { w = await makeWorld('crm_owner_numbers_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('delete from imported_payments');
  await w.pool.query('truncate imported_shop_orders, imported_pro_shop_sales, imported_former_members, holds cascade');
});

const add = async (table: string, row: Record<string, unknown>) => {
  const names = Object.keys(row);
  await w.pool.query(`insert into ${table} (${names.join(', ')}) values (${names.map((_, i) => '$' + (i + 1)).join(', ')})`, Object.values(row));
};
const paid = (location: string, on: string, cents: number, over: Record<string, unknown> = {}) => add('imported_payments', { location_id: location, gymdesk_member_id: '501', gymdesk_ref: `on:${++ref}`, paid_on: on, status: 'paid', kind: 'membership', amount_cents: cents, ...over });
const doing = async (range: string, today: string, scope?: string) => await howWeAreDoing(w.pool as any, OWNER, { range, scope }, today) as any;
const find = (view: any, id: string) => [...view.schools, ...view.groups].find((row: any) => row.id === id);

test('days that are not over are only compared with the same number of days', () => {
  const span = (range: any, today: string) => { const { now, before, lastYear } = spansOf(range, today); return [now, before, lastYear].map(days => days && days.from + ' ' + days.through); };
  assert.deepEqual(span('month', '2026-12-25'), ['2026-12-01 2026-12-25', '2026-11-01 2026-11-25', '2025-12-01 2025-12-25']);
  // February has no 31st, so March 31 is beside all of it and never more.
  assert.deepEqual(span('month', '2027-03-31'), ['2027-03-01 2027-03-31', '2027-02-01 2027-02-28', '2026-03-01 2026-03-31']);
  assert.deepEqual(span('last', '2027-01-05'), ['2026-12-01 2026-12-31', '2026-11-01 2026-11-30', '2025-12-01 2025-12-31']);
  assert.deepEqual(span('today', '2028-02-29'), ['2028-02-29 2028-02-29', '2028-02-28 2028-02-28', '2027-02-28 2027-02-28']);
  assert.deepEqual(span('yesterday', '2027-01-01'), ['2026-12-31 2026-12-31', '2026-12-30 2026-12-30', '2025-12-31 2025-12-31']);
  // Friday, December 25: Monday to today, beside the same weekdays.
  assert.deepEqual(span('week', '2026-12-25'), ['2026-12-21 2026-12-25', '2026-12-14 2026-12-18', '2025-12-22 2025-12-26']);
  assert.deepEqual(span('year', '2026-12-25'), ['2026-01-01 2026-12-25', null, '2025-01-01 2025-12-25']);
});

test('every row under the schools is the schools added up, and money per member is worked out again', async () => {
  const prices: Record<string, number> = { waunakee: 20000, eastmad: 18000, verona: 15000, deforest: 12000, goninjaW: 9000, goninjaV: 7000 };
  for (const [index, id] of ALL.entries()) {
    for (let n = 0; n <= index % 3; n += 1) await w.kid({ location: id, cents: prices[id], dueOn: '2027-01-20', started: '2027-01-0' + (n + 1) });
    await paid(id, '2025-01-01', 100);
    await paid(id, '2026-01-10', 5000);
    await paid(id, '2026-12-10', 7000);
    await paid(id, '2027-01-05', prices[id], { fee_cents: 300, total_cents: prices[id] + 300 });
  }
  const view = await doing('month', '2027-01-15');
  assert.deepEqual(view.groups.map((row: any) => row.id), ['lvlup', 'goninja', 'all']);
  for (const [id, list] of [['all', ALL], ['lvlup', ALL.slice(0, 4)], ['goninja', ALL.slice(4)]] as Array<[string, string[]]>) {
    const row = find(view, id);
    for (const field of ['revenueCents', 'totalCents', 'students', 'paying', 'joined', 'left', 'toComeCents', 'toComeCount']) {
      assert.equal(row[field], list.reduce((sum, school) => sum + find(view, school)[field], 0), `${id} ${field}`);
    }
    assert.equal(row.before.totalCents, 7000 * list.length);
    assert.equal(row.lastYear.totalCents, 5000 * list.length);
    assert.equal(row.revenuePerMemberCents, Math.round(row.revenueCents / row.paying));
  }
  assert.deepEqual([find(view, 'all').revenueCents, find(view, 'all').totalCents, find(view, 'all').students, find(view, 'all').joined], [81000, 82800, 12, 12]);
  assert.notEqual(find(view, 'all').revenuePerMemberCents, view.schools.reduce((sum: number, row: any) => sum + row.revenuePerMemberCents, 0));
  // The names and bills behind each number are the same count and the same money.
  assert.equal(view.people.joined.length, 12);
  const list = async (name: string) => (await howWeAreDoing(w.pool as any, OWNER, { list: name }, '2027-01-15') as any).rows;
  const [students, coming] = [await list('students'), await list('coming')];
  for (const row of view.schools) {
    assert.deepEqual([students.filter((one: any) => one.locationId === row.id).length, students.filter((one: any) => one.locationId === row.id && one.pays).length], [row.students, row.paying]);
    assert.equal(coming.filter((one: any) => one.locationId === row.id).reduce((sum: number, one: any) => sum + one.cents, 0), row.toComeCents);
  }
  assert.equal(coming.length, find(view, 'all').toComeCount);
});

test('the collected number is the total of the list it opens, and what Billing and Today say', async () => {
  await paid('waunakee', '2027-01-03', 10000, { total_cents: 10300, fee_cents: 300 });
  await paid('goninjaW', '2027-01-03', 9900, { total_cents: 10197, fee_cents: 297 });
  await add('imported_shop_orders', { location_id: 'verona', gymdesk_ref: 'o-1', sold_on: '2027-01-04', amount_cents: 2000, tax_cents: 110, total_cents: 2110, status: 'paid' });
  await add('manual_payments', { payment_ref: crypto.randomUUID(), location_id: 'waunakee', paid_on: '2027-01-02', amount_cents: 2000, tax_cents: 110, status: 'paid', kind: 'retail', method: 'cash', method_label: 'Cash' });
  // In GymDesk and in the ledger: one payment.
  await add('manual_payments', { payment_ref: crypto.randomUUID(), location_id: 'waunakee', paid_on: '2027-01-02', amount_cents: 6000, fee_cents: 180, status: 'paid', kind: 'tuition', method: 'card', method_label: 'Visa', gateway_trans_id: '7001' });
  await paid('waunakee', '2027-01-02', 6000, { total_cents: 6180, fee_cents: 180, gateway_txn_ref: '7001' });
  const view = await doing('month', '2027-01-15');
  const ask = async (more: string) => (await w.call(w.login(), 'GET', '/v1/billing/transactions?from=2027-01-01&to=2027-01-15' + more)).body as any;
  for (const row of view.schools) assert.equal((await ask('&locationId=' + row.id)).totals.netCents, row.totalCents, row.id);
  assert.equal((await ask('')).totals.netCents, find(view, 'all').totalCents);
  assert.equal((await ask('&brand=lvlup')).totals.netCents, find(view, 'lvlup').totalCents);
  assert.equal((await ask('&brand=goninja')).totals.netCents, find(view, 'goninja').totalCents);
  const billing = await liveFinancialsSummary(w.pool as any, OWNER, { scope: 'all', asOf: '2027-01-15' }, {}) as any;
  const today = (await w.call(w.login(), 'GET', '/v1/desk/today?asOf=2027-01-15')).body as any;
  assert.deepEqual([billing.tiles.collected.cents, today.revenueCents], [find(view, 'all').revenueCents, find(view, 'all').revenueCents]);
  assert.equal(today.collected.totalCents, find(view, 'all').totalCents);
});

test('a school with no payments that far back says so, and the group is compared without it', async () => {
  await paid('waunakee', '2025-06-01', 100);
  await paid('waunakee', '2026-01-05', 4000);
  await paid('waunakee', '2027-01-05', 5000);
  await paid('eastmad', '2026-06-01', 100);
  await paid('eastmad', '2027-01-05', 9000);
  const view = await doing('month', '2027-01-15');
  assert.equal(find(view, 'eastmad').lastYear, null);
  assert.equal(find(view, 'verona').lastYear, null);
  assert.deepEqual([find(view, 'lvlup').lastYear.totalCents, find(view, 'lvlup').lastYear.againstCents, find(view, 'lvlup').lastYear.missing], [4000, 5000, ['eastmad', 'verona', 'deforest']]);
  // There, and quiet that month, is a zero.
  assert.equal(find(view, 'eastmad').before.totalCents, 0);
});

test('joined and left are people: not a trial, not a new plan, and everyone GymDesk lists', async () => {
  const kid = await w.kid({ name: 'Moves', started: '2026-06-01', dueOn: '2027-01-20' });
  await w.kid({ name: 'Tries', status: 'trial', started: '2027-01-03', schedule: false });
  await w.kid({ name: 'New', started: '2027-01-04', dueOn: '2027-01-20' });
  const plan = await w.plan('waunakee', 'Legacy', 24900);
  const next = (await w.one(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', 'lvlup', '2027-01-06', '2027-01-06') returning id::text as id`, [kid.family, plan])).id;
  await w.pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [next, kid.member]);
  const gone = await w.kid({ name: 'Leaves', started: '2026-02-01', dueOn: '2027-01-20', status: 'cancelled', memberStatus: 'cancelled' });
  await w.pool.query(`update members set canceled_on = '2027-01-08' where id = $1`, [gone.member]);
  await add('imported_former_members', { location_id: 'waunakee', gymdesk_member_id: 'f-1', status: 'cancelled', first_name: 'Former', last_name: 'Sample', canceled_on: '2027-01-02' });
  const view = await doing('month', '2027-01-15');
  assert.deepEqual(view.people.joined.map((row: any) => row.name), ['New Sample']);
  assert.deepEqual(view.people.left.map((row: any) => row.name), ['Leaves Sample', 'Former Sample']);
  const row = find(view, 'waunakee');
  assert.deepEqual([row.joined, row.left, row.students], [1, 2, 2]);
  const today = (await w.call(w.login(), 'GET', '/v1/desk/today?asOf=2027-01-15')).body as any;
  const january = today.months.find((month: any) => month.key === '2027-01');
  assert.ok(Object.values(january).includes(1) && Object.values(january).includes(2), JSON.stringify(january));
});

test('a login sees its own schools, and one without the revenue right is refused the way it is now', async () => {
  const path = '/v1/financials/summary';
  const lead = w.login({ role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], platformRole: 'school_lead' });
  const mine = await w.call(lead, 'GET', path + '?view=doing');
  assert.deepEqual([mine.status, mine.body.schools.map((row: any) => row.id), mine.body.groups], [200, ['waunakee'], []]);
  assert.equal((await w.call(lead, 'GET', path + '?view=doing&scope=verona')).status, 403);
  assert.equal((await w.call(lead, 'GET', path + '?view=doing&scope=all')).status, 403);
  const plain = w.login({ role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], canFinance: false, platformRole: 'front_desk' });
  const [now, then] = [await w.call(plain, 'GET', path + '?view=doing'), await w.call(plain, 'GET', path + '?scope=waunakee')];
  assert.deepEqual([now.status, now.body], [then.status, then.body]);
  assert.equal(now.status, 403);
  assert.equal((await w.call(w.login(), 'GET', path + '?view=doing&range=ever')).status, 400);
});
