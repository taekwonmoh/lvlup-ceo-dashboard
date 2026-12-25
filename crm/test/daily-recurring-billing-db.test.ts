/**
 * The daily billing run on a real database: who is charged, who is not, that nobody is
 * charged twice, and what staff can do about the rest. The card network is a fake.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleBillingActions } from '../src/billing-actions.ts';
import { queueRetry } from '../src/billing-items.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { handleAuthnetWebhook } from '../src/authnet-webhook.ts';
import { loadPaidPayment, saveOutsideMoneyBack } from '../src/money-back.ts';
import { CrmError } from '../src/errors.ts';
import { withTx } from '../src/query.ts';
import { closeStaleClaims, runDailyRecurringBilling } from '../src/daily-recurring-billing.ts';
import { billingHistory } from '../src/member-billing.ts';
import { getRegistrationEligibility } from '../src/registration-eligibility.ts';
import { ENV, makeWorld, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_daily_billing_test'); });
after(async () => { await w.pool.end(); });
beforeEach(() => w.reset());

const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as any;
const staffCall = async (method: string, path: string, body: Record<string, unknown> = {}, actor = owner, env = {}) => {
  const url = new URL('http://x' + path);
  return (await handleBillingActions({
    method, parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor, body, pool: w.pool as any, env: { ...ENV, ...env } as any, deps: w.deps(),
  })).body as any;
};
const refuses = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (err: any) => err.code === code || assert.fail(`${err.code}: ${err.message}`));
const reasons = (run: { lines: Array<{ scheduleId: string; status: string; reason: string | null }> }, id: string) => run.lines.filter(line => line.scheduleId === id).map(line => [line.status, line.reason]);

test('a due member is charged once, the date moves, and every money screen can see it', async () => {
  const kid = await w.kid();
  const run = await w.run();
  assert.deepEqual([run.mode, run.chargedCount, run.chargedCents, run.leftoverCount], ['live', 1, 10000, 0]);
  assert.equal(await w.nextBill(kid), '2027-02-01');
  assert.equal((await w.item(kid, '2027-01-01')).status, 'charged');
  assert.equal(await w.ledger(kid, '2027-01-01'), 'charged');
  const paid = await w.rows('select kind, amount_cents, fee_cents, period_on::text as period_on, family_id, member_id, source from manual_payments');
  assert.deepEqual(paid, [{ kind: 'tuition', amount_cents: 10000, fee_cents: 0, period_on: '2027-01-01', family_id: kid.family, member_id: kid.member, source: 'recurring' }]);
  assert.equal((await w.one('select next_bill_on::text as on from memberships where id = $1', [kid.membership])).on, '2027-02-01');
  await w.run();
  await w.at('2027-01-02').run();
  assert.equal(w.charges.length, 1);
  await w.at('2027-02-01').run();
  assert.equal(w.charges.length, 2);
  // The family sees one line per payment.
  const parent = { role: 'guardian', email: 'p@example.test', familyIds: [kid.family], locationIds: [], memberId: null, canFinance: false, exp: 9e9 } as any;
  const history = await billingHistory(w.pool as any, { actor: parent });
  assert.deepEqual(history.items.map(item => [item.date, item.amountCents, item.status]), [['2027-02-01', 10000, 'paid'], ['2027-01-01', 10000, 'paid']]);
});

test('nothing is charged while a switch is off, and the dry run only saves its list', async () => {
  const kid = await w.kid();
  for (const off of [`update recurring_billing_config set enabled = false`, `update recurring_billing_config set enabled = true, dry_run = true`]) {
    await w.pool.query(off);
    const run = await w.run();
    assert.deepEqual([run.mode, run.plannedCount, run.chargedCount], ['dry_run', 1, 0]);
  }
  await w.pool.query(`update recurring_billing_config set dry_run = false`);
  assert.equal((await w.run({}, {}, { BILLING_CHARGES_ENABLED: '0' })).mode, 'dry_run');
  await w.pool.query(`update merchant_accounts set tuition_billing_on = false`);
  assert.deepEqual(reasons(await w.run(), kid.schedule), [['skipped', 'school_billing_off']]);
  await w.pool.query(`update merchant_accounts set tuition_billing_on = true, billing_paused = true`);
  assert.deepEqual(reasons(await w.run(), kid.schedule), [['skipped', 'school_paused']]);
  await w.pool.query(`update merchant_accounts set billing_paused = false, billing_start_on = null`);
  assert.deepEqual(reasons(await w.run(), kid.schedule), [['skipped', 'no_start_date']]);
  assert.equal(w.charges.length, 0);
  assert.equal(await w.nextBill(kid), '2027-01-01');
  assert.equal((await w.rows('select 1 from recurring_billing_items')).length, 0);
});

test('people who left, were replaced, are on a trial, or have no card are never charged', async () => {
  const cancelled = await w.kid({ status: 'cancelled' });
  const replaced = await w.kid({ status: 'superseded' });
  const trial = await w.kid({ status: 'trial' });
  const left = await w.kid({ memberStatus: 'cancelled' });
  const leaving = await w.kid({ dueOn: '2027-01-01', status: 'pending_cancel' });
  await w.pool.query(
    `insert into scheduled_cancellations (membership_id, location_id, received_on, earliest_completion_on, effective_on, status, notice_days, resume_status, source)
     values ($1, 'waunakee', '2026-12-01', '2026-12-31', '2027-01-01', 'scheduled', 30, 'active', 'staff')`, [leaving.membership]);
  const ended = await w.kid();
  await w.pool.query(`update memberships set ends_on = '2026-12-31' where id = $1`, [ended.membership]);
  const noCard = await w.kid({ card: false });
  // GymDesk's own card list is not permission: the family cannot see or remove it here.
  await w.pool.query(
    `insert into imported_cim_links (location_id, gymdesk_member_id, family_id, link_state, customer_profile_id, payment_profile_id, method_type)
     values ('waunakee', $1, $2, 'linked', '91999999', '81999999', 'card')`, [noCard.gymdesk, noCard.family]);
  const removed = await w.kid();
  await w.pool.query(`delete from payment_profiles where family_id = $1`, [removed.family]);
  const expired = await w.kid({ card: false });
  await w.card(expired.family, 'waunakee', '81777777', { expYear: 2026 });
  const run = await w.run();
  assert.equal(w.charges.length, 0);
  assert.deepEqual([
    cancelled, replaced, trial, left, leaving, ended, noCard, removed, expired,
  ].map(kid => reasons(run, kid.schedule)[0]), [
    ['skipped', 'cancelled'], ['skipped', 'replaced'], ['skipped', 'trial'], ['skipped', 'no_active_student'], ['skipped', 'cancelled'], ['skipped', 'cancelled'],
    ['missing_profile', 'no_saved_method'], ['missing_profile', 'no_saved_method'], ['missing_profile', 'card_expired'],
  ]);
  // A new card is picked up the next day.
  await w.card(noCard.family, 'waunakee', '81888888');
  await w.at('2027-01-02').run();
  assert.deepEqual(w.charges.map(charge => charge.profile), ['81888888']);
});

test('a GymDesk payment settles the month instead of charging it again', async () => {
  const kid = await w.kid();
  await w.gymdeskPaid(kid, '2026-12-31');
  const failed = await w.kid();
  await w.gymdeskPaid(failed, '2027-01-01', 10000, { status: 'declined' });
  const other = await w.kid();
  await w.gymdeskPaid(other, '2027-01-01', 500);
  const run = await w.run();
  assert.deepEqual(reasons(run, kid.schedule), [['settled', 'gymdesk_payment']]);
  assert.deepEqual(w.charges.map(charge => charge.profile).sort(), [failed.profile, other.profile].sort());
  assert.equal(await w.ledger(kid, '2027-01-01'), 'settled');
  assert.equal(await w.nextBill(kid), '2027-02-01');
  // The same payment never pays February.
  await w.at('2027-02-01').run();
  assert.equal(w.charges.filter(charge => charge.profile === kid.profile).length, 1);
});

test('one check for three children settles three bills, and a short one holds the whole family', async () => {
  const a = await w.kid({ cash: true });
  const b = await w.kid({ family: a.family });
  const c = await w.kid({ family: a.family, cents: 8000 });
  await w.deskPaid(a.family, '2027-01-01', 28000);
  const run = await w.run();
  assert.equal(run.skippedCount, 3);
  assert.equal(w.charges.length, 0);
  for (const kid of [a, b, c]) assert.equal(await w.ledger(kid, '2027-01-01'), 'settled');
  const used = await w.one(`select sum((x->>'cents')::int)::int as cents from recurring_billing_items, jsonb_array_elements(settled_with) x`);
  assert.equal(used.cents, 28000);
  // February is not paid by January's check.
  await w.at('2027-02-01').run();
  assert.deepEqual(w.charges.map(charge => charge.cents).sort(), [10000, 8000].sort());

  const short = await w.kid();
  const shortB = await w.kid({ family: short.family });
  await w.deskPaid(short.family, '2027-02-01', 15000);
  await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = '2027-02-01' where id = any($1::uuid[])`, [[short.schedule, shortB.schedule]]);
  const held = await w.run();
  assert.deepEqual([reasons(held, short.schedule)[0], reasons(held, shortB.schedule)[0]], [['decision', 'partial_payment'], ['decision', 'partial_payment']]);
  assert.equal(w.charges.length, 2);
});

test('a cash family is never charged, and shows up as unpaid after a few days', async () => {
  const kid = await w.kid({ cash: true });
  assert.deepEqual(reasons(await w.run(), kid.schedule), [['skipped', 'pays_in_person']]);
  await w.through('2027-01-02', '2027-01-07');
  assert.deepEqual([(await w.item(kid, '2027-01-01')).reason, (await w.item(kid, '2027-01-01')).needs_staff], ['unpaid_in_person', true]);
  assert.equal(await w.ledger(kid, '2027-01-01'), 'failed');
  assert.equal(await w.nextBill(kid), '2027-02-01');
  // They pay late. The bill closes by itself.
  await w.at('2027-01-09').deskPaid(kid.family, '2027-01-09', 10000);
  await w.run();
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
  assert.equal(w.charges.length, 0);
});

test('bills from before the start date, and bills too late, wait for a person while later months go on', async () => {
  const before = await w.kid({ dueOn: '2026-12-31' });
  const late = await w.kid({ dueOn: '2027-01-02' });
  const old = await w.kid({ dueOn: '2027-01-15' });
  await w.run();
  assert.deepEqual([(await w.item(before, '2026-12-31')).reason, await w.ledger(before, '2026-12-31'), await w.nextBill(before)], ['before_start', undefined, '2027-01-31']);
  // The job did not run for a while.
  await w.at('2027-02-16').run();
  assert.equal((await w.item(late, '2027-01-02')).reason, 'older_period');
  assert.equal((await w.item(late, '2027-02-02')).reason, 'late');
  assert.equal((await w.item(old, '2027-01-15')).reason, 'older_period');
  // At most the current month is charged.
  assert.deepEqual(w.charges.map(charge => charge.profile), [old.profile]);
  assert.equal(await w.nextBill(late), '2027-03-02');
});

test('two active schedules charge neither', async () => {
  const kid = await w.kid();
  await w.pool.query(
    `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, gymdesk_subscription_id, gymdesk_next_bill_on)
     values ('waunakee', $1, $2, 'Standard', 9000, 'monthly', 'active', 'other-line', '2027-01-01')`, [kid.gymdesk, kid.membership]);
  const run = await w.run();
  assert.deepEqual(run.lines.map(line => [line.status, line.reason]), [['decision', 'two_schedules'], ['decision', 'two_schedules']]);
  assert.equal(w.charges.length, 0);
  await refuses(staffCall('POST', `/v1/admin/billing/schedules/${kid.schedule}/decide`, { action: 'charge_now', confirm: true, expectedCents: 10000 }), 'not_chargeable');
  // Stopping one frees the other, and the last one cannot be stopped this way.
  const other = run.lines.find(line => line.scheduleId !== kid.schedule)!.scheduleId;
  await refuses(staffCall('POST', `/v1/admin/billing/schedules/${other}/decide`, { action: 'stop_duplicate' }), 'note_required');
  await staffCall('POST', `/v1/admin/billing/schedules/${other}/decide`, { action: 'stop_duplicate', note: 'Entered twice' });
  await refuses(staffCall('POST', `/v1/admin/billing/schedules/${kid.schedule}/decide`, { action: 'stop_duplicate', note: 'x' }), 'only_schedule');
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.cents), [10000]);
});

test('a decline is tried again after 3 and 7 days, then left for staff, and next month still bills', async () => {
  const kid = await w.kid();
  w.answers.set(kid.profile, ['decline', 'decline', 'decline']);
  await w.through('2027-01-01', '2027-02-01');
  assert.deepEqual(w.charges.map(charge => charge.at), ['2027-01-01', '2027-01-04', '2027-01-08', '2027-02-01']);
  assert.equal(new Set(w.charges.map(charge => charge.invoice)).size, 4);
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, item.attempt_count, item.needs_staff, item.retry_on], ['declined', 3, true, null]);
  assert.equal(await w.ledger(kid, '2027-01-01'), 'failed');
  assert.equal(await w.ledger(kid, '2027-02-01'), 'charged');
  const rescue = await w.rows('select status, attempt, next_retry_on, recurring_item_id from declined_card_rescues');
  assert.deepEqual(rescue.map(row => [row.attempt, row.next_retry_on, row.recurring_item_id]), [[3, null, item.id]]);
  // The owner tries once more and it works.
  await refuses(staffCall('POST', `/v1/admin/billing/items/${item.id}/retry`, { confirm: true, expectedCents: 1 }), 'preview_changed');
  const again = await staffCall('POST', `/v1/admin/billing/items/${item.id}/retry`, { confirm: true, expectedCents: 10000 });
  assert.equal(again.status, 'charged');
  assert.equal((await w.one('select status from declined_card_rescues')).status, 'paid');
  assert.equal((await w.one(`select count(*)::int as n from manual_payments`)).n, 2);
  await refuses(staffCall('POST', `/v1/admin/billing/items/${item.id}/retry`, { confirm: true, expectedCents: 10000 }), 'not_chargeable');
});

test('a cancelled, paid, or held family is not charged by a retry', async () => {
  const kids = await Promise.all([w.kid(), w.kid(), w.kid()]);
  for (const kid of kids) w.answers.set(kid.profile, ['decline']);
  await w.run();
  assert.equal(w.charges.length, 3);
  const [quit, paid, held] = kids;
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [quit.membership]);
  await w.deskPaid(paid.family, '2027-01-03', 10000);
  await w.pool.query(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, '2027-01-03', '2027-01-20', 'travel', 'active')`, [held.membership]);
  await w.at('2027-01-04').run();
  assert.equal(w.charges.length, 3);
  assert.equal((await w.item(paid, '2027-01-01')).status, 'settled');
  assert.equal((await w.item(quit, '2027-01-01')).needs_staff, true);
  assert.equal((await w.item(held, '2027-01-01')).needs_staff, true);
  await refuses(staffCall('POST', `/v1/admin/billing/items/${(await w.item(quit, '2027-01-01')).id}/retry`, { confirm: true, expectedCents: 10000 }), 'not_chargeable');
});

test('a new card is tried the next morning while there are tries left, and a rescue link queues its own bill', async () => {
  const kid = await w.kid();
  w.answers.set(kid.profile, ['decline', 'decline', 'decline']);
  await w.through('2027-01-01', '2027-01-04');
  await w.card(kid.family, 'waunakee', '81555555');
  await w.at('2027-01-05').run();
  assert.deepEqual([w.charges.at(-1)!.profile, w.charges.length], ['81555555', 3]);
  assert.equal((await w.item(kid, '2027-01-01')).status, 'charged');
  assert.equal(await w.ledger(kid, '2027-01-01'), 'charged');

  const late = await w.kid({ dueOn: '2027-01-05' });
  w.answers.set(late.profile, ['decline', 'decline', 'decline']);
  await w.through('2027-01-05', '2027-01-12');
  await w.card(late.family, 'waunakee', '81444444');
  const { id } = await w.one('select id::text as id from recurring_billing_items where schedule_id = $1', [late.schedule]);
  assert.equal(await queueRetry(w.pool as any, id, '2027-01-14'), true);
  await w.at('2027-01-14').run();
  assert.equal(w.charges.at(-1)!.profile, '81444444');
});

test('a dropped or unclear charge is never tried again, and both answers from staff work', async () => {
  const kids = await Promise.all([w.kid(), w.kid({ location: 'eastmad' }), w.kid()]);
  w.answers.set(kids[0].profile, ['drop']);
  w.answers.set(kids[1].profile, ['held']);
  w.answers.set(kids[2].profile, ['duplicate']);
  assert.equal((await w.run()).unconfirmedCount, 3);
  await w.through('2027-01-02', '2027-01-20');
  assert.equal(w.charges.length, 3);
  const [yes, no] = [await w.item(kids[0], '2027-01-01'), await w.item(kids[1], '2027-01-01')];
  assert.deepEqual([yes.status, yes.needs_staff, await w.ledger(kids[0], '2027-01-01')], ['unconfirmed', true, 'pending']);
  const listed = await staffCall('GET', '/v1/admin/billing/attention');
  assert.equal(listed.items.filter((item: any) => item.status === 'unconfirmed').length, 3);
  await refuses(staffCall('POST', `/v1/admin/billing/items/${yes.id}/retry`, { confirm: true, expectedCents: 10000 }), 'not_chargeable');
  await refuses(staffCall('POST', `/v1/admin/billing/items/${yes.id}/resolve`, { action: 'waive', note: 'x' }), 'answer_first');
  await refuses(staffCall('POST', `/v1/admin/billing/items/${yes.id}/resolve`, { action: 'went_through' }), 'transaction_required');
  const went = await staffCall('POST', `/v1/admin/billing/items/${yes.id}/resolve`, { action: 'went_through', transactionId: '40099900001' });
  assert.equal(went.item.status, 'charged');
  const saved = await w.one(`select paid_on::text as paid_on, amount_cents from manual_payments where gateway_trans_id = '40099900001'`);
  assert.deepEqual(saved, { paid_on: '2027-01-01', amount_cents: 10000 });
  await refuses(staffCall('POST', `/v1/admin/billing/items/${no.id}/resolve`, { action: 'went_through', transactionId: '40099900001' }), 'transaction_used');
  await staffCall('POST', `/v1/admin/billing/items/${no.id}/resolve`, { action: 'did_not' });
  assert.equal(await w.ledger(kids[1], '2027-01-01'), 'failed');
  await w.at('2027-01-21').run();
  assert.equal(w.charges.length, 3, 'an answer does not start another try by itself');
  assert.equal((await staffCall('POST', `/v1/admin/billing/items/${no.id}/retry`, { confirm: true, expectedCents: 10000 })).status, 'charged');
});

test('a run that dies after claiming leaves an unclear bill, and next month still bills', async () => {
  const kid = await w.kid();
  await assert.rejects(async () => {
    const gone = () => { if (w.charges.length) throw new Error('database gone'); };
    const pool = { query: async (sql: string, params: any) => { gone(); return w.pool.query(sql, params); }, connect: async () => { gone(); return w.pool.connect(); } };
    await runDailyRecurringBilling(pool as any, ENV as any, { triggeredBy: 'cron' }, w.deps());
  });
  assert.equal((await w.item(kid, '2027-01-01')).status, 'planned');
  assert.equal(await closeStaleClaims(w.pool as any, new Date('2027-01-01T12:10:00Z')), 0, 'it could still be running');
  await w.at('2027-01-02').run();
  assert.deepEqual([(await w.item(kid, '2027-01-01')).status, w.charges.length], ['unconfirmed', 1]);
  await w.at('2027-02-01').run();
  assert.equal(w.charges.length, 2);
});

test('a charge that was saved in the payments ledger but not on the bill is marked charged', async () => {
  const kid = await w.kid();
  await w.run();
  await w.pool.query(`update recurring_billing_items set status = 'planned', gateway_transaction_id = null`);
  await w.pool.query(`update billing_charge_ledger set status = 'pending'`);
  await w.at('2027-01-02').run();
  assert.equal((await w.item(kid, '2027-01-01')).status, 'charged');
  assert.equal(await w.ledger(kid, '2027-01-01'), 'charged');
  assert.equal(w.charges.length, 1);
});

test('runs at the same time charge a family once', async () => {
  await Promise.all([w.kid(), w.kid(), w.kid()]);
  const slow = async (env: any, body: any) => { await new Promise(done => setTimeout(done, 20)); return (w.deps().attemptCharge as any)(env, body); };
  await Promise.all([w.run({}, { attemptCharge: slow as any }), w.run({}, { attemptCharge: slow as any }), w.run({}, { attemptCharge: slow as any })]);
  assert.equal(w.charges.length, 3);
  assert.equal((await w.one('select count(*)::int as n from manual_payments')).n, 3);
});

test('one bad family does not stop the others, and a refused school login stops only that school', async () => {
  const bad = await w.kid();
  const good = await w.kid();
  const run = await w.run({}, { attemptCharge: (async (env: any, body: any) => {
    if (body.paymentProfileId === bad.profile) throw new TypeError('boom');
    return (w.deps().attemptCharge as any)(env, body);
  }) as any });
  assert.deepEqual([run.unconfirmedCount, run.chargedCount], [1, 1]);
  assert.equal(await w.ledger(good, '2027-01-01'), 'charged');
  await w.reset();
  const first = await w.kid({ name: 'A' });
  await w.kid({ name: 'B' });
  const east = await w.kid({ location: 'eastmad' });
  for (const kid of [first]) w.answers.set(kid.profile, ['login']);
  const others = await w.rows('select payment_profile_id from payment_profiles where location_id = $1', ['waunakee']);
  for (const row of others) w.answers.set(row.payment_profile_id, ['login']);
  const second = await w.run();
  assert.deepEqual([second.errorCount, second.leftoverCount, second.chargedCount], [1, 1, 1]);
  assert.equal(await w.ledger(east, '2027-01-01'), 'charged');
  assert.match(second.errorSummary || '', /school_login_failed:waunakee/);
});

test('out of time and the daily limit leave the rest for the next run, and say so', async () => {
  await Promise.all([w.kid(), w.kid(), w.kid()]);
  const none = await w.run({}, { budgetMs: 0 });
  assert.deepEqual([none.leftoverCount, none.chargedCount], [3, 0]);
  await w.pool.query(`update merchant_accounts set billing_day_cap_cents = 20000 where location_id = 'waunakee'`);
  const capped = await w.run();
  assert.deepEqual([capped.leftoverCount, capped.chargedCount], [1, 2]);
  assert.equal((await w.run()).chargedCount, 0, 'the limit is for the day, not the run');
  assert.equal((await w.at('2027-01-02').run()).chargedCount, 1);
});

test('card and bank fees follow the school, and an unreadable fee stops the school', async () => {
  const card = await w.kid();
  const bank = await w.kid({ bank: true });
  await w.pool.query(`update merchant_accounts set pass_through = true where location_id = 'waunakee'`);
  const flaky = { query: async (sql: string, params: any) => {
    if (/select pass_through/.test(sql)) throw new Error('timeout');
    return w.pool.query(sql, params);
  } };
  const plan = await planBillingRun(flaky as any, { on: '2027-01-01', locationIds: ['waunakee'] });
  assert.deepEqual(plan.lines.map(line => line.blockedBy), ['fee_unavailable', 'fee_unavailable']);
  await w.run();
  const of = (profile: string) => w.charges.find(charge => charge.profile === profile)!.cents;
  assert.equal(of(card.profile), 10300);
  assert.equal(of(bank.profile), 10050);
  assert.deepEqual((await w.rows(`select amount_cents, fee_cents from manual_payments order by fee_cents`)).map(row => [row.amount_cents, row.fee_cents]), [[10000, 50], [10000, 300]]);
});

test('billing days: month ends, leap years, every 4 weeks twice in a month, and weekly', async () => {
  const last = await w.kid({ dueOn: '2027-01-31', anchor: 31 });
  const thirty = await w.kid({ dueOn: '2027-01-30', anchor: 30 });
  const four = await w.kid({ dueOn: '2027-01-02', cadence: 'every_4_weeks' });
  const week = await w.kid({ dueOn: '2027-01-04', cadence: 'weekly' });
  await w.through('2027-01-01', '2027-03-31');
  const days = (profile: string) => w.charges.filter(charge => charge.profile === profile).map(charge => charge.at);
  assert.deepEqual(days(last.profile), ['2027-01-31', '2027-02-28', '2027-03-31']);
  assert.deepEqual(days(thirty.profile), ['2027-01-30', '2027-02-28', '2027-03-30']);
  assert.deepEqual(days(four.profile), ['2027-01-02', '2027-01-30', '2027-02-27', '2027-03-27']);
  assert.equal(days(week.profile).length, 13);
});

test('a hold with an end date, an open hold, and a shift hold move billing and never drop a paid month', async () => {
  const dated = await w.kid({ dueOn: '2027-01-15' });
  const shift = await w.kid({ dueOn: '2027-01-15' });
  const open = await w.kid({ dueOn: '2027-01-15' });
  const hold = async (kid: { membership: string }, start: string, end: string, mode: string, auto = true) => {
    const id = (await w.one(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, $2, $3, 'travel', 'active') returning id`, [kid.membership, start, end])).id;
    await w.pool.query(`insert into membership_freezes (membership_id, hold_id, start_on, end_on, auto_resume, billing_mode) values ($1, $2, $3, $4, $5, $6)`, [kid.membership, id, start, end, auto, mode]);
  };
  await hold(dated, '2027-01-10', '2027-02-20', 'keep_day_prorate');
  await hold(shift, '2027-01-10', '2027-01-19', 'shift');
  await hold(open, '2027-01-10', '2027-01-20', 'keep_day_prorate', false);
  await w.through('2027-01-14', '2027-03-15');
  const days = (profile: string) => w.charges.filter(charge => charge.profile === profile).map(charge => charge.at);
  assert.deepEqual(days(dated.profile), ['2027-03-15']);
  assert.deepEqual(days(shift.profile), ['2027-01-25', '2027-02-25']);
  assert.deepEqual(days(open.profile), []);
});

test('a real charge from the screen needs the owner, one school, and the total they saw', async () => {
  await w.kid();
  await w.kid({ location: 'eastmad' });
  const path = '/v1/admin/billing/run';
  const live = { dryRun: false, confirm: true, locationId: 'waunakee', expectedCount: 1, expectedCents: 10000 };
  const lead = w.login({ role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], platformRole: 'school_lead' });
  assert.equal((await w.call(lead, 'POST', path, live)).status, 403);
  assert.equal((await w.call(w.login(), 'POST', path, { ...live, locationId: undefined })).status, 400);
  assert.equal((await w.call(w.login(), 'POST', path, { ...live, confirm: false })).status, 400);
  await refuses(w.run({ triggeredBy: 'manual', dryRun: false, confirm: true, locationIds: ['waunakee'], expectedCount: 2, expectedCents: 20000 }), 'preview_changed');
  await refuses(w.run({ triggeredBy: 'manual', dryRun: false, confirm: true, billDate: '2027-01-03' }), 'bad_date');
  assert.equal(w.charges.length, 0);
  const run = await w.run({ triggeredBy: 'manual', dryRun: false, confirm: true, locationIds: ['waunakee'], expectedCount: 1, expectedCents: 10000 });
  assert.deepEqual([run.chargedCount, w.charges[0].merchant], [1, 'waunakee']);
  await w.pool.query(`update recurring_billing_config set enabled = false`);
  await refuses(w.run({ triggeredBy: 'manual', dryRun: false, confirm: true }), 'runner_disabled');
});

test('a one-school login sees only its own school', async () => {
  const mine = await w.kid({ name: 'Mine' });
  await w.kid({ name: 'Theirs', location: 'eastmad' });
  await w.run();
  const lead = w.login({ role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], platformRole: 'school_lead' });
  const list = await w.call(lead, 'GET', '/v1/admin/billing/runs');
  assert.deepEqual([list.body.runs[0].chargedCount, list.body.runs[0].chargedCents], [1, 10000]);
  const run = await w.call(lead, 'GET', '/v1/admin/billing/runs/' + list.body.runs[0].id);
  assert.deepEqual(run.body.lines.map((line: any) => [line.membershipId, line.memberNames]), [[mine.membership, 'Mine Sample']]);
  assert.equal((await w.call(w.login(), 'GET', '/v1/admin/billing/runs')).body.runs[0].chargedCount, 2);
  assert.equal((await w.call(lead, 'GET', '/v1/admin/billing/attention?location=eastmad')).status, 404);
  const desk = w.login({ role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], canFinance: false, platformRole: 'front_desk' });
  assert.equal((await w.call(desk, 'GET', '/v1/admin/billing/attention')).status, 403);
  const saved = JSON.stringify((await w.one('select lines from recurring_billing_runs')).lines);
  assert.doesNotMatch(saved, /Mine|Sample|Visa/, 'no names or card details are saved with a run');
});

test('the preview is what the run does, and it changes nothing', async () => {
  await w.kid();
  await w.kid({ dueOn: '2027-01-05' });
  const paid = await w.kid();
  await w.gymdeskPaid(paid, '2027-01-01');
  const today = await staffCall('GET', '/v1/admin/billing/preview?location=waunakee');
  assert.deepEqual([today.totals.chargeCount, today.totals.totalCents, today.totals.readyCount, today.totals.skippedCount], [1, 10000, 1, 1]);
  assert.match(today.lines.find((line: any) => line.action === 'charge').method.label, /^Visa ending \d{4}$/);
  assert.equal(today.lines.find((line: any) => line.action === 'settle').reasonText, 'GymDesk already collected this.');
  assert.equal(today.gymdeskPaymentsThrough.waunakee, '2027-01-01');
  const later = await staffCall('GET', '/v1/admin/billing/preview?location=waunakee&on=2027-01-05');
  assert.equal(later.totals.chargeCount, 1);
  await refuses(staffCall('GET', '/v1/admin/billing/preview?on=2026-12-01'), 'bad_date');
  assert.equal((await w.rows('select 1 from recurring_billing_items')).length + (await w.rows('select 1 from recurring_billing_runs')).length, 0);
  assert.equal((await w.run()).chargedCount, 1);
});

test('staff can charge a late bill, move a date, or close a bill, and each is logged', async () => {
  const late = await w.kid();
  await w.at('2027-01-10').run();
  const item = await w.item(late, '2027-01-01');
  assert.equal(item.reason, 'late');
  assert.equal((await staffCall('POST', `/v1/admin/billing/items/${item.id}/retry`, { confirm: true, expectedCents: 10000 })).status, 'charged');

  const family = await w.kid({ dueOn: '2027-01-10' });
  await w.deskPaid(family.family, '2027-01-10', 4000);
  const path = `/v1/admin/billing/schedules/${family.schedule}/decide`;
  await refuses(staffCall('POST', path, { action: 'waive' }), 'note_required');
  await refuses(staffCall('POST', path, { action: 'charge_now', expectedCents: 10000 }), 'confirm_required');
  assert.deepEqual(await staffCall('POST', path, { action: 'waive', note: 'Agreed with the family' }), { status: 'waived', nextBillOn: '2027-02-10' });
  assert.equal(await w.ledger(family, '2027-01-10'), 'waived');
  await refuses(staffCall('POST', path, { action: 'paid', note: 'again' }), 'not_due');
  assert.equal((await staffCall('POST', path, { action: 'move_to', on: '2027-02-15' })).nextBillOn, '2027-02-15');
  assert.equal(await w.nextBill(family), '2027-02-15');
  await refuses(staffCall('POST', path, { action: 'move_to', on: '2027-01-01' }), 'bad_date');
  const lead = { ...owner, role: 'staff', locationIds: ['waunakee'] };
  await refuses(staffCall('POST', path, { action: 'waive', note: 'x' }, lead), 'forbidden');
  const actions = (await w.rows('select action from audit_log order by at, id')).map(row => row.action);
  assert.deepEqual(actions, ['bill_charged_by_staff', 'bill_waive', 'bill_date_moved']);
});

test('the settings change only with a confirm, and never start in the past', async () => {
  await w.pool.query(`update recurring_billing_config set enabled = false, dry_run = true`);
  const path = '/v1/admin/billing/config';
  await refuses(staffCall('PATCH', path, { enabled: true, dryRun: false }), 'confirm_required');
  await refuses(staffCall('PATCH', path, { schools: [{ locationId: 'goninjaW', startOn: '2026-12-01' }] }), 'bad_date');
  await refuses(staffCall('PATCH', path, { retryDays: [7, 3] }), 'bad_config');
  const saved = await staffCall('PATCH', path, { maxDaysLate: 3, retryDays: [2, 5], schools: [{ locationId: 'goninjaW', startOn: '2027-02-01', dayCapCents: 500000 }] });
  assert.deepEqual([saved.config.enabled, saved.config.maxDaysLate, saved.config.retryDays], [false, 3, [2, 5]]);
  assert.equal((await w.one(`select billing_start_on::text as on from merchant_accounts where location_id = 'goninja_waunakee'`)).on, '2027-02-01');
  await refuses(staffCall('PATCH', path, { enabled: true }, { ...owner, role: 'staff', locationIds: ['waunakee'] }), 'forbidden');
});

const HOOK_KEY = 'test-signature';
const notice = async (type: string, trans: string, more: Record<string, unknown> = {}) => {
  const rawBody = JSON.stringify({ notificationId: `n-${type}-${trans}`, eventType: 'net.authorize.payment.' + type, payload: { entityName: 'transaction', id: trans, ...more } });
  return ((await handleAuthnetWebhook({
    method: 'POST', parts: ['v1', 'webhooks', 'authnet'], rawBody, signature: 'sha512=' + createHmac('sha512', HOOK_KEY).update(rawBody).digest('hex'),
    env: { AUTHORIZENET_WEBHOOK_SIGNATURE_KEY: HOOK_KEY }, pool: w.pool as any,
  }))!.body as any).effect;
};

test('a payment the bank took back is owed again, and is never charged by itself', async () => {
  const [stopped, returned, voided] = [await w.kid(), await w.kid({ bank: true }), await w.kid()];
  await w.run();
  const trans = async (kid: typeof stopped) => String((await w.item(kid, '2027-01-01')).gateway_transaction_id);
  assert.equal(await notice('fraud.declined', await trans(stopped)), 'staff_note');
  assert.equal(await notice('void.created', await trans(voided)), 'void_saved');
  // The daily check for returned payments saves it this way.
  const paid = await loadPaidPayment(w.pool as any, { transactionId: await trans(returned) });
  await withTx(w.pool as any, client => saveOutsideMoneyBack(client, paid!, { claimKey: 'return:1', type: 'return', transactionId: '70000000001', on: '2027-01-05', reason: 'Returned by the bank.' }));
  for (const kid of [stopped, returned]) {
    const item = await w.item(kid, '2027-01-01');
    assert.deepEqual([item.status, item.reason, item.needs_staff, await w.ledger(kid, '2027-01-01')], ['declined', 'payment_returned', true, 'failed']);
    await w.card(kid.family, 'waunakee', '8144444' + (kid === stopped ? 4 : 5));
  }
  assert.equal((await w.item(voided, '2027-01-01')).status, 'charged', 'somebody chose to void it');
  await w.through('2027-01-02', '2027-01-20');
  assert.equal(w.charges.length, 3, 'even with a new card');
  await refuses(staffCall('POST', `/v1/admin/billing/items/${(await w.item(returned, '2027-01-01')).id}/retry`, { confirm: true, expectedCents: 10050 }), 'not_chargeable');
});

test('an unclear charge is settled once, by a notice from Authorize.net or from the list of charges to check', async () => {
  const [late, looked, missed] = [await w.kid(), await w.kid({ bank: true }), await w.kid()];
  for (const kid of [late, looked, missed]) w.answers.set(kid.profile, ['decline', 'drop']);
  await w.through('2027-01-01', '2027-01-04');
  assert.equal((await w.item(late, '2027-01-01')).status, 'unconfirmed');
  const invoice = (kid: typeof late) => w.charges.filter(charge => charge.profile === kid.profile).at(-1)!.invoice;
  assert.equal(await notice('authcapture.created', '40077700001', { invoiceNumber: invoice(late), authAmount: 99, responseCode: 1 }), 'unmatched', 'a different amount');
  assert.equal(await notice('authcapture.created', '40077700002', { invoiceNumber: invoice(late), authAmount: 100, responseCode: 1 }), 'settled');

  await w.pool.query(`update recurring_billing_items set updated_at = now() - interval '10 minutes'`);
  const list = (await w.call(w.login(), 'GET', '/v1/billing/charges-to-check')).body.charges;
  assert.deepEqual(list.map((row: any) => row.invoiceNumber).sort(), [invoice(looked), invoice(missed)].sort(), 'the number Authorize.net has for the last try');
  const settle = (kid: typeof late, body: object) => w.call(w.login(), 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent(`recurring:${kid.schedule}:2027-01-01`), body);
  assert.equal((await settle(looked, { outcome: 'charged', transactionId: '40077700003' })).status, 200);
  assert.equal((await settle(missed, { outcome: 'not_charged' })).status, 200);
  for (const kid of [late, looked]) {
    assert.deepEqual([(await w.item(kid, '2027-01-01')).status, await w.ledger(kid, '2027-01-01'), await w.nextBill(kid)], ['charged', 'charged', '2027-02-01']);
  }
  const missedBill = await w.item(missed, '2027-01-01');
  assert.deepEqual([missedBill.status, missedBill.needs_staff, await w.ledger(missed, '2027-01-01')], ['declined', true, 'failed']);
  assert.deepEqual((await w.rows(`select status, count(*)::int as n from declined_card_rescues group by 1 order by 1`)).map(row => [row.status, row.n]), [['open', 1], ['paid', 2]]);
  assert.deepEqual((await w.rows(`select method, gateway_trans_id, paid_on::text as day from manual_payments order by 2`)).map(row => [row.method, row.gateway_trans_id]), [['card', '40077700002'], ['bank', '40077700003']]);
});

test('a notice that arrives while the run still waits settles the bill, whatever the run hears after', async () => {
  const plain = await w.kid();
  await w.run();
  const [answered, dropped] = [await w.kid(), await w.kid({ bank: true })];
  await w.pool.query(`insert into payment_receipt_settings (location_id, email_receipts) values ('waunakee', true) on conflict (location_id) do update set email_receipts = true`);
  const sent: any[] = [];
  const followUp = { env: { PAYMENT_RECEIPTS_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_FROM_LVLUP: 'LVLUP <desk@example.test>' }, emailSender: async (mail: any) => { sent.push(mail); return { id: 'x' }; } } as any;
  const heard: string[] = [];
  const attemptCharge = async (_env: unknown, body: any) => {
    const first = body.paymentProfileId === answered.profile;
    const transactionId = first ? '40077700011' : '40077700012';
    heard.push(await notice('authcapture.created', transactionId, { invoiceNumber: body.invoiceNumber, authAmount: body.amountCents / 100, responseCode: 1 }));
    if (!first) throw new CrmError(502, 'gateway_unreachable', 'Could not reach Authorize.net.');
    return { transactionId };
  };
  const run = await w.run({}, { followUp, attemptCharge: attemptCharge as any });
  await w.pool.query(`update payment_receipt_settings set email_receipts = false`);
  assert.deepEqual([heard, run.chargedCount, run.unconfirmedCount], [['settled', 'settled'], 2, 0]);
  assert.equal(sent.length, 2, 'each family gets one receipt');
  for (const kid of [answered, dropped]) {
    const item = await w.item(kid, '2027-01-01');
    assert.deepEqual([item.status, item.needs_staff, item.gateway_transaction_id, await w.ledger(kid, '2027-01-01'), await w.nextBill(kid)],
      ['charged', false, kid === answered ? '40077700011' : '40077700012', 'charged', '2027-02-01']);
  }
  // The payment has the same details as one the run saved itself, so it can be found and refunded.
  const saved = async (kid: typeof plain) => await w.one(
    `select amount_cents, fee_cents, kind, description, method, method_label, brand, last4, merchant_location_id, customer_profile_id, payment_profile_id, invoice_number is not null as has_invoice, period_on::text as period
       from manual_payments where membership_id = $1`, [kid.membership]);
  assert.deepEqual(await saved(answered), {
    ...await saved(plain), last4: answered.profile.slice(-4), customer_profile_id: '91' + answered.profile.slice(2), payment_profile_id: answered.profile,
    method_label: (await saved(plain)).method_label.replace(plain.profile.slice(-4), answered.profile.slice(-4)),
  });
  assert.equal((await w.one('select count(*)::int as n from manual_payments')).n, 3);
});

test('a family the CRM charged can book, a stale GymDesk date does not block, and a failed bill does', async () => {
  const kid = await w.kid();
  const failed = await w.kid();
  w.answers.set(failed.profile, ['decline', 'decline', 'decline']);
  const allowed = async (who: typeof kid, asOf: string) => (await getRegistrationEligibility(w.pool as any, who.member, { locationId: 'waunakee', asOf })).allowed;
  await w.through('2027-01-01', '2027-01-08');
  assert.equal(await allowed(kid, '2027-01-20'), true);
  assert.equal(await allowed(failed, '2027-01-20'), false);
  await w.deskPaid(failed.family, '2027-01-20', 10000);
  assert.equal(await allowed(failed, '2027-01-20'), true, 'paid at the desk since');

  // Not billed here yet. The last GymDesk load is older than the bill, so nobody knows.
  const other = await w.kid({ dueOn: '2027-01-10' });
  await w.gymdeskPaid(kid, '2027-01-09');
  assert.equal(await allowed(other, '2027-01-25'), true);
  await w.gymdeskPaid(kid, '2027-01-24');
  assert.equal(await allowed(other, '2027-01-25'), false);
});

test('a receipt goes out only where the school turned receipts on, and a failed email changes nothing', async () => {
  const kid = await w.kid();
  const sent: any[] = [];
  let broken = false;
  const followUp = { env: { PAYMENT_RECEIPTS_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', PAYMENT_DECLINE_NOTICES_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_FROM_LVLUP: 'LVLUP <desk@example.test>' }, emailSender: async (mail: any) => { if (broken) throw new Error('mail is down'); sent.push(mail); return { id: 'x' }; } } as any;
  await w.run({}, { followUp });
  assert.equal(sent.length, 0);
  await w.pool.query(`insert into payment_receipt_settings (location_id, email_receipts) values ('waunakee', true) on conflict (location_id) do update set email_receipts = true`);
  await w.at('2027-02-01').run({}, { followUp });
  assert.equal(sent.length, 1);
  for (const part of ['Visa', kid.profile.slice(-4), '100.00']) assert.ok(JSON.stringify(sent[0]).includes(part), JSON.stringify(sent[0]).slice(0, 400));
  broken = true;
  assert.equal((await w.at('2027-03-01').run({}, { followUp })).chargedCount, 1);
  // Nobody is told about a declined card until the owner turns those messages on.
  broken = false;
  w.answers.set(kid.profile, ['decline']);
  await w.at('2027-04-01').run({}, { followUp });
  assert.equal(sent.length, 1);
  await w.pool.query(`update payment_receipt_settings set email_receipts = false`);
});

test('card rescue: a school can queue one more try, or mark the bill paid', async () => {
  const [a, b] = [await w.kid(), await w.kid()];
  for (const kid of [a, b]) w.answers.set(kid.profile, ['decline', 'decline', 'decline']);
  await w.through('2027-01-01', '2027-01-08');
  const lead = w.login({ role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], platformRole: 'school_lead' });
  const other = w.login({ role: 'staff', email: 'east@example.test', locationIds: ['eastmad'], platformRole: 'school_lead' });
  const rescue = async (kid: typeof a) => (await w.one('select id::text as id from declined_card_rescues where recurring_item_id = (select id from recurring_billing_items where schedule_id = $1)', [kid.schedule])).id;
  assert.equal((await w.call(other, 'POST', `/v1/billing/card-rescue/${await rescue(a)}/retry`, {})).status, 404);
  const queued = await w.call(lead, 'POST', `/v1/billing/card-rescue/${await rescue(a)}/retry`, {});
  assert.deepEqual([queued.status, queued.body.queued, queued.body.charged], [200, true, false]);
  assert.equal(w.charges.length, 6);
  // The button uses today's real date.
  await w.pool.query(`update recurring_billing_items set retry_on = '2027-01-09' where schedule_id = $1`, [a.schedule]);
  // No payment is saved for it, so somebody took cash or a check: only an owner can say so.
  const refused = await w.call(lead, 'POST', `/v1/billing/card-rescue/${await rescue(b)}/resolve`, { paid: true });
  assert.deepEqual([refused.status, refused.body.error.code], [403, 'owner_only_cash']);
  const boss = w.login({ role: 'admin', email: 'owner@example.test', locationIds: [], platformRole: 'owner' });
  const paid = await w.call(boss, 'POST', `/v1/billing/card-rescue/${await rescue(b)}/resolve`, { paid: true });
  assert.equal(paid.status, 200);
  assert.deepEqual([(await w.item(b, '2027-01-01')).status, await w.ledger(b, '2027-01-01')], ['settled', 'settled']);
  await w.at('2027-01-09').run();
  assert.deepEqual(w.charges.slice(6).map(charge => charge.profile), [a.profile]);
});
