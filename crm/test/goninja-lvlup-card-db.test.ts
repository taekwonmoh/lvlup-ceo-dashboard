/**
 * Go Ninja bills charged to a card the family saved at an LVLUP school. A real database, a fake card
 * network, and invented families. Each test looks at which account was charged.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listFailedPayments } from '../src/failed-payments.ts';
import { handleBillingActions } from '../src/billing-actions.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { chargeLine, startRun } from '../src/daily-recurring-billing.ts';
import { chicagoToday } from '../src/dates.ts';
import { cardRulePreview } from '../src/goninja-card-desk.ts';
import { ENV, gymdeskFile, makeWorld, type Kid, type KidInput, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_goninja_card_test'); });
after(async () => { await w.pool.end(); });

const DUE = '2027-01-05';
const NINJA: Record<string, string> = { goninjaW: 'goninja_waunakee', goninjaV: 'goninja_verona' };
const rule = (on: boolean) => w.pool.query('update recurring_billing_config set goninja_uses_lvlup_card = $1', [on]);
const set = (account: string, sql: string, ...values: unknown[]) => w.pool.query(`update merchant_accounts set ${sql} where location_id = $1`, [account, ...values]);

beforeEach(async () => {
  await w.reset();
  for (const [school, account] of Object.entries(NINJA)) {
    await set(account, `tuition_billing_on = true, billing_start_on = '2027-01-01'`);
    await w.pool.query(`insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind, imported_at)
      values ($1, 'gd-other', $2, '2027-01-01', 4200, 'void', 'tuition', '2027-01-01 18:00')`, [school, 'other-' + school]);
    await gymdeskFile(w.pool, school, '2027-01-01 18:00');
  }
  await rule(true);
});

let cards = 0;
/** A saved card. Its number says which one was charged. */
const card = async (family: string, account: string, over: { expYear?: number } = {}) => {
  const profile = String(85000000 + (cards += 1));
  await w.card(family, account, profile, over);
  return profile;
};
const ninja = (over: KidInput = {}) => w.kid({ location: 'goninjaW', card: false, dueOn: DUE, cents: 11900, planName: 'After School', ...over });
const sent = () => w.charges.map(charge => [charge.merchant, charge.profile, charge.cents]);
const state = async (kid: Kid, dueOn = DUE) => { const item = await w.item(kid, dueOn); return item && [item.status, item.reason, item.merchant_location_id]; };
const ledger = (kid: Kid) => w.rows(`select location_id, merchant_location_id, amount_cents, fee_cents, method_label, entry_type from manual_payments where family_id = $1 order by recorded_at, line_no`, [kid.family]);
const owner = () => w.login();
const staffOf = (...schools: string[]) => w.login({ role: 'staff', email: 'lead@example.test', locationIds: schools, canFinance: true, platformRole: 'school_lead' });
const last4 = (profile: string) => profile.slice(-4);
const preview = async (kid: Kid, day = DUE) => (await w.call(owner(), 'GET', `/v1/admin/billing/preview?on=${day}`)).body.lines.find((line: any) => line.scheduleId === kid.schedule);
const actor = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as any;
/** With the pretend clock and card network. Answers 200 or the refusal, like the route. */
const chargeNow = async (kid: Kid, over: Record<string, unknown> = {}) => handleBillingActions({
  method: 'POST', parts: ['v1', 'admin', 'billing', 'schedules', kid.schedule, 'decide'], search: new URLSearchParams(), actor, pool: w.pool as any, env: ENV as any, deps: w.deps(),
  body: { action: 'charge_now', confirm: true, dueOn: DUE, expectedCents: 11900, ...over },
}).catch((err: any) => ({ status: err.status, body: { error: { code: err.code, message: err.message } } })) as Promise<{ status: number; body: any }>;

test('a Go Ninja bill with no card there is charged on the LVLUP account, and stays Go Ninja income', async () => {
  await set('goninja_waunakee', 'pass_through = true, card_fee_bps = 100');
  await set('waunakee', 'pass_through = true, card_fee_bps = 900');
  const kid = await ninja();
  const profile = await card(kid.family, 'waunakee');
  await w.at(DUE).run();
  // The 1% fee is Go Ninja's.
  assert.deepEqual(sent(), [['waunakee', profile, 12019]]);
  assert.deepEqual(await state(kid), ['charged', null, 'waunakee']);
  assert.deepEqual(await ledger(kid), [{ location_id: 'goninjaW', merchant_location_id: 'waunakee', amount_cents: 11900, fee_cents: 119, method_label: `Visa ending ${last4(profile)}, saved at LVLUP Waunakee`, entry_type: 'payment' }]);
  assert.equal(await w.nextBill(kid), '2027-02-05');
  await w.run();
  assert.equal(w.charges.length, 1);
});

test('off, nothing changes: the bill waits for a card at Go Ninja', async () => {
  await rule(false);
  const kid = await ninja();
  await card(kid.family, 'waunakee');
  const line = await w.at(DUE) && await preview(kid);
  assert.deepEqual([line.action, line.reason, line.noMethod], ['no_method', 'no_saved_method', 'no_saved_method']);
  await w.run();
  assert.deepEqual([sent(), await state(kid)], [[], undefined]);
});

test('their own card at Go Ninja comes first, also when it is not the default, and an expired one does not count', async () => {
  const own = await ninja(), old = await ninja(), two = await ninja();
  const mine = await card(own.family, 'goninja_waunakee');
  await card(own.family, 'waunakee');
  await card(old.family, 'goninja_waunakee', { expYear: 2020 });
  const lvlup = await card(old.family, 'waunakee');
  // Two at Go Ninja and no default: staff choose there, nothing moves to LVLUP.
  await card(two.family, 'goninja_waunakee'); await card(two.family, 'goninja_waunakee'); await card(two.family, 'waunakee');
  await w.pool.query('update payment_profiles set is_default = false where family_id = $1', [two.family]);
  await w.at(DUE).run();
  assert.deepEqual(sent().sort(), [['goninja_waunakee', mine, 11900], ['waunakee', lvlup, 11900]].sort());
  assert.equal((await preview(two)).noMethod, 'no_default_method');
});

test('never the other way round, never another family, never a removed or expired card', async () => {
  const lvlup = await w.kid({ card: false, dueOn: DUE });
  await card(lvlup.family, 'goninja_waunakee');
  const other = await w.kid({ dueOn: '2027-02-20' });
  const alone = await ninja();
  const gone = await ninja(), old = await ninja();
  const removed = await card(gone.family, 'waunakee');
  await w.pool.query(`update payment_profiles set link_status = 'removed' where payment_profile_id = $1`, [removed]);
  await card(old.family, 'waunakee', { expYear: 2020 });
  await w.at(DUE).run();
  assert.deepEqual(sent(), []);
  // A link made for that family counts as theirs.
  await w.kid({ family: alone.family, card: false, dueOn: '2027-02-20' });
  await w.pool.query(`insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id, is_default) select id, $1, 'waunakee', 'waunakee', true from payment_profiles where payment_profile_id = $2`, [alone.family, other.profile]);
  await w.run();
  assert.deepEqual(sent(), [['waunakee', other.profile, 11900]]);
});

test('two LVLUP accounts: the same town, then the one school they go to, then staff choose', async () => {
  const town = await ninja({ location: 'goninjaV' }), goes = await ninja(), ask = await ninja();
  await card(town.family, 'waunakee');
  const verona = await card(town.family, 'verona');
  const eastmad = await card(goes.family, 'eastmad');
  await card(goes.family, 'deforest');
  await w.pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'eastmad', 'Sib', 'Sample', 'active'), ($1, 'deforest', 'Old', 'Sample', 'cancelled')`, [goes.family]);
  await card(ask.family, 'eastmad');
  const picked = await card(ask.family, 'deforest');
  await w.at(DUE).run();
  assert.deepEqual(sent().sort(), [['eastmad', eastmad, 11900], ['verona', verona, 11900]].sort());
  assert.equal((await preview(ask)).noMethod, 'choose_lvlup_card');
  const refused = await chargeNow(ask);
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'choose_lvlup_card']);

  // Staff who do not see those schools are not shown the cards.
  const path = '/v1/admin/billing/goninja-card/choice';
  assert.equal((await w.call(staffOf('goninjaW'), 'GET', `${path}?scheduleId=${ask.schedule}`)).status, 403);
  assert.equal((await w.call(staffOf('goninjaW'), 'POST', path, { scheduleId: ask.schedule, profileId: 'x' })).status, 403);
  const listed = await w.call(owner(), 'GET', `${path}?scheduleId=${ask.schedule}`);
  assert.deepEqual(listed.body.methods.map((method: any) => method.label).sort(), [`Visa ending ${last4(picked)}, saved at LVLUP DeForest`, `Visa ending ${last4(String(Number(picked) - 1))}, saved at LVLUP East Madison`].sort());
  const refusedText = (await w.call(staffOf('goninjaW'), 'GET', `${path}?scheduleId=${ask.schedule}`)).body.error.message;
  assert.match(refusedText, /Ask an owner to choose\.$/);
  const other = listed.body.methods.find((method: any) => /DeForest/.test(method.label));
  const mine = (await w.one('select id from payment_profiles where payment_profile_id = $1', [verona])).id;
  assert.equal((await w.call(owner(), 'POST', path, { scheduleId: ask.schedule, profileId: mine })).status, 404);
  assert.equal((await w.call(owner(), 'POST', path, { scheduleId: ask.schedule, profileId: other.id })).status, 200);
  assert.equal((await w.one(`select count(*)::int as n from audit_log where action = 'goninja_card_chosen'`)).n, 1);
  await w.run();
  assert.deepEqual(sent().at(-1), ['deforest', picked, 11900]);
});

test('a decline stays where it was tried: the retry uses the same account, and no other one is tried', async () => {
  const kid = await ninja();
  const profile = await card(kid.family, 'waunakee');
  await card(kid.family, 'verona');
  w.answers.set(profile, ['decline', 'decline']);
  await w.at(DUE).run();
  assert.deepEqual(await state(kid), ['declined', 'This transaction has been declined.', 'waunakee']);
  await w.through('2027-01-06', '2027-01-08');
  assert.deepEqual(sent(), [['waunakee', profile, 11900], ['waunakee', profile, 11900]]);
  // That card is taken off. The other LVLUP account is not used by itself.
  await w.pool.query(`update payment_profiles set link_status = 'removed' where payment_profile_id = $1`, [profile]);
  await w.through('2027-01-09', '2027-01-20');
  assert.equal(w.charges.length, 2);
});

test('declined on their own Go Ninja card, which then expires: it does not move to LVLUP by itself', async () => {
  const kid = await ninja();
  const own = await card(kid.family, 'goninja_waunakee');
  await card(kid.family, 'waunakee');
  w.answers.set(own, ['decline']);
  await w.at(DUE).run();
  await w.pool.query(`update payment_profiles set exp_year = 2020 where payment_profile_id = $1`, [own]);
  await w.through('2027-01-06', '2027-01-20');
  assert.deepEqual(sent(), [['goninja_waunakee', own, 11900]]);
});

test('declined at LVLUP, then the family saves a card at Go Ninja: that one is used', async () => {
  const kid = await ninja();
  w.answers.set(await card(kid.family, 'waunakee'), ['decline']);
  await w.at(DUE).run();
  const own = await card(kid.family, 'goninja_waunakee');
  await w.through('2027-01-06', '2027-01-08');
  assert.deepEqual(sent().at(-1), ['goninja_waunakee', own, 11900]);
  assert.deepEqual(await state(kid), ['charged', null, 'goninja_waunakee']);
});

test('no clear answer, and held for review: nothing is tried again, and staff are told which account to look in', async () => {
  const lost = await ninja(), held = await ninja();
  const first = await card(lost.family, 'waunakee');
  const second = await card(held.family, 'waunakee');
  w.answers.set(first, ['drop']); w.answers.set(second, ['held']);
  await w.at(DUE).run();
  await w.through('2027-01-06', '2027-01-12');
  assert.deepEqual(sent().map(row => row[1]).sort(), [first, second].sort());
  const { items } = (await w.call(owner(), 'GET', '/v1/admin/billing/attention')).body;
  const row = items.find((item: any) => item.familyId === lost.family);
  assert.match(row.reasonText, /Authorize\.net account of LVLUP Waunakee/);
  // "It went through" saves the account it was sent to.
  await w.pool.query(`update recurring_billing_items set updated_at = now() - interval '1 hour'`);
  const answer = await w.call(owner(), 'POST', `/v1/admin/billing/items/${row.id}/resolve`, { action: 'went_through', transactionId: '60000000001' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual((await ledger(lost)).map(line => [line.location_id, line.merchant_location_id]), [['goninjaW', 'waunakee']]);
});

test('Go Ninja decides if it is charged: its switch, first day, and pause', async () => {
  const kid = await ninja();
  await card(kid.family, 'waunakee');
  w.at(DUE);
  await set('goninja_waunakee', 'tuition_billing_on = false');
  await w.run();
  await set('goninja_waunakee', `tuition_billing_on = true, billing_paused = true`);
  await w.run();
  await set('goninja_waunakee', `billing_paused = false, billing_start_on = '2027-01-20'`);
  await w.run();
  assert.deepEqual(sent(), []);
  // LVLUP's own tuition switch is about LVLUP's own bills.
  await set('goninja_waunakee', `billing_start_on = '2027-01-01'`);
  await set('waunakee', 'tuition_billing_on = false, billing_start_on = null');
  await w.run();
  assert.equal(w.charges.length, 1);
});

test('the LVLUP account has to be ready too: not paused, live, and with its own login', async () => {
  const kid = await ninja();
  await card(kid.family, 'waunakee');
  w.at(DUE);
  await set('waunakee', 'billing_paused = true');
  assert.equal((await preview(kid)).blockedBy, 'lvlup_account_paused');
  await w.run();
  assert.equal((await chargeNow(kid)).body.error.code, 'lvlup_account_paused');
  await set('waunakee', `billing_paused = false, environment = 'sandbox'`);
  await w.run();
  await set('waunakee', `environment = 'live'`);
  await w.run({}, {}, { AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: ENV.AUTHORIZENET_API_LOGIN_ID__GONINJA_WAUNAKEE });
  assert.deepEqual(sent(), []);
  await w.run();
  assert.equal(w.charges.length, 1);
});

test('it has to fit in the daily limit of both schools, and counts in both', async () => {
  const kid = await ninja();
  await card(kid.family, 'waunakee');
  w.at(DUE);
  await set('goninja_waunakee', 'billing_day_cap_cents = 11000');
  await w.run();
  await set('goninja_waunakee', 'billing_day_cap_cents = null');
  await set('waunakee', 'billing_day_cap_cents = 11000');
  assert.match((await preview(kid)).reasonText, /LVLUP Waunakee/);
  await w.run();
  assert.deepEqual(sent(), []);
  // $119 of the $200 is used, so an LVLUP bill of $100 waits for the next day.
  await set('waunakee', 'billing_day_cap_cents = 20000');
  await w.run();
  const lvlup = await w.kid({ dueOn: DUE });
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.cents), [11900]);
  await w.at('2027-01-06').run();
  assert.deepEqual(sent().at(-1), ['waunakee', lvlup.profile, 10000]);
});

test('the limit is looked at again when the bill is taken, so two runs at once never pass it', async () => {
  await set('waunakee', 'billing_day_cap_cents = 20000');
  const theirs = await ninja();
  await card(theirs.family, 'waunakee');
  const lvlup = await w.kid({ dueOn: DUE });
  // The Go Ninja run planned while there was room. Then the LVLUP run took it.
  const { lines, config } = await planBillingRun(w.pool, { on: DUE, locationIds: ['goninjaW'], env: ENV as any });
  await w.at(DUE).run({ locationIds: ['waunakee'] });
  assert.deepEqual(sent(), [['waunakee', lvlup.profile, 10000]]);
  const runId = await startRun(w.pool as any, { on: DUE, mode: 'live', triggeredBy: 'manual', actorEmail: null, locationIds: ['goninjaW'] });
  const left = await chargeLine({ pool: w.pool as any, env: ENV as any, deps: w.deps(), runId, on: DUE, now: new Date(DUE + 'T12:00:00Z'), config }, lines.find(line => line.scheduleId === theirs.schedule)!);
  assert.deepEqual([left.status, left.reason, w.charges.length], ['leftover', 'over_day_cap', 1]);
  assert.equal(await w.nextBill(theirs), DUE, 'it waits for the next morning');

  // Really at once, with room for three of the eight.
  for (let round = 0; round < 3; round += 1) {
    w.charges.length = 0;
    const day = `2027-01-1${round}`;
    await w.pool.query(`update imported_billing_schedules set schedule_status = 'paused'`);
    await set('waunakee', 'billing_day_cap_cents = 35000');
    for (let i = 0; i < 4; i += 1) {
      await w.kid({ dueOn: day });
      await card((await ninja({ dueOn: day, cents: 10000 })).family, 'waunakee');
    }
    w.at(day);
    await Promise.all([w.run({ locationIds: ['waunakee'] }), w.run({ locationIds: ['goninjaW'] })]);
    assert.ok(w.charges.reduce((sum, charge) => sum + charge.cents, 0) <= 35000, JSON.stringify(sent()));
  }
});

test('Charge now by an owner still goes past a full daily limit', async () => {
  await set('waunakee', 'billing_day_cap_cents = 5000');
  const kid = await ninja();
  const profile = await card(kid.family, 'waunakee');
  w.at(DUE);
  await w.run();
  assert.deepEqual(sent(), []);
  assert.equal((await chargeNow(kid, { expectedMethod: `Visa ending ${last4(profile)}, saved at LVLUP Waunakee` })).status, 200);
  assert.deepEqual(sent(), [['waunakee', profile, 11900]]);
});

const CHOICE = '/v1/admin/billing/goninja-card/choice';
const choicesOf = async (kid: Kid) => (await w.call(owner(), 'GET', `${CHOICE}?scheduleId=${kid.schedule}`)).body as { chosenId: string | null; methods: Array<{ id: string; label: string }> };
const choose = async (kid: Kid, profile: string) => {
  const id = (await choicesOf(kid)).methods.find(method => method.label.includes(last4(profile)))!.id;
  const done = await w.call(owner(), 'POST', CHOICE, { scheduleId: kid.schedule, profileId: id });
  assert.equal(done.status, 200, JSON.stringify(done.body));
};
const makeDefault = async (profile: string) => {
  await w.pool.query(`update payment_profiles set is_default = payment_profile_id = $1 where (family_id, location_id) = (select family_id, location_id from payment_profiles where payment_profile_id = $1)`, [profile]);
};

test('staff choose the school, and the family\'s own default there is charged, also after they change it', async () => {
  const kid = await ninja(), again = await ninja();
  const old = await card(kid.family, 'eastmad'), declined = await card(again.family, 'eastmad');
  await card(kid.family, 'deforest'); await card(again.family, 'deforest');
  await choose(kid, old); await choose(again, declined);
  const fresh = await card(kid.family, 'eastmad');
  await makeDefault(fresh);
  w.answers.set(declined, ['decline']);
  await w.at(DUE).run();
  assert.deepEqual(sent().sort(), [['eastmad', fresh, 11900], ['eastmad', declined, 11900]].sort());
  // The retry too: same school, the card the family made its default since.
  const newer = await card(again.family, 'eastmad');
  await makeDefault(newer);
  await w.through('2027-01-06', '2027-01-08');
  assert.deepEqual(sent().at(-1), ['eastmad', newer, 11900]);
});

test('with no default there, the very card staff chose is charged, and a choice can be changed', async () => {
  const kid = await ninja();
  const one = await card(kid.family, 'eastmad'), two = await card(kid.family, 'eastmad'), far = await card(kid.family, 'deforest');
  await w.pool.query('update payment_profiles set is_default = false where family_id = $1 and location_id = $2', [kid.family, 'eastmad']);
  assert.equal((await choicesOf(kid)).methods.length, 3);
  await choose(kid, one);
  await choose(kid, two);
  await w.at(DUE).run();
  assert.deepEqual(sent(), [['eastmad', two, 11900]]);
  // Once there is a default, only that one is offered for that school.
  await makeDefault(one);
  const now = await choicesOf(kid);
  assert.deepEqual(now.methods.map(method => method.label.match(/\d{4}/)![0]).sort(), [last4(one), last4(far)].sort());
  assert.equal(now.chosenId, now.methods.find(method => method.label.includes(last4(one)))!.id);
  await choose(kid, far);
  await w.through('2027-01-06', '2027-02-05');
  assert.deepEqual(sent().at(-1), ['deforest', far, 11900]);
});

test('an expired default at LVLUP with another good card there: staff choose, no other school is charged, and the family stays on the lists', async () => {
  const kid = await ninja();
  const expired = await card(kid.family, 'waunakee', { expYear: 2020 }), good = await card(kid.family, 'waunakee');
  await makeDefault(expired);
  const lists = async () => {
    const checks = (await w.call(owner(), 'GET', '/v1/admin/billing/preflight')).body.checks;
    const noCard = checks.find((check: any) => check.id === 'no_saved_method').rows.find((row: any) => row.familyId === kid.family);
    const filtered = (await w.call(owner(), 'GET', `/v1/members?cardExpired=true&asOf=${DUE}`)).body.members.some((row: any) => row.id === kid.member);
    const roster = (await w.call(owner(), 'GET', '/v1/members')).body.members.find((row: any) => row.id === kid.member).cardExpired;
    return [noCard?.detail ?? null, filtered, roster];
  };
  await rule(false);
  assert.deepEqual(await lists(), ['None is saved.', true, true]);
  await rule(true);
  const [detail, ...listed] = await lists();
  assert.match(String(detail), /LVLUP.*An owner has to choose/);
  assert.deepEqual(listed, [true, true]);
  await card(kid.family, 'deforest');
  await w.at(DUE).run();
  assert.deepEqual(sent(), []);
  assert.equal((await preview(kid)).noMethod, 'choose_lvlup_card');
  await choose(kid, good);
  assert.deepEqual(await lists(), [null, false, false]);
  await w.run();
  assert.deepEqual(sent(), [['waunakee', good, 11900]]);
});

test('the card an owner chose expired or was removed: no other LVLUP school is charged, also not the one in the same town, and the owner is asked', async () => {
  const old = await ninja({ cadence: 'weekly' }), gone = await ninja({ cadence: 'weekly' }), none = await ninja({ cadence: 'weekly' });
  const chosen = new Map<Kid, string>(), town = new Map<Kid, string>();
  for (const kid of [old, gone]) {
    town.set(kid, await card(kid.family, 'waunakee'));
    chosen.set(kid, await card(kid.family, 'eastmad'));
    await choose(kid, chosen.get(kid)!);
  }
  chosen.set(none, await card(none.family, 'eastmad'));
  await choose(none, chosen.get(none)!);
  await w.at(DUE).run();
  assert.deepEqual(sent().sort(), [...chosen.values()].map(profile => ['eastmad', profile, 11900]).sort());
  const stop = (kid: Kid, sql: string) => w.pool.query(`update payment_profiles set ${sql} where payment_profile_id = $1`, [chosen.get(kid)]);
  await stop(old, 'exp_year = 2020');
  await stop(gone, `link_status = 'removed'`);
  await stop(none, 'exp_year = 2020');
  await w.through('2027-01-06', '2027-01-13');
  assert.equal(w.charges.length, 3, JSON.stringify(sent()));
  for (const kid of [old, gone]) {
    assert.equal((await preview(kid, '2027-01-12')).noMethod, 'choose_lvlup_card');
    const now = await choicesOf(kid);
    assert.deepEqual([now.chosenId, now.methods.length], [null, 1]);
  }
  // With nothing at LVLUP either there is nothing to choose: the family is asked for a card, as before.
  assert.equal((await preview(none, '2027-01-12')).noMethod, 'no_saved_method');
  const { waiting } = await attention('2027-01-12');
  assert.deepEqual(waiting.map(line => [line.scheduleId, line.noMethod]).sort(), [[gone.schedule, 'choose_lvlup_card'], [none.schedule, 'no_saved_method'], [old.schedule, 'choose_lvlup_card']].sort());
  // The owner says the other school is fine. A card saved at Go Ninja needs nobody's answer.
  await choose(old, town.get(old)!);
  const own = await card(gone.family, 'goninja_waunakee');
  await w.run();
  assert.deepEqual(sent().slice(3).sort(), [['goninja_waunakee', own, 11900], ['waunakee', town.get(old), 11900]].sort());
});

const attention = async (day: string) => (await handleBillingActions({
  method: 'GET', parts: ['v1', 'admin', 'billing', 'attention'], search: new URLSearchParams(), actor, pool: w.pool as any, env: ENV as any, body: {}, deps: { ...w.deps(), now: new Date(day + 'T18:00:00Z') },
})).body as { items: any[]; waiting: any[] };

test('LVLUP is paused or not ready on the day a Go Ninja bill is due: it is on the list that same day, and the next run after charges it', async () => {
  const kid = await ninja({ cadence: 'weekly' }), own = await ninja({ cadence: 'weekly' }), cash = await ninja({ cash: true, dueOn: DUE });
  const profile = await card(kid.family, 'waunakee');
  await card(own.family, 'goninja_waunakee');
  await card(cash.family, 'waunakee');
  await set('waunakee', 'billing_paused = true');
  await w.at('2027-01-04').run();
  assert.deepEqual((await attention('2027-01-04')).waiting, [], 'nothing is due yet');
  await w.at(DUE).run();
  assert.equal(w.charges.length, 1);
  for (const day of [DUE, '2027-01-06']) {
    const { waiting } = await attention(day);
    const row = waiting.find(line => line.scheduleId === kid.schedule);
    assert.deepEqual([row?.dueOn, row?.chargeNow, row?.blockedBy], [DUE, null, 'lvlup_account_paused'], day);
    assert.match(row.reasonText, /^Payments are paused at LVLUP Waunakee,.*unless it is more than 5 days late/);
    assert.ok(!waiting.some(line => line.scheduleId === own.schedule));
    assert.equal(waiting.find(line => line.scheduleId === cash.schedule).note, null, 'cash has nothing to do with the card');
  }
  // Payments to fix, and so Today, have it too.
  const failed = async (day: string) => (await listFailedPayments(w.pool as any, ENV as any, ['goninjaW'], new Date(day + 'T18:00:00Z')));
  const listed = await failed(DUE);
  assert.deepEqual(listed.payments.map(row => [row.familyId, row.nextText, row.owedCents]), [[kid.family, 'Waits for the LVLUP account', 11900]]);
  assert.deepEqual([listed.declinedFamilies, listed.cards.map(row => row.group)], [0, ['look']], 'nobody calls the family about a declined card');
  // Not ready for real charges says so.
  await set('waunakee', `billing_paused = false, environment = 'sandbox'`);
  assert.match((await attention(DUE)).waiting.find(line => line.scheduleId === kid.schedule).reasonText, /card account there is not ready/);
  // Late: a person has to charge it, and while it is paused they read why there is no button.
  await set('waunakee', `billing_paused = true, environment = 'live'`);
  const late = (await attention('2027-01-11')).waiting.find(line => line.scheduleId === kid.schedule);
  assert.deepEqual([late.reason, late.chargeNow], ['late', null]);
  assert.match(late.note, /^Payments are paused at LVLUP Waunakee/);
  // Started again in time: charged once, and off the list.
  await set('waunakee', 'billing_paused = false');
  await w.at('2027-01-07').run();
  assert.deepEqual(sent().at(-1), ['waunakee', profile, 11900]);
  assert.deepEqual((await attention('2027-01-07')).waiting.filter(line => line.scheduleId === kid.schedule), []);
});

test('a declined Go Ninja bill whose LVLUP account is paused says so next to its next try', async () => {
  const kid = await ninja();
  w.answers.set(await card(kid.family, 'waunakee'), ['decline']);
  await w.at(DUE).run();
  assert.equal((await attention(DUE)).items[0].note, null);
  await set('waunakee', 'billing_paused = true');
  assert.match((await attention('2027-01-08')).items[0].note, /Payments are paused at LVLUP Waunakee/);
});

test('the list to read before release says who is not charged by itself, and the owner\'s list agrees', async () => {
  await rule(false);
  const list = readFileSync(new URL('../../docs/crm/goninja-card-families.sql', import.meta.url), 'utf8');
  const made: Record<string, Kid> = {};
  const add = async (name: string, over: KidInput, membership = '', schedule = '') => {
    const kid = made[name] = await ninja({ name, cadence: 'weekly', cents: 12900, ...over });
    await card(kid.family, 'waunakee');
    if (membership) await w.pool.query(`update memberships set ${membership} where id = $1`, [kid.membership]);
    if (schedule) await w.pool.query(`update imported_billing_schedules set ${schedule} where id = $1`, [kid.schedule]);
  };
  await add('Card', {});
  await add('Blank', {}, 'autopay_method = null', 'payment_method_type = null');
  await add('Chosen', {}, `autopay_method = 'card'`, `payment_method_type = 'manual'`);
  await add('Manual', {}, 'autopay_method = null', `payment_method_type = 'ACH-manual'`);
  await add('Cash', {}, 'manual_payment = true');
  await add('Trial', { status: 'trial' });
  await add('Hold', { status: 'hold' });
  await add('Over', {}, `ends_on = '2027-01-04'`);
  await add('Left', { memberStatus: 'cancelled' });
  await add('Gone', { status: 'cancelled' });
  // Their own card at Go Ninja: not a family this is about.
  await add('Own', {});
  await card(made.Own.family, 'goninja_waunakee');
  const rows = await w.rows(list);
  const says = Object.fromEntries(rows.map(row => [String(row.students).split(' ')[0], row.paid_by_itself]));
  assert.deepEqual(Object.keys(says).sort(), ['Blank', 'Card', 'Cash', 'Chosen', 'Hold', 'Left', 'Manual', 'Over', 'Trial']);
  assert.ok(rows.every(row => /^waunakee: Visa \d{4}$/.test(row.saved_at_lvlup)));
  assert.deepEqual([says.Manual, says.Cash, says.Trial], ['NO: GymDesk had cash, check, or manual', 'NO: marked as paying in person', 'NO: the membership is still a trial']);
  const yes = Object.keys(says).filter(name => says[name] === 'yes').sort();
  assert.deepEqual(yes, ['Blank', 'Card', 'Chosen']);
  // The change the release notes give for a family that said yes to paying by card. One of the two only: the other shows it is needed.
  await w.pool.query(`update memberships set manual_payment = false, autopay_method = 'card' where id = $1 and location_id in ('goninjaW', 'goninjaV') returning id`, [rows.find(row => /^Manual/.test(row.students))!.membership_id]);
  yes.push('Manual');
  assert.equal((await w.rows(list)).find(row => /^Manual/.test(row.students))!.paid_by_itself, 'yes');
  // The owner's list, and what January 5 really charges, name the same families.
  const nameOf = (family: string) => Object.keys(made).find(name => made[name].family === family)!;
  const look = await cardRulePreview(w.pool as any, ENV as any, new Date('2027-01-04T18:00:00Z'));
  assert.deepEqual(look.families.map(row => nameOf(row.familyId)).sort(), yes);
  await rule(true);
  await w.at(DUE).run();
  const paid = await w.rows(`select family_id::text as family from manual_payments where merchant_location_id = 'waunakee'`);
  assert.deepEqual(paid.map(row => nameOf(row.family)).sort(), yes);
});

test('the card that pays for Go Ninja runs out soon: the family is on the list of cards running out', async () => {
  const kid = await ninja();
  await card(kid.family, 'waunakee', { expYear: 2027 });
  await w.pool.query('update payment_profiles set exp_month = 1 where family_id = $1', [kid.family]);
  const soon = async () => (await w.call(owner(), 'GET', `/v1/members?cardExpired=soon&asOf=${DUE}`)).body.members.some((row: any) => row.id === kid.member);
  assert.equal(await soon(), true);
});

test('the owner\'s list has every payment the next 40 mornings really charge', async () => {
  await set('goninja_waunakee', 'pass_through = true, card_fee_bps = 100');
  const early = await ninja({ dueOn: '2027-01-09' }), late = await ninja({ dueOn: '2027-01-05' }), weekly = await ninja({ dueOn: '2027-01-12', cadence: 'weekly', cents: 3000 });
  // Too old for a run to charge by itself, so not promised. The month after it is.
  const old = await ninja({ dueOn: '2027-01-01' });
  const ask = await ninja({ dueOn: '2027-01-12' });
  for (const kid of [early, late, weekly, old]) await card(kid.family, 'waunakee');
  await card(ask.family, 'eastmad'); await card(ask.family, 'deforest');
  const look = await cardRulePreview(w.pool as any, ENV as any, new Date('2027-01-08T18:00:00Z'));
  assert.deepEqual([look.from, look.through], ['2027-01-08', '2027-02-17']);
  await w.through('2027-01-09', '2027-02-17');
  const of = (kid: Kid) => w.charges.filter(charge => charge.profile === byFamily.get(kid.family));
  const byFamily = new Map((await w.rows(`select family_id::text as family, payment_profile_id as profile from payment_profiles where location_id = 'waunakee'`)).map(row => [row.family, row.profile]));
  const listed = (kid: Kid) => look.families.find(row => row.familyId === kid.family)!;
  for (const kid of [early, late, weekly, old]) {
    assert.ok(of(kid).length, kid.name);
    assert.deepEqual([kid.name, listed(kid).count, listed(kid).dueCents, listed(kid).firstOn], [kid.name, of(kid).length, of(kid).reduce((sum, charge) => sum + charge.cents, 0), of(kid)[0].at]);
  }
  assert.equal(look.totalCents, w.charges.reduce((sum, charge) => sum + charge.cents, 0));
  assert.deepEqual([listed(ask).account, listed(ask).count, listed(ask).choices, listed(ask).scheduleId, listed(early).choices], [null, 2, 2, ask.schedule, 1]);
});

test('LVLUP is paused while a run is going: the next Go Ninja bill there waits, and one on its own card goes on', async () => {
  const [a, b, own] = [await ninja({ name: 'A' }), await ninja({ name: 'B' }), await ninja({ name: 'C' })];
  await card(a.family, 'waunakee'); await card(b.family, 'waunakee');
  const mine = await card(own.family, 'goninja_waunakee');
  const usual = w.deps().attemptCharge as any;
  await w.at(DUE).run({}, {
    attemptCharge: (async (env: any, body: any, ...rest: any[]) => {
      const done = await usual(env, body, ...rest);
      if (body.merchantLocationId === 'waunakee') await set('waunakee', 'billing_paused = true');
      return done;
    }) as any,
  });
  assert.deepEqual(w.charges.map(charge => charge.merchant).sort(), ['goninja_waunakee', 'waunakee']);
  assert.ok(w.charges.some(charge => charge.profile === mine));
});

test('a card saved at Go Ninja between the plan and the charge stops the LVLUP one', async () => {
  const [a, b] = [await ninja({ name: 'A' }), await ninja({ name: 'B' })];
  await card(a.family, 'waunakee'); await card(b.family, 'waunakee');
  const usual = w.deps().attemptCharge as any;
  let saved = '';
  await w.at(DUE).run({}, {
    attemptCharge: (async (env: any, body: any, ...rest: any[]) => {
      const done = await usual(env, body, ...rest);
      if (!saved) for (const kid of [a, b]) saved = await card(kid.family, 'goninja_waunakee');
      return done;
    }) as any,
  });
  assert.equal(w.charges.filter(charge => charge.merchant === 'waunakee').length, 1);
});

test('the same bill from two runs and Charge now at once is charged once', async () => {
  const kid = await ninja();
  const profile = await card(kid.family, 'waunakee');
  w.at(DUE);
  await Promise.all([w.run(), w.run(), chargeNow(kid, { expectedMethod: `Visa ending ${last4(profile)}, saved at LVLUP Waunakee` })]);
  await w.run();
  assert.deepEqual(sent(), [['waunakee', profile, 11900]]);
  assert.equal((await ledger(kid)).length, 1);
});

test('Charge now needs the card that was shown: one from an old page, or one that changed, charges nothing', async () => {
  const kid = await ninja();
  const profile = await card(kid.family, 'waunakee');
  w.at(DUE);
  const offered = `Visa ending ${last4(profile)}, saved at LVLUP Waunakee`;
  for (const expectedMethod of [undefined, 'Visa ending 0000']) {
    const res = await chargeNow(kid, { expectedMethod });
    assert.deepEqual([res.status, res.body.error.code], [409, 'method_changed']);
    assert.ok(res.body.error.message.includes(offered));
  }
  assert.deepEqual(sent(), []);
  assert.equal((await chargeNow(kid, { expectedMethod: offered })).status, 200);
  assert.deepEqual(sent(), [['waunakee', profile, 11900]]);
  // The school's own card, from a page that is still open from before.
  const own = await ninja();
  await card(own.family, 'goninja_waunakee');
  assert.equal((await chargeNow(own)).status, 200);
});

test('nobody is asked for a card that is not needed', async () => {
  const kid = await ninja();
  await card(kid.family, 'goninja_waunakee', { expYear: 2020 });
  await card(kid.family, 'waunakee');
  w.at('2027-01-04');
  const lists = async () => {
    const checks = (await w.call(owner(), 'GET', '/v1/admin/billing/preflight')).body.checks;
    const noCard = await ninja({ family: undefined });
    const listed = checks.find((check: any) => check.id === 'no_saved_method').rows.some((row: any) => row.familyId === kid.family);
    await w.pool.query('delete from families where id = $1', [noCard.family]).catch(() => {});
    const roster = (await w.call(owner(), 'GET', '/v1/members')).body.members.find((row: any) => row.id === kid.member);
    const failed = (await listFailedPayments(w.pool as any, ENV as any, ['goninjaW'], new Date('2027-01-05T18:00:00Z'))).cards.some((row: any) => row.familyId === kid.family);
    return { listed, expired: roster?.cardExpired ?? roster?.card_expired, failed };
  };
  assert.deepEqual(await lists(), { listed: false, expired: false, failed: false });
  await rule(false);
  assert.equal((await lists()).expired, true);
  // Nothing at Go Ninja at all: listed only while the rule is off.
  await w.pool.query(`delete from payment_profiles where family_id = $1 and location_id = 'goninja_waunakee'`, [kid.family]);
  assert.equal((await lists()).listed, true);
  await rule(true);
  assert.equal((await lists()).listed, false);
});

test('the emails: a receipt says Go Ninja and what the bank shows, a decline names where the card is saved, and no expired-card email goes out', async () => {
  const mail: any[] = [];
  const followUp = { env: { PAYMENT_RECEIPTS_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', PAYMENT_DECLINE_NOTICES_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_FROM_LVLUP: 'LVLUP <desk@example.test>', RESEND_FROM_GONINJA: 'Go Ninja <ninja@example.test>', CRM_PUBLIC_BASE_URL: 'https://example.test' },
    emailSender: async (row: any) => { mail.push(row); return { id: 'x' }; } } as any;
  await w.pool.query('update recurring_billing_config set decline_notices = true');
  const kid = await ninja({ name: 'Riley' }), no = await ninja({ name: 'Avery' });
  await card(kid.family, 'goninja_waunakee', { expYear: 2020 });
  await card(kid.family, 'waunakee');
  w.answers.set(await card(no.family, 'waunakee'), ['decline']);
  const email = (await w.one(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1`, [kid.family])).email;
  await w.call(w.login({ role: 'guardian', email, familyIds: [kid.family], canFinance: false, platformRole: 'family' }), 'PUT', '/v1/me/receipts', { on: true });
  await w.at('2027-01-02').run({}, { followUp });
  assert.equal(mail.length, 0, 'nobody is asked for a new card before the day');
  await w.at(DUE).run({}, { followUp });
  assert.equal(mail.length, 2);
  const receipt: any = mail.find(row => String([row.to].flat()[0]) === email), decline: any = mail.find(row => row !== receipt);
  assert.match(receipt.text, /School: Go Ninja Waunakee/);
  assert.match(receipt.text, /Paid with: Visa ending in \d{4} saved at LVLUP Waunakee/);
  assert.match(receipt.text, /Your bank statement will show LVLUP Waunakee/);
  assert.match(decline.text, /saved at LVLUP Waunakee/);
});

test('taking the LVLUP card off warns that Go Ninja uses it', async () => {
  const kid = await ninja();
  await card(kid.family, 'waunakee');
  const lvlup = (await w.one(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Sib', 'Sample', 'active') returning id::text as id`, [kid.family])).id;
  const id = (await w.one('select id::text as id from payment_profiles where family_id = $1', [kid.family])).id;
  const asked = await w.call(owner(), 'GET', `/v1/payment-methods/${id}/removal?memberId=${lvlup}`, undefined, { CARD_ON_FILE_ENABLED: '1' });
  assert.ok(asked.body.warnings.some((line: string) => /^Go Ninja Waunakee also charges it/.test(line)), JSON.stringify(asked.body));
  const listed = (await w.call(owner(), 'GET', `/v1/payment-methods?memberId=${lvlup}`)).body.methods;
  assert.deepEqual(listed.map((row: any) => row.usedAt), [['Go Ninja Waunakee']]);
  // Go Ninja staff get the label and nothing else about it.
  const theirs = (await w.call(staffOf('goninjaW'), 'GET', `/v1/payment-methods?memberId=${kid.member}`)).body.methods;
  assert.match(theirs[0].label, /^Visa ending \d{4}, saved at LVLUP Waunakee$/);
  assert.deepEqual([theirs.length, theirs[0].borrowed, theirs[0].editable, theirs[0].expYear, theirs[0].last4], [1, true, false, null, null]);
  assert.equal((await w.call(staffOf('goninjaW'), 'POST', `/v1/payment-methods/${id}/remove`, { memberId: kid.member }, { CARD_ON_FILE_ENABLED: '1' })).status, 404);

  const email = (await w.one(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1`, [kid.family])).email;
  const parent = w.login({ role: 'guardian', email, familyIds: [kid.family], canFinance: false, platformRole: 'family' });
  const wallet = (await w.call(parent, 'GET', '/v1/me/payment-methods')).body;
  assert.deepEqual(wallet.methods.map((row: any) => [row.schoolId, row.usedAt]), [['waunakee', ['Go Ninja Waunakee']]]);
  assert.match(wallet.schools.find((row: any) => row.id === 'goninjaW').paysWith, /saved at LVLUP Waunakee$/);
  const refused = await w.call(parent, 'POST', `/v1/me/payment-methods/${id}/remove`, {}, { CARD_ON_FILE_ENABLED: '1' });
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'autopay_needs_method']);
  assert.match(refused.body.error.message, /Go Ninja Waunakee also charges this/);
});

test('the owner sees who it touches before it is on, and it turns on only for that list', async () => {
  await rule(false);
  const today = chicagoToday();
  w.at(today);
  const kid = await ninja({ dueOn: today }), choose = await ninja({ dueOn: today });
  const profile = await card(kid.family, 'waunakee');
  await card(choose.family, 'eastmad'); await card(choose.family, 'deforest');
  const look = (await w.call(owner(), 'GET', '/v1/admin/billing/goninja-card')).body;
  assert.deepEqual([look.on, look.familyCount, look.chooseCount, look.accounts.map((row: any) => row.name)], [false, 1, 1, ['LVLUP Waunakee']], JSON.stringify(look));
  const row = look.families.find((item: any) => item.familyId === kid.family);
  assert.equal(row.methodLabel, `Visa ending ${last4(profile)}, saved at LVLUP Waunakee`);
  assert.ok(row.count >= 1 && row.dueCents === row.count * 11900 && look.totalCents === row.dueCents);
  assert.equal((await w.call(staffOf('goninjaW', 'waunakee'), 'GET', '/v1/admin/billing/goninja-card')).status, 403);

  const patch = (body: Record<string, unknown>, who = owner()) => w.call(who, 'PATCH', '/v1/admin/billing/config', body);
  assert.equal((await patch({ goninjaUsesLvlupCard: true })).status, 400);
  const wrong = await patch({ goninjaUsesLvlupCard: true, confirm: true, expectedFamilies: 2, expectedCents: look.totalCents });
  assert.deepEqual([wrong.status, wrong.body.error.code], [409, 'preview_changed']);
  assert.notEqual((await patch({ goninjaUsesLvlupCard: true, confirm: true, expectedFamilies: 1, expectedCents: look.totalCents }, staffOf('goninjaW'))).status, 200);
  assert.equal((await w.one('select goninja_uses_lvlup_card as on from recurring_billing_config')).on, false);
  const on = await patch({ goninjaUsesLvlupCard: true, confirm: true, expectedFamilies: 1, expectedCents: look.totalCents });
  assert.deepEqual([on.status, on.body.config.goninjaUsesLvlupCard], [200, true], JSON.stringify(on.body));
  assert.equal((await patch({ goninjaUsesLvlupCard: false })).body.config.goninjaUsesLvlupCard, false);
  assert.deepEqual(sent(), []);
});

test('After School: each Tuesday is charged once on the LVLUP card, next to the family\'s own LVLUP tuition of the same day', async () => {
  const lvlup = await w.kid({ dueOn: DUE, name: 'Avery' });
  const kid = await ninja({ family: lvlup.family, cadence: 'weekly', planName: 'GoNinja After School Program 2026-2027 Fees', name: 'Blair' });
  // Off, the way it is before an owner turns it on: only LVLUP is charged, and staff see what is missing.
  await rule(false);
  await w.at(DUE).run();
  assert.deepEqual(sent(), [['waunakee', lvlup.profile, 10000]]);
  assert.deepEqual([(await preview(kid)).reason, await state(kid)], ['no_saved_method', undefined]);
  // On, a day late: that Tuesday is still taken, and then each one after it. Two runs on one morning change nothing.
  await rule(true);
  await w.through('2027-01-06', '2027-01-19');
  await w.run();
  assert.deepEqual(w.charges.map(charge => [charge.at, charge.merchant, charge.profile, charge.cents]), [
    [DUE, 'waunakee', lvlup.profile, 10000],
    ...['2027-01-06', '2027-01-12', '2027-01-19'].map(day => [day, 'waunakee', lvlup.profile, 11900]),
  ]);
  const income = await w.rows(`select location_id, merchant_location_id, sum(amount_cents)::int as cents, count(*)::int as n from manual_payments where family_id = $1 group by 1, 2 order by 1`, [kid.family]);
  assert.deepEqual(income, [
    { location_id: 'goninjaW', merchant_location_id: 'waunakee', cents: 35700, n: 3 },
    { location_id: 'waunakee', merchant_location_id: 'waunakee', cents: 10000, n: 1 },
  ]);
  assert.equal(await w.nextBill(kid), '2027-01-26');
});

test('an older Worker put back for a day does not write the account: the saved card says where a bill was tried', async () => {
  const kid = await ninja();
  const lvlup = await card(kid.family, 'waunakee');
  w.answers.set(lvlup, ['decline']);
  await w.at(DUE).run();
  assert.equal((await state(kid))![2], 'waunakee');
  // It tried the card the family saved at Go Ninja since. That one is declined as well, and then expires.
  const own = await card(kid.family, NINJA.goninjaW);
  await w.pool.query(`update recurring_billing_items set payment_profile_id = (select id from payment_profiles where payment_profile_id = $1), attempt_count = 2, retry_on = '2027-01-12' where schedule_id = $2`, [own, kid.schedule]);
  await w.pool.query(`update payment_profiles set exp_year = 2020 where payment_profile_id = $1`, [own]);
  await w.at('2027-01-12').run();
  assert.equal(w.charges.length, 1, 'a decline at Go Ninja never moves to LVLUP by itself');
});

test('migration 258 runs twice, starts off, and undoing it stops once an LVLUP account was charged', async () => {
  const read = (path: string) => readFileSync(new URL('../migrations/' + path, import.meta.url), 'utf8');
  const sql = read('258_goninja_lvlup_card.sql'), undo = read('undo/258_goninja_lvlup_card.sql');
  await w.pool.query(sql);
  assert.equal((await w.one('select goninja_uses_lvlup_card as on from recurring_billing_config')).on, true);
  const kid = await ninja();
  await card(kid.family, 'waunakee');
  await w.at(DUE).run();
  const client = await w.pool.connect();
  try {
    await assert.rejects(client.query(undo), /STOP: Go Ninja still uses LVLUP cards/);
    await client.query('rollback');
    await rule(false);
    await assert.rejects(client.query(undo), /STOP: a Go Ninja bill was charged/);
    await client.query('rollback');
    await w.reset();
    await client.query(undo);
    await client.query(undo);
    assert.equal((await client.query(`select count(*)::int as n from information_schema.columns where column_name = 'goninja_uses_lvlup_card'`)).rows[0].n, 0);
    await client.query(sql);
    assert.equal((await client.query('select goninja_uses_lvlup_card as on from recurring_billing_config')).rows[0].on, false);
  } finally { client.release(); }
});
