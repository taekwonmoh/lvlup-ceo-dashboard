/**
 * Holds, cancels, plan and school changes, sign-ups, and GymDesk loads on a real database:
 * each must leave the member's billing schedule agreeing with the membership.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { handleBillingActions } from '../src/billing-actions.ts';
import { moveBillingDay } from '../src/billing-schedule.ts';
import { runDailyJobs, endFinishedHolds } from '../src/daily-jobs.ts';
import { chicagoToday } from '../src/dates.ts';
import { convertWithPlan } from '../src/conversion-enroll.ts';
import { enrollFamily } from '../src/family-enroll.ts';
import {
  fillMonthEndAnchors, importBillingSchedules, importStaging, supersedeImportedMemberships, type StagingMember,
} from '../src/import-job.ts';
import { withTx } from '../src/query.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_billing_schedule_test'); });
after(async () => { await w.pool.end(); });
beforeEach(() => w.reset());

// These screens use today's real date.
const TODAY = chicagoToday();
const plus = (days: number, from = TODAY) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
const monthsAfter = (date: string, months: number) => {
  const [y, m, d] = date.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
};
const schedule = (kid: Kid) => w.one(
  `select schedule_status as status, amount_cents, location_id, plan_name, billing_cadence, crm_next_bill_on::text as next, crm_date_owned, crm_amount_owned, discount_bps from imported_billing_schedules where id = $1`, [kid.schedule]);
const membership = (kid: Kid) => w.one(
  `select ms.status::text as status, ms.location_id, ms.next_bill_on::text as next, ms.ends_on::text as ends_on, ms.anchor_day, p.name as plan from memberships ms join plans p on p.id = ms.plan_id where ms.id = $1`, [kid.membership]);
const student = async (kid: Kid) => (await w.one('select status::text as status from members where id = $1', [kid.member])).status;
const post = async (path: string, body: unknown, status = 200, who = w.login()) => {
  const out = await w.call(who, 'POST', path, body);
  assert.equal(out.status, status, JSON.stringify(out.body));
  return out.body;
};

test('a hold with an end date moves the bill, and ending it early moves it back', async () => {
  const kid = await w.kid({ dueOn: plus(10) });
  const made = await post(`/v1/memberships/${kid.membership}/freeze`, { startOn: plus(5), endOn: plus(20), reason: 'travel' }, 201);
  assert.equal(await w.nextBill(kid), monthsAfter(plus(10), 1));
  assert.equal((await schedule(kid)).crm_date_owned, true);
  await post(`/v1/memberships/${kid.membership}/freeze/${made.freeze.freezeId}/cancel`, {});
  assert.equal(await w.nextBill(kid), plus(10));
});

test('a shift hold moves the billing day, and undoing it puts the day back', async () => {
  const due = '2027-02-28';
  const kid = await w.kid({ dueOn: due, anchor: 31 });
  const made = await post(`/v1/memberships/${kid.membership}/freeze`, { startOn: '2027-02-20', endOn: '2027-03-01', billingMode: 'shift' }, 201);
  const moved = await w.nextBill(kid);
  assert.ok(moved > '2027-03-01', moved);
  assert.equal((await membership(kid)).anchor_day, Number(moved.slice(8)));
  await post(`/v1/memberships/${kid.membership}/freeze/${made.freeze.freezeId}/cancel`, {});
  assert.deepEqual([await w.nextBill(kid), (await membership(kid)).anchor_day], [due, 28]);
});

test('an open hold stops billing until someone presses Resume, and nobody pays for the months away', async () => {
  const kid = await w.kid({ dueOn: plus(3) });
  await post('/v1/members/pipeline/hold', { memberId: kid.member, reason: 'injury' });
  assert.equal(await student(kid), 'hold');
  const run = await w.at(plus(3)).run();
  assert.equal(run.chargedCount, 0);
  assert.equal(await w.nextBill(kid), plus(3), 'the date waits');
  await post('/v1/members/pipeline/resume', { memberId: kid.member });
  assert.deepEqual([await student(kid), (await membership(kid)).status, await w.nextBill(kid)], ['active', 'active', plus(3)]);
});

test('coming back moves the bill the same way from the pipeline and from the membership page', async () => {
  // Thirty-five days on hold: the bill that fell inside is moved, not charged on the first day back.
  const next: (string | null)[] = [];
  for (const path of ['pipeline', 'membership']) {
    const kid = await w.kid({ dueOn: plus(3) });
    if (path === 'pipeline')
      await post('/v1/members/pipeline/hold', { memberId: kid.member, reason: 'injury' });
    else await post(`/v1/memberships/${kid.membership}/freeze`, { startOn: TODAY, indefinite: true, reason: 'injury' }, 201);
    await w.pool.query(`update holds set start_on = $2::date where membership_id = $1`, [kid.membership, plus(-35)]);
    await w.pool.query(`update membership_freezes set start_on = $2::date where membership_id = $1`, [kid.membership, plus(-35)]);
    await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = $2::date, gymdesk_next_bill_on = $2::date where id = $1`, [kid.schedule, plus(-32)]);
    if (path === 'pipeline') await post('/v1/members/pipeline/resume', { memberId: kid.member });
    else await post(`/v1/memberships/${kid.membership}/resume`, {});
    next.push(await w.nextBill(kid));
    assert.equal((await membership(kid)).status, 'active');
  }
  assert.equal(next[0], next[1]);
  assert.ok(String(next[0]) >= TODAY, String(next[0]));

  // Put on hold from one page and brought back from the other: the student is not left on hold.
  const kid = await w.kid({ dueOn: plus(3) });
  await post('/v1/members/pipeline/hold', { memberId: kid.member, reason: 'injury' });
  await post(`/v1/memberships/${kid.membership}/resume`, {});
  assert.deepEqual([await student(kid), (await membership(kid)).status, await w.nextBill(kid)], ['active', 'active', plus(3)]);
});

test('a hold request moves the bill when it is approved, and back when that is turned down', async () => {
  const kid = await w.kid({ dueOn: plus(10) });
  const hold = (await w.one(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, $2, $3, 'travel', 'requested') returning id::text as id`, [kid.membership, plus(5), plus(20)])).id;
  await post(`/v1/holds/${hold}/decision`, { decision: 'approved' });
  assert.equal(await w.nextBill(kid), monthsAfter(plus(10), 1));
  await post(`/v1/holds/${hold}/decision`, { decision: 'denied' });
  assert.equal(await w.nextBill(kid), plus(10));
});

test('a hold with an end date ends by itself, and an open one does not', async () => {
  const dated = await w.kid({ dueOn: plus(5) });
  const open = await w.kid({ dueOn: plus(5) });
  await post('/v1/members/pipeline/hold', { memberId: dated.member, reason: 'travel', resumeOn: plus(20) });
  await post('/v1/members/pipeline/hold', { memberId: open.member, reason: 'travel' });
  assert.equal((await endFinishedHolds(w.pool as any, plus(10))).ended, 0);
  assert.deepEqual(await endFinishedHolds(w.pool as any, plus(21)), { ended: 1, failed: [] });
  assert.deepEqual([await student(dated), (await membership(dated)).status, await student(open)], ['active', 'active', 'hold']);
  assert.equal(await w.nextBill(dated), monthsAfter(plus(5), 1));
});

test('cancelling on the Members list stops the charge the same day', async () => {
  const kid = await w.kid({ dueOn: TODAY });
  await w.startOn('waunakee', TODAY);
  const shared = await w.kid({ dueOn: TODAY });
  const sibling = (await w.one(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Bo', 'Sample', 'active') returning id::text as id`, [shared.family])).id;
  await w.pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [shared.membership, sibling]);
  await post('/v1/members/pipeline/cancel', { memberId: kid.member, reason: 'moving' });
  assert.deepEqual([(await membership(kid)).status, (await schedule(kid)).status, (await membership(kid)).next], ['cancelled', 'cancelled', null]);
  const other = await post('/v1/members/pipeline/cancel', { memberId: shared.member, reason: 'moving' });
  assert.deepEqual(other.sharedMembershipIds, [shared.membership]);
  assert.equal((await membership(shared)).status, 'active', 'the brother is still on it');
  await w.at(TODAY).run();
  assert.deepEqual(w.charges.map(charge => charge.profile), [shared.profile]);
});

test('a later cancel date keeps access through that day and takes no further bill', async () => {
  const kid = await w.kid({ dueOn: plus(5) });
  await w.startOn('waunakee', TODAY);
  const saved = await post('/v1/members/pipeline/cancel', { memberId: kid.member, reason: 'moving', canceledOn: plus(40) });
  assert.deepEqual([saved.scheduled, await student(kid), (await membership(kid)).status], [true, 'active', 'pending_cancel']);
  assert.equal((await membership(kid)).next, null);
  await w.at(plus(5)).run();
  assert.equal(w.charges.length, 0);
  w.at(plus(40));
  const jobs = await runDailyJobs(w.pool as any, ENV as any, w.deps());
  assert.deepEqual(jobs.map(job => [job.job, job.status]), [['transfers', 'done'], ['cancellations', 'done'], ['holds', 'done'], ['family_referrals', 'done'], ['desk_bills', 'done'], ['billing', 'done'], ['payment_sweep', 'done'], ['shop_discounts', 'done'], ['event_orders', 'done'], ['party_orders', 'done'], ['camp_orders', 'done'], ['refund_sweep', 'done'], ['sale_receipts', 'done'], ['signup_emails', 'done'], ['returns_check', 'done'], ['removed_cards', 'done'], ['weekly_classes', 'done'], ['shop_stock', 'done']]);
  assert.deepEqual([await student(kid), (await membership(kid)).status, (await schedule(kid)).status, w.charges.length], ['cancelled', 'cancelled', 'cancelled', 0]);
  assert.equal((await w.one(`select actor_email from audit_log where action = 'cancel_executed'`)).actor_email, 'system:daily-jobs');
});

test('coming back brings back only the last plan, with the next regular bill date', async () => {
  const kid = await w.kid({ dueOn: plus(-40) });
  const old = await w.one(
    `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on, ends_on) select family_id, location_id, plan_id, 'cancelled', '2020-01-01', '2020-01-01', '2021-01-01' from memberships where id = $1 returning id::text as id`, [kid.membership]);
  await w.pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [old.id, kid.member]);
  await post('/v1/members/pipeline/cancel', { memberId: kid.member, reason: 'break' });
  const back = await post('/v1/members/pipeline/reactivate', { memberId: kid.member });
  assert.ok(back.nextBillOn > TODAY);
  assert.deepEqual([(await schedule(kid)).status, await w.nextBill(kid), (await membership(kid)).status], ['active', back.nextBillOn, 'active']);
  assert.equal(back.nextBillOn.slice(8), monthsAfter(plus(-40), 2).slice(8));
  assert.equal((await w.one('select status::text as status from memberships where id = $1', [old.id])).status, 'cancelled');
});

test('a move to another school moves the plan, the student, and the bill, and keeps the bill date', async () => {
  const kid = await w.kid({ dueOn: plus(10) });
  const plan = await w.plan('eastmad', 'Standard', 9000);
  const moved = await post(`/v1/memberships/${kid.membership}/transfer`, { toPlanId: plan, toLocationId: 'eastmad', amountCents: 8500 });
  assert.deepEqual([moved.billingFollowThrough, moved.waiting, moved.amountCents], [true, false, 8500]);
  const row = await schedule(kid);
  assert.deepEqual([row.location_id, row.amount_cents, row.status, await w.nextBill(kid)], ['eastmad', 8500, 'active', plus(10)]);
  assert.equal((await w.one('select location_id from members where id = $1', [kid.member])).location_id, 'eastmad');
  const lead = w.login({ role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], platformRole: 'school_lead' });
  await post(`/v1/memberships/${kid.membership}/transfer`, { toPlanId: plan }, 404, lead);
});

test('a change with a later date waits, bills the old price until then, and then applies once', async () => {
  const kid = await w.kid({ dueOn: plus(5), cents: 10000 });
  await w.startOn('waunakee', TODAY);
  const plan = await w.plan('waunakee', 'Leadership', 15000);
  const change = await post(`/v1/memberships/${kid.membership}/transfer`, { toPlanId: plan, effectiveOn: plus(20), amountCents: 15000 });
  assert.deepEqual([change.waiting, change.billingFollowThrough, (await schedule(kid)).amount_cents, (await membership(kid)).plan], [true, false, 10000, 'Standard']);
  await w.at(plus(5)).run();
  assert.equal(w.charges[0].cents, 10000);
  for (const day of [plus(20), plus(21)]) {
    w.at(day);
    await runDailyJobs(w.pool as any, ENV as any, w.deps());
  }
  assert.deepEqual([(await schedule(kid)).amount_cents, (await membership(kid)).plan, await w.nextBill(kid)], [15000, 'Leadership', monthsAfter(plus(5), 1)]);
  await w.at(monthsAfter(plus(5), 1)).run();
  assert.equal(w.charges.at(-1)!.cents, 15000);
});

test('new families get a schedule at the price they agreed to, and are billed once', async () => {
  const plan = await w.plan('waunakee', 'Standard', 10000);
  const child = (firstName: string) => ({ person: { firstName, lastName: 'Sample', birthDate: '2016-05-04' }, planId: plan });
  const actor = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as any;
  const made = await enrollFamily(w.pool as any, {} as any, {
    actor, newFamily: { email: 'new@example.test', guardianFirstName: 'Pat', guardianLastName: 'Sample' },
    members: [child('Ava'), child('Bo'), child('Cy'), { ...child('Di'), term: 'prepaid_12mo' }],
  } as any);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const rows = await w.rows(`select amount_cents, source, crm_next_bill_on::text as next, family_count, schedule_status from imported_billing_schedules order by amount_cents desc`);
  assert.deepEqual(rows.map(row => [row.amount_cents, row.source, row.next, row.schedule_status]), [[10000, 'crm', TODAY, 'active'], [9000, 'crm', TODAY, 'active'], [8000, 'crm', TODAY, 'active']]);
  await w.startOn('waunakee', TODAY);
  await w.card((made.body as any).familyId, 'waunakee', '81666666');
  await w.at(TODAY).run();
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.cents).sort(), [10000, 8000, 9000]);

  const lead = (await w.one(`insert into leads (location_id, guardian_name, pipeline_status) values ('waunakee', 'Pat Sample', 'trial_attended') returning id::text as id`)).id;
  const joined = await convertWithPlan(w.pool as any, {} as any, { leadId: lead, planId: plan, actor, mode: 'staff' });
  assert.equal(joined.status, 201);
  assert.equal((await w.one(`select amount_cents from imported_billing_schedules where membership_id = $1`, [(joined.body as any).membershipId])).amount_cents, 10000);
});

test('the desk, a lead, and a website sign-up are all billed at the agreed price, and never at a school with no start date', async () => {
  const enroll = async (location: string, last: string, over: Record<string, unknown> = {}) => (await post('/v1/enroll/household', {
    locationId: location, guardian: { firstName: 'Pat', lastName: last, email: `${last.toLowerCase()}@example.test` },
    students: [{ firstName: 'Kit', lastName: last, birthDate: '2016-05-04', planId: await w.plan(location, 'Standard', 10000) }], ...over,
  }, 201));
  const lead = (await w.one(`insert into leads (location_id, guardian_name, child_name, email, pipeline_status) values ('waunakee', 'Pat Lead', 'Kit Lead', 'lead@example.test', 'new') returning id::text as id`)).id;
  const signup = await w.call('', 'POST', '/v1/public/enroll/member', {
    school: 'waunakee', planId: await w.plan('waunakee', 'Standard', 10000), term: 'monthly', guardianName: 'Pat Web', email: 'web@example.test', childName: 'Kit Web',
  }, { PUBLIC_ENROLL_ENABLED: '1' });
  assert.equal(signup.status, 201, JSON.stringify(signup.body));
  assert.equal((await w.rows('select 1 from imported_billing_schedules')).length, 0, 'a website sign-up is not a membership until staff finish it');
  const requestId = (await w.one('select id::text as id from enrollment_requests')).id;
  const joined = [
    await enroll('waunakee', 'Desk', { discountPercent: 25 }), await enroll('waunakee', 'Lead', { leadId: lead }), await enroll('waunakee', 'Web', { requestId }),
    await enroll('verona', 'Nostart'),
  ];
  assert.deepEqual(joined.map(row => row.billingReady), [true, true, true, true]);
  await w.startOn('waunakee', TODAY);
  await w.pool.query(`update merchant_accounts set tuition_billing_on = true where location_id = 'verona'`);
  for (const [at, row] of joined.entries()) await w.card(row.familyId, at === 3 ? 'verona' : 'waunakee', '8155550' + at);
  await w.at(TODAY).run();
  await w.at(plus(1)).run();
  await w.at(plus(40)).run();
  const of = (at: number) => w.charges.filter(charge => charge.profile === '8155550' + at).map(charge => charge.cents);
  assert.deepEqual([of(0), of(1), of(2)].map(cents => cents[0]), [7500, 10000, 10000]);
  assert.deepEqual(of(3), [], 'the switch is on, but the school has no start date');
});

test('the profile page cannot change only the school of a student with a membership', async () => {
  const kid = await w.kid();
  const out = await w.call(w.login(), 'POST', '/v1/profile/edit', { memberId: kid.member, patch: { locationId: 'eastmad' } });
  assert.deepEqual([out.status, out.body.error?.code], [409, 'use_transfer'], JSON.stringify(out.body));
  assert.equal((await w.one('select location_id from members where id = $1', [kid.member])).location_id, 'waunakee');
});

// ---------------------------------------------------------------------------
// GymDesk loads
// ---------------------------------------------------------------------------

type Line = { id: string; plan?: string; cents?: number; next?: string; sub?: string; status?: 'active' | 'hold' };
const staged = (line: Line): StagingMember => ({
  memberId: line.id, firstName: 'Kid' + line.id, lastName: 'Sample', status: line.status || 'active', joined: '2025-01-01', rank: '', email: `p${line.id}@example.test`,
  locationId: 'waunakee', plan: line.plan || 'Standard', amountCents: line.cents ?? 10000, nextBillOn: line.next || '2027-01-05', paidThroughOn: null, prepaid: false, discountBps: 0,
  discountBlank: true, billingCadence: 'monthly', lastPaidOn: null, manualPayment: false, cardOnFile: true, autopayMethod: 'card', paymentMethodOnFile: true, noPaymentMethod: false,
  firebaseFamilyId: null, firebaseFamilyScheme: '', firebaseStudentKey: 'waunakee:' + line.id, subscriptionId: line.sub ?? 'sub-' + line.id, explicitNextBillOn: line.next || '2027-01-05',
});
/** The same calls, in the same order, as the whole-school GymDesk load. */
const load = (lines: Line[], unread: string[] = [], anchorDay: number | null = null) => withTx(w.pool as any, async client => {
  const done = await importStaging(client as any, { members: lines.map(line => ({ ...staged(line), anchorDay })), profiles: [], holds: [], waivers: [], rejected: [] });
  await supersedeImportedMemberships(client as any, done.keptByLocation, unread);
  const out = await importBillingSchedules(client as any, {
    schedules: lines.map(line => ({
      memberId: line.id, planName: line.plan || 'Standard', amountCents: line.cents ?? 10000, frequency: 'monthly', nextBillOn: line.next || '2027-01-05', paymentMethodType: 'card',
      status: 'active', discountBps: 0, locationId: 'waunakee', locationName: 'LVLUP Waunakee', subscriptionId: line.sub ?? 'sub-' + line.id, anchorDay: null,
    })),
    matchLine: true, completeFor: ['waunakee'], unreadMemberIds: unread,
  });
  await fillMonthEndAnchors(client as any, 'waunakee');
  return out;
});
const lines = (id: string) => w.rows(
  `select s.id::text as id, s.schedule_status as status, s.amount_cents, s.plan_name, coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as next, ms.status::text as membership, ms.id::text as membership_id, ms.family_id::text as family_id
     from imported_billing_schedules s left join memberships ms on ms.id = s.membership_id where s.gymdesk_member_id = $1 order by s.schedule_status, s.id`, [id]);

test('loading GymDesk again after a charge keeps one schedule and the date the CRM set', async () => {
  await load([{ id: '10000501' }, { id: '10000502' }]);
  const [row] = await lines('10000501');
  await w.card(row.family_id, 'waunakee', '81222222');
  await w.at('2027-01-05').run();
  assert.equal(w.charges.length, 1);
  // GymDesk still has the old date, and a new price.
  await load([{ id: '10000501', cents: 12000 }, { id: '10000502' }]);
  const again = await lines('10000501');
  assert.equal(again.length, 1);
  assert.deepEqual([again[0].id, again[0].next, again[0].amount_cents, again[0].status], [row.id, '2027-02-05', 12000, 'active']);
  assert.equal((await w.one('select next_bill_on::text as on from memberships where id = $1', [again[0].membership_id])).on, '2027-02-05');
  await w.at('2027-02-05').run();
  assert.equal(w.charges.at(-1)!.cents, 12000);
});

test('a renamed plan keeps the bill date and never bills the old and the new line', async () => {
  // GymDesk still bills when these are loaded, whatever today's date is. The CRM starts after.
  await w.pool.query(`update merchant_accounts set billing_start_on = null where location_id = 'waunakee'`);
  await load([{ id: '10000510', sub: '' }]);
  await w.card((await lines('10000510'))[0].family_id, 'waunakee', '81333333');
  await load([{ id: '10000510', plan: 'Standard 2027', cents: 11000, sub: '' }]);
  const rows = await lines('10000510');
  assert.deepEqual(rows.filter(row => row.status === 'active').map(row => [row.plan_name, row.amount_cents, row.membership]), [['Standard 2027', 11000, 'active']]);
  await w.startOn('waunakee', '2027-01-01');
  await w.at('2027-01-05').run();
  assert.deepEqual(w.charges.map(charge => charge.cents), [11000]);
});

test('a load stops lines GymDesk no longer has only while GymDesk still bills, and never a member it could not read', async () => {
  await w.pool.query(`update merchant_accounts set billing_start_on = null where location_id = 'waunakee'`);
  await load([{ id: '10000520' }, { id: '10000521' }, { id: '10000522' }]);
  const out = await load([{ id: '10000520' }], ['10000522']);
  assert.deepEqual([(await lines('10000521'))[0].status, (await lines('10000522'))[0].status, (await lines('10000520'))[0].status], ['superseded', 'active', 'active']);
  assert.ok(out);
  // The CRM bills this school now. A member missing from an old export is still a member.
  await w.pool.query(`update merchant_accounts set billing_start_on = (now() at time zone 'America/Chicago')::date where location_id = 'waunakee'`);
  await load([{ id: '10000522' }]);
  assert.equal((await lines('10000520'))[0].status, 'active');
});

test('a load does not undo a cancel, a plan change, or a sign-up made here', async () => {
  await load([{ id: '10000530' }, { id: '10000531' }, { id: '10000532' }]);
  const [yearPaid] = await lines('10000532');
  const year = await w.plan('waunakee', 'Paid Year', 100000, 'prepaid_term');
  await post(`/v1/memberships/${yearPaid.membership_id}/transfer`, { toPlanId: year, amountCents: 100000 });
  const [cancelled] = await lines('10000530');
  const [changed] = await lines('10000531');
  const member = await w.one('select member_id::text as id from membership_members where membership_id = $1', [cancelled.membership_id]);
  const left = await post('/v1/members/pipeline/cancel', { memberId: member.id, reason: 'moving' });
  const plan = await w.plan('eastmad', 'Leadership', 15000);
  await post(`/v1/memberships/${changed.membership_id}/transfer`, { toPlanId: plan, toLocationId: 'eastmad', amountCents: 15000 });
  const signup = await w.kid({ schedule: false });
  await w.pool.query(`insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, crm_next_bill_on, source, crm_date_owned, crm_amount_owned) values ('waunakee', 'crm:x', $1, 'Standard', 10000, 'monthly', 'active', '2027-01-01', 'crm', true, true)`, [signup.membership]);
  await load([{ id: '10000530' }, { id: '10000531' }, { id: '10000532' }]);
  assert.equal((await lines('10000532')).filter(row => row.status === 'active').length, 0, 'paid for the year, so no monthly bill');
  const stopped = await lines('10000530');
  if (left.scheduled) {
    assert.equal((await w.one('select status::text as status from memberships where id = $1', [cancelled.membership_id])).status, 'pending_cancel');
    assert.equal((await w.one(`select count(*)::int as n from scheduled_cancellations where membership_id = $1 and status = 'scheduled'`, [cancelled.membership_id])).n, 1);
  } else {
    assert.equal(stopped.filter(row => row.status === 'active').length, 0, JSON.stringify(stopped));
  }
  const kept = (await lines('10000531')).filter(row => row.status === 'active');
  assert.deepEqual(kept.map(row => [row.id, row.amount_cents, row.plan_name]), [[changed.id, 15000, 'Leadership']]);
  assert.equal((await w.one(`select schedule_status as s from imported_billing_schedules where source = 'crm'`)).s, 'active');
});

test('a member billed on the 31st keeps that day after a load that shows Feb 28', async () => {
  await load([{ id: '10000540', next: '2027-02-28' }]);
  await w.pool.query(`insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, scheduled_on, amount_cents, status, kind) values ('waunakee', '10000540', 'r-540', '2027-01-31', '2027-01-31', 10000, 'paid', 'tuition')`);
  await load([{ id: '10000540', next: '2027-02-28' }]);
  assert.equal((await w.one(`select anchor_day from memberships where gymdesk_member_id = '10000540'`)).anchor_day, 31);
});

test('a load keeps the billing day staff moved a member to', async () => {
  await load([{ id: '10000550' }], [], 5);
  const anchor = async () => (await w.one(`select anchor_day from memberships where gymdesk_member_id = '10000550'`)).anchor_day;
  assert.equal(await anchor(), 5);
  const [row] = await lines('10000550');
  assert.equal(await withTx(w.pool as any, client => moveBillingDay(client, { scheduleId: row.id, to: '2027-01-25' })), '2027-02-25');
  await load([{ id: '10000550' }], [], 5);
  assert.deepEqual([await anchor(), (await lines('10000550'))[0].next], [25, '2027-01-25']);
});

// ---------------------------------------------------------------------------
// The morning job and the pre-flight list
// ---------------------------------------------------------------------------

test('a failed step does not stop the others, and running again picks up only what was left', async () => {
  const kid = await w.kid();
  await w.kid();
  const broken = { query: async (sql: string, params: any) => { if (/coalesce\(f\.auto_resume/.test(sql)) throw new Error('holds broke'); return w.pool.query(sql, params); }, connect: () => w.pool.connect() };
  const first = await runDailyJobs(broken as any, ENV as any, w.deps({ budgetMs: 0 }));
  assert.deepEqual(first.map(job => job.status), ['done', 'done', 'failed', 'done', 'done', 'partial', 'done', 'done', 'done', 'done', 'done', 'done', 'done', 'done', 'done', 'done', 'done', 'done']);
  assert.deepEqual([w.charges.length, first[5].detail.leftoverCount], [0, 2]);
  const second = await runDailyJobs(w.pool as any, ENV as any, w.deps());
  assert.deepEqual(second.map(job => job.status), ['already_done', 'already_done', 'done', 'already_done', 'already_done', 'done', 'already_done', 'already_done', 'already_done', 'already_done', 'already_done', 'already_done', 'already_done', 'already_done', 'already_done', 'already_done', 'already_done', 'already_done']);
  assert.equal(w.charges.length, 2);
  const third = await runDailyJobs(w.pool as any, ENV as any, w.deps());
  assert.ok(third.every(job => job.status === 'already_done'));
  assert.equal((await w.item(kid, '2027-01-01')).attempt_count, 1);
  // Another copy of the job is on it.
  await w.pool.query(`update job_runs set status = 'running', started_at = now() where job = 'billing'`);
  assert.equal((await runDailyJobs(w.pool as any, ENV as any, w.deps()))[5].status, 'running');
});

test('the pre-flight report finds each kind of problem, changes nothing, and stays in the school', async () => {
  const at = '2027-01-20';
  const good = await w.kid({ dueOn: '2027-02-01' });
  const leftKid = await w.kid({ dueOn: '2027-02-01', memberStatus: 'cancelled' });
  const past = await w.kid({ dueOn: '2027-02-01' });
  await w.pool.query(`update memberships set ends_on = '2027-01-10' where id = $1`, [past.membership]);
  const held = await w.kid({ dueOn: '2027-02-01', status: 'hold', memberStatus: 'hold' });
  await w.pool.query(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, '2027-01-01', '2027-01-10', 'travel', 'active')`, [held.membership]);
  const stale = await w.kid({ dueOn: '2027-01-02' });
  const price = await w.kid({ dueOn: '2027-02-01', cents: 9000, planCents: 10000 });
  const school = await w.kid({ dueOn: '2027-02-01' });
  await w.pool.query(`update members set location_id = 'eastmad' where id = $1`, [school.member]);
  const none = await w.kid({ schedule: false });
  const noCard = await w.kid({ dueOn: '2027-02-01', card: false });
  const two = await w.kid({ dueOn: '2027-02-01' });
  await w.pool.query(`insert into payment_profiles (location_id, family_id, customer_profile_id, payment_profile_id, method_type, last4, is_default, environment, link_status) values ('waunakee', $1, '99', '98', 'card', '1234', true, 'live', 'confirmed')`, [two.family]);
  const double = await w.kid({ dueOn: '2027-02-01' });
  await w.pool.query(`insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, gymdesk_next_bill_on) values ('waunakee', $1, $2, 'Other', 10000, 'monthly', 'active', '2027-02-01')`, [double.gymdesk, double.membership]);
  const east = await w.kid({ location: 'eastmad', dueOn: '2027-01-02' });
  w.at(at);
  const read = async (actor: Record<string, unknown> = {}) => {
    const who = { role: 'admin', email: 'o@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9, ...actor } as any;
    const out = await handleBillingActions({ method: 'GET', parts: ['v1', 'admin', 'billing', 'preflight'], search: new URLSearchParams(), actor: who, body: {}, pool: w.pool as any, env: ENV as any, deps: w.deps() });
    return Object.fromEntries((out.body as any).checks.map((check: any) => [check.id, check.rows.map((row: any) => row.membershipId || row.familyId)]));
  };
  const found = await read({ role: 'staff', locationIds: ['waunakee'] });
  const has = (id: string, kid: Kid, by: 'membership' | 'family' = 'membership') => assert.ok(found[id].includes(kid[by]), `${id}: ${JSON.stringify(found[id])}`);
  has('cancelled_still_active', leftKid);
  has('cancel_date_passed', past);
  has('hold_ended', held);
  has('stale_due_date', stale);
  has('price_differs', price);
  has('school_differs', school);
  has('no_schedule', none);
  has('two_schedules', double);
  has('several_default_cards', two, 'family');
  has('no_saved_method', noCard);
  for (const [id, rows] of Object.entries(found)) {
    assert.ok(!(rows as string[]).includes(good.membership), id);
    assert.ok(!(rows as string[]).includes(east.membership), id);
  }
  assert.ok((await read())['stale_due_date'].includes(east.membership));
  // None marked is as unclear as two. One marked is an answer.
  await w.pool.query('update payment_profiles set is_default = false where family_id = $1', [two.family]);
  assert.ok((await read()).several_default_cards.includes(two.family));
  await w.pool.query('update payment_profiles set is_default = true where id = (select id from payment_profiles where family_id = $1 limit 1)', [two.family]);
  assert.ok(!(await read()).several_default_cards.includes(two.family));
  assert.equal((await w.rows('select 1 from audit_log')).length, 0);
});

test('migration 171 can run twice, and a Worker from before it still works', async () => {
  const dir = new URL('../migrations/', import.meta.url);
  const file = readdirSync(dir).find(name => name.startsWith('171_'))!;
  const sql = readFileSync(new URL(file, dir), 'utf8');
  assert.doesNotMatch(sql, /drop table|drop column|delete from|enabled\s*=\s*true/i);
  const kid = await w.kid();
  await w.run();
  const saved = () => w.rows('select * from recurring_billing_items');
  const before = await saved();
  await w.pool.query(sql);
  await w.pool.query(sql);
  assert.deepEqual(await saved(), before);
  // What the Worker in production writes today: no source, no live_claim, no new columns.
  await w.pool.query(`insert into imported_billing_schedules (location_id, gymdesk_member_id, plan_name, amount_cents, billing_cadence, schedule_status) values ('waunakee', 'old-1', 'Standard', 10000, 'monthly', 'active')`);
  const run = await w.one(`insert into recurring_billing_runs (run_date, mode, triggered_by) values ('2027-01-02', 'dry_run', 'cron') returning id`);
  for (const _ of [1, 2]) {
    await w.pool.query(
      `insert into recurring_billing_items (run_id, schedule_id, bill_date, location_id, membership_id, amount_cents, fee_cents, total_cents, rate_source, status, live_claim, reason)
       values ($1, $2, '2027-03-01', 'waunakee', $3, 10000, 0, 10000, 'amount_cents', 'planned', false, null) on conflict (schedule_id, bill_date) do nothing`, [run.id, kid.schedule, kid.membership]);
  }
  const row = await w.one(`select source, crm_date_owned from imported_billing_schedules where gymdesk_member_id = 'old-1'`);
  assert.deepEqual([row.source, row.crm_date_owned], ['gymdesk', false]);
});
