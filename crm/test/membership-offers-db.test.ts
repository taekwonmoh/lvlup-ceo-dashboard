/**
 * What is for sale, who sees old prices, and a new enrollment billed for each way to pay.
 * Real Postgres, a pretend card network, invented people and prices.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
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
const MIGRATION = readFileSync(new URL('../migrations/181_membership_offers.sql', import.meta.url), 'utf8');

const OWNER = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as any;

let w: World;
let ids: Record<string, string>;
let owner = '';
let desk = '';
let manager = '';
let coach = '';

before(async () => { w = await makeWorld('crm_membership_offers_test'); });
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
    tl: await add('waunakee', '2027 Tiger Leaders', 22000, 'every_4_weeks', true),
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
  assert.equal(groupName('2027 Tiger Leaders - 6 months prepaid'), 'Tiger Leaders');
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
    ['Tiger Leaders', 'every 4 weeks', 22000], ['Mini-Tigers', 'a month', 12000],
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
  const stayed = await move(desk, { toPlanId: ids.old, amountCents: 14000 });
  assert.equal(stayed.status, 200, JSON.stringify(stayed.body));
  const moved = await move(desk, { toPlanId: ids.std6, amountCents: 110000 });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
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
  const kid = await w.kid({ planName: '2027 Tiger Leaders', cents: 22000, cadence: 'every_4_weeks' });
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
  assert.ok(!(await list(desk, 'locationId=waunakee')).plans.some((p: any) => p.group === 'Tiger Leaders'));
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
