/**
 * A Standard 3x student who upgrades pays the same as a Standard 2x student, on a real database.
 * Invented people and prices in the shape of the catalog. The owner: "Both should pay 279."
 *
 *   - the set amount goes on top of the 2x price at every school, every 4 weeks and monthly
 *   - the discount on the bill carries over
 *   - never to Tiger Leaders: the owner, "3x not avail at tigers level"
 *   - no certain 2x price: a manager types the price, and nothing is guessed
 *   - prepaid to ADP: the difference between ADP and 3x for each pay period left, never below zero
 *   - the add-on clean-up, other rhythms: a stop
 *   - 2x students, grandfathered prices, Tiger Leaders to ADP and Legacy are as they were
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { chicagoToday } from '../src/dates.ts';
import { THREE_X_AGE_WORDS } from '../src/three-x-age.ts';
import { THREE_X_WORDS, threeXPlan, twoXBase } from '../src/upgrade-3x-base.ts';
import { WORDS } from '../src/upgrade-flow.ts';
import { UPGRADE_ADD_CENTS } from '../src/upgrade-rules.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';

const TODAY = chicagoToday();
const plus = (days: number) => new Date(Date.parse(TODAY) + days * 86400000).toISOString().slice(0, 10);
const DUE = plus(7) > '2027-01-05' ? plus(7) : '2027-01-05';
const SCHOOLS = ['waunakee', 'verona', 'eastmad', 'deforest'];
/** Every 4 weeks: [2x, 3x]. The 3x prices are the owner's. The 2x prices are invented. */
const PRICES: Record<string, [number, number]> = { waunakee: [22400, 27900], verona: [20400, 25900], eastmad: [19400, 24900], deforest: [19400, 24900] };
const TWO = '2027 Standard Membership';
const THREE = '2027 Standard 3x Membership';

let w: World;
let owner = '';
let manager = '';
let desk = '';
const adp: Record<string, string> = {};
const tigers: Record<string, string> = {};

const group = (name: string, planGroup: string, perWeek: number | null = null) => w.pool.query(
  `insert into class_access_plans (name_key, name, plan_group, per_week) values (public.class_name_key($1), $1, $2, $3)
   on conflict (name_key) do update set plan_group = excluded.plan_group, per_week = excluded.per_week`, [name, planGroup, perWeek]);
/** A plan the school sells now. */
async function sell(school: string, name: string, cents: number, interval = 'every_4_weeks') {
  const id = await w.plan(school, name, cents, interval);
  await w.pool.query(`update plans set offered = true where id = $1`, [id]);
  return id;
}

before(async () => { w = await makeWorld('crm_upgrade_threex_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate membership_transfers, scheduled_cancellations, membership_upgrades, membership_step_downs, scheduled_payment_overrides, billing_gateway_claims cascade');
  await w.pool.query('delete from class_access_plans');
  await w.pool.query(`update crm_feature_flags set enabled = (key = 'upgrade_flow') where key like 'upgrade_%'`);
  const login = (role: string, access: Record<string, boolean>) => w.login({
    role: 'staff', platformRole: role, email: `${role}@example.test`, locationIds: SCHOOLS, canFinance: access.revenue === true, access,
  });
  owner = w.login();
  manager = login('school_lead', { revenue: true, billing: true });
  desk = login('front_desk', { pos: true });
  for (const school of SCHOOLS) {
    await sell(school, TWO, PRICES[school][0]);
    await sell(school, THREE, PRICES[school][1]);
    adp[school] = await sell(school, '2027 Athlete Development Program', PRICES[school][0] + 5500);
    tigers[school] = await sell(school, '2027 Tiger Leaders', PRICES[school][0] + 2500);
  }
  await group('Standard', 'standard', 2);
  await group(TWO, 'standard', 2);
  await group(THREE, 'standard', 3);
  await group('2027 Athlete Development Program', 'adp');
  await group('2027 Tiger Leaders', 'tigers');
  await group('2027 Legacy', 'legacy');
  await group('LVLUP - ADP Add-On', 'adp');
});

const change = (who: string, kid: Kid, body: Record<string, unknown>) => w.call(who, 'POST', `/v1/memberships/${kid.membership}/transfer`, body);
const bill = (kid: Kid) => w.one(`select amount_cents, discount_bps, billing_cadence, schedule_status from imported_billing_schedules where id = $1`, [kid.schedule]);
const ok = (out: { status: number; body: any }) => { assert.equal(out.status, 200, JSON.stringify(out.body)); return out.body; };
const stop = (out: { status: number; body: any }, code: string, message?: string) => {
  assert.equal(out.status, 409, JSON.stringify(out.body));
  assert.equal(out.body.error.code, code, JSON.stringify(out.body));
  if (message != null) assert.equal(out.body.error.message, message);
  assert.equal(out.body.charged, false);
};
const noMoney = async () => {
  assert.equal(w.charges.length, 0);
  assert.equal(Number((await w.one(`select count(*)::int as n from manual_payments`)).n), 0);
};
const kid3 = (school: string, more: Record<string, unknown> = {}) => w.kid({ location: school, planName: THREE, cents: PRICES[school][1], cadence: 'every_4_weeks', dueOn: DUE, ...more });
const kid2 = (school: string, more: Record<string, unknown> = {}) => w.kid({ location: school, planName: TWO, cents: PRICES[school][0], cadence: 'every_4_weeks', dueOn: DUE, ...more });
const money = (cents: number) => '$' + (cents / 100).toFixed(2);

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

test('Athlete Development every 4 weeks: a 3x student and a 2x student pay the same at every school, the 2x price plus $55.00', async () => {
  for (const school of SCHOOLS) {
    const [two, three] = PRICES[school];
    const a = await kid3(school);
    const b = await kid2(school);
    const seen3 = ok(await change(desk, a, { toPlanId: adp[school], preview: true })).upgrade.tuition;
    const seen2 = ok(await change(desk, b, { toPlanId: adp[school], preview: true })).upgrade.tuition;
    assert.equal(seen3.newCents, two + 5500, school);
    assert.equal(seen3.newCents, seen2.newCents, school);
    assert.notEqual(seen3.newCents, three + 5500, school);
    assert.deepEqual(seen3, {
      rule: 'standard_plus', standardCents: two, addCents: 5500, newCents: two + 5500, pays: 'every 4 weeks', cadence: 'every_4_weeks', agreed: false,
      threeX: { nowCents: three, twoXCents: two, twoXPlanName: TWO, message: THREE_X_WORDS.how(money(two)) },
    }, school);
    // The 2x student is told nothing about sizes, and the answer has the keys it always had.
    assert.deepEqual(seen2, { rule: 'standard_plus', standardCents: two, addCents: 5500, newCents: two + 5500, pays: 'every 4 weeks', cadence: 'every_4_weeks', agreed: false }, school);
    ok(await change(desk, a, { toPlanId: adp[school], upgrade: { agreed: true } }));
    ok(await change(desk, b, { toPlanId: adp[school], upgrade: { agreed: true } }));
    assert.deepEqual([Number((await bill(a)).amount_cents), Number((await bill(b)).amount_cents)], [two + 5500, two + 5500], school);
    const saved = await w.one(`select standard_cents, add_cents, new_cents, agreed from membership_upgrades where membership_id = $1`, [a.membership]);
    assert.deepEqual([Number(saved.standard_cents), Number(saved.add_cents), Number(saved.new_cents), saved.agreed], [two, 5500, two + 5500, false], school);
  }
  // The owner's own sum: Waunakee, both pay $279.00, not $279.00 + $55.00.
  assert.equal(PRICES.waunakee[0] + UPGRADE_ADD_CENTS.adp.every_4_weeks, 27900);
  await noMoney();
});

test('monthly: where the school sells both sizes by the month, the 3x student pays the 2x price plus $60.00', async () => {
  for (const school of SCHOOLS) {
    await sell(school, TWO, 23900, 'monthly');
    await sell(school, THREE, 29900, 'monthly');
    const a = await w.kid({ location: school, planName: THREE, cents: 29900, dueOn: DUE });
    const b = await w.kid({ location: school, planName: TWO, cents: 23900, dueOn: DUE });
    const seen3 = ok(await change(desk, a, { toPlanId: adp[school], preview: true })).upgrade.tuition;
    const seen2 = ok(await change(desk, b, { toPlanId: adp[school], preview: true })).upgrade.tuition;
    assert.deepEqual([seen3.newCents, seen3.standardCents, seen3.addCents, seen3.pays], [29900, 23900, 6000, 'a month'], school);
    assert.equal(seen2.newCents, 29900, school);
  }
});

test('monthly with no 2x monthly price at the school: a manager types the price', async () => {
  await sell('waunakee', THREE, 29900, 'monthly');
  const kid = await w.kid({ planName: THREE, cents: 29900, dueOn: DUE });
  stop(await change(manager, kid, { toPlanId: adp.waunakee, preview: true }), 'price_required', THREE_X_WORDS.none);
  const typed = ok(await change(manager, kid, { toPlanId: adp.waunakee, amountCents: 29900, preview: true })).upgrade.tuition;
  assert.deepEqual([typed.rule, typed.newCents, typed.threeX], ['typed', 29900, undefined]);
  // The desk cannot type one.
  const out = await change(desk, kid, { toPlanId: adp.waunakee, amountCents: 29900, preview: true });
  assert.equal(out.status, 403, JSON.stringify(out.body));
});

test('the discount on the bill carries over: 30% off the 2x price, then the set amount', async () => {
  const a = await kid3('waunakee');
  const b = await kid2('waunakee');
  await w.pool.query(`update imported_billing_schedules set discount_bps = 3000 where id = any($1::uuid[])`, [[a.schedule, b.schedule]]);
  const seen3 = ok(await change(desk, a, { toPlanId: adp.waunakee, preview: true })).upgrade.tuition;
  const seen2 = ok(await change(desk, b, { toPlanId: adp.waunakee, preview: true })).upgrade.tuition;
  // 70% of $224.00 is $156.80. Plus $55.00 is $211.80. The 3x student paid 70% of $279.00, $195.30.
  assert.deepEqual([seen3.standardCents, seen3.newCents, seen3.threeX.nowCents], [15680, 21180, 19530]);
  assert.deepEqual([seen2.standardCents, seen2.newCents], [15680, 21180]);
  ok(await change(desk, a, { toPlanId: adp.waunakee, upgrade: { agreed: true } }));
  ok(await change(desk, b, { toPlanId: adp.waunakee, upgrade: { agreed: true } }));
  assert.deepEqual(await bill(a), await bill(b));
});

test('a Standard 3x student is never upgraded to Tiger Leaders, by anybody, with or without a typed price. A 2x student is as before', async () => {
  for (const school of ['waunakee', 'verona', 'eastmad']) {
    const [two] = PRICES[school];
    const a = await kid3(school);
    for (const who of [desk, manager, owner]) {
      stop(await change(who, a, { toPlanId: tigers[school], preview: true }), 'three_x_no_tigers', THREE_X_WORDS.noTigers);
      stop(await change(who, a, { toPlanId: tigers[school], upgrade: { agreed: true } }), 'three_x_no_tigers', THREE_X_WORDS.noTigers);
    }
    for (const who of [manager, owner]) stop(await change(who, a, { toPlanId: tigers[school], amountCents: two + 2500, upgrade: { agreed: true } }), 'three_x_no_tigers', THREE_X_WORDS.noTigers);
    assert.equal(Number((await bill(a)).amount_cents), PRICES[school][1], school);
    // A 3x bill at a price that was agreed by hand, and a 3x plan the school no longer sells, are refused the same way.
    stop(await change(manager, await kid3(school, { cents: 26000, planCents: PRICES[school][1] }), { toPlanId: tigers[school], preview: true }), 'three_x_no_tigers', THREE_X_WORDS.noTigers);
    const up2 = ok(await change(desk, await kid2(school), { toPlanId: tigers[school], preview: true })).upgrade;
    assert.deepEqual([up2.tuition.newCents, up2.tuition.standardCents, up2.tuition.addCents, up2.tuition.threeX], [two + 2500, two, 2500, undefined], school);
  }
  // Two students on one 3x membership: refused the same way, before anything else is asked.
  const shared = await kid3('waunakee');
  const sibling = (await w.one(
    `insert into members (family_id, location_id, first_name, last_name, status) select family_id, 'waunakee', 'Sib', 'Sample', 'active'::member_status from memberships where id = $1 returning id::text as id`, [shared.membership])).id;
  await w.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [shared.membership, sibling]);
  for (const who of [desk, owner]) stop(await change(who, shared, { toPlanId: tigers.waunakee, preview: true }), 'three_x_no_tigers', THREE_X_WORDS.noTigers);
  assert.equal(Number((await w.one(`select count(*)::int as n from membership_upgrades`)).n), 0);
  // DeForest has no Tiger Leaders at all, as before.
  stop(await change(desk, await kid3('deforest'), { toPlanId: tigers.deforest, preview: true }), 'upgrade_not_here', WORDS.notHere);
  await noMoney();
});

// ---------------------------------------------------------------------------
// Nothing is guessed
// ---------------------------------------------------------------------------

test('a 3x bill that is not at the list price: a manager types the price', async () => {
  const kid = await kid3('waunakee', { cents: 26000, planCents: 27900 });
  stop(await change(manager, kid, { toPlanId: adp.waunakee, preview: true }), 'price_required', THREE_X_WORDS.agreed);
  assert.equal(ok(await change(manager, kid, { toPlanId: adp.waunakee, amountCents: 27900, preview: true })).upgrade.tuition.rule, 'typed');
  // A 3x plan paid in another rhythm than the plan is sold in is the same: not the list price.
  const monthly = await w.kid({ planName: THREE, cents: 27900, planCents: 27900, dueOn: DUE });
  await w.pool.query(`update memberships set plan_id = (select id from plans where location_id = 'waunakee' and name = $2 and interval = 'every_4_weeks') where id = $1`, [monthly.membership, THREE]);
  stop(await change(manager, monthly, { toPlanId: adp.waunakee, preview: true }), 'price_required', THREE_X_WORDS.agreed);
});

test('no 2x price, or two to pick from: a manager types the price. The same name in the 2x size settles it', async () => {
  const kid = await kid3('waunakee');
  // An older Standard is also for sale at another price. "2027 Standard Membership" is still the 3x plan's own 2x size.
  await sell('waunakee', 'Standard', 19900, 'every_4_weeks');
  assert.equal(ok(await change(desk, kid, { toPlanId: adp.waunakee, preview: true })).upgrade.tuition.newCents, 27900);
  // Without that name there are two prices and no way to pick.
  await w.pool.query(`update plans set name = '2027 Black Belt Journey' where location_id = 'waunakee' and name = $1`, [TWO]);
  await group('2027 Black Belt Journey', 'standard', 2);
  stop(await change(manager, kid, { toPlanId: adp.waunakee, preview: true }), 'price_required', THREE_X_WORDS.many);
  // One 2x price left: that is the one.
  await w.pool.query(`update plans set offered = false where location_id = 'waunakee' and name = 'Standard'`);
  assert.equal(ok(await change(desk, kid, { toPlanId: adp.waunakee, preview: true })).upgrade.tuition.newCents, 27900);
  // None for sale.
  await w.pool.query(`update plans set offered = false where location_id = 'waunakee' and name = '2027 Black Belt Journey'`);
  stop(await change(manager, kid, { toPlanId: adp.waunakee, preview: true }), 'price_required', THREE_X_WORDS.none);
  // The 2x plan is not on the class access plan list with 2 classes a week.
  await w.pool.query(`update plans set offered = true where location_id = 'waunakee' and name = '2027 Black Belt Journey'`);
  await w.pool.query(`update class_access_plans set per_week = null where name = '2027 Black Belt Journey'`);
  stop(await change(manager, kid, { toPlanId: adp.waunakee, preview: true }), 'price_required', THREE_X_WORDS.none);
  assert.equal(Number((await w.one(`select count(*)::int as n from membership_upgrades`)).n), 0);
});

test('a 3x student who pays every 2 weeks or every 6 months has no set price, as before', async () => {
  const two = await kid3('waunakee', { cents: 13950, planCents: 27900, cadence: 'every_2_weeks' });
  await w.pool.query(`update memberships set plan_id = (select id from plans where location_id = 'waunakee' and name = $2 and interval = 'every_4_weeks') where id = $1`, [two.membership, THREE]);
  stop(await change(manager, two, { toPlanId: adp.waunakee, preview: true }), 'price_required', WORDS.otherRhythm('every 2 weeks'));
  await sell('waunakee', THREE + ' - 6 months prepaid', 163215, 'every_6_months');
  await group(THREE + ' - 6 months prepaid', 'standard', 3);
  const six = await w.kid({ planName: THREE + ' - 6 months prepaid', cents: 163215, cadence: 'every_6_months', dueOn: DUE });
  const out = await change(manager, six, { toPlanId: adp.waunakee, preview: true });
  stop(out, 'price_required');
  assert.match(out.body.error.message, /The set upgrade prices are for monthly and every 4 weeks\. A manager types the agreed price\.$/);
});

test('a prepaid 3x student to ADP pays the difference for the time left, never less than nothing, and a 2x prepaid student is as before', async () => {
  await w.pool.query(`update crm_feature_flags set enabled = true where key = 'upgrade_paid_in_full'`);
  const through = plus(120);
  const next = new Date(Date.parse(through) + 86400000).toISOString().slice(0, 10);
  // Three 3x students: one prepaid 6 months, one 12 months, and one whose plan does not say. And a 2x student.
  const SIX = THREE + ' - 6 months prepaid';
  const YEAR = THREE + ' - 12 months prepaid';
  await group(SIX, 'standard', 3);
  await group(YEAR, 'standard', 3);
  const a = await w.kid({ planName: SIX, cents: 150000, cadence: 'every_6_months', dueOn: next });
  const year = await w.kid({ planName: YEAR, cents: 290000, cadence: 'yearly', dueOn: next });
  const bare = await kid3('waunakee', { dueOn: next });
  const b = await kid2('waunakee', { dueOn: next });
  const all = [a, year, bare, b];
  await w.pool.query(`update memberships set prepaid = true, paid_through_on = $2::date where id = any($1::uuid[])`, [all.map(kid => kid.membership), through]);
  await w.pool.query(`update imported_billing_schedules set paid_through_on = $2::date where id = any($1::uuid[])`, [all.map(kid => kid.schedule), through]);
  const [two, three] = PRICES.waunakee;
  const add = UPGRADE_ADD_CENTS.adp.every_4_weeks;
  const price3 = (cents: number) => w.pool.query(`update plans set amount_cents = $1 where location_id = 'waunakee' and name = $2 and interval = 'every_4_weeks'`, [cents, THREE]);
  const ask = (who: string, kid: Kid, upgrade: Record<string, unknown> = {}, more: Record<string, unknown> = { preview: true }) =>
    change(who, kid, { toPlanId: adp.waunakee, amountCents: two + add, upgrade, ...more });

  // The same permissions as any prepaid upgrade: a manager's change, and the bill after the prepaid time is typed.
  stop(await change(desk, a, { toPlanId: adp.waunakee, preview: true }), 'prepaid_ask_manager', WORDS.prepaidAskManager);
  stop(await change(manager, a, { toPlanId: adp.waunakee, preview: true }), 'price_required', WORDS.prepaidPrice);

  // Today ADP (2x plus the set amount) costs what 3x costs: nothing more to pay. No monthly prices here, so no monthly count.
  assert.equal(two + add, three);
  const even = ok(await ask(manager, a)).upgrade.prepaid;
  assert.deepEqual(even.extra, { monthly: null, every_4_weeks: 0 });
  assert.deepEqual(even.threeX.every_4_weeks, { extraCents: 0, adpCents: two + add, threeXCents: three, twoXCents: two });
  assert.equal(even.proposed.every_4_weeks, 4);
  stop(await ask(manager, a, { prepaid: { rhythm: 'monthly', periodsLeft: 3, choice: 'extra' } }), 'three_x_prepaid_no_price', THREE_X_WORDS.prepaidNoPrice('monthly'));

  // The 3x price goes down by $10.00: the difference is read from the catalog, $10.00 for each 4 weeks left.
  await price3(three - 1000);
  for (const who of [manager, owner]) {
    const seen = ok(await ask(who, a, { prepaid: { rhythm: 'every_4_weeks', periodsLeft: 4, choice: 'lump' } })).upgrade;
    assert.deepEqual(seen.prepaid.extra, { monthly: null, every_4_weeks: 1000 });
    // All at once is less the discount they prepaid for. 6 months is 10 percent: 4 x $10.00 = $40.00, then $36.00.
    assert.deepEqual([seen.prepaid.extraTotalCents, seen.prepaid.lumpCents, seen.prepaid.threeX.termMonths, seen.prepaid.threeX.lumpPercent], [4000, 3600, 6, 10]);
    assert.equal(seen.prepaid.threeX.message, THREE_X_WORDS.prepaidHow('$10.00', money(two + add), money(three - 1000), 'every 4 weeks'));
    // The upgrade fee is the same fee.
    assert.deepEqual([seen.fee.listCents, seen.fee.dueCents], [34900, 34900]);
  }
  stop(await ask(manager, a, { prepaid: { rhythm: 'every_4_weeks', periodsLeft: 5, choice: 'extra' } }), 'prepaid_too_many');
  // 12 months is 15 percent: $40.00, then $34.00.
  const twelve = ok(await ask(manager, year, { prepaid: { rhythm: 'every_4_weeks', periodsLeft: 4, choice: 'lump' } })).upgrade.prepaid;
  assert.deepEqual([twelve.extraTotalCents, twelve.lumpCents, twelve.threeX.termMonths, twelve.threeX.lumpPercent], [4000, 3400, 12, 15]);
  // A plan that does not say 6 or 12 months: all at once is not worked out, and each pay period still is.
  const unsure = ok(await ask(manager, bare, { prepaid: { rhythm: 'every_4_weeks', periodsLeft: 4, choice: 'extra' } })).upgrade.prepaid;
  assert.deepEqual([unsure.extraTotalCents, unsure.lumpCents, unsure.threeX.termMonths], [4000, null, null]);
  stop(await ask(manager, bare, { prepaid: { rhythm: 'every_4_weeks', periodsLeft: 4, choice: 'lump' } }), 'three_x_prepaid_no_term', THREE_X_WORDS.prepaidNoTerm);
  // The 2x prepaid student keeps 15 percent for all at once, whatever the term: 4 x $55.00 = $220.00, then $187.00.
  const old = ok(await ask(manager, b, { prepaid: { rhythm: 'every_4_weeks', periodsLeft: 4, choice: 'lump' } })).upgrade.prepaid;
  assert.deepEqual([old.extraTotalCents, old.lumpCents], [22000, 18700]);

  // The 2x prepaid student pays the set extra, as before, and is told nothing about sizes.
  const plain = ok(await ask(manager, b)).upgrade.prepaid;
  assert.deepEqual([plain.extra, plain.threeX], [{ monthly: 6000, every_4_weeks: 5500 }, undefined]);

  // A 3x price above what ADP costs: never less than nothing, and nothing is given back.
  await price3(two + add + 2000);
  const over = ok(await ask(manager, a, { prepaid: { rhythm: 'every_4_weeks', periodsLeft: 4, choice: 'lump' } })).upgrade.prepaid;
  assert.deepEqual([over.extra.every_4_weeks, over.extraTotalCents, over.lumpCents], [0, 0, 0]);
  // Saved with nothing more to pay: the fee is the only payment, and no payment of $0.00 is made.
  ok(await ask(manager, year, { agreed: true, prepaid: { rhythm: 'every_4_weeks', periodsLeft: 4, choice: 'lump' } }, {}));
  assert.deepEqual((await w.pool.query(`select d.kind, d.amount_cents from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id where u.membership_id = $1`, [year.membership])).rows
    .map(due => [due.kind, Number(due.amount_cents)]), [['fee', 34900]]);

  // Saved: four payments of $10.00 to take, one every 4 weeks, and the fee. Nothing is charged by itself.
  await price3(three - 1000);
  ok(await ask(manager, a, { agreed: true, prepaid: { rhythm: 'every_4_weeks', periodsLeft: 4, choice: 'extra' } }, {}));
  const dues = (await w.pool.query(
    `select d.kind, d.seq, d.amount_cents, d.state from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id where u.membership_id = $1 order by d.kind, d.seq`, [a.membership])).rows;
  assert.deepEqual(dues.map(due => [due.kind, Number(due.seq), Number(due.amount_cents), due.state]),
    [['fee', 1, 34900, 'due'], ...[1, 2, 3, 4].map(k => ['prepaid_extra', k, 1000, 'due'])]);
  assert.equal((await w.one(`select paid_through_on::text as on from memberships where id = $1`, [a.membership])).on, through);
  await noMoney();
});

test('a prepaid 3x student: an owner is still asked while paid in full is off, at a school move, and for a plan with two 2x prices', async () => {
  const through = plus(120);
  const next = new Date(Date.parse(through) + 86400000).toISOString().slice(0, 10);
  const a = await kid3('waunakee', { dueOn: next });
  await w.pool.query(`update memberships set prepaid = true, paid_through_on = $2::date where id = $1`, [a.membership, through]);
  await w.pool.query(`update imported_billing_schedules set paid_through_on = $2::date where id = $1`, [a.schedule, through]);
  for (const who of [manager, owner]) stop(await change(who, a, { toPlanId: adp.waunakee, amountCents: 27900, preview: true }), 'prepaid_ask_owner', WORDS.prepaidAskOwner);
  await w.pool.query(`update crm_feature_flags set enabled = true where key = 'upgrade_paid_in_full'`);
  stop(await change(owner, a, { toPlanId: adp.verona, toLocationId: 'verona', amountCents: 25900, preview: true }), 'prepaid_ask_owner', THREE_X_WORDS.prepaidSchool);
  // Two 2x prices and no name to settle it: no difference is guessed.
  await w.pool.query(`update plans set name = '2027 Black Belt Journey' where location_id = 'waunakee' and name = $1`, [TWO]);
  await group('2027 Black Belt Journey', 'standard', 2);
  await sell('waunakee', 'Standard', 19900, 'every_4_weeks');
  const seen = ok(await change(owner, a, { toPlanId: adp.waunakee, amountCents: 27900, preview: true })).upgrade.prepaid;
  assert.deepEqual(seen.extra, { monthly: null, every_4_weeks: null });
  stop(await change(owner, a, { toPlanId: adp.waunakee, amountCents: 27900, preview: true, upgrade: { prepaid: { rhythm: 'every_4_weeks', periodsLeft: 2, choice: 'lump' } } }),
    'three_x_prepaid_no_price', THREE_X_WORDS.prepaidNoPrice('every 4 weeks'));
  assert.equal(Number((await w.one(`select count(*)::int as n from membership_upgrades`)).n), 0);
});

test('a 3x student with an ADP add-on bill: change to 2x first, and nothing is added up', async () => {
  const kid = await kid3('waunakee', { name: 'Sam' });
  await w.pool.query(
    `insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
     values ('waunakee', 'waunakee', $1, $2, 'LVLUP - ADP Add-On', 6000, 'every_4_weeks', 'active', 'card', $3::date, $3::date)`, [kid.gymdesk, kid.membership, DUE]);
  stop(await change(manager, kid, { toPlanId: adp.waunakee, preview: true }), 'three_x_merge', THREE_X_WORDS.merge('Sam Sample'));
});

test('a grandfathered 3x plan the school no longer sells, billed at its own price: a manager types the price', async () => {
  // The school sells a 2x monthly price today. The old 3x plan is not for sale, and its price was never next to that one.
  await sell('waunakee', TWO, 23900, 'monthly');
  const old = '3X/week Grandfathered Monthly Standard';
  await w.plan('waunakee', old, 18900, 'monthly');
  await group(old, 'standard', 3);
  const kid = await w.kid({ planName: old, cents: 18900, planCents: 18900, dueOn: DUE });
  stop(await change(manager, kid, { toPlanId: adp.waunakee, preview: true }), 'price_required', THREE_X_WORDS.agreed);
  stop(await change(desk, kid, { toPlanId: adp.waunakee, preview: true }), 'price_required', THREE_X_WORDS.agreed);
  const typed = ok(await change(manager, kid, { toPlanId: adp.waunakee, amountCents: 24900, preview: true })).upgrade.tuition;
  assert.deepEqual([typed.rule, typed.newCents, typed.standardCents, typed.addCents, typed.threeX], ['typed', 24900, 18900, 6000, undefined]);
});

test('the old price is never kept as a promotion when it is not lower than the new price', async () => {
  // ADP from 3x at the list price is the same $279.00, so there is no old price to keep.
  const same = await kid3('waunakee');
  const none = ok(await change(desk, same, { toPlanId: adp.waunakee, preview: true })).upgrade.promo;
  assert.deepEqual([none.offered, none.whyNot, none.oldCents], [false, 'not_lower', 27900]);
  stop(await change(desk, same, { toPlanId: adp.waunakee, upgrade: { agreed: true, keepOldBills: 2 } }), 'promo_not_allowed', WORDS.promoNotLower);
  assert.equal(Number((await w.one(`select count(*)::int as n from scheduled_payment_overrides`)).n), 0);
  // With a discount the 3x bill is lower than the new price, and the promotion is offered as always. So is a 2x student's.
  const less = await kid3('waunakee');
  await w.pool.query(`update imported_billing_schedules set discount_bps = 3000 where id = $1`, [less.schedule]);
  const promo = ok(await change(desk, less, { toPlanId: adp.waunakee, preview: true })).upgrade.promo;
  assert.deepEqual([promo.offered, promo.oldCents], [true, 19530]);
  assert.equal(ok(await change(desk, await kid2('waunakee'), { toPlanId: adp.waunakee, preview: true })).upgrade.promo.offered, true);
  // A page from before this rule still shows the 3x price plus $55.00. Its save is refused and nothing changes.
  const stale = await kid3('verona');
  const out = await change(desk, stale, { toPlanId: adp.verona, expectedCents: 25900 + 5500, upgrade: { agreed: true } });
  assert.notEqual(out.status, 200, JSON.stringify(out.body));
  assert.equal(Number((await bill(stale)).amount_cents), 25900);
  await noMoney();
});

// ---------------------------------------------------------------------------
// Everything else is as it was
// ---------------------------------------------------------------------------

test('2x students at every school and rhythm: the bill plus the set amount, whatever the bill is', async () => {
  for (const school of SCHOOLS) {
    for (const [cadence, add, tl] of [['every_4_weeks', 5500, 2500], ['monthly', 6000, 3000]] as const) {
      // The list price, a grandfathered price on the 2027 plan, and a grandfathered plan.
      for (const [planName, cents] of [[TWO, PRICES[school][0]], [TWO, 18700], ['Standard', 16900]] as const) {
        const kid = await w.kid({ location: school, planName, cents, planCents: cadence === 'monthly' ? 23900 : PRICES[school][0], cadence, dueOn: DUE });
        const seen = ok(await change(desk, kid, { toPlanId: adp[school], preview: true })).upgrade;
        assert.deepEqual(seen.tuition, { rule: 'standard_plus', standardCents: cents, addCents: add, newCents: cents + add, pays: cadence === 'monthly' ? 'a month' : 'every 4 weeks', cadence, agreed: false }, `${school} ${cadence} ${planName}`);
        assert.deepEqual(seen.warnings, []);
        if (school !== 'deforest') {
          assert.equal(ok(await change(desk, kid, { toPlanId: tigers[school], preview: true })).upgrade.tuition.newCents, cents + tl, `${school} ${cadence} ${planName}`);
        }
      }
    }
  }
});

test('a Standard plan with no weekly limit, or 3 a week by name only, is not read as 3x', async () => {
  await group('Unlimited Standard', 'standard', null);
  const a = await w.kid({ planName: 'Unlimited Standard', cents: 27900, cadence: 'every_4_weeks', dueOn: DUE });
  assert.equal(ok(await change(desk, a, { toPlanId: adp.waunakee, preview: true })).upgrade.tuition.newCents, 27900 + 5500);
  // The class access plan list decides the size, not the name.
  await w.pool.query(`update class_access_plans set per_week = 2 where name = $1`, [THREE]);
  const b = await kid3('waunakee');
  const seen = ok(await change(desk, b, { toPlanId: adp.waunakee, preview: true })).upgrade.tuition;
  assert.deepEqual([seen.newCents, seen.threeX], [27900 + 5500, undefined]);
});

test('a Tiger Leader to ADP, and Legacy from 3x, keep their own rules', async () => {
  const leader = await w.kid({ planName: '2027 Tiger Leaders', cents: 24900, cadence: 'every_4_weeks', dueOn: DUE });
  const seen = ok(await change(desk, leader, { toPlanId: adp.waunakee, preview: true })).upgrade;
  assert.deepEqual([seen.kind, seen.tuition.rule, seen.tuition.newCents], ['tl_to_adp', 'current_plus', 27900]);
  const legacy = await sell('waunakee', '2027 Legacy', 28900);
  const kid = await kid3('waunakee');
  const up = ok(await change(manager, kid, { toPlanId: legacy, preview: true })).upgrade;
  assert.deepEqual([up.kind, up.tuition.rule, up.tuition.newCents, up.tuition.threeX], ['legacy', 'legacy', 28900, undefined]);
});

test('a change that is not an upgrade takes the catalog price: 3x to 2x, 2x to 3x, and ADP back to either size', async () => {
  const id = async (name: string) => (await w.one(`select id::text as id from plans where location_id = 'waunakee' and name = $1 and interval = 'every_4_weeks'`, [name])).id as string;
  // No upgrade step either way. Down takes the catalog 2x price. Up asks for the price to be confirmed and offers the catalog 3x price.
  const a = await kid3('waunakee');
  const down = ok(await change(manager, a, { toPlanId: await id(TWO), preview: true }));
  assert.deepEqual([down.amountCents, down.nowCents, down.upgrade ?? null], [22400, 27900, null]);
  const b = await kid2('waunakee');
  await w.pool.query(`update members set birth_date = '2010-03-04' where id = any($1::uuid[])`, [[b.member]]);
  const up = await change(manager, b, { toPlanId: await id(THREE), preview: true });
  assert.deepEqual([up.body.error?.code, up.body.currentAmountCents, up.body.planAmountCents], ['price_required', 22400, 27900], JSON.stringify(up.body));
  const c = await w.kid({ planName: '2027 Athlete Development Program', cents: 27900, cadence: 'every_4_weeks', dueOn: DUE });
  await w.pool.query(`update members set birth_date = '2010-03-04' where id = $1`, [c.member]);
  for (const [name, cents] of [[TWO, 22400], [THREE, 27900]] as const) {
    const back = await change(owner, c, { toPlanId: await id(name), amountCents: cents, preview: true });
    assert.deepEqual([back.status, back.body.amountCents, back.body.upgrade ?? null], [200, cents, null], name + ' ' + JSON.stringify(back.body).slice(0, 300));
  }
});

test('Change membership: a student under 8 is never moved to Standard 3x, with the upgrade step on or off, and one with no birth date waits for it', async () => {
  const id = async (name: string) => (await w.one(`select id::text as id from plans where location_id = 'waunakee' and name = $1 and interval = 'every_4_weeks'`, [name])).id as string;
  // Today as the route reads it now, not as it was when this file was loaded: a run that passed midnight had a student
  // who was 8 tomorrow turn 8, and the refusal for age was rightly not given.
  const today = chicagoToday();
  const years = (n: number, days = 0) => { const d = new Date(today + 'T00:00:00Z'); d.setUTCFullYear(d.getUTCFullYear() - n); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  const bornOn = (kid: Kid, day: string | null) => w.pool.query(`update members set birth_date = $2::date where id = $1`, [kid.member, day]);
  const refused = (out: { status: number; body: any }, message: string) => assert.deepEqual([out.status, out.body.error?.code, out.body.error?.message], [409, 'three_x_age', message], JSON.stringify(out.body));
  const three = await id(THREE);
  for (const flowOn of [true, false]) {
    await w.pool.query(`update crm_feature_flags set enabled = $1 where key = 'upgrade_flow'`, [flowOn]);
    const young = await kid2('waunakee', { name: 'Ana' });
    await bornOn(young, years(8, 1));
    for (const who of [desk, manager, owner]) {
      refused(await change(who, young, { toPlanId: three, preview: true }), THREE_X_AGE_WORDS.staff('Ana Sample'));
      refused(await change(who, young, { toPlanId: three, amountCents: 27900 }), THREE_X_AGE_WORDS.staff('Ana Sample'));
    }
    assert.equal(Number((await bill(young)).amount_cents), 22400);
    // A Tiger Leader under 8 is not moved to 3x either.
    const leader = await w.kid({ name: 'Bea', planName: '2027 Tiger Leaders', cents: 24900, cadence: 'every_4_weeks', dueOn: DUE });
    await bornOn(leader, years(6));
    refused(await change(owner, leader, { toPlanId: three, amountCents: 27900, preview: true }), THREE_X_AGE_WORDS.staff('Bea Sample'));
    // No birth date on file: refused until somebody adds it.
    const unknown = await kid2('waunakee', { name: 'Cal' });
    refused(await change(owner, unknown, { toPlanId: three, amountCents: 27900, preview: true }), THREE_X_AGE_WORDS.staffNoBirth('Cal Sample'));
    // 8 today: the change goes on as it always did.
    await bornOn(unknown, years(8));
    const out = await change(owner, unknown, { toPlanId: three, amountCents: 27900, preview: true });
    assert.deepEqual([out.status, out.body.amountCents], [200, 27900], JSON.stringify(out.body));
    // A young student already on 3x keeps it, and can still leave it for 2x.
    const onIt = await kid3('waunakee', { name: 'Dee' });
    await bornOn(onIt, years(6));
    assert.equal(ok(await change(manager, onIt, { toPlanId: await id(TWO), preview: true })).amountCents, 22400);
  }
  assert.equal(Number((await w.one(`select count(*)::int as n from membership_transfers`)).n), 0);
});

test('the two reads on their own: only a Standard plan with 3 classes a week is 3x', async () => {
  const id = async (school: string, name: string) => (await w.one(`select id::text as id from plans where location_id = $1 and name = $2 and interval = 'every_4_weeks'`, [school, name])).id as string;
  assert.equal(await threeXPlan(w.pool as any, await id('waunakee', TWO)), null);
  assert.equal(await threeXPlan(w.pool as any, adp.waunakee), null);
  assert.equal(await threeXPlan(w.pool as any, null), null);
  assert.equal(await threeXPlan(w.pool as any, 'not-an-id'), null);
  for (const school of SCHOOLS) {
    const three = await threeXPlan(w.pool as any, await id(school, THREE));
    assert.deepEqual(three, { planName: THREE, listCents: PRICES[school][1], interval: 'every_4_weeks', program: 'taekwondo', locationId: school, listed: true });
    const bill = { toLocationId: school, rhythm: 'every_4_weeks', paysCents: PRICES[school][1], discountBps: 0 };
    assert.deepEqual(await twoXBase(w.pool as any, three!, bill), { cents: PRICES[school][0], listCents: PRICES[school][0], planName: TWO, why: '' });
    // Moving school with the upgrade, or a Mini-Tigers plan as the only 2 a week plan: no base.
    assert.equal((await twoXBase(w.pool as any, three!, { ...bill, toLocationId: school === 'verona' ? 'waunakee' : 'verona' })).why, THREE_X_WORDS.school);
  }
  await w.pool.query(`update plans set name = '2027 Mini-Tigers' where location_id = 'verona' and name = $1`, [TWO]);
  await group('2027 Mini-Tigers', 'standard', 2);
  const three = await threeXPlan(w.pool as any, await id('verona', THREE));
  assert.equal((await twoXBase(w.pool as any, three!, { toLocationId: 'verona', rhythm: 'every_4_weeks', paysCents: 25900, discountBps: 0 })).why, THREE_X_WORDS.none);
});
