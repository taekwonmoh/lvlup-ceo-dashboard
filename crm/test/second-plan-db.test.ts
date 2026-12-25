/**
 * A student billed for two plans on two memberships, and a price that is already set to
 * change on a later date. Invented people on a real local database.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleBillingActions } from '../src/billing-actions.ts';
import { billingPreflight } from '../src/billing-preflight.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { importBillingSchedules, importStaging, supersedeImportedMemberships } from '../src/import-job.ts';
import { withTx } from '../src/query.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_second_plan_test'); });
after(async () => { await w.pool.end(); });
beforeEach(() => w.reset());

/** A second membership for a student who already has one. */
async function second(kid: Kid, planName: string, cents = 5000): Promise<Kid> {
  const other = await w.kid({ family: kid.family, planName, cents, card: false });
  await w.pool.query('update membership_members set member_id = $2 where membership_id = $1', [other.membership, kid.member]);
  return { ...other, member: kid.member };
}
const lines = async () => (await planBillingRun(w.pool as any, { on: w.today(), locationIds: ['waunakee'] })).lines.map(line => [line.planName, line.action, line.reason]).sort();
const twice = async () => (await billingPreflight(w.pool as any, { locationIds: ['waunakee'], today: '2027-01-01' })).find(check => check.id === 'student_billed_twice')!.count;
const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as any;
const decide = async (kid: Kid, body: Record<string, unknown>, actor = owner) => (await handleBillingActions({
  method: 'POST', parts: ['v1', 'admin', 'billing', 'schedules', kid.schedule, 'decide'], search: new URLSearchParams(), actor, body, pool: w.pool as any, env: ENV as any, deps: w.deps(),
})).body as any;

test('two plans for one student wait until a person says both are right, once', async () => {
  const kid = await w.kid({ planName: 'Standard' });
  const extra = await second(kid, 'Tiger Leaders');
  await w.run();
  assert.equal(w.charges.length, 0);
  assert.deepEqual(await lines(), [['Standard', 'decide', 'second_plan'], ['Tiger Leaders', 'decide', 'second_plan']]);
  assert.equal(await twice(), 1);

  await assert.rejects(decide(kid, { action: 'both_right' }, { ...owner, role: 'staff', locationIds: ['waunakee'] }), /Only an owner/);
  assert.equal((await decide(kid, { action: 'both_right', dueOn: '2027-01-01', note: 'Two programs' })).status, 'both_right');
  assert.equal(await twice(), 0);
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.cents).sort(), [10000, 5000]);
  // Asked once for each pair, not every month.
  await w.at('2027-02-01').run();
  assert.equal(w.charges.length, 4);
  await assert.rejects(decide(extra, { action: 'both_right' }), /no second plan/);
});

test('an add-on, a plan that ends, a sibling, and Go Ninja are billed without asking', async () => {
  const base = await w.kid({ planName: 'DF Standard' });
  await second(base, 'ADP Add On');
  const leaving = await w.kid({ planName: 'Standard' });
  const old = await second(leaving, 'Old plan');
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [old.membership]);
  const one = await w.kid({ planName: 'Standard' });
  await w.kid({ family: one.family, planName: 'Standard', card: false });
  const both = await w.kid({ planName: 'Standard' });
  const ninja = await second(both, 'Ninja');
  await w.pool.query(`update imported_billing_schedules set location_id = 'goninjaW', merchant_location_id = 'goninjaW' where id = $1`, [ninja.schedule]);
  await w.run();
  assert.equal(w.charges.length, 6);
  assert.equal((await lines()).filter(line => line[2] === 'second_plan').length, 0);
});

test('an owner can still charge one bill of a student with two plans by hand', async () => {
  const kid = await w.kid({ planName: 'Standard' });
  await second(kid, 'Tiger Leaders');
  const done = await decide(kid, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-01-01' });
  assert.equal(done.status, 'charged');
  assert.equal(w.charges.length, 1);
});

// ---------------------------------------------------------------------------
// A price set to change later
// ---------------------------------------------------------------------------

const row = (kid: Kid) => w.one(`select amount_cents, rate_2027_cents, rate_effective_on::text as on, rate_source, crm_amount_owned, schedule_status from imported_billing_schedules where id = $1`, [kid.schedule]);
const later = (kid: Kid, cents: number, on: string) => w.pool.query(
  `update imported_billing_schedules set rate_2027_cents = $2, rate_effective_on = $3::date, rate_source = 'owner', crm_amount_owned = true where id = $1`, [kid.schedule, cents, on]);
const price = (kid: Kid, body: Record<string, unknown>) => w.call(w.login(), 'POST', `/v1/admin/billing/schedules/${kid.schedule}/price`, { reason: 'Agreed', confirm: true, ...body });
const upcoming = async (kid: Kid) => (await w.call(w.login(), 'GET', `/v1/desk/members/${kid.member}`)).body.upcoming;

test('changing the next price asks what happens to the one already set for later', async () => {
  const kid = await w.kid({ cents: 7900, dueOn: '2027-01-01' });
  await later(kid, 23900, '2027-02-01');
  const shown = await upcoming(kid);
  assert.deepEqual([shown.amountCents, shown.later], [7900, { on: '2027-02-01', cents: 23900 }]);
  const asked = await price(kid, { amountCents: 8900, expectedCents: 7900 });
  assert.deepEqual([asked.status, asked.body.error.code], [409, 'later_price']);
  assert.equal((await row(kid)).amount_cents, 7900);

  assert.deepEqual((await price(kid, { amountCents: 8900, expectedCents: 7900, keepLater: true })).body.later, { on: '2027-02-01', cents: 23900 });
  await w.through('2027-01-01', '2027-02-01');
  assert.deepEqual(w.charges.map(charge => charge.cents), [8900, 23900]);

  const flat = await w.kid({ cents: 7900, dueOn: '2027-02-10' });
  await later(flat, 23900, '2027-03-01');
  await price(flat, { amountCents: 7900, expectedCents: 7900, keepLater: false });
  assert.deepEqual([(await row(flat)).rate_2027_cents, (await upcoming(flat)).later], [null, null]);
});

type Line = { id: string; plan: string; cents: number; next: string; rate?: number; from?: string };
const load = (list: Line[]) => withTx(w.pool as any, async client => {
  const member = (line: Line) => ({
    memberId: line.id, firstName: 'Kid' + line.id, lastName: 'Sample', status: 'active', joined: '2025-01-01', rank: '', email: `p${line.id}@example.test`,
    locationId: 'waunakee', plan: line.plan, amountCents: line.cents, nextBillOn: line.next, paidThroughOn: null, prepaid: false, discountBps: 0,
    discountBlank: true, billingCadence: 'monthly', lastPaidOn: null, manualPayment: false, cardOnFile: true, autopayMethod: 'card', paymentMethodOnFile: true, noPaymentMethod: false,
    firebaseFamilyId: null, firebaseFamilyScheme: '', firebaseStudentKey: 'waunakee:' + line.id, subscriptionId: '', explicitNextBillOn: line.next,
  });
  const done = await importStaging(client as any, { members: list.map(member) as any, profiles: [], holds: [], waivers: [], rejected: [] });
  await supersedeImportedMemberships(client as any, done.keptByLocation, []);
  return importBillingSchedules(client as any, {
    schedules: list.map(line => ({
      memberId: line.id, planName: line.plan, amountCents: line.cents, frequency: 'monthly', nextBillOn: line.next, paymentMethodType: 'card', status: 'active', discountBps: 0,
      locationId: 'waunakee', locationName: 'LVLUP Waunakee', subscriptionId: '', anchorDay: null, rate2027Cents: line.rate, rateEffectiveOn: line.from, rateSource: line.rate ? 'file' : undefined,
    })) as any,
    matchLine: true, completeFor: ['waunakee'], unreadMemberIds: [],
  });
});
const loaded = (plan: string) => w.one(
  `select amount_cents, rate_2027_cents, rate_effective_on::text as rate_on, crm_next_bill_on::text as next_on, schedule_status from imported_billing_schedules where plan_name = $1`, [plan]);

test('a GymDesk load leaves a price kept here alone, the later price and its date too', async () => {
  const line = { id: '90000001', plan: 'Standard', cents: 23900, next: '2027-01-05' };
  await load([line]);
  await w.pool.query(`update imported_billing_schedules set amount_cents = 7900, rate_2027_cents = 23900, rate_effective_on = '2027-02-05', rate_source = 'owner', crm_amount_owned = true`);
  const kept = { amount_cents: 7900, rate_2027_cents: 23900, rate_on: '2027-02-05', next_on: '2027-01-05', schedule_status: 'active' };
  await load([line]);
  assert.deepEqual(await loaded('Standard'), kept);
  // A price file that starts later would have moved the January bill to its own date.
  await load([{ ...line, rate: 25900, from: '2027-03-05' }]);
  assert.deepEqual(await loaded('Standard'), kept);
});

test('a plan stopped here is not started again by a GymDesk load', async () => {
  const base = { id: '90000002', plan: 'Athlete Development', cents: 19900, next: '2027-01-05' };
  const extra = { ...base, plan: 'Tiger Leaders', cents: 4900 };
  await load([base, extra]);
  await w.pool.query(`update imported_billing_schedules set schedule_status = 'cancelled', crm_amount_owned = true where plan_name = 'Tiger Leaders'`);
  await load([base, extra]);
  assert.equal((await loaded('Tiger Leaders')).schedule_status, 'cancelled');
  assert.equal((await loaded('Athlete Development')).schedule_status, 'active');
});

test('a student with two plans from the same day, one of them stopped: the list and the profile show the one that is billed', async () => {
  for (const stopped of [0, 1]) {
    const kid = await w.kid({ planName: 'Standard' });
    const plan = await w.plan('waunakee', 'Tiger Leaders', 4900);
    const other = (await w.one(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, gymdesk_member_id)
      values ($1, 'waunakee', $2, 'active', 'gymdesk', '2025-01-01', '2025-01-01', '2027-01-01', $3) returning id::text as id`, [kid.family, plan, kid.gymdesk])).id;
    await w.pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [other, kid.member]);
    await w.pool.query(`insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, gymdesk_next_bill_on, crm_next_bill_on)
      values ('waunakee', 'waunakee', $1, $2, 'Tiger Leaders', 4900, 'monthly', 'active', '2027-01-01', '2027-01-01')`, [kid.gymdesk, other]);
    await w.pool.query(`update imported_billing_schedules set schedule_status = 'cancelled' where membership_id = $1`, [[kid.membership, other][stopped]]);
    const billed = [other, kid.membership][stopped];
    const listed = (await w.call(w.login(), 'GET', '/v1/members')).body;
    const row = (Array.isArray(listed) ? listed : listed.members).find((one: any) => one.id === kid.member);
    assert.equal(row.membership_id ?? row.membershipId, billed);
    assert.equal((await w.call(w.login(), 'GET', `/v1/desk/members/${kid.member}`)).body.upcoming.planName, ['Tiger Leaders', 'Standard'][stopped]);
  }
});

test('two right plans loaded from GymDesk are asked about once at most, and both are charged each month after', async () => {
  const addOn = [{ id: '90000011', plan: 'MPK Membership', cents: 19900, next: '2027-01-05' }, { id: '90000011', plan: 'ADP Add On', cents: 5000, next: '2027-01-05' }];
  const two = [{ id: '90000012', plan: 'Standard', cents: 18900, next: '2027-01-05' }, { id: '90000012', plan: 'Fitboxing', cents: 8900, next: '2027-01-08' }];
  const file = [...addOn, ...two];
  await load(file);
  for (const [i, id] of ['90000011', '90000012'].entries()) {
    const { family } = await w.one(`select family_id::text as family from memberships where gymdesk_member_id = $1 limit 1`, [id]);
    await w.card(family, 'waunakee', `8280000${i}`);
  }
  await w.at('2027-01-05').run();
  // An add-on belongs next to another plan, so nobody is asked. The other two wait, together.
  assert.deepEqual(w.charges.map(charge => charge.cents).sort(), [19900, 5000]);
  assert.deepEqual(await lines(), [['Standard', 'decide', 'second_plan']]);
  const { id } = await w.one(`select id::text as id from imported_billing_schedules where plan_name = 'Standard' and gymdesk_member_id = '90000012'`);
  await decide({ schedule: id } as Kid, { action: 'both_right', note: 'Two programs' });
  await w.run();
  // The last GymDesk file, loaded again after the answer, does not ask again.
  await load(file);
  await w.through('2027-01-06', '2027-04-30');
  const days = (cents: number) => w.charges.filter(charge => charge.cents === cents).map(charge => charge.at.slice(5));
  for (const cents of [19900, 5000, 18900]) assert.deepEqual(days(cents), ['01-05', '02-05', '03-05', '04-05'], String(cents));
  assert.deepEqual(days(8900), ['01-08', '02-08', '03-08', '04-08']);
  assert.equal((await w.one('select count(*)::int as n from billing_second_plans_ok')).n, 1);
});
