/**
 * Dated promotions on the upgrade fee (migration 282, the upgrade_promos switch), on a real local
 * database. Invented people and prices. Nothing is charged anywhere.
 *
 *   - the switch off is the upgrade step as it was
 *   - an owner, or a person who sets up discounts, adds a promotion; Legacy is the owner's
 *   - staff pick a live promotion by its id, and the server reads the amounts
 *   - the old price for more bills is given only by a live promotion that has it
 *   - live is by the day in America/Chicago, read again at the save
 *   - the upgrade keeps the promotion's name and amounts as they were
 *   - 282 runs twice, its undo is guarded, and the code runs on a database from before 282
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chicagoToday } from '../src/dates.ts';
import { FEATURE_KEYS } from '../src/feature-flags.ts';
import { promoLive, promoState, promoWords } from '../src/upgrade-promos.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';

const TODAY = chicagoToday();
const plus = (days: number, from = TODAY) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
const DUE = plus(7) > '2027-01-05' ? plus(7) : '2027-01-05';
const SCHOOLS = ['waunakee', 'eastmad', 'deforest'];
const read = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
const up282 = read('282_upgrade_promos.sql');
const undo282 = read('undo/282_upgrade_promos.sql');

let w: World;
let owner = '';
let manager = '';
let desk = '';
let setter = '';
let adp = '';
let tigers = '';
let legacy = '';

const flag = (key: string, on: boolean) => w.pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const group = (name: string, planGroup: string) => w.pool.query(
  `insert into class_access_plans (name_key, name, plan_group) values (public.class_name_key($1), $1, $2) on conflict (name_key) do update set plan_group = excluded.plan_group`, [name, planGroup]);

before(async () => { w = await makeWorld('crm_upgrade_promos_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.pool.query(up282); // A test that undid 282 leaves it in place for the next one.
  await w.reset();
  await w.pool.query('truncate membership_transfers, scheduled_cancellations, membership_upgrades, membership_step_downs, scheduled_payment_overrides, billing_gateway_claims, upgrade_promos cascade');
  await w.pool.query('truncate shop_discount_admins');
  await w.pool.query(`update crm_feature_flags set enabled = (key in ('upgrade_flow', 'upgrade_promos')) where key like 'upgrade_%'`);
  const login = (role: string, access: Record<string, boolean>, more: Record<string, unknown> = {}) => w.login({
    role: 'staff', platformRole: role, email: `${role}@example.test`, locationIds: SCHOOLS, canFinance: access.revenue === true, access, ...more,
  });
  owner = w.login();
  manager = login('school_lead', { revenue: true, billing: true });
  desk = login('front_desk', { pos: true });
  // A person on the list of who sets up shop discounts. Google has verified the email.
  setter = login('front_desk', { pos: true }, { email: 'setter@example.test', emailVerified: true });
  await w.pool.query(`insert into shop_discount_admins (email, added_by) values ('setter@example.test', 'owner@example.test')`);
  adp = await w.plan('waunakee', 'Athlete Development Program', 25900);
  tigers = await w.plan('waunakee', 'Tiger Leaders', 22900);
  legacy = await w.plan('waunakee', 'Legacy Training Team', 29900, 'every_4_weeks');
  await group('Standard', 'standard');
  await group('Athlete Development Program', 'adp');
  await group('Tiger Leaders', 'tigers');
  await group('Legacy Training Team', 'legacy');
});

const change = (who: string, kid: Kid, body: Record<string, unknown>) => w.call(who, 'POST', `/v1/memberships/${kid.membership}/transfer`, body);
const upgradeOf = (kid: Kid) => w.one(`select * from membership_upgrades where membership_id = $1 order by created_at desc limit 1`, [kid.membership]);
const yes = (more: Record<string, unknown> = {}) => ({ agreed: true, ...more });
const ok = (out: { status: number; body: any }) => { assert.equal(out.status, 200, JSON.stringify(out.body)); return out.body; };
const stop = (out: { status: number; body: any }, code: string, message?: string, status = 409) => {
  assert.equal(out.status, status, JSON.stringify(out.body));
  assert.equal(out.body.error.code, code, JSON.stringify(out.body));
  if (message != null) assert.equal(out.body.error.message, message);
};
const PROMO = { name: 'Spring open house', programs: ['adp', 'tiger_leaders'], feeOffCents: 20000, monthsOff: 1, startsOn: null, endsOn: null, active: true };
const add = async (who: string, over: Record<string, unknown> = {}) => ok(await w.call(who, 'POST', '/v1/upgrade-promos', { ...PROMO, ...over })).id as string;
const noMoney = async () => {
  assert.equal(w.charges.length, 0);
  assert.equal(Number((await w.one(`select count(*)::int as n from manual_payments`)).n), 0);
};

test('a promotion in words, and the days it runs', () => {
  assert.equal(promoWords({ programs: ['adp', 'tiger_leaders'], feeOffCents: 20000, monthsOff: 2, startsOn: '2027-03-01', endsOn: '2027-03-31' }),
    '$200.00 off the upgrade fee and the old price for up to 2 more bills, for ADP and Tiger Leaders. From Mar 1, 2027 through Mar 31, 2027.');
  assert.equal(promoWords({ programs: ['legacy'], feeOffCents: 5000, monthsOff: 0, startsOn: null, endsOn: null }), '$50.00 off the upgrade fee, for Legacy. Ongoing, with no end date.');
  assert.equal(promoWords({ programs: ['adp'], feeOffCents: 0, monthsOff: 1, startsOn: null, endsOn: '2027-03-31' }), 'The old price for up to 1 more bill, for ADP. Through Mar 31, 2027.');
  const on = { active: true, startsOn: '2027-03-01', endsOn: '2027-03-31' };
  assert.deepEqual(['2027-02-28', '2027-03-01', '2027-03-31', '2027-04-01'].map(day => promoLive(on, day)), [false, true, true, false]);
  assert.deepEqual(['2027-02-28', '2027-03-15', '2027-04-01'].map(day => promoState(on, day)), ['not_started', 'live', 'ended']);
  assert.equal(promoState({ ...on, active: false }, '2027-03-15'), 'off');
  assert.equal(promoLive({ active: true, startsOn: null, endsOn: null }, '2031-01-01'), true);
  assert.ok((FEATURE_KEYS as readonly string[]).includes('upgrade_promos'));
});

test('with the switch off the upgrade step is as it was, and the promotions page says it is off', async () => {
  const id = await add(owner);
  await flag('upgrade_promos', false);
  const kid = await w.kid({ name: 'Jo', cents: 19900, dueOn: DUE });
  const seen = ok(await change(desk, kid, { toPlanId: adp, preview: true })).upgrade;
  assert.equal('promos' in seen, false);
  assert.equal('promoId' in seen, false);
  assert.deepEqual(seen.promo, { offered: true, whyNot: '', keepOldBills: 0, oldCents: 19900, keptDates: [], firstNewBillOn: DUE });
  assert.equal(seen.fee.maxDiscountCents, 10000);
  // The old price for two more bills is offered with no promotion, as before.
  assert.equal(ok(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { keepOldBills: 2 } })).upgrade.promo.keepOldBills, 2);
  // A promotion nobody was shown is not taken quietly.
  stop(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { promoId: id } }), 'promo_gone', 'That promotion is not running today. Pick again. Nothing was saved.');
  assert.deepEqual(ok(await w.call(owner, 'GET', '/v1/upgrade-promos')), { on: false });
  stop(await w.call(owner, 'POST', '/v1/upgrade-promos', PROMO), 'promos_off', 'Upgrade promotions are not on yet. Nothing was saved.');
  const saved = ok(await change(desk, kid, { toPlanId: adp, upgrade: yes({ keepOldBills: 2, feeDiscountCents: 10000, feeDiscountNote: 'By hand', expectedFeeCents: 24900 }) }));
  assert.equal(saved.upgrade.keepOldBills, 2);
  assert.equal('promo' in saved.upgrade.fee, false);
  const row = await upgradeOf(kid);
  assert.deepEqual([row.promo_id, row.promo_name, row.promo_fee_off_cents, row.promo_months_off], [null, null, null, null]);
});

test('an owner or a person who sets up discounts adds a promotion, and Legacy is the owner\'s', async () => {
  // Nobody else sees the list or changes it.
  for (const who of [manager, desk]) {
    assert.deepEqual(ok(await w.call(who, 'GET', '/v1/upgrade-promos')), { on: true, mayManage: false });
    stop(await w.call(who, 'POST', '/v1/upgrade-promos', PROMO), 'forbidden', 'Only an owner or a person who sets up discounts can change a promotion. Nothing was saved.', 403);
  }
  assert.equal((await w.call('', 'GET', '/v1/upgrade-promos')).status >= 400, true);

  const id = await add(setter, { endsOn: plus(30) });
  const mine = ok(await w.call(setter, 'GET', '/v1/upgrade-promos'));
  assert.deepEqual([mine.mayManage, mine.mayLegacy, mine.today, mine.promos.length], [true, false, TODAY, 1]);
  assert.deepEqual(
    { ...mine.promos[0], updatedAt: null, words: null },
    { id, name: 'Spring open house', programs: ['adp', 'tiger_leaders'], feeOffCents: 20000, monthsOff: 1, startsOn: null, endsOn: plus(30), active: true,
      createdBy: 'setter@example.test', updatedBy: null, updatedAt: null, state: 'live', words: null });
  stop(await w.call(setter, 'POST', '/v1/upgrade-promos', { ...PROMO, programs: ['adp', 'legacy'] }), 'forbidden', 'Only an owner sets up a promotion for Legacy. Nothing was saved.', 403);
  const forLegacy = await add(owner, { name: 'Invitation', programs: ['legacy'], feeOffCents: 5000, monthsOff: 0 });
  stop(await w.call(setter, 'POST', '/v1/upgrade-promos', { ...PROMO, id: forLegacy, programs: ['adp'] }), 'forbidden', undefined, 403);
  assert.equal(ok(await w.call(owner, 'GET', '/v1/upgrade-promos')).mayLegacy, true);

  // A change is a change of the same row, with who did it.
  const again = ok(await w.call(owner, 'POST', '/v1/upgrade-promos', { ...PROMO, id, name: '  Spring   open house 2 ', feeOffCents: 0, monthsOff: 2, startsOn: plus(1), endsOn: plus(9), active: false }));
  const row = again.promos.find((promo: any) => promo.id === id);
  assert.deepEqual([row.name, row.feeOffCents, row.monthsOff, row.startsOn, row.endsOn, row.active, row.state, row.updatedBy, again.promos.length],
    ['Spring open house 2', 0, 2, plus(1), plus(9), false, 'off', 'owner@example.test', 2]);
  const log = await w.rows(`select action, actor_email from audit_log where entity_type = 'upgrade_promo' and entity_id = $1 order by at`, [id]);
  assert.deepEqual(log.map(entry => [entry.action, entry.actor_email]), [['upgrade_promo_added', 'setter@example.test'], ['upgrade_promo_changed', 'owner@example.test']]);

  // What is refused, in plain words.
  const bad = async (over: Record<string, unknown>, code: string, message: string, status = 400) => stop(await w.call(owner, 'POST', '/v1/upgrade-promos', { ...PROMO, ...over }), code, message, status);
  await bad({ name: ' ' }, 'bad_promo', 'Give the promotion a name of 80 letters or fewer. Nothing was saved.');
  await bad({ programs: [] }, 'bad_promo', 'Pick the programs: ADP, Tiger Leaders or Legacy. Nothing was saved.');
  await bad({ programs: ['standard'] }, 'bad_promo', 'Pick the programs: ADP, Tiger Leaders or Legacy. Nothing was saved.');
  await bad({ feeOffCents: -1 }, 'bad_amount', 'Enter the money off the fee as dollars and cents. Nothing was saved.');
  await bad({ feeOffCents: 34901 }, 'bad_amount', 'The money off cannot be more than the fee, which is $349.00. Nothing was saved.');
  await bad({ programs: ['legacy'], monthsOff: 0, feeOffCents: 20001 }, 'bad_amount', 'The money off cannot be more than the fee, which is $200.00. Nothing was saved.');
  await bad({ monthsOff: 3 }, 'bad_promo', 'The old price can be kept for 0, 1 or 2 bills. Nothing was saved.');
  await bad({ programs: ['legacy'], feeOffCents: 5000, monthsOff: 1 }, 'bad_promo', 'The old price for more bills is for ADP and Tiger Leaders. Legacy has no such promotion. Nothing was saved.');
  await bad({ feeOffCents: 0, monthsOff: 0 }, 'bad_promo', 'A promotion takes money off the fee, keeps the old price for 1 or 2 bills, or both. Nothing was saved.');
  await bad({ startsOn: '2027-02-30' }, 'bad_date', 'The start date is not a real day. Nothing was saved.');
  await bad({ startsOn: plus(5), endsOn: plus(4) }, 'bad_date', 'The end date is before the start date. Nothing was saved.');
  await bad({ active: 'yes' }, 'bad_promo', 'Say whether the promotion is on or off. Nothing was saved.');
  await bad({ id: '00000000-0000-4000-8000-000000000001' }, 'not_found', 'That promotion was not found. Nothing was saved.', 404);
  assert.equal(Number((await w.one(`select count(*)::int as n from upgrade_promos`)).n), 2);
});

test('staff pick a live promotion by its id, the server reads the amounts, and the upgrade keeps them as they were', async () => {
  const id = await add(owner);
  await add(owner, { name: 'Ended', endsOn: plus(-1) });
  await add(owner, { name: 'Not yet', startsOn: plus(1) });
  await add(owner, { name: 'Turned off', active: false });
  await add(owner, { name: 'Only Legacy', programs: ['legacy'], feeOffCents: 5000, monthsOff: 0 });
  const lastDay = await add(owner, { name: 'Last day', feeOffCents: 5000, monthsOff: 0, startsOn: TODAY, endsOn: TODAY });
  const kid = await w.kid({ name: 'Jo', cents: 19900, cadence: 'every_4_weeks', dueOn: DUE });

  const plain = ok(await change(desk, kid, { toPlanId: adp, preview: true })).upgrade;
  assert.deepEqual(plain.promos.map((promo: any) => [promo.id, promo.name, promo.feeOffCents, promo.monthsOff]), [[lastDay, 'Last day', 5000, 0], [id, 'Spring open house', 20000, 1]]);
  assert.equal(plain.promos[1].words, '$200.00 off the upgrade fee and the old price for up to 1 more bill, for ADP. Ongoing, with no end date.');
  assert.equal(plain.promoId, null);
  // With no promotion picked the old price for more bills is not offered, and by hand staff still stop at $100.00.
  assert.deepEqual([plain.promo.offered, plain.promo.whyNot, plain.promo.mostKeep, plain.fee.maxDiscountCents], [false, 'no_promo', 0, 10000]);
  stop(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { keepOldBills: 1 } }), 'promo_not_allowed', 'The old price for more bills is given only with a promotion that has it. Pick that promotion first.');
  stop(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { feeDiscountCents: 10001, feeDiscountNote: 'Spring' } }), 'discount_too_big');
  assert.equal(ok(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { feeDiscountCents: 10000, feeDiscountNote: 'By hand' } })).upgrade.fee.dueCents, 24900);

  // The front desk takes the owner's $200.00 at its amount. What the page says about money is not read.
  const seen = ok(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { promoId: id, keepOldBills: 1 } })).upgrade;
  assert.deepEqual([seen.promoId, seen.fee.listCents, seen.fee.discountCents, seen.fee.dueCents, seen.fee.discountNote], [id, 34900, 20000, 14900, 'Spring open house']);
  assert.deepEqual([seen.promo.offered, seen.promo.mostKeep, seen.promo.keepOldBills, seen.promo.keptDates], [true, 1, 1, [DUE]]);
  stop(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { promoId: id, keepOldBills: 2 } }), 'promo_not_allowed', 'This promotion keeps the old price for 1 bill at most.');
  stop(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { promoId: lastDay, keepOldBills: 1 } }), 'promo_not_allowed', 'This promotion does not keep the old price for any bill.');
  stop(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { promoId: id, feeDiscountCents: 5000, feeDiscountNote: 'More' } }), 'promo_or_hand', 'Pick a promotion or type the money off, not both. Nothing was saved.');
  stop(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { promoId: 'spring' } }), 'bad_request', 'That promotion was not found. Pick again.', 400);
  for (const name of ['Ended', 'Not yet', 'Turned off', 'Only Legacy']) {
    const other = (await w.one(`select id::text as id from upgrade_promos where name = $1`, [name])).id;
    stop(await change(desk, kid, { toPlanId: adp, preview: true, upgrade: { promoId: other } }), 'promo_gone', 'That promotion is not running today. Pick again. Nothing was saved.');
  }

  // The owner turns it off after the desk looked. The save reads it again and stops.
  await w.pool.query(`update upgrade_promos set active = false where id = $1`, [id]);
  stop(await change(desk, kid, { toPlanId: adp, upgrade: yes({ promoId: id, keepOldBills: 1, expectedFeeCents: 14900 }) }), 'promo_gone');
  assert.equal(await upgradeOf(kid), undefined);
  // The owner makes it smaller after the desk looked. The amounts changed, so nothing is saved.
  await w.pool.query(`update upgrade_promos set active = true, fee_off_cents = 15000 where id = $1`, [id]);
  stop(await change(desk, kid, { toPlanId: adp, upgrade: yes({ promoId: id, keepOldBills: 1, expectedFeeCents: 14900 }) }), 'changed');
  assert.equal(await upgradeOf(kid), undefined);
  await w.pool.query(`update upgrade_promos set fee_off_cents = 20000 where id = $1`, [id]);

  const saved = ok(await change(desk, kid, { toPlanId: adp, upgrade: yes({ promoId: id, keepOldBills: 1, expectedFeeCents: 14900 }) }));
  assert.equal(saved.charged, false);
  assert.deepEqual(saved.upgrade.fee, {
    listCents: 34900, discountCents: 20000, dueCents: 14900, discountNote: 'Spring open house',
    promo: { id, name: 'Spring open house', feeOffCents: 20000, monthsOff: 1 }, canChangeDiscount: true,
  });
  assert.equal(saved.upgrade.keepOldBills, 1);
  const row = await upgradeOf(kid);
  assert.deepEqual([row.fee_list_cents, row.fee_discount_cents, row.fee_discount_note, row.fee_discount_by, row.keep_old_bills, row.promo_id, row.promo_name, row.promo_fee_off_cents, row.promo_months_off],
    [34900, 20000, 'Spring open house', 'front_desk@example.test', 1, id, 'Spring open house', 20000, 1]);
  assert.deepEqual((await w.one(`select amount_cents, state from membership_upgrade_dues where upgrade_id = $1 and kind = 'fee'`, [row.id])), { amount_cents: 14900, state: 'due' });
  const audit = (await w.one(`select detail from audit_log where action = 'membership_upgrade_saved' and entity_id = $1`, [kid.membership])).detail;
  assert.deepEqual(audit.promo, { id, name: 'Spring open house', feeOffCents: 20000, monthsOff: 1 });

  // The owner renames it, changes it and ends it. The upgrade that was saved says what it said.
  ok(await w.call(owner, 'POST', '/v1/upgrade-promos', { ...PROMO, id, name: 'Summer', feeOffCents: 1000, monthsOff: 0, endsOn: plus(-1), startsOn: plus(-9) }));
  const later = await upgradeOf(kid);
  assert.deepEqual([later.fee_discount_cents, later.fee_discount_note, later.promo_name, later.promo_fee_off_cents, later.promo_months_off], [20000, 'Spring open house', 'Spring open house', 20000, 1]);
  const profile = ok(await w.call(manager, 'GET', `/v1/desk/members/${kid.member}`));
  assert.deepEqual(profile.upgradeFlow.upgrades[0].fee.promo, { id, name: 'Spring open house', feeOffCents: 20000, monthsOff: 1 });
  await noMoney();
});

test('a promotion is used only on the programs it names, and never takes off more than the fee', async () => {
  const both = await add(owner, { name: 'Everybody', programs: ['adp', 'tiger_leaders', 'legacy'], feeOffCents: 34900, monthsOff: 2 });
  const kid = await w.kid({ name: 'Jo', cents: 19900, dueOn: DUE });
  const four = await w.kid({ name: 'Sam', cents: 19900, cadence: 'every_4_weeks', dueOn: DUE });

  const tl = ok(await change(desk, kid, { toPlanId: tigers, preview: true, upgrade: { promoId: both, keepOldBills: 2 } })).upgrade;
  assert.deepEqual([tl.fee.discountCents, tl.fee.dueCents, tl.promo.mostKeep, tl.promo.keepOldBills], [34900, 0, 2, 2]);

  // Legacy: the fee is $200.00, so that is the most it takes off, and no bill keeps the old price.
  const seen = ok(await change(manager, four, { toPlanId: legacy, preview: true })).upgrade;
  assert.deepEqual(seen.promos.map((promo: any) => [promo.id, promo.feeOffCents, promo.monthsOff]), [[both, 20000, 0]]);
  assert.equal(seen.promos[0].words, '$200.00 off the upgrade fee, for Legacy. Ongoing, with no end date.');
  // A lead still takes nothing off the Legacy fee by hand, and applies the promotion the owner made.
  stop(await change(manager, four, { toPlanId: legacy, preview: true, upgrade: { feeDiscountCents: 5000, feeDiscountNote: 'Spring' } }), 'discount_too_big', 'Only an owner can take money off this fee.');
  stop(await change(manager, four, { toPlanId: legacy, preview: true, upgrade: { promoId: both, keepOldBills: 1 } }), 'promo_not_allowed', 'The tuition promotion is for a new ADP or Tiger Leaders upgrade.');
  const saved = ok(await change(manager, four, { toPlanId: legacy, upgrade: yes({ promoId: both, expectedFeeCents: 0 }) }));
  assert.deepEqual([saved.upgrade.fee.discountCents, saved.upgrade.fee.dueCents, saved.upgrade.fee.promo.feeOffCents, saved.upgrade.fee.promo.monthsOff], [20000, 0, 20000, 0]);
  const row = await upgradeOf(four);
  assert.deepEqual([row.kind, row.fee_discount_cents, row.promo_name, row.promo_fee_off_cents, row.promo_months_off, row.created_by], ['legacy', 20000, 'Everybody', 20000, 0, 'school_lead@example.test']);
  await noMoney();
});

test('282 runs twice, its undo is guarded, and the code runs on a database from before 282', async () => {
  const allowed = async () => String((await w.one(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'crm_feature_flags_key_check'`)).def);
  const before = await allowed();
  await w.pool.query(up282);
  await w.pool.query(up282);
  assert.equal(await allowed(), before, 'a second run leaves the key check as it was');
  for (const key of FEATURE_KEYS) assert.ok(before.includes(`'${key}'`), key);
  assert.equal((await w.one(`select relrowsecurity from pg_class where relname = 'upgrade_promos' and relnamespace = 'public'::regnamespace`)).relrowsecurity, true);
  // An owner's choice is not turned back by a second run, and what was set up stays.
  const id = await add(owner);
  await w.pool.query(up282);
  assert.equal((await w.one(`select enabled from crm_feature_flags where key = 'upgrade_promos'`)).enabled, true);
  assert.equal(Number((await w.one(`select count(*)::int as n from upgrade_promos`)).n), 1);
  // The checks hold.
  await assert.rejects(w.pool.query(`insert into upgrade_promos (name, programs, fee_off_cents, created_by) values ('x', array['standard'], 100, 'test@example.test')`), /check/);
  await assert.rejects(w.pool.query(`insert into upgrade_promos (name, programs, months_off, created_by) values ('x', array['adp'], 3, 'test@example.test')`), /check/);
  await assert.rejects(w.pool.query(`insert into upgrade_promos (name, programs, created_by) values ('x', array['adp'], 'test@example.test')`), /upgrade_promos_gives_chk/);
  await assert.rejects(w.pool.query(`insert into upgrade_promos (name, programs, fee_off_cents, starts_on, ends_on, created_by) values ('x', array['adp'], 100, '2027-03-02', '2027-03-01', 'test@example.test')`), /upgrade_promos_days_chk/);

  // The undo stops while the switch is on, and while an upgrade says which promotion it had.
  await assert.rejects(w.pool.query(undo282), /STOP: keep 282\. The upgrade_promos switch is on\. Turn it off first\./);
  const kid = await w.kid({ name: 'Jo', cents: 19900, dueOn: DUE });
  ok(await change(desk, kid, { toPlanId: adp, upgrade: yes({ promoId: id, expectedFeeCents: 14900 }) }));
  await flag('upgrade_promos', false);
  await assert.rejects(w.pool.query(undo282), /STOP: keep 282\. An upgrade was saved with a promotion\./);
  assert.equal(Number((await w.one(`select count(*)::int as n from upgrade_promos`)).n), 1);
  await w.pool.query('truncate membership_transfers, membership_upgrades cascade');

  try {
    await w.pool.query(undo282);
    await w.pool.query(undo282);
    assert.equal((await w.one(`select to_regclass('public.upgrade_promos') as t`)).t, null);
    assert.equal(await w.one(`select 1 as here from crm_feature_flags where key = 'upgrade_promos'`), undefined);
    assert.equal(await allowed(), before, 'the key check stays wide');
    assert.equal((await w.rows(`select 1 from information_schema.columns where table_name = 'membership_upgrades' and column_name like 'promo\\_%'`)).length, 0);

    // A database from before 282: the page says off, and an upgrade saves as it always did.
    assert.deepEqual(ok(await w.call(owner, 'GET', '/v1/upgrade-promos')), { on: false });
    stop(await w.call(owner, 'POST', '/v1/upgrade-promos', PROMO), 'promos_off');
    const other = await w.kid({ name: 'Sam', cents: 19900, dueOn: DUE });
    const seen = ok(await change(desk, other, { toPlanId: adp, preview: true })).upgrade;
    assert.equal('promos' in seen, false);
    assert.deepEqual(seen.promo, { offered: true, whyNot: '', keepOldBills: 0, oldCents: 19900, keptDates: [], firstNewBillOn: DUE });
    const saved = ok(await change(desk, other, { toPlanId: adp, upgrade: yes({ keepOldBills: 2, feeDiscountCents: 5000, feeDiscountNote: 'By hand', expectedFeeCents: 29900 }) }));
    assert.deepEqual([saved.upgrade.keepOldBills, saved.upgrade.fee.dueCents], [2, 29900]);
    ok(await w.call(manager, 'GET', `/v1/desk/members/${other.member}`));
    // The table is there and the switch row is not (the SQL half run): still off.
    await w.pool.query(`create table upgrade_promos (id uuid primary key)`);
    assert.deepEqual(ok(await w.call(owner, 'GET', '/v1/upgrade-promos')), { on: false });
    await w.pool.query(`drop table upgrade_promos`);
  } finally {
    await w.pool.query(up282);
  }
  assert.equal((await w.one(`select enabled from crm_feature_flags where key = 'upgrade_promos'`)).enabled, false);
});
