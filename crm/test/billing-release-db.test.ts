/**
 * The money problems found in the review before release. Each one was a real double charge,
 * or a month that quietly stopped being owed, on a real database with a fake card network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleBillingActions } from '../src/billing-actions.ts';
import { chargeUnconfirmed } from '../src/billing-collect.ts';
import { paymentsCsv } from '../src/payments-export.ts';
import { salesTaxReport } from '../src/accounting-export.ts';
import { collectedRevenue } from '../src/collected-revenue.ts';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { chargeOutcome } from '../src/daily-recurring-billing.ts';
import { deskToday } from '../src/desk-live.ts';
import { liveFinancialsSummary } from '../src/financials-live.ts';
import { listTransactions } from '../src/transactions.ts';
import { CrmError } from '../src/errors.ts';
import { listFailedPayments } from '../src/failed-payments.ts';
import { importBillingSchedules, importStaging, supersedeImportedMemberships, type StagingMember } from '../src/import-job.ts';
import { loadPaidPayment, saveOutsideMoneyBack } from '../src/money-back.ts';
import { withTx } from '../src/query.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_billing_release_test'); });
after(async () => { await w.pool.end(); });
beforeEach(() => w.reset());

const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as any;
const staffCall = async (method: string, path: string, body: Record<string, unknown> = {}) => {
  const url = new URL('http://x' + path);
  return (await handleBillingActions({
    method, parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor: owner, body, pool: w.pool as any, env: ENV as any, deps: w.deps(),
  })).body as any;
};
const attention = () => staffCall('GET', '/v1/admin/billing/attention');
const waitingFor = async () => (await attention()).waiting.map((row: any) => [row.planName, row.reason]);
const decide = (id: string, body: Record<string, unknown>) => staffCall('POST', `/v1/admin/billing/schedules/${id}/decide`, body);
const check = async (id: string) => (await staffCall('GET', '/v1/admin/billing/preflight')).checks.find((row: any) => row.id === id).count;
const charged = () => w.charges.map(charge => [charge.at, charge.cents]);

type Line = { id: string; plan: string; cents?: number; next?: string; sub: string };
const STUDENT = '10000801';
const staged = (line: Line): StagingMember => ({
  memberId: line.id, firstName: 'Kid' + line.id, lastName: 'Sample', status: 'active', joined: '2025-01-01', rank: '', email: `p${line.id}@example.test`,
  locationId: 'waunakee', plan: line.plan, amountCents: line.cents ?? 10000, nextBillOn: line.next || '2027-01-05', paidThroughOn: null, prepaid: false, discountBps: 0,
  discountBlank: true, billingCadence: 'monthly', lastPaidOn: null, manualPayment: false, cardOnFile: true, autopayMethod: 'card', paymentMethodOnFile: true, noPaymentMethod: false,
  firebaseFamilyId: null, firebaseFamilyScheme: '', firebaseStudentKey: 'waunakee:' + line.id, subscriptionId: line.sub, explicitNextBillOn: line.next || '2027-01-05',
});
const load = (lines: Line[]) => withTx(w.pool as any, async client => {
  const done = await importStaging(client as any, { members: lines.map(staged), profiles: [], holds: [], waivers: [], rejected: [] });
  await supersedeImportedMemberships(client as any, done.keptByLocation, []);
  return importBillingSchedules(client as any, {
    schedules: lines.map(line => ({
      memberId: line.id, planName: line.plan, amountCents: line.cents ?? 10000, frequency: 'monthly', nextBillOn: line.next || '2027-01-05', paymentMethodType: 'card',
      status: 'active', discountBps: 0, locationId: 'waunakee', locationName: 'LVLUP Waunakee', subscriptionId: line.sub, anchorDay: null,
    })),
    matchLine: true, completeFor: ['waunakee'], unreadMemberIds: [],
  });
});
const scheduleOf = async (plan: string) => (await w.one(
  `select id::text as id, schedule_status as status from imported_billing_schedules where gymdesk_member_id = $1 and plan_name = $2`, [STUDENT, plan])) as { id: string; status: string };
const OLD: Line = { id: STUDENT, plan: 'Standard', sub: 'sub-1' };
const NEW: Line = { id: STUDENT, plan: 'Leadership', sub: 'sub-2', cents: 12000 };
const OTHER: Line = { id: '10000802', plan: 'Standard', sub: 'sub-9', next: '2027-06-20' };
async function start(lines: Line[] = [OLD, OTHER]) {
  await load(lines);
  const { family } = await w.one(`select family_id::text as family from memberships where gymdesk_member_id = $1 limit 1`, [STUDENT]);
  await w.card(family, 'waunakee', '81800001');
}

test('a plan changed in GymDesk after the CRM charged the student does not bill both plans', async () => {
  await start();
  await w.at('2027-01-05').run();
  assert.deepEqual(charged(), [['2027-01-05', 10000]]);
  await load([NEW, OTHER]);
  await w.through('2027-01-05', '2027-02-08');
  assert.deepEqual(charged(), [['2027-01-05', 10000]], 'nobody is charged until a person picks');
  assert.deepEqual((await waitingFor()).sort(), [['Leadership', 'plan_replaced'], ['Standard', 'plan_replaced']]);
  // Loading the same list again changes nothing.
  await load([NEW, OTHER]);
  await w.at('2027-02-08').run();
  assert.equal(w.charges.length, 1);

  await decide((await scheduleOf('Standard')).id, { action: 'stop_duplicate', note: 'Moved to Leadership' });
  assert.equal((await w.one(`select ms.status::text as s from imported_billing_schedules b join memberships ms on ms.id = b.membership_id where b.id = $1`, [(await scheduleOf('Standard')).id])).s, 'superseded');
  // January was paid on the old plan, so the new one does not take it again by itself.
  await w.at('2027-02-08').run();
  const jan = await w.one(`select status, needs_staff, reason from recurring_billing_items where schedule_id = $1 and bill_date = '2027-01-05'`, [(await scheduleOf('Leadership')).id]);
  assert.deepEqual([jan.status, jan.needs_staff, jan.reason], ['skipped', true, 'other_plan_charged']);
  assert.deepEqual(charged(), [['2027-01-05', 10000], ['2027-02-08', 12000]]);
  await load([NEW, OTHER]);
  await w.through('2027-02-09', '2027-03-05');
  assert.deepEqual(charged().slice(2), [['2027-03-05', 12000]], 'one plan, once a month');
});

test('the same bill date is not charged again on the new plan the day after the old one was stopped', async () => {
  await start();
  await w.at('2027-01-05').run();
  await load([{ ...NEW, cents: 10000 }, OTHER]);
  await decide((await scheduleOf('Standard')).id, { action: 'stop_duplicate', note: 'New plan name' });
  await w.at('2027-01-06').run();
  assert.equal(w.charges.length, 1);
  assert.deepEqual(await waitingFor(), [['Leadership', 'other_plan_charged']]);
  await decide((await scheduleOf('Leadership')).id, { action: 'waive', note: 'Paid on the old plan', dueOn: '2027-01-05' });
  await w.through('2027-01-07', '2027-02-05');
  assert.deepEqual(charged(), [['2027-01-05', 10000], ['2027-02-05', 10000]]);
});

test('a real second plan bills once a person said it is right, and stays right in later loads', async () => {
  await start();
  await w.at('2027-01-05').run();
  const weapons: Line = { id: STUDENT, plan: 'Weapons', sub: 'sub-3', cents: 3000, next: '2027-01-08' };
  await load([OLD, weapons, OTHER]);
  await w.at('2027-01-08').run();
  assert.equal(w.charges.length, 1);
  assert.deepEqual(await waitingFor(), [['Weapons', 'second_plan']]);
  await decide((await scheduleOf('Weapons')).id, { action: 'both_right' });
  await w.run();
  assert.deepEqual(charged(), [['2027-01-05', 10000], ['2027-01-08', 3000]]);
  // GymDesk stops listing the first plan later. Weapons was already there, so it did not replace it.
  await load([weapons, OTHER]);
  await w.through('2027-01-09', '2027-02-08');
  assert.deepEqual(charged().slice(2), [['2027-02-05', 10000], ['2027-02-08', 3000]]);
  // A third plan that appears while the first is missing is asked about. The person says it is separate.
  await load([weapons, { ...NEW, next: '2027-02-20' }, OTHER]);
  await w.at('2027-02-20').run();
  assert.equal(w.charges.length, 4);
  await refuses(decide((await scheduleOf('Leadership')).id, { action: 'keep_both' }), 'note_required');
  await decide((await scheduleOf('Leadership')).id, { action: 'keep_both', note: 'Two programs' });
  await load([weapons, { ...NEW, next: '2027-02-20' }, OTHER]);
  await w.at('2027-02-21').run();
  assert.deepEqual(charged().slice(4), [['2027-02-21', 12000]]);
});
const refuses = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (err: any) => err.code === code || assert.fail(`${err.code}: ${err.message}`));

for (const on of ['2027-01-02', '2027-01-06', '2027-01-09']) {
  test(`tuition paid at the desk on ${on}, after the card paid this month, holds the next bill`, async () => {
    const kid = await w.kid();
    await w.run();
    await w.at(on).deskPaid(kid.family, on, 10000);
    await w.through('2027-01-10', '2027-02-01');
    assert.deepEqual(charged(), [['2027-01-01', 10000]]);
    const [row] = (await attention()).waiting;
    assert.deepEqual([row.reason, row.openPayments.map((pay: any) => pay.cents)], ['payment_month_unclear', [10000]]);
    await decide(kid.schedule, { action: 'paid', note: 'Paid ahead', dueOn: '2027-02-01' });
    await w.through('2027-02-02', '2027-03-01');
    assert.deepEqual(charged().slice(1), [['2027-03-01', 10000]], 'the cash pays one month');
  });
}

test('a payment for a month that is still open does not hold the month after it', async () => {
  const kid = await w.kid();
  await w.pool.query(`delete from payment_profiles`);
  await w.run();
  await w.at('2027-01-03').deskPaid(kid.family, '2027-01-03', 10100);
  await w.at('2027-01-04').run();
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
  await w.card(kid.family, 'waunakee', '81800009');
  await w.at('2027-02-01').run();
  assert.deepEqual(charged(), [['2027-02-01', 10000]], 'the dollar left over is not a month paid ahead');
});

/** A one-off card payment the bank takes back later. */
const takeBack = async (ref: string, amountCents: number | null = null, type: 'return' | 'chargeback' = 'return') => withTx(w.pool as any, async client => {
  const paid = (await loadPaidPayment(client as any, { paymentRef: ref }))!;
  return saveOutsideMoneyBack(client, paid, { claimKey: `back-${ref}-${amountCents}`, type, transactionId: '60000000999', on: w.today(), reason: 'Returned', amountCents });
});

test('a bill a one-off payment settled is owed again when the bank returns that payment', async () => {
  const kid = await w.kid({ dueOn: '2027-01-05', started: '2026-12-20' });
  const paid = await w.deskPaid(kid.family, '2027-01-04', 10000, { method: 'bank', source: 'one_off', transactionId: '60000000123' });
  await w.at('2027-01-05').run();
  assert.equal((await w.item(kid, '2027-01-05')).status, 'settled');
  await w.at('2027-01-09');
  assert.equal(await takeBack(String(paid.paymentRef)), 10000);
  const item = await w.item(kid, '2027-01-05');
  assert.deepEqual([item.status, item.reason, item.needs_staff, item.total_cents, item.settled_with], ['declined', 'payment_returned', true, 10000, []]);
  assert.equal(await w.ledger(kid, '2027-01-05'), 'failed');
  assert.deepEqual((await attention()).items.map((row: any) => [row.reason, row.chargeNow]), [['payment_returned', null]]);
  assert.deepEqual((await listFailedPayments(w.pool as any, ENV as any, ['waunakee'], new Date('2027-01-09T12:00:00Z'))).payments.map(row => row.amountCents), [10000]);
  await w.through('2027-01-09', '2027-01-20');
  assert.equal(w.charges.length, 0, 'the returned month is never charged by itself');
  // The family pays it at the desk.
  await w.deskPaid(kid.family, '2027-01-21', 10000);
  await w.at('2027-01-21').run();
  assert.equal((await w.item(kid, '2027-01-05')).status, 'settled');
});

test('a dispute opens only the part no longer covered, and one given back whole by staff waits for a person', async () => {
  const first = await w.kid({ dueOn: '2027-01-05', started: '2026-12-20' });
  const second = await w.kid({ family: first.family, dueOn: '2027-01-06', started: '2026-12-20' });
  const paid = await w.deskPaid(first.family, '2027-01-04', 20000, { method: 'card', source: 'pos', transactionId: '60000000124' });
  await w.at('2027-01-06').run();
  assert.deepEqual([(await w.item(first, '2027-01-05')).status, (await w.item(second, '2027-01-06')).status], ['settled', 'settled']);
  await takeBack(String(paid.paymentRef), 2500, 'chargeback');
  const open = await w.item(second, '2027-01-06');
  assert.deepEqual([open.status, open.total_cents, open.settled_with[0].cents], ['declined', 2500, 7500]);
  // It is not a declined card, so nobody is told to call the family and nothing tries it again.
  assert.equal(open.reason, 'payment_disputed');
  const waiting = (await attention()).items[0];
  assert.match(waiting.reasonText, /disputed this payment/);
  assert.equal(waiting.chargeNow, null);
  assert.equal((await listFailedPayments(w.pool as any, ENV as any, ['waunakee'], new Date('2027-01-06T12:00:00Z'))).families, 0);
  assert.equal((await w.item(first, '2027-01-05')).status, 'settled');
  // Paying the rest closes it, and the first payment is not used twice.
  await w.deskPaid(first.family, '2027-01-07', 2500, { memberId: second.member, membershipId: second.membership });
  await w.at('2027-01-07').run();
  const closed = await w.item(second, '2027-01-06');
  assert.deepEqual([closed.status, closed.settled_with.map((row: any) => row.cents)], ['settled', [7500, 2500]]);

  const third = await w.kid({ dueOn: '2027-01-05', started: '2026-12-20' });
  const other = await w.deskPaid(third.family, '2027-01-07', 10000, { method: 'card', source: 'pos', transactionId: '60000000125' });
  await w.run();
  await withTx(w.pool as any, async client => saveOutsideMoneyBack(client, (await loadPaidPayment(client as any, { paymentRef: String(other.paymentRef) }))!, {
    claimKey: 'refund-1', type: 'refund', transactionId: '60000000998', on: '2027-01-08', reason: 'Refunded', amountCents: null,
  }));
  // The desk can take that month again. The billing run never charges it by itself.
  const refunded = await w.item(third, '2027-01-05');
  assert.deepEqual([refunded.status, refunded.reason, refunded.needs_staff, refunded.retry_on], ['skipped', 'payment_refunded', true, null]);
  const charged = w.charges.length;
  await w.through('2027-01-08', '2027-01-12');
  assert.equal(w.charges.length, charged);
  assert.equal((await w.item(third, '2027-01-05')).status, 'skipped');
});

test('a family GymDesk still drafts is shown, and its next bill waits for a person', async () => {
  const kid = await w.kid();
  const fine = await w.kid({ dueOn: '2027-01-03' });
  await w.run();
  await w.at('2027-01-03').run();
  await w.gymdeskPaid(kid, '2027-01-02');
  const seen = await attention();
  assert.deepEqual(seen.paidTwice.map((row: any) => [row.memberId, row.dueOn, row.gymdeskCents]), [[kid.member, '2027-01-01', 10000]]);
  assert.equal(await check('gymdesk_also_paid'), 1);
  await w.through('2027-01-04', '2027-02-03');
  assert.deepEqual(w.charges.map(charge => charge.profile), [kid.profile, fine.profile, fine.profile], 'only the other family is charged in February');
  assert.deepEqual(await waitingFor(), [['Standard', 'gymdesk_also_paid']]);
  // The person puts the extra payment on February. It is explained, and March is charged.
  await decide(kid.schedule, { action: 'paid', note: 'Kept for February', dueOn: '2027-02-01' });
  assert.deepEqual([(await attention()).paidTwice, await check('gymdesk_also_paid')], [[], 0]);
  await w.at('2027-03-01').run();
  assert.equal(w.charges.at(-1)!.profile, kid.profile);
});

test('approving the bill anyway, or giving a payment back, clears a double payment', async () => {
  const kid = await w.kid();
  await w.run();
  await w.gymdeskPaid(kid, '2027-01-02');
  await w.at('2027-02-01').run();
  assert.equal(w.charges.length, 1);
  const done = await decide(kid.schedule, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-02-01' });
  assert.equal(done.status, 'charged');
  await w.at('2027-03-01').run();
  assert.equal(w.charges.length, 3, 'somebody already looked at January');
  await w.gymdeskPaid(kid, '2027-03-02');
  assert.equal((await attention()).paidTwice.length, 1);
  await w.pool.query(`update imported_payments set refunded_cents = amount_cents where paid_on = '2027-03-02'`);
  assert.equal((await attention()).paidTwice.length, 0);
});

test('a month GymDesk took and gave part of back waits for a person instead of being charged in full', async () => {
  const kid = await w.kid();
  await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'refunded' });
  await w.pool.query(`update imported_payments set total_cents = amount_cents, refunded_cents = 2000 where member_id = $1`, [kid.member]);
  await w.run();
  assert.equal(w.charges.length, 0);
  assert.deepEqual(await waitingFor(), [['Standard', 'gymdesk_unclear']]);
});

test('a month paid at the desk that GymDesk also collected is on the paid twice list', async () => {
  const kid = await w.kid();
  await w.deskPaid(kid.family, '2027-01-01', 10000);
  await w.run();
  assert.equal(w.charges.length, 0);
  const twice = async () => (await attention()).paidTwice;
  assert.deepEqual(await twice(), []);
  await w.gymdeskPaid(kid, '2027-01-02');
  const rows = await twice();
  assert.deepEqual(rows.map((row: any) => [row.memberId, row.gymdeskCents, row.paidAtDesk]), [[kid.member, 10000, true]]);
});

test('billing cannot start while finished holds would stay on hold', async () => {
  await w.kid();
  await w.pool.query('update recurring_billing_config set enabled = false, finish_memberships = false');
  const start = { enabled: true, dryRun: false, confirm: true, expectedCount: 1, expectedCents: 10000 };
  const turnOn = () => staffCall('POST', '/v1/admin/billing/config', start).then(() => 'on', (err: CrmError) => err.code);
  assert.equal(await turnOn(), 'finish_first');
  assert.equal((await w.one('select enabled from recurring_billing_config')).enabled, false);
  await w.pool.query('update recurring_billing_config set finish_memberships = true');
  assert.notEqual(await turnOn(), 'finish_first');
});

test('every charge screen treats the same gateway answers as unclear', () => {
  const answer = (details: Record<string, string>) => new CrmError(402, 'charge_error', 'x', details);
  for (const [details, unclear] of [[{ gatewayCode: 'E00001' }, true], [{ gatewayCode: '11', responseCode: '3' }, true], [{ responseCode: '4' }, true],
    [{ gatewayCode: '2', responseCode: '2' }, false], [{ gatewayCode: 'E00007' }, false]] as Array<[Record<string, string>, boolean]>) {
    assert.equal(chargeUnconfirmed(answer(details)), unclear, JSON.stringify(details));
    assert.equal(chargeOutcome(answer(details)) === 'unconfirmed', unclear, JSON.stringify(details));
  }
});

test('a payment GymDesk partly refunded counts for the same amount on every page', async () => {
  const kid = await w.kid({ started: '2026-12-20' });
  await w.pool.query('delete from imported_payments');
  await w.pool.query(
    `insert into imported_payments (location_id, gymdesk_member_id, member_id, gymdesk_ref, paid_on, amount_cents, total_cents, refunded_cents, status, kind) values
       ('waunakee', $1, $2, 'part-paid', '2026-12-10', 10000, 10000, 4000, 'paid', 'tuition'), ('waunakee', $1, $2, 'part-refunded', '2026-12-11', 10000, 10000, 2500, 'refunded', 'tuition'),
       ('waunakee', $1, $2, 'all-refunded', '2026-12-12', 10000, 10000, 10000, 'refunded', 'tuition')`, [kid.gymdesk, kid.member]);
  const pool = w.pool as any;
  const left = 6000 + 7500;
  const [from, to] = ['2026-12-01', '2026-12-31'];
  assert.equal((await collectedRevenue(pool, null, from, '2027-01-01')).reduce((sum, row) => sum + row.cents, 0), left, 'HQ');
  assert.equal((await liveFinancialsSummary(pool, owner, { asOf: to, period: 'month' }) as any).tiles.collected.cents, left, 'Financials');
  assert.equal((await deskToday(pool, owner, new URLSearchParams('asOf=' + to)) as any).body.months.find((row: any) => row.key === '2026-12').revenueCents, left, 'Home');
  assert.equal((await salesTaxReport(pool, { actor: owner, from, to }) as any).body.totals.grossSalesCents, left, 'Sales tax');
  const [head, ...lines] = (await paymentsCsv(pool, { from, to, locations: ['waunakee'] })).trim().split(/\r?\n/);
  const at = head.split(',').findIndex(name => name === 'Price');
  assert.equal(lines.reduce((sum, line) => sum + Math.round(Number(line.split(',')[at]) * 100), 0), left, 'Payment file');
  assert.equal((await listTransactions(pool, owner, {} as any, { locations: ['waunakee'], from, to, limit: 50 } as any)).totals.netCents, left, 'Transactions');
});

test('holds and cancellations do not end by themselves until an owner has seen the list and turned it on', async () => {
  assert.equal((await w.one(`select column_default from information_schema.columns where table_name = 'recurring_billing_config' and column_name = 'finish_memberships'`)).column_default, 'false');
  await w.pool.query('update recurring_billing_config set finish_memberships = false');
  w.at('2027-02-01');
  const hold = async (kid: Kid, over: { freeze?: boolean; changed?: string } = {}) => {
    const id = (await w.one(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, '2027-01-02', '2027-01-20', 'travel', 'approved') returning id::text as id`, [kid.membership])).id;
    if (over.freeze) await w.pool.query(`insert into membership_freezes (membership_id, hold_id, start_on, end_on, status, auto_resume) values ($1, $2, '2027-01-02', '2027-01-20', 'active', true)`, [kid.membership, id]);
    await w.pool.query(`update memberships set status = 'hold' where id = $1`, [kid.membership]);
    await w.pool.query(`update members set status = 'hold', hold_resume_on = null, status_changed_at = $2 where id = $1`, [kid.member, over.changed || '2027-01-02T18:00:00Z']);
  };
  const [ours, gymdesk, later, leaving] = [await w.kid({ name: 'Ours' }), await w.kid({ name: 'Gym' }), await w.kid({ name: 'Later' }), await w.kid({ name: 'Leaving' })];
  await hold(ours, { freeze: true });
  await hold(gymdesk);
  await hold(later, { freeze: true, changed: '2027-01-25T18:00:00Z' });
  await w.pool.query(`insert into scheduled_cancellations (membership_id, location_id, received_on, earliest_completion_on, effective_on, status) values ($1, 'waunakee', '2027-01-01', '2027-01-15', '2027-01-15', 'scheduled')`, [leaving.membership]);
  const states = async () => Object.fromEntries((await w.rows(`select m.first_name, m.status::text as status, ms.status::text as membership from members m join membership_members mm on mm.member_id = m.id join memberships ms on ms.id = mm.membership_id`)).map(row => [row.first_name, `${row.status}/${row.membership}`]));
  const before = await states();
  const jobs = async () => Object.fromEntries((await runDailyJobs(w.pool as any, { ...ENV, BILLING_CHARGES_ENABLED: '0' } as any, w.deps())).map(job => [job.job, job]));
  const off = await jobs();
  assert.deepEqual([off.cancellations.status, off.holds.status], ['done', 'done']);
  assert.deepEqual(await states(), before, 'the job changed nobody');

  const list = (await staffCall('GET', '/v1/admin/billing/membership-changes')).changes;
  assert.deepEqual(list.map((row: any) => [row.kind, row.on, row.names, row.staying]).sort(), [
    ['cancel', '2027-01-15', 'Leaving Sample', ''], ['hold', '2027-01-20', 'Gym Sample', 'Gym Sample'], ['hold', '2027-01-20', 'Later Sample', 'Later Sample'], ['hold', '2027-01-20', 'Ours Sample', ''],
  ]);
  const turnOn = (over: Record<string, unknown>) => staffCall('POST', '/v1/admin/billing/config', { finishMemberships: true, ...over }).catch((err: CrmError) => err.code);
  assert.equal(await turnOn({}), 'confirm_required');
  assert.equal(await turnOn({ confirm: true, expectedChanges: 3 }), 'preview_changed');
  assert.deepEqual(await states(), before);
  assert.equal((await turnOn({ confirm: true, expectedChanges: 4 })).config.finishMemberships, true);
  assert.deepEqual(await states(), before, 'turning it on changes nobody until the morning');

  await w.pool.query('truncate job_runs');
  await jobs();
  assert.deepEqual(await states(), { Ours: 'active/active', Gym: 'hold/hold', Later: 'hold/hold', Leaving: 'cancelled/cancelled' });
  assert.equal(w.charges.length, 0);
});
