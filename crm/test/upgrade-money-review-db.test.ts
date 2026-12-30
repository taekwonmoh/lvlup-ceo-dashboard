/**
 * Money review of release 8, the upgrade step. Each test is one way a family could be charged
 * something nobody confirmed. Invented people and prices, a pretend card network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { planBillingRun } from '../src/billing-plan.ts';
import { chicagoToday } from '../src/dates.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';

const TODAY = chicagoToday();
const plus = (days: number, from = TODAY) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
const DUE = plus(7) > '2027-01-05' ? plus(7) : '2027-01-05';
const SCHOOLS = ['waunakee', 'eastmad', 'deforest'];

let w: World;
let owner = '';
let manager = '';
let adp = '';

const flag = (key: string, on: boolean) => w.pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const group = (name: string, planGroup: string) => w.pool.query(
  `insert into class_access_plans (name_key, name, plan_group) values (public.class_name_key($1), $1, $2) on conflict (name_key) do update set plan_group = excluded.plan_group`, [name, planGroup]);

before(async () => { w = await makeWorld('crm_upgrade_money_review_rvw'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate membership_transfers, scheduled_cancellations, membership_upgrades, scheduled_payment_overrides, billing_gateway_claims cascade');
  await w.pool.query(`update crm_feature_flags set enabled = (key in ('upgrade_flow', 'upgrade_paid_in_full')) where key like 'upgrade_%'`);
  owner = w.login();
  manager = w.login({ role: 'staff', platformRole: 'school_lead', email: 'school_lead@example.test', locationIds: SCHOOLS, canFinance: true, access: { revenue: true, billing: true } });
  adp = await w.plan('waunakee', 'Athlete Development Program', 25900);
  await group('Standard', 'standard');
  await group('Athlete Development Program', 'adp');
});

const change = (who: string, kid: Kid, body: Record<string, unknown>) => w.call(who, 'POST', `/v1/memberships/${kid.membership}/transfer`, body);
const bills = (kid: Kid) => w.rows(
  `select amount_cents, schedule_status, coalesce(crm_next_bill_on, gymdesk_next_bill_on)::text as due from imported_billing_schedules where membership_id = $1 and schedule_status = 'active'`, [kid.membership]);

test('a prepaid student with no end date and no bill: an upgrade never starts a bill by itself', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  await w.pool.query(`update memberships set prepaid = true, paid_through_on = null, next_bill_on = null where id = $1`, [kid.membership]);
  await w.pool.query(`update imported_billing_schedules set schedule_status = 'cancelled' where id = $1`, [kid.schedule]);
  for (const who of [manager, owner]) {
    const out = await change(who, kid, { toPlanId: adp, amountCents: 25900, upgrade: { agreed: true, prepaid: { rhythm: 'monthly', periodsLeft: 6, choice: 'extra' } } });
    assert.equal(out.status, 409, JSON.stringify(out.body));
    assert.equal(out.body.error.code, 'prepaid_ask_owner');
  }
  assert.deepEqual(await bills(kid), []);
  assert.equal(Number((await w.one(`select count(*)::int as n from membership_upgrades`)).n), 0);
});

test('a plan named for ADP that is not on the class access plan list is never saved as a plain change with no fee', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: DUE });
  const unlisted = await w.plan('waunakee', '2027 ADP Unlimited', 25900);
  for (const who of [manager, owner]) {
    for (const body of [{ toPlanId: unlisted, preview: true }, { toPlanId: unlisted, amountCents: 25900 }]) {
      const out = await change(who, kid, body);
      assert.equal(out.status, 409, JSON.stringify(out.body));
      assert.equal(out.body.error.code, 'plan_group_missing');
      assert.equal(out.body.error.message, '2027 ADP Unlimited is not on the class access plan list. The upgrade price and the fee cannot be worked out. Ask an owner to add it. Nothing was saved.');
    }
  }
  assert.equal(Number((await w.one(`select count(*)::int as n from membership_transfers`)).n), 0);
  assert.deepEqual((await bills(kid)).map(bill => Number(bill.amount_cents)), [19900]);
  // On the list, the same move is an upgrade with its fee.
  await group('2027 ADP Unlimited', 'adp');
  const seen = await change(manager, kid, { toPlanId: unlisted, preview: true });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.deepEqual([seen.body.upgrade.kind, seen.body.upgrade.fee.dueCents, seen.body.upgrade.tuition.newCents], ['adp', 34900, 25900]);
});

test('only an owner types a Legacy tuition that is not the set $299.00 every 4 weeks, lower or higher', async () => {
  const legacy = await w.plan('waunakee', 'Legacy Training Team', 29900, 'every_4_weeks');
  await group('Legacy Training Team', 'legacy');
  const kid = await w.kid({ cents: 19900, dueOn: DUE, cadence: 'every_4_weeks' });
  for (const amountCents of [24900, 30900]) for (const body of [{ preview: true }, { upgrade: { agreed: true } }]) {
    const out = await change(manager, kid, { toPlanId: legacy, amountCents, ...body });
    assert.equal(out.status, 409, JSON.stringify(out.body));
    assert.equal(out.body.error.code, 'legacy_owner_price');
    assert.equal(out.body.error.message, 'Legacy tuition is $299.00 every 4 weeks. Only an owner sets another Legacy price. Nothing was saved.');
    assert.equal(out.body.charged, false);
  }
  assert.equal(Number((await w.one(`select count(*)::int as n from membership_upgrades`)).n), 0);
  assert.deepEqual((await bills(kid)).map(bill => Number(bill.amount_cents)), [19900]);
  // The set price is a manager's as before, typed or not. An owner may type less, or more.
  const set = await change(manager, kid, { toPlanId: legacy, preview: true });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.upgrade.tuition.newCents, 29900);
  assert.equal((await change(manager, kid, { toPlanId: legacy, amountCents: 29900, preview: true })).status, 200);
  assert.equal((await change(owner, kid, { toPlanId: legacy, amountCents: 30900, preview: true })).status, 200);
  const less = await change(owner, kid, { toPlanId: legacy, amountCents: 24900, preview: true });
  assert.equal(less.status, 200, JSON.stringify(less.body));
  assert.deepEqual([less.body.upgrade.tuition.newCents, less.body.upgrade.tuition.rule], [24900, 'typed']);
});
