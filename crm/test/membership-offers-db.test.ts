/**
 * What is for sale, who sees old prices, and a new enrollment billed for each way to pay.
 * Real Postgres, a pretend card network, invented people and prices.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chicagoToday } from '../src/dates.ts';
import { importStaging, type StagingMember } from '../src/import-job.ts';
import { handleBillingActions } from '../src/billing-actions.ts';
import { groupName, inGroups } from '../src/plan-offers.ts';
import { withTx } from '../src/query.ts';
import { ENV, makeWorld, type World } from './billing-world.ts';

const TODAY = chicagoToday();
const plus = (days: number, from = TODAY) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
const months = (date: string, n: number) => {
  const [y, m, d] = date.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
};
const MIGRATION = readFileSync(new URL('../migrations/183_membership_offers.sql', import.meta.url), 'utf8');

const OWNER = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as any;

let w: World;
let ids: Record<string, string>;
let owner = '';
let desk = '';
let manager = '';
let coach = '';

before(async () => {
  w = await makeWorld('crm_membership_offers_test');
  // With the same-day intro credit off, enrolling is as it always was. intro-credit-db.test.ts turns it on.
  await w.pool.query('update intro_credit_settings set is_on = false');
});
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('delete from leads');
  const login = (role: string, access: Record<string, boolean>) => w.login({ role: 'staff', platformRole: role, email: `${role}@example.test`, locationIds: ['waunakee', 'goninjaW'], canFinance: access.revenue === true, access });
  owner = w.login();
  manager = login('school_lead', { revenue: true, billing: true });
  desk = login('front_desk', { pos: true });
  coach = login('coach', {});
  const add = async (location: string, name: string, cents: number, interval: string, offered: boolean, program = 'taekwondo') => (await w.one(
    `insert into plans (location_id, name, program, amount_cents, interval, offered) values ($1, $2, $3, $4, $5::plan_interval, $6) returning id::text as id`, [location, name, program, cents, interval, offered],
  )).id as string;
  ids = {
    std: await add('waunakee', '2027 Standard (Black Belt Journey)', 20000, 'every_4_weeks', true),
    std6: await add('waunakee', '2027 Standard (Black Belt Journey) - 6 months prepaid', 110000, 'every_6_months', true),
    tl: await add('waunakee', '2027 Black Belt Club', 22000, 'every_4_weeks', true),
    mini: await add('waunakee', '2027 Mini-Tigers', 12000, 'monthly', true, 'mini_tigers'),
    old: await add('waunakee', 'Old Standard', 15000, 'monthly', false),
    old6: await add('waunakee', 'Old Half Year', 80000, 'every_6_months', false),
    ninja: await add('goninjaW', 'Ninja Monthly', 9900, 'monthly', false, 'goninja'),
    ninja6: await add('goninjaW', 'Ninja Half Year', 50000, 'every_6_months', false, 'goninja'),
  };
});

const enroll = (who: string, planId: string, over: Record<string, unknown> = {}) => {
  const n = String(++count);
  return w.call(who, 'POST', '/v1/enroll/household', {
    locationId: 'waunakee', guardian: { firstName: 'Pat', lastName: 'Fam' + 'abcdefghijklmnopqrstuvwxyz'[count % 26], email: `fam${n}@example.test` },
    students: [{ firstName: 'Kit', lastName: 'Sample', birthDate: '2016-05-04', planId }], ...over,
  });
};
let count = 0;
const list = async (who: string, query: string) => (await w.call(who, 'GET', '/v1/enroll/plans?' + query)).body;
const edit = async (planId: string, changes: Record<string, unknown>, who = owner, loc = 'waunakee') => {
  const row = (await w.call(owner, 'GET', '/v1/enroll/memberships?locationId=' + loc)).body.plans.find((p: any) => p.id === planId);
  return w.call(who, 'PATCH', `/v1/settings/${loc}/plans/${planId}`, { version: row.version, changes });
};
const marks = async (planId: string) => w.one('select active, offered, public_sale, amount_cents from plans where id = $1', [planId]);

test('one membership is one group, whichever way it is paid', () => {
  assert.equal(groupName('2027 Black Belt Club - 6 months prepaid'), 'Black Belt Club');
  assert.equal(groupName('2027 Mini-Tigers'), 'Mini-Tigers');
  assert.equal(groupName('2027 Standard (Black Belt Journey) - 6 months prepaid'), groupName('2027 Standard (Black Belt Journey)'));
  assert.equal(groupName('2027'), '2027');
  const rows = inGroups([
    { name: '2027 B - 6 months prepaid', program: 'taekwondo', interval: 'every_6_months', amountCents: 90000 },
    { name: '2027 A', program: 'taekwondo', interval: 'every_4_weeks', amountCents: 30000 },
    { name: '2027 B', program: 'taekwondo', interval: 'every_4_weeks', amountCents: 20000 },
  ]);
  assert.deepEqual(rows.map(row => [row.group, row.pays]), [['B', 'every 4 weeks'], ['B', 'every 6 months, paid up front'], ['A', 'every 4 weeks']]);
});

test('the migration puts only the 2027 prices on sale, once, and nothing on the website', async () => {
  await w.pool.query('alter table plans drop column offered');
  await w.pool.query(`update plans set active = false where id = $1`, [ids.tl]);
  await w.pool.query(MIGRATION);
  const on = async () => (await w.rows('select name from plans where offered order by name')).map(row => row.name);
  assert.deepEqual(await on(), ['2027 Mini-Tigers', '2027 Standard (Black Belt Journey)', '2027 Standard (Black Belt Journey) - 6 months prepaid']);
  assert.equal((await w.one('select count(*)::int as n from plans where public_sale')).n, 0);
  await w.pool.query('update plans set offered = false where id = $1', [ids.mini]);
  await w.pool.query(MIGRATION);
  assert.equal((await on()).length, 2, 'a second run does not put back what the owner stopped selling');
  // The Worker running today names neither column.
  const plain = await w.one(`insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', '2027 Typed later', 'taekwondo', 100, 'monthly') returning offered, public_sale`);
  assert.deepEqual([plain.offered, plain.public_sale], [false, false]);
});

test('staff see what is for sale with both ways to pay, and old prices only with the money right', async () => {
  const seen = await list(desk, 'locationId=waunakee');
  assert.deepEqual(seen.plans.map((p: any) => [p.group, p.pays, p.amountCents]), [
    ['Standard (Black Belt Journey)', 'every 4 weeks', 20000], ['Standard (Black Belt Journey)', 'every 6 months, paid up front', 110000],
    ['Black Belt Club', 'every 4 weeks', 22000], ['Mini-Tigers', 'a month', 12000],
  ]);
  assert.deepEqual(seen.terms.map((t: any) => t.term), ['monthly'], 'no 12-month deal on the 2027 prices');
  assert.ok(seen.plans.every((p: any) => p.prepaid12moCents === null));
  assert.equal(seen.canSeeOld, false);
  assert.equal((await list(desk, 'locationId=waunakee&old=1')).oldPlans, undefined, 'asking for old prices does not get them');
  const asked = await list(manager, 'locationId=waunakee&old=1');
  assert.equal(asked.canSeeOld, true);
  assert.deepEqual(asked.oldPlans.map((p: any) => p.name).sort(), ['Old Half Year', 'Old Standard']);
  // Nothing is marked at Go Ninja, so its list is the one it always had.
  const ninja = await list(desk, 'locationId=goninjaW');
  assert.deepEqual(ninja.plans.map((p: any) => p.name), ['Ninja Monthly']);
  assert.deepEqual(ninja.terms.map((t: any) => t.term), ['monthly', 'prepaid_12mo']);
});

test('the server refuses an old price from the front desk on every way in, and allows it with the money right', async () => {
  const lead = async () => (await w.one(`insert into leads (location_id, guardian_name, child_name, email, pipeline_status) values ('waunakee', 'Pat Lead', 'Kit Lead', 'lead${++count}@example.test', 'trial_attended') returning id::text as id`)).id;
  const family = (planId: string, over = {}) => ({ newFamily: { email: `f${++count}@example.test`, guardianFirstName: 'Pat', guardianLastName: 'Sib' }, members: [{ person: { firstName: 'Kit', lastName: 'Sib' }, planId }], ...over });
  const tries = async (who: string, planId: string) => [
    (await enroll(who, planId)), await w.call(who, 'POST', '/v1/members/pipeline/convert-with-plan', { leadId: await lead(), planId }),
    await w.call(who, 'POST', '/v1/enroll/family', family(planId)), await w.call(who, 'POST', '/v1/enroll/quote', { locationId: 'waunakee', planIds: [planId] }),
  ].map(out => [out.status, out.body.error?.code]);
  assert.deepEqual(await tries(desk, ids.old), Array(4).fill([403, 'old_price']));
  assert.deepEqual((await tries(manager, ids.old)).map(row => row[0]), [201, 201, 201, 200]);
  assert.deepEqual((await tries(desk, ids.std6)).map(row => row[0]), [201, 201, 201, 200]);
  // The automatic 12-month deal is not on the owner's price sheet.
  for (const planId of [ids.std, ids.std6]) {
    const deal = await w.call(desk, 'POST', '/v1/members/pipeline/convert-with-plan', { leadId: await lead(), planId, term: 'prepaid_12mo' });
    assert.deepEqual([deal.status, deal.body.error?.code], [400, 'bad_term']);
    const kin = await w.call(desk, 'POST', '/v1/enroll/family', family(planId, { payment: { term: 'prepaid_12mo' } }));
    assert.deepEqual([kin.status, kin.body.error?.code], [400, 'bad_term']);
  }
  const ninja = await enroll(desk, ids.ninja, { locationId: 'goninjaW' });
  assert.equal(ninja.status, 201, JSON.stringify(ninja.body));
});

test('a plan change follows the same list, and a member can stay on their own old plan at a new price', async () => {
  const kid = await w.kid({ planName: 'Old Standard', cents: 15000 });
  const move = (who: string, body: Record<string, unknown>) => w.call(who, 'POST', `/v1/memberships/${kid.membership}/transfer`, body);
  assert.equal((await w.one('select plan_id::text as id from memberships where id = $1', [kid.membership])).id, ids.old);
  const other = await w.plan('waunakee', 'Another Old', 12000);
  assert.equal((await move(desk, { toPlanId: other })).body.error?.code, 'old_price');
  await w.pool.query('update plans set active = false where id = $1', [ids.old]);
  const refused = await move(desk, { toPlanId: ids.old, amountCents: 14000 });
  assert.deepEqual([refused.status, refused.body.error?.code], [403, 'price_right'], 'the front desk cannot set its own price');
  const stayed = await move(manager, { toPlanId: ids.old, amountCents: 14000 });
  assert.equal(stayed.status, 200, JSON.stringify(stayed.body));
  const ask = await move(desk, { toPlanId: ids.std6 });
  assert.deepEqual([ask.status, ask.body.error?.code], [409, 'price_required'], 'they pay less than their plan, so a different way to pay needs a price');
  assert.equal(ask.body.error.message, 'Ask a manager to set the agreed price. They pay $140.00 a month now, and the new plan is $1,100.00 every 6 months.');
  // The list price sent back as if it were typed is still the front desk's own answer. A manager enters it.
  const deskTyped = await move(desk, { toPlanId: ids.std6, amountCents: 110000 });
  assert.deepEqual([deskTyped.status, deskTyped.body.error?.code, deskTyped.body.askManager], [409, 'price_required', true]);
  const moved = await move(manager, { toPlanId: ids.std6, amountCents: 110000 });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const log = await w.rows(`select actor_email, detail from audit_log where action = 'membership_changed' and entity_id = $1 order by (detail->>'amountCents')::int`, [kid.membership]);
  assert.deepEqual(log.map((row: any) => [row.actor_email, row.detail.amountCents, row.detail.specialPrice]), [['school_lead@example.test', 14000, true], ['school_lead@example.test', 110000, false]]);
  const line = await w.one('select billing_cadence, amount_cents from imported_billing_schedules where id = $1', [kid.schedule]);
  assert.deepEqual([line.billing_cadence, line.amount_cents], ['every_6_months', 110000]);
});

test('the page is for anyone who enrolls, and only the settings and money rights together can change a price', async () => {
  const at = (who: string) => w.call(who, 'GET', '/v1/enroll/memberships?locationId=waunakee');
  assert.equal((await at(coach)).status, 403);
  assert.equal((await w.call(desk, 'GET', '/v1/enroll/memberships?locationId=verona')).status, 404);
  assert.deepEqual((await at(desk)).body.can, { change: false, oldPrices: false });
  assert.deepEqual((await at(manager)).body.can, { change: false, oldPrices: true });
  assert.deepEqual((await at(owner)).body.can, { change: true, oldPrices: true });
  assert.equal((await edit(ids.std, { priceCents: 1 }, manager)).status, 403);
  assert.equal((await edit(ids.std, { priceCents: 1 }, desk)).status, 403);
  assert.equal((await marks(ids.std)).amount_cents, 20000);
});

test('a new price is for new people, and stopping a sale leaves the members alone', async () => {
  const kid = await w.kid({ planName: '2027 Black Belt Club', cents: 22000, cadence: 'every_4_weeks' });
  await w.pool.query('update memberships set plan_id = $2 where id = $1', [kid.membership, ids.tl]);
  const changed = await edit(ids.tl, { priceCents: 23000, publicSale: true });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.keptMembers, 1);
  assert.deepEqual(await marks(ids.tl), { active: false, offered: false, public_sale: false, amount_cents: 22000 });
  assert.deepEqual(await marks(changed.body.plan.id), { active: true, offered: true, public_sale: true, amount_cents: 23000 });
  const line = await w.one('select amount_cents, plan_name from imported_billing_schedules where id = $1', [kid.schedule]);
  assert.equal(line.amount_cents, 22000);
  const stopped = await edit(changed.body.plan.id, { offered: false });
  assert.equal(stopped.status, 200);
  assert.deepEqual(await marks(changed.body.plan.id), { active: false, offered: false, public_sale: false, amount_cents: 23000 });
  assert.ok(!(await list(desk, 'locationId=waunakee')).plans.some((p: any) => p.group === 'Black Belt Club'));
});

test('an old price put up for sale is a new row, even on a double tap, and the website needs it for sale first', async () => {
  const kid = await w.kid({ planName: 'Old Standard', cents: 15000 });
  assert.equal((await edit(ids.old, { publicSale: true })).status, 400);
  const both = await Promise.all([edit(ids.old, { offered: true, priceCents: 16000 }), edit(ids.old, { offered: true, priceCents: 16000 })]);
  assert.deepEqual(both.map(out => out.status).sort(), [200, 409]);
  assert.deepEqual(await marks(ids.old), { active: true, offered: false, public_sale: false, amount_cents: 15000 });
  assert.equal((await w.rows(`select 1 from plans where name = 'Old Standard' and offered`)).length, 1);
  assert.equal((await w.one('select plan_id::text as id from memberships where id = $1', [kid.membership])).id, ids.old);
  const made = await w.call(owner, 'POST', '/v1/settings/waunakee/plans', { changes: { name: 'Adults', program: 'taekwondo', priceCents: 60000, interval: 'every_6_months' } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.plan.offered, true);
  assert.equal((await w.call(owner, 'POST', '/v1/settings/waunakee/plans', { changes: { name: 'adults ', program: 'taekwondo', priceCents: 60000, interval: 'every_6_months' } })).status, 409);
});

test('the website lists and takes only what is marked for it', async () => {
  const site = () => w.call('', 'GET', '/v1/public/enroll/plans?school=waunakee');
  const signUp = (planId: string, over = {}) => w.call('', 'POST', '/v1/public/enroll/member', { school: 'waunakee', planId, guardianName: 'Pat Web', email: 'web@example.test', childName: 'Kit Web', ...over }, { PUBLIC_ENROLL_ENABLED: '1' });
  assert.deepEqual((await site()).body.plans, []);
  assert.equal((await signUp(ids.std6)).status, 404);
  assert.equal((await edit(ids.std6, { publicSale: true })).status, 200);
  const shown = (await site()).body;
  assert.deepEqual(shown.plans.map((p: any) => [p.group, p.amountCents, p.pays]), [['Standard (Black Belt Journey)', 110000, 'every 6 months, paid up front']]);
  assert.equal(JSON.stringify(shown).includes('oldPlans'), false);
  const sent = await signUp(ids.std6, { term: 'prepaid_12mo' });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.deepEqual([sent.body.quote.dueTodayCents, sent.body.quote.pays], [110000, 'every 6 months, paid up front'], 'the 12-month deal is not applied');
  assert.equal((await w.one('select term from enrollment_requests order by created_at desc limit 1')).term, 'monthly');
});

test('a GymDesk load never lands on, changes, or marks a membership for sale', async () => {
  const before_ = await marks(ids.std);
  const row: StagingMember = {
    memberId: '10000571', firstName: 'Kid', lastName: 'Load', status: 'active', joined: '2025-01-01', rank: '', email: 'load@example.test', locationId: 'waunakee',
    plan: '2027 Standard (Black Belt Journey)', amountCents: 20000, nextBillOn: '2027-01-05', paidThroughOn: null, prepaid: false, discountBps: 0, discountBlank: true, billingCadence: 'every_4_weeks',
    lastPaidOn: null, manualPayment: false, cardOnFile: true, autopayMethod: 'card', paymentMethodOnFile: true, noPaymentMethod: false, firebaseFamilyId: null, firebaseFamilyScheme: '',
    firebaseStudentKey: 'waunakee:10000571', subscriptionId: 'sub-10000571', explicitNextBillOn: '2027-01-05',
  };
  for (let i = 0; i < 2; i += 1) await withTx(w.pool as any, async client => { await importStaging(client as any, { members: [row], profiles: [], holds: [], waivers: [], rejected: [] }); });
  const same = await w.rows(`select id::text as id, offered from plans where name = $1 order by offered`, [row.plan]);
  assert.deepEqual(same.map(p => p.offered), [false, true], 'one plain row for the load, used twice');
  assert.deepEqual(await marks(ids.std), before_);
  assert.equal((await w.one(`select ms.plan_id::text as id from memberships ms where ms.gymdesk_member_id = '10000571'`)).id, same[0].id);
});

test('each way to pay is quoted, enrolled, previewed, and billed once per period at its own price by the CRM', async () => {
  await w.startOn('waunakee', TODAY);
  const first = plus(3);
  const cases = [
    { plan: ids.std, cents: 20000, next: (on: string) => plus(28, on) },
    { plan: ids.mini, cents: 12000, next: (_: string, n: number) => months(first, n) },
    { plan: ids.std6, cents: 110000, next: (_: string, n: number) => months(first, 6 * n) },
  ];
  await w.pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 290, card_fee_fixed_cents = 0 where location_id = 'waunakee'`);
  const quote = await w.call(desk, 'POST', '/v1/enroll/quote', { locationId: 'waunakee', planIds: cases.map(c => c.plan), firstPaymentOn: first });
  assert.equal(quote.status, 200, JSON.stringify(quote.body));
  assert.deepEqual(quote.body.lines.map((line: any) => [line.amountCents, line.nextPaymentOn, line.cardCents]), cases.map(c => [c.cents, c.next(first, 1), Math.round(c.cents * 1.029)]));

  const joined: Array<(typeof cases)[number] & { profile: string; membership: string }> = [];
  for (const [at, row] of cases.entries()) {
    const out = await enroll(desk, row.plan, { firstPaymentOn: first });
    assert.equal(out.status, 201, JSON.stringify(out.body));
    assert.deepEqual([out.body.charged, out.body.billingReady, out.body.members[0].amountCents, out.body.members[0].nextPaymentOn], [false, true, row.cents, row.next(first, 1)]);
    await w.card(out.body.familyId, 'waunakee', '815550' + at);
    joined.push({ ...row, profile: '815550' + at, membership: out.body.members[0].membershipId });
  }
  assert.equal(w.charges.length, 0, 'enrolling charges nothing');
  for (const kid of joined) {
    const line = await w.one(`select source, amount_cents, crm_next_bill_on::text as next from imported_billing_schedules where membership_id = $1`, [kid.membership]);
    assert.deepEqual(line, { source: 'crm', amount_cents: kid.cents, next: first }, 'the CRM owns this bill, not a line from GymDesk');
  }

  // The billing preview an owner looks at, on the first bill date.
  w.at(first);
  const preview = await handleBillingActions({ method: 'GET', parts: ['v1', 'admin', 'billing', 'preview'], search: new URLSearchParams(), actor: OWNER, body: {}, pool: w.pool as any, env: ENV as any, deps: w.deps() }) as any;
  const seen = (membership: string) => preview.body.lines.filter((line: any) => line.membershipId === membership).map((line: any) => [line.action, line.dueOn, line.tuitionCents, line.totalCents]);
  for (const kid of joined) assert.deepEqual(seen(kid.membership), [['charge', first, kid.cents, Math.round(kid.cents * 1.029)]]);
  assert.equal(w.charges.length, 0, 'looking charges nothing');
  const until = months(first, 7);
  await w.through(TODAY, until);
  for (const kid of joined) {
    const due = [];
    for (let n = 1, on = first; on <= until; n += 1) { due.push(on); on = kid.next(on, n); }
    const got = w.charges.filter(charge => charge.profile === kid.profile);
    assert.deepEqual(got.map(charge => [charge.at, charge.cents]), due.map(on => [on, Math.round(kid.cents * 1.029)]), `${kid.cents}`);
  }
  assert.equal(w.charges.filter(charge => charge.profile === joined[2].profile).length, 2, 'the 6-month price is taken on day one and six months later');
});

const schedule = async (membership: string) => w.one(
  `select coalesce(crm_next_bill_on, gymdesk_next_bill_on)::text as next, amount_cents, billing_cadence from imported_billing_schedules where membership_id = $1 and schedule_status = 'active'`, [membership]);
const kidOf = (out: any) => out.body.members[0] as { memberId: string; membershipId: string };

test('a hold on six months paid up front moves the next bill by the days on hold, and it is charged once', async () => {
  await w.startOn('waunakee', TODAY);
  const out = await enroll(desk, ids.std6);
  const kid = kidOf(out);
  await w.card(out.body.familyId, 'waunakee', '81001');
  await w.through(TODAY, TODAY);
  assert.equal(w.charges.length, 1);
  const due = months(TODAY, 6);
  assert.equal((await schedule(kid.membershipId)).next, due);
  const call = (path: string, body: object) => w.call(owner, 'POST', `/v1/memberships/${kid.membershipId}/${path}`, body);

  // 31 days over the bill date, asked for the other way. It used to wait for the bill after: 6 free months.
  const over = { startOn: plus(-5, due), endOn: plus(25, due), reason: 'travel', billingMode: 'keep_day_prorate' };
  const shown = await call('freeze/preview', over);
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
  assert.equal((shown.body.preview ?? shown.body).nextBillAfter, plus(31, due), 'the preview shows the same date');
  const held = await call('freeze', over);
  assert.equal(held.status, 201, JSON.stringify(held.body));
  assert.equal((await schedule(kid.membershipId)).next, plus(31, due));
  await w.through(plus(-2, due), plus(33, due));
  assert.deepEqual(w.charges.map(c => c.cents), [w.charges[0].cents, w.charges[0].cents], 'charged once, after the hold');
});

test('a hold in the middle of six paid months still gives the days back', async () => {
  const kid = kidOf(await enroll(desk, ids.std6));
  await w.pool.query('update imported_billing_schedules set crm_next_bill_on = $2 where membership_id = $1', [kid.membershipId, months(TODAY, 6)]);
  await w.pool.query('update memberships set next_bill_on = $2 where id = $1', [kid.membershipId, months(TODAY, 6)]);
  const body = { startOn: plus(10), endOn: plus(70), reason: 'travel' };
  const call = (path: string) => w.call(owner, 'POST', `/v1/memberships/${kid.membershipId}/${path}`, body);
  const shown = await call('freeze/preview');
  const after = plus(61, months(TODAY, 6));
  assert.equal((shown.body.preview ?? shown.body).nextBillAfter, after);
  assert.equal((await call('freeze')).status, 201);
  await w.startOn('waunakee', TODAY);
  await w.through(plus(-1, months(TODAY, 6)), plus(1, months(TODAY, 6)));
  assert.equal((await schedule(kid.membershipId)).next, after);
});

test('the price saved is the price that was shown, or nothing is saved', async () => {
  const quoted = (await w.call(desk, 'POST', '/v1/enroll/quote', { locationId: 'waunakee', planIds: [ids.std6] })).body.lines[0].amountCents;
  assert.equal((await edit(ids.std6, { priceCents: 130000 })).status, 200);
  const student = (quotedCents: number) => ({ students: [{ firstName: 'Kit', lastName: 'Sample', birthDate: '2016-05-04', planId: ids.std6, quotedCents }] });
  const before = (await w.one('select count(*)::int as n from members')).n;
  const stale = await enroll(desk, ids.std6, student(quoted));
  assert.deepEqual([stale.status, stale.body.error?.code], [409, 'price_changed']);
  assert.equal((await w.one('select count(*)::int as n from members')).n, before, 'nothing was saved');
  const now = await enroll(desk, ids.std6, student(130000));
  assert.equal(now.status, 201, JSON.stringify(now.body));
  assert.equal((await schedule(kidOf(now).membershipId)).amount_cents, 130000);
});

test('a price edited while people are being enrolled never bills an amount nobody was shown', async () => {
  const [changed, ...outs] = await Promise.all([edit(ids.std, { priceCents: 21000 }), ...Array.from({ length: 5 }, () => enroll(desk, ids.std))]);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  for (const out of outs.filter(row => row.status === 201)) {
    const kid = kidOf(out) as any;
    const saved = await w.one('select p.amount_cents from memberships ms join plans p on p.id = ms.plan_id where ms.id = $1', [kid.membershipId]);
    assert.deepEqual([(await schedule(kid.membershipId)).amount_cents, saved.amount_cents], [kid.amountCents, kid.amountCents]);
  }
  assert.ok(outs.every(row => [201, 404].includes(row.status)), JSON.stringify(outs.map(row => row.status)));
});

test('a second press after a lost answer names the student it already saved', async () => {
  const guardian = { firstName: 'Pat', lastName: 'Lost', email: 'lost@example.test' };
  const first = await enroll(desk, ids.std, { guardian });
  const again = await enroll(desk, ids.std, { guardian });
  assert.deepEqual([again.status, again.body.error?.code, again.body.memberId], [409, 'already_member', kidOf(first).memberId]);
});

test('the desk is shown a plan change before it is made, and a price that moved in between stops it', async () => {
  // To a membership that does not cost more, which the front desk can save without a manager.
  const kid = kidOf(await enroll(desk, ids.tl));
  const move = (body: object) => w.call(desk, 'POST', `/v1/memberships/${kid.membershipId}/transfer`, { toPlanId: ids.std, ...body });
  const shown = await move({ preview: true });
  assert.deepEqual([shown.status, shown.body.amountCents, shown.body.pays, shown.body.nowCents, shown.body.nextBillOn], [200, 20000, 'every 4 weeks', 22000, TODAY]);
  assert.equal((await schedule(kid.membershipId)).amount_cents, 22000, 'looking changes nothing');
  assert.equal((await edit(ids.std, { priceCents: 19500 })).status, 200);
  const stale = await move({ expectedCents: 20000 });
  assert.deepEqual([stale.status, stale.body.error?.code], [409, 'price_changed']);
  assert.equal((await move({ expectedCents: 19500 })).status, 200);
  assert.equal((await schedule(kid.membershipId)).amount_cents, 19500);
  // A membership that costs more is a question for a manager, before anything is shown as ready to save.
  const up = await move({ toPlanId: ids.tl, preview: true });
  assert.deepEqual([up.status, up.body.error?.code, up.body.askManager], [409, 'price_required', true]);
  const coachTry = await w.call(coach, 'POST', `/v1/memberships/${kid.membershipId}/transfer`, { toPlanId: ids.std });
  assert.equal(coachTry.status, 403);
});

test('a live profile gives the membership to the desk to change, and to an instructor to read', async () => {
  const kid = kidOf(await enroll(desk, ids.std));
  const see = async (who: string) => (await w.call(who, 'GET', '/v1/desk/members/' + kid.memberId)).body;
  const seen = await see(desk);
  assert.deepEqual(seen.memberships.map((row: any) => [row.id, row.planName, row.canChange]), [[kid.membershipId, '2027 Standard (Black Belt Journey)', true]]);
  assert.deepEqual([seen.canSetPrice, (await see(manager)).canSetPrice], [false, true]);
  assert.equal((await see(coach)).memberships[0].canChange, false);
});

test('a membership made here is never said to be collected by GymDesk', async () => {
  const kid = kidOf(await enroll(desk, ids.std));
  // GymDesk collects at this school, whatever today's date is.
  await w.pool.query(`update merchant_accounts set billing_start_on = null where location_id = 'waunakee'`);
  const imported = await w.kid({ planName: 'Old Standard', cents: 15000, dueOn: TODAY });
  const next = async (member: string) => (await w.call(owner, 'GET', '/v1/desk/members/' + member)).body.upcoming;
  const ours = await next(kid.memberId);
  assert.deepEqual([ours.gymdeskCollects, ours.deskCollects], [false, true]);
  const theirs = await next(imported.member);
  assert.deepEqual([theirs.gymdeskCollects, theirs.deskCollects], [true, false]);
});

test('counts include people who owe or are leaving, and a $0 or grandfathered price follows the website rules', async () => {
  for (const status of ['active', 'past_due', 'hold', 'pending_cancel', 'cancelled']) {
    const kid = kidOf(await enroll(desk, ids.mini));
    await w.pool.query('update memberships set status = $2::membership_status where id = $1', [kid.membershipId, status]);
  }
  const rows = (await w.call(owner, 'GET', '/v1/enroll/memberships?locationId=waunakee')).body.plans;
  assert.equal(rows.find((p: any) => p.id === ids.mini).members, 4);
  assert.equal((await edit(ids.tl, { priceCents: 0, publicSale: true })).body.error?.message, 'A $0 membership cannot be on the website.');
  await w.pool.query('update plans set grandfathered = true where id = $1', [ids.tl]);
  assert.equal((await edit(ids.tl, { publicSale: true })).status, 200);
  const sold = (await w.call('', 'GET', '/v1/public/enroll/plans?locationId=waunakee')).body.plans || [];
  assert.ok(JSON.stringify(sold).includes('Black Belt Club'), 'marked for the website means it is on the website');
});

test('an open-ended hold on six paid months gives back the days when they return, from either screen', async () => {
  const start = async () => {
    const kid = kidOf(await enroll(desk, ids.std6));
    const due = plus(20);
    await w.pool.query('update imported_billing_schedules set crm_next_bill_on = $2 where membership_id = $1', [kid.membershipId, due]);
    await w.pool.query('update memberships set next_bill_on = $2 where id = $1', [kid.membershipId, due]);
    return { ...kid, due };
  };
  const mode = async (id: string) => (await w.one('select billing_mode from membership_freezes where membership_id = $1', [id])).billing_mode;
  const a = await start();
  const held = await w.call(owner, 'POST', `/v1/memberships/${a.membershipId}/freeze`, { startOn: TODAY, indefinite: true, reason: 'travel' });
  assert.equal(held.status, 201, JSON.stringify(held.body));
  assert.equal(await mode(a.membershipId), 'shift');
  assert.equal((await schedule(a.membershipId)).next, a.due, 'no date is guessed while the hold is open');
  const back = await w.call(owner, 'POST', `/v1/memberships/${a.membershipId}/resume`, {});
  assert.equal(back.status, 200, JSON.stringify(back.body));
  const moved = (await schedule(a.membershipId)).next;
  assert.ok(moved >= a.due && moved <= plus(1, a.due), `moved by the days on hold, not by a term: ${moved}`);

  const b = await start();
  const pipe = await w.call(owner, 'POST', '/v1/members/pipeline/hold', { memberId: b.memberId, reason: 'travel', resumeOn: plus(31) });
  assert.equal(pipe.status, 200, JSON.stringify(pipe.body));
  assert.equal(await mode(b.membershipId), 'shift');
  assert.equal((await schedule(b.membershipId)).next, plus(31, b.due), 'today through 30 days out is 31 days');
});

test('an old hold that is over does not move a six-month bill later on', async () => {
  const out = await enroll(desk, ids.std6);
  const kid = kidOf(out);
  await w.card(out.body.familyId, 'waunakee', '81002');
  const due = plus(20);
  await w.pool.query('update imported_billing_schedules set crm_next_bill_on = $2 where membership_id = $1', [kid.membershipId, due]);
  await w.pool.query('update memberships set anchor_day = $2 where id = $1', [kid.membershipId, Number(due.slice(8, 10))]);
  await w.pool.query(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, $2, $3, 'travel', 'ended')`, [kid.membershipId, plus(-60), plus(-30)]);
  await w.startOn('waunakee', TODAY);
  await w.through(plus(19), due);
  assert.equal((await schedule(kid.membershipId)).next, months(due, 6), 'billed on its day');
});

// ---- With credits on tuition ----------------------------------------------------

const nextOf = async (member: string) => (await w.call(owner, 'GET', '/v1/desk/members/' + member)).body.upcoming;
/** Look at what the credit does, then add it, like the profile does. */
const addCredit = async (kid: { memberId: string }, amountCents: number, over: Record<string, unknown> = {}) => {
  const body = { memberId: kid.memberId, appliesTo: 'student', locationId: 'waunakee', amountCents, reason: 'Helps out', ...over };
  const seen = await w.call(owner, 'POST', '/v1/tuition-credits', body);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  const done = await w.call(owner, 'POST', '/v1/tuition-credits', { ...body, confirm: true, expectedCents: seen.body.lowered[0]?.totalCents, requestKey: randomUUID() });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  return done.body;
};

test('a credit that covers a whole payment is not a payment the desk took', async () => {
  await w.pool.query(`update merchant_accounts set billing_start_on = null where location_id = 'waunakee'`);
  const kid = kidOf(await enroll(desk, ids.std));
  const credits = await addCredit(kid, 20000);
  assert.deepEqual([credits.gymdeskCollects, credits.deskCollects], [[], ['waunakee']], 'GymDesk does not know this membership');
  const next = await nextOf(kid.memberId);
  assert.deepEqual([next.deskCollects, next.gymdeskCollects, next.paidAtDesk], [true, false, false]);
});

test('a credit is refused on a payment the desk takes by hand, and the reason does not send anyone to GymDesk', async () => {
  await w.startOn('waunakee', plus(20));
  const kid = kidOf(await enroll(desk, ids.std));
  const { scheduleId } = await nextOf(kid.memberId);
  const no = await w.call(owner, 'POST', '/v1/tuition-credits', { memberId: kid.memberId, appliesTo: 'payment', scheduleId, dueOn: TODAY, locationId: 'waunakee', amountCents: 5000, reason: 'Helps out' });
  assert.deepEqual([no.status, no.body.error?.code], [409, 'desk_collects']);
  assert.doesNotMatch(no.body.error.message, /GymDesk/);
});

test('a credit chosen for a payment that a hold moved goes along when the hold is made shorter', async () => {
  await w.startOn('waunakee', TODAY);
  const out = await enroll(desk, ids.std6);
  const kid = kidOf(out);
  await w.card(out.body.familyId, 'waunakee', '81003');
  await w.pool.query('update imported_billing_schedules set crm_next_bill_on = $2 where membership_id = $1', [kid.membershipId, plus(20)]);
  await w.pool.query('update memberships set next_bill_on = $2 where id = $1', [kid.membershipId, plus(20)]);
  const held = await w.call(owner, 'POST', `/v1/memberships/${kid.membershipId}/freeze`, { startOn: plus(5), endOn: plus(65), reason: 'travel' });
  assert.equal(held.status, 201, JSON.stringify(held.body));
  const far = (await schedule(kid.membershipId)).next;
  assert.equal(far, plus(81));
  await addCredit(kid, 5000, { appliesTo: 'payment', scheduleId: (await nextOf(kid.memberId)).scheduleId, dueOn: far });
  const freeze = await w.one('select id::text as id from membership_freezes where membership_id = $1', [kid.membershipId]);
  const cut = await w.call(owner, 'PATCH', `/v1/memberships/${kid.membershipId}/freeze/${freeze.id}`, { endOn: plus(11) });
  assert.equal(cut.status, 200, JSON.stringify(cut.body));
  assert.equal((await schedule(kid.membershipId)).next, plus(27));
  await w.through(plus(26), plus(28));
  assert.deepEqual(w.charges.map(charge => [charge.at, charge.cents]), [[plus(27), 105000]], 'the credit is used on the payment it was chosen for');
});

test('a plan change says which later price it cancels, and only when it does', async () => {
  const kid = kidOf(await enroll(desk, ids.std));
  await w.pool.query('update imported_billing_schedules set rate_2027_cents = 23900, rate_effective_on = $2 where membership_id = $1', [kid.membershipId, plus(40)]);
  // Black Belt Club costs more than they pay today, so a manager enters the price.
  const move = (body: object) => w.call(manager, 'POST', `/v1/memberships/${kid.membershipId}/transfer`, { toPlanId: ids.tl, amountCents: 22000, ...body });
  assert.deepEqual((await nextOf(kid.memberId)).later, { on: plus(40), cents: 23900 });
  assert.deepEqual((await move({ preview: true })).body.cancelsLater, { on: plus(40), cents: 23900 });
  assert.equal((await move({ preview: true, effectiveOn: plus(60) })).body.cancelsLater, null, 'that price starts before the change does');
  assert.equal((await move({ expectedCents: 22000 })).status, 200);
  const next = await nextOf(kid.memberId);
  assert.deepEqual([next.amountCents, next.later], [22000, null]);
  assert.equal((await move({ preview: true, toPlanId: ids.std, amountCents: undefined })).body.cancelsLater, null);
});

test('enrolling into a family with unused credit says so, and does not count a brother’s own credit', async () => {
  const guardian = { firstName: 'Pat', lastName: 'Credit', email: 'credit@example.test' };
  const first = await enroll(desk, ids.std, { guardian });
  assert.equal(first.body.creditCents, 0);
  const give = (member: string | null, location: string, cents: number) => w.pool.query(
    `insert into tuition_credits (family_id, member_id, location_id, amount_cents, remaining_cents, reason) values ($1, $2, $3, $4, $4, 'manual_staff')`, [first.body.familyId, member, location, cents]);
  await give(null, 'waunakee', 5000);
  await give(kidOf(first).memberId, 'waunakee', 700);
  const second = await enroll(desk, ids.std, { guardian, students: [{ firstName: 'Ren', lastName: 'Credit', birthDate: '2017-05-04', planId: ids.std }] });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.deepEqual([second.body.familyId === first.body.familyId, second.body.members[0].amountCents, second.body.creditCents], [true, 20000, 5000]);
});
