/**
 * How we are doing, on a real local database: the rows add up, days are compared with the same
 * days, and every number opens a list that adds up to it. Invented families only. No network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { addDays } from '../src/billing.ts';
import { chicagoToday } from '../src/dates.ts';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { liveFinancialsSummary } from '../src/financials-live.ts';
import { howWeAreDoing, spansOf } from '../src/owner-numbers.ts';
import { ENV, makeWorld, type World } from './billing-world.ts';

let w: World;
let ref = 0;
const OWNER = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
const ALL = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
before(async () => { w = await makeWorld('crm_owner_numbers_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('delete from imported_payments');
  await w.pool.query('truncate imported_shop_orders, imported_pro_shop_sales, imported_former_members, holds, membership_freezes, scheduled_cancellations cascade');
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

const TODAY = chicagoToday();
/** How we are doing for one school, the names behind its students, and Today's headcount. They have to agree. */
async function students(id = 'waunakee', today = TODAY) {
  const row = find(await doing('month', today), id);
  const list = ((await howWeAreDoing(w.pool as any, OWNER, { list: 'students' }, today) as any).rows as any[]).filter(one => one.locationId === id);
  assert.deepEqual([list.length, list.filter(one => one.pays).length], [row.students, row.paying]);
  const desk = (await w.call(w.login(), 'GET', '/v1/desk/today?asOf=' + today)).body as any;
  assert.equal(desk.headcount, find(await doing('month', today), 'all').students, 'Today says the same');
  return { names: list.map(one => one.name.split(' ')[0]), pays: list.filter(one => one.pays).map(one => one.name.split(' ')[0]), row };
}

test('a student on hold is not counted, whoever put them on hold, and comes back by itself', async () => {
  const due = addDays(TODAY, 45);
  const [plain, held, frozen, later] = [await w.kid({ name: 'Plain', dueOn: due }), await w.kid({ name: 'Held', dueOn: due }), await w.kid({ name: 'Frozen', dueOn: due }), await w.kid({ name: 'Later', dueOn: due })];
  assert.deepEqual((await students()).names, ['Frozen', 'Held', 'Later', 'Plain']);
  const ok = async (path: string, body: unknown) => { const res = await w.call(w.login(), 'POST', path, body); assert.ok(res.status < 300, JSON.stringify(res.body)); };
  await ok('/v1/members/pipeline/hold', { memberId: held.member, reason: 'travel', resumeOn: addDays(TODAY, 30) });
  await ok(`/v1/memberships/${frozen.membership}/freeze`, { startOn: TODAY, endOn: addDays(TODAY, 30), reason: 'travel' });
  // A hold that has not begun leaves them here until it does.
  await ok(`/v1/memberships/${later.membership}/freeze`, { startOn: addDays(TODAY, 10), endOn: addDays(TODAY, 40), reason: 'travel' });
  await paid('waunakee', TODAY, 30000);
  const now = await students();
  assert.deepEqual([now.names, now.pays], [['Later', 'Plain'], ['Later', 'Plain']]);
  assert.equal(now.row.revenuePerMemberCents, 15000);
  assert.deepEqual((await students('waunakee', addDays(TODAY, 12))).names, ['Plain']);
  assert.deepEqual((await students('waunakee', addDays(TODAY, 31))).names, ['Frozen', 'Plain']);
  assert.ok(plain.member);
});

test('a student who gave notice counts until the last day, and then under Left', async () => {
  await w.kid({ name: 'Stays', dueOn: addDays(TODAY, 45) });
  const kid = await w.kid({ name: 'Leaves', dueOn: addDays(TODAY, 45) });
  // They are gone on the day the cancellation is for, so the day before is the last one.
  const last = addDays(TODAY, 20);
  const res = await w.call(w.login(), 'POST', '/v1/members/pipeline/cancel', { memberId: kid.member, reason: 'moving', canceledOn: addDays(last, 1) });
  assert.deepEqual([res.status, res.body.scheduled], [200, true]);
  assert.equal((await w.one('select status::text as status from memberships where id = $1', [kid.membership])).status, 'pending_cancel');
  const now = await students();
  assert.deepEqual([now.names, now.pays, now.row.left], [['Leaves', 'Stays'], ['Leaves', 'Stays'], 0]);
  assert.deepEqual((await students('waunakee', last)).names, ['Leaves', 'Stays']);
  assert.deepEqual((await students('waunakee', addDays(last, 1))).names, ['Stays']);
});

test('a student whose last day passed is under Left, with the job that ends memberships off or on', async () => {
  const days = (n: number) => addDays(TODAY, n);
  const cancel = async (kid: any, on: string) => assert.equal((await w.call(w.login(), 'POST', '/v1/members/pipeline/cancel', { memberId: kid.member, reason: 'moving', canceledOn: on })).body.scheduled, true);
  const see = async (day: string) => {
    const { names } = await students('waunakee', day);
    const page = await doing('month', day);
    const today = (await w.call(w.login(), 'GET', '/v1/desk/today?asOf=' + day)).body as any;
    const cancels = today.months.reduce((sum: number, month: any) => sum + month.cancels, 0);
    return { names, left: page.people.left.map((one: any) => [one.name.split(' ')[0], one.on]), row: find(page, 'waunakee').left, cancels };
  };
  await w.kid({ name: 'Stays', dueOn: days(45) });
  const kid = await w.kid({ name: 'Leaves', dueOn: days(45) });
  const both = await w.kid({ name: 'Both', dueOn: days(45) });
  // Early in a month, so this day and the next two are in one month.
  let last = days(20);
  while (Number(last.slice(8)) > 20) last = addDays(last, 1);
  await cancel(kid, last);
  await cancel(both, last);
  // One plan ended. The other goes on, so this student is still here.
  const other = await w.kid({ name: 'Other', family: both.family, dueOn: days(45) });
  await w.pool.query('update membership_members set member_id = $1 where membership_id = $2', [both.member, other.membership]);
  // GymDesk's own list has the same student. That is still one person.
  await add('imported_former_members', { location_id: 'waunakee', gymdesk_member_id: kid.gymdesk, status: 'cancelled', first_name: 'Leaves', last_name: 'Sample', canceled_on: last });
  await w.pool.query('update recurring_billing_config set finish_memberships = false');
  for (const off of [true, false]) {
    // Those days ran already, so their finished steps are taken off to run them again.
    if (!off) await w.pool.query('update recurring_billing_config set finish_memberships = true; delete from job_runs');
    for (const n of [0, 1, 2]) {
      const day = addDays(last, n);
      w.at(day);
      await runDailyJobs(w.pool as any, ENV as any, w.deps());
      assert.deepEqual(await see(day), { names: ['Both', 'Stays'], left: [['Leaves', last]], row: 1, cancels: 1 }, `${day} ${off ? 'off' : 'on'}`);
    }
    assert.equal((await w.one('select status::text as status from memberships where id = $1', [kid.membership])).status, off ? 'pending_cancel' : 'cancelled');
  }
});

test('only a student whose next bill is more than $0 pays', async () => {
  const due = addDays(TODAY, 10);
  await w.kid({ name: 'Normal', dueOn: due });
  await w.kid({ name: 'Yearly', cents: 200000, planName: 'Year', cadence: 'yearly', dueOn: addDays(TODAY, 200) });
  await w.kid({ name: 'Free', cents: 0, planCents: 19900, dueOn: due });
  const whole = await w.kid({ name: 'Wholeoff', dueOn: due });
  await w.pool.query('update imported_billing_schedules set discount_bps = 10000 where id = $1', [whole.schedule]);
  const half = await w.kid({ name: 'Halfoff', dueOn: due });
  await w.pool.query('update imported_billing_schedules set discount_bps = 5000 where id = $1', [half.schedule]);
  const soon = await w.kid({ name: 'Soonfree', dueOn: due });
  await w.pool.query('update imported_billing_schedules set rate_2027_cents = 0, rate_effective_on = $2::date where id = $1', [soon.schedule, due]);
  await w.kid({ name: 'Prepaid', schedule: false, cents: 200000, planName: 'Paid year', cadence: 'prepaid_term' });
  const ahead = await w.kid({ name: 'Ahead', schedule: false });
  await w.pool.query('update memberships set paid_through_on = $2::date, next_bill_on = $2::date where id = $1', [ahead.membership, addDays(TODAY, 90)]);
  await w.kid({ name: 'Nobill', schedule: false });
  const now = await students();
  assert.equal(now.row.students, 9);
  assert.deepEqual(now.pays, ['Halfoff', 'Nobill', 'Normal', 'Yearly']);
});

test('when the list a number opens cannot add up to it, the page is told by how much and why', async () => {
  const shop = (over: Record<string, unknown>) => add('imported_pro_shop_sales', { location_id: 'waunakee', gymdesk_member_id: '9', gymdesk_ref: `s-${++ref}`, sold_on: '2027-01-03', item_name: 'Belt', qty: 1, amount_cents: 2000, tax_cents: 110, status: 'paid', ...over });
  await paid('verona', '2027-01-03', 10000);
  await shop({});
  await paid('waunakee', '2027-01-04', 5000, { kind: 'retail', tax_cents: 275, total_cents: 5275 });
  // The same older sale as a row and as a payment is in both, once.
  await shop({ location_id: 'eastmad' });
  await paid('eastmad', '2027-01-03', 2000, { kind: 'retail', gymdesk_member_id: '9', tax_cents: 110, total_cents: 2110 });
  const view = await doing('month', '2027-01-15');
  const facts = (id: string) => { const row = find(view, id); return [row.totalCents, row.listedCents, row.unlisted]; };
  assert.deepEqual(facts('waunakee'), [2110, 5275, { count: 1, cents: 2110 }]);
  assert.deepEqual(facts('eastmad'), [2110, 2110, { count: 0, cents: 0 }]);
  assert.deepEqual(facts('verona'), [10000, 10000, { count: 0, cents: 0 }]);
  assert.deepEqual(facts('all'), [14220, 17385, { count: 1, cents: 2110 }]);
  for (const row of view.schools) assert.equal(((await w.call(w.login(), 'GET', '/v1/billing/transactions?from=2027-01-01&to=2027-01-15&locationId=' + row.id)).body as any).totals.netCents, row.listedCents, row.id);
});
