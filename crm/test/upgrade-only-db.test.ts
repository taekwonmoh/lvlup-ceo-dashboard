/**
 * Two rules of the owner that are not behind a switch, on a real database with invented people.
 *
 *   - Nobody signs up straight into the Athlete Development Program, Tiger Leaders or Legacy. Every
 *     road that makes a membership for somebody new refuses those plans and leaves them off its list.
 *     Change membership still offers them: that is how a student is upgraded.
 *   - The Legacy price is the owner's alone: any Legacy tuition but $289.00 every 4 weeks or $299.00 a month, and any
 *     change of what a Legacy student pays.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { PUBLIC_PLAN } from '../src/conversion-enroll.ts';
import { chicagoToday } from '../src/dates.ts';
import { legacyPriceNeedsOwner, TIER_NAME, UPGRADE_ONLY_SQL, UPGRADE_ONLY_WORDS } from '../src/upgrade-only.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';

const TODAY = chicagoToday();
const plus = (days: number, from = TODAY) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
const DUE = plus(7) > '2027-01-05' ? plus(7) : '2027-01-05';
const SCHOOLS = ['waunakee', 'eastmad', 'deforest'];

let w: World;
let owner = '';
let manager = '';
let desk = '';
let std = '';
let adp = '';
let tigers = '';
let legacy = '';
let byGroup = '';
let byTier = '';

const flag = (key: string, on: boolean) => w.pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const group = (name: string, planGroup: string) => w.pool.query(
  `insert into class_access_plans (name_key, name, plan_group) values (public.class_name_key($1), $1, $2) on conflict (name_key) do update set plan_group = excluded.plan_group`, [name, planGroup]);

before(async () => { w = await makeWorld('crm_upgrade_only_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate membership_transfers, membership_upgrades, scheduled_payment_overrides cascade');
  await w.pool.query('delete from leads');
  await w.pool.query(`update crm_feature_flags set enabled = (key = 'upgrade_flow') where key like 'upgrade_%'`);
  await w.pool.query('update intro_credit_settings set is_on = false');
  const login = (role: string, access: Record<string, boolean>) => w.login({
    role: 'staff', platformRole: role, email: `${role}@example.test`, locationIds: SCHOOLS, canFinance: access.revenue === true, access,
  });
  owner = w.login();
  manager = login('school_lead', { revenue: true, billing: true });
  desk = login('front_desk', { pos: true });
  std = await w.plan('waunakee', 'Standard', 19900);
  adp = await w.plan('waunakee', 'Athlete Development Program', 25900);
  tigers = await w.plan('waunakee', 'Tiger Leaders', 22900);
  legacy = await w.plan('waunakee', 'Legacy Training Team', 29900, 'every_4_weeks');
  // An upgraded program whose name does not say so: only the class access plan list knows.
  byGroup = await w.plan('waunakee', 'Black Belt Elite', 26900);
  // And one only the plan settings marked.
  byTier = await w.plan('waunakee', 'Champions Path', 27900);
  await w.pool.query(`update plans set tier = 'adp' where id = $1`, [byTier]);
  await group('Standard', 'standard');
  await group('Athlete Development Program', 'adp');
  await group('Tiger Leaders', 'tigers');
  await group('Legacy Training Team', 'legacy');
  await group('Black Belt Elite', 'adp');
});

let made = 0;
const household = (who: string, planId: string) => {
  made += 1;
  return w.call(who, 'POST', '/v1/enroll/household', {
    locationId: 'waunakee', guardian: { firstName: 'Pat', lastName: 'Sample' + 'abcdefghijklmnopqrstuvwxyz'[made % 26], email: `new${made}@example.test` },
    students: [{ firstName: 'Kit', lastName: 'Sample', birthDate: '2016-05-04', planId }],
  });
};
const change = (who: string, kid: Kid, body: Record<string, unknown>) => w.call(who, 'POST', `/v1/memberships/${kid.membership}/transfer`, body);
const count = async (table: string) => Number((await w.one(`select count(*)::int as n from ${table}`)).n);
const bill = async (kid: Kid) => Number((await w.one(`select amount_cents from imported_billing_schedules where id = $1`, [kid.schedule])).amount_cents);
const refused = (out: { status: number; body: any }, name: string) => {
  assert.equal(out.status, 409, JSON.stringify(out.body));
  assert.equal(out.body.error.code, 'upgrade_only');
  assert.equal(out.body.error.message, `${name} is an upgrade. Nobody signs up for it directly. Start a Standard membership. Then open the student's profile and upgrade them with Change membership.`);
};

// ---------------------------------------------------------------------------
// Nobody signs up straight into an upgraded program
// ---------------------------------------------------------------------------

test('the desk cannot enroll or quote a new student into ADP, Tiger Leaders or Legacy, whoever asks', async () => {
  const before = await count('memberships');
  const names: Array<[string, string]> = [[adp, 'Athlete Development Program'], [tigers, 'Tiger Leaders'], [legacy, 'Legacy Training Team'], [byGroup, 'Black Belt Elite'], [byTier, 'Champions Path']];
  for (const who of [desk, manager, owner]) {
    for (const [planId, name] of names) {
      refused(await household(who, planId), name);
      refused(await w.call(who, 'POST', '/v1/enroll/quote', { locationId: 'waunakee', planIds: [planId] }), name);
    }
  }
  assert.equal(await count('memberships'), before, 'nothing was made');
  assert.equal(await count('imported_billing_schedules'), 0);
  assert.equal(w.charges.length, 0);
  // A Standard membership is how everybody starts.
  const ok = await household(desk, std);
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(await count('memberships'), before + 1);
});

test('the lists for signing up leave the upgraded programs out, and the list for Change membership keeps them', async () => {
  const names = (rows: any[]) => rows.map(row => String(row.name)).sort();
  for (const who of [desk, manager, owner]) {
    const signUp = (await w.call(who, 'GET', '/v1/enroll/plans?locationId=waunakee&old=1')).body;
    assert.deepEqual(names([...signUp.plans, ...(signUp.oldPlans || [])]), ['Standard']);
    const forChange = (await w.call(who, 'GET', '/v1/enroll/plans?for=change&locationId=waunakee')).body;
    assert.deepEqual(names(forChange.plans), ['Athlete Development Program', 'Black Belt Elite', 'Champions Path', 'Legacy Training Team', 'Standard', 'Tiger Leaders']);
    assert.deepEqual(forChange.plans.filter((row: any) => row.legacy === true).map((row: any) => row.name), ['Legacy Training Team']);
    assert.equal(forChange.plans.find((row: any) => row.name === 'Standard').upgradeOnly, undefined);
  }
  // The website. Every plan here is marked for it, and only the Standard one is shown.
  assert.equal(await count(`plans where public_sale and location_id = 'waunakee'`), 6);
  const site = (await w.call('', 'GET', '/v1/public/enroll/plans?school=waunakee')).body;
  assert.deepEqual(names(site.plans || []), ['Standard']);
  // The same rule every website road reads a plan by, the yearly list too.
  await w.pool.query(`update plans set interval = 'yearly' where id = $1`, [tigers]);
  const sold = await w.rows(`select p.name from plans p where p.location_id = 'waunakee' and ${PUBLIC_PLAN} order by p.name`);
  assert.deepEqual(sold.map(row => row.name), ['Standard']);
});

test('a plan is an upgraded program by its group, its name, its tier or the leadership program, the same in SQL as in the page code', async () => {
  const samples = ['Standard', '2027 ADP', 'adp add-on', 'Athlete Development Program', 'Accelerated', 'Tiger Leaders', 'Tiger-Leader Team', 'TigerLeaders', 'LEGACY', 'Legacy Training Team',
    'Mini-Tigers', 'Tigers', 'Adaptive Taekwondo', 'Legacyland', 'My legacy plan', 'Black Belt Journey', 'Rapid path'];
  const rows = await w.rows(
    `select p.name, ${UPGRADE_ONLY_SQL} as upgrade_only from (select n as name, null::text as tier, 'taekwondo'::text as program from unnest($1::text[]) n) p`, [samples]);
  for (const row of rows) assert.equal(row.upgrade_only, TIER_NAME.test(String(row.name)), String(row.name));
  assert.deepEqual(rows.filter(row => row.upgrade_only).map(row => row.name).sort(),
    ['2027 ADP', 'Accelerated', 'Athlete Development Program', 'LEGACY', 'Legacy Training Team', 'My legacy plan', 'Tiger Leaders', 'Tiger-Leader Team', 'TigerLeaders', 'adp add-on'].sort());
  const marked = await w.rows(
    `select p.name, ${UPGRADE_ONLY_SQL} as upgrade_only from (values ('Black Belt Elite', null, 'taekwondo'), ('Champions Path', 'adp', 'taekwondo'), ('Leaders', null, 'leadership'), ('Plain', null, 'taekwondo')) p(name, tier, program) order by 1`);
  assert.deepEqual(marked.map(row => [row.name, row.upgrade_only]), [['Black Belt Elite', true], ['Champions Path', true], ['Leaders', true], ['Plain', false]]);
  assert.match(UPGRADE_ONLY_WORDS.family('Tiger Leaders'), /^Tiger Leaders is an upgrade\. Start with a Standard membership\./);
});

test('a trial is somebody new: Change membership does not move them straight into an upgraded program, with the upgrade step on or off', async () => {
  const kid = await w.kid({ name: 'Tam', status: 'trial', memberStatus: 'trial', planName: 'Trial', cents: 0, schedule: false });
  for (const on of [true, false]) {
    await flag('upgrade_flow', on);
    for (const [planId, name] of [[adp, 'Athlete Development Program'], [legacy, 'Legacy Training Team'], [byGroup, 'Black Belt Elite']]) {
      for (const body of [{ preview: true }, {}]) refused(await change(owner, kid, { toPlanId: planId, amountCents: 25900, ...body }), name);
    }
  }
  assert.equal(await count('membership_transfers'), 0);
  assert.equal(await count('membership_upgrades'), 0);
});

test('a member on a Standard membership is still upgraded from the profile, with the fee', async () => {
  const kid = await w.kid({ name: 'Jo', cents: 19900, dueOn: DUE });
  const seen = await change(desk, kid, { toPlanId: adp, preview: true });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  // The student's own standard price plus the set amount, as before.
  assert.deepEqual([seen.body.upgrade.kind, seen.body.upgrade.tuition.standardCents, seen.body.upgrade.tuition.addCents, seen.body.amountCents, seen.body.upgrade.fee.listCents], ['adp', 19900, 6000, 25900, 34900]);
});

// ---------------------------------------------------------------------------
// The Legacy price is the owner's alone
// ---------------------------------------------------------------------------

const legacyKid = async (cents = 29900) => {
  const kid = await w.kid({ name: 'Lee', planName: 'Legacy Training Team', planCents: 29900, cents, cadence: 'every_4_weeks', dueOn: DUE });
  return kid;
};
const ownerOnly = (out: { status: number; body: any }, status: number, message: string) => {
  assert.equal(out.status, status, JSON.stringify(out.body));
  assert.equal(out.body.error.code, 'legacy_owner_price');
  assert.equal(out.body.error.message, message);
};
const CHANGE = 'This is a Legacy membership. Only an owner changes its price. Nothing was changed.';

test('the pure rule: a new Legacy student pays the set price for their rhythm, and a Legacy student keeps what they pay', () => {
  const becomes = (newCents: number, newCadence: string) => legacyPriceNeedsOwner({ wasLegacy: false, newCents, newCadence, nowCents: 19900, nowCadence: 'every_4_weeks' });
  assert.equal(becomes(28900, 'every_4_weeks'), false);
  assert.equal(becomes(28899, 'every_4_weeks'), true);
  assert.equal(becomes(28901, 'every_4_weeks'), true);
  assert.equal(becomes(29900, 'every_4_weeks'), true, 'the monthly price on a 4-week bill');
  assert.equal(becomes(29900, 'monthly'), false);
  assert.equal(becomes(28900, 'monthly'), true, 'the 4-week price on a monthly bill');
  assert.equal(becomes(14450, 'every_2_weeks'), true, 'no set price for another rhythm');
  const stays = (newCents: number, newCadence: string, nowCents: number | null = 25000) => legacyPriceNeedsOwner({ wasLegacy: true, newCents, newCadence, nowCents, nowCadence: 'every_4_weeks' });
  assert.equal(stays(25000, 'every_4_weeks'), false);
  assert.equal(stays(29900, 'every_4_weeks'), true, 'back to the set price is a change too');
  assert.equal(stays(25000, 'monthly'), true);
  assert.equal(stays(29900, 'every_4_weeks', null), true, 'no bill now');
});

test('Change membership on a Legacy membership: a manager cannot type a new price, higher or lower, and an owner can', async () => {
  const kid = await legacyKid();
  for (const amountCents of [25000, 31000]) {
    for (const body of [{ preview: true }, {}]) ownerOnly(await change(manager, kid, { toPlanId: legacy, amountCents, ...body }), 409, CHANGE);
  }
  assert.equal(await bill(kid), 29900);
  assert.equal(await count('membership_transfers'), 0);
  // With the upgrade step off the rule is the same.
  await flag('upgrade_flow', false);
  ownerOnly(await change(manager, kid, { toPlanId: legacy, amountCents: 25000 }), 409, CHANGE);
  await flag('upgrade_flow', true);
  const seen = await change(owner, kid, { toPlanId: legacy, amountCents: 25000, preview: true });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  const saved = await change(owner, kid, { toPlanId: legacy, amountCents: 25000, expectedCents: 25000 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(await bill(kid), 25000);
  // A special price an owner gave is not put back to the set one by anybody else.
  ownerOnly(await change(manager, kid, { toPlanId: legacy, amountCents: 29900 }), 409, CHANGE);
  assert.equal(await bill(kid), 25000);
  assert.equal(w.charges.length, 0);
});

test('the price of a Legacy bill: only an owner changes it on the billing schedule or for one payment, and the profile does not offer it to anybody else', async () => {
  const kid = await legacyKid();
  const price = (who: string, one: Kid, amountCents: number, expectedCents: number) =>
    w.call(who, 'POST', `/v1/admin/billing/schedules/${one.schedule}/price`, { amountCents, expectedCents, reason: 'Agreed with the family', confirm: true });
  for (const amountCents of [25000, 32000]) ownerOnly(await price(manager, kid, amountCents, 29900), 403, CHANGE);
  assert.equal(await bill(kid), 29900);
  assert.equal(await count(`audit_log where action = 'billing_price_changed'`), 0);
  const once = (who: string, one: Kid) => w.call(who, 'POST', `/v1/memberships/${one.membership}/upcoming/${DUE}/override`, { snapshot: { at: new Date().toISOString(), rows: [] }, newAmountCents: 20000, reason: 'One time' });
  ownerOnly(await once(manager, kid), 403, CHANGE);
  assert.equal(await count('scheduled_payment_overrides'), 0);

  const profile = async (who: string, one: Kid) => (await w.call(who, 'GET', '/v1/desk/members/' + one.member)).body;
  const forManager = await profile(manager, kid);
  assert.deepEqual([forManager.canSetPrice, forManager.canSetLegacyPrice, forManager.memberships[0].legacy, forManager.upcoming.canChangePrice], [true, false, true, false]);
  const forOwner = await profile(owner, kid);
  assert.deepEqual([forOwner.canSetLegacyPrice, forOwner.upcoming.canChangePrice], [true, true]);

  const mine = await price(owner, kid, 25000, 29900);
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(await bill(kid), 25000);

  // A bill that is Legacy only by the name on the bill row counts too.
  const named = await w.kid({ name: 'Rae', planName: 'Standard', cents: 29900, cadence: 'every_4_weeks', dueOn: DUE });
  await w.pool.query(`update imported_billing_schedules set plan_name = 'Grandfathered LEGACY fees' where id = $1`, [named.schedule]);
  ownerOnly(await price(manager, named, 20000, 29900), 403, CHANGE);
  // A membership that is not Legacy is a manager's as it was.
  const plain = await w.kid({ name: 'Sol', cents: 19900, dueOn: DUE });
  const other = await profile(manager, plain);
  assert.deepEqual([other.memberships[0].legacy, other.upcoming.canChangePrice], [false, true]);
  const changed = await price(manager, plain, 18900, 19900);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(await bill(plain), 18900);
  assert.equal(w.charges.length, 0);
});

test('with the upgrade step off, a move to Legacy at anything but the set price still takes an owner', async () => {
  await flag('upgrade_flow', false);
  const kid = await w.kid({ name: 'Ned', cents: 19900, cadence: 'every_4_weeks', dueOn: DUE });
  const SET = 'Legacy tuition is $289.00 every 4 weeks or $299.00 a month. Only an owner sets another Legacy price. Nothing was saved.';
  for (const amountCents of [25000, 29900, 31000]) ownerOnly(await change(manager, kid, { toPlanId: legacy, amountCents, preview: true }), 409, SET);
  const set = await change(manager, kid, { toPlanId: legacy, amountCents: 28900, preview: true });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.amountCents, 28900);
  const mine = await change(owner, kid, { toPlanId: legacy, amountCents: 25000, preview: true });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(await count('membership_transfers'), 0);
});
