/**
 * The upgrade step of Change membership, on a real database. Invented people and prices, a
 * pretend card network. Every money rule has its worked amount in cents.
 *
 *   - ADP is the standard price plus $60.00 a month or $55.00 every 4 weeks, and the rhythm stays
 *   - Tiger Leaders is plus $30.00 a month or $25.00 every 4 weeks, and never at DeForest
 *   - a Tiger Leader moving to ADP adds $30.00 and pays no second fee
 *   - Legacy is a manager's, $299.00 every 4 weeks, with a background check reminder at 18
 *   - the fee, the promotion on it and who may give it
 *   - the tuition promotion gives old, old, new on three bills
 *   - the add-on clean-up puts two bills on one and never changes the total
 *   - a prepaid student, and what stops
 *   - a waiting upgrade with money taken cannot be cancelled away
 *   - saving an upgrade never charges anybody
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { planBillingRun } from '../src/billing-plan.ts';
import { loadStudents } from '../src/class-access.ts';
import { chicagoToday } from '../src/dates.ts';
import { applyDueTransfers } from '../src/membership-lifecycle.ts';
import { WORDS } from '../src/upgrade-flow.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';
import { ANA, full } from './live-desk-fixtures.ts';
import { bootDesk } from './live-desk-harness.ts';

const TODAY = chicagoToday();
const plus = (days: number, from = TODAY) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
const words = (iso: string) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
/** A bill day after the school's first billing day, whatever day the tests run. */
const DUE = plus(7) > '2027-01-05' ? plus(7) : '2027-01-05';
const SCHOOLS = ['waunakee', 'eastmad', 'deforest'];

let w: World;
let owner = '';
let manager = '';
let desk = '';
let adp = '';
let tigers = '';
let legacy = '';

const flag = (key: string, on: boolean) => w.pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const group = (name: string, planGroup: string) => w.pool.query(
  `insert into class_access_plans (name_key, name, plan_group) values (public.class_name_key($1), $1, $2) on conflict (name_key) do update set plan_group = excluded.plan_group`, [name, planGroup]);

before(async () => { w = await makeWorld('crm_upgrade_flow_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate membership_transfers, scheduled_cancellations, membership_upgrades, membership_step_downs, scheduled_payment_overrides, billing_gateway_claims cascade');
  await w.pool.query(`update crm_feature_flags set enabled = (key = 'upgrade_flow') where key like 'upgrade_%'`);
  const login = (role: string, access: Record<string, boolean>) => w.login({
    role: 'staff', platformRole: role, email: `${role}@example.test`, locationIds: SCHOOLS, canFinance: access.revenue === true, access,
  });
  owner = w.login();
  manager = login('school_lead', { revenue: true, billing: true });
  desk = login('front_desk', { pos: true });
  adp = await w.plan('waunakee', 'Athlete Development Program', 25900);
  tigers = await w.plan('waunakee', 'Tiger Leaders', 22900);
  legacy = await w.plan('waunakee', 'Legacy Training Team', 29900, 'every_4_weeks');
  await group('Standard', 'standard');
  await group('Athlete Development Program', 'adp');
  await group('Tiger Leaders', 'tigers');
  await group('Legacy Training Team', 'legacy');
  await group('LVLUP - ADP Add-On', 'adp');
});

const change = (who: string, kid: Kid | string, body: Record<string, unknown>) =>
  w.call(who, 'POST', `/v1/memberships/${typeof kid === 'string' ? kid : kid.membership}/transfer`, body);
const cancelChange = (who: string, kid: Kid, transferId: string) => w.call(who, 'POST', `/v1/memberships/${kid.membership}/transfer/${transferId}/cancel`, {});
const line = (schedule: string) => w.one(
  `select amount_cents, billing_cadence, schedule_status, plan_name, crm_date_owned, paid_through_on::text as paid_through_on from imported_billing_schedules where id = $1`, [schedule]);
const upgradeOf = (kid: Kid) => w.one(`select * from membership_upgrades where membership_id = $1 order by created_at desc limit 1`, [kid.membership]);
const duesOf = (upgradeId: string) => w.rows(
  `select kind, seq, of, due_on::text as due_on, amount_cents, state, covers_from::text as covers_from, covers_through::text as covers_through from membership_upgrade_dues where upgrade_id = $1 order by kind, seq`, [upgradeId]);
const log = (action: string, membership: string) => w.rows(`select actor_email, detail from audit_log where action = $1 and entity_id = $2 order by at`, [action, membership]);
const noMoney = async () => {
  assert.equal(w.charges.length, 0);
  assert.equal(Number((await w.one(`select count(*)::int as n from manual_payments`)).n), 0);
  assert.equal(Number((await w.one(`select count(*)::int as n from billing_gateway_claims`)).n), 0);
};
const yes = (more: Record<string, unknown> = {}) => ({ agreed: true, ...more });
const ok = (out: { status: number; body: any }) => { assert.equal(out.status, 200, JSON.stringify(out.body)); return out.body; };
const stop = (out: { status: number; body: any }, code: string, message?: string, status = 409) => {
  assert.equal(out.status, status, JSON.stringify(out.body));
  assert.equal(out.body.error.code, code, JSON.stringify(out.body));
  if (message != null) assert.equal(out.body.error.message, message);
  if (status === 409) assert.equal(out.body.charged, false);
};

// ---------------------------------------------------------------------------
// ADP
// ---------------------------------------------------------------------------

test('ADP a month is the standard price plus $60.00, with a $349.00 fee that is not charged by the save', async () => {
  await w.pool.query(`update merchant_accounts set pass_through = true where location_id = 'waunakee'`);
  const kid = await w.kid({ name: 'Jo', cents: 19900, dueOn: DUE });
  const seen = ok(await change(desk, kid, { toPlanId: adp, preview: true }));
  assert.equal(seen.amountCents, 25900);
  assert.equal(seen.pays, 'a month');
  const up = seen.upgrade;
  assert.equal(up.kind, 'adp');
  assert.equal(up.programName, 'Athlete Development Program');
  assert.deepEqual(up.tuition, { rule: 'standard_plus', standardCents: 19900, addCents: 6000, newCents: 25900, pays: 'a month', cadence: 'monthly', agreed: false });
  // The fee carries the card fee: 3% of $349.00 is $10.47. From a bank account the school adds 50 cents.
  assert.deepEqual(up.fee, {
    listCents: 34900, discountCents: 0, dueCents: 34900, maxDiscountCents: 10000, discountNote: '', when: 'now', dueOn: TODAY, why: '',
    card: { feeCents: 1047, totalCents: 35947 }, bank: { feeCents: 50, totalCents: 34950 }, canCharge: false,
  });
  assert.deepEqual(up.promo, { offered: true, whyNot: '', keepOldBills: 0, oldCents: 19900, keptDates: [], firstNewBillOn: DUE });
  assert.deepEqual(up.access, { accessOn: TODAY, min: TODAY, max: TODAY });
  assert.equal(up.year, null);
  assert.equal(up.prepaid, null);
  assert.equal(up.merge, null);
  assert.deepEqual(up.backgroundCheck, { due: false, cents: 5000, byBirthDate: false });
  assert.equal(ok(await change(manager, kid, { toPlanId: adp, preview: true })).upgrade.fee.canCharge, true);

  // A page from before this round sends no upgrade step. Nothing is saved.
  stop(await change(desk, kid, { toPlanId: adp }), 'upgrade_choices_required', 'Reload the page. This change needs the upgrade step. Nothing was saved.');
  stop(await change(desk, kid, { toPlanId: adp, upgrade: {} }), 'upgrade_choices_required');
  // The screen showed another fee.
  stop(await change(desk, kid, { toPlanId: adp, upgrade: yes({ expectedFeeCents: 24900 }) }), 'changed', 'The amounts changed since you looked. Check them again. Nothing was saved.');
  assert.equal(await upgradeOf(kid), undefined);

  const saved = ok(await change(desk, kid, { toPlanId: adp, expectedCents: 25900, upgrade: yes({ expectedFeeCents: 34900 }) }));
  assert.equal(saved.charged, false);
  assert.equal(saved.amountCents, 25900);
  assert.equal(saved.waiting, false);
  assert.equal(saved.upgrade.kind, 'adp');
  assert.equal(saved.upgrade.state, 'active');
  assert.equal(saved.upgrade.newCents, 25900);
  assert.equal(saved.upgrade.standardCents, 19900);
  assert.equal(saved.upgrade.addCents, 6000);
  assert.equal(saved.upgrade.pays, 'a month');
  assert.deepEqual(saved.upgrade.fee, { listCents: 34900, discountCents: 0, dueCents: 34900, discountNote: '', canChangeDiscount: true });
  assert.equal(saved.upgrade.dues.length, 1);
  const due = saved.upgrade.dues[0];
  assert.deepEqual([due.kind, due.label, due.amountCents, due.state, due.dueOn, due.late, due.canTake, due.why], ['fee', 'Upgrade fee', 34900, 'due', TODAY, false, false, 'role']);

  assert.deepEqual(await line(kid.schedule), { amount_cents: 25900, billing_cadence: 'monthly', schedule_status: 'active', plan_name: 'Athlete Development Program', crm_date_owned: (await line(kid.schedule)).crm_date_owned, paid_through_on: null });
  const row = await upgradeOf(kid);
  assert.equal(row.state, 'active');
  assert.equal(row.created_by, 'front_desk@example.test');
  const transfer = await w.one(`select access_on::text as access_on, keep_old_bills, keep_rhythm, upgrade_id::text as upgrade_id, applied_at from membership_transfers where membership_id = $1`, [kid.membership]);
  assert.deepEqual([transfer.access_on, transfer.keep_old_bills, transfer.keep_rhythm, transfer.upgrade_id], [TODAY, 0, true, row.id]);
  assert.ok(transfer.applied_at);
  const audit = (await log('membership_upgrade_saved', kid.membership))[0].detail;
  assert.deepEqual([audit.kind, audit.standardCents, audit.addCents, audit.newCents, audit.feeListCents, audit.feeDueCents, audit.by, audit.charged], ['adp', 19900, 6000, 25900, 34900, 34900, 'front_desk@example.test', false]);
  assert.equal((await log('membership_changed', kid.membership))[0].detail.upgradeId, row.id);
  await noMoney();

  // The profile shows it while the switch is on.
  const profile = ok(await w.call(manager, 'GET', `/v1/desk/members/${kid.member}`));
  assert.equal(profile.upgradeFlow.upgrades.length, 1);
  assert.equal(profile.upgradeFlow.upgrades[0].dues[0].canTake, true);
});

test('ADP every 4 weeks is plus $55.00, and the bill keeps its rhythm though the plan is a monthly one', async () => {
  const kid = await w.kid({ cents: 19900, cadence: 'every_4_weeks', dueOn: DUE });
  const seen = ok(await change(desk, kid, { toPlanId: adp, effectiveOn: plus(2), preview: true }));
  assert.deepEqual(seen.upgrade.tuition, { rule: 'standard_plus', standardCents: 19900, addCents: 5500, newCents: 25400, pays: 'every 4 weeks', cadence: 'every_4_weeks', agreed: false });
  assert.equal(seen.amountCents, 25400);
  assert.equal(seen.pays, 'every 4 weeks');
  const saved = ok(await change(desk, kid, { toPlanId: adp, effectiveOn: plus(2), upgrade: yes() }));
  assert.equal(saved.waiting, true);
  assert.equal(saved.upgrade.state, 'waiting');
  // Still the old bill while it waits.
  assert.equal((await line(kid.schedule)).amount_cents, 19900);
  const applied = await applyDueTransfers(w.pool as any, plus(2));
  assert.deepEqual([applied.applied, applied.failed], [1, []]);
  const now = await line(kid.schedule);
  assert.deepEqual([now.amount_cents, now.billing_cadence, now.plan_name], [25400, 'every_4_weeks', 'Athlete Development Program']);
  assert.equal((await upgradeOf(kid)).state, 'active');
  const plan = await planBillingRun(w.pool as any, { on: DUE, locationIds: ['waunakee'] });
  const bill = plan.lines.find(one => one.membershipId === kid.membership)!;
  assert.deepEqual([bill.dueOn, bill.priceCents], [DUE, 25400]);
  await noMoney();
});

test('a rhythm the owner set no price for takes a manager\'s typed price', async () => {
  const kid = await w.kid({ cents: 9900, cadence: 'every_2_weeks', dueOn: DUE });
  stop(await change(desk, kid, { toPlanId: adp, preview: true }), 'price_required',
    'This family pays every 2 weeks. The set upgrade prices are for monthly and every 4 weeks. A manager types the agreed price.');
  // The front desk cannot type one.
  stop(await change(desk, kid, { toPlanId: adp, amountCents: 12900, preview: true }), 'price_right', 'Ask a manager to set a special price.', 403);
  const seen = ok(await change(manager, kid, { toPlanId: adp, amountCents: 12900, preview: true }));
  assert.deepEqual(seen.upgrade.tuition, { rule: 'typed', standardCents: 9900, addCents: 3000, newCents: 12900, pays: 'every 2 weeks', cadence: 'every_2_weeks', agreed: true });
  const saved = ok(await change(manager, kid, { toPlanId: adp, amountCents: 12900, upgrade: yes() }));
  assert.equal(saved.upgrade.agreed, true);
  assert.deepEqual([(await line(kid.schedule)).amount_cents, (await line(kid.schedule)).billing_cadence], [12900, 'every_2_weeks']);
});

test('only an owner types another price where the upgrade has a set one', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  stop(await change(desk, kid, { toPlanId: adp, amountCents: 24900, preview: true }), 'price_right', undefined, 403);
  // The rule price typed back by the screen is not a special price.
  assert.equal(ok(await change(desk, kid, { toPlanId: adp, amountCents: 25900, preview: true })).upgrade.tuition.rule, 'standard_plus');
  assert.equal(ok(await change(manager, kid, { toPlanId: adp, amountCents: 25900, preview: true })).upgrade.tuition.rule, 'standard_plus');
  // Dec 29 2026: "Owners should be able to change the monthly price, and only owners." Lower or higher, on the look and on the save.
  const words = 'The upgrade price is $259.00 monthly. Only an owner sets another price for an upgrade. Nothing was saved.';
  for (const cents of [24900, 26900]) {
    const out = await change(manager, kid, { toPlanId: adp, amountCents: cents, preview: true });
    stop(out, 'upgrade_owner_price', words);
    assert.deepEqual([out.body.askOwner, out.body.askManager], [true, true]);
  }
  stop(await change(manager, kid, { toPlanId: adp, amountCents: 24900, upgrade: { agreed: true, expectedFeeCents: 34900 } }), 'upgrade_owner_price', words);
  stop(await change(manager, kid, { toPlanId: tigers, amountCents: 21900, preview: true }), 'upgrade_owner_price', 'The upgrade price is $229.00 monthly. Only an owner sets another price for an upgrade. Nothing was saved.');
  assert.equal(Number((await w.one(`select count(*)::int as n from membership_upgrades`)).n), 0);
  const seen = ok(await change(owner, kid, { toPlanId: adp, amountCents: 24900, preview: true }));
  assert.deepEqual([seen.upgrade.tuition.rule, seen.upgrade.tuition.newCents, seen.upgrade.tuition.addCents, seen.upgrade.tuition.agreed], ['typed', 24900, 5000, true]);
});

test('a plan that is not Standard does not move up as a plain change with no fee', async () => {
  // A way around "start on Standard": a plan of another group, then Change membership to ADP, which no upgrade rule covers.
  const kid = await w.kid({ cents: 15900, dueOn: DUE });
  const mini = (await w.one(`select p.name from memberships ms join plans p on p.id = ms.plan_id where ms.id = $1`, [kid.membership])).name as string;
  for (const other of ['other', 'fitboxing', 'fee']) {
    await w.pool.query(`update class_access_plans set plan_group = $2 where name_key = public.class_name_key($1)`, [mini, other]);
    for (const [who, to] of [[desk, adp], [manager, tigers], [owner, legacy]] as const) {
      const out = await change(who, kid, { toPlanId: to, amountCents: who === desk ? undefined : 25900, preview: true });
      stop(out, 'upgrade_not_from_here');
      assert.match(out.body.error.message, /is not a Standard membership, so the price and the fee of an upgrade to .+ cannot be worked out\. Move the student to a Standard membership first, or ask an owner\. Nothing was saved\.$/);
    }
    stop(await change(manager, kid, { toPlanId: adp, amountCents: 25900, upgrade: { agreed: true } }), 'upgrade_not_from_here');
  }
  assert.equal(Number((await w.one(`select count(*)::int as n from membership_transfers`)).n), 0);
  // Marked Standard again, it is the upgrade with its fee.
  await w.pool.query(`update class_access_plans set plan_group = 'standard' where name_key = public.class_name_key($1)`, [mini]);
  assert.equal(ok(await change(desk, kid, { toPlanId: adp, preview: true })).upgrade.fee.listCents, 34900);
});

test('a 2027 price that has not begun by the first bill stops for a manager\'s typed price', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  await w.pool.query(`update imported_billing_schedules set rate_2027_cents = 20900, rate_effective_on = $2::date where id = $1`, [kid.schedule, plus(60, DUE)]);
  stop(await change(desk, kid, { toPlanId: adp, preview: true }), 'price_required', WORDS.laterPrice(20900, plus(60, DUE)));
  // One that has begun by the first bill is the standard price.
  await w.pool.query(`update imported_billing_schedules set rate_effective_on = $2::date where id = $1`, [kid.schedule, DUE]);
  assert.deepEqual(ok(await change(desk, kid, { toPlanId: adp, preview: true })).upgrade.tuition.newCents, 26900);
});

// ---------------------------------------------------------------------------
// Tiger Leaders
// ---------------------------------------------------------------------------

test('Tiger Leaders is plus $30.00 a month or $25.00 every 4 weeks, with the $349.00 fee', async () => {
  const monthly = await w.kid({ cents: 19900, dueOn: DUE });
  const seen = ok(await change(desk, monthly, { toPlanId: tigers, preview: true }));
  assert.equal(seen.upgrade.kind, 'tiger_leaders');
  assert.equal(seen.upgrade.programName, 'Tiger Leaders');
  assert.deepEqual([seen.upgrade.tuition.standardCents, seen.upgrade.tuition.addCents, seen.upgrade.tuition.newCents], [19900, 3000, 22900]);
  assert.deepEqual([seen.upgrade.fee.listCents, seen.upgrade.fee.maxDiscountCents], [34900, 10000]);
  const fourWeeks = await w.kid({ cents: 18400, cadence: 'every_4_weeks', dueOn: DUE });
  const other = ok(await change(desk, fourWeeks, { toPlanId: tigers, preview: true }));
  assert.deepEqual([other.upgrade.tuition.addCents, other.upgrade.tuition.newCents, other.upgrade.tuition.pays], [2500, 20900, 'every 4 weeks']);
});

test('Tiger Leaders is not offered at DeForest, for anybody', async () => {
  await w.pool.query(`update merchant_accounts set tuition_billing_on = true where location_id = 'deforest'`);
  const kid = await w.kid({ location: 'deforest', cents: 19900, dueOn: DUE });
  const there = await w.plan('deforest', 'Tiger Leaders', 22900);
  for (const who of [desk, manager, owner]) stop(await change(who, kid, { toPlanId: there, preview: true }), 'upgrade_not_here', 'Tiger Leaders is not offered at DeForest.');
  stop(await change(owner, kid, { toPlanId: there, amountCents: 22900, upgrade: yes() }), 'upgrade_not_here');
  assert.equal((await line(kid.schedule)).amount_cents, 19900);
  // ADP is offered there.
  const adpThere = await w.plan('deforest', 'Athlete Development Program', 25900);
  assert.equal(ok(await change(desk, kid, { toPlanId: adpThere, preview: true })).upgrade.tuition.newCents, 25900);
});

test('a Tiger Leader moving to ADP adds $30.00 either way and pays no second fee', async () => {
  const kid = await w.kid({ cents: 22900, dueOn: DUE, planName: 'Tiger Leaders' });
  const seen = ok(await change(desk, kid, { toPlanId: adp, preview: true }));
  assert.equal(seen.upgrade.kind, 'tl_to_adp');
  assert.deepEqual(seen.upgrade.tuition, { rule: 'current_plus', standardCents: 22900, addCents: 3000, newCents: 25900, pays: 'a month', cadence: 'monthly', agreed: false });
  assert.deepEqual([seen.upgrade.fee.listCents, seen.upgrade.fee.dueCents, seen.upgrade.fee.why, seen.upgrade.fee.card], [0, 0, 'tiger_leader', null]);
  assert.deepEqual([seen.upgrade.promo.offered, seen.upgrade.promo.whyNot], [false, 'kind']);
  const fourWeeks = await w.kid({ cents: 20900, cadence: 'every_4_weeks', dueOn: DUE, planName: 'Tiger Leaders' });
  assert.deepEqual(ok(await change(desk, fourWeeks, { toPlanId: adp, preview: true })).upgrade.tuition.newCents, 23900);
  const saved = ok(await change(desk, kid, { toPlanId: adp, upgrade: yes() }));
  assert.deepEqual(saved.upgrade.dues, []);
  assert.equal((await line(kid.schedule)).amount_cents, 25900);
  // A money off on a fee that is not owed is not kept.
  assert.equal((await upgradeOf(kid)).fee_discount_cents, 0);
});

// ---------------------------------------------------------------------------
// Legacy
// ---------------------------------------------------------------------------

test('Legacy is a manager\'s: $289.00 every 4 weeks in place of the tuition, a $200.00 fee, and a background check reminder at 18', async () => {
  const kid = await w.kid({ name: 'Lee', cents: 19900, cadence: 'every_4_weeks', dueOn: DUE });
  stop(await change(desk, kid, { toPlanId: legacy, preview: true }), 'upgrade_manager_only', 'Legacy is by invitation. A manager starts a Legacy upgrade.');
  const seen = ok(await change(manager, kid, { toPlanId: legacy, preview: true }));
  assert.equal(seen.upgrade.kind, 'legacy');
  assert.equal(seen.upgrade.programName, 'Legacy');
  assert.deepEqual(seen.upgrade.tuition, { rule: 'legacy', standardCents: 19900, addCents: 9000, newCents: 28900, pays: 'every 4 weeks', cadence: 'every_4_weeks', agreed: false });
  assert.deepEqual([seen.upgrade.fee.listCents, seen.upgrade.fee.maxDiscountCents], [20000, 0]);
  assert.deepEqual(seen.upgrade.backgroundCheck, { due: false, cents: 5000, byBirthDate: false });
  assert.deepEqual([seen.upgrade.promo.offered, seen.upgrade.promo.whyNot], [false, 'kind']);
  stop(await change(manager, kid, { toPlanId: legacy, preview: true, upgrade: { keepOldBills: 1 } }), 'promo_not_allowed', 'The tuition promotion is for a new ADP or Tiger Leaders upgrade.');

  // 18 on the day it starts, by the birth date on file.
  await w.pool.query(`update members set birth_date = ($2::date - interval '18 years')::date where id = $1`, [kid.member, TODAY]);
  assert.deepEqual(ok(await change(manager, kid, { toPlanId: legacy, preview: true })).upgrade.backgroundCheck, { due: true, cents: 5000, byBirthDate: true });
  await w.pool.query(`update members set birth_date = ($2::date - interval '18 years' + interval '1 day')::date where id = $1`, [kid.member, TODAY]);
  assert.equal(ok(await change(manager, kid, { toPlanId: legacy, preview: true })).upgrade.backgroundCheck.due, false);
  // Or the manager ticks it.
  const saved = ok(await change(manager, kid, { toPlanId: legacy, upgrade: yes({ backgroundCheck: true }) }));
  assert.deepEqual(saved.upgrade.dues.map((due: any) => [due.kind, due.label, due.amountCents, due.canTake, due.why]),
    [['background_check', 'Background check', 5000, false, 'reminder'], ['fee', 'Upgrade fee', 20000, true, '']]);
  assert.equal((await line(kid.schedule)).amount_cents, 28900);
  await noMoney();
});

test('Legacy for a family who pays monthly is $299.00 a month, and the bill is saved at that', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const seen = ok(await change(manager, kid, { toPlanId: legacy, preview: true }));
  assert.deepEqual(seen.upgrade.tuition, { rule: 'legacy', standardCents: 19900, addCents: 10000, newCents: 29900, pays: 'a month', cadence: 'monthly', agreed: false });
  // Any other price, higher or lower, is an owner's. The next test has it.
  ok(await change(manager, kid, { toPlanId: legacy, upgrade: yes() }));
  assert.equal((await line(kid.schedule)).amount_cents, 29900);
  await noMoney();
});

test('Legacy for a family who pays every 2 weeks has no set price: an owner types the agreed one, and nobody else is asked', async () => {
  const kid = await w.kid({ cents: 9900, cadence: 'every_2_weeks', dueOn: DUE });
  const words = 'This family pays every 2 weeks. The set upgrade prices are for monthly and every 4 weeks. An owner types the agreed price.';
  const asked = await change(manager, kid, { toPlanId: legacy, preview: true });
  stop(asked, 'price_required', words);
  assert.deepEqual([asked.body.askManager, asked.body.askOwner], [true, true]);
  // A manager who types one anyway is stopped, on the look and on the save.
  for (const body of [{ preview: true }, { upgrade: yes() }]) {
    stop(await change(manager, kid, { toPlanId: legacy, amountCents: 14450, ...body }), 'legacy_owner_price',
      'There is no set Legacy price for this bill. Only an owner types the agreed Legacy price. Nothing was saved.');
  }
  assert.equal(await upgradeOf(kid), undefined);
  const mine = await change(owner, kid, { toPlanId: legacy, preview: true });
  stop(mine, 'price_required', words);
  assert.equal(mine.body.askManager, false);
  const seen = ok(await change(owner, kid, { toPlanId: legacy, amountCents: 14450, preview: true }));
  assert.deepEqual([seen.upgrade.tuition.rule, seen.upgrade.tuition.newCents, seen.upgrade.tuition.pays], ['typed', 14450, 'every 2 weeks']);
});

test('Legacy for a family who pays monthly: only an owner types a price that is not $299.00 a month', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  for (const cents of [28900, 32400]) for (const body of [{ preview: true }, { upgrade: yes() }]) {
    stop(await change(manager, kid, { toPlanId: legacy, amountCents: cents, ...body }), 'legacy_owner_price',
      'Legacy tuition is $299.00 a month. Only an owner sets another Legacy price. Nothing was saved.');
  }
  assert.equal(await upgradeOf(kid), undefined);
  assert.equal(ok(await change(manager, kid, { toPlanId: legacy, amountCents: 29900, preview: true })).upgrade.tuition.newCents, 29900);
  const seen = ok(await change(owner, kid, { toPlanId: legacy, amountCents: 32400, preview: true }));
  assert.deepEqual([seen.upgrade.tuition.rule, seen.upgrade.tuition.newCents, seen.upgrade.tuition.pays], ['typed', 32400, 'a month']);
});

// ---------------------------------------------------------------------------
// The fee and its promotion
// ---------------------------------------------------------------------------

test('staff take up to $100.00 off the ADP fee with a named promotion, and only an owner takes off more', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  stop(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { feeDiscountCents: 10000 } }), 'discount_note_required', 'Name the promotion for the money off.');
  stop(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { feeDiscountCents: 10001, feeDiscountNote: 'Spring' } }), 'discount_too_big',
    'You can take up to $100.00 off the fee. Only an owner can take off more.');
  stop(await change(manager, kid, { toPlanId: adp, preview: true, upgrade: { feeDiscountCents: 10001, feeDiscountNote: 'Spring' } }), 'discount_too_big');
  stop(await change(owner, kid, { toPlanId: adp, preview: true, upgrade: { feeDiscountCents: 34901, feeDiscountNote: 'Spring' } }), 'discount_too_big', 'The money off cannot be more than the fee.');
  const seen = ok(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { feeDiscountCents: 10000, feeDiscountNote: 'Spring open house', feeWhen: 'start' }, effectiveOn: plus(3) }));
  assert.deepEqual([seen.upgrade.fee.listCents, seen.upgrade.fee.discountCents, seen.upgrade.fee.dueCents, seen.upgrade.fee.discountNote, seen.upgrade.fee.when, seen.upgrade.fee.dueOn],
    [34900, 10000, 24900, 'Spring open house', 'start', plus(3)]);
  assert.equal(ok(await change(owner, kid, { toPlanId: adp, preview: true, upgrade: { feeDiscountCents: 20000, feeDiscountNote: 'Founders' } })).upgrade.fee.dueCents, 14900);
  assert.equal(ok(await change(owner, kid, { toPlanId: adp, preview: true })).upgrade.fee.maxDiscountCents, 34900);

  const saved = ok(await change(desk, kid, { toPlanId: adp, effectiveOn: plus(3), upgrade: yes({ feeDiscountCents: 10000, feeDiscountNote: 'Spring open house', feeWhen: 'start', expectedFeeCents: 24900 }) }));
  assert.deepEqual(saved.upgrade.fee, { listCents: 34900, discountCents: 10000, dueCents: 24900, discountNote: 'Spring open house', canChangeDiscount: true });
  assert.deepEqual(saved.upgrade.dues.map((due: any) => [due.kind, due.amountCents, due.dueOn]), [['fee', 24900, plus(3)]]);
  const row = await upgradeOf(kid);
  assert.deepEqual([row.fee_list_cents, row.fee_discount_cents, row.fee_discount_note, row.fee_discount_by], [34900, 10000, 'Spring open house', 'front_desk@example.test']);

  // An owner gives the whole fee away: nothing is left to pay.
  const other = await w.kid({ cents: 19900, dueOn: DUE });
  const free = ok(await change(owner, other, { toPlanId: adp, upgrade: yes({ feeDiscountCents: 34900, feeDiscountNote: 'Staff family' }) }));
  assert.deepEqual(free.upgrade.dues, []);
  assert.equal(free.upgrade.fee.dueCents, 0);
});

test('the Tiger Leaders fee has the ADP rule: staff take up to $100.00 off, and only an owner takes off more', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  for (const who of [desk, manager]) {
    const seen = ok(await change(who, kid, { toPlanId: tigers, preview: true, upgrade: { feeDiscountCents: 10000, feeDiscountNote: 'Spring' } }));
    assert.deepEqual([seen.upgrade.kind, seen.upgrade.fee.listCents, seen.upgrade.fee.discountCents, seen.upgrade.fee.dueCents, seen.upgrade.fee.maxDiscountCents], ['tiger_leaders', 34900, 10000, 24900, 10000]);
    stop(await change(who, kid, { toPlanId: tigers, preview: true, upgrade: { feeDiscountCents: 10001, feeDiscountNote: 'Spring' } }), 'discount_too_big',
      'You can take up to $100.00 off the fee. Only an owner can take off more.');
  }
  stop(await change(desk, kid, { toPlanId: tigers, preview: true, upgrade: { feeDiscountCents: 5000 } }), 'discount_note_required', 'Name the promotion for the money off.');
  const most = ok(await change(owner, kid, { toPlanId: tigers, preview: true, upgrade: { feeDiscountCents: 20000, feeDiscountNote: 'Founders' } }));
  assert.deepEqual([most.upgrade.fee.dueCents, most.upgrade.fee.maxDiscountCents], [14900, 34900]);
  // The save keeps who gave it, and the fee to take is the fee less the promotion.
  const saved = ok(await change(desk, kid, { toPlanId: tigers, upgrade: yes({ feeDiscountCents: 7500, feeDiscountNote: 'Spring open house', expectedFeeCents: 27400 }) }));
  assert.deepEqual(saved.upgrade.fee, { listCents: 34900, discountCents: 7500, dueCents: 27400, discountNote: 'Spring open house', canChangeDiscount: true });
  const row = await upgradeOf(kid);
  assert.deepEqual([row.kind, row.fee_list_cents, row.fee_discount_cents, row.fee_discount_by], ['tiger_leaders', 34900, 7500, 'front_desk@example.test']);
  await noMoney();
});

test('only an owner takes money off the Legacy fee', async () => {
  const four = await w.kid({ cents: 19900, cadence: 'every_4_weeks', dueOn: DUE });
  assert.equal(ok(await change(manager, four, { toPlanId: legacy, preview: true })).upgrade.fee.maxDiscountCents, 0);
  for (const cents of [1, 5000, 10000]) {
    stop(await change(manager, four, { toPlanId: legacy, preview: true, upgrade: { feeDiscountCents: cents, feeDiscountNote: 'Spring' } }), 'discount_too_big', 'Only an owner can take money off this fee.');
  }
  const seen = ok(await change(owner, four, { toPlanId: legacy, preview: true, upgrade: { feeDiscountCents: 5000, feeDiscountNote: 'Spring' } }));
  assert.deepEqual([seen.upgrade.fee.dueCents, seen.upgrade.fee.maxDiscountCents], [15000, 20000]);
  // A lead saves Legacy with the whole fee. The lead is not offered a change to it later, and an owner is.
  const saved = ok(await change(manager, four, { toPlanId: legacy, upgrade: yes({ expectedFeeCents: 20000 }) }));
  assert.equal(saved.upgrade.fee.canChangeDiscount, false);
  const path = `/v1/upgrades/${saved.upgrade.upgradeId}/fee-discount`;
  stop(await w.call(manager, 'POST', path, { discountCents: 5000, note: 'Spring' }), 'discount_too_big', 'Only an owner can take money off this fee.');
  const less = ok(await w.call(owner, 'POST', path, { discountCents: 5000, note: 'Spring' }));
  assert.deepEqual([less.upgrade.fee.dueCents, less.upgrade.fee.canChangeDiscount], [15000, true]);
  await noMoney();
});

test('a fee that was paid once is not asked again', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  ok(await change(desk, kid, { toPlanId: tigers, effectiveOn: plus(3), upgrade: yes() }));
  const first = await upgradeOf(kid);
  await w.pool.query(`update membership_upgrade_dues set state = 'paid', paid_on = $2::date where upgrade_id = $1 and kind = 'fee'`, [first.id, TODAY]);
  // The owner cancels the change. The fee stays paid and is not returned.
  const waiting = await w.one(`select id::text as id from membership_transfers where membership_id = $1 and applied_at is null`, [kid.membership]);
  ok(await cancelChange(owner, kid, waiting.id));
  assert.equal((await upgradeOf(kid)).state, 'cancelled');
  const seen = ok(await change(desk, kid, { toPlanId: adp, preview: true }));
  assert.deepEqual([seen.upgrade.fee.listCents, seen.upgrade.fee.dueCents, seen.upgrade.fee.why], [0, 0, 'already_paid']);
  // Legacy has its own fee.
  const four = await w.kid({ cents: 19900, cadence: 'every_4_weeks', dueOn: DUE });
  assert.equal(ok(await change(manager, four, { toPlanId: legacy, preview: true })).upgrade.fee.listCents, 20000);
});

// ---------------------------------------------------------------------------
// Class access day
// ---------------------------------------------------------------------------

test('class access can start before the new price, and never after it', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const start = plus(6);
  stop(await change(desk, kid, { toPlanId: adp, effectiveOn: start, preview: true, upgrade: { accessOn: plus(7) } }), 'bad_access_date',
    'Class access cannot start after the new price starts. Pick the same day or an earlier one.');
  stop(await change(desk, kid, { toPlanId: adp, effectiveOn: start, preview: true, upgrade: { accessOn: plus(-1) } }), 'bad_date', 'Class access cannot start before today. Pick today or a later day.', 400);
  stop(await change(desk, kid, { toPlanId: adp, effectiveOn: start, preview: true, upgrade: { accessOn: '2027-02-30' } }), 'bad_date', undefined, 400);
  const seen = ok(await change(desk, kid, { toPlanId: adp, effectiveOn: start, preview: true, upgrade: { accessOn: plus(2) } }));
  assert.deepEqual(seen.upgrade.access, { accessOn: plus(2), min: TODAY, max: start });
  ok(await change(desk, kid, { toPlanId: adp, effectiveOn: start, upgrade: yes({ accessOn: plus(2) }) }));
  const transfer = await w.one(`select access_on::text as access_on, effective_on::text as effective_on from membership_transfers where membership_id = $1`, [kid.membership]);
  assert.deepEqual([transfer.access_on, transfer.effective_on], [plus(2), start]);
  // Classes count from the access day. The bill counts from the start day.
  const student = (await loadStudents(w.pool as any, [kid.member], TODAY, plus(14))).get(kid.member)!;
  assert.deepEqual(student.memberships.map(one => [one.changeOn, one.nextPlan?.group]), [[plus(2), 'adp']]);
  assert.equal((await line(kid.schedule)).amount_cents, 19900);
  assert.equal((await upgradeOf(kid)).access_on.toISOString().slice(0, 10), plus(2));
});

// ---------------------------------------------------------------------------
// Tuition promotion
// ---------------------------------------------------------------------------

test('the tuition promotion gives old, old, new on three bills, and the daily run charges exactly that', async () => {
  const kid = await w.kid({ cents: 19900, cadence: 'every_4_weeks', dueOn: DUE });
  const second = plus(28, DUE);
  const third = plus(56, DUE);
  const start = plus(-2, DUE);
  const seen = ok(await change(desk, kid, { toPlanId: adp, effectiveOn: start, preview: true, upgrade: { keepOldBills: 2 } }));
  assert.deepEqual(seen.upgrade.promo, { offered: true, whyNot: '', keepOldBills: 2, oldCents: 19900, keptDates: [DUE, second], firstNewBillOn: third });
  assert.deepEqual(ok(await change(desk, kid, { toPlanId: adp, effectiveOn: start, preview: true, upgrade: { keepOldBills: 1 } })).upgrade.promo.keptDates, [DUE]);
  stop(await change(desk, kid, { toPlanId: adp, effectiveOn: start, preview: true, upgrade: { keepOldBills: 3 } }), 'bad_request', undefined, 400);
  const saved = ok(await change(desk, kid, { toPlanId: adp, effectiveOn: start, upgrade: yes({ keepOldBills: 2 }) }));
  assert.equal(saved.upgrade.keepOldBills, 2);
  assert.equal((await w.rows(`select 1 from scheduled_payment_overrides`)).length, 0);

  assert.deepEqual((await applyDueTransfers(w.pool as any, start)).failed, []);
  assert.equal((await line(kid.schedule)).amount_cents, 25400);
  const once = await w.rows(`select due_on::text as due_on, original_amount_cents, new_amount_cents, reason, created_by, skip from scheduled_payment_overrides where membership_id = $1 order by due_on`, [kid.membership]);
  assert.deepEqual(once, [
    { due_on: DUE, original_amount_cents: 25400, new_amount_cents: 19900, reason: 'Upgrade promotion. Old price for this bill.', created_by: 'front_desk@example.test', skip: false },
    { due_on: second, original_amount_cents: 25400, new_amount_cents: 19900, reason: 'Upgrade promotion. Old price for this bill.', created_by: 'front_desk@example.test', skip: false },
  ]);
  // The morning job on each bill day, with a pretend card network.
  for (const day of [DUE, second, third]) await w.at(day).run();
  assert.deepEqual(w.charges.map(charge => [charge.at, charge.cents]), [[DUE, 19900], [second, 19900], [third, 25400]]);
});

test('a bill that already has a one time price stops the promotion, when it is asked and on the day', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const start = plus(-2, DUE);
  const saved = ok(await change(desk, kid, { toPlanId: adp, effectiveOn: start, upgrade: yes({ keepOldBills: 1 }) }));
  assert.equal(saved.waiting, true);
  await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, reason, created_by) values ($1, $2::date, 19900, 15000, 'Family asked', 'owner@example.test')`, [kid.membership, DUE]);
  // Asked again now: a stop that names the bill.
  const other = await w.kid({ cents: 19900, dueOn: DUE });
  await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, reason, created_by) values ($1, $2::date, 19900, 15000, 'Family asked', 'owner@example.test')`, [other.membership, DUE]);
  stop(await change(desk, other, { toPlanId: adp, effectiveOn: start, preview: true, upgrade: { keepOldBills: 1 } }), 'promo_conflict',
    `A one time price is already set for the bill on ${words(DUE)}. Ask a manager before you add a promotion.`);
  // On the day: the whole change is not made, and the one time price is not overwritten.
  const run = await applyDueTransfers(w.pool as any, start);
  assert.deepEqual([run.applied, run.failed.length], [0, 1]);
  assert.deepEqual([(await line(kid.schedule)).amount_cents, (await line(kid.schedule)).plan_name], [19900, 'Standard']);
  assert.equal((await upgradeOf(kid)).state, 'waiting');
  assert.equal((await w.one(`select new_amount_cents from scheduled_payment_overrides where membership_id = $1`, [kid.membership])).new_amount_cents, 15000);
  const note = (await log('membership_change_not_made', kid.membership))[0].detail;
  assert.deepEqual([note.why, note.message, note.charged], ['promo_conflict', 'The change was not made. A one time price is already set for a bill the promotion needs.', false]);
});

// ---------------------------------------------------------------------------
// Add-on clean-up
// ---------------------------------------------------------------------------

/** A second membership for the same student, with its own bill, the way GymDesk stored an add-on. */
async function addOnMembership(kid: Kid, over: { cents?: number; dueOn?: string; cadence?: string } = {}) {
  const cents = over.cents ?? 6000;
  const plan = await w.plan('waunakee', 'LVLUP - ADP Add-On', cents);
  const membership = (await w.one(
    `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, autopay_method, gymdesk_member_id)
     values ($1, 'waunakee', $2, 'active', 'gymdesk', '2025-01-01', '2025-01-01', $3::date, 'card', $4) returning id::text as id`,
    [kid.family, plan, over.dueOn ?? DUE, kid.gymdesk + '-b'],
  )).id as string;
  await w.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, kid.member]);
  const schedule = (await w.one(
    `insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
     values ('waunakee', 'waunakee', $1, $2, 'LVLUP - ADP Add-On', $3, $4, 'active', 'card', $5::date, $5::date) returning id::text as id`,
    [kid.gymdesk + '-b', membership, cents, over.cadence ?? 'monthly', over.dueOn ?? DUE],
  )).id as string;
  return { membership, schedule };
}
/** A second bill row on the same membership. */
const addOnBill = async (kid: Kid, over: { cents?: number; dueOn?: string } = {}) => (await w.one(
  `insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
   values ('waunakee', 'waunakee', $1, $2, 'LVLUP - ADP Add-On', $3, 'monthly', 'active', 'card', $4::date, $4::date) returning id::text as id`,
  [kid.gymdesk + '-c', kid.membership, over.cents ?? 6000, over.dueOn ?? DUE],
)).id as string;

test('the clean-up puts an add-on membership on the one bill: the same total on the same day, and no fee', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const addOn = await addOnMembership(kid);
  // The clean-up is a manager's. The tick must name the add-on to end.
  stop(await change(manager, kid, { toPlanId: adp, preview: true, upgrade: { mergeAddOn: true } }), 'merge_mismatch', 'Tick the add-on so it ends with this change. Then save again.');
  const seen = ok(await change(manager, kid, { toPlanId: adp, preview: true, alsoEnd: [addOn.membership], upgrade: { mergeAddOn: true } }));
  assert.equal(seen.upgrade.kind, 'merge');
  assert.deepEqual(seen.upgrade.merge, { baseCents: 19900, addOnCents: 6000, totalCents: 25900, pays: 'a month', nextBillOn: DUE, shape: 'membership', picked: true });
  assert.deepEqual(seen.upgrade.tuition, { rule: 'merge', standardCents: 19900, addCents: 6000, newCents: 25900, pays: 'a month', cadence: 'monthly', agreed: false });
  assert.deepEqual([seen.upgrade.fee.listCents, seen.upgrade.fee.dueCents, seen.upgrade.fee.why], [0, 0, 'merge']);
  assert.equal(seen.amountCents, 25900);
  // A typed price that is not the two added is a stop.
  stop(await change(manager, kid, { toPlanId: adp, preview: true, amountCents: 25000, alsoEnd: [addOn.membership], upgrade: { mergeAddOn: true } }), 'merge_mismatch',
    'The one bill is the two amounts added. That is $259.00. Take the typed price out to use the clean-up.');
  // The front desk does not get the clean-up, and never a new ADP upgrade on top of the add-on. They ask a manager.
  for (const body of [{ preview: true }, { preview: true, alsoEnd: [addOn.membership], upgrade: { mergeAddOn: true } }, { alsoEnd: [addOn.membership], upgrade: yes({ expectedFeeCents: 34900 }) }]) {
    stop(await change(desk, kid, { toPlanId: adp, ...body }), 'merge_ask_manager', `${kid.name} Sample already has an ADP add-on bill. This is not a new upgrade. Ask a manager to put the two bills on one.`);
  }
  assert.equal(await upgradeOf(kid), undefined);

  const saved = ok(await change(manager, kid, { toPlanId: adp, alsoEnd: [addOn.membership], upgrade: yes({ mergeAddOn: true }) }));
  assert.deepEqual(saved.upgrade.dues, []);
  assert.deepEqual(saved.ended.map((one: any) => one.membershipId), [addOn.membership]);
  assert.equal((await line(kid.schedule)).amount_cents, 25900);
  assert.notEqual((await line(addOn.schedule)).schedule_status, 'active');
  // One bill, the same total, the same day.
  const bills = (await planBillingRun(w.pool as any, { on: DUE, locationIds: ['waunakee'] })).lines.filter(one => one.familyId === kid.family);
  assert.deepEqual(bills.map(one => [one.dueOn, one.priceCents]), [[DUE, 25900]]);
  await noMoney();
});

test('two bills that do not match stop the clean-up and say how they differ', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const addOn = await addOnMembership(kid, { dueOn: plus(3, DUE) });
  stop(await change(manager, kid, { toPlanId: adp, preview: true, alsoEnd: [addOn.membership], upgrade: { mergeAddOn: true } }), 'merge_mismatch',
    `The two bills do not match. One is billed monthly and due on ${words(DUE)}. The other is billed monthly and due on ${words(plus(3, DUE))}. Ask a manager.`);
  const other = await w.kid({ cents: 19900, dueOn: DUE });
  const four = await addOnMembership(other, { cadence: 'every_4_weeks' });
  stop(await change(manager, other, { toPlanId: adp, preview: true, alsoEnd: [four.membership], upgrade: { mergeAddOn: true } }), 'merge_mismatch',
    `The two bills do not match. One is billed monthly and due on ${words(DUE)}. The other is billed every 4 weeks and due on ${words(DUE)}. Ask a manager.`);
  // No add-on at all.
  const alone = await w.kid({ cents: 19900, dueOn: DUE });
  stop(await change(manager, alone, { toPlanId: adp, preview: true, upgrade: { mergeAddOn: true } }), 'merge_mismatch', 'There is not one ADP add-on bill to put on this bill. Ask a manager.');
});

test('the clean-up of two bills on one membership stops the add-on bill and leaves one bill of the same total', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const extra = await addOnBill(kid);
  // The front desk asks a manager. A manager is offered the clean-up before any tick, and nothing saves without it.
  stop(await change(desk, kid, { toPlanId: adp, preview: true }), 'merge_ask_manager');
  const offer = ok(await change(manager, kid, { toPlanId: adp, preview: true }));
  assert.deepEqual([offer.upgrade.kind, offer.upgrade.merge.picked, offer.upgrade.merge.shape, offer.upgrade.fee.dueCents, offer.amountCents], ['merge', false, 'bill', 0, 25900]);
  stop(await change(manager, kid, { toPlanId: adp, upgrade: yes() }), 'merge_tick_required', 'Tick the box to put the two bills on one. Nothing was saved.');
  stop(await change(manager, kid, { toPlanId: adp, amountCents: 26000, preview: true }), 'merge_mismatch');
  assert.equal(await upgradeOf(kid), undefined);
  const seen = ok(await change(manager, kid, { toPlanId: adp, preview: true, upgrade: { mergeAddOn: true } }));
  assert.deepEqual(seen.upgrade.merge, { baseCents: 19900, addOnCents: 6000, totalCents: 25900, pays: 'a month', nextBillOn: DUE, shape: 'bill', picked: true });
  const start = plus(2);
  const saved = ok(await change(manager, kid, { toPlanId: adp, effectiveOn: start, upgrade: yes({ mergeAddOn: true }) }));
  assert.equal(saved.waiting, true);
  // Nothing has changed yet.
  assert.deepEqual([(await line(kid.schedule)).amount_cents, (await line(extra)).schedule_status], [19900, 'active']);
  assert.deepEqual((await applyDueTransfers(w.pool as any, start)).failed, []);
  assert.deepEqual([(await line(kid.schedule)).amount_cents, (await line(kid.schedule)).plan_name], [25900, 'Athlete Development Program']);
  const stopped = await line(extra);
  assert.deepEqual([stopped.schedule_status, stopped.crm_date_owned, stopped.amount_cents], ['cancelled', true, 6000]);
  const audit = (await log('upgrade_add_on_bill_stopped', kid.membership))[0].detail;
  assert.deepEqual([audit.oneBillCents, audit.row.amount_cents, audit.row.plan_name, audit.charged], [25900, 6000, 'LVLUP - ADP Add-On', false]);
  const bills = (await planBillingRun(w.pool as any, { on: DUE, locationIds: ['waunakee'] })).lines.filter(one => one.membershipId === kid.membership);
  assert.deepEqual(bills.map(one => [one.dueOn, one.priceCents]), [[DUE, 25900]]);
  assert.equal((await upgradeOf(kid)).state, 'active');
});

test('if the two bills changed while the clean-up waited, the change is not made', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const extra = await addOnBill(kid);
  const start = plus(2);
  ok(await change(manager, kid, { toPlanId: adp, effectiveOn: start, upgrade: yes({ mergeAddOn: true }) }));
  await w.pool.query(`update imported_billing_schedules set amount_cents = 7000 where id = $1`, [extra]);
  const run = await applyDueTransfers(w.pool as any, start);
  assert.deepEqual([run.applied, run.failed.length], [0, 1]);
  assert.deepEqual([(await line(kid.schedule)).amount_cents, (await line(extra)).schedule_status, (await line(extra)).amount_cents], [19900, 'active', 7000]);
  const note = (await log('membership_change_not_made', kid.membership))[0].detail;
  assert.deepEqual([note.why, note.message], ['merge_mismatch', 'The two bills are not as they were when this was saved. The change was not made. Ask a manager.']);
});

// ---------------------------------------------------------------------------
// Prepaid
// ---------------------------------------------------------------------------

async function prepaidKid(through: string | null) {
  const kid = await w.kid({ cents: 19900, dueOn: through ? plus(1, through) : DUE });
  await w.pool.query(`update memberships set prepaid = true, paid_through_on = $2::date where id = $1`, [kid.membership, through]);
  if (through) await w.pool.query(`update imported_billing_schedules set paid_through_on = $2::date where id = $1`, [kid.schedule, through]);
  return kid;
}

test('a prepaid student: every change is a manager\'s, and an upgrade waits for an owner while paid in full is off', async () => {
  const through = plus(183);
  const kid = await prepaidKid(through);
  const other = await w.plan('waunakee', 'Standard Two', 19900);
  await group('Standard Two', 'standard');
  stop(await change(desk, kid, { toPlanId: adp, preview: true }), 'prepaid_ask_manager', 'This student is prepaid. Ask a manager to make this change.');
  stop(await change(desk, kid, { toPlanId: other, preview: true }), 'prepaid_ask_manager');
  // A manager, on a change that is not an upgrade: as before, with the warning.
  const plain = ok(await change(manager, kid, { toPlanId: other, amountCents: 19900, preview: true }));
  assert.equal(plain.upgrade, undefined);
  assert.deepEqual(plain.prepaid, { paidThroughOn: through, message: `${kid.name} Sample is prepaid through ${words(through)}. No bill is due before then.` });
  stop(await change(manager, kid, { toPlanId: adp, amountCents: 25900, preview: true }), 'prepaid_ask_owner', 'This student is prepaid. Ask an owner how this upgrade is paid.');
  stop(await change(owner, kid, { toPlanId: adp, amountCents: 25900, upgrade: yes() }), 'prepaid_ask_owner');
  await flag('upgrade_paid_in_full', true);
  // Legacy and a Tiger Leader moving to ADP are not decided for a prepaid student.
  stop(await change(owner, kid, { toPlanId: legacy, amountCents: 29900, preview: true }), 'prepaid_ask_owner');
});

test('a prepaid upgrade: the manager picks the rhythm and the periods, and the family pays each period or all at once less 15 percent', async () => {
  await flag('upgrade_paid_in_full', true);
  const start = plus(1);
  // Six whole months fit from the start day.
  const through = (() => { const d = new Date(start + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + 6); return plus(-1, d.toISOString().slice(0, 10)); })();
  const kid = await prepaidKid(through);
  stop(await change(manager, kid, { toPlanId: adp, effectiveOn: start, preview: true }), 'price_required', 'Type the bill after the prepaid time ends.');
  const seen = ok(await change(manager, kid, { toPlanId: adp, effectiveOn: start, amountCents: 25900, preview: true }));
  const days = Math.round((Date.parse(through) - Date.parse(start)) / 86400000) + 1;
  assert.deepEqual(seen.upgrade.prepaid, {
    paidThroughOn: through, extra: { monthly: 6000, every_4_weeks: 5500 }, proposed: { monthly: 6, every_4_weeks: Math.min(13, Math.floor(days / 28)) },
    rhythm: null, periodsLeft: null, choice: null, extraTotalCents: null, lumpCents: null, canChoose: true,
  });
  assert.deepEqual([seen.upgrade.promo.offered, seen.upgrade.promo.whyNot, seen.upgrade.year.offered, seen.upgrade.year.whyNot], [false, 'prepaid', false, 'prepaid']);
  assert.equal(seen.upgrade.tuition.rule, 'typed');
  stop(await change(manager, kid, { toPlanId: adp, effectiveOn: start, amountCents: 25900, upgrade: yes() }), 'prepaid_details_required',
    'Choose how the rest of the prepaid year is counted and how the family pays.');
  stop(await change(manager, kid, { toPlanId: adp, effectiveOn: start, amountCents: 25900, upgrade: yes({ prepaid: { rhythm: 'monthly', periodsLeft: 13, choice: 'lump' } }) }), 'prepaid_details_required');
  stop(await change(manager, kid, { toPlanId: adp, effectiveOn: start, amountCents: 25900, preview: true, upgrade: { keepOldBills: 1 } }), 'promo_not_allowed', 'This student is prepaid. The tuition promotion is not offered here.');
  stop(await change(manager, kid, { toPlanId: adp, effectiveOn: start, amountCents: 25900, preview: true, upgrade: { payInFull: true } }), 'year_not_offered', 'This student is prepaid. Paid in full is not offered here.');

  // All at once: 6 x $60.00 = $360.00, less 15 percent is $306.00.
  const lump = ok(await change(manager, kid, { toPlanId: adp, effectiveOn: start, amountCents: 25900, preview: true, upgrade: { prepaid: { rhythm: 'monthly', periodsLeft: 6, choice: 'lump' } } }));
  assert.deepEqual([lump.upgrade.prepaid.extraTotalCents, lump.upgrade.prepaid.lumpCents], [36000, 30600]);
  // Every 4 weeks, 6 periods: 6 x $55.00 = $330.00, less 15 percent is $280.50.
  const four = ok(await change(manager, kid, { toPlanId: adp, effectiveOn: start, amountCents: 25900, preview: true, upgrade: { prepaid: { rhythm: 'every_4_weeks', periodsLeft: 6, choice: 'lump' } } }));
  assert.deepEqual([four.upgrade.prepaid.extraTotalCents, four.upgrade.prepaid.lumpCents], [33000, 28050]);
  // More periods than fit before the paid through day would be paid next to a bill that runs. Fewer is the manager's call.
  for (const [rhythm, fits] of [['every_4_weeks', seen.upgrade.prepaid.proposed.every_4_weeks], ['monthly', 6]] as const) {
    stop(await change(manager, kid, { toPlanId: adp, effectiveOn: start, amountCents: 25900, preview: true, upgrade: { prepaid: { rhythm, periodsLeft: fits + 1, choice: 'extra' } } }), 'prepaid_too_many',
      `Only ${fits} whole pay periods fit before ${words(through)}. Type ${fits} or fewer.`);
  }
  ok(await change(manager, kid, { toPlanId: adp, effectiveOn: start, amountCents: 25900, preview: true, upgrade: { prepaid: { rhythm: 'monthly', periodsLeft: 2, choice: 'extra' } } }));

  // Each period: six payments of $60.00, one a month from the start day. Nobody is charged by itself.
  const saved = ok(await change(manager, kid, { toPlanId: adp, effectiveOn: start, amountCents: 25900, upgrade: yes({ prepaid: { rhythm: 'monthly', periodsLeft: 6, choice: 'extra' } }) }));
  assert.deepEqual(saved.upgrade.prepaid, { rhythm: 'monthly', periodsLeft: 6, choice: 'extra' });
  const dues = await duesOf((await upgradeOf(kid)).id);
  const extras = dues.filter(due => due.kind === 'prepaid_extra');
  assert.deepEqual(extras.map(due => [due.seq, due.of, due.amount_cents, due.state]), [1, 2, 3, 4, 5, 6].map(k => [k, 6, 6000, 'due']));
  assert.equal(extras[0].due_on, start);
  assert.ok(extras[5].due_on <= through);
  assert.deepEqual(dues.filter(due => due.kind === 'fee').map(due => due.amount_cents), [34900]);
  assert.deepEqual(saved.upgrade.dues.filter((due: any) => due.kind === 'prepaid_extra').map((due: any) => due.label).slice(0, 2), ['Upgrade extra 1 of 6', 'Upgrade extra 2 of 6']);
  // The paid time is never changed by a prepaid upgrade.
  assert.equal((await line(kid.schedule)).paid_through_on, through);
  assert.equal((await w.one(`select paid_through_on::text as on from memberships where id = $1`, [kid.membership])).on, through);
  await noMoney();
});

test('a prepaid upgrade paid all at once makes one payment to take, and none when no period is left', async () => {
  await flag('upgrade_paid_in_full', true);
  const kid = await prepaidKid(plus(160));
  ok(await change(manager, kid, { toPlanId: tigers, amountCents: 22900, upgrade: yes({ prepaid: { rhythm: 'monthly', periodsLeft: 5, choice: 'lump' } }) }));
  // Tiger Leaders, monthly, 5 left: $150.00, less 15 percent is $127.50.
  assert.deepEqual((await duesOf((await upgradeOf(kid)).id)).map(due => [due.kind, due.amount_cents, due.due_on]), [['fee', 34900, TODAY], ['prepaid_lump', 12750, TODAY]]);
  // Marked prepaid with no end date and a bill that runs: the bill would be charged next to the prepaid payments. An owner is asked.
  const running = await prepaidKid(null);
  for (const who of [manager, owner]) {
    stop(await change(who, running, { toPlanId: adp, amountCents: 25900, preview: true }), 'prepaid_ask_owner', 'This student is prepaid. Ask an owner how this upgrade is paid.');
    stop(await change(who, running, { toPlanId: adp, amountCents: 25900, upgrade: yes({ prepaid: { rhythm: 'monthly', periodsLeft: 6, choice: 'extra' } }) }), 'prepaid_ask_owner');
  }
  assert.equal(await upgradeOf(running), undefined);
  // No end date and no bill day: the server proposes nothing and the manager types the number.
  const none = await prepaidKid(null);
  await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = null, gymdesk_next_bill_on = null where id = $1`, [none.schedule]);
  const seen = ok(await change(manager, none, { toPlanId: adp, amountCents: 25900, preview: true }));
  assert.deepEqual(seen.upgrade.prepaid.proposed, { monthly: null, every_4_weeks: null });
  ok(await change(manager, none, { toPlanId: adp, amountCents: 25900, upgrade: yes({ prepaid: { rhythm: 'every_4_weeks', periodsLeft: 0, choice: 'extra' } }) }));
  assert.deepEqual((await duesOf((await upgradeOf(none)).id)).map(due => due.kind), ['fee']);
});

// ---------------------------------------------------------------------------
// Paid in full, as the step shows it
// ---------------------------------------------------------------------------

test('a year in full is 12 or 13 payments less 15 percent, and is not used with the tuition promotion', async () => {
  await flag('upgrade_paid_in_full', true);
  const kid = await w.kid({ cents: 19900, dueOn: DUE, anchor: Number(DUE.slice(8, 10)) });
  const seen = ok(await change(desk, kid, { toPlanId: adp, preview: true }));
  const next = (() => { const d = new Date(DUE + 'T00:00:00Z'); return `${d.getUTCFullYear() + 1}-${DUE.slice(5)}`; })();
  // 12 x $259.00 = $3,108.00. Less 15 percent is $2,641.80. The family saves $466.20.
  assert.deepEqual(seen.upgrade.year, {
    offered: true, whyNot: '', payments: 12, eachCents: 25900, fullCents: 310800, lumpCents: 264180, savesCents: 46620, from: DUE, through: plus(-1, next), nextBillOn: next, picked: false,
  });
  stop(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { payInFull: true, keepOldBills: 1 } }), 'promo_not_allowed', 'The tuition promotion is not used with paid in full.');
  const four = await w.kid({ cents: 19900, cadence: 'every_4_weeks', dueOn: DUE });
  const other = ok(await change(desk, four, { toPlanId: adp, preview: true, upgrade: { payInFull: true } }));
  // 13 x $254.00 = $3,302.00. Less 15 percent is $2,806.70.
  assert.deepEqual([other.upgrade.year.payments, other.upgrade.year.fullCents, other.upgrade.year.lumpCents, other.upgrade.year.savesCents, other.upgrade.year.from, other.upgrade.year.through, other.upgrade.year.nextBillOn, other.upgrade.year.picked],
    [13, 330200, 280670, 49530, DUE, plus(363, DUE), plus(364, DUE), true]);
  // Another rhythm: not offered.
  const two = await w.kid({ cents: 9900, cadence: 'every_2_weeks', dueOn: DUE });
  assert.deepEqual([ok(await change(manager, two, { toPlanId: adp, amountCents: 12900, preview: true })).upgrade.year.offered, ok(await change(manager, two, { toPlanId: adp, amountCents: 12900, preview: true })).upgrade.year.whyNot], [false, 'rhythm']);
  stop(await change(manager, two, { toPlanId: adp, amountCents: 12900, preview: true, upgrade: { payInFull: true } }), 'year_not_offered', 'Paid in full is for families who pay monthly or every 4 weeks. Ask an owner.');

  const saved = ok(await change(desk, four, { toPlanId: adp, upgrade: yes({ payInFull: true, expectedLumpCents: 280670 }) }));
  assert.deepEqual(saved.upgrade.dues.map((due: any) => [due.kind, due.label, due.amountCents, due.coversFrom, due.coversThrough]),
    [['fee', 'Upgrade fee', 34900, null, null], ['year', 'Year paid in full', 280670, DUE, plus(363, DUE)]]);
  // Saving it wrote no paid time. That happens only when a person presses to charge.
  assert.equal((await line(four.schedule)).paid_through_on, null);
  await noMoney();
});

test('paid in full is not there while its switch is off', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  assert.equal(ok(await change(desk, kid, { toPlanId: adp, preview: true })).upgrade.year, null);
  stop(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { payInFull: true } }), 'year_not_offered');
});

// ---------------------------------------------------------------------------
// Cancelling or replacing a waiting upgrade
// ---------------------------------------------------------------------------

test('a waiting upgrade is cancelled with its change, unless money was taken for it', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const start = plus(3);
  const waitingId = async () => (await w.one(`select id::text as id from membership_transfers where membership_id = $1 and applied_at is null`, [kid.membership])).id as string;
  ok(await change(desk, kid, { toPlanId: adp, effectiveOn: start, upgrade: yes() }));
  const first = await upgradeOf(kid);
  // Nothing taken: anybody who can change a membership can cancel it.
  ok(await cancelChange(desk, kid, await waitingId()));
  assert.equal((await upgradeOf(kid)).state, 'cancelled');
  assert.deepEqual((await duesOf(first.id)).map(due => due.state), ['cancelled']);

  // The fee is paid: only an owner cancels, and the fee is not returned.
  ok(await change(desk, kid, { toPlanId: adp, effectiveOn: start, upgrade: yes() }));
  const second = await upgradeOf(kid);
  await w.pool.query(`update membership_upgrade_dues set state = 'paid', paid_on = $2::date where upgrade_id = $1 and kind = 'fee'`, [second.id, TODAY]);
  stop(await cancelChange(manager, kid, await waitingId()), 'upgrade_payment_taken', 'The upgrade fee was already paid. Only an owner can cancel this change. The fee is not returned.');
  // A save that would take its place is stopped the same way.
  stop(await change(manager, kid, { toPlanId: tigers, effectiveOn: start, replaceWaiting: await waitingId(), upgrade: yes() }), 'upgrade_payment_taken');
  assert.equal((await upgradeOf(kid)).state, 'waiting');
  assert.equal((await w.rows(`select 1 from membership_transfers where membership_id = $1 and applied_at is null`, [kid.membership])).length, 1);

  // A payment that is being taken stops everybody.
  await w.pool.query(`update membership_upgrade_dues set state = 'charging' where upgrade_id = $1 and kind = 'fee'`, [second.id]);
  stop(await cancelChange(owner, kid, await waitingId()), 'upgrade_payment_taken', 'A payment was taken for this upgrade. It cannot be cancelled here. Ask an owner.');
  await w.pool.query(`update membership_upgrade_dues set state = 'paid' where upgrade_id = $1 and kind = 'fee'`, [second.id]);
  ok(await cancelChange(owner, kid, await waitingId()));
  assert.equal((await upgradeOf(kid)).state, 'cancelled');
  assert.deepEqual((await duesOf(second.id)).map(due => due.state), ['paid']);
  await noMoney();
});

test('a new save takes the place of a waiting upgrade and cancels what was still to pay for it', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const start = plus(3);
  ok(await change(desk, kid, { toPlanId: tigers, effectiveOn: start, upgrade: yes() }));
  const first = await upgradeOf(kid);
  const waiting = (await w.one(`select id::text as id from membership_transfers where membership_id = $1 and applied_at is null`, [kid.membership])).id;
  stop(await change(desk, kid, { toPlanId: adp, effectiveOn: start, upgrade: yes() }), 'change_waiting');
  const saved = ok(await change(desk, kid, { toPlanId: adp, effectiveOn: start, replaceWaiting: waiting, upgrade: yes() }));
  assert.equal(saved.upgrade.kind, 'adp');
  assert.equal((await w.one(`select state from membership_upgrades where id = $1`, [first.id])).state, 'cancelled');
  assert.deepEqual((await duesOf(first.id)).map(due => due.state), ['cancelled']);
  assert.equal((await w.rows(`select 1 from membership_upgrades where membership_id = $1 and state = 'waiting'`, [kid.membership])).length, 1);
});

// ---------------------------------------------------------------------------
// What is not an upgrade
// ---------------------------------------------------------------------------

test('a change that is not an upgrade, and a membership two students share, are as they were', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const other = await w.plan('waunakee', 'Standard Two', 19900);
  await group('Standard Two', 'standard');
  const plain = ok(await change(desk, kid, { toPlanId: other, preview: true, upgrade: yes({ keepOldBills: 2 }) }));
  assert.equal(plain.upgrade, undefined);
  assert.equal(plain.prepaid, undefined);
  ok(await change(desk, kid, { toPlanId: other }));
  assert.equal(await upgradeOf(kid), undefined);
  const row = await w.one(`select to_jsonb(t)->>'upgrade_id' as upgrade_id, keep_rhythm, keep_old_bills from membership_transfers t where membership_id = $1`, [kid.membership]);
  assert.deepEqual([row.upgrade_id, row.keep_rhythm, row.keep_old_bills], [null, false, 0]);

  // Two students on one membership: not decided, so the upgrade step is not used.
  const shared = await w.kid({ cents: 19900, dueOn: DUE });
  const sibling = (await w.one(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Sib', 'Sample', 'active') returning id::text as id`, [shared.family])).id;
  await w.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [shared.membership, sibling]);
  const two = await change(manager, shared, { toPlanId: adp, amountCents: 25900, preview: true });
  assert.equal(ok(two).upgrade, undefined);
  // From ADP back to standard is not an upgrade either.
  const back = await w.kid({ cents: 25900, dueOn: DUE, planName: 'Athlete Development Program' });
  const standard = await w.plan('waunakee', 'Standard', 19900);
  assert.equal(ok(await change(manager, back, { toPlanId: standard, amountCents: 19900, preview: true })).upgrade, undefined);
});

// ---------------------------------------------------------------------------
// Round 2 review: the add-on clean-up starts from the screen, and never falls through to a new upgrade
// ---------------------------------------------------------------------------

/** The real Change membership form of the staff page, asking this test's real server. Nothing leaves this machine. */
async function realForm(who: string, kid: Kid) {
  const sent: any[] = [];
  const got: Array<{ status: number; body: any }> = [];
  let busy: Promise<unknown> = Promise.resolve();
  const row = { id: 'ms1', locationId: 'waunakee', status: 'active', planId: 'old', planName: 'Standard', withNames: '', changeOn: null, changeTo: '', canChange: true };
  const lists = { plans: [{ planId: adp, group: 'ADP', name: 'Athlete Development Program', offered: true, amountCents: 25900, pays: 'a month' }], canSeeOld: false };
  const page = bootDesk('#members', (path, body, method = 'GET') => {
    if (path === '/v1/enroll/plans') return { status: 200, body: lists };
    if (path === '/v1/memberships/ms1/transfer' && method === 'POST') {
      sent.push(body);
      const call = w.call(who, 'POST', `/v1/memberships/${kid.membership}/transfer`, body).then(out => { got.push(out); return out; });
      busy = call.catch(() => null);
      return call;
    }
    const reply = full(path) as { status: number; body: any };
    return path === '/v1/desk/members/' + ANA ? { status: 200, body: { ...reply.body, memberships: [row], canSetPrice: true } } : reply;
  }, 1280);
  const settle = async () => { await page.settle(); await busy; await page.settle(); };
  await settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await settle(); };
  const set = async (key: string, value: string | boolean, id = '') => { page.type('pc-field', { 'data-key': key, ...(id ? { 'data-id': id } : {}) }, value); await settle(); };
  await click('open', { 'data-id': ANA });
  await click('pc-open', { 'data-id': 'ms1' });
  await set('planId', adp);
  return { page, sent, got, click, set, text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '), last: () => got[got.length - 1] };
}

test('the staff page, on the real server answer: a manager is offered the clean-up, ticks it, and the family pays the same total', async () => {
  const kid = await w.kid({ name: 'Ana', cents: 18900, cadence: 'every_4_weeks', dueOn: DUE });
  const addOn = await addOnMembership(kid, { cents: 5000, cadence: 'every_4_weeks' });
  const form = await realForm(manager, kid);
  await form.click('pc-next');
  // The server offers the clean-up with no tick sent. No fee and no higher price are shown.
  assert.equal(form.sent[form.sent.length - 1].upgrade?.mergeAddOn, undefined);
  const offer = form.last().body.upgrade;
  assert.deepEqual([form.last().status, offer.kind, offer.merge.picked, offer.merge.totalCents, offer.fee.dueCents, offer.tuition.newCents], [200, 'merge', false, 23900, 0, 23900]);
  assert.match(form.text(), /Ana has two bills\. Standard is \$189\.00 and the ADP add-on is \$50\.00\. Both are every 4 weeks and both are due on /);
  assert.match(form.text(), /Put them on one bill of \$239\.00 every 4 weeks/);
  assert.doesNotMatch(form.text(), /Upgrade fee is|\$349\.00|\$244\.00/);
  assert.doesNotMatch(form.page.html(), /data-key="up-merge"[^>]* checked/, 'nothing is ticked for them');
  // A save without the tick is stopped on the page, and by the server for a page that sends it anyway.
  await form.set('up-agreed', true);
  const before = form.sent.length;
  await form.click('pc-save');
  assert.equal(form.sent.slice(before).filter(body => !body.preview).length, 0, 'the page does not send a save without the tick');
  assert.match(form.text(), /Tick the box to put the two bills on one\. Or go back\./);
  stop(await change(manager, kid, { toPlanId: adp, upgrade: yes({ expectedFeeCents: 0 }) }), 'merge_tick_required', 'Tick the box to put the two bills on one. Nothing was saved.');
  assert.equal(await upgradeOf(kid), undefined);
  // The tick names the add-on to end, and the save makes one bill of the same total.
  await form.set('up-merge', true);
  assert.deepEqual([form.sent[form.sent.length - 1].upgrade.mergeAddOn, form.sent[form.sent.length - 1].alsoEnd], [true, [addOn.membership]]);
  assert.equal(form.last().body.upgrade.merge.picked, true);
  await form.set('up-agreed', true);
  await form.click('pc-save');
  assert.equal(form.last().status, 200, JSON.stringify(form.last().body));
  assert.deepEqual(form.last().body.upgrade.dues, []);
  assert.equal((await line(kid.schedule)).amount_cents, 23900);
  assert.notEqual((await line(addOn.schedule)).schedule_status, 'active');
  const bills = (await planBillingRun(w.pool as any, { on: DUE, locationIds: ['waunakee'] })).lines.filter(one => one.familyId === kid.family);
  assert.deepEqual(bills.map(one => [one.dueOn, one.priceCents]), [[DUE, 23900]]);
  await noMoney();
});

test('the staff page, on the real server answer: the front desk is told to ask a manager and nothing can be saved', async () => {
  const kid = await w.kid({ name: 'Ana', cents: 18900, cadence: 'every_4_weeks', dueOn: DUE });
  await addOnMembership(kid, { cents: 5000, cadence: 'every_4_weeks' });
  const form = await realForm(desk, kid);
  await form.click('pc-next');
  assert.deepEqual([form.last().status, form.last().body.error.code], [409, 'merge_ask_manager']);
  assert.match(form.text(), /Ana Sample already has an ADP add-on bill\. This is not a new upgrade\. Ask a manager to put the two bills on one\./);
  assert.doesNotMatch(form.page.html(), /data-act="pc-save"|Upgrade fee is/);
  assert.equal(await upgradeOf(kid), undefined);
  await noMoney();
});

test('an ADP add-on is known by its name too, as a second bill or as its own membership, and the front desk never gets a new upgrade', async () => {
  await w.pool.query(`delete from class_access_plans where name_key = public.class_name_key('LVLUP - ADP Add-On')`);
  const inside = await w.kid({ cents: 19900, dueOn: DUE });
  await addOnBill(inside);
  const outside = await w.kid({ cents: 19900, dueOn: DUE });
  const other = await addOnMembership(outside);
  for (const kid of [inside, outside]) {
    stop(await change(desk, kid, { toPlanId: adp, preview: true }), 'merge_ask_manager');
    stop(await change(desk, kid, { toPlanId: adp, alsoEnd: [other.membership], upgrade: yes() }), 'merge_ask_manager');
    assert.equal(ok(await change(manager, kid, { toPlanId: adp, preview: true })).upgrade.kind, 'merge');
  }
  // An add-on that is not ADP is not this clean-up: the upgrade is the plain one.
  const plain = await w.kid({ cents: 19900, dueOn: DUE });
  const plan = await w.plan('waunakee', 'Sparring Add-On', 2000);
  const membership = (await w.one(
    `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, autopay_method, gymdesk_member_id)
     values ($1, 'waunakee', $2, 'active', 'gymdesk', '2025-01-01', '2025-01-01', $3::date, 'card', $4) returning id::text as id`, [plain.family, plan, DUE, plain.gymdesk + '-s'])).id as string;
  await w.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, plain.member]);
  assert.deepEqual([ok(await change(desk, plain, { toPlanId: adp, preview: true })).upgrade.kind], ['adp']);
});

test('two bills that do not match: the add-on membership can end with a price a manager types, with no fee, and never by a guess', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const addOn = await addOnMembership(kid, { dueOn: plus(3, DUE) });
  const differ = `The two bills do not match. One is billed monthly and due on ${words(DUE)}. The other is billed monthly and due on ${words(plus(3, DUE))}.`;
  // Not ticked: the manager is told how they differ and asked for the agreed price. Nothing is worked out.
  const asked = await change(manager, kid, { toPlanId: adp, preview: true });
  stop(asked, 'price_required', `${differ} Type the price the family agreed to. No fee is added.`);
  const seen = ok(await change(manager, kid, { toPlanId: adp, amountCents: 25900, preview: true }));
  assert.deepEqual([seen.upgrade.kind, seen.upgrade.merge, seen.upgrade.tuition.rule, seen.upgrade.fee.listCents, seen.upgrade.fee.why, seen.upgrade.promo.offered], ['merge', null, 'typed', 0, 'merge', false]);
  // The add-on must end with the change, or the family would pay it on top of the new bill.
  stop(await change(manager, kid, { toPlanId: adp, amountCents: 25900, upgrade: yes() }), 'merge_mismatch', 'Tick the add-on so it ends with this change. Then save again.');
  const saved = ok(await change(manager, kid, { toPlanId: adp, amountCents: 25900, alsoEnd: [addOn.membership], upgrade: yes() }));
  assert.deepEqual([saved.upgrade.kind, saved.upgrade.dues, saved.amountCents], ['merge', [], 25900]);
  assert.equal((await line(kid.schedule)).amount_cents, 25900);
  assert.notEqual((await line(addOn.schedule)).schedule_status, 'active');
  await noMoney();
  // Two bill rows on one membership that do not match: a stop, as Change membership always stopped for two bills.
  const rows = await w.kid({ cents: 19900, dueOn: DUE });
  await addOnBill(rows, { dueOn: plus(3, DUE) });
  stop(await change(manager, rows, { toPlanId: adp, amountCents: 25900, preview: true }), 'merge_mismatch', `${differ} Ask a manager.`);
  // A rhythm word reads as a sentence: billed weekly, and a bill with no day says so.
  const weekly = await w.kid({ cents: 19900, dueOn: DUE });
  await addOnMembership(weekly, { cadence: 'weekly' });
  stop(await change(manager, weekly, { toPlanId: adp, preview: true, upgrade: { mergeAddOn: true }, alsoEnd: [] }), 'merge_mismatch');
  const sentence = (await change(manager, weekly, { toPlanId: adp, preview: true })).body.error.message as string;
  assert.match(sentence, /One is billed monthly and due on .*\. The other is billed weekly and due on /);
  assert.doesNotMatch(sentence, /is a month|is a week/);
});

test('a clean-up that waits is read again on its day when the add-on is its own membership', async () => {
  const start = plus(2);
  const kid = await w.kid({ cents: 18900, dueOn: DUE });
  const addOn = await addOnMembership(kid, { cents: 5000 });
  ok(await change(manager, kid, { toPlanId: adp, effectiveOn: start, alsoEnd: [addOn.membership], upgrade: yes({ mergeAddOn: true }) }));
  // The add-on bill was lowered while the change waited. The one bill would no longer be what the family pays.
  await w.pool.query(`update imported_billing_schedules set amount_cents = 4000 where id = $1`, [addOn.schedule]);
  const run = await applyDueTransfers(w.pool as any, start);
  assert.deepEqual([run.applied, run.failed.length], [0, 1]);
  assert.deepEqual([(await line(kid.schedule)).amount_cents, (await line(addOn.schedule)).schedule_status, (await line(addOn.schedule)).amount_cents], [18900, 'active', 4000]);
  const note = (await log('membership_change_not_made', kid.membership))[0].detail;
  assert.deepEqual([note.why, note.message], ['merge_mismatch', 'The two bills are not as they were when this was saved. The change was not made. Ask a manager.']);
  // Unchanged bills: the clean-up is made on its day.
  const same = await w.kid({ cents: 18900, dueOn: DUE });
  const theirs = await addOnMembership(same, { cents: 5000 });
  ok(await change(manager, same, { toPlanId: adp, effectiveOn: start, alsoEnd: [theirs.membership], upgrade: yes({ mergeAddOn: true }) }));
  await w.pool.query(`delete from membership_transfers where membership_id = $1`, [kid.membership]);
  assert.deepEqual((await applyDueTransfers(w.pool as any, start)).failed, []);
  assert.deepEqual([(await line(same.schedule)).amount_cents, (await line(theirs.schedule)).schedule_status === 'active'], [23900, false]);
});

// ---------------------------------------------------------------------------
// Round 2 review: a plan nobody listed, prepaid read by the bill day, two fees, the register, a hold
// ---------------------------------------------------------------------------

test('a plan that is not on the class access plan list stops an upgrade and names the plan, for everyone', async () => {
  await w.plan('waunakee', 'Taekwondo Monthly', 19900);
  const kid = await w.kid({ cents: 19900, dueOn: DUE, planName: 'Taekwondo Monthly' });
  const say = 'Taekwondo Monthly is not on the class access plan list. The upgrade price and the fee cannot be worked out. Ask an owner to add it. Nothing was saved.';
  for (const who of [desk, manager, owner]) {
    for (const to of [adp, tigers, legacy]) stop(await change(who, kid, { toPlanId: to, amountCents: 25900, preview: true }), 'plan_group_missing', say);
    stop(await change(who, kid, { toPlanId: adp, amountCents: 25900, upgrade: yes() }), 'plan_group_missing', say);
  }
  assert.equal(await upgradeOf(kid), undefined);
  assert.equal((await line(kid.schedule)).plan_name === 'Athlete Development Program', false);
  // A change that is not into one of the three programs is as it was.
  const other = await w.plan('waunakee', 'Standard Two', 19900);
  await group('Standard Two', 'standard');
  assert.equal(ok(await change(manager, kid, { toPlanId: other, amountCents: 19900, preview: true })).upgrade, undefined);
  // Once an owner lists the plan, the upgrade is the set one.
  await group('Taekwondo Monthly', 'standard');
  assert.deepEqual([ok(await change(desk, kid, { toPlanId: adp, preview: true })).upgrade.fee.dueCents], [34900]);
});

test('a paid through day that does not reach the next bill is not prepaid, and one that does is', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  for (const table of ['memberships', 'imported_billing_schedules']) {
    await w.pool.query(`update ${table} set paid_through_on = $2::date where id = $1`, [table === 'memberships' ? kid.membership : kid.schedule, plus(-1, DUE)]);
  }
  // The bill on its day is still charged, so this is an ordinary student. The front desk upgrades them by the set rule.
  const bills = (await planBillingRun(w.pool as any, { on: DUE, locationIds: ['waunakee'] })).lines.filter(one => one.membershipId === kid.membership);
  assert.deepEqual(bills.map(one => one.action), ['charge']);
  const seen = ok(await change(desk, kid, { toPlanId: adp, preview: true }));
  assert.deepEqual([seen.upgrade.kind, seen.upgrade.prepaid, seen.upgrade.tuition.newCents, seen.prepaid], ['adp', null, 25900, undefined]);
  // Paid through the bill day itself: billing skips that bill, and the student is prepaid.
  await w.pool.query(`update imported_billing_schedules set paid_through_on = $2::date where id = $1`, [kid.schedule, DUE]);
  stop(await change(desk, kid, { toPlanId: adp, preview: true }), 'prepaid_ask_manager');
});

test('one student never has two open upgrade fees', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const standard = await w.plan('waunakee', 'Standard', 19900);
  ok(await change(desk, kid, { toPlanId: adp, upgrade: yes() }));
  // An owner moves the student back before the fee is taken, and leaves the fee open. Then the front desk upgrades again.
  const open = await w.one(`select d.id::text as id from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id where u.membership_id = $1 and d.kind = 'fee'`, [kid.membership]);
  ok(await change(owner, kid, { toPlanId: standard, amountCents: 19900, unpaidFee: { dueId: open.id, decision: 'stays_open' } }));
  const seen = ok(await change(desk, kid, { toPlanId: adp, preview: true }));
  assert.deepEqual([seen.upgrade.fee.listCents, seen.upgrade.fee.dueCents, seen.upgrade.fee.why, seen.upgrade.tuition.newCents], [0, 0, 'already_open', 25900]);
  // A page that still shows the fee is told the amounts changed.
  stop(await change(desk, kid, { toPlanId: adp, upgrade: yes({ expectedFeeCents: 34900 }) }), 'changed');
  const again = ok(await change(desk, kid, { toPlanId: adp, upgrade: yes({ expectedFeeCents: 0 }) }));
  assert.deepEqual(again.upgrade.dues, []);
  const fees = await w.rows(`select d.state, d.amount_cents from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id where u.member_id = $1 and d.kind = 'fee'`, [kid.member]);
  assert.deepEqual(fees, [{ state: 'due', amount_cents: 34900 }]);
  // The one fee is still on the list to take, once.
  const list = ok(await w.call(manager, 'GET', '/v1/upgrades/due?locationId=waunakee'));
  assert.deepEqual(list.dues.map((due: any) => [due.kind, due.amountCents, due.canTake, due.why]), [['fee', 34900, true, '']]);
  // A fee on an upgrade that still waits is replaced with it, so a new save shows the fee again.
  const waits = await w.kid({ cents: 19900, dueOn: DUE });
  ok(await change(desk, waits, { toPlanId: adp, effectiveOn: plus(3), upgrade: yes() }));
  assert.deepEqual([ok(await change(desk, waits, { toPlanId: adp, effectiveOn: plus(4), preview: true })).upgrade.fee.dueCents], [34900]);
  await noMoney();
});

test('a membership fee taken at the register is told to staff before the upgrade fee can be charged again', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  assert.deepEqual(ok(await change(desk, kid, { toPlanId: adp, preview: true })).upgrade.warnings, []);
  const ref = (await w.one(
    `insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, kind, method, method_label)
     values (gen_random_uuid(), 'waunakee', $1, $2, $3::date, 34900, 'membership_fee', 'card', 'Card') returning payment_ref::text as ref`, [kid.member, kid.family, plus(-2)])).ref as string;
  const told = `A membership fee of $349.00 was paid at the register on ${words(plus(-2))}. If that was this upgrade fee, do not charge it again. Ask an owner to mark the fee as paid another way.`;
  const seen = ok(await change(desk, kid, { toPlanId: adp, preview: true }));
  assert.deepEqual(seen.upgrade.warnings, [{ code: 'fee_at_register', message: told }]);
  // It is only told. Nobody can say the register sale was this fee, so the fee is not taken off by a guess.
  assert.equal(seen.upgrade.fee.dueCents, 34900);
  // A register fee that was refunded, another student's, or an old one, says nothing.
  await w.pool.query(
    `insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, kind, method, method_label, entry_type, refund_of)
     values (gen_random_uuid(), 'waunakee', $1, $2, $3::date, -34900, 'membership_fee', 'card', 'Card', 'refund', $4::uuid)`, [kid.member, kid.family, TODAY, ref]);
  assert.deepEqual(ok(await change(desk, kid, { toPlanId: adp, preview: true })).upgrade.warnings, []);
  const old = await w.kid({ cents: 19900, dueOn: DUE });
  await w.pool.query(
    `insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, kind, method, method_label)
     values (gen_random_uuid(), 'waunakee', $1, $2, $3::date, 34900, 'membership_fee', 'card', 'Card')`, [old.member, old.family, plus(-200)]);
  assert.deepEqual(ok(await change(desk, old, { toPlanId: adp, preview: true })).upgrade.warnings, []);
});

test('a bill that is paused for a hold is not offered the tuition promotion or paid in full', async () => {
  await flag('upgrade_paid_in_full', true);
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  await w.pool.query(`update imported_billing_schedules set schedule_status = 'paused' where id = $1`, [kid.schedule]);
  await w.pool.query(`update memberships set status = 'hold' where id = $1`, [kid.membership]);
  const seen = ok(await change(desk, kid, { toPlanId: adp, preview: true }));
  assert.deepEqual([seen.upgrade.promo.offered, seen.upgrade.promo.whyNot, seen.upgrade.year.offered, seen.upgrade.year.whyNot], [false, 'hold', false, 'hold']);
  for (const keepOldBills of [1, 2]) {
    stop(await change(desk, kid, { toPlanId: adp, upgrade: yes({ keepOldBills }) }), 'promo_not_allowed', 'This bill is paused for a hold. The tuition promotion is not offered here. Ask an owner.');
  }
  stop(await change(desk, kid, { toPlanId: adp, upgrade: yes({ payInFull: true }) }), 'year_not_offered', 'This bill is paused for a hold. Paid in full is not offered here. Ask an owner.');
  assert.equal(await upgradeOf(kid), undefined);
  assert.equal(Number((await w.one(`select count(*)::int as n from scheduled_payment_overrides`)).n), 0);
});

test('a promotion whose bills cannot be found on the day stops the change, and staff are told', async () => {
  const start = plus(2);
  const kid = await w.kid({ cents: 19900, dueOn: DUE, anchor: Number(DUE.slice(8, 10)) });
  ok(await change(desk, kid, { toPlanId: adp, effectiveOn: start, upgrade: yes({ keepOldBills: 2 }) }));
  // The bill is paused for a hold while the change waits.
  await w.pool.query(`update imported_billing_schedules set schedule_status = 'paused' where id = $1`, [kid.schedule]);
  const run = await applyDueTransfers(w.pool as any, start);
  assert.deepEqual([run.applied, run.failed.length], [0, 1]);
  assert.deepEqual([(await line(kid.schedule)).amount_cents, (await line(kid.schedule)).plan_name], [19900, 'Standard']);
  const note = (await log('membership_change_not_made', kid.membership))[0].detail;
  assert.deepEqual([note.why, note.message], ['promo_conflict', 'The change was not made. The bills for the tuition promotion could not be found. The bill may be paused. Ask a manager.']);
  assert.equal(Number((await w.one(`select count(*)::int as n from scheduled_payment_overrides`)).n), 0);
  await noMoney();
});

test('the rhythm sentence reads as a sentence for a bill that is not monthly or every 4 weeks', async () => {
  const kid = await w.kid({ cents: 5000, cadence: 'weekly', dueOn: DUE });
  stop(await change(desk, kid, { toPlanId: adp, preview: true }), 'price_required', 'This family pays weekly. The set upgrade prices are for monthly and every 4 weeks. A manager types the agreed price.');
});

// ---------------------------------------------------------------------------
// The owner's answers of December 29, 2026
// ---------------------------------------------------------------------------

const feeOf = (kid: Kid) => w.one(
  `select d.id::text as id, u.id::text as upgrade, d.state, d.amount_cents from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id where u.membership_id = $1 and d.kind = 'fee' order by d.created_at limit 1`, [kid.membership]);

test('a fee that was paid counts for good: stepped down to the standard membership and upgraded again, there is no second fee', async () => {
  const standard = await w.plan('waunakee', 'Standard', 19900);
  for (const [first, second] of [[adp, adp], [tigers, tigers], [tigers, adp], [adp, tigers]]) {
    const kid = await w.kid({ cents: 19900, dueOn: DUE });
    ok(await change(desk, kid, { toPlanId: first, upgrade: yes() }));
    const up = await upgradeOf(kid);
    assert.deepEqual((await duesOf(up.id)).map(due => [due.kind, due.amount_cents, due.state]), [['fee', 34900, 'due']]);
    await w.pool.query(`update membership_upgrade_dues set state = 'paid', paid_on = $2::date where upgrade_id = $1 and kind = 'fee'`, [up.id, TODAY]);
    // The fee is paid, so a manager steps the student down with no question about it. The change is made today.
    const down = ok(await change(manager, kid, { toPlanId: standard, amountCents: 19900 }));
    assert.deepEqual([down.waiting, (await line(kid.schedule)).plan_name, (await line(kid.schedule)).amount_cents], [false, 'Standard', 19900]);
    // Upgraded again: the fee is $0.00 because it was paid, and the save makes no fee to take.
    const seen = ok(await change(desk, kid, { toPlanId: second, preview: true }));
    assert.deepEqual([seen.upgrade.fee.listCents, seen.upgrade.fee.dueCents, seen.upgrade.fee.why], [0, 0, 'already_paid']);
    // A page that still shows the fee is told the amounts changed, and nothing is saved.
    stop(await change(desk, kid, { toPlanId: second, upgrade: yes({ expectedFeeCents: 34900 }) }), 'changed');
    const again = ok(await change(desk, kid, { toPlanId: second, upgrade: yes({ expectedFeeCents: 0 }) }));
    assert.deepEqual(again.upgrade.dues, []);
    const fees = await w.rows(`select d.state, d.amount_cents from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id where u.member_id = $1 and d.kind = 'fee'`, [kid.member]);
    assert.deepEqual(fees, [{ state: 'paid', amount_cents: 34900 }]);
  }
  // Paid another way, as an owner wrote it down, counts the same.
  const other = await w.kid({ cents: 19900, dueOn: DUE });
  ok(await change(desk, other, { toPlanId: adp, upgrade: yes() }));
  await w.pool.query(`update membership_upgrade_dues set state = 'paid_elsewhere', closed_by = 'owner@example.test', closed_note = 'Check 2051' where upgrade_id = $1 and kind = 'fee'`, [(await upgradeOf(other)).id]);
  ok(await change(manager, other, { toPlanId: standard, amountCents: 19900 }));
  assert.equal(ok(await change(desk, other, { toPlanId: adp, preview: true })).upgrade.fee.why, 'already_paid');
  // A fee an owner closed as not owed was never paid: the next upgrade has its fee.
  const never = await w.kid({ cents: 19900, dueOn: DUE });
  ok(await change(desk, never, { toPlanId: adp, upgrade: yes() }));
  await w.pool.query(`update membership_upgrade_dues set state = 'not_owed', closed_by = 'owner@example.test', closed_note = 'Agreed' where upgrade_id = $1 and kind = 'fee'`, [(await upgradeOf(never)).id]);
  ok(await change(manager, never, { toPlanId: standard, amountCents: 19900 }));
  assert.deepEqual([ok(await change(desk, never, { toPlanId: adp, preview: true })).upgrade.fee.dueCents], [34900]);
  await noMoney();
});

test('an upgrade fee that is not paid when a student is moved back: everybody but an owner is stopped, and an owner answers each time', async () => {
  const standard = await w.plan('waunakee', 'Standard', 19900);
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  ok(await change(desk, kid, { toPlanId: adp, upgrade: yes() }));
  const fee = await feeOf(kid);
  const notPaid = 'The $349.00 upgrade fee for Athlete Development Program is not paid.';
  const askOwner = `${notPaid} An owner decides what happens to the fee before this student leaves the program. Nothing was changed.`;
  const back = { toPlanId: standard, amountCents: 19900 };
  const open = { dueId: fee.id, decision: 'stays_open' };

  // The front desk and a manager are stopped on the first look and on the save, whatever they send with it.
  for (const who of [desk, manager]) {
    for (const body of [{ ...back, preview: true }, back, { ...back, unpaidFee: open }, { toPlanId: standard }]) {
      const out = await change(who, kid, body);
      stop(out, 'fee_unpaid', askOwner);
      assert.deepEqual([out.body.askOwner, out.body.unpaidFee], [true, { dueId: fee.id, upgradeId: fee.upgrade, kind: 'adp', programName: 'Athlete Development Program', cents: 34900, state: 'due' }]);
    }
  }
  // An owner sees the question on the first look.
  const seen = ok(await change(owner, kid, { ...back, preview: true }));
  assert.deepEqual([seen.unpaidFee.dueId, seen.unpaidFee.cents, seen.unpaidFee.message, seen.unpaidFee.tick], [fee.id, 34900,
    `${notPaid} Take it or close it under Upgrade payments first. Or tick the box to leave it open.`, 'Leave the fee open. It stays on the list of upgrade payments, and this change does not charge it.']);
  // And is stopped on the save until the answer names this fee.
  for (const answer of [undefined, true, 'stays_open', { decision: 'stays_open' }, { dueId: fee.upgrade, decision: 'stays_open' }, { dueId: fee.id }]) {
    const out = await change(owner, kid, { ...back, unpaidFee: answer });
    stop(out, 'fee_unpaid', `${notPaid} Take it or close it under Upgrade payments first. Or tick the box to leave it open. Nothing was changed.`);
    assert.equal(out.body.askOwner, false);
  }
  assert.deepEqual([(await line(kid.schedule)).plan_name, (await log('upgrade_fee_left_open', kid.membership)).length], ['Athlete Development Program', 0]);
  // A move inside the program is no step down: nobody is asked. (The price question is its own stop.)
  const adpTwo = await w.plan('waunakee', 'ADP Evening', 25900);
  await group('ADP Evening', 'adp');
  assert.equal(ok(await change(manager, kid, { toPlanId: adpTwo, amountCents: 25900, preview: true })).unpaidFee, undefined);

  // The owner leaves it open. The change is made, the answer is on record, the fee row is untouched, and nothing is charged.
  const done = ok(await change(owner, kid, { ...back, unpaidFee: open }));
  assert.deepEqual([done.waiting, (await line(kid.schedule)).plan_name, (await feeOf(kid)).state], [false, 'Standard', 'due']);
  assert.deepEqual((await log('upgrade_fee_left_open', kid.membership)).map(row => [row.actor_email, row.detail.dueId, row.detail.amountCents, row.detail.decision, row.detail.charged]),
    [['owner@example.test', fee.id, 34900, 'stays_open', false]]);
  // Each time: upgraded again (the one open fee is the fee), a manager is stopped again when moving the student back.
  ok(await change(desk, kid, { toPlanId: adp, upgrade: yes({ expectedFeeCents: 0 }) }));
  stop(await change(manager, kid, back), 'fee_unpaid', askOwner);
  // An answer from last time is not an answer for another fee: a student with their own fee is not covered by it.
  const second = await w.kid({ cents: 19900, dueOn: DUE });
  ok(await change(desk, second, { toPlanId: adp, upgrade: yes() }));
  stop(await change(owner, second, { ...back, unpaidFee: open }), 'fee_unpaid');
  await noMoney();
});

test('the unpaid fee question is asked for Tiger Leaders and Legacy too, for a waiting step down, and not once the fee is settled', async () => {
  const standard = await w.plan('waunakee', 'Standard', 19900);
  // Tiger Leaders, with $100.00 off the fee: the amount asked about is what is still to pay.
  const tiger = await w.kid({ cents: 19900, dueOn: DUE });
  ok(await change(desk, tiger, { toPlanId: tigers, upgrade: yes({ feeDiscountCents: 10000, feeDiscountNote: 'Spring promotion' }) }));
  stop(await change(manager, tiger, { toPlanId: standard, amountCents: 19900, effectiveOn: plus(5) }), 'fee_unpaid',
    'The $249.00 upgrade fee for Tiger Leaders is not paid. An owner decides what happens to the fee before this student leaves the program. Nothing was changed.');
  // A step down saved for a later day is asked the same way, and waits like any change.
  const fee = await feeOf(tiger);
  const later = ok(await change(owner, tiger, { toPlanId: standard, amountCents: 19900, effectiveOn: plus(5), unpaidFee: { dueId: fee.id, decision: 'stays_open' } }));
  assert.deepEqual([later.waiting, (await line(tiger.schedule)).plan_name, (await log('upgrade_fee_left_open', tiger.membership)).length], [true, 'Tiger Leaders', 1]);

  // Legacy: the $200.00 fee, and a move from Legacy to anything that is not Legacy.
  const four = await w.kid({ cents: 19900, cadence: 'every_4_weeks', dueOn: DUE });
  ok(await change(manager, four, { toPlanId: legacy, upgrade: yes() }));
  for (const to of [standard, adp]) {
    stop(await change(manager, four, { toPlanId: to, amountCents: 19900 }), 'fee_unpaid',
      'The $200.00 upgrade fee for Legacy is not paid. An owner decides what happens to the fee before this student leaves the program. Nothing was changed.');
  }
  // A payment that is still being checked is not a paid fee.
  const checking = await w.kid({ cents: 19900, dueOn: DUE });
  ok(await change(desk, checking, { toPlanId: adp, upgrade: yes() }));
  await w.pool.query(`update membership_upgrade_dues set state = 'charging', attempts = 1 where id = $1`, [(await feeOf(checking)).id]);
  stop(await change(manager, checking, { toPlanId: standard, amountCents: 19900 }), 'fee_unpaid',
    'A payment of the $349.00 upgrade fee for Athlete Development Program is still being checked. An owner decides what happens to the fee before this student leaves the program. Nothing was changed.');
  // Paid, paid another way, or closed as not owed by an owner: nobody is asked.
  for (const state of ['paid', 'paid_elsewhere', 'not_owed']) {
    const kid = await w.kid({ cents: 19900, dueOn: DUE });
    ok(await change(desk, kid, { toPlanId: adp, upgrade: yes() }));
    await w.pool.query(`update membership_upgrade_dues set state = $2 where id = $1`, [(await feeOf(kid)).id, state]);
    const seen = ok(await change(manager, kid, { toPlanId: standard, amountCents: 19900, preview: true }));
    assert.equal(seen.unpaidFee, undefined, state);
    ok(await change(manager, kid, { toPlanId: standard, amountCents: 19900 }));
  }
  // With the upgrade step off the change is as it was before this round: no question, no record.
  const off = await w.kid({ cents: 19900, dueOn: DUE });
  ok(await change(desk, off, { toPlanId: adp, upgrade: yes() }));
  await flag('upgrade_flow', false);
  ok(await change(manager, off, { toPlanId: standard, amountCents: 19900 }));
  assert.equal((await log('upgrade_fee_left_open', off.membership)).length, 0);
  await noMoney();
});
