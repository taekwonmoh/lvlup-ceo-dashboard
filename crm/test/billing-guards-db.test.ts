/**
 * What stops a wrong charge when the CRM takes over tuition: a payment GymDesk may still
 * collect, a card account that does not work, a school without its own login, and a family
 * whose default payment method nobody chose. Invented families, a fake card network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleBillingActions } from '../src/billing-actions.ts';
import { handleDailyRecurringBilling } from '../src/daily-recurring-billing.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_billing_guards_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => { await w.reset(); await w.pool.query('truncate billing_second_plans_ok'); });

const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
const call = async (method: string, path: string, body: Record<string, unknown> = {}, env: Record<string, string> = {}, actor: any = owner) => {
  const url = new URL('http://x' + path);
  const parts = url.pathname.split('/').filter(Boolean);
  const ctx = { method, parts, search: url.searchParams, actor, body, pool: w.pool as any, env: { ...ENV, ...env } as any, deps: w.deps(), now: w.deps().now };
  return (await (parts[3] === 'runs' || parts[3] === 'run' ? handleDailyRecurringBilling : handleBillingActions)(ctx as any)).body as any;
};
const refuses = (promise: Promise<unknown>, code: string, words?: RegExp) => assert.rejects(promise, (err: any) => {
  assert.equal(err.code, code, err.message);
  if (words) assert.match(err.message, words);
  return true;
});
const decide = (kid: Kid, body: Record<string, unknown>) => call('POST', `/v1/admin/billing/schedules/${kid.schedule}/decide`, body);
const attention = () => call('GET', '/v1/admin/billing/attention');
const chargesFor = (kid: Kid) => w.charges.filter(charge => charge.profile === kid.profile).map(charge => charge.at);
const setStatus = (kid: Kid, status: string) => w.pool.query('update imported_payments set status = $2, imported_at = now() where gymdesk_member_id = $1', [kid.gymdesk, status]);

// ---------------------------------------------------------------------------
// A payment GymDesk may still collect
// ---------------------------------------------------------------------------

test('a bill waits for a person while GymDesk may still collect it, whatever word GymDesk uses', async () => {
  const words = ['pending', 'overdue', 'Declined', 'failed', 'held', 'processing', 'On Its Way', ''];
  const kids: Kid[] = [];
  for (const status of words) {
    const kid = await w.kid();
    await w.gymdeskPaid(kid, '2027-01-01', 10000, { status });
    kids.push(kid);
  }
  // What `over.status || 'paid'` turned an empty word into.
  await setStatus(kids[words.length - 1], '');
  const run = await w.run();
  assert.equal(w.charges.length, 0);
  assert.equal(run.lines.filter(line => line.reason === 'gymdesk_pending' && line.status === 'decision').length, words.length);
  const waiting = (await attention()).waiting;
  assert.equal(waiting.length, words.length);
  const text = (kid: Kid) => waiting.find((line: any) => line.scheduleId === kid.schedule).reasonText;
  assert.match(text(kids[0]), /GymDesk shows a payment of \$100\.00 for Jan 1 as pending\./);
  assert.match(text(kids[6]), /with the status "on its way"/);
  assert.match(text(kids[7]), /with no status/);
  // It is still asked about when the bill is old, and it is not charged by itself after that.
  await w.through('2027-01-02', '2027-01-12');
  assert.equal(w.charges.length, 0);
  assert.equal((await attention()).items.filter((item: any) => /GymDesk shows a payment/.test(item.note)).length, words.length);
});

test('a canceled or void GymDesk row, one for another month, and one for something else hold nobody', async () => {
  const kids: Kid[] = [];
  for (const [on, over] of [
    ['2027-01-01', { status: 'canceled' }], ['2027-01-01', { status: 'cancelled' }], ['2027-01-01', { status: 'void' }], ['2027-01-01', { status: 'Voided' }],
    ['2026-11-30', { status: 'overdue' }], ['2026-12-15', { status: 'declined' }],
  ] as const) {
    const kid = await w.kid();
    await w.gymdeskPaid(kid, on, 10000, over);
    kids.push(kid);
  }
  const shirt = await w.kid();
  await w.gymdeskPaid(shirt, '2027-01-01', 10000, { status: 'pending' });
  await w.pool.query(`update imported_payments set kind = 'retail' where gymdesk_member_id = $1`, [shirt.gymdesk]);
  await w.run();
  assert.equal(w.charges.length, kids.length + 1);
  // A row left open in GymDesk holds its own month only.
  await setStatus(kids[0], 'overdue');
  await w.at('2027-02-01').run();
  assert.equal(chargesFor(kids[0]).length, 2);
});

test('a planned GymDesk payment before the start still closes the whole school', async () => {
  await w.pool.query('delete from imported_payments'); await w.pool.query('delete from import_runs');
  const kid = await w.kid();
  await w.gymdeskPaid(kid, '2026-12-31', 10000, { status: 'scheduled' });
  const run = await w.run();
  assert.equal(w.charges.length, 0);
  assert.equal(run.lines[0].reason, 'gymdesk_payments_old');
});

test('charge now refuses until the person has seen what GymDesk shows, and both answers work', async () => {
  const paid = await w.kid();
  const here = await w.kid();
  for (const kid of [paid, here]) await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'pending' });
  await w.run();
  const shown = (await attention()).waiting.find((line: any) => line.scheduleId === paid.schedule);
  assert.deepEqual(shown.openPayments.map((row: any) => [row.source, row.cents, row.on]), [['gymdesk', 10000, '2027-01-01']]);
  const done = await decide(paid, { action: 'paid', payment: `gymdesk:${shown.openPayments[0].ref}`, note: 'GymDesk collected it', dueOn: '2027-01-01' });
  assert.equal(done.status, 'settled');
  assert.equal((await decide(here, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-01-01', gymdeskSeen: true })).status, 'charged');
  assert.deepEqual([chargesFor(paid).length, chargesFor(here).length], [0, 1]);
  await setStatus(paid, 'paid');
  // Closed with that payment, so it does not pay February too, and nothing is said to be paid twice.
  await w.through('2027-01-02', '2027-02-01');
  assert.deepEqual([chargesFor(paid), chargesFor(here)], [['2027-02-01'], ['2027-01-01', '2027-02-01']]);
});

test('a page that did not know about the GymDesk payment cannot charge past it', async () => {
  const kid = await w.kid();
  const look = await call('GET', '/v1/admin/billing/preview?location=waunakee');
  assert.equal(look.totals.chargeCount, 1);
  await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'pending' });
  await refuses(call('POST', '/v1/admin/billing/run', { dryRun: false, confirm: true, locationId: 'waunakee', expectedCount: 1, expectedCents: 10000 }), 'preview_changed');
  await refuses(decide(kid, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-01-01' }), 'gymdesk_pending', /GymDesk shows a payment of \$100\.00/);
  assert.equal(w.charges.length, 0);
});

test('a payment that clears pays the bill, and one GymDesk gives up on lets it go', async () => {
  const clears = await w.kid();
  const drops = await w.kid();
  for (const kid of [clears, drops]) await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'pending' });
  await w.run();
  await setStatus(clears, 'paid');
  await setStatus(drops, 'canceled');
  await w.at('2027-01-03').run();
  assert.deepEqual([await w.ledger(clears, '2027-01-01'), await w.ledger(drops, '2027-01-01')], ['settled', 'charged']);
});

test('a bill a person charged past GymDesk is not asked about again when the card is declined, until a newer file comes', async () => {
  const kid = await w.kid();
  await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'declined' });
  await w.run();
  w.answers.set(kid.profile, ['decline']);
  assert.equal((await decide(kid, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-01-01', gymdeskSeen: true })).status, 'declined');
  // The next file has the same row in it.
  await setStatus(kid, 'Declined');
  await w.at('2027-01-04').run();
  assert.equal(await w.ledger(kid, '2027-01-01'), 'charged');

  const other = await w.kid({ dueOn: '2027-01-04' });
  w.answers.set(other.profile, ['decline']);
  await w.run();
  await w.gymdeskPaid(other, '2027-01-05', 10000, { status: 'pending' });
  await w.at('2027-01-07').run();
  assert.equal(chargesFor(other).length, 1);
  assert.match((await attention()).items.find((item: any) => item.scheduleId === other.schedule).note, /as pending/);
});

test('with two plans, only the one GymDesk may still collect waits', async () => {
  const kid = await w.kid({ planName: 'Standard' });
  const extra = await w.kid({ family: kid.family, planName: 'Fitboxing', cents: 5000, card: false });
  await w.pool.query('update membership_members set member_id = $2 where membership_id = $1', [extra.membership, kid.member]);
  await w.pool.query('update imported_billing_schedules set gymdesk_member_id = $2 where id = $1', [extra.schedule, kid.gymdesk]);
  await decide(kid, { action: 'both_right' });
  await w.gymdeskPaid(kid, '2027-01-01', 5000, { status: 'pending' });
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.cents), [10000]);
});

// ---------------------------------------------------------------------------
// A run of declines, or a wrong account
// ---------------------------------------------------------------------------

const manyKids = async (count: number, answer: 'decline' | 'gone' | 'inactive' | null, location = 'waunakee') => {
  const kids: Kid[] = [];
  for (let i = 0; i < count; i += 1) {
    const kid = await w.kid({ location });
    if (answer) w.answers.set(kid.profile, [answer]);
    kids.push(kid);
  }
  return kids;
};
const lastRun = async () => (await call('GET', '/v1/admin/billing/runs')).runs[0];

test('eight declines in a row stop that school for the run, and the rest stay ready', async () => {
  await manyKids(11, 'decline');
  const east = await w.kid({ location: 'eastmad' });
  const run = await w.run();
  assert.deepEqual([run.declinedCount, run.leftoverCount, run.chargedCount], [8, 3, 1]);
  assert.equal(await w.ledger(east, '2027-01-01'), 'charged');
  assert.match((await lastRun()).errorText, /Many payments in a row were declined/);
  // Not reached: no bill, no mark, and charged the next morning.
  assert.equal((await w.one(`select count(*)::int as n from recurring_billing_items where location_id = 'waunakee'`)).n, 8);
  w.answers.clear();
  const next = await w.at('2027-01-02').run();
  assert.equal(next.chargedCount, 3);
});

test('declines with a good charge between them do not stop the school', async () => {
  const kids = await manyKids(15, null);
  const order = (await w.rows(`select pp.payment_profile_id as id from imported_billing_schedules s join memberships ms on ms.id = s.membership_id join payment_profiles pp on pp.family_id = ms.family_id order by ms.family_id, s.id`)).map(row => row.id);
  order.forEach((id, i) => { if (i !== 7) w.answers.set(id, ['decline']); });
  const run = await w.run();
  assert.deepEqual([kids.length, run.declinedCount, run.chargedCount, run.leftoverCount], [15, 14, 1, 0]);
});

for (const answer of ['gone', 'inactive'] as const) {
  test(`three ${answer === 'gone' ? 'records not found' : 'answers that the account does not work'} in a row stop the school, and no family is marked declined`, async () => {
    await w.pool.query('update recurring_billing_config set decline_notices = true');
    await manyKids(5, answer);
    const run = await w.run();
    assert.deepEqual([run.errorCount, run.declinedCount, run.leftoverCount], [3, 0, 2]);
    assert.match((await lastRun()).errorText, /could not use the saved payment methods/);
    const rows = await w.rows(`select status, needs_staff, retry_on, first_failed_on, attempt_count, notification_status from recurring_billing_items`);
    assert.equal(rows.length, 3);
    for (const row of rows) assert.deepEqual([row.status, row.needs_staff, row.retry_on, row.first_failed_on, row.attempt_count, row.notification_status], ['error', true, null, null, 0, null]);
    // The family's own page says nothing is past due, and no rescue link is made.
    assert.equal((await w.one(`select count(*)::int as n from billing_charge_ledger where status = 'failed'`)).n, 0);
    assert.equal((await w.one('select count(*)::int as n from declined_card_rescues')).n, 0);
    if (answer === 'gone') assert.match((await attention()).items[0].reasonText ?? JSON.stringify((await attention()).items[0]), /no record of this saved payment method/);
    // The rest are charged once the account is right, and the three are charged by hand.
    w.answers.clear();
    assert.equal((await w.at('2027-01-02').run()).chargedCount, 2);
    const stuck = (await attention()).items[0];
    assert.equal((await call('POST', `/v1/admin/billing/items/${stuck.id}/retry`, { confirm: true, expectedCents: stuck.chargeNow.totalCents })).status, 'charged');
  });
}

test('one record not found does not stop the others, and a family that owed before still owes', async () => {
  const kid = await w.kid();
  const good = await w.kid();
  w.answers.set(kid.profile, ['decline', 'gone']);
  await w.run();
  assert.equal(await w.ledger(good, '2027-01-01'), 'charged');
  await w.at('2027-01-04').run();
  assert.equal(await w.ledger(kid, '2027-01-01'), 'failed');
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, item.needs_staff, item.attempt_count], ['error', true, 1]);
});

// ---------------------------------------------------------------------------
// The school's own login
// ---------------------------------------------------------------------------

test('a school without its own login, or with another school\'s, is not charged and cannot be turned on', async () => {
  const kid = await w.kid();
  const east = await w.kid({ location: 'eastmad' });
  const body = { dryRun: false, confirm: true, locationId: 'waunakee', expectedCount: 1, expectedCents: 10000 };
  for (const env of [
    { AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: '' }, { AUTHORIZENET_TRANSACTION_KEY__WAUNAKEE: ' ' }, { AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: ENV.AUTHORIZENET_API_LOGIN_ID__VERONA },
  ]) {
    const look = await call('GET', '/v1/admin/billing/preview?location=waunakee', {}, env as any);
    assert.deepEqual([look.totals.readyCount, look.lines[0].blockedBy], [0, 'no_own_login']);
    await refuses(call('POST', '/v1/admin/billing/run', body, env as any), 'no_own_login', /own Authorize\.net login/);
    await refuses(call('POST', `/v1/admin/billing/schedules/${kid.schedule}/decide`, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-01-01' }, env as any), 'no_own_login');
    assert.equal(w.charges.length, 0);
  }
  await w.pool.query(`update merchant_accounts set tuition_billing_on = false where location_id = 'waunakee'`);
  const env = { AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: '' };
  const first = await call('GET', '/v1/admin/billing/first-run?location=waunakee&startOn=2027-01-01', {}, env);
  assert.deepEqual([first.schools[0].problem, first.chargeCount], ['no_own_login', 0]);
  await refuses(call('PATCH', '/v1/admin/billing/config', { schools: [{ locationId: 'waunakee', on: true }], confirm: true, expectedCount: 0, expectedCents: 0 }, env), 'no_own_login', /Nothing was changed/);
  // Turning it off never needs a login.
  await call('PATCH', '/v1/admin/billing/config', { schools: [{ locationId: 'waunakee', on: true }], confirm: true, expectedCount: 1, expectedCents: 10000 });
  await call('PATCH', '/v1/admin/billing/config', { schools: [{ locationId: 'waunakee', on: false }] }, env);
  await call('PATCH', '/v1/admin/billing/config', { schools: [{ locationId: 'waunakee', on: true }], confirm: true, expectedCount: 1, expectedCents: 10000 });

  // The main switch looks at every school that is on.
  await w.pool.query('update recurring_billing_config set enabled = false');
  await refuses(call('PATCH', '/v1/admin/billing/config', { enabled: true, confirm: true, expectedCount: 1, expectedCents: 10000 }, env), 'no_own_login');
  await w.pool.query('update recurring_billing_config set enabled = true');

  const run = await w.run({}, {}, env);
  assert.deepEqual([await w.ledger(kid, '2027-01-01'), await w.ledger(east, '2027-01-01')], [undefined, 'charged']);
  assert.equal(run.lines.find(line => line.scheduleId === kid.schedule)!.reason, 'no_own_login');
  assert.match((await lastRun()).errorText, /own Authorize\.net login/);
  await w.at('2027-01-02').run();
  assert.equal(await w.ledger(kid, '2027-01-01'), 'charged');
});

// ---------------------------------------------------------------------------
// No clear default
// ---------------------------------------------------------------------------

test('several usable methods and no single default: nothing is charged until staff choose', async () => {
  const kid = await w.kid();
  await w.card(kid.family, 'waunakee', '83000001');
  // The GymDesk import marked every method it loaded.
  await w.pool.query('update payment_profiles set is_default = true');
  const run = await w.run();
  assert.equal(w.charges.length, 0);
  assert.equal(run.lines[0].reason, 'no_default_method');
  const line = (await attention()).waiting[0];
  assert.match(line.reasonText, /more than one saved payment method and none is set as the default/);
  await refuses(decide(kid, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-01-01' }), 'no_default_method');
  // None marked is the same question.
  await w.pool.query('update payment_profiles set is_default = false');
  await w.at('2027-01-02').run();
  assert.equal(w.charges.length, 0);
  // Listed for as long as it takes.
  await w.through('2027-01-03', '2027-01-09');
  assert.match((await attention()).items[0].note, /none is set as the default/);

  await w.pool.query(`update payment_profiles set is_default = true where payment_profile_id = '83000001'`);
  const item = (await attention()).items[0];
  assert.equal((await call('POST', `/v1/admin/billing/items/${item.id}/retry`, { confirm: true, expectedCents: item.chargeNow.totalCents })).status, 'charged');
  assert.deepEqual(w.charges.map(charge => charge.profile), ['83000001']);
});

test('an expired second card is not a choice, and a default chosen away during the run stops the charge', async () => {
  const kid = await w.kid();
  await w.card(kid.family, 'waunakee', '83000002', { expYear: 2020 });
  await w.pool.query('update payment_profiles set is_default = true');
  const other = await w.kid();
  await w.card(other.family, 'waunakee', '83000003');
  await w.pool.query(`update payment_profiles set is_default = payment_profile_id = $1 where family_id = $2`, [other.profile, other.family]);
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.profile).sort(), [kid.profile, other.profile].sort());
});

// ---------------------------------------------------------------------------
// Two right plans
// ---------------------------------------------------------------------------

test('two right plans are answered once, and both are charged on the right day for a year', async () => {
  const kid = await w.kid({ planName: 'MPK' });
  const extra = await w.kid({ family: kid.family, planName: 'Fitboxing', cents: 5000, card: false, dueOn: '2027-01-15' });
  await w.pool.query('update membership_members set member_id = $2 where membership_id = $1', [extra.membership, kid.member]);
  await w.run();
  assert.equal(w.charges.length, 0);
  await decide(kid, { action: 'both_right', dueOn: '2027-01-01' });
  await w.through('2027-01-01', '2027-12-31');
  const days = (cents: number) => w.charges.filter(charge => charge.cents === cents).map(charge => charge.at);
  assert.deepEqual(days(10000), Array.from({ length: 12 }, (_, i) => `2027-${String(i + 1).padStart(2, '0')}-01`));
  assert.deepEqual(days(5000), Array.from({ length: 12 }, (_, i) => `2027-${String(i + 1).padStart(2, '0')}-15`));
});
