/**
 * GymDesk renames or changes a plan after the CRM started billing the school. Staff are asked
 * right after the load, and one plan is billed from then on: never both, and never none without
 * anybody knowing. A real local database, invented people.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { handleBillingActions } from '../src/billing-actions.ts';
import { upcomingBill } from '../src/billing-price.ts';
import { listFailedPayments } from '../src/failed-payments.ts';
import { importBillingSchedules, importStaging, supersedeImportedMemberships, type StagingMember } from '../src/import-job.ts';
import { withTx } from '../src/query.ts';
import { ENV, makeWorld, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_plan_pick_test'); });
after(async () => { await w.pool.end(); });
// The load looks at the real date, so the school has been billed here for long.
beforeEach(async () => { await w.reset(); await w.pool.query(`update merchant_accounts set billing_start_on = '2026-12-01' where location_id = 'waunakee'`); });

const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as any;
const ask = async (method: string, path: string, body: Record<string, unknown> = {}) => {
  const url = new URL('http://x' + path);
  return (await handleBillingActions({ method, parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor: owner, body, pool: w.pool as any, env: ENV as any, deps: w.deps() })).body as any;
};
const attention = () => ask('GET', '/v1/admin/billing/attention');
const use = (scheduleId: string) => ask('POST', `/v1/admin/billing/schedules/${scheduleId}/decide`, { action: 'use_plan' });

type Line = { id: string; plan: string; cents?: number; next?: string; sub?: string };
const STUDENT = '10000901';
const OLD: Line = { id: STUDENT, plan: 'Standard' };
const NEW: Line = { id: STUDENT, plan: 'Standard 2027', cents: 11000 };
const OTHER: Line = { id: '10000902', plan: 'Standard', next: '2027-09-20' };
const staged = (line: Line): StagingMember => ({
  memberId: line.id, firstName: 'Kid' + line.id, lastName: 'Sample', status: 'active', joined: '2025-01-01', rank: '', email: `p${line.id}@example.test`,
  locationId: 'waunakee', plan: line.plan, amountCents: line.cents ?? 10000, nextBillOn: line.next || '2027-01-05', paidThroughOn: null, prepaid: false, discountBps: 0,
  discountBlank: true, billingCadence: 'monthly', lastPaidOn: null, manualPayment: false, cardOnFile: true, autopayMethod: 'card', paymentMethodOnFile: true, noPaymentMethod: false,
  firebaseFamilyId: null, firebaseFamilyScheme: '', firebaseStudentKey: 'waunakee:' + line.id, subscriptionId: line.sub || '', explicitNextBillOn: line.next || '2027-01-05',
});
const load = (lines: Line[], unread: string[] = []) => withTx(w.pool as any, async client => {
  const done = await importStaging(client as any, { members: [...lines, OTHER].map(staged), profiles: [], holds: [], waivers: [], rejected: [] });
  await supersedeImportedMemberships(client as any, done.keptByLocation, unread);
  return importBillingSchedules(client as any, {
    schedules: [...lines, OTHER].map(line => ({
      memberId: line.id, planName: line.plan, amountCents: line.cents ?? 10000, frequency: 'monthly', nextBillOn: line.next || '2027-01-05', paymentMethodType: 'card',
      status: 'active', discountBps: 0, locationId: 'waunakee', locationName: 'LVLUP Waunakee', subscriptionId: line.sub || '', anchorDay: null,
    })),
    matchLine: true, completeFor: ['waunakee'], unreadMemberIds: unread,
  });
});
const lines = () => w.rows(
  `select s.id::text as id, s.plan_name, s.amount_cents, s.schedule_status as status, ms.status::text as membership, ms.id::text as membership_id, ms.family_id::text as family_id, p.name as plan,
          coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as next
     from imported_billing_schedules s join memberships ms on ms.id = s.membership_id join plans p on p.id = ms.plan_id where s.gymdesk_member_id = $1 order by s.schedule_status, s.plan_name`, [STUDENT]);
const active = async () => (await lines()).filter(row => row.status === 'active' || row.membership === 'active').map(row => [row.plan_name, row.plan, row.amount_cents, row.status, row.membership, row.next]);
const idOf = async (plan: string) => String((await lines()).find(row => row.plan_name === plan && row.status === 'active')!.id);
const charged = () => w.charges.map(charge => [charge.at, charge.cents]);
/** January is charged here. Then GymDesk lists the student another way. */
async function start(first: Line = OLD) {
  await load([first]);
  await w.card((await lines())[0].family_id, 'waunakee', '81800001');
  await w.at('2027-01-05').run();
  w.at('2027-01-10');
}
const refuses = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (err: any) => err.code === code || assert.fail(`${err.code}: ${err.message}`));

for (const [name, was, now] of [['no GymDesk number', OLD, NEW], ['a new GymDesk number', { ...OLD, sub: 'sub-1' }, { ...NEW, sub: 'sub-2' }]] as Array<[string, Line, Line]>) {
  test(`a renamed plan with ${name}: staff see it the same day, pick the new one, and each month is charged once`, async () => {
    await start(was);
    assert.deepEqual((await load([now])).plansToPick, [STUDENT]);
    const [pick, ...more] = (await attention()).plansToPick;
    assert.equal(more.length, 0);
    assert.deepEqual([pick.simple, pick.memberNames, pick.plans.map((plan: any) => [plan.planName, plan.amountCents, plan.nextBillOn, plan.goneSince !== null])],
      [true, `Kid${STUDENT} Sample`, [['Standard', 10000, '2027-02-05', true], ['Standard 2027', 11000, '2027-02-05', false]]]);
    const failed = await listFailedPayments(w.pool as any, ENV as any, ['waunakee'], new Date('2027-01-10T18:00:00Z'));
    assert.deepEqual(failed.payments.map(row => [row.planName, row.nextText]), [['Standard or Standard 2027', 'Waiting for a decision']]);
    for (const row of await lines()) assert.deepEqual(await upcomingBill(w.pool as any, owner, row.membership_id), { noBill: 'plan_replaced' });
    await w.through('2027-01-11', '2027-02-04');
    assert.deepEqual(charged(), [['2027-01-05', 10000]]);

    const done = await use(await idOf('Standard 2027'));
    assert.deepEqual([done.status, done.nextBillOn, done.charged], ['picked', '2027-02-05', false]);
    assert.deepEqual(await active(), [['Standard 2027', 'Standard 2027', 11000, 'active', 'active', '2027-02-05']]);
    await w.through('2027-02-04', '2027-02-10');
    // GymDesk still has the old date. The next loads find the same line.
    for (let again = 0; again < 2; again += 1) assert.deepEqual((await load([now])).plansToPick, []);
    assert.deepEqual(await active(), [['Standard 2027', 'Standard 2027', 11000, 'active', 'active', '2027-03-05']]);
    await w.through('2027-02-11', '2027-03-10');
    assert.deepEqual(charged(), [['2027-01-05', 10000], ['2027-02-05', 11000], ['2027-03-05', 11000]]);
    const list = await attention();
    assert.deepEqual([list.plansToPick, list.waiting, list.items], [[], [], []]);
  });
}

test('the old plan was right: it goes on, and the next load does not ask again', async () => {
  await start();
  await load([NEW]);
  await use(await idOf('Standard'));
  assert.deepEqual((await load([NEW])).plansToPick, []);
  await w.through('2027-01-11', '2027-02-10');
  assert.deepEqual(charged(), [['2027-01-05', 10000], ['2027-02-05', 10000]]);
  assert.deepEqual(await active(), [['Standard', 'Standard', 10000, 'active', 'active', '2027-03-05']]);
});

test('nothing was billed here yet: the new plan comes with the day GymDesk has for it', async () => {
  await load([OLD]);
  await w.card((await lines())[0].family_id, 'waunakee', '81800001');
  await load([{ ...NEW, next: '2027-01-20' }]);
  await use(await idOf('Standard 2027'));
  await w.through('2027-01-01', '2027-02-21');
  assert.deepEqual(charged(), [['2027-01-20', 11000], ['2027-02-20', 11000]]);
});

test('a month paid ahead at the desk, and a last day, stay with the student', async () => {
  await start();
  const [line] = await lines();
  const member = (await w.one('select member_id::text as id from membership_members where membership_id = $1', [line.membership_id])).id;
  await w.deskPaid(line.family_id, '2027-01-09', 10000, { memberId: member, membershipId: line.membership_id, periodOn: '2027-02-05' });
  await w.pool.query(`insert into scheduled_cancellations (membership_id, location_id, received_on, earliest_completion_on, effective_on) values ($1, 'waunakee', '2027-01-09', '2027-04-01', '2027-04-01')`, [line.membership_id]);
  await load([{ ...NEW, cents: 10000 }]);
  await use(await idOf('Standard 2027'));
  await w.through('2027-01-11', '2027-05-10');
  assert.deepEqual(charged(), [['2027-01-05', 10000], ['2027-03-05', 10000]]);
});

test('a row that could not be read does not let two plans through, even with an add-on name', async () => {
  await start({ ...OLD, plan: 'Sibling add-on' });
  const now = { ...NEW, plan: 'Family add-on', cents: 10000 };
  assert.deepEqual((await load([now], [''])).plansToPick, [STUDENT]);
  await w.through('2027-01-11', '2027-02-10');
  assert.deepEqual(charged(), [['2027-01-05', 10000]]);
  // A load that lists both says they are two plans.
  assert.deepEqual((await load([{ ...OLD, plan: 'Sibling add-on' }, now])).plansToPick, []);
});

test('a plan that became two is not one answer, and two people picking at once save one', async () => {
  await start();
  await load([NEW, { id: STUDENT, plan: 'Weapons', cents: 3000 }]);
  const [pick] = (await attention()).plansToPick;
  assert.deepEqual([pick.simple, pick.plans.length], [false, 3]);
  await refuses(use(await idOf('Standard 2027')), 'not_simple');
  assert.equal((await active()).length, 3);
  await w.through('2027-01-11', '2027-02-10');
  assert.equal(w.charges.length, 1);

  await w.reset();
  await w.pool.query(`update merchant_accounts set billing_start_on = '2026-12-01' where location_id = 'waunakee'`);
  await start();
  await load([NEW]);
  const ids = [await idOf('Standard'), await idOf('Standard 2027')];
  const both = await Promise.allSettled(ids.map(use));
  assert.deepEqual(both.map(row => row.status).sort(), ['fulfilled', 'rejected']);
  assert.equal((await active()).length, 1);
  await w.through('2027-01-11', '2027-02-10');
  assert.equal(w.charges.length, 2);
});

const THIRD: Line = { id: STUDENT, plan: 'Standard 2028', cents: 12000 };
/** The question staff see now: each plan, and whether GymDesk dropped it. */
const question = async () => (await attention()).plansToPick.map((pick: any) => [pick.simple, pick.plans.map((plan: any) => [plan.planName, plan.goneSince !== null]).sort()]);

for (const numbers of ['no GymDesk numbers', 'a GymDesk number for each plan', 'one GymDesk number for all of them']) {
  const as = (line: Line, sub: string): Line => ({ ...line, sub: numbers === 'no GymDesk numbers' ? '' : numbers.startsWith('one') ? 'sub-1' : sub });
  const [one, two, three] = [as(OLD, 'sub-1'), as(NEW, 'sub-2'), as(THIRD, 'sub-3')];
  // With one number GymDesk says itself that it is the same line, so nobody has to answer.
  const asks = !numbers.startsWith('one');
  for (const [name, pickFirst, then] of [
    ['picked the new plan, and it is renamed again', 'Standard 2027', three],
    ['picked the old plan, and it is renamed again', 'Standard', three],
    ['picked the new plan, and GymDesk goes back to the old one', 'Standard 2027', one],
    ['picked the old plan, and GymDesk goes back to it, then to the new one', 'Standard', two],
  ] as Array<[string, string, Line]>) {
    if (!asks && pickFirst === 'Standard') continue;
    test(`${name}, with ${numbers}: ${asks ? 'staff are asked every time' : 'the price follows'}, and no month is missed or billed twice`, async () => {
      await start(one);
      await load([two]);
      if (asks) await use(await idOf(pickFirst));
      if (then === two) { await load([one]); await load([one]); }
      // The day itself, and again: the question stays until it is answered.
      for (let again = 0; again < 2; again += 1) assert.deepEqual((await load([then])).plansToPick, asks ? [STUDENT] : []);
      if (asks) {
        assert.deepEqual(await question(), [[true, [[pickFirst, true], [then.plan, false]].sort()]]);
        await w.through('2027-01-11', '2027-02-04');
        assert.deepEqual(charged(), [['2027-01-05', 10000]]);
        await use(await idOf(then.plan));
      }
      for (let again = 0; again < 2; again += 1) assert.deepEqual((await load([then])).plansToPick, []);
      assert.deepEqual((await active()).map(row => [row[0], row[2]]), [[then.plan, then.cents ?? 10000]]);
      await w.through('2027-02-04', '2027-03-10');
      assert.deepEqual(charged(), [['2027-01-05', 10000], ['2027-02-05', then.cents ?? 10000], ['2027-03-05', then.cents ?? 10000]]);
      // And once more, to a plan that was stopped before.
      const back = then === two ? one : two;
      if (!asks) return;
      assert.deepEqual((await load([back])).plansToPick, [STUDENT]);
      await use(await idOf(back.plan));
      await w.through('2027-03-11', '2027-04-10');
      assert.deepEqual(charged().slice(3), [['2027-04-05', back.cents ?? 10000]]);
      const list = await attention();
      assert.deepEqual([list.plansToPick, list.waiting, list.items], [[], [], []]);
    });
  }
}

test('the plan nobody picked gets another price in GymDesk: staff are asked again', async () => {
  await start();
  await load([NEW]);
  await use(await idOf('Standard'));
  assert.deepEqual((await load([NEW])).plansToPick, []);
  assert.deepEqual((await load([{ ...NEW, cents: 11500 }])).plansToPick, [STUDENT]);
  await use(await idOf('Standard 2027'));
  await w.through('2027-01-11', '2027-02-10');
  assert.deepEqual(charged(), [['2027-01-05', 10000], ['2027-02-05', 11500]]);
});

test('the old plan was stopped by hand as the wrong one, and the next rename is asked about as well', async () => {
  const stop = async (plan: string) => ask('POST', `/v1/admin/billing/schedules/${await idOf(plan)}/decide`, { action: 'stop_duplicate', note: 'Renamed' });
  await start();
  await load([NEW]);
  await stop('Standard');
  assert.deepEqual((await load([NEW])).plansToPick, []);
  assert.deepEqual((await load([THIRD])).plansToPick, [STUDENT]);
  await use(await idOf('Standard 2028'));
  // Back to the very first name.
  assert.deepEqual((await load([OLD])).plansToPick, [STUDENT]);
  await use(await idOf('Standard'));
  await w.through('2027-02-01', '2027-02-10');
  assert.deepEqual(charged(), [['2027-01-05', 10000], ['2027-02-05', 10000]]);
});

/** Something staff set on the new plan while the question is open. */
const SETS: Record<string, { put: string; says: RegExp }> = {
  hold: {
    put: `insert into membership_freezes (membership_id, start_on, end_on, reason) values ($1, '2027-02-01', '2027-03-15', 'travel')`,
    says: /Standard 2027 has a hold from February 1, 2027 to March 15, 2027/,
  },
  'last day': {
    put: `insert into scheduled_cancellations (membership_id, location_id, received_on, earliest_completion_on, effective_on) values ($1, 'waunakee', '2027-01-09', '2027-04-01', '2027-04-01')`,
    says: /Standard 2027 has a last day, April 1, 2027/,
  },
  'skipped payment': {
    put: `insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, skip) values ($1, '2027-02-05', 11000, true)`,
    says: /Standard 2027 has a skipped payment for the February 5, 2027 payment/,
  },
};
for (const [name, { put, says }] of Object.entries(SETS)) {
  test(`a ${name} that is only on the plan about to be stopped is not lost without a word`, async () => {
    await start();
    await load([NEW]);
    const rows = await lines();
    const [kept, stopped] = ['Standard', 'Standard 2027'].map(plan => rows.find(row => row.plan_name === plan)!);
    await w.pool.query(put, [stopped.membership_id]);
    const before = await lines();
    for (const plan of ['Standard', 'Standard 2027']) {
      const id = await idOf(plan);
      await assert.rejects(use(id), (err: any) => { assert.equal(err.code, 'set_it_again', err.message); assert.match(err.message, says); return true; });
    }
    await assert.rejects(ask('POST', `/v1/admin/billing/schedules/${stopped.id}/decide`, { action: 'stop_duplicate', note: 'Renamed' }), { code: 'set_it_again' });
    assert.deepEqual(await lines(), before);
    // On both plans there is nothing to lose.
    await w.pool.query(put, [kept.membership_id]);
    await use(await idOf('Standard 2027'));
    assert.deepEqual((await active()).map(row => row[0]), ['Standard 2027']);
  });
}

for (const [name, order, billed] of [
  ['A, B, A', [NEW, OLD], true], ['A, B, A, B', [NEW, OLD, NEW], true], ['A, B, C, B', [NEW, THIRD, NEW], true], ['A, B, C, A', [NEW, THIRD, OLD], true],
  ['A, B, A before anything was billed here', [NEW, OLD], false],
] as Array<[string, Line[], boolean]>) {
  test(`GymDesk changes the plan more than once before anybody answers (${name}): one question, one plan, and no month is missed`, async () => {
    if (billed) await start();
    else await load([OLD]);
    for (const line of order) assert.deepEqual((await load([line])).plansToPick, [STUDENT]);
    const now = order[order.length - 1];
    // The same file again does not answer it.
    assert.deepEqual((await load([now])).plansToPick, [STUDENT]);
    const plans = [...new Set([OLD, ...order].map(line => line.plan))];
    assert.deepEqual(await question(), [[true, plans.map(plan => [plan, plan !== now.plan]).sort()]]);
    if (!billed) await w.card((await lines())[0].family_id, 'waunakee', '81800001');
    await w.through('2027-01-11', '2027-02-04');
    assert.equal(w.charges.length, billed ? 1 : 0);
    await use(await idOf(now.plan));
    const left = await active();
    assert.deepEqual(left.map(row => row[0]), [now.plan]);
    assert.deepEqual((await load([now])).plansToPick, []);
    if (!billed) return;
    await w.through('2027-02-04', '2027-03-10');
    assert.deepEqual(charged().slice(1), [['2027-02-05', now.cents ?? 10000], ['2027-03-05', now.cents ?? 10000]]);
  });
}

test('one of two right plans is missing from one file and comes back: nobody is asked', async () => {
  const weapons = { id: STUDENT, plan: 'Weapons', cents: 3000 };
  await start();
  for (const listed of [[OLD, weapons], [weapons], [OLD, weapons], [OLD, weapons], [OLD], [OLD, weapons]]) assert.deepEqual((await load(listed)).plansToPick, [], listed.map(line => line.plan).join(', '));
  assert.deepEqual((await active()).map(row => row[0]).sort(), ['Standard', 'Weapons']);
});
