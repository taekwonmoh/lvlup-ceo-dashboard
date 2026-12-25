/**
 * The last money checks before release, on a real database with a fake card network: what
 * GymDesk really took, a last day taken back, and what an instructor login may read.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { collectedRevenue } from '../src/collected-revenue.ts';
import { chicagoToday } from '../src/dates.ts';
import { importStaging, type StagingMember } from '../src/import-job.ts';
import { withTx } from '../src/query.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_last_money_checks_test'); });
after(async () => { await w.pool.end(); });
beforeEach(() => w.reset());

const TODAY = chicagoToday();
const plus = (days: number) => new Date(Date.parse(TODAY) + days * 86400000).toISOString().slice(0, 10);
const ok = async (method: string, path: string, body?: unknown, who = w.login()) => {
  const out = await w.call(who, method, path, body);
  assert.ok(out.status < 300, JSON.stringify(out.body));
  return out.body;
};
const refused = (method: string, path: string, body: unknown, who = w.login(), env = {}) =>
  w.call(who, method, path, body, env).then(out => ({ status: out.status, code: out.body?.error?.code || '' }), err => ({ status: err.status, code: err.code }));
/** A GymDesk row the way the import saves it: the list price, then what the family really paid. */
const gymdesk = (kid: Kid, on: string, row: { list: number; total: number | null; fee?: number; refunded?: number; status?: string }) => w.pool.query(
  `insert into imported_payments (location_id, gymdesk_member_id, member_id, gymdesk_ref, paid_on, amount_cents, total_cents, fee_cents, refunded_cents, status, kind)
   values ('waunakee', $1, $2, gen_random_uuid()::text, $3::date, $4, $5, $6, $7, $8, 'tuition')`,
  [kid.gymdesk, kid.member, on, row.list, row.total, row.fee || 0, row.refunded || 0, row.status || 'paid']);

test('a discounted GymDesk payment counts for what the family paid, and a free one counts for nothing', async () => {
  const kid = await w.kid();
  await w.pool.query('delete from imported_payments');
  await gymdesk(kid, '2026-12-10', { list: 10000, total: 8300, fee: 300 });
  await gymdesk(kid, '2026-12-11', { list: 10000, total: 0 });
  await gymdesk(kid, '2026-12-12', { list: 5000, total: null });
  const rows = await collectedRevenue(w.pool as any, null, '2026-12-01', '2027-01-01');
  assert.equal(rows.reduce((sum, row) => sum + row.cents, 0), 8000 + 0 + 5000);
});

test('a free GymDesk row does not pay a bill, and a discounted one pays the discounted bill', async () => {
  const free = await w.kid({ name: 'Free' });
  const cheaper = await w.kid({ name: 'Cheaper', cents: 8000 });
  await gymdesk(free, '2027-01-01', { list: 10000, total: 0 });
  await gymdesk(cheaper, '2027-01-01', { list: 10000, total: 8300, fee: 300 });
  await w.run();
  assert.deepEqual(w.charges.map(charge => [charge.profile, charge.cents]), [[free.profile, 10000]]);
  assert.equal((await w.item(cheaper, '2027-01-01')).status, 'settled');
});

test('a GymDesk load leaves a plan that a person stopped here stopped', async () => {
  const line = (id: string): StagingMember => ({
    memberId: id, firstName: 'Kid', lastName: 'Sample', status: 'active', joined: '2025-01-01', rank: '', email: `p${id}@example.test`, locationId: 'waunakee', plan: 'Standard',
    amountCents: 10000, nextBillOn: '2027-01-05', paidThroughOn: null, prepaid: false, discountBps: 0, discountBlank: true, billingCadence: 'monthly', lastPaidOn: null, manualPayment: false,
    cardOnFile: true, autopayMethod: 'card', paymentMethodOnFile: true, noPaymentMethod: false, firebaseFamilyId: null, firebaseFamilyScheme: '', firebaseStudentKey: 'waunakee:' + id,
    subscriptionId: 'sub-' + id, explicitNextBillOn: '2027-01-05',
  });
  const load = () => withTx(w.pool as any, client => importStaging(client as any, { members: [line('10000901'), line('10000902')], profiles: [], holds: [], waivers: [], rejected: [] }));
  await load();
  // The first was stopped by a person. The second is only an old line GymDesk listed again.
  for (const [id, owned] of [['10000901', true], ['10000902', false]] as const) {
    const { id: membership } = await w.one(`update memberships set status = 'superseded' where gymdesk_member_id = $1 returning id`, [id]);
    await w.pool.query(
      `insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, crm_date_owned)
       values ('waunakee', 'waunakee', $1, $2, 'Standard', 10000, 'monthly', 'cancelled', $3)`, [id, membership, owned]);
  }
  await load();
  assert.deepEqual((await w.rows(`select status::text as status from memberships where gymdesk_member_id like '1000090%' order by gymdesk_member_id`)).map(row => row.status), ['superseded', 'active']);
});

const state = (kid: Kid) => w.one(
  `select m.status::text as student, ms.status::text as membership, ms.ends_on::text as ends, (select count(*)::int from scheduled_cancellations where membership_id = ms.id and status = 'scheduled') as planned
     from memberships ms join members m on m.id = $2 where ms.id = $1`, [kid.membership, kid.member]);

test('a last day can be taken back, and the student goes on as before', async () => {
  const kid = await w.kid({ dueOn: plus(5) });
  await ok('POST', '/v1/members/pipeline/cancel', { memberId: kid.member, reason: 'Moving', canceledOn: plus(20) });
  assert.deepEqual(await state(kid), { student: 'active', membership: 'pending_cancel', ends: (await state(kid)).ends, planned: 1 });
  assert.notEqual((await state(kid)).ends, null);
  // The switch for the public form is off in production. The desk still has to be able to undo what it did.
  const kept = await w.call(w.login(), 'POST', '/v1/members/pipeline/keep', { memberId: kid.member }, { HOLD_CANCEL_CRM_ENABLED: '0' });
  assert.deepEqual([kept.status, kept.body.kept, kept.body.nextBillOn, kept.body.charged], [200, true, plus(5), false]);
  assert.deepEqual(await state(kid), { student: 'active', membership: 'active', ends: null, planned: 0 });
  assert.deepEqual(await refused('POST', '/v1/members/pipeline/keep', { memberId: kid.member }), { status: 409, code: 'not_scheduled' });
  assert.equal(w.charges.length, 0);
});

test('keeping a student needs the same switch and school as setting the last day', async () => {
  const kid = await w.kid();
  await ok('POST', '/v1/members/pipeline/cancel', { memberId: kid.member, reason: 'Moving', canceledOn: plus(20) });
  const verona = w.login({ role: 'staff', email: 'v@example.test', locationIds: ['verona'], canFinance: false, platformRole: 'school_lead' });
  assert.equal((await refused('POST', '/v1/members/pipeline/keep', { memberId: kid.member }, verona)).status, 404);
  assert.equal((await refused('POST', '/v1/members/pipeline/keep', { memberId: kid.member }, w.login(), { MEMBERS_PIPELINE_WRITE_ENABLED: '0' })).status, 503);
  await w.pool.query(`update scheduled_cancellations set effective_on = $1::date, earliest_completion_on = $1::date, received_on = $1::date`, [TODAY]);
  assert.equal((await refused('POST', '/v1/members/pipeline/keep', { memberId: kid.member })).code, 'already_effective');
  assert.equal((await state(kid)).membership, 'pending_cancel');
});

test('a student on hold who is leaving can come back early, and then stay', async () => {
  const kid = await w.kid({ dueOn: plus(5), status: 'hold', memberStatus: 'hold' });
  await ok('POST', '/v1/members/pipeline/cancel', { memberId: kid.member, reason: 'Moving', canceledOn: plus(20) });
  const back = await ok('POST', '/v1/members/pipeline/resume', { memberId: kid.member });
  assert.deepEqual([back.membershipActive, back.nextBillOn], [true, plus(5)]);
  assert.deepEqual([(await state(kid)).student, (await state(kid)).planned], ['active', 1], 'the last day still stands');
  await ok('POST', '/v1/members/pipeline/keep', { memberId: kid.member });
  assert.deepEqual(await state(kid), { student: 'active', membership: 'active', ends: null, planned: 0 }, 'not put back on hold');
  // Still on hold when the last day is taken off: the hold goes on.
  const held = await w.kid({ status: 'hold', memberStatus: 'hold' });
  await ok('POST', '/v1/members/pipeline/cancel', { memberId: held.member, reason: 'Moving', canceledOn: plus(20) });
  await ok('POST', '/v1/members/pipeline/keep', { memberId: held.member });
  assert.deepEqual([(await state(held)).student, (await state(held)).membership], ['hold', 'hold']);
});

test('no payment after the last day is promised', async () => {
  const kid = await w.kid({ dueOn: plus(25), status: 'hold', memberStatus: 'hold' });
  await ok('POST', '/v1/members/pipeline/cancel', { memberId: kid.member, reason: 'Moving', canceledOn: plus(20) });
  assert.equal((await ok('POST', '/v1/members/pipeline/resume', { memberId: kid.member })).nextBillOn, null);
});

test('an instructor login sees no tuition amount and no school revenue, and the front desk still does', async () => {
  const kid = await w.kid();
  await w.deskPaid(kid.family, TODAY, 10000);
  const staff = (platformRole: string) => w.login({ role: 'staff', email: platformRole + '@example.test', locationIds: ['waunakee'], canFinance: false, platformRole });
  const seen = async (who: string) => {
    const list = (await ok('GET', '/v1/members', undefined, who)).members.find((row: any) => row.id === kid.member);
    const one = await ok('GET', '/v1/members/' + kid.member, undefined, who);
    const vitals = (await w.call(who, 'GET', '/v1/desk/vitals', undefined, { ...ENV, CRM_VITALS_ENABLED: '1' })).body;
    const today = await ok('GET', '/v1/desk/today', undefined, who);
    return [list.amountCents, (one.member || one).amountCents, vitals.revenueCents === null, today.revenueCents === null];
  };
  assert.deepEqual(await seen(staff('coach')), [null, null, true, true]);
  assert.deepEqual(await seen(staff('front_desk')), [10000, 10000, false, false]);
});
