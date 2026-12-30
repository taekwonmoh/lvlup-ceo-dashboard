/**
 * Change membership on a real database: what a save needs before it changes anything, what it
 * keeps, and what it ends. Invented people and prices, a pretend card network.
 *
 *   - a higher price takes a manager's agreed price, next to what the student pays on that day
 *   - a waiting change can be cancelled, shows its saved price, and is never dropped without a yes
 *   - an add-on can end with the change, and only when staff ask
 *   - the bill as it was is kept on the change
 *   - a shared membership needs a yes that names every student
 *   - an add-on is never the new membership, a past or impossible day is refused
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chicagoToday } from '../src/dates.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { applyDueTransfers, isAddOnName, transferMembership } from '../src/membership-lifecycle.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

const TODAY = chicagoToday();
const plus = (days: number, from = TODAY) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
const words = (iso: string) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
/** A bill day after the school's first billing day, whatever day the tests run. */
const DUE = plus(7) > '2027-01-05' ? plus(7) : '2027-01-05';

let w: World;
let owner = '';
let manager = '';
let desk = '';
let coach = '';
let adp = '';

before(async () => { w = await makeWorld('crm_membership_change_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate membership_transfers, scheduled_cancellations cascade');
  const login = (role: string, access: Record<string, boolean>, over: Record<string, unknown> = {}) => w.login({
    role: 'staff', platformRole: role, email: `${role}@example.test`, locationIds: ['waunakee', 'eastmad'], canFinance: access.revenue === true, access, ...over,
  });
  owner = w.login();
  manager = login('school_lead', { revenue: true, billing: true });
  desk = login('front_desk', { pos: true });
  coach = login('coach', {});
  adp = await w.plan('waunakee', 'Athlete Development Program', 25900);
});

const change = (who: string, kid: Kid | string, body: Record<string, unknown>) =>
  w.call(who, 'POST', `/v1/memberships/${typeof kid === 'string' ? kid : kid.membership}/transfer`, body);
const cancelChange = (who: string, kid: Kid, transferId: string, body: Record<string, unknown> = {}, env: Record<string, string> = {}) =>
  w.call(who, 'POST', `/v1/memberships/${kid.membership}/transfer/${transferId}/cancel`, body, env);
const line = (schedule: string) => w.one(
  `select amount_cents, rate_2027_cents, rate_effective_on::text as rate_effective_on, billing_cadence, schedule_status, plan_name from imported_billing_schedules where id = $1`, [schedule]);
const waitingRows = (kid: Kid) => w.rows(`select id::text as id, amount_cents, to_plan_id::text as plan from membership_transfers where membership_id = $1 and applied_at is null`, [kid.membership]);
const log = (action: string, membership: string) => w.rows(`select actor_email, detail from audit_log where action = $1 and entity_id = $2 order by at`, [action, membership]);
const price2027 = (kid: Kid, cents: number, on: string) =>
  w.pool.query(`update imported_billing_schedules set rate_2027_cents = $2, rate_effective_on = $3::date where id = $1`, [kid.schedule, cents, on]);

/** A second membership for the same student, with its own bill, the way GymDesk stored an add-on. */
async function second(kid: Kid, over: { name?: string; cents?: number; dueOn?: string; alsoFor?: string } = {}) {
  const name = over.name ?? 'ADP Add-On';
  const cents = over.cents ?? 6000;
  const dueOn = over.dueOn ?? DUE;
  const plan = await w.plan('waunakee', name, cents);
  const membership = (await w.one(
    `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, autopay_method, gymdesk_member_id)
     values ($1, 'waunakee', $2, 'active', 'gymdesk', '2025-01-01', '2025-01-01', $3::date, 'card', $4) returning id::text as id`,
    [kid.family, plan, dueOn, kid.gymdesk + '-b' + cents],
  )).id as string;
  await w.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, kid.member]);
  if (over.alsoFor) await w.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, over.alsoFor]);
  const schedule = (await w.one(
    `insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
     values ('waunakee', 'waunakee', $1, $2, $3, $4, 'monthly', 'active', 'card', $5::date, $5::date) returning id::text as id`,
    [kid.gymdesk + '-b' + cents, membership, name, cents, dueOn],
  )).id as string;
  return { membership, schedule };
}
const statusOf = async (membership: string) => (await w.one(`select status::text as status, ends_on::text as ends_on from memberships where id = $1`, [membership]));

// ---------------------------------------------------------------------------
// A higher price takes a manager's agreed price
// ---------------------------------------------------------------------------

test('a move to a higher price stops until a manager enters the agreed price, and the front desk is told to ask one', async () => {
  const kid = await w.kid({ name: 'Bo', cents: 18900, dueOn: DUE });
  // Last year's price is on the bill. The 2027 price is stored beside it and has begun by the next bill.
  await price2027(kid, 19900, plus(-1, DUE));

  const front = await change(desk, kid, { toPlanId: adp, preview: true });
  assert.deepEqual([front.status, front.body.error?.code, front.body.askManager], [409, 'price_required', true], JSON.stringify(front.body));
  assert.equal(front.body.error.message, 'Ask a manager to set the agreed price. They pay $199.00 now, and the new plan is $259.00.');
  assert.deepEqual([front.body.currentAmountCents, front.body.planAmountCents], [19900, 25900], 'the 2027 price, not last year’s');

  // Sending the list price as if it were typed does not get the front desk past the question.
  const typedList = await change(desk, kid, { toPlanId: adp, amountCents: 25900 });
  assert.deepEqual([typedList.status, typedList.body.error?.code, typedList.body.askManager], [409, 'price_required', true]);
  const typedOwn = await change(desk, kid, { toPlanId: adp, amountCents: 23900 });
  assert.deepEqual([typedOwn.status, typedOwn.body.error?.code], [403, 'price_right']);

  const lead = await change(manager, kid, { toPlanId: adp });
  assert.deepEqual([lead.status, lead.body.error?.code, lead.body.askManager], [409, 'price_required', false]);
  assert.equal(lead.body.error.message, 'Enter the agreed price. They pay $199.00 now, and the new plan is $259.00.');
  assert.deepEqual(await line(kid.schedule), { amount_cents: 18900, rate_2027_cents: 19900, rate_effective_on: plus(-1, DUE), billing_cadence: 'monthly', schedule_status: 'active', plan_name: 'Standard' }, 'nothing was changed by any of those');
  assert.equal((await w.rows('select 1 from membership_transfers')).length, 0);

  const seen = await change(manager, kid, { toPlanId: adp, amountCents: 24900, preview: true });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.deepEqual([seen.body.amountCents, seen.body.agreedPrice, seen.body.paysOnChangeDayCents, seen.body.nowPays, seen.body.fromPlanName, seen.body.movesSchool, seen.body.shared],
    [24900, true, 19900, 'a month', 'Standard', false, false]);
  // The server never adds an amount by itself: with no typed price the answer is a question, with one it is that price.
  const saved = await change(manager, kid, { toPlanId: adp, amountCents: 24900, expectedCents: 24900 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await line(kid.schedule)).amount_cents, 24900);
  const [entry] = await log('membership_changed', kid.membership);
  assert.deepEqual([entry.actor_email, entry.detail.amountCents, entry.detail.paidBeforeCents, entry.detail.priceAgreedBy, entry.detail.specialPrice],
    ['school_lead@example.test', 24900, 19900, 'school_lead@example.test', true]);
});

test('the question names both prices when the 2027 price begins between the next bill and the day of the change', async () => {
  const kid = await w.kid({ name: 'Ada', cents: 16900, dueOn: DUE });
  await price2027(kid, 17900, plus(20, DUE));
  const asked = await change(manager, kid, { toPlanId: adp, effectiveOn: plus(40, DUE), preview: true });
  assert.equal(asked.status, 409);
  assert.equal(asked.body.error.message, `Enter the agreed price. They pay $169.00 now and $179.00 from ${words(plus(20, DUE))}, and the new plan is $259.00.`);
  assert.equal(asked.body.currentAmountCents, 17900);
  // Changed today, before the 2027 price has begun, the question is about today's price.
  const today = await change(manager, kid, { toPlanId: adp, preview: true });
  assert.equal(today.body.error.message, 'Enter the agreed price. They pay $169.00 now, and the new plan is $259.00.');
});

test('the front desk still moves a student to a membership that costs the same or less', async () => {
  const kid = await w.kid({ name: 'Cy', planName: 'Athlete Development Program', cents: 25900, dueOn: DUE });
  const standard = await w.plan('waunakee', 'Standard', 18900);
  const down = await change(desk, kid, { toPlanId: standard });
  assert.equal(down.status, 200, JSON.stringify(down.body));
  assert.equal((await line(kid.schedule)).amount_cents, 18900);
});

test('a membership that costs more by the month on another rhythm also takes a manager, even when the next payment is smaller', async () => {
  const kid = await w.kid({ name: 'Ray', planName: 'Half Year', cents: 60000, cadence: 'every_6_months', dueOn: DUE });
  const monthly = await w.plan('waunakee', 'Monthly Plus', 12000);
  const asked = await change(desk, kid, { toPlanId: monthly });
  assert.deepEqual([asked.status, asked.body.error?.code, asked.body.askManager], [409, 'price_required', true]);
  assert.equal(asked.body.error.message, 'Ask a manager to set the agreed price. They pay $600.00 every 6 months now, and the new plan is $120.00 a month.');
});

// ---------------------------------------------------------------------------
// The bill as it was
// ---------------------------------------------------------------------------

test('a change keeps the old plan, amount, 2027 amount and rhythm, and puts nothing back by itself', async () => {
  const kid = await w.kid({ name: 'Gus', cents: 18900, cadence: 'every_4_weeks', dueOn: DUE });
  await price2027(kid, 19900, '2027-01-01');
  const saved = await change(manager, kid, { toPlanId: adp, amountCents: 24900 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const was = { fromPlanName: 'Standard', fromAmountCents: 18900, fromRate2027Cents: 19900, fromRateEffectiveOn: '2027-01-01', fromCadence: 'every_4_weeks', fromDiscountBps: 0 };
  for (const [key, value] of Object.entries(was)) assert.equal(saved.body.transfer[key], value, key);
  const row = await w.one(`select from_plan_name, from_amount_cents, from_rate_2027_cents, from_rate_effective_on::text as on, from_cadence from membership_transfers where membership_id = $1`, [kid.membership]);
  assert.deepEqual(row, { from_plan_name: 'Standard', from_amount_cents: 18900, from_rate_2027_cents: 19900, on: '2027-01-01', from_cadence: 'every_4_weeks' });
  // The bill has the new price and no 2027 price. Only the change row still knows what it was.
  assert.deepEqual([(await line(kid.schedule)).amount_cents, (await line(kid.schedule)).rate_2027_cents], [24900, null]);
  const read = await w.call(manager, 'GET', `/v1/memberships/${kid.membership}/lifecycle`);
  assert.deepEqual([read.body.transfers[0].fromAmountCents, read.body.transfers[0].fromRate2027Cents, read.body.transfers[0].toPlanName], [18900, 19900, 'Athlete Development Program']);
});

test('a waiting change keeps the bill as it was when saved, and again as it is on the morning it happens', async () => {
  const kid = await w.kid({ name: 'Ivy', cents: 18900, dueOn: DUE });
  const on = plus(30, DUE);
  const saved = await change(manager, kid, { toPlanId: adp, amountCents: 23900, effectiveOn: on });
  assert.deepEqual([saved.status, saved.body.waiting, saved.body.transfer.fromAmountCents], [200, true, 18900], JSON.stringify(saved.body));
  // The price goes up in between, the way the January increase does.
  await w.pool.query(`update imported_billing_schedules set amount_cents = 19900 where id = $1`, [kid.schedule]);
  assert.deepEqual(await applyDueTransfers(w.pool as any, on), { applied: 1, failed: [] });
  const row = await w.one(`select from_amount_cents, applied_at is not null as applied from membership_transfers where membership_id = $1`, [kid.membership]);
  assert.deepEqual(row, { from_amount_cents: 19900, applied: true });
  assert.equal((await line(kid.schedule)).amount_cents, 23900);
});

// ---------------------------------------------------------------------------
// A change that waits
// ---------------------------------------------------------------------------

test('a waiting change shows its saved price and who saved it, and another edit does not drop it without a yes', async () => {
  const kid = await w.kid({ name: 'Kit', cents: 18900, dueOn: DUE });
  const on = plus(60, DUE);
  const saved = await change(manager, kid, { toPlanId: adp, amountCents: 25900, effectiveOn: on });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const id = saved.body.transfer.transferId;

  const read = await w.call(desk, 'GET', `/v1/memberships/${kid.membership}/lifecycle`);
  const waiting = read.body.waitingChange;
  assert.deepEqual([waiting.transferId, waiting.planName, waiting.effectiveOn, waiting.amountCents, waiting.pays, waiting.savedBy],
    [id, 'Athlete Development Program', on, 25900, 'a month', 'school_lead@example.test']);

  // A tidy-up of the plan in between: another membership at the same price.
  const tidy = await w.plan('waunakee', 'Standard 2027', 18900);
  const looked = await change(desk, kid, { toPlanId: tidy, preview: true });
  assert.equal(looked.status, 200, JSON.stringify(looked.body));
  assert.deepEqual([looked.body.waitingChange.transferId, looked.body.waitingChange.amountCents], [id, 25900], 'the confirm screen is told');
  const blind = await change(desk, kid, { toPlanId: tidy });
  assert.deepEqual([blind.status, blind.body.error?.code, blind.body.waitingChange?.transferId], [409, 'change_waiting', id]);
  assert.equal(blind.body.error.message, `A change to Athlete Development Program on ${words(on)} is already saved, so cancel it first or confirm that this change takes its place.`);
  const wrong = await change(desk, kid, { toPlanId: tidy, replaceWaiting: kid.membership });
  assert.equal(wrong.body.error?.code, 'change_waiting');
  assert.deepEqual((await waitingRows(kid)).map(row => [row.id, row.amount_cents]), [[id, 25900]], 'the March change is still there');
  assert.equal((await w.one('select plan_id::text as id from memberships where id = $1', [kid.membership])).id !== tidy, true);

  // Saving the membership they already have used to delete the waiting change. It changes nothing now.
  const own = (await w.one('select plan_id::text as id from memberships where id = $1', [kid.membership])).id;
  const again = await change(desk, kid, { toPlanId: own });
  assert.deepEqual([again.status, again.body.idempotent, again.body.waitingChange?.transferId], [200, true, id]);
  assert.equal((await waitingRows(kid)).length, 1);

  const yes = await change(desk, kid, { toPlanId: tidy, replaceWaiting: id });
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
  assert.deepEqual([yes.body.replaced.transferId, yes.body.replaced.amountCents], [id, 25900]);
  assert.equal((await waitingRows(kid)).length, 0);
  const entries = await log('membership_changed', kid.membership);
  assert.deepEqual([entries[1].actor_email, entries[1].detail.replaced.transferId, entries[1].detail.replaced.amountCents, entries[1].detail.replaced.savedBy],
    ['front_desk@example.test', id, 25900, 'school_lead@example.test'], 'the history keeps what was replaced');
  // A yes for a change that is gone is not a yes for whatever is there now.
  const stale = await change(manager, kid, { toPlanId: adp, amountCents: 25900, replaceWaiting: id });
  assert.deepEqual([stale.status, stale.body.error?.code], [409, 'change_waiting']);
  assert.equal(stale.body.error.message, 'The change you saw is not waiting any more, so load the profile again and check the membership.');
});

test('a waiting change can be cancelled: the bill stays as it is and the history says who did it', async () => {
  const kid = await w.kid({ name: 'Kit', cents: 18900, dueOn: DUE });
  await price2027(kid, 19900, '2027-01-01');
  const on = plus(60, DUE);
  const id = (await change(manager, kid, { toPlanId: adp, amountCents: 25900, effectiveOn: on })).body.transfer.transferId;
  const before = await line(kid.schedule);

  assert.equal((await cancelChange(coach, kid, id)).status, 403);
  assert.equal((await cancelChange(desk, kid, id, {}, { MEMBERSHIP_LIFECYCLE_ENABLED: '0' })).status, 503);
  assert.equal((await waitingRows(kid)).length, 1);

  const done = await cancelChange(desk, kid, id, { reason: 'The family changed their mind' });
  assert.deepEqual([done.status, done.body.cancelled, done.body.planName, done.body.effectiveOn, done.body.amountCents, done.body.charged],
    [200, true, 'Athlete Development Program', on, 25900, false], JSON.stringify(done.body));
  assert.equal((await waitingRows(kid)).length, 0);
  assert.deepEqual(await line(kid.schedule), before, 'the price and the stored 2027 price are untouched');
  assert.deepEqual(await applyDueTransfers(w.pool as any, on), { applied: 0, failed: [] });
  assert.equal((await line(kid.schedule)).amount_cents, 18900, 'nothing changes on the day');
  const [entry] = await log('membership_change_cancelled', kid.membership);
  assert.deepEqual([entry.actor_email, entry.detail.transferId, entry.detail.planName, entry.detail.amountCents, entry.detail.savedBy, entry.detail.reason],
    ['front_desk@example.test', id, 'Athlete Development Program', 25900, 'school_lead@example.test', 'The family changed their mind']);

  const twice = await cancelChange(desk, kid, id);
  assert.deepEqual([twice.status, twice.body.error?.code], [404, 'not_found']);
  assert.equal(twice.body.error.message, 'That change is not waiting any more, so load the profile again to see the membership as it is now.');
  assert.equal((await w.call(desk, 'GET', `/v1/memberships/${kid.membership}/lifecycle`)).body.waitingChange, null);
});

test('one change waits for a membership: the database refuses a second, and two saves at the same moment leave one', async () => {
  const kid = await w.kid({ name: 'Lu', cents: 18900, dueOn: DUE });
  const other = await w.plan('waunakee', 'Standard 2027', 18900);
  const both = await Promise.all([
    change(desk, kid, { toPlanId: other, effectiveOn: plus(30, DUE) }),
    change(desk, kid, { toPlanId: other, effectiveOn: plus(31, DUE) }),
  ]);
  assert.deepEqual(both.map(out => out.status).sort(), [200, 409], JSON.stringify(both.map(out => out.body)));
  assert.equal(both.find(out => out.status === 409)!.body.error.code, 'change_waiting');
  assert.equal((await waitingRows(kid)).length, 1);
  await assert.rejects(
    w.pool.query(`insert into membership_transfers (membership_id, to_plan_id, to_location_id, effective_on, applied_at) values ($1, $2, 'waunakee', $3, null)`, [kid.membership, other, plus(40, DUE)]),
    (err: any) => err.code === '23505' && err.constraint === 'membership_transfers_one_waiting',
  );
});

// ---------------------------------------------------------------------------
// The other membership: an add-on
// ---------------------------------------------------------------------------

test('the answer lists the student’s other membership with its bill, and nothing ends unless staff ask', async () => {
  const kid = await w.kid({ name: 'Jo', cents: 18900, dueOn: DUE });
  const addOn = await second(kid);
  const seen = await change(manager, kid, { toPlanId: adp, amountCents: 23900, preview: true });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.deepEqual(seen.body.otherMemberships, [{
    membershipId: addOn.membership, planName: 'ADP Add-On', locationId: 'waunakee', status: 'active', addOn: true, canEnd: true,
    amountCents: 6000, pays: 'a month', nextBillOn: DUE, studentNames: 'Jo Sample', endsOn: null,
  }]);
  assert.deepEqual([seen.body.alsoEnd, seen.body.endsOn], [[], null]);

  const saved = await change(manager, kid, { toPlanId: adp, amountCents: 23900 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual([saved.body.ended, saved.body.willEnd], [[], []]);
  assert.equal(saved.body.otherMemberships[0].membershipId, addOn.membership, 'still listed after the save, so the screen can say it is still billed');
  assert.deepEqual([(await statusOf(addOn.membership)).status, (await line(addOn.schedule)).schedule_status], ['active', 'active']);
});

test('an add-on ends with the change in one save: its membership and bill stop, the student stays, and only the new price is charged', async () => {
  const kid = await w.kid({ name: 'Jo', cents: 18900, dueOn: DUE });
  const addOn = await second(kid);
  const seen = await change(manager, kid, { toPlanId: adp, amountCents: 23900, alsoEnd: [addOn.membership], preview: true });
  assert.deepEqual([seen.body.alsoEnd, seen.body.endsOn], [[{ membershipId: addOn.membership, planName: 'ADP Add-On' }], TODAY]);
  assert.equal((await statusOf(addOn.membership)).status, 'active', 'a preview ends nothing');

  const saved = await change(manager, kid, { toPlanId: adp, amountCents: 23900, alsoEnd: [addOn.membership] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.ended, [{ membershipId: addOn.membership, planName: 'ADP Add-On', endsOn: TODAY }]);
  assert.deepEqual(saved.body.otherMemberships, []);
  assert.deepEqual(await statusOf(addOn.membership), { status: 'cancelled', ends_on: TODAY });
  assert.equal((await line(addOn.schedule)).schedule_status, 'cancelled');
  assert.deepEqual(await statusOf(kid.membership), { status: 'active', ends_on: null });
  assert.equal((await w.one('select status::text as status from members where id = $1', [kid.member])).status, 'active', 'the student is not cancelled');
  assert.deepEqual([(await line(kid.schedule)).amount_cents, (await line(kid.schedule)).schedule_status], [23900, 'active']);
  const [ended] = await log('membership_ended_with_change', addOn.membership);
  assert.deepEqual([ended.actor_email, ended.detail.planName, ended.detail.withMembershipId, ended.detail.studentCancelled], ['school_lead@example.test', 'ADP Add-On', kid.membership, false]);
  assert.deepEqual((await log('membership_changed', kid.membership))[0].detail.alsoEnd, [addOn.membership]);

  await w.at(DUE).run();
  assert.equal(w.charges.length, 1, JSON.stringify(w.charges));
  assert.equal((await w.rows('select 1 from recurring_billing_items where schedule_id = $1', [addOn.schedule])).length, 0, 'the add-on is not billed again');
  assert.equal((await w.item(kid, DUE)).amount_cents, 23900);
});

test('with a change that waits, the add-on is billed until that day and ends that morning, and cancelling the change keeps it', async () => {
  const kid = await w.kid({ name: 'Jo', cents: 18900, dueOn: DUE });
  const addOn = await second(kid);
  const on = plus(45, DUE);
  const saved = await change(manager, kid, { toPlanId: adp, amountCents: 23900, effectiveOn: on, alsoEnd: [addOn.membership] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual([saved.body.ended, saved.body.willEnd], [[], [{ membershipId: addOn.membership, planName: 'ADP Add-On', endsOn: on }]]);
  assert.deepEqual([(await statusOf(addOn.membership)).status, (await line(addOn.schedule)).schedule_status], ['active', 'active']);
  const waiting = (await w.call(desk, 'GET', `/v1/memberships/${kid.membership}/lifecycle`)).body.waitingChange;
  assert.deepEqual(waiting.alsoEnd, [{ membershipId: addOn.membership, planName: 'ADP Add-On' }]);

  assert.deepEqual(await applyDueTransfers(w.pool as any, on), { applied: 1, failed: [] });
  assert.deepEqual(await statusOf(addOn.membership), { status: 'cancelled', ends_on: on });
  assert.equal((await line(addOn.schedule)).schedule_status, 'cancelled');
  assert.equal((await line(kid.schedule)).amount_cents, 23900);
  assert.equal((await log('membership_ended_with_change', addOn.membership))[0].actor_email, null, 'the morning job, not a person');

  const kept = await w.kid({ name: 'Mo', cents: 18900, dueOn: DUE });
  const keptAddOn = await second(kept);
  const later = await change(manager, kept, { toPlanId: adp, amountCents: 23900, effectiveOn: on, alsoEnd: [keptAddOn.membership] });
  assert.equal((await cancelChange(manager, kept, later.body.transfer.transferId)).status, 200);
  assert.deepEqual(await applyDueTransfers(w.pool as any, on), { applied: 0, failed: [] });
  assert.equal((await statusOf(keptAddOn.membership)).status, 'active');
});

test('only an add-on of these students can be ended this way', async () => {
  const kid = await w.kid({ name: 'Jo', cents: 18900, dueOn: DUE });
  const plain = await second(kid, { name: 'Fitboxing', cents: 4000 });
  const sibling = await w.kid({ name: 'Fay', family: kid.family, cents: 15000, dueOn: DUE });
  const sharedAddOn = await second(kid, { name: 'ADP Add-On', cents: 9000, alsoFor: sibling.member });
  const seen = await change(manager, kid, { toPlanId: adp, amountCents: 23900, preview: true });
  assert.deepEqual(seen.body.otherMemberships.map((one: any) => [one.planName, one.addOn, one.canEnd, one.studentNames]),
    [['ADP Add-On', true, false, 'Fay Sample, Jo Sample'], ['Fitboxing', false, false, 'Jo Sample']]);
  for (const id of [plain.membership, sharedAddOn.membership, sibling.membership, kid.membership]) {
    const out = await change(manager, kid, { toPlanId: adp, amountCents: 23900, alsoEnd: [id] });
    assert.deepEqual([out.status, out.body.error?.code], [400, 'bad_also_end'], id);
    assert.equal(out.body.error.message, 'One of the memberships to end is not an add-on of this student, so go back and pick again.');
  }
  assert.equal((await change(manager, kid, { toPlanId: adp, amountCents: 23900, alsoEnd: 'all' })).body.error?.code, 'bad_also_end');
  assert.deepEqual([(await statusOf(plain.membership)).status, (await statusOf(sharedAddOn.membership)).status, (await statusOf(sibling.membership)).status], ['active', 'active', 'active']);
  assert.equal((await w.rows('select 1 from membership_transfers')).length, 0);
});

test('a student already on the new membership can lose the add-on once a manager enters the price they pay', async () => {
  const kid = await w.kid({ name: 'Nia', planName: 'Athlete Development Program', cents: 25900, dueOn: DUE });
  const addOn = await second(kid);
  const noPrice = await change(manager, kid, { toPlanId: adp, alsoEnd: [addOn.membership] });
  assert.deepEqual([noPrice.status, noPrice.body.error?.code, noPrice.body.askManager], [409, 'price_required', false]);
  assert.equal(noPrice.body.error.message, 'They already have this membership, so to end the add-on a manager enters the price they pay from now on.');
  assert.equal((await statusOf(addOn.membership)).status, 'active');
  assert.equal((await change(desk, kid, { toPlanId: adp, amountCents: 25900, alsoEnd: [addOn.membership] })).body.error?.code, 'price_required');
  const done = await change(manager, kid, { toPlanId: adp, amountCents: 25900, alsoEnd: [addOn.membership] });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([(await statusOf(addOn.membership)).status, (await line(kid.schedule)).amount_cents], ['cancelled', 25900]);
});

// ---------------------------------------------------------------------------
// A shared membership
// ---------------------------------------------------------------------------

test('a shared membership needs a yes that names every student, and its bill never goes down without a manager’s price', async () => {
  const eli = await w.kid({ name: 'Eli', cents: 30000, dueOn: DUE });
  const fay = (await w.one(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Fay', 'Sample', 'active') returning id::text as id`, [eli.family])).id as string;
  await w.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [eli.membership, fay]);

  // ADP at $259 is less than the $300 the two pay together, so no price question used to be asked.
  const front = await change(desk, eli, { toPlanId: adp, preview: true });
  assert.deepEqual([front.status, front.body.error?.code, front.body.askManager], [409, 'price_required', true], JSON.stringify(front.body));
  const lead = await change(manager, eli, { toPlanId: adp });
  assert.deepEqual([lead.status, lead.body.error?.code, lead.body.askManager], [409, 'price_required', false]);

  const seen = await change(manager, eli, { toPlanId: adp, amountCents: 45000, preview: true });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.deepEqual([seen.body.shared, seen.body.students], [true, [{ memberId: eli.member, name: 'Eli Sample' }, { memberId: fay, name: 'Fay Sample' }]]);

  for (const named of [undefined, [], [eli.member], [eli.member, eli.membership]]) {
    const out = await change(manager, eli, { toPlanId: adp, amountCents: 45000, confirmStudents: named });
    assert.deepEqual([out.status, out.body.error?.code], [409, 'shared_membership'], JSON.stringify(named));
    assert.equal(out.body.error.message, 'Eli Sample and Fay Sample share this membership, so confirm the change for each of them by name.');
    assert.equal(out.body.students.length, 2);
  }
  assert.equal((await line(eli.schedule)).amount_cents, 30000);
  const yes = await change(manager, eli, { toPlanId: adp, amountCents: 45000, confirmStudents: [fay, eli.member] });
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
  assert.equal((await line(eli.schedule)).amount_cents, 45000);
  const [entry] = await log('membership_changed', eli.membership);
  assert.deepEqual([entry.detail.confirmedShared, entry.detail.students.slice().sort()], [true, [eli.member, fay].sort()]);
});

// ---------------------------------------------------------------------------
// What can be picked, and when
// ---------------------------------------------------------------------------

test('an add-on is never the new membership, but a student on one can still have its price fixed', async () => {
  const kid = await w.kid({ name: 'Kai', cents: 18900, dueOn: DUE });
  for (const name of ['ADP Add-On', 'ADP Addon', 'Legacy add on (old)', 'Team Add-Ons']) {
    assert.equal(isAddOnName(name), true, name);
    const plan = await w.plan('waunakee', name, 6000);
    const out = await change(owner, kid, { toPlanId: plan, amountCents: 6000 });
    assert.deepEqual([out.status, out.body.error?.code], [400, 'bad_plan'], name);
    assert.equal(out.body.error.message, `${name} is an add-on and not a membership, so pick the full membership the student is moving to.`);
  }
  for (const name of ['Standard', 'Additional Online Class', 'Madison', 'ADP']) assert.equal(isAddOnName(name), false, name);
  assert.equal((await line(kid.schedule)).amount_cents, 18900);
  // The add-on membership itself: a manager corrects what it bills, on the plan it already has.
  const addOn = await second(kid);
  const own = (await w.one('select plan_id::text as id from memberships where id = $1', [addOn.membership])).id;
  const fixed = await change(manager, addOn.membership, { toPlanId: own, amountCents: 5000 });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
  assert.equal((await line(addOn.schedule)).amount_cents, 5000);
});

test('a plan named with ADP or Legacy and Unlimited is a real membership', async () => {
  const kid = await w.kid({ name: 'Uma', cents: 18900, dueOn: DUE });
  for (const name of ['2027 ADP Unlimited', 'Legacy Unlimited']) {
    const plan = await w.plan('waunakee', name, 27900);
    // The price of a Legacy membership is the owner's alone (Dec 29 2026), so the manager is stopped there and the owner goes on.
    const legacy = /legacy/i.test(name);
    if (legacy) assert.equal((await change(manager, kid, { toPlanId: plan, amountCents: 27900, preview: true })).body.error?.code, 'legacy_owner_price');
    const out = await change(legacy ? owner : manager, kid, { toPlanId: plan, amountCents: 27900, preview: true });
    assert.equal(out.status, 200, name + ' ' + JSON.stringify(out.body));
  }
  const stored = (await w.one(
    `insert into plans (location_id, name, program, amount_cents, interval, membership_frequency, tier) values ('waunakee', 'Athlete Unlimited', 'taekwondo', 27900, 'monthly', 'unlimited', 'adp') returning id::text as id`)).id;
  assert.equal((await change(manager, kid, { toPlanId: stored, amountCents: 27900 })).status, 200);
  // A tier still belongs to the martial-arts programs only.
  const ninja = (await w.one(
    `insert into plans (location_id, name, program, amount_cents, interval, tier) values ('waunakee', 'Ninja Legacy', 'goninja', 9900, 'monthly', 'legacy') returning id::text as id`)).id;
  assert.equal((await change(manager, kid, { toPlanId: ninja, amountCents: 9900 })).body.error?.code, 'bad_plan');
});

test('a day before today or a day that does not exist is refused before anything is read or saved', async () => {
  const kid = await w.kid({ name: 'Dee', cents: 18900, dueOn: DUE });
  const other = await w.plan('waunakee', 'Standard 2027', 18900);
  const past = await change(desk, kid, { toPlanId: other, effectiveOn: plus(-1) });
  assert.deepEqual([past.status, past.body.error?.code, past.body.error?.message], [400, 'bad_date', 'The start date is before today, so pick today or a later day.']);
  // The typo the review found: last year instead of next year.
  assert.equal((await change(desk, kid, { toPlanId: other, effectiveOn: '2026-03-01', preview: true })).body.error?.code, 'bad_date');
  for (const day of ['2027-02-31', '2027-13-01', '2027-06-31', '03/01/2027', '2027-3-1']) {
    const out = await change(desk, kid, { toPlanId: other, effectiveOn: day });
    assert.deepEqual([out.status, out.body.error?.code, out.body.error?.message], [400, 'bad_date', 'That start date is not a real day, so pick the day again.'], day);
  }
  assert.equal((await w.rows('select 1 from membership_transfers')).length, 0);
  assert.equal((await change(desk, kid, { toPlanId: other, effectiveOn: TODAY })).status, 200);
});

test('a replaced membership, a membership with two running bills, and a login without payments at the school are stopped', async () => {
  const other = await w.plan('waunakee', 'Standard 2027', 18900);
  const old = await w.kid({ name: 'Old', cents: 18900, dueOn: DUE, status: 'superseded' });
  const replaced = await change(owner, old, { toPlanId: other });
  assert.deepEqual([replaced.status, replaced.body.error?.code], [409, 'bad_transition']);
  assert.equal(replaced.body.error.message, 'This membership was replaced by a newer one, so open the membership the student has now and change that one.');

  const two = await w.kid({ name: 'Two', cents: 18900, dueOn: DUE });
  const extra = (await w.one(
    `insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
     values ('waunakee', 'waunakee', 'gd-extra', $1, 'ADP Add-On', 6000, 'monthly', 'active', 'card', $2::date, $2::date) returning id::text as id`, [two.membership, DUE])).id;
  for (const body of [{ preview: true }, {}, { amountCents: 25900 }]) {
    const out = await change(owner, two, { toPlanId: adp, ...body });
    assert.deepEqual([out.status, out.body.error?.code], [409, 'two_bills'], JSON.stringify(body));
    assert.equal(out.body.error.message, 'This membership has two billing schedules, so ask an owner to stop one on the Billing run page before you change it.');
  }
  assert.deepEqual([(await line(two.schedule)).amount_cents, (await line(extra)).amount_cents, (await line(extra)).plan_name], [18900, 6000, 'ADP Add-On'], 'neither bill was rewritten');
  // A second bill that turns up while a change waits: the morning job leaves the change waiting and reports it.
  const late = await w.kid({ name: 'Late', cents: 18900, dueOn: DUE });
  const on = plus(30, DUE);
  const waitingId = (await change(owner, late, { toPlanId: adp, amountCents: 25900, effectiveOn: on })).body.transfer.transferId;
  const lateExtra = (await w.one(
    `insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
     values ('waunakee', 'waunakee', 'gd-late', $1, 'ADP Add-On', 6000, 'monthly', 'active', 'card', $2::date, $2::date) returning id::text as id`, [late.membership, DUE])).id;
  assert.deepEqual(await applyDueTransfers(w.pool as any, on), { applied: 0, failed: [waitingId] });
  assert.deepEqual([(await line(late.schedule)).amount_cents, (await line(lateExtra)).amount_cents, (await waitingRows(late)).length], [18900, 6000, 1]);
  // It is not left unseen. One history line a day says why, however often the job runs that day.
  assert.deepEqual(await applyDueTransfers(w.pool as any, on), { applied: 0, failed: [waitingId] });
  const notMade = await log('membership_change_not_made', late.membership);
  assert.deepEqual(notMade.map(row => row.detail), [{ transferId: waitingId, on, why: 'two_bills', charged: false }]);
  // And the billing run asks its two-schedules question for both bills, where an owner can stop one. They are not just skipped.
  await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = $2::date, gymdesk_next_bill_on = $2::date where membership_id = $1`, [late.membership, on]);
  const asked = (await planBillingRun(w.pool as any, { on, locationIds: ['waunakee'] })).lines.filter(row => row.membershipId === late.membership && row.dueOn === on);
  assert.deepEqual(asked.map(row => [row.action, row.reason]), [['decide', 'two_schedules'], ['decide', 'two_schedules']]);
  // Once one is stopped the change is made the next time the job runs.
  await w.pool.query(`update imported_billing_schedules set schedule_status = 'cancelled' where id = $1`, [lateExtra]);
  assert.deepEqual(await applyDueTransfers(w.pool as any, on), { applied: 1, failed: [] });
  assert.equal((await line(late.schedule)).amount_cents, 25900);

  // The screen hides the button from this login. The router answers a request sent by hand as if the membership
  // were not there, and the change itself refuses too when it is reached another way.
  const kid = await w.kid({ name: 'Pax', cents: 18900, dueOn: DUE });
  const limited = { role: 'staff', platformRole: 'school_lead', email: 'east-lead@example.test', locationIds: ['waunakee', 'eastmad'], canFinance: true, access: { revenue: true, billing: true }, moneySchools: ['eastmad'] };
  const byHand = await change(w.login(limited), kid, { toPlanId: adp, amountCents: 100 });
  assert.deepEqual([byHand.status, byHand.body.error?.code], [404, 'not_found'], JSON.stringify(byHand.body));
  const actor = { ...limited, familyIds: [], memberId: null, exp: 9e9 } as any;
  const direct = (membershipId: string, body: Record<string, unknown>) => transferMembership(w.pool as any, ENV as any, { actor, membershipId, ...body });
  await assert.rejects(direct(kid.membership, { toPlanId: adp, amountCents: 100 }), (err: any) => err.status === 403 && err.code === 'no_money_here');
  const east = await w.kid({ name: 'Eve', location: 'eastmad', cents: 18900, dueOn: DUE });
  await assert.rejects(direct(east.membership, { toPlanId: adp, toLocationId: 'waunakee', amountCents: 100 }), (err: any) => err.status === 403 && err.code === 'no_money_here',
    'nor a move into a school where it has no payments');
  assert.equal((await line(kid.schedule)).amount_cents, 18900);
});

test('a bill that came in paused is part of the price question', async () => {
  const kid = await w.kid({ name: 'Paz', planCents: 18900, cents: 15000, dueOn: DUE });
  await w.pool.query(`update imported_billing_schedules set schedule_status = 'paused' where id = $1`, [kid.schedule]);
  const asked = await change(desk, kid, { toPlanId: adp });
  assert.deepEqual([asked.status, asked.body.error?.code, asked.body.currentAmountCents], [409, 'price_required', 15000], JSON.stringify(asked.body));
  assert.equal((await line(kid.schedule)).amount_cents, 15000, 'and it is not rewritten without an answer');
});

test('a preview says when the student and the bill move to another school', async () => {
  const kid = await w.kid({ name: 'Sol', cents: 18900, dueOn: DUE });
  const east = await w.plan('eastmad', 'Standard', 18900);
  const seen = await change(manager, kid, { toPlanId: east, toLocationId: 'eastmad', amountCents: 18900, preview: true });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.deepEqual([seen.body.movesSchool, seen.body.fromLocationId, seen.body.toLocationId], [true, 'waunakee', 'eastmad']);
});

test('a paused bill beside the running one stops nothing: the change is saved, and one that waits is made that morning', async () => {
  // The billing run charges only the running bill, so this membership is billed normally today.
  const pausedBeside = async (name: string) => {
    const kid = await w.kid({ name, cents: 18900, dueOn: DUE });
    const paused = (await w.one(
      `insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
       values ('waunakee', 'waunakee', $3, $1, 'Standard', 17900, 'monthly', 'paused', 'card', $2::date, $2::date) returning id::text as id`, [kid.membership, DUE, 'gd-paused-' + name])).id as string;
    return { kid, paused };
  };
  const now = await pausedBeside('Uma');
  const other = await w.plan('waunakee', 'Standard 2027', 18900);
  // A move at the same price, by the front desk, as before.
  assert.equal((await change(desk, now.kid, { toPlanId: other, preview: true })).status, 200);
  // The price question reads the running bill, not the paused one.
  const asked = await change(manager, now.kid, { toPlanId: adp });
  assert.deepEqual([asked.body.error?.code, asked.body.currentAmountCents], ['price_required', 18900], JSON.stringify(asked.body));
  const saved = await change(manager, now.kid, { toPlanId: adp, amountCents: 23900 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual([(await line(now.kid.schedule)).amount_cents, (await line(now.paused)).schedule_status], [23900, 'paused'], 'the running bill has the new price and the other one stays paused');

  // A change saved for a later day, the way the live Worker saves it.
  const later = await pausedBeside('Vik');
  const on = plus(30, DUE);
  assert.equal((await change(manager, later.kid, { toPlanId: adp, amountCents: 23900, effectiveOn: on })).status, 200);
  assert.deepEqual(await applyDueTransfers(w.pool as any, on), { applied: 1, failed: [] });
  assert.deepEqual([(await line(later.kid.schedule)).amount_cents, (await waitingRows(later.kid)).length], [23900, 0]);
  // A bill due that day is charged once, at the new price. Before, the change stayed waiting and the bill was skipped.
  await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = $2::date, gymdesk_next_bill_on = $2::date where membership_id = $1`, [later.kid.membership, on]);
  await w.at(on).run();
  assert.deepEqual(w.charges.filter(charge => charge.profile === later.kid.profile).map(charge => charge.cents), [23900]);
});

test('a change cancelled while the morning job waits for it is not made, and two runs of the job make it once', async () => {
  const kid = await w.kid({ name: 'Ben', cents: 18900, dueOn: DUE });
  const on = plus(30, DUE);
  const saved = await change(manager, kid, { toPlanId: adp, amountCents: 23900, effectiveOn: on });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  // The cancel route holds the membership, takes the waiting row away and lets go. The job has read its list by then.
  const client = await w.pool.connect();
  await client.query('begin');
  await client.query(`select 1 from memberships where id = $1 for update`, [kid.membership]);
  const job = applyDueTransfers(w.pool as any, on);
  await new Promise(done => setTimeout(done, 400));
  await client.query(`delete from membership_transfers where id = $1 and applied_at is null`, [saved.body.transfer.transferId]);
  await client.query('commit');
  client.release();
  assert.deepEqual(await job, { applied: 0, failed: [] }, 'left alone, and not a failure');
  assert.deepEqual(await line(kid.schedule), { amount_cents: 18900, rate_2027_cents: null, rate_effective_on: null, billing_cadence: 'monthly', schedule_status: 'active', plan_name: 'Standard' });
  assert.equal((await w.one(`select p.name from memberships ms join plans p on p.id = ms.plan_id where ms.id = $1`, [kid.membership])).name, 'Standard');

  const twice = await w.kid({ name: 'Bea', cents: 18900, dueOn: DUE });
  const id = (await change(manager, twice, { toPlanId: adp, amountCents: 23900, effectiveOn: on })).body.transfer.transferId;
  const hold = await w.pool.connect();
  await hold.query('begin');
  await hold.query(`select 1 from memberships where id = $1 for update`, [twice.membership]);
  const runs = [applyDueTransfers(w.pool as any, on), applyDueTransfers(w.pool as any, on)];
  await new Promise(done => setTimeout(done, 400));
  await hold.query('commit');
  hold.release();
  const out = await Promise.all(runs);
  assert.deepEqual(out.map(run => run.applied).sort(), [0, 1], JSON.stringify(out));
  assert.deepEqual(out.flatMap(run => run.failed), []);
  // The bill as it was is still on the change. A second write would have put the new plan and price there.
  assert.deepEqual(await w.one(`select from_plan_name, from_amount_cents from membership_transfers where id = $1`, [id]), { from_plan_name: 'Standard', from_amount_cents: 18900 });
});

test('a student with no bill is not put on a full price by the change alone: a manager says what they pay', async () => {
  // A prepaid student, or one whose bill was stopped. What a prepaid family pays is not decided, so nothing is picked here.
  const kid = await w.kid({ name: 'Noa', cents: 18900, dueOn: DUE, schedule: false });
  for (const body of [{ preview: true }, {}, { amountCents: 25900 }]) {
    const front = await change(desk, kid, { toPlanId: adp, ...body });
    assert.deepEqual([front.status, front.body.error?.code, front.body.askManager], [409, 'price_required', true], JSON.stringify(front.body));
    assert.equal(front.body.error.message, 'Ask a manager to set the agreed price. They have no bill now, and the new plan is $259.00.');
    assert.deepEqual([front.body.currentAmountCents, front.body.planAmountCents], [null, 25900]);
  }
  const lead = await change(manager, kid, { toPlanId: adp });
  assert.deepEqual([lead.status, lead.body.error?.code, lead.body.askManager], [409, 'price_required', false]);
  assert.equal(lead.body.error.message, 'Enter the agreed price. They have no bill now, and the new plan is $259.00.');
  assert.equal((await w.rows(`select 1 from imported_billing_schedules where membership_id = $1`, [kid.membership])).length, 0, 'no bill was started');
  assert.equal((await w.rows('select 1 from membership_transfers')).length, 0);
  // A student still on a trial has no bill and gets none from a change, so nobody is asked.
  const trial = await w.kid({ name: 'Tia', cents: 18900, dueOn: DUE, schedule: false, status: 'trial' });
  assert.equal((await change(desk, trial, { toPlanId: await w.plan('waunakee', 'Basic', 17900), preview: true })).status, 200);
  // A trial is somebody new, and nobody starts in an upgraded program (Dec 29 2026).
  assert.equal((await change(desk, trial, { toPlanId: adp, preview: true })).body.error?.code, 'upgrade_only');
  // With the manager's price the change is saved as before.
  const saved = await change(manager, kid, { toPlanId: adp, amountCents: 20900 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual((await w.rows(`select amount_cents, schedule_status from imported_billing_schedules where membership_id = $1`, [kid.membership])), [{ amount_cents: 20900, schedule_status: 'active' }]);
});

test('the answer names the rhythm the bill will really have, not the one on the plan', async () => {
  // Loaded from GymDesk: the plan says a month, the bill is every 2 weeks. A change between two such plans keeps the bill's rhythm.
  const kid = await w.kid({ name: 'Ren', cents: 9500, planCents: 18900, cadence: 'monthly', dueOn: DUE });
  await w.pool.query(`update imported_billing_schedules set billing_cadence = 'every_2_weeks' where id = $1`, [kid.schedule]);
  const same = (await w.one(`select plan_id::text as id from memberships where id = $1`, [kid.membership])).id;
  // An agreed price on the membership they have.
  const seen = await change(manager, kid, { toPlanId: same, amountCents: 9900, preview: true });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.deepEqual([seen.body.pays, seen.body.nowPays, seen.body.amountCents], ['every 2 weeks', 'every 2 weeks', 9900]);
  // An old plan that is not for sale, also a month by its name: the bill stays every 2 weeks.
  const old = (await w.one(
    `insert into plans (location_id, name, program, amount_cents, interval, offered) values ('waunakee', 'Standard 2025', 'taekwondo', 9500, 'monthly', false) returning id::text as id`)).id;
  const kept = await change(desk, kid, { toPlanId: old, preview: true });
  assert.deepEqual([kept.status, kept.body.pays], [200, 'every 2 weeks'], JSON.stringify(kept.body));
  const on = plus(20, DUE);
  const saved = await change(manager, kid, { toPlanId: same, amountCents: 9900, effectiveOn: on });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const again = await change(manager, kid, { toPlanId: same, amountCents: 9700, preview: true });
  assert.deepEqual([again.body.waitingChange.amountCents, again.body.waitingChange.pays], [9900, 'every 2 weeks']);
  const profile = await w.call(manager, 'GET', '/v1/desk/members/' + kid.member);
  const row = (profile.body.memberships || []).find((one: any) => one.id === kid.membership);
  assert.deepEqual([row?.changeCents, row?.changePays], [9900, 'every 2 weeks'], JSON.stringify(profile.body.memberships));
  assert.deepEqual(await applyDueTransfers(w.pool as any, on), { applied: 1, failed: [] });
  assert.deepEqual([(await line(kid.schedule)).amount_cents, (await line(kid.schedule)).billing_cadence], [9900, 'every_2_weeks'], 'and that is what the save does');
  // A plan the school sells now is right about its rhythm, so the bill takes it and the answer says so.
  const sold = (await w.one(
    `insert into plans (location_id, name, program, amount_cents, interval, offered, public_sale) values ('waunakee', 'Standard 2027 monthly', 'taekwondo', 9000, 'monthly', true, true) returning id::text as id`)).id;
  const moved = await change(manager, kid, { toPlanId: sold, amountCents: 20000, preview: true });
  assert.deepEqual([moved.status, moved.body.pays, moved.body.nowPays], [200, 'a month', 'every 2 weeks'], JSON.stringify(moved.body));
});

// ---------------------------------------------------------------------------
// Migration 278. Last in this file: it takes the columns away and puts them back.
// ---------------------------------------------------------------------------

test('migration 278 runs twice, stops on two waiting changes, and a database without it still changes a membership', async () => {
  const read = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
  const up = read('278_membership_change_before.sql');
  const undo = read('undo/278_membership_change_before.sql');
  const columns = async () => (await w.rows(
    `select column_name from information_schema.columns where table_name = 'membership_transfers' and (column_name like 'from\_%cents' or column_name in ('from_plan_name', 'from_rate_effective_on', 'from_discount_bps', 'from_cadence', 'also_end_membership_ids'))`)).length;
  try {
    await w.pool.query(up);
    await w.pool.query(up);
    assert.equal(await columns(), 7);

    // The undo keeps what is written nowhere else.
    const kid = await w.kid({ name: 'Jo', cents: 18900, dueOn: DUE });
    const addOn = await second(kid);
    const waiting = await change(manager, kid, { toPlanId: adp, amountCents: 23900, effectiveOn: plus(30, DUE), alsoEnd: [addOn.membership] });
    await assert.rejects(w.pool.query(undo), /Keep 278\. A waiting change ends an add-on with it\./);
    assert.equal((await cancelChange(manager, kid, waiting.body.transfer.transferId)).status, 200);
    assert.equal((await change(manager, kid, { toPlanId: adp, amountCents: 23900 })).status, 200);
    await assert.rejects(w.pool.query(undo), /Keep 278\. A change holds the bill as it was before\./);
    assert.equal(await columns(), 7);

    await w.pool.query('truncate membership_transfers');
    await w.pool.query(undo);
    await w.pool.query(undo);
    assert.equal(await columns(), 0);

    // The new Worker on a database from before 278: a change still saves, waits, is read, is cancelled, and happens.
    const old = await w.kid({ name: 'Ola', cents: 18900, dueOn: DUE });
    const on = plus(30, DUE);
    const later = await change(manager, old, { toPlanId: adp, amountCents: 23900, effectiveOn: on });
    assert.deepEqual([later.status, later.body.waiting, later.body.transfer.fromAmountCents, later.body.transfer.alsoEnd], [200, true, null, []], JSON.stringify(later.body));
    const read278 = await w.call(manager, 'GET', `/v1/memberships/${old.membership}/lifecycle`);
    assert.deepEqual([read278.status, read278.body.waitingChange.amountCents, read278.body.waitingChange.alsoEnd], [200, 23900, []]);
    assert.equal((await cancelChange(manager, old, later.body.transfer.transferId)).status, 200);
    await change(manager, old, { toPlanId: adp, amountCents: 23900, effectiveOn: on });
    assert.deepEqual(await applyDueTransfers(w.pool as any, on), { applied: 1, failed: [] });
    assert.equal((await line(old.schedule)).amount_cents, 23900);
    assert.equal((await change(manager, old, { toPlanId: await w.plan('waunakee', 'Standard', 18900) })).status, 200, 'and one that happens today');

    // Two waiting changes from before the rule: 278 stops, and runs once one of them is gone.
    const other = await w.plan('waunakee', 'Standard 2027', 18900);
    for (const days of [40, 50]) {
      await w.pool.query(`insert into membership_transfers (membership_id, to_plan_id, to_location_id, effective_on, applied_at) values ($1, $2, 'waunakee', $3, null)`, [old.membership, other, plus(days, DUE)]);
    }
    await assert.rejects(w.pool.query(up), /STOP\. A membership has two waiting changes\./);
    assert.equal((await w.rows(`select 1 from pg_indexes where indexname = 'membership_transfers_one_waiting'`)).length, 0);
    await w.pool.query(`delete from membership_transfers where membership_id = $1 and applied_at is null and effective_on = $2`, [old.membership, plus(50, DUE)]);
  } finally {
    await w.pool.query('delete from membership_transfers where applied_at is null and id not in (select min(id::text)::uuid from membership_transfers where applied_at is null group by membership_id)');
    await w.pool.query(up);
  }
  assert.equal(await columns(), 7);
  assert.equal((await w.rows(`select 1 from pg_indexes where indexname = 'membership_transfers_one_waiting'`)).length, 1);
});
