/**
 * The off proof. Migration 279 is in, and all six upgrade switches are off, as they are after a
 * release. Everything must answer as it did before this round.
 *
 *   - Change membership gives the same preview, the same stops and the same save, also when a page
 *     sends the choices of the upgrade step
 *   - the profile has no upgradeFlow key
 *   - every new route answers 404
 *   - class access counts from the day of the change
 *   - a membership fee cannot be charged through the route for a charge outside the register
 *   - the morning job has the steps it always had
 *   - a waiting upgrade saved while the switch was on is still made on its day, and still guarded
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadStudents } from '../src/class-access.ts';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { chicagoToday } from '../src/dates.ts';
import { FEATURE_KEYS } from '../src/feature-flags.ts';
import { applyDueTransfers } from '../src/membership-lifecycle.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

const TODAY = chicagoToday();
const plus = (days: number, from = TODAY) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
const DUE = plus(7) > '2027-01-05' ? plus(7) : '2027-01-05';
const UPGRADE_KEYS = ['upgrade_flow', 'upgrade_paid_in_full', 'upgrade_step_down', 'upgrade_welcome_email', 'upgrade_lead_approval', 'upgrade_public_terms'];
/** Everything a page of this round could send with a change. */
const CHOICES = {
  agreed: true, accessOn: TODAY, feeDiscountCents: 5000, feeDiscountNote: 'Spring', feeWhen: 'start', keepOldBills: 2, payInFull: true, mergeAddOn: true,
  prepaid: { rhythm: 'monthly', periodsLeft: 6, choice: 'lump' }, backgroundCheck: true, expectedFeeCents: 29900, expectedLumpCents: 1,
};

let w: World;
let owner = '';
let manager = '';
let desk = '';
let adp = '';

const group = (name: string, planGroup: string) => w.pool.query(
  `insert into class_access_plans (name_key, name, plan_group) values (public.class_name_key($1), $1, $2) on conflict (name_key) do update set plan_group = excluded.plan_group`, [name, planGroup]);
const flag = (key: string, on: boolean) => w.pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);

before(async () => { w = await makeWorld('crm_upgrade_off_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate membership_transfers, scheduled_cancellations, membership_upgrades, membership_step_downs, scheduled_payment_overrides, billing_gateway_claims cascade');
  await w.pool.query(`update crm_feature_flags set enabled = false where key like 'upgrade_%'`);
  const login = (role: string, access: Record<string, boolean>) => w.login({
    role: 'staff', platformRole: role, email: `${role}@example.test`, locationIds: ['waunakee', 'eastmad', 'deforest'], canFinance: access.revenue === true, access,
  });
  owner = w.login();
  manager = login('school_lead', { revenue: true, billing: true });
  desk = login('front_desk', { pos: true });
  adp = await w.plan('waunakee', 'Athlete Development Program', 25900);
  // The plan groups are set, as they are in production. Off must not depend on them being missing.
  await group('Standard', 'standard');
  await group('Athlete Development Program', 'adp');
  await group('Tiger Leaders', 'tigers');
  await group('Legacy Training Team', 'legacy');
});

const change = (who: string, kid: Kid, body: Record<string, unknown>) => w.call(who, 'POST', `/v1/memberships/${kid.membership}/transfer`, body);
const ok = (out: { status: number; body: any }) => { assert.equal(out.status, 200, JSON.stringify(out.body)); return out.body; };
const notThere = (out: { status: number; body: any }) => { assert.equal(out.status, 404, JSON.stringify(out.body)); assert.equal(out.body.error.code, 'not_found'); };
const count = async (table: string) => Number((await w.one(`select count(*)::int as n from ${table}`)).n);

test('the six switches come off, and the list of switches has all of them', async () => {
  const rows = await w.rows(`select key, enabled from crm_feature_flags where key like 'upgrade_%' order by key`);
  assert.deepEqual(rows.map(row => row.key), [...UPGRADE_KEYS].sort());
  assert.ok(rows.every(row => row.enabled === false));
  for (const key of UPGRADE_KEYS) assert.ok((FEATURE_KEYS as readonly string[]).includes(key), key);
  // The answer that needs no sign-in: all off.
  assert.deepEqual(ok(await w.call('', 'GET', '/v1/public/upgrade-terms')), { publicTerms: false, leadApproval: false, stepDown: false, upgradeFlow: false });
});

test('Change membership answers exactly as before, with or without the choices of the upgrade step', async () => {
  const kid = await w.kid({ name: 'Jo', cents: 19900, dueOn: DUE });
  // The stop it always gave: a higher price takes a manager's word. No set upgrade price is used.
  const plain = await change(desk, kid, { toPlanId: adp, preview: true });
  const sent = await change(desk, kid, { toPlanId: adp, preview: true, upgrade: CHOICES });
  assert.equal(plain.status, 409);
  assert.deepEqual(plain.body.error, { code: 'price_required', message: 'Ask a manager to set the agreed price. They pay $199.00 now, and the new plan is $259.00.' });
  assert.deepEqual(sent, plain);
  assert.deepEqual(await change(desk, kid, { toPlanId: adp, upgrade: CHOICES }), await change(desk, kid, { toPlanId: adp }));
  // The front desk still cannot type a price, and it is still asked first.
  assert.deepEqual([(await change(desk, kid, { toPlanId: adp, amountCents: 25900 - 100, preview: true, upgrade: CHOICES })).status, (await change(desk, kid, { toPlanId: adp, amountCents: 25800, preview: true })).body.error.code], [403, 'price_right']);

  const seen = ok(await change(manager, kid, { toPlanId: adp, amountCents: 25900, preview: true }));
  const seenWith = ok(await change(manager, kid, { toPlanId: adp, amountCents: 25900, preview: true, upgrade: CHOICES }));
  assert.deepEqual(seenWith, seen);
  assert.equal('upgrade' in seen, false);
  assert.equal('prepaid' in seen, false);
  assert.equal(seen.amountCents, 25900);

  // The save: no upgrade row, no payment to take, nothing in the new columns.
  const saved = ok(await change(manager, kid, { toPlanId: adp, amountCents: 25900, effectiveOn: plus(3), upgrade: { ...CHOICES, accessOn: plus(1) } }));
  assert.equal('upgrade' in saved, false);
  assert.equal(saved.waiting, true);
  assert.equal(await count('membership_upgrades'), 0);
  assert.equal(await count('membership_upgrade_dues'), 0);
  const row = await w.one(`select access_on, keep_old_bills, keep_rhythm, upgrade_id from membership_transfers where membership_id = $1`, [kid.membership]);
  assert.deepEqual(row, { access_on: null, keep_old_bills: 0, keep_rhythm: false, upgrade_id: null });
  assert.deepEqual(Object.keys((await w.one(`select detail from audit_log where action = 'membership_changed' and entity_id = $1`, [kid.membership])).detail).includes('upgradeId'), false);
  assert.equal(Number((await w.one(`select count(*)::int as n from audit_log where action like 'membership_upgrade%' or action like 'upgrade_%'`)).n), 0);
  // Class access counts from the day of the change, not from a day the page sent.
  const student = (await loadStudents(w.pool as any, [kid.member], TODAY, plus(14))).get(kid.member)!;
  assert.deepEqual(student.memberships.map(one => one.changeOn), [plus(3)]);
  // The day comes: the bill gets the saved price, and no one time price is placed.
  assert.deepEqual((await applyDueTransfers(w.pool as any, plus(3))).failed, []);
  assert.deepEqual(await w.one(`select amount_cents, plan_name from imported_billing_schedules where id = $1`, [kid.schedule]), { amount_cents: 25900, plan_name: 'Athlete Development Program' });
  assert.equal(await count('scheduled_payment_overrides'), 0);
  assert.equal(w.charges.length, 0);
  assert.equal(await count('manual_payments'), 0);
});

test('the stops of the upgrade step are not there: Tiger Leaders at DeForest, Legacy at the front desk, a prepaid student, two bills', async () => {
  await w.pool.query(`update merchant_accounts set tuition_billing_on = true where location_id = 'deforest'`);
  const far = await w.kid({ location: 'deforest', cents: 22900, dueOn: DUE });
  const tigersThere = await w.plan('deforest', 'Tiger Leaders', 22900);
  // Same price, so Change membership as it was asks nothing.
  assert.equal(ok(await change(desk, far, { toPlanId: tigersThere, preview: true, upgrade: CHOICES })).planName, 'Tiger Leaders');
  const four = await w.kid({ cents: 29900, cadence: 'every_4_weeks', dueOn: DUE });
  const legacy = await w.plan('waunakee', 'Legacy Training Team', 29900, 'every_4_weeks');
  assert.equal(ok(await change(desk, four, { toPlanId: legacy, preview: true, upgrade: CHOICES })).planName, 'Legacy Training Team');
  // A prepaid student: the front desk is not turned away by the new stop, and a manager gets no new warning.
  const prepaid = await w.kid({ cents: 25900, dueOn: plus(101) });
  await w.pool.query(`update memberships set prepaid = true, paid_through_on = $2::date where id = $1`, [prepaid.membership, plus(100)]);
  const deskSees = await change(desk, prepaid, { toPlanId: adp, preview: true, upgrade: CHOICES });
  assert.equal(deskSees.status, 200, JSON.stringify(deskSees.body));
  assert.equal('prepaid' in deskSees.body, false);
  assert.equal('prepaid' in ok(await change(manager, prepaid, { toPlanId: adp, preview: true })), false);
  // Two bills on one membership stop a change, and the clean-up tick does nothing.
  const two = await w.kid({ cents: 19900, dueOn: DUE });
  await w.pool.query(
    `insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
     values ('waunakee', 'waunakee', $1, $2, 'LVLUP - ADP Add-On', 6000, 'monthly', 'active', 'card', $3::date, $3::date)`, [two.gymdesk + '-c', two.membership, DUE]);
  const stopped = await change(manager, two, { toPlanId: adp, amountCents: 25900, upgrade: CHOICES });
  assert.deepEqual([stopped.status, stopped.body.error.code], [409, 'two_bills']);
  assert.equal(await count('membership_upgrades'), 0);
  assert.equal(await count('membership_transfers'), 0);
});

test('the profile has no upgradeFlow key, and every new route answers 404', async () => {
  // An upgrade with a fee to pay and a step down, left from a time the switches were on.
  await flag('upgrade_flow', true);
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const saved = ok(await change(desk, kid, { toPlanId: adp, upgrade: { agreed: true } }));
  assert.equal('upgradeFlow' in ok(await w.call(manager, 'GET', `/v1/desk/members/${kid.member}`)), true);
  const fee = saved.upgrade.dues[0];
  const stepDown = (await w.one(
    `insert into membership_step_downs (membership_id, member_id, location_id, asked_by, on_date) values ($1, $2, 'waunakee', 'family: parent@example.test', $3::date) returning id::text as id`, [kid.membership, kid.member, DUE])).id;
  await flag('upgrade_flow', false);

  assert.equal('upgradeFlow' in ok(await w.call(manager, 'GET', `/v1/desk/members/${kid.member}`)), false);
  assert.equal('upgradeFlow' in ok(await w.call(owner, 'GET', `/v1/desk/members/${kid.member}`)), false);
  const method = (await w.one(`select id::text as id from payment_profiles where family_id = $1`, [kid.family])).id;
  const parentEmail = (await w.one(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1`, [kid.family])).email;
  const parent = w.login({ role: 'guardian', email: parentEmail, locationIds: [], familyIds: [kid.family], canFinance: false, platformRole: 'family' });
  for (const who of [owner, manager]) {
    notThere(await w.call(who, 'GET', `/v1/upgrades?memberId=${kid.member}`));
    notThere(await w.call(who, 'GET', '/v1/upgrades/due'));
    notThere(await w.call(who, 'GET', '/v1/upgrades/due?locationId=waunakee'));
    notThere(await w.call(who, 'POST', `/v1/upgrades/${fee.upgradeId}/dues/${fee.dueId}/take`, { quote: true, paymentMethodId: method }));
    notThere(await w.call(who, 'POST', `/v1/upgrades/${fee.upgradeId}/dues/${fee.dueId}/take`, { paymentMethodId: method, expectedTotalCents: 34900 }));
    notThere(await w.call(who, 'POST', `/v1/upgrades/${fee.upgradeId}/dues/${fee.dueId}/close`, { outcome: 'not_owed', note: 'x' }));
    notThere(await w.call(who, 'POST', `/v1/upgrades/${fee.upgradeId}/fee-discount`, { discountCents: 0 }));
    notThere(await w.call(who, 'POST', `/v1/memberships/${kid.membership}/upgrade-year`, { preview: true }));
    notThere(await w.call(who, 'POST', `/v1/upgrades/step-downs/${stepDown}/finish`, { toPlanId: adp, amountCents: 19900 }));
    notThere(await w.call(who, 'POST', `/v1/upgrades/step-downs/${stepDown}/cancel`, { note: 'x' }));
  }
  notThere(await w.call(parent, 'GET', '/v1/me/upgrade'));
  notThere(await w.call(parent, 'POST', '/v1/me/upgrade/step-down', { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }));
  notThere(await w.call(parent, 'POST', `/v1/me/upgrade/step-down/${stepDown}/withdraw`, {}));
  // Paid in full on by itself opens nothing either: the payments need the first switch.
  await flag('upgrade_paid_in_full', true);
  notThere(await w.call(owner, 'POST', `/v1/memberships/${kid.membership}/upgrade-year`, { preview: true }));
  notThere(await w.call(owner, 'GET', '/v1/upgrades/due'));
  // Nothing moved.
  assert.deepEqual(await w.one(`select state, attempts, amount_cents from membership_upgrade_dues where id = $1`, [fee.dueId]), { state: 'due', attempts: 0, amount_cents: 34900 });
  assert.equal((await w.one(`select state from membership_step_downs where id = $1`, [stepDown])).state, 'asked');
  assert.equal(await count('manual_payments'), 0);
  assert.equal(await count('billing_gateway_claims'), 0);
});

test('a membership fee cannot be charged through the route for a charge outside the register', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const method = (await w.one(`select id::text as id from payment_profiles where family_id = $1`, [kid.family])).id;
  const body = { locationId: 'waunakee', memberId: kid.member, category: 'membership_fee', amountCents: 34900, paymentMethodId: method, expectedTotalCents: 34900, idempotencyKey: 'off-proof-fee-1', internal: { membershipFee: true } };
  for (const env of [{}, { BILLING_CHARGES_ENABLED: '0' }] as Array<Record<string, string>>) {
    const out = await w.call(owner, 'POST', '/v1/billing/charges', body, env);
    assert.deepEqual([out.status, out.body.error.code], [400, 'bad_category']);
  }
  assert.equal(await count('manual_payments'), 0);
  assert.equal(await count('billing_gateway_claims'), 0);
});

test('the morning job has the steps it always had, and the welcome step is only there while its switch is on', async () => {
  const names = (await runDailyJobs(w.pool as any, ENV as any, w.deps())).map(job => job.job);
  assert.equal(names.includes('upgrade_welcome'), false);
  assert.deepEqual(names.slice(names.indexOf('billing'), names.indexOf('billing') + 2), ['billing', 'payment_sweep']);
  assert.equal(Number((await w.one(`select count(*)::int as n from job_runs where job = 'upgrade_welcome'`)).n), 0);
  // On: one more step, after billing. With email sending off it sends nothing.
  await flag('upgrade_welcome_email', true);
  await w.pool.query('truncate job_runs');
  const jobs = await runDailyJobs(w.pool as any, ENV as any, w.deps());
  const at = jobs.findIndex(job => job.job === 'upgrade_welcome');
  assert.deepEqual([jobs[at - 1].job, jobs[at].job, jobs[at].status, jobs[at + 1].job], ['billing', 'upgrade_welcome', 'done', 'payment_sweep']);
  assert.deepEqual(jobs[at].detail, { welcomeEmails: 0, off: true });
});

test('a waiting upgrade saved while the switch was on is still made on its day, and still guarded, with the switch off', async () => {
  await flag('upgrade_flow', true);
  const kid = await w.kid({ cents: 19900, cadence: 'every_4_weeks', dueOn: DUE });
  const start = plus(-2, DUE);
  ok(await change(desk, kid, { toPlanId: adp, effectiveOn: start, upgrade: { agreed: true, keepOldBills: 1 } }));
  const guarded = await w.kid({ cents: 19900, dueOn: DUE });
  ok(await change(desk, guarded, { toPlanId: adp, effectiveOn: start, upgrade: { agreed: true } }));
  await w.pool.query(`update membership_upgrade_dues d set state = 'paid' from membership_upgrades u where u.id = d.upgrade_id and u.membership_id = $1`, [guarded.membership]);
  await flag('upgrade_flow', false);

  // The fee was paid: a manager still cannot cancel the change away.
  const waiting = (await w.one(`select id::text as id from membership_transfers where membership_id = $1 and applied_at is null`, [guarded.membership])).id;
  const stopped = await w.call(manager, 'POST', `/v1/memberships/${guarded.membership}/transfer/${waiting}/cancel`, {});
  assert.deepEqual([stopped.status, stopped.body.error.code], [409, 'upgrade_payment_taken']);

  assert.deepEqual((await applyDueTransfers(w.pool as any, start)).failed, []);
  // The set price, the rhythm it had, the promised old price on the first bill, and the upgrade is active.
  assert.deepEqual(await w.one(`select amount_cents, billing_cadence from imported_billing_schedules where id = $1`, [kid.schedule]), { amount_cents: 25400, billing_cadence: 'every_4_weeks' });
  assert.deepEqual(await w.rows(`select due_on::text as due_on, new_amount_cents from scheduled_payment_overrides where membership_id = $1`, [kid.membership]), [{ due_on: DUE, new_amount_cents: 19900 }]);
  assert.deepEqual((await w.rows(`select state from membership_upgrades order by created_at`)).map(row => row.state), ['active', 'active']);
  assert.equal(w.charges.length, 0);
});
