/**
 * The Billing run page, Failed payments, Card rescue, the Today count, and a member's price,
 * on a real database with a fake card network. Invented people only.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleBillingActions } from '../src/billing-actions.ts';
import { upcomingBill } from '../src/billing-price.ts';
import { deskMemberProfile, deskToday } from '../src/desk-live.ts';
import { handleCardRescue } from '../src/card-rescue.ts';
import { handleDailyRecurringBilling } from '../src/daily-recurring-billing.ts';
import { handleFailedPayments, listFailedPayments } from '../src/failed-payments.ts';
import { assertRouteAccess, presetAccess } from '../src/staff-access.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_billing_screen_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate billing_dunning, scheduled_payment_overrides');
});

const person = (over: Record<string, unknown>) => ({ role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: true, platformRole: 'school_lead', exp: 9e9, ...over }) as any;
const owner = person({ role: 'admin', email: 'owner@example.test', locationIds: [], platformRole: 'owner' });
const lead = person({});
const manager = person({ email: 'manager@example.test', access: presetAccess('manager') });
const desk = person({ email: 'desk@example.test', canFinance: false, platformRole: 'front_desk', access: presetAccess('front_desk') });
const coach = person({ email: 'coach@example.test', canFinance: false, platformRole: 'coach', access: presetAccess('instructor') });

const call = async (method: string, path: string, body: Record<string, unknown> = {}, actor: any = owner, env: Record<string, string> = {}) => {
  const url = new URL('http://x' + path);
  const parts = url.pathname.split('/').filter(Boolean);
  assertRouteAccess(method, parts, actor);
  const ctx = { method, parts, search: url.searchParams, actor, body, pool: w.pool as any, env: { ...ENV, ...env } as any, deps: w.deps(), now: w.deps().now };
  const handler = parts[3] === 'runs' || parts[3] === 'run' ? handleDailyRecurringBilling : parts[2] === 'failed-payments' ? handleFailedPayments : handleBillingActions;
  return (await handler(ctx as any)).body as any;
};
const refuses = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (err: any) => err.code === code || assert.fail(`${err.code}: ${err.message}`));
const CONFIG = '/v1/admin/billing/config';
const names = (lines: any[]) => lines.map(line => line.memberNames).sort();
const saved = async () => w.one(`select enabled, dry_run, retry_days from recurring_billing_config`);

test('a manager with revenue access can read their own school, and only an owner can act', async () => {
  await w.kid({ name: 'Mine' });
  await w.kid({ name: 'Theirs', location: 'eastmad' });
  for (const actor of [lead, manager]) {
    const view = await call('GET', CONFIG, {}, actor);
    assert.deepEqual([view.canAct, view.canChangeAll, view.schools.map((row: any) => row.locationId)], [false, false, ['waunakee']]);
    assert.deepEqual(names((await call('GET', '/v1/admin/billing/preview', {}, actor)).lines), ['Mine Sample']);
    await refuses(call('GET', '/v1/admin/billing/preview?location=eastmad', {}, actor), 'not_found');
    await refuses(call('GET', '/v1/admin/billing/first-run?location=eastmad&startOn=2027-01-05', {}, actor), 'not_found');
    await refuses(call('GET', '/v1/admin/billing/first-run', {}, actor), 'forbidden');
    await refuses(call('PATCH', CONFIG, { enabled: false }, actor), 'forbidden');
    await refuses(call('POST', '/v1/admin/billing/run', { dryRun: false, confirm: true, locationId: 'waunakee', expectedCount: 1, expectedCents: 10000 }, actor), 'forbidden');
  }
  for (const actor of [desk, coach]) await assert.rejects(call('GET', CONFIG, {}, actor), (err: any) => err.status === 403);
  // Revenue access opens daily billing and nothing else under admin.
  assert.throws(() => assertRouteAccess('PATCH', ['v1', 'admin', 'billing', 'waunakee'], manager), (err: any) => err.status === 403);
  assert.throws(() => assertRouteAccess('GET', ['v1', 'admin', 'staff'], manager), (err: any) => err.status === 403);
  // An owner of one school cannot flip the switch for the others.
  const one = person({ role: 'admin', platformRole: 'owner', access: presetAccess('owner') });
  await refuses(call('PATCH', CONFIG, { enabled: false }, one), 'forbidden');
  await refuses(call('PATCH', CONFIG, { schools: [{ locationId: 'eastmad', on: false }] }, one), 'not_found');
});

test('a day ahead shows only what falls on that day, and earlier bills do not use up its limit', async () => {
  await w.kid({ name: 'Early', dueOn: '2027-01-03' });
  await w.kid({ name: 'Later', dueOn: '2027-01-10' });
  await w.pool.query(`update merchant_accounts set billing_day_cap_cents = 15000`);
  const next = await call('GET', '/v1/admin/billing/preview?location=waunakee&on=2027-01-02');
  assert.deepEqual([next.nextRun.on, next.lines.length], ['2027-01-02', 0]);
  const ahead = await call('GET', '/v1/admin/billing/preview?location=waunakee&on=2027-01-10');
  assert.deepEqual([names(ahead.lines), ahead.totals.chargeCount], [['Later Sample'], 1]);
  await refuses(call('GET', '/v1/admin/billing/preview?on=2027-03-03'), 'bad_date');
  assert.equal((await call('GET', '/v1/admin/billing/preview?on=2027-03-02')).on, '2027-03-02');
  assert.deepEqual([w.charges.length, (await w.rows('select 1 from recurring_billing_runs')).length, (await w.rows('select 1 from recurring_billing_items')).length], [0, 0, 0]);
});

test('turning a school on needs the total of its first run, and that run charges exactly it', async () => {
  await w.pool.query(`update merchant_accounts set pass_through = true where location_id = 'verona'`);
  const kid = await w.kid({ location: 'verona', dueOn: '2027-01-05' });
  await w.kid({ location: 'verona', dueOn: '2027-01-20', name: 'Later' });
  await w.kid({ location: 'verona', dueOn: '2027-01-03', name: 'GymDesk' });
  const look = await call('GET', '/v1/admin/billing/first-run?location=verona&startOn=2027-01-05');
  assert.deepEqual([look.chargeCount, look.totalCents, look.feeCents, look.schools[0].on, look.schools[0].gymdeskOld], [1, 10300, 300, '2027-01-05', true]);
  assert.doesNotMatch(JSON.stringify(look), /customerProfileId|paymentProfileId/);
  const on = (over: Record<string, unknown>) => call('PATCH', CONFIG, { schools: [{ locationId: 'verona', on: true, startOn: '2027-01-05' }], confirm: true, expectedCount: 1, expectedCents: 10300, ...over });
  await refuses(on({ confirm: false }), 'confirm_required');
  await refuses(on({ expectedCents: undefined }), 'confirm_required');
  await refuses(on({ expectedCents: 10000 }), 'preview_changed');
  await refuses(on({ expectedCount: 2 }), 'preview_changed');
  const isOn = async () => (await w.one(`select tuition_billing_on as on from merchant_accounts where location_id = 'verona'`)).on;
  assert.equal(await isOn(), false);
  await w.pool.query(`update merchant_accounts set billing_paused = true where location_id = 'verona'`);
  await refuses(on({}), 'school_paused');
  await w.pool.query(`update merchant_accounts set billing_paused = false, environment = 'sandbox' where location_id = 'verona'`);
  await refuses(on({}), 'school_environment_mismatch');
  await w.pool.query(`update merchant_accounts set environment = 'live' where location_id = 'verona'`);
  assert.equal((await on({})).schools.find((row: any) => row.locationId === 'verona').on, true);
  assert.equal(w.charges.length, 0, 'turning on charges nobody');
  await w.startOn('verona', '2027-01-05');
  await w.at('2027-01-05').run();
  assert.deepEqual(w.charges.map(row => [row.profile, row.cents]), [[kid.profile, 10300]]);
  // Moving the start date of a school that is on starts a new first run.
  await refuses(call('PATCH', CONFIG, { schools: [{ locationId: 'verona', startOn: '2027-01-06' }], confirm: true }), 'confirm_required');
  // Off never needs a total.
  await call('PATCH', CONFIG, { schools: [{ locationId: 'verona', on: false }] });
  assert.equal(await isOn(), false);
});

test('the main switch needs the total for every school that is on', async () => {
  await w.pool.query(`update recurring_billing_config set enabled = false, dry_run = true`);
  await w.kid();
  await w.kid({ location: 'eastmad', cents: 5000 });
  await w.kid({ location: 'deforest' });
  const look = await call('GET', '/v1/admin/billing/first-run');
  assert.deepEqual([look.chargeCount, look.totalCents, look.schools.map((row: any) => row.locationId)], [2, 15000, ['waunakee', 'eastmad']]);
  await refuses(call('PATCH', CONFIG, { enabled: true, dryRun: false, confirm: true, expectedCount: 1, expectedCents: 10000 }), 'preview_changed');
  await w.kid({ cents: 100 });
  await refuses(call('PATCH', CONFIG, { enabled: true, dryRun: false, confirm: true, expectedCount: 2, expectedCents: 15000 }), 'preview_changed');
  assert.equal((await saved()).enabled, false);
  const view = await call('PATCH', CONFIG, { enabled: true, dryRun: false, confirm: true, expectedCount: 3, expectedCents: 15100 });
  assert.deepEqual([view.config.enabled, view.chargingOn, w.charges.length], [true, true, 0]);
  assert.equal((await w.at('2027-01-02').run()).chargedCents, 15100);
});

test('saving retry days from an old page does not turn billing back on', async () => {
  await call('PATCH', CONFIG, { enabled: false });
  await call('PATCH', CONFIG, { retryDays: [2, 6], maxDaysLate: 4 });
  assert.deepEqual(await saved(), { enabled: false, dry_run: false, retry_days: '2,6' });
  assert.equal((await call('GET', CONFIG)).chargingOn, false);
  assert.equal((await call('GET', CONFIG, {}, owner, { BILLING_CHARGES_ENABLED: '0' })).chargingOn, false);
});

test('needs attention offers a charge only when it would really go through', async () => {
  const [late, bare] = [await w.kid({ name: 'Late' }), await w.kid({ name: 'Bare', card: false })];
  await w.at('2027-01-10').run();
  const list = await call('GET', '/v1/admin/billing/attention');
  const row = (kid: Kid) => [...list.items, ...list.waiting].find(item => item.scheduleId === kid.schedule);
  assert.deepEqual([row(late).chargeNow.totalCents, row(late).chargeNow.tuitionCents], [10000, 10000]);
  assert.match(row(late).chargeNow.methodLabel, /^Visa ending/);
  assert.equal(row(bare).chargeNow, null);
  await call('PATCH', CONFIG, { enabled: false });
  assert.ok((await call('GET', '/v1/admin/billing/attention')).items.every((item: any) => item.chargeNow === null));
});

test('a past run says what happened in plain words', async () => {
  await w.kid({ cash: true });
  const kid = await w.kid();
  w.answers.set(kid.profile, ['login']);
  await w.run();
  const [run] = (await call('GET', '/v1/admin/billing/runs')).runs;
  assert.match(run.errorText, /refused the login/);
  const { lines } = await call('GET', '/v1/admin/billing/runs/' + run.id);
  assert.ok(lines.some((line: any) => line.reasonText === 'Pays by cash or check. An owner records it.'));
  assert.ok(lines.every((line: any) => !/^[a-z_]+$/.test(line.reasonText || '')));
});

const FAILED = '/v1/billing/failed-payments';

test('failed payments are the daily run bills, and trying again waits for the morning run', async () => {
  const [kid, unclear, other, bare] = [await w.kid({ name: 'Declined' }), await w.kid({ name: 'Unclear' }), await w.kid({ location: 'eastmad' }), await w.kid({ name: 'Bare', card: false })];
  w.answers.set(kid.profile, ['decline', 'decline', 'decline', 'approve']);
  w.answers.set(unclear.profile, ['drop']);
  w.answers.set(other.profile, ['decline']);
  await w.kid({ cash: true, name: 'Cash' });
  await w.run();
  const first = await call('GET', FAILED, {}, desk);
  assert.deepEqual(first.payments.map((row: any) => [row.memberName, row.kind, row.nextText, row.canRetry]), [['Declined Sample', 'bill', 'Next try Jan 4', false], ['Bare Sample', 'waiting', 'Waiting for a decision', false]]);
  assert.deepEqual([first.unclearCount, first.families], [1, 3]);
  await w.through('2027-01-02', '2027-01-08');
  const item = String((await w.item(kid, '2027-01-01')).id);
  const failed = (await call('GET', FAILED, {}, desk)).payments.find((row: any) => row.id === item);
  assert.deepEqual([failed.canRetry, failed.nextText, failed.attempt], [true, 'Not tried again by itself', 3]);
  const before = w.charges.length;
  const said = await call('POST', `${FAILED}/${item}/retry`, {}, desk);
  assert.match(said.message, /morning billing run on Jan 9/);
  assert.equal(w.charges.length, before, 'the button charges nobody');
  await w.at('2027-01-09').run();
  await w.at('2027-01-10').run();
  assert.deepEqual([w.charges.length, (await w.item(kid, '2027-01-01')).status], [before + 1, 'charged']);
  await refuses(call('POST', `${FAILED}/${item}/retry`, {}, desk), 'not_retryable');
  await refuses(call('POST', `${FAILED}/${(await w.item(other, '2027-01-01')).id}/retry`, {}, desk), 'not_found');
  await refuses(call('POST', `${FAILED}/${(await w.item(unclear, '2027-01-01')).id}/retry`, {}, desk), 'not_retryable');
  await assert.rejects(call('GET', FAILED, {}, coach), (err: any) => err.status === 403);
  assert.ok((await w.one(`select 1 as ok from audit_log where action = 'bill_retry_queued' and actor_email = 'desk@example.test'`)).ok);
});

test('an owner charges a declined bill now from Payments to fix. It leaves the list and the scheduled retry does not charge it again', async () => {
  // The card fee is passed on here, so the offer has to say it.
  await w.pool.query(`update merchant_accounts set pass_through = true`);
  const [kid, other] = [await w.kid({ name: 'Declined' }), await w.kid({ name: 'Also' })];
  w.answers.set(kid.profile, ['decline']);
  w.answers.set(other.profile, ['decline', 'decline']);
  await w.run();
  const item = String((await w.item(kid, '2027-01-01')).id);
  const mine = (await call('GET', FAILED)).payments.find((row: any) => row.id === item);
  // A retry is scheduled, so there is nothing to queue. The charge is offered anyway, to the owner alone.
  assert.deepEqual([mine.canRetry, mine.nextText, mine.chargeNow], [false, 'Next try Jan 4', { totalCents: 10300, tuitionCents: 10000, creditCents: 0, feeCents: 300, methodLabel: mine.chargeNow.methodLabel }]);
  assert.match(mine.chargeNow.methodLabel, /Visa/);
  for (const actor of [desk, lead, manager]) {
    const seen = (await call('GET', FAILED, {}, actor)).payments.find((row: any) => row.id === item);
    assert.ok(seen && !('chargeNow' in seen) && !('gymdeskShows' in seen), `${actor.email} is not offered the charge`);
    await assert.rejects(call('POST', `/v1/admin/billing/items/${item}/retry`, { action: 'charge_now', confirm: true, expectedCents: 10300, expectedMethod: mine.chargeNow.methodLabel }, actor), (err: any) => err.status === 403);
  }
  const before = w.charges.length;
  const sent = { action: 'charge_now', confirm: true, expectedCents: mine.chargeNow.totalCents, expectedMethod: mine.chargeNow.methodLabel };
  // The guards of the route still hold from this page.
  await refuses(call('POST', `/v1/admin/billing/items/${item}/retry`, { ...sent, confirm: false }), 'confirm_required');
  await refuses(call('POST', `/v1/admin/billing/items/${item}/retry`, { ...sent, expectedCents: 10000 }), 'preview_changed');
  await refuses(call('POST', `/v1/admin/billing/items/${item}/retry`, { ...sent, expectedMethod: 'Some other card' }), 'method_changed');
  assert.equal(w.charges.length, before);
  const said = await call('POST', `/v1/admin/billing/items/${item}/retry`, sent);
  assert.deepEqual([said.status, said.totalCents, w.charges.length], ['charged', 10300, before + 1]);
  const after = await call('GET', FAILED);
  assert.deepEqual(after.payments.map((row: any) => row.memberName), ['Also Sample'], 'the charged bill left the list');
  // A second press, from a page that was not loaded again, takes nothing.
  await refuses(call('POST', `/v1/admin/billing/items/${item}/retry`, sent), 'not_chargeable');
  assert.equal(w.charges.length, before + 1);
  // The retry that was scheduled for Jan 4, and every run after it, leaves the paid bill alone.
  await w.through('2027-01-02', '2027-01-12');
  assert.deepEqual(w.charges.filter(charge => charge.profile === kid.profile).map(charge => charge.at), ['2027-01-01', '2027-01-01']);
  assert.deepEqual([(await w.item(kid, '2027-01-01')).status, (await w.rows(`select 1 from recurring_billing_items where schedule_id = $1 and bill_date = '2027-01-01'`, [kid.schedule])).length], ['charged', 1]);
});

test('while automatic billing is off, Payments to fix offers no charge', async () => {
  const kid = await w.kid();
  w.answers.set(kid.profile, ['decline']);
  await w.run();
  await w.pool.query(`update recurring_billing_config set enabled = false`);
  const [row] = (await call('GET', FAILED)).payments;
  assert.ok(row && !('chargeNow' in row));
});

test('while billing is off, trying again says so', async () => {
  const kid = await w.kid();
  w.answers.set(kid.profile, ['decline', 'decline', 'decline']);
  await w.through('2027-01-01', '2027-01-08');
  await w.pool.query(`update merchant_accounts set tuition_billing_on = false`);
  const said = await call('POST', `${FAILED}/${(await w.item(kid, '2027-01-01')).id}/retry`, {}, desk);
  assert.deepEqual([said.billingEnabled, said.queued], [false, true]);
  assert.match(said.message, /off at this school, so this will not be tried/);
});

test('a failed payment from before the daily run can be closed, and is never said to be tried again', async () => {
  const kid = await w.kid({ dueOn: '2027-02-01' });
  const add = (location: string, invoice: string) => w.one(
    `insert into billing_dunning (membership_id, member_id, location_id, invoice_number, attempt, first_failed_on, last_attempt_on, next_retry_on, status, membership_status, amount_cents)
     values ($1, $2, $3, $4, 1, '2026-12-20', '2026-12-20', '2026-12-23', 'open', 'active', 9900) returning id::text as id`, [kid.membership, kid.member, location, invoice]);
  const [mine, theirs] = [await add('waunakee', 'OLD-1'), await add('eastmad', 'OLD-2')];
  const list = await call('GET', FAILED, {}, desk);
  assert.deepEqual(list.payments.map((row: any) => [row.id, row.kind, row.nextText, row.canRetry]), [[mine.id, 'old', 'Not tried again by itself', false]]);
  await refuses(call('POST', `${FAILED}/${mine.id}/retry`, {}, desk), 'not_found');
  await refuses(call('POST', `${FAILED}/${theirs.id}/resolve`, {}, lead), 'not_found');
  // Closing one is for a school lead or an owner. The front desk sees it, and adds a note.
  assert.equal(list.mayClose, false);
  await refuses(call('POST', `${FAILED}/${mine.id}/resolve`, {}, desk), 'forbidden');
  assert.equal((await call('GET', FAILED, {}, lead)).mayClose, true);
  assert.equal((await call('POST', `${FAILED}/${mine.id}/resolve`, {}, lead)).resolved, true);
  assert.equal((await w.one(`select actor_email as who from audit_log where action = 'declined_payment_closed' and entity_id = $1`, [mine.id])).who, 'lead@example.test');
  await refuses(call('POST', `${FAILED}/${mine.id}/resolve`, {}, lead), 'already_closed');
});

const rescue = async (method: string, tail: string, actor: any, body: Record<string, unknown> = {}) => (await handleCardRescue({
  method, parts: ['v1', 'billing', 'card-rescue', ...tail.split('/').filter(Boolean)], search: new URLSearchParams(), actor, body, pool: w.pool as any, env: ENV as any, now: w.deps().now,
})).body as any;

test('card rescue shows its own schools and says only what will happen', async () => {
  const [a, b] = [await w.kid(), await w.kid({ location: 'eastmad' })];
  for (const kid of [a, b]) w.answers.set(kid.profile, ['decline']);
  await w.run();
  const list = await rescue('GET', '', lead);
  assert.deepEqual([list.cases.length, list.canSend, list.schools.map((row: any) => row.id)], [1, false, ['waunakee']]);
  assert.equal(list.cases[0].retryLabel, 'Next try Jan 4');
  for (const paid of [true, false]) await refuses(rescue('POST', `${list.cases[0].id}/resolve`, desk, { paid }), 'forbidden');
  assert.equal((await rescue('GET', '', lead)).cases.length, 1);
  assert.equal((await rescue('GET', '', person({ locationIds: [] }))).cases.length, 0, 'a login with no school sees nobody');
  assert.equal((await rescue('GET', '', owner)).cases.length, 2);
  await w.pool.query(`update merchant_accounts set tuition_billing_on = false`);
  assert.match((await rescue('GET', '', lead)).cases[0].retryLabel, /billing is off/);
  await w.pool.query(`update declined_card_rescues set recurring_item_id = null, status = 'card_updated', card_updated_at = now()`);
  const old = (await rescue('GET', '', lead)).cases[0];
  assert.deepEqual([old.retryLabel, old.canRetry], ['Not tried again by itself', false]);
  await refuses(rescue('POST', `${old.id}/retry`, lead), 'not_retryable');
});

test('the Today count has failed, unclear, and undecided families once each, and no amounts', async () => {
  const today = async (actor: any, location = '') => ((await deskToday(w.pool as any, actor, new URLSearchParams('locationId=' + location))).body as any).failedPayments;
  const count = async (locations = ['waunakee']) => (await listFailedPayments(w.pool as any, {}, locations, w.deps().now!)).families;
  assert.equal(await count(), 0);
  const declined = await w.kid();
  await w.kid({ family: declined.family, card: false });
  const [unclear] = [await w.kid(), await w.kid({ card: false })];
  await w.kid({ location: 'eastmad', card: false });
  await w.kid({ cash: true });
  w.answers.set(declined.profile, ['decline', 'decline']);
  w.answers.set(unclear.profile, ['drop']);
  await w.run();
  assert.equal(await count(), 3, 'one family with two problems counts once');
  assert.equal(await count(['waunakee', 'eastmad']), 4);
  const old = await w.kid({ dueOn: '2027-03-01', card: false });
  await w.card(old.family, 'waunakee', '81999991', { expYear: 2026 });
  await w.card(declined.family, 'waunakee', '81999992', { expYear: 2026 });
  const list = await listFailedPayments(w.pool as any, {}, ['waunakee'], w.deps().now!);
  assert.deepEqual([list.families, list.expired.map(row => row.familyId)], [4, [old.family]]);
  // Only one card was really tried and refused. One charge has no answer, one family has no card, and one has only an expired card.
  assert.deepEqual([list.declinedFamilies, list.expiredFamilies], [1, 1]);
  await w.card(old.family, 'waunakee', '81999993');
  assert.equal(await count(), 3, 'a newer card is on file');
  // The Today page uses the real clock, so only who sees a number is checked here.
  assert.equal(typeof await today(desk), 'number');
  assert.equal(await today(coach), undefined);
  const body = async (actor: any) => (await deskToday(w.pool as any, actor, new URLSearchParams('locationId='))).body as any;
  assert.deepEqual([typeof (await body(desk)).failedDeclined, typeof (await body(desk)).failedExpired, (await body(coach)).failedDeclined], ['number', 'number', undefined]);
});

test('a bill that was never tried is not counted as a payment that did not go through', async () => {
  const kid = await w.kid();
  await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'pending' });
  await w.run();
  const list = await listFailedPayments(w.pool as any, {}, ['waunakee'], w.deps().now!);
  assert.deepEqual([w.charges.length, list.families, list.declinedFamilies, list.expiredFamilies], [0, 1, 0, 0]);
});

const price = (kid: Kid, body: Record<string, unknown>, actor: any = lead) => call('POST', `/v1/admin/billing/schedules/${kid.schedule}/price`, { confirm: true, reason: 'Agreed at the desk', ...body }, actor);

test('a new price on a profile is what the next run charges', async () => {
  const kid = await w.kid({ dueOn: '2027-01-05' });
  await w.pool.query(`update imported_billing_schedules set discount_bps = 1000, rate_2027_cents = 12000, rate_source = 'sheet', rate_effective_on = '2027-01-01' where id = $1`, [kid.schedule]);
  const upcoming = async (actor: any) => ((await deskMemberProfile(w.pool as any, actor, kid.member)).body as any).upcoming;
  assert.deepEqual([(await upcoming(lead)).amountCents, (await upcoming(lead)).nextBillOn, (await upcoming(lead)).canChangePrice, (await upcoming(lead)).gymdeskCollects], [10800, '2027-01-05', true, false]);
  assert.equal((await upcoming(desk)).canChangePrice, false);
  await refuses(price(kid, { amountCents: 9000, expectedCents: 10000 }), 'changed');
  await refuses(price(kid, { amountCents: 9000, expectedCents: 10800, confirm: false }), 'confirm_required');
  await refuses(price(kid, { amountCents: 9000, expectedCents: 10800, reason: ' ' }), 'note_required');
  for (const amountCents of [0, -5, 10.5, 600000, 'x']) await refuses(price(kid, { amountCents, expectedCents: 10800 }), 'bad_amount');
  await assert.rejects(price(kid, { amountCents: 9000, expectedCents: 10800 }, desk), (err: any) => err.status === 403);
  await refuses(price(kid, { amountCents: 9000, expectedCents: 10800 }, person({ locationIds: ['eastmad'] })), 'not_found');
  assert.equal((await upcoming(lead)).amountCents, 10800, 'nothing changed yet');
  assert.deepEqual(await price(kid, { amountCents: 9000, expectedCents: 10800 }), { amountCents: 9000, nextBillOn: '2027-01-05', later: null, gymdeskCollects: false, charged: false });
  assert.equal((await upcoming(lead)).amountCents, 9000);
  const log = await w.one(`select actor_email, detail from audit_log where action = 'billing_price_changed'`);
  assert.deepEqual([log.actor_email, log.detail.before.cents, log.detail.after.cents, log.detail.reason], ['lead@example.test', 10800, 9000, 'Agreed at the desk']);
  await w.through('2027-01-02', '2027-01-05');
  assert.deepEqual(w.charges.map(row => row.cents), [9000]);
});

test('a price is not offered where it would not be the one billed', async () => {
  const kid = await w.kid({ dueOn: '2027-01-05' });
  await w.pool.query(`insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, gymdesk_next_bill_on)
    values ('waunakee', 'gd-twin', $1, 'Standard', 10000, 'monthly', 'active', '2027-01-05')`, [kid.membership]);
  const upcoming = async (who: Kid) => ((await deskMemberProfile(w.pool as any, owner, who.member)).body as any).upcoming;
  assert.deepEqual([(await upcoming(kid)).scheduleId, (await upcoming(kid)).noBill], [undefined, 'two_schedules']);
  await refuses(price(kid, { amountCents: 9000, expectedCents: 10000 }), 'two_schedules');
  const gone = await w.kid();
  await w.pool.query(`update imported_billing_schedules set schedule_status = 'cancelled' where id = $1`, [gone.schedule]);
  await refuses(price(gone, { amountCents: 9000, expectedCents: 10000 }), 'not_active');
  assert.equal((await upcoming(gone)).noBill, 'none');
  const broken = { query: async () => { throw new Error('no answer'); } } as any;
  assert.deepEqual(await upcomingBill(broken, owner, gone.membership), { noBill: 'unavailable' }, 'a failed read is not "no billing"');
  const notYet = await w.kid({ location: 'verona', dueOn: '2027-01-05' });
  assert.equal((await price(notYet, { amountCents: 9000, expectedCents: 10000 }, owner)).gymdeskCollects, true);
  const once = await w.kid({ dueOn: '2027-01-07' });
  await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, skip, created_by) values ($1, '2027-01-07', 10000, 4000, false, 'x@example.test')`, [once.membership]);
  assert.deepEqual((await upcoming(once)).onlyNext, { skip: false, amountCents: 4000, dueOn: null });
});

const decide = (kid: Kid, body: Record<string, unknown>) => call('POST', `/v1/admin/billing/schedules/${kid.schedule}/decide`, body);

test('moving a bill moves the billing day, and the month after is billed on the new day', async () => {
  const kid = await w.kid({ dueOn: '2027-01-05', anchor: 5 });
  await refuses(decide(kid, { action: 'move_to', on: '2027-01-25', dueOn: '2027-01-04' }), 'other_bill');
  assert.deepEqual(await decide(kid, { action: 'move_to', on: '2027-01-25', dueOn: '2027-01-05' }), { status: 'moved', nextBillOn: '2027-01-25', thenOn: '2027-02-25' });
  await w.through('2027-01-02', '2027-03-01');
  assert.deepEqual(w.charges.map(row => row.at), ['2027-01-25', '2027-02-25']);
});

test('a bill that is closed while somebody moves it is not moved, and neither is the one after it', async () => {
  const kid = await w.kid({ dueOn: '2027-01-05', anchor: 5 });
  // The payment has the line, and is a moment away from being saved.
  const paying = await w.pool.connect();
  await paying.query('begin');
  await paying.query(`update imported_billing_schedules set crm_next_bill_on = '2027-02-05', crm_date_owned = true where id = $1`, [kid.schedule]);
  const move = decide(kid, { action: 'move_to', on: '2027-01-25', dueOn: '2027-01-05' }).then(body => body, err => err);
  for (let i = 0; i < 100; i += 1) {
    if (Number((await w.one(`select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).count)) break;
    await new Promise(done => setTimeout(done, 20));
  }
  await paying.query('commit');
  paying.release();
  assert.equal((await move).code, 'other_bill');
  assert.equal((await w.one(`select crm_next_bill_on::text as on from imported_billing_schedules where id = $1`, [kid.schedule])).on, '2027-02-05');
});

/** Runs something right after the first card is charged. */
const afterFirst = (then: () => Promise<unknown>) => {
  const charge = w.deps().attemptCharge as any;
  let done = false;
  return { attemptCharge: (async (env: unknown, body: unknown) => {
    const answer = await charge(env, body);
    if (!done) { done = true; await then(); }
    return answer;
  }) as any };
};

test('turning billing off stops a run that is going, even inside one family', async () => {
  for (const change of [{ enabled: false }, { schools: [{ locationId: 'waunakee', on: false }] }]) {
    await w.reset();
    const first = await w.kid();
    await w.kid({ family: first.family });
    for (let i = 0; i < 3; i += 1) await w.kid();
    const run = await w.run({}, afterFirst(() => call('PATCH', CONFIG, change)));
    assert.equal(w.charges.length, 1, JSON.stringify(change));
    assert.equal(run.chargedCount, 1);
    const [past] = (await call('GET', '/v1/admin/billing/runs')).runs;
    assert.match(past.errorText, /turned off during this run/);
    assert.equal((await w.rows(`select 1 from recurring_billing_items`)).length, 1, 'the others are not claimed');
    assert.equal(run.leftoverCount, 4);
    await w.pool.query(`update recurring_billing_config set enabled = true, dry_run = false`);
    await w.pool.query(`update merchant_accounts set tuition_billing_on = true where location_id = 'waunakee'`);
    await w.at('2027-01-02').run();
    assert.equal(w.charges.length, 5, 'the next run collects the rest once');
  }
});

test('a price saved while the run is on the same family is never charged at the old amount', async () => {
  const kids = [await w.kid()];
  kids.push(await w.kid({ family: kids[0].family }));
  const run = await w.run({}, afterFirst(async () => {
    const other = (await w.rows(`select schedule_id::text as id from recurring_billing_items`))[0].id === kids[0].schedule ? kids[1] : kids[0];
    await price(other, { amountCents: 5000, expectedCents: 10000 });
  }));
  assert.deepEqual([run.chargedCents, run.leftoverCount, run.lines.find(line => line.status === 'leftover')?.reason], [10000, 1, 'price_changed']);
  await w.at('2027-01-02').run();
  assert.deepEqual(w.charges.map(row => row.cents), [10000, 5000]);
});

test('a payment staff moved is in the preview for the day it is billed', async () => {
  const kid = await w.kid({ dueOn: '2027-01-05' });
  await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_due_on, skip, created_by) values ($1, '2027-01-05', 10000, '2027-01-12', false, 'x@example.test')`, [kid.membership]);
  const look = async (on: string) => (await call('GET', '/v1/admin/billing/preview?location=waunakee&on=' + on));
  assert.deepEqual((await look('2027-01-05')).lines.map((line: any) => line.reason), ['moved_by_staff']);
  assert.equal((await look('2027-01-08')).lines.length, 0);
  const day = await look('2027-01-12');
  assert.deepEqual([day.totals.chargeCount, day.totals.totalCents, day.lines[0].dueOn, day.lines[0].billOn], [1, 10000, '2027-01-05', '2027-01-12']);
  await w.through('2027-01-02', '2027-01-12');
  assert.deepEqual(w.charges.map(row => row.at), ['2027-01-12']);
});

test('another try is offered only when the next run would make one, on both pages', async () => {
  const [good, gone, held, bare] = [await w.kid({ name: 'Good' }), await w.kid({ name: 'Gone' }), await w.kid({ name: 'Held' }), await w.kid({ name: 'Bare' })];
  const part = await w.kid({ name: 'Part' });
  const all = [good, gone, held, bare, part];
  for (const kid of all) w.answers.set(kid.profile, ['decline', 'decline', 'decline']);
  await w.run();
  const waiting = await rescue('GET', '', lead);
  assert.ok(waiting.cases.every((row: any) => row.retryLabel === 'Next try Jan 4' && row.canRetry === false), 'already set to be tried');
  await refuses(rescue('POST', `${waiting.cases[0].id}/retry`, lead), 'not_retryable');
  await w.through('2027-01-02', '2027-01-08');
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [gone.membership]);
  await w.pool.query(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, '2027-01-07', '2027-01-30', 'travel', 'active')`, [held.membership]);
  await w.pool.query(`delete from payment_profiles where family_id = $1`, [bare.family]);
  await w.deskPaid(part.family, '2027-01-08', 4000);
  const cases = (await rescue('GET', '', lead)).cases;
  const failed = (await call('GET', FAILED, {}, desk)).payments;
  for (const [kid, why] of [[good, null], [gone, /membership is cancelled/], [held, /On hold/], [bare, /no saved payment method/], [part, /paid part/]] as Array<[Kid, RegExp | null]>) {
    const mine = cases.find((row: any) => row.memberId === kid.member);
    assert.deepEqual([mine.canRetry, failed.find((row: any) => row.memberId === kid.member).canRetry], [!why, !why], kid.name);
    if (why) await assert.rejects(rescue('POST', `${mine.id}/retry`, lead), (err: any) => err.code === 'not_retryable' && why.test(err.message));
    else assert.match((await rescue('POST', `${mine.id}/retry`, lead)).message, /morning billing run on Jan 9/);
  }
  const before = w.charges.length;
  await w.at('2027-01-09').run();
  assert.deepEqual(w.charges.slice(before).map(row => row.profile), [good.profile]);
});

test('with live cards on, nobody is given a link that cannot save a card', async () => {
  const kid = await w.kid();
  w.answers.set(kid.profile, ['decline']);
  await w.run();
  const list = await rescue('GET', '', lead);
  assert.deepEqual([list.canSaveCard, list.canSend], [false, false]);
  await refuses(rescue('POST', `${list.cases[0].id}/link`, lead), 'card_link_off');
  const ready = { ...ENV, PAYMENT_DECLINE_NOTICES_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1' } as any;
  await refuses(handleCardRescue({ method: 'POST', parts: ['v1', 'billing', 'card-rescue', list.cases[0].id, 'send'], actor: lead, body: {}, pool: w.pool as any, env: ready }), 'card_link_off');
});

test('a school that is on keeps its start date, and the first run lists only who is in its total', async () => {
  await refuses(call('PATCH', CONFIG, { schools: [{ locationId: 'waunakee', startOn: null, dayCapCents: null }] }), 'turn_off_first');
  assert.equal((await w.one(`select billing_start_on::text as on from merchant_accounts where location_id = 'waunakee'`)).on, '2027-01-01');
  await call('PATCH', CONFIG, { schools: [{ locationId: 'waunakee', on: false, startOn: null }] });
  await w.startOn('waunakee', '2027-01-01');
  await w.pool.query(`update merchant_accounts set tuition_billing_on = true, billing_paused = location_id = 'eastmad' where location_id in ('waunakee', 'eastmad')`);
  await w.kid({ name: 'Counted' });
  await w.kid({ name: 'Paused', location: 'eastmad' });
  const look = await call('GET', '/v1/admin/billing/first-run');
  assert.deepEqual([look.chargeCount, names(look.lines)], [1, ['Counted Sample']]);
  assert.equal(look.schools.find((row: any) => row.locationId === 'eastmad').problem, 'school_paused');
});
