/**
 * Ways a family could be charged twice, charged after they left, or charged a price they
 * never agreed to. Each of these happened once in review, on a real database with a fake
 * card network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleBillingActions } from '../src/billing-actions.ts';
import { loadSchoolBilling } from '../src/billing-plan.ts';
import { chicagoToday } from '../src/dates.ts';
import { importBillingSchedules, importStaging, supersedeImportedMemberships, type StagingMember } from '../src/import-job.ts';
import { withTx } from '../src/query.ts';
import { ENV, gymdeskFile, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_double_charge_test'); });
after(async () => { await w.pool.end(); });
beforeEach(() => w.reset());

const TODAY = chicagoToday();
const plus = (days: number, from = TODAY) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as any;
const staffCall = async (method: string, path: string, body: Record<string, unknown> = {}) => {
  const url = new URL('http://x' + path);
  return (await handleBillingActions({
    method, parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor: owner, body, pool: w.pool as any, env: ENV as any, deps: w.deps(),
  })).body as any;
};
const refuses = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (err: any) => err.code === code || assert.fail(`${err.code}: ${err.message}`));
const state = async (kid: Kid, dueOn = '2027-01-01') => {
  const item = await w.item(kid, dueOn);
  return item ? [item.status, item.reason] : null;
};
const decide = (kid: Kid, body: Record<string, unknown>) => staffCall('POST', `/v1/admin/billing/schedules/${kid.schedule}/decide`, body);
const reasonFor = async (kid: Kid) => (await staffCall('GET', '/v1/admin/billing/preview')).lines.filter((line: any) => line.scheduleId === kid.schedule).map((line: any) => [line.action, line.reason]);
const profiles = () => w.charges.map(charge => charge.profile).sort();
const transfer = (kid: Kid, body: Record<string, unknown>) => w.call(w.login(), 'POST', `/v1/memberships/${kid.membership}/transfer`, body);

type Line = { id: string; plan?: string; cents?: number; next?: string; sub?: string };
const staged = (line: Line): StagingMember => ({
  memberId: line.id, firstName: 'Kid' + line.id, lastName: 'Sample', status: 'active', joined: '2025-01-01', rank: '', email: `p${line.id}@example.test`,
  locationId: 'waunakee', plan: line.plan || 'Standard', amountCents: line.cents ?? 10000, nextBillOn: line.next || '2027-01-05', paidThroughOn: null, prepaid: false, discountBps: 0,
  discountBlank: true, billingCadence: 'monthly', lastPaidOn: null, manualPayment: false, cardOnFile: true, autopayMethod: 'card', paymentMethodOnFile: true, noPaymentMethod: false,
  firebaseFamilyId: null, firebaseFamilyScheme: '', firebaseStudentKey: 'waunakee:' + line.id, subscriptionId: line.sub ?? '', explicitNextBillOn: line.next || '2027-01-05',
});
const load = (lines: Line[]) => withTx(w.pool as any, async client => {
  const people = [...new Map(lines.map(line => [line.id, line])).values()];
  const done = await importStaging(client as any, { members: people.map(staged), profiles: [], holds: [], waivers: [], rejected: [] });
  await supersedeImportedMemberships(client as any, done.keptByLocation, []);
  return importBillingSchedules(client as any, {
    schedules: lines.map(line => ({
      memberId: line.id, planName: line.plan || 'Standard', amountCents: line.cents ?? 10000, frequency: 'monthly', nextBillOn: line.next || '2027-01-05', paymentMethodType: 'card',
      status: 'active', discountBps: 0, locationId: 'waunakee', locationName: 'LVLUP Waunakee', subscriptionId: line.sub ?? '', anchorDay: null,
    })),
    matchLine: true, completeFor: ['waunakee'], unreadMemberIds: [],
  });
});

// ---------------------------------------------------------------------------
// Before and just after a school starts
// ---------------------------------------------------------------------------

test('a school with a start date still ahead is left alone, and a member who quits before it is never charged', async () => {
  await w.startOn('waunakee', '2027-02-01');
  await load([{ id: '10000601' }, { id: '10000602' }]);
  const { family } = await w.one(`select family_id::text as family from memberships where gymdesk_member_id = '10000601'`);
  await w.card(family, 'waunakee', '81600001');
  await w.at('2027-01-05').run();
  assert.equal((await w.rows('select 1 from recurring_billing_items')).length, 0, 'GymDesk owns these bills');
  assert.deepEqual((await w.one(`select crm_billed_through_on, crm_date_owned from imported_billing_schedules where gymdesk_member_id = '10000601'`)), { crm_billed_through_on: null, crm_date_owned: false });
  const seen = await staffCall('GET', '/v1/admin/billing/preview');
  assert.ok(seen.lines.length > 0 && seen.lines.every((line: any) => line.blockedBy === 'not_started' && line.blockedText));
  assert.deepEqual((await staffCall('GET', '/v1/admin/billing/attention')).waiting, []);

  await load([{ id: '10000602', next: '2027-02-05' }]);
  const gone = await w.one(`select s.schedule_status as schedule, ms.status::text as membership from imported_billing_schedules s join memberships ms on ms.id = s.membership_id where s.gymdesk_member_id = '10000601'`);
  assert.deepEqual([gone.schedule, gone.membership], ['superseded', 'superseded']);
  await w.at('2027-02-05').run();
  assert.equal(w.charges.length, 0);
});

test('a row an earlier version marked as billed here does not outlive a member GymDesk dropped', async () => {
  await w.startOn('waunakee', '2027-02-01');
  await load([{ id: '10000603' }, { id: '10000604' }]);
  await w.pool.query(`update imported_billing_schedules set crm_billed_through_on = '2027-01-05', crm_date_owned = true`);
  await load([{ id: '10000604' }]);
  assert.equal((await w.one(`select schedule_status as s from imported_billing_schedules where gymdesk_member_id = '10000603'`)).s, 'superseded');
});

test('nobody is charged in the first month until GymDesk payments are loaded up to the start date', async () => {
  const kid = await w.kid();
  await w.pool.query(`update imported_payments set paid_on = '2026-12-20' where location_id = 'waunakee'`);
  await w.run();
  assert.deepEqual([w.charges.length, await reasonFor(kid)], [0, [['charge', null]]]);
  const seen = await staffCall('GET', '/v1/admin/billing/preview');
  assert.match(seen.lines[0].blockedText, /^Nobody here is charged yet\. .*Make a new GymDesk export on the start date or later, and load it with all payments\./);
  assert.equal(seen.totals.readyCount, 0);
  assert.equal(await w.nextBill(kid), '2027-01-01');
  // The payment GymDesk took is loaded, and pays the bill. One from the day before the start does not say what came in later that day.
  await w.gymdeskPaid(kid, '2026-12-31');
  await w.at('2027-01-02').run();
  assert.deepEqual([w.charges.length, await reasonFor(kid)], [0, [['settle', 'gymdesk_payment']]]);
  assert.equal(await w.nextBill(kid), '2027-01-01');
  await somebodyPaid('2027-01-02');
  await w.run();
  assert.deepEqual([w.charges.length, await state(kid)], [0, ['settled', 'gymdesk_payment']]);
});

test('a quiet school counts as loaded after a whole GymDesk load of files made since the start date', async () => {
  const kid = await w.kid();
  await w.pool.query(`update imported_payments set paid_on = '2026-12-28' where location_id = 'waunakee'`);
  await w.pool.query(`delete from import_runs`);
  await wholeLoad({ asOf: '2027-01-01', exportedOn: '2026-12-31' });
  await w.run();
  assert.equal(w.charges.length, 0);
  await wholeLoad({ asOf: '2027-01-01', exportedOn: '2027-01-01' });
  await w.run();
  assert.deepEqual(profiles(), [kid.profile]);
});

/** A GymDesk row of somebody else, and the day it was loaded. */
const gymdeskRow = async (row: { on: string; status: string; txn?: string; loadedOn?: string; school?: string }) => {
  await w.pool.query(
    `insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, scheduled_on, amount_cents, status, kind, gateway_txn_ref, imported_at)
     values ($1, 'gd-other', 'row-' || gen_random_uuid(), $2::date, $2::date, 4200, $3, 'tuition', $4, $5::date + time '18:00')`,
    [row.school || 'waunakee', row.on, row.status, row.txn ?? null, row.loadedOn || row.on]);
  await gymdeskFile(w.pool, row.school || 'waunakee', `${row.loadedOn || row.on} 18:00`);
};
const somebodyPaid = (on: string) => gymdeskRow({ on, status: 'paid' });
const isLoaded = async (on = '2027-01-01', school = 'waunakee') => (await loadSchoolBilling(w.pool as any, on)).get(school)!.gymdeskLoaded;
const noRows = () => w.pool.query('delete from gymdesk_history_rows; delete from gymdesk_history_loads; delete from imported_payments; delete from import_runs');
const wholeLoad = (summary: Record<string, unknown>) => w.pool.query(
  `insert into import_runs (source, status, summary, finished_at) values ('gymdesk-full-export', 'ok', $1, now())`, [JSON.stringify({ school: 'waunakee', paymentsSkipped: 0, firstPaymentOn: '2024-01-01', ...summary })]);

test('GymDesk payments that are only planned, canceled, or dated ahead never count as loaded', async () => {
  // The shape of the real data: the newest payment really taken is weeks old, and GymDesk lists others years ahead.
  const kid = await w.kid();
  await noRows();
  await gymdeskRow({ on: '2026-12-15', status: 'paid' });
  for (const [on, status] of [['2026-12-20', 'scheduled'], ['2027-01-01', 'scheduled'], ['2028-07-01', 'scheduled'], ['2027-06-30', 'canceled'], ['2026-12-31', 'canceled'], ['2027-01-01', 'upcoming'], ['2027-01-01', 'a new word']] as const) {
    await gymdeskRow({ on, status, loadedOn: '2026-12-24' });
  }
  await w.run();
  assert.deepEqual([w.charges.length, (await reasonFor(kid)).length], [0, 1]);
  const seen = await staffCall('GET', '/v1/admin/billing/preview?location=waunakee');
  assert.deepEqual([seen.totals.readyCount, seen.lines[0].blockedBy, seen.gymdeskPaymentsThrough, seen.gymdeskPaymentsNone], [0, 'gymdesk_payments_old', { waunakee: '2026-12-15' }, []]);
  assert.deepEqual((await staffCall('GET', '/v1/admin/billing/preview')).gymdeskPaymentsNone.includes('verona'), true);
  assert.equal((await staffCall('GET', '/v1/admin/billing/first-run?location=waunakee')).schools[0].gymdeskOld, true, 'the owner is told before turning it on');
  // They do not start to count when their day comes either.
  assert.equal(await isLoaded('2027-01-20'), false);
  await somebodyPaid('2027-01-01');
  await w.run();
  assert.deepEqual(profiles(), [kid.profile]);
});

test('which GymDesk payment proves the days before the start are loaded', async () => {
  const proves = async (row: Parameters<typeof gymdeskRow>[0], on = '2027-01-03') => { await noRows(); await gymdeskRow(row); return isLoaded(on); };
  for (const status of ['paid', 'approved', 'refunded', 'declined', 'void']) assert.equal(await proves({ on: '2027-01-01', status }), true, status);
  assert.equal(await proves({ on: '2026-12-31', status: 'paid', loadedOn: '2027-01-01' }), false, 'more could be taken later that day');
  assert.equal(await proves({ on: '2027-01-02', status: 'pending' }), false, 'nothing was sent');
  assert.equal(await proves({ on: '2027-01-02', status: 'pending', txn: '121991000001' }), true, 'at the bank');
  assert.equal(await proves({ on: '2027-01-02', status: 'overdue' }), false, 'somebody who pays in person');
  assert.equal(await proves({ on: '2027-01-02', status: 'overdue', txn: '121991000002' }), true, 'tried and refused');
  assert.equal(await proves({ on: '2027-01-02', status: 'paid', loadedOn: '2026-12-24' }), false, 'paid ahead, and loaded before the day it is for');
  assert.equal(await proves({ on: '2027-01-04', status: 'paid' }), false, 'a later day than the one that is billed');
  assert.equal(await proves({ on: '2027-01-02', status: 'paid', school: 'eastmad' }), false, 'another school');
});

test('a school where nobody paid GymDesk for days can still start, once somebody says when the files were made', async () => {
  const kid = await w.kid();
  await noRows();
  await gymdeskRow({ on: '2026-12-20', status: 'paid' });
  await wholeLoad({ asOf: '2027-01-01' });
  assert.equal(await isLoaded(), false, 'the files may be from Dec 20 too');
  await wholeLoad({ asOf: '2027-01-01', exportedOn: '2026-12-31' });
  assert.equal(await isLoaded(), false, 'more could come in on Dec 31');
  await wholeLoad({ asOf: '2027-01-01', exportedOn: '2027-01-01' });
  assert.equal(await isLoaded(), true);
  await gymdeskRow({ on: '2026-12-29', status: 'scheduled', loadedOn: '2027-01-01' });
  assert.equal(await isLoaded(), false, 'GymDesk had not come to Dec 29 when the files were made');
  await w.run();
  assert.equal(w.charges.length, 0);
  // GymDesk drops it, and the next load marks it canceled.
  await w.pool.query(`update imported_payments set status = 'canceled' where paid_on = '2026-12-29'`);
  await w.run();
  assert.deepEqual(profiles(), [kid.profile]);
});

test('the day of a load alone says nothing, however new the newest payment is', async () => {
  await noRows();
  await gymdeskRow({ on: '2026-12-31', status: 'paid' });
  await wholeLoad({ asOf: '2027-01-02' });
  assert.equal(await isLoaded('2027-01-02'), false, 'nobody said when the files were made');
  await wholeLoad({ asOf: '2027-01-02', exportedOn: '2027-01-02' });
  assert.equal(await isLoaded('2027-01-02'), true);
  await gymdeskRow({ on: '2026-12-26', status: 'scheduled', loadedOn: '2027-01-02' });
  assert.equal(await isLoaded('2027-01-02'), true, 'GymDesk took later ones, so it left this one behind');
});

test('the payment history counts once it is merged, whole, and made on the start date or later', async () => {
  const history = async (over: { exportedOn?: string; merged?: boolean; notLoaded?: string; source?: string } = {}) => {
    await noRows();
    await gymdeskRow({ on: '2026-12-10', status: 'paid' });
    await w.pool.query(`insert into gymdesk_history_loads (id, location_id, source, exported_on, first_on, complete_through, row_count, total_cents, not_loaded, merged_at)
      values ('waunakee:payments:0123456789ab', 'waunakee', $1, $2::date, '2024-01-01', $2::date - 1, 1, 4200, $3::jsonb, $4)`,
    [over.source || 'payments', over.exportedOn || '2027-01-01', over.notLoaded || '[]', over.merged === false ? null : '2027-01-01']);
    await w.pool.query(`insert into gymdesk_history_rows (load_id, row_no, location_id, gymdesk_ref, paid_on, status, amount_cents, total_cents) values ('waunakee:payments:0123456789ab', 2, 'waunakee', 'h-1', '2026-12-10', 'paid', 4200, 4200)`);
    return isLoaded();
  };
  assert.equal(await history(), true, 'no payment for three weeks, and the file says so');
  assert.equal(await history({ exportedOn: '2026-12-31' }), false);
  assert.equal(await history({ merged: false }), false);
  assert.equal(await history({ notLoaded: '[{"row": 4, "reason": "bad"}]' }), false);
  assert.equal(await history({ source: 'sales' }), false);
  await history();
  await gymdeskRow({ on: '2026-12-22', status: 'paid' });
  assert.equal(await isLoaded(), false, 'the CRM knows a later payment than the file has, so the file was cut off');
});

test('a payment history file with only the days from the start on does not prove the days before it', async () => {
  const kid = await w.kid();
  const file = async (id: string, firstOn: string, exportedOn: string, day: string) => {
    await w.pool.query(`insert into gymdesk_history_loads (id, location_id, source, exported_on, first_on, complete_through, row_count, total_cents, merged_at)
      values ($1, 'waunakee', 'payments', $2::date, $3::date, $2::date - 1, 1, 4200, $2::date + time '19:00')`, [id, exportedOn, firstOn]);
    await w.pool.query(`insert into gymdesk_history_rows (load_id, row_no, location_id, gymdesk_ref, paid_on, status, amount_cents, total_cents) values ($1, 2, 'waunakee', $1, $2::date, 'paid', 4200, 4200)`, [id, day]);
    // Added by the file, so it carries the moment the file was merged.
    await w.pool.query(`insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind, imported_at) values ('waunakee', 'gd-other', $1, $2::date, 4200, 'paid', 'tuition', $3::date + time '19:00')`, [id, day, exportedOn]);
  };
  await noRows();
  await gymdeskRow({ on: '2026-12-10', status: 'paid' });
  await file('waunakee:payments:0123456789a1', '2027-01-01', '2027-01-02', '2027-01-01');
  assert.equal(await isLoaded('2027-01-02'), false, 'December 11 to 31 is in no file');
  await w.at('2027-01-02').run();
  assert.equal(w.charges.length, 0);
  // An older file that goes up to it closes the gap.
  await file('waunakee:payments:0123456789a2', '2024-01-01', '2027-01-01', '2026-12-31');
  assert.equal(await isLoaded('2027-01-02'), true);
  await w.run();
  assert.deepEqual(profiles(), [kid.profile]);
  // One whole file made since does as well, with or without the short one.
  await noRows();
  await file('waunakee:payments:0123456789a1', '2027-01-01', '2027-01-02', '2027-01-01');
  await wholeLoad({ asOf: '2027-01-02', exportedOn: '2027-01-02' });
  assert.equal(await isLoaded('2027-01-02'), true);
});

test('a line that repeats, or shares a subscription id, does not break the load', async () => {
  const lines: Line[] = [{ id: '10000702', sub: 'sub-1' }, { id: '10000702', sub: 'sub-1' }, { id: '10000702', sub: 'sub-1', cents: 4000 }, { id: '10000703' }, { id: '10000703' }];
  for (let i = 0; i < 2; i++) {
    const out = await load(lines);
    assert.equal(out.outcomes.filter(row => row.reason === 'repeated_line').length, 2);
    const rows = await w.rows(`select gymdesk_member_id as id, amount_cents from imported_billing_schedules where schedule_status = 'active' order by 1, 2`);
    assert.deepEqual(rows.map(row => [row.id, row.amount_cents]), [['10000702', 4000], ['10000702', 10000], ['10000703', 10000]]);
  }
});

test('a second line on the same plan is kept, and two active lines hold the member', async () => {
  const both: Line[] = [{ id: '10000701', cents: 15000 }, { id: '10000701', cents: 5000 }];
  for (let i = 0; i < 2; i++) await load(both);
  const rows = await w.rows(`select amount_cents, schedule_status as s, membership_id::text as m from imported_billing_schedules order by amount_cents`);
  assert.deepEqual(rows.map(row => [row.amount_cents, row.s]), [[5000, 'active'], [15000, 'active']]);
  await w.card((await w.one('select family_id::text as f from memberships where id = $1', [rows[0].m])).f, 'waunakee', '81700001');
  await w.at('2027-01-05').run();
  assert.equal(w.charges.length, 0);
});

// ---------------------------------------------------------------------------
// New cards and old bills
// ---------------------------------------------------------------------------

test('a new card does not charge bills from months ago, and staff see that it is there', async () => {
  const kid = await w.kid();
  w.answers.set(kid.profile, Array(9).fill('decline'));
  await w.through('2027-01-01', '2027-03-15');
  const before = w.charges.length;
  await w.card(kid.family, 'waunakee', '81999999');
  await w.through('2027-03-16', '2027-03-20');
  assert.equal(w.charges.length, before);
  const { items } = await staffCall('GET', '/v1/admin/billing/attention');
  assert.equal(items.length, 3);
  for (const item of items) assert.match(item.note, /new payment method/);
  // Approving one charges that one.
  const item = await w.item(kid, '2027-01-01');
  assert.equal((await staffCall('POST', `/v1/admin/billing/items/${item.id}/retry`, { confirm: true, expectedCents: 10000 })).status, 'charged');
  assert.deepEqual(w.charges.slice(before).map(charge => charge.profile), ['81999999']);
});

test('a new card does not undo a bill staff said was not charged, or two bills at once', async () => {
  const kid = await w.kid();
  w.answers.set(kid.profile, ['drop']);
  await w.run();
  const item = await w.item(kid, '2027-01-01');
  await staffCall('POST', `/v1/admin/billing/items/${item.id}/resolve`, { action: 'did_not' });
  await w.card(kid.family, 'waunakee', '81888881');
  await w.at('2027-01-03').run();
  assert.equal(w.charges.length, 1);

  const weekly = await w.kid({ cadence: 'weekly', dueOn: '2027-01-04' });
  w.answers.set(weekly.profile, ['decline', 'decline', 'decline', 'decline']);
  await w.at('2027-01-04').run();
  await w.at('2027-01-11').pool.query(`update recurring_billing_items set retry_on = '2027-01-13' where schedule_id = $1`, [weekly.schedule]);
  await w.run();
  await w.card(weekly.family, 'waunakee', '81888882');
  await w.at('2027-01-12').run();
  assert.equal(w.charges.filter(charge => charge.profile === '81888882').length, 1);
});

// ---------------------------------------------------------------------------
// Checks and cash at the desk
// ---------------------------------------------------------------------------

test('one check that pays one of two children pays that child, and the other is charged once', async () => {
  const a = await w.kid({ cents: 15000 });
  const b = await w.kid({ family: a.family, cents: 15000 });
  await w.deskPaid(a.family, '2027-01-01', 15000);
  await w.run();
  assert.deepEqual([await reasonFor(a), await reasonFor(b)], [[['decide', 'partial_payment']], [['decide', 'partial_payment']]]);
  // A person may charge one after closing the other.
  assert.equal((await decide(a, { action: 'paid', note: 'The check was for this one' })).status, 'settled');
  const used = (await w.item(a, '2027-01-01')).settled_with;
  assert.deepEqual(used.map((part: any) => [part.source, part.cents]), [['ledger', 15000]]);
  await w.at('2027-01-02').run();
  assert.deepEqual([profiles(), await state(b)], [[b.profile], ['charged', null]]);
  await w.at('2027-01-03').run();
  assert.equal(w.charges.length, 1);
});

test('the same after the bills were put on the list for a person', async () => {
  const a = await w.kid({ cents: 15000 });
  const b = await w.kid({ family: a.family, cents: 15000 });
  await w.deskPaid(a.family, '2027-01-01', 15000);
  await w.through('2027-01-01', '2027-01-07');
  const [first, second] = [await w.item(a, '2027-01-01'), await w.item(b, '2027-01-01')];
  const { items } = await staffCall('GET', '/v1/admin/billing/attention');
  const listed = items.find((item: any) => item.id === first.id);
  assert.equal(listed.openPayments.length, 1);
  await refuses(staffCall('POST', `/v1/admin/billing/items/${first.id}/resolve`, { action: 'paid_elsewhere', note: 'x', payment: 'ledger:made-up' }), 'bad_payment');
  const pick = `${listed.openPayments[0].source}:${listed.openPayments[0].ref}`;
  await staffCall('POST', `/v1/admin/billing/items/${first.id}/resolve`, { action: 'paid_elsewhere', note: 'Check', payment: pick });
  await w.at('2027-01-08').run();
  assert.deepEqual([await state(a), (await w.item(b, '2027-01-01')).status], [['settled', first.reason], second.status]);
  assert.equal((await staffCall('POST', `/v1/admin/billing/items/${second.id}/retry`, { confirm: true, expectedCents: 15000 })).status, 'charged');
  assert.deepEqual(profiles(), [b.profile]);
});

test('a desk payment for one child pays only that child', async () => {
  const a = await w.kid({ cents: 9900 });
  const b = await w.kid({ family: a.family, cents: 15000, dueOn: '2027-01-08' });
  await w.gymdeskPaid(b, '2026-12-08', 15000);
  await w.deskPaid(a.family, '2027-01-01', 15000, { memberId: b.member });
  await w.run();
  await w.at('2027-01-08').run();
  assert.deepEqual([await state(a), (await state(b, '2027-01-08'))![0]], [['charged', null], 'settled']);
  assert.deepEqual(w.charges.map(charge => charge.cents), [9900]);
});

test('a desk payment at one school never pays a bill at another', async () => {
  const east = await w.kid({ location: 'eastmad', cents: 15000 });
  const home = await w.kid({ family: east.family, cents: 15000, dueOn: '2027-01-08' });
  await w.gymdeskPaid(home, '2026-12-08', 15000);
  await w.deskPaid(east.family, '2027-01-01', 15000, { memberId: home.member, membershipId: home.membership });
  await w.run();
  await w.at('2027-01-08').run();
  assert.deepEqual([(await state(east))![0], (await state(home, '2027-01-08'))![0]], ['charged', 'settled']);
  assert.deepEqual(w.charges.map(charge => [charge.merchant, charge.profile]), [['eastmad', east.profile]]);

  // Rung up at a school that does not bill this student: a person looks.
  const lost = await w.kid({ location: 'eastmad', dueOn: '2027-01-08' });
  await w.deskPaid(lost.family, '2027-01-08', 10000, { memberId: lost.member });
  await w.run();
  assert.deepEqual([await reasonFor(lost), w.charges.length], [[['decide', 'other_school_payment']], 1]);
});

test('one check for the family rung up under one child holds the others', async () => {
  const a = await w.kid();
  const b = await w.kid({ family: a.family });
  await w.deskPaid(a.family, '2027-01-01', 20000, { memberId: a.member });
  await w.run();
  assert.deepEqual([w.charges.length, (await state(a))![0], await reasonFor(b)], [0, 'settled', [['decide', 'paid_ahead']]]);
});

// ---------------------------------------------------------------------------
// GymDesk payments of another amount
// ---------------------------------------------------------------------------

test('a GymDesk payment near the bill for another amount waits for a person', async () => {
  const kid = await w.kid({ cents: 15000 });
  await w.gymdeskPaid(kid, '2027-01-01', 12000);
  // A sister's regular payment says nothing about this bill.
  const one = await w.kid({ cents: 15000 });
  const two = await w.kid({ family: one.family, cents: 9900 });
  await w.gymdeskPaid(two, '2027-01-01', 9900);
  await w.run();
  assert.deepEqual([await reasonFor(kid), (await state(two))![0]], [[['decide', 'gymdesk_unclear']], 'settled']);
  assert.deepEqual(w.charges.map(charge => charge.cents), [15000]);
  assert.equal((await decide(kid, { action: 'paid', note: 'Part month in GymDesk' })).status, 'settled');
  assert.equal((await w.item(kid, '2027-01-01')).settled_with[0].cents, 12000);
});

// ---------------------------------------------------------------------------
// Holds, plan changes, and school moves
// ---------------------------------------------------------------------------

test('Resume on a hold that came from GymDesk bills from the next regular date, not the months away', async () => {
  const due = plus(-100);
  await w.startOn('waunakee', plus(-120));
  const kid = await w.kid({ status: 'hold', memberStatus: 'hold', dueOn: due });
  const report = await staffCall('GET', '/v1/admin/billing/preflight');
  assert.equal(report.checks.find((check: any) => check.id === 'hold_no_dates').count, 1);
  const out = await w.call(w.login(), 'POST', '/v1/members/pipeline/resume', { memberId: kid.member });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  const next = await w.nextBill(kid);
  assert.ok(next >= TODAY && next <= plus(31), next);
  await w.at(next).run();
  assert.deepEqual([w.charges.length, (await w.rows('select bill_date::text as on from recurring_billing_items')).map(row => row.on)], [1, [next]]);
});

test('Resume ends the hold on a plan the student shares with an active sibling', async () => {
  const kid = await w.kid({ status: 'hold', memberStatus: 'hold', dueOn: plus(10) });
  const sibling = await w.kid({ family: kid.family, dueOn: plus(10) });
  await w.pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [kid.membership, sibling.member]);
  const out = await w.call(w.login(), 'POST', '/v1/members/pipeline/resume', { memberId: kid.member });
  assert.deepEqual([out.status, out.body.membershipActive], [200, true], JSON.stringify(out.body));
  assert.equal((await w.one('select status::text as status from memberships where id = $1', [kid.membership])).status, 'active');
});

test('a plan or school change does not raise a lower price unless somebody enters it', async () => {
  const kid = await w.kid({ cents: 12000, planCents: 15000, dueOn: plus(10) });
  const plan = await w.plan('eastmad', 'Standard', 15000);
  const asked = await transfer(kid, { toPlanId: plan, toLocationId: 'eastmad' });
  assert.deepEqual([asked.status, asked.body.error.code, asked.body.currentAmountCents, asked.body.planAmountCents], [409, 'price_required', 12000, 15000]);
  assert.match(asked.body.error.message, /^Enter the agreed price\. They pay \$120\.00 now/);
  assert.equal((await w.one('select location_id from memberships where id = $1', [kid.membership])).location_id, 'waunakee');
  const moved = await transfer(kid, { toPlanId: plan, toLocationId: 'eastmad', amountCents: 12000 });
  assert.deepEqual([moved.status, moved.body.amountCents, moved.body.billingFollowThrough, moved.body.nextBillOn], [200, 12000, true, plus(10)]);

  // An imported plan is saved at the price the family pays, so only the plan name gives it away.
  const loaded = await w.kid({ cents: 12100, planName: 'Tigers', dueOn: plus(10) });
  const same = await w.plan('eastmad', 'Tigers', 15000);
  assert.equal((await transfer(loaded, { toPlanId: same, toLocationId: 'eastmad' })).status, 409);
  // A real upgrade from the regular price costs more, so it also waits for the price a manager enters.
  const upgrade = await w.plan('waunakee', 'Leadership', 29900);
  const full = await w.kid({ dueOn: plus(10) });
  const first = await transfer(full, { toPlanId: upgrade });
  assert.deepEqual([first.status, first.body.error?.code, first.body.currentAmountCents, first.body.planAmountCents], [409, 'price_required', 10000, 29900]);
  assert.equal((await transfer(full, { toPlanId: upgrade, amountCents: 29900 })).body.amountCents, 29900);
});

test('monthly, paid for the year, and monthly again starts billing again', async () => {
  const kid = await w.kid({ schedule: false, dueOn: plus(10) });
  const year = await w.plan('waunakee', 'Paid Year', 100000, 'prepaid_term');
  const monthly = await w.plan('waunakee', 'Monthly 2', 11000);
  const active = () => w.rows(`select amount_cents, plan_name, source, crm_next_bill_on::text as next from imported_billing_schedules where membership_id = $1 and schedule_status = 'active'`, [kid.membership]);
  assert.equal((await transfer(kid, { toPlanId: monthly, amountCents: 11000 })).body.billingFollowThrough, true);
  await transfer(kid, { toPlanId: year, amountCents: 100000 });
  assert.equal((await active()).length, 0);
  const back = await transfer(kid, { toPlanId: monthly, amountCents: 11500 });
  assert.deepEqual([back.status, back.body.billingFollowThrough], [200, true], JSON.stringify(back.body));
  const [row] = await active();
  assert.deepEqual([row.amount_cents, row.plan_name, row.source, row.next], [11500, 'Monthly 2', 'crm', back.body.nextBillOn]);
  assert.ok(row.next >= TODAY);
});

test('a bill declined at the old school is charged there after a move', async () => {
  const kid = await w.kid({ dueOn: '2027-01-01' });
  w.answers.set(kid.profile, ['decline', 'decline', 'decline']);
  await w.through('2027-01-01', '2027-01-08');
  const plan = await w.plan('eastmad', 'Standard', 10000);
  assert.equal((await transfer(kid, { toPlanId: plan, toLocationId: 'eastmad' })).status, 200);
  await w.card(kid.family, 'eastmad', '81777777');
  await w.at('2027-01-09').run();
  assert.equal(w.charges.length, 3);
  const item = await w.item(kid, '2027-01-01');
  assert.equal((await staffCall('POST', `/v1/admin/billing/items/${item.id}/retry`, { confirm: true, expectedCents: 10000 })).status, 'charged');
  assert.deepEqual([w.charges.at(-1)!.merchant, w.charges.at(-1)!.profile], ['waunakee', kid.profile]);
  assert.equal((await w.one('select location_id from manual_payments')).location_id, 'waunakee');

  // No saved method at the old school: it stays with a person.
  const other = await w.kid();
  w.answers.set(other.profile, ['decline']);
  await w.at('2027-01-01').run();
  await transfer(other, { toPlanId: plan, toLocationId: 'eastmad' });
  await w.pool.query('delete from payment_profiles where family_id = $1', [other.family]);
  await w.card(other.family, 'eastmad', '81777778');
  const before = w.charges.length;
  await w.at('2027-01-04').run();
  const left = await w.item(other, '2027-01-01');
  assert.deepEqual([w.charges.length, left.status, left.needs_staff], [before, 'declined', true]);
});

test('the settings page can turn a school on, says no to fields it does not know, and keeps an old start date', async () => {
  const path = '/v1/admin/billing/config';
  const verona = async () => w.one(`select tuition_billing_on as on, billing_start_on::text as start from merchant_accounts where location_id = 'verona'`);
  await refuses(staffCall('PATCH', path, { schools: [{ locationId: 'verona', on: true }], confirm: true }), 'start_date_required');
  await refuses(staffCall('PATCH', path, { schools: [{ locationId: 'verona', on: true, startOn: '2027-01-12' }] }), 'confirm_required');
  await refuses(staffCall('PATCH', path, { schools: [{ locationId: 'verona', enabled: true }] }), 'bad_config');
  await refuses(staffCall('PATCH', path, { maxDays: 4 }), 'bad_config');
  assert.deepEqual(await verona(), { on: false, start: null });
  await refuses(staffCall('PATCH', path, { schools: [{ locationId: 'verona', on: true, startOn: '2027-01-12' }], confirm: true }), 'confirm_required');
  const saved = await staffCall('PATCH', path, { schools: [{ locationId: 'verona', on: true, startOn: '2027-01-12' }], confirm: true, expectedCount: 0, expectedCents: 0 });
  assert.ok(saved.schools);
  assert.deepEqual(await verona(), { on: true, start: '2027-01-12' });
  assert.equal((await w.one(`select count(*)::int as n from audit_log where action = 'billing_school_changed'`)).n, 1);
  w.at('2027-01-20');
  assert.equal((await staffCall('PATCH', path, { maxDaysLate: 4, schools: [{ locationId: 'waunakee', startOn: '2027-01-01' }] })).config.maxDaysLate, 4);
  await staffCall('PATCH', path, { schools: [{ locationId: 'verona', on: false }] });
  assert.equal((await verona()).on, false);
});
