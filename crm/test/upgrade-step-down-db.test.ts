/**
 * Step down in the members app, on a real database. Invented families and prices.
 *
 *   - a family steps a student down from ADP to the standard membership, starting with the next bill
 *   - the price is known only from the membership's own upgrade records. Otherwise the school is asked
 *   - the family can undo it until the day before it starts
 *   - nothing is charged and no money is returned
 *   - Legacy, a prepaid student, a shared membership, a waiting change and a hold are not done here
 *   - a manager sets the plan and the price of a step down the school was asked for
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { planBillingRun } from '../src/billing-plan.ts';
import { loadStudents } from '../src/class-access.ts';
import { chicagoToday } from '../src/dates.ts';
import { applyDueTransfers } from '../src/membership-lifecycle.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';

const TODAY = chicagoToday();
const plus = (days: number, from = TODAY) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
const DUE = plus(7) > '2027-01-05' ? plus(7) : '2027-01-05';

let w: World;
let owner = '';
let manager = '';
let desk = '';
let adp = '';
let standard = '';

const group = (name: string, planGroup: string) => w.pool.query(
  `insert into class_access_plans (name_key, name, plan_group) values (public.class_name_key($1), $1, $2) on conflict (name_key) do update set plan_group = excluded.plan_group`, [name, planGroup]);
const flags = (...on: string[]) => w.pool.query(`update crm_feature_flags set enabled = (key = any($1::text[])) where key like 'upgrade_%'`, [on]);

before(async () => { w = await makeWorld('crm_upgrade_step_down_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate membership_transfers, scheduled_cancellations, membership_upgrades, membership_step_downs, scheduled_payment_overrides, billing_gateway_claims, public_rate_events cascade');
  await flags('upgrade_flow', 'upgrade_step_down');
  const login = (role: string, access: Record<string, boolean>) => w.login({
    role: 'staff', platformRole: role, email: `${role}@example.test`, locationIds: ['waunakee', 'eastmad', 'deforest'], canFinance: access.revenue === true, access,
  });
  owner = w.login();
  manager = login('school_lead', { revenue: true, billing: true });
  desk = login('front_desk', { pos: true });
  adp = await w.plan('waunakee', 'Athlete Development Program', 25900);
  standard = await w.plan('waunakee', 'Standard', 19900);
  await group('Standard', 'standard');
  await group('Athlete Development Program', 'adp');
  await group('Tiger Leaders', 'tigers');
  await group('Legacy Training Team', 'legacy');
});

const ok = (out: { status: number; body: any }) => { assert.equal(out.status, 200, JSON.stringify(out.body)); return out.body; };
const refused = (out: { status: number; body: any }, status: number, code: string, message?: string) => {
  assert.equal(out.status, status, JSON.stringify(out.body));
  assert.equal(out.body.error.code, code, JSON.stringify(out.body));
  if (message != null) assert.equal(out.body.error.message, message);
};
/** The parent of this student's family, signed in to the members app. */
async function parentOf(kid: Kid) {
  const email = (await w.one(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1`, [kid.family])).email as string;
  return { email, login: w.login({ role: 'guardian', email, locationIds: [], familyIds: [kid.family], canFinance: false, platformRole: 'family' }) };
}
const page = async (who: string) => ok(await w.call(who, 'GET', '/v1/me/upgrade'));
const ask = (who: string, body: Record<string, unknown>) => w.call(who, 'POST', '/v1/me/upgrade/step-down', body);
const line = (kid: Kid) => w.one(`select amount_cents, billing_cadence, plan_name from imported_billing_schedules where id = $1`, [kid.schedule]);
const waiting = (kid: Kid) => w.rows(
  `select id::text as id, to_plan_id::text as plan, amount_cents, effective_on::text as on, keep_rhythm, created_by, to_jsonb(t)->>'upgrade_id' as upgrade_id from membership_transfers t where membership_id = $1 and applied_at is null`, [kid.membership]);
const stepDowns = (kid: Kid) => w.rows(`select id::text as id, state, on_date::text as on, from_cents, to_cents, to_plan_id::text as plan, transfer_id::text as transfer, asked_by from membership_step_downs where membership_id = $1 order by asked_at`, [kid.membership]);
const noMoney = async () => {
  assert.equal(w.charges.length, 0);
  assert.equal(Number((await w.one(`select count(*)::int as n from manual_payments`)).n), 0);
  assert.equal(Number((await w.one(`select count(*)::int as n from billing_gateway_claims`)).n), 0);
};
/** The upgrade fee was taken. With a fee that is not paid a step down waits for an owner, and that has its own tests. */
const feePaid = (kid: Kid) => w.pool.query(
  `update membership_upgrade_dues d set state = 'paid', paid_on = $2::date from membership_upgrades u where u.id = d.upgrade_id and u.membership_id = $1 and d.kind = 'fee' and d.state = 'due'`, [kid.membership, TODAY]);
/** A student the front desk upgraded to ADP today, in this round: the records say what was added. The fee is paid unless the test says not. */
async function upgradedKid(over: { cadence?: string; name?: string; feeOpen?: boolean } = {}) {
  const kid = await w.kid({ name: over.name || 'Jo', cents: 19900, cadence: over.cadence || 'monthly', dueOn: DUE });
  ok(await w.call(desk, 'POST', `/v1/memberships/${kid.membership}/transfer`, { toPlanId: adp, upgrade: { agreed: true } }));
  if (!over.feeOpen) await feePaid(kid);
  return kid;
}

test('a family steps a student down: it starts with the next bill, the price is what was added taken off, and nothing is charged', async () => {
  const kid = await upgradedKid();
  const parent = await parentOf(kid);
  const seen = await page(parent.login);
  assert.equal(seen.offer, null);
  assert.deepEqual(seen.stepDown.students, [{
    memberId: kid.member, name: 'Jo', membershipId: kid.membership, planName: 'Athlete Development Program', programName: 'Athlete Development Program', can: true, why: '',
    onDate: DUE, nowCents: 25900, pays: 'a month', afterCents: 19900, asked: null,
  }]);
  refused(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900 }), 400, 'agree_required', 'Please say yes to the step down first.');
  // The screen showed another day or another price: nothing is saved.
  refused(await ask(parent.login, { membershipId: kid.membership, expectedOn: plus(1, DUE), expectedAfterCents: 19900, agree: true }), 409, 'changed',
    'The day or the price changed since you looked. Please check it again. Nothing was saved.');
  refused(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 18900, agree: true }), 409, 'changed');
  refused(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: null, agree: true }), 409, 'changed');
  assert.deepEqual(await stepDowns(kid), []);

  const saved = ok(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }));
  assert.equal(saved.saved, true);
  assert.equal(saved.charged, false);
  assert.equal(saved.student.can, false);
  assert.deepEqual([saved.student.asked.state, saved.student.asked.onDate, saved.student.asked.afterCents, saved.student.asked.undoUntil], ['saved', DUE, 19900, plus(-1, DUE)]);
  const rows = await stepDowns(kid);
  const change = await waiting(kid);
  assert.deepEqual(change, [{ id: rows[0].transfer, plan: standard, amount_cents: 19900, on: DUE, keep_rhythm: true, created_by: `family: ${parent.email}`, upgrade_id: null }]);
  assert.deepEqual([rows[0].state, rows[0].on, rows[0].from_cents, rows[0].to_cents, rows[0].plan, rows[0].asked_by], ['saved', DUE, 25900, 19900, standard, `family: ${parent.email}`]);
  // It cannot be asked twice.
  refused(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }), 409, 'already_asked');
  // Nothing has changed yet: ADP price and ADP classes until the day.
  assert.deepEqual(await line(kid), { amount_cents: 25900, billing_cadence: 'monthly', plan_name: 'Athlete Development Program' });
  const student = (await loadStudents(w.pool as any, [kid.member], TODAY, plus(14))).get(kid.member)!;
  assert.deepEqual(student.memberships.map(one => [one.plans.map(plan => plan.group), one.changeOn, one.nextPlan?.group]), [[['adp'], DUE, 'standard']]);
  // Staff see it as a waiting change on the profile, like any other.
  const audit = await w.rows(`select action, actor_email from audit_log where entity_id = $1 and action in ('membership_step_down_asked', 'membership_changed') and actor_email like 'family:%' order by action`, [kid.membership]);
  assert.deepEqual(audit.map(row => row.action), ['membership_changed', 'membership_step_down_asked']);

  // The morning job makes it on the day, as it makes any waiting change.
  const run = await applyDueTransfers(w.pool as any, DUE);
  assert.deepEqual([run.applied, run.failed], [1, []]);
  assert.deepEqual(await line(kid), { amount_cents: 19900, billing_cadence: 'monthly', plan_name: 'Standard' });
  assert.equal((await stepDowns(kid))[0].state, 'done');
  const bills = (await planBillingRun(w.pool as any, { on: DUE, locationIds: ['waunakee'] })).lines.filter(one => one.membershipId === kid.membership);
  assert.deepEqual(bills.map(one => [one.dueOn, one.action, one.priceCents]), [[DUE, 'charge', 19900]]);
  // No money came back and none was taken. The upgrade fee that was paid stays paid.
  await noMoney();
  assert.deepEqual((await w.rows(`select d.kind, d.state from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id where u.membership_id = $1`, [kid.membership])), [{ kind: 'fee', state: 'paid' }]);
  // The student is on the standard membership now, so there is nothing to step down.
  assert.deepEqual((await page(parent.login)).stepDown.students, []);
});

test('every 4 weeks keeps its rhythm, and a second step down counts only what was added since the first', async () => {
  const kid = await upgradedKid({ cadence: 'every_4_weeks' });
  const parent = await parentOf(kid);
  const first = (await page(parent.login)).stepDown.students[0];
  assert.deepEqual([first.nowCents, first.afterCents, first.pays, first.onDate], [25400, 19900, 'every 4 weeks', DUE]);
  ok(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }));
  await applyDueTransfers(w.pool as any, DUE);
  assert.deepEqual(await line(kid), { amount_cents: 19900, billing_cadence: 'every_4_weeks', plan_name: 'Standard' });
  // Upgraded again later. The first upgrade is not taken off a second time.
  ok(await w.call(desk, 'POST', `/v1/memberships/${kid.membership}/transfer`, { toPlanId: adp, upgrade: { agreed: true } }));
  const again = (await page(parent.login)).stepDown.students[0];
  assert.deepEqual([again.can, again.nowCents, again.afterCents], [true, 25400, 19900]);
});

test('the family can undo a step down until the day before it starts', async () => {
  const kid = await upgradedKid();
  const parent = await parentOf(kid);
  ok(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }));
  const id = (await stepDowns(kid))[0].id;
  const undone = ok(await w.call(parent.login, 'POST', `/v1/me/upgrade/step-down/${id}/withdraw`, {}));
  assert.deepEqual([undone.withdrawn, undone.charged], [true, false]);
  assert.deepEqual(await waiting(kid), []);
  assert.equal((await stepDowns(kid))[0].state, 'withdrawn');
  const student = (await page(parent.login)).stepDown.students[0];
  assert.deepEqual([student.can, student.asked], [true, null]);
  refused(await w.call(parent.login, 'POST', `/v1/me/upgrade/step-down/${id}/withdraw`, {}), 409, 'too_late');

  // On the day itself it is too late.
  ok(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }));
  const second = (await stepDowns(kid))[1];
  await w.pool.query(`update membership_step_downs set on_date = $2::date where id = $1`, [second.id, TODAY]);
  refused(await w.call(parent.login, 'POST', `/v1/me/upgrade/step-down/${second.id}/withdraw`, {}), 409, 'too_late', 'It is too late to undo this here. Please talk to the front desk.');
  assert.equal((await waiting(kid)).length, 1);
  await noMoney();
});

test('a student upgraded before this round: the school is asked, and a manager sets the plan and the price', async () => {
  // No upgrade record says what was added, so no price is worked out.
  const kid = await w.kid({ name: 'Sam', cents: 25900, dueOn: DUE, planName: 'Athlete Development Program' });
  const parent = await parentOf(kid);
  const seen = (await page(parent.login)).stepDown.students[0];
  assert.deepEqual([seen.can, seen.why, seen.onDate, seen.nowCents, seen.afterCents], [true, '', DUE, 25900, null]);
  refused(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }), 409, 'changed');
  const saved = ok(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: null, agree: true }));
  assert.deepEqual([saved.student.asked.state, saved.student.asked.afterCents, saved.student.asked.onDate], ['asked', null, DUE]);
  // Nothing changes for the family until a manager finishes it.
  assert.deepEqual(await waiting(kid), []);
  assert.deepEqual((await applyDueTransfers(w.pool as any, DUE)).applied, 0);
  assert.equal((await line(kid)).amount_cents, 25900);

  const list = ok(await w.call(manager, 'GET', '/v1/upgrades/due?locationId=waunakee')).stepDowns;
  const row = (await stepDowns(kid))[0];
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].id, list[0].membershipId, list[0].memberId, list[0].memberName, list[0].locationId, list[0].planName, list[0].onDate, list[0].late, list[0].nowCents, list[0].pays],
    [row.id, kid.membership, kid.member, 'Sam Sample', 'waunakee', 'Athlete Development Program', DUE, false, 25900, 'a month']);

  const finish = (who: string, body: Record<string, unknown>) => w.call(who, 'POST', `/v1/upgrades/step-downs/${row.id}/finish`, body);
  refused(await finish(desk, { toPlanId: standard, amountCents: 19900 }), 403, 'forbidden', 'A manager sets the plan and the price of a step down.');
  refused(await finish(manager, { toPlanId: standard }), 400, 'bad_amount', 'Enter the price as dollars and cents.');
  refused(await finish(manager, { toPlanId: adp, amountCents: 19900 }), 409, 'bad_plan', 'Pick a standard membership for the step down.');
  const done = ok(await finish(manager, { toPlanId: standard, amountCents: 20900 }));
  assert.deepEqual([done.saved, done.onDate, done.amountCents, done.charged], [true, DUE, 20900, false]);
  const change = await waiting(kid);
  assert.deepEqual([change[0].plan, change[0].amount_cents, change[0].on, change[0].keep_rhythm, change[0].created_by], [standard, 20900, DUE, true, 'school_lead@example.test']);
  assert.deepEqual([(await stepDowns(kid))[0].state, (await stepDowns(kid))[0].to_cents, (await stepDowns(kid))[0].transfer], ['saved', 20900, change[0].id]);
  refused(await finish(manager, { toPlanId: standard, amountCents: 20900 }), 409, 'already_closed');
  assert.deepEqual(ok(await w.call(manager, 'GET', '/v1/upgrades/due?locationId=waunakee')).stepDowns, []);
  const now = (await page(parent.login)).stepDown.students[0];
  assert.deepEqual([now.asked.state, now.asked.afterCents, now.afterCents], ['saved', 20900, 20900]);
  await applyDueTransfers(w.pool as any, DUE);
  assert.deepEqual(await line(kid), { amount_cents: 20900, billing_cadence: 'monthly', plan_name: 'Standard' });
  assert.equal((await stepDowns(kid))[0].state, 'done');
  await noMoney();
});

test('a step down whose day passed is finished for the next bill, and the list says it is late', async () => {
  const kid = await w.kid({ cents: 25900, dueOn: DUE, planName: 'Athlete Development Program' });
  const parent = await parentOf(kid);
  ok(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: null, agree: true }));
  const row = (await stepDowns(kid))[0];
  await w.pool.query(`update membership_step_downs set on_date = $2::date where id = $1`, [row.id, plus(-2)]);
  assert.equal(ok(await w.call(manager, 'GET', '/v1/upgrades/due')).stepDowns[0].late, true);
  const done = ok(await w.call(manager, 'POST', `/v1/upgrades/step-downs/${row.id}/finish`, { toPlanId: standard, amountCents: 19900 }));
  assert.equal(done.onDate, DUE);
  assert.equal((await waiting(kid))[0].on, DUE);
});

test('a manager closes a step down, and a cancelled waiting change closes it too', async () => {
  const asked = await w.kid({ cents: 25900, dueOn: DUE, planName: 'Athlete Development Program' });
  const parent = await parentOf(asked);
  ok(await ask(parent.login, { membershipId: asked.membership, expectedOn: DUE, expectedAfterCents: null, agree: true }));
  const row = (await stepDowns(asked))[0];
  refused(await w.call(desk, 'POST', `/v1/upgrades/step-downs/${row.id}/cancel`, { note: 'Family called' }), 403, 'forbidden');
  refused(await w.call(manager, 'POST', `/v1/upgrades/step-downs/${row.id}/cancel`, {}), 400, 'note_required', 'Add a short note.');
  ok(await w.call(manager, 'POST', `/v1/upgrades/step-downs/${row.id}/cancel`, { note: 'Family called. They stay in ADP.' }));
  assert.equal((await stepDowns(asked))[0].state, 'cancelled');
  assert.deepEqual([(await page(parent.login)).stepDown.students[0].can, (await page(parent.login)).stepDown.students[0].asked], [true, null]);

  // A saved one: the waiting change goes with it.
  const kid = await upgradedKid();
  const other = await parentOf(kid);
  ok(await ask(other.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }));
  ok(await w.call(manager, 'POST', `/v1/upgrades/step-downs/${(await stepDowns(kid))[0].id}/cancel`, { note: 'Asked by mistake' }));
  assert.deepEqual(await waiting(kid), []);
  assert.equal((await stepDowns(kid))[0].state, 'cancelled');
  // Staff cancel the waiting change itself: the family sees it is not going to happen.
  ok(await ask(other.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }));
  const change = (await waiting(kid))[0];
  ok(await w.call(desk, 'POST', `/v1/memberships/${kid.membership}/transfer/${change.id}/cancel`, {}));
  assert.equal((await stepDowns(kid))[1].state, 'cancelled');
  assert.equal((await page(other.login)).stepDown.students[0].asked, null);
});

test('what is not done in the app: Legacy, prepaid, a shared membership, a waiting change, a hold, two bills, a typed price', async () => {
  const legacy = await w.kid({ name: 'Lee', cents: 29900, cadence: 'every_4_weeks', dueOn: DUE, planName: 'Legacy Training Team' });
  const legacyParent = await parentOf(legacy);
  const seen = (await page(legacyParent.login)).stepDown.students[0];
  assert.deepEqual([seen.can, seen.why, seen.programName], [false, 'legacy', 'Legacy']);
  refused(await ask(legacyParent.login, { membershipId: legacy.membership, expectedOn: DUE, expectedAfterCents: null, agree: true }), 409, 'not_here', 'Legacy changes are made by the school. Please talk to the front desk.');

  const talk = async (kid: Kid) => {
    const parent = await parentOf(kid);
    const student = (await page(parent.login)).stepDown.students[0];
    assert.deepEqual([student.can, student.why], [false, 'talk'], JSON.stringify(student));
    refused(await ask(parent.login, { membershipId: kid.membership, expectedOn: student.onDate || DUE, expectedAfterCents: null, agree: true }), 409, 'not_here', 'We cannot do this here. Please talk to the front desk.');
    assert.deepEqual(await stepDowns(kid), []);
  };
  // Prepaid.
  const prepaid = await w.kid({ cents: 25900, dueOn: plus(101), planName: 'Athlete Development Program' });
  await w.pool.query(`update memberships set prepaid = true, paid_through_on = $2::date where id = $1`, [prepaid.membership, plus(100)]);
  await talk(prepaid);
  // Two students on one membership.
  const shared = await w.kid({ cents: 25900, dueOn: DUE, planName: 'Athlete Development Program' });
  const sibling = (await w.one(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Sib', 'Sample', 'active') returning id::text as id`, [shared.family])).id;
  await w.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [shared.membership, sibling]);
  const sharedParent = await parentOf(shared);
  assert.deepEqual((await page(sharedParent.login)).stepDown.students.map((one: any) => [one.can, one.why]), [[false, 'talk'], [false, 'talk']]);
  // A change is waiting.
  const waits = await w.kid({ cents: 25900, dueOn: DUE, planName: 'Athlete Development Program' });
  ok(await w.call(manager, 'POST', `/v1/memberships/${waits.membership}/transfer`, { toPlanId: standard, amountCents: 19900, effectiveOn: plus(3) }));
  await talk(waits);
  // On hold.
  const held = await w.kid({ cents: 25900, dueOn: DUE, planName: 'Athlete Development Program', status: 'hold' });
  await talk(held);
  // Two bills.
  const two = await w.kid({ cents: 19900, dueOn: DUE, planName: 'Athlete Development Program' });
  await w.pool.query(
    `insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
     values ('waunakee', 'waunakee', $1, $2, 'LVLUP - ADP Add-On', 6000, 'monthly', 'active', 'card', $3::date, $3::date)`, [two.gymdesk + '-c', two.membership, DUE]);
  await talk(two);
  // A price a manager typed for the upgrade: the school says what the standard price is.
  const typed = await w.kid({ cents: 19900, dueOn: DUE });
  ok(await w.call(manager, 'POST', `/v1/memberships/${typed.membership}/transfer`, { toPlanId: adp, amountCents: 24900, upgrade: { agreed: true } }));
  const student = (await page((await parentOf(typed)).login)).stepDown.students[0];
  assert.deepEqual([student.can, student.nowCents, student.afterCents], [true, 24900, null]);
});

test('only the family of the student can ask, and a child\'s own login cannot', async () => {
  const kid = await upgradedKid();
  const other = await upgradedKid({ name: 'Max' });
  const stranger = await parentOf(other);
  refused(await ask(stranger.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }), 404, 'not_found');
  assert.deepEqual((await page(stranger.login)).stepDown.students.map((one: any) => one.memberId), [other.member]);
  // A parent whose email is not on the family they claim.
  const wrong = w.login({ role: 'guardian', email: 'nobody@example.test', locationIds: [], familyIds: [kid.family], canFinance: false, platformRole: 'family' });
  refused(await w.call(wrong, 'GET', '/v1/me/upgrade'), 403, 'guardian_only', 'Only a parent or guardian, or an adult member, can step a membership down.');
  // The student's own login, with no birth date on file or under 18.
  const child = w.login({ role: 'member', email: 'kid@example.test', locationIds: [], familyIds: [], memberId: kid.member, canFinance: false, platformRole: 'family' });
  refused(await ask(child, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }), 403, 'guardian_only');
  await w.pool.query(`update members set birth_date = ($2::date - interval '12 years')::date where id = $1`, [kid.member, TODAY]);
  refused(await w.call(child, 'GET', '/v1/me/upgrade'), 403, 'guardian_only');
  // An adult member does it for themselves.
  await w.pool.query(`update members set birth_date = ($2::date - interval '30 years')::date where id = $1`, [kid.member, TODAY]);
  assert.deepEqual((await page(child)).stepDown.students.map((one: any) => [one.memberId, one.can]), [[kid.member, true]]);
  refused(await w.call('', 'GET', '/v1/me/upgrade'), 401, 'unauthorized');
  assert.deepEqual(await stepDowns(kid), []);
});

test('with the step down switch off the routes are not there, and the offer follows its own switch', async () => {
  const kid = await upgradedKid();
  const parent = await parentOf(kid);
  await flags('upgrade_flow');
  refused(await w.call(parent.login, 'GET', '/v1/me/upgrade'), 404, 'not_found');
  refused(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }), 404, 'not_found');
  refused(await w.call(parent.login, 'POST', `/v1/me/upgrade/step-down/${kid.membership}/withdraw`, {}), 404, 'not_found');
  refused(await w.call(manager, 'POST', `/v1/upgrades/step-downs/${kid.membership}/finish`, { toPlanId: standard, amountCents: 19900 }), 404, 'not_found');
  refused(await w.call(manager, 'POST', `/v1/upgrades/step-downs/${kid.membership}/cancel`, { note: 'x' }), 404, 'not_found');
  assert.deepEqual(await stepDowns(kid), []);
  // Only the public words switch: the page answers with the offer and no step down.
  await flags('upgrade_flow', 'upgrade_public_terms');
  assert.deepEqual(await page(parent.login), { stepDown: null, offer: { tigerLeaders: true } });
  refused(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }), 404, 'not_found');
  // Tiger Leaders is not offered to a family whose students are all at DeForest.
  const far = await w.kid({ location: 'deforest', cents: 19900, dueOn: DUE });
  assert.deepEqual(await page((await parentOf(far)).login), { stepDown: null, offer: { tigerLeaders: false } });
  // The public answer has the four switches and nothing else.
  assert.deepEqual(ok(await w.call('', 'GET', '/v1/public/upgrade-terms')), { publicTerms: true, leadApproval: false, stepDown: false, upgradeFlow: true });
});

// ---------------------------------------------------------------------------
// Round 2 review: a price is shown only when the bill is still exactly what the upgrade set
// ---------------------------------------------------------------------------

const change = (who: string, kid: Kid, body: Record<string, unknown>) => w.call(who, 'POST', `/v1/memberships/${kid.membership}/transfer`, body);
const shown = async (kid: Kid) => (await page((await parentOf(kid)).login)).stepDown.students[0];

test('a price staff changed after the upgrade is never guessed: the school is asked', async () => {
  // A manager lowered the ADP price to $239.00 after the upgrade.
  const kid = await upgradedKid();
  await w.pool.query(`update imported_billing_schedules set amount_cents = 23900 where id = $1`, [kid.schedule]);
  const seen = await shown(kid);
  assert.deepEqual([seen.can, seen.nowCents, seen.afterCents], [true, 23900, null]);
  const parent = await parentOf(kid);
  // The price round 2 would have guessed is refused, and the ask is saved with no price.
  refused(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 17900, agree: true }), 409, 'changed');
  const saved = ok(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: null, agree: true }));
  assert.deepEqual([saved.student.asked.state, saved.student.asked.afterCents], ['asked', null]);
  assert.deepEqual(await waiting(kid), []);
  assert.deepEqual((await applyDueTransfers(w.pool as any, DUE)).applied, 0);
  assert.equal((await line(kid)).amount_cents, 23900);
  await noMoney();

  // The same when the price was changed through Change membership, so the last change is not the upgrade.
  const other = await upgradedKid({ name: 'Kit' });
  ok(await change(manager, other, { toPlanId: adp, amountCents: 24900 }));
  assert.deepEqual([(await shown(other)).nowCents, (await shown(other)).afterCents], [24900, null]);
  // And when a new price is set to begin later.
  const later = await upgradedKid({ name: 'Lou' });
  await w.pool.query(`update imported_billing_schedules set rate_2027_cents = 27900, rate_effective_on = $2::date where id = $1`, [later.schedule, plus(40, DUE)]);
  assert.equal((await shown(later)).afterCents, null);
});

test('back to standard and upgraded again: the step down price is the standard price, never what was added taken off twice', async () => {
  const kid = await upgradedKid({ name: 'Mia' });
  ok(await change(manager, kid, { toPlanId: standard, amountCents: 19900 }));
  ok(await change(desk, kid, { toPlanId: adp, upgrade: { agreed: true } }));
  assert.equal((await line(kid)).amount_cents, 25900);
  const seen = await shown(kid);
  assert.deepEqual([seen.can, seen.nowCents, seen.afterCents], [true, 25900, 19900]);
  const parent = await parentOf(kid);
  refused(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 13900, agree: true }), 409, 'changed');
  ok(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }));
  await applyDueTransfers(w.pool as any, DUE);
  assert.deepEqual(await line(kid), { amount_cents: 19900, billing_cadence: 'monthly', plan_name: 'Standard' });
  await noMoney();

  // Moved back to standard and left there: the old upgrade record prices nothing.
  const back = await upgradedKid({ name: 'Ned' });
  ok(await change(manager, back, { toPlanId: standard, amountCents: 19900 }));
  const students = (await page((await parentOf(back)).login)).stepDown?.students || [];
  assert.equal(students.filter((one: any) => one.can && one.afterCents != null).length, 0);
});

test('a Tiger Leader who moved to ADP steps down to the standard price both upgrades started from, and a typed price is never used', async () => {
  const tigers = await w.plan('waunakee', 'Tiger Leaders', 22900);
  const kid = await w.kid({ name: 'Pia', cents: 18900, dueOn: DUE });
  ok(await change(desk, kid, { toPlanId: tigers, upgrade: { agreed: true } }));
  ok(await change(desk, kid, { toPlanId: adp, upgrade: { agreed: true } }));
  await feePaid(kid);
  // $189.00 plus $30.00 for Tiger Leaders, plus $30.00 more for ADP.
  assert.equal((await line(kid)).amount_cents, 24900);
  const seen = await shown(kid);
  assert.deepEqual([seen.can, seen.nowCents, seen.afterCents], [true, 24900, 18900]);
  // A Tiger Leaders price a manager typed says nothing about the standard price.
  const typed = await w.kid({ name: 'Quin', cents: 18900, dueOn: DUE });
  ok(await change(manager, typed, { toPlanId: tigers, amountCents: 20000, upgrade: { agreed: true } }));
  ok(await change(desk, typed, { toPlanId: adp, upgrade: { agreed: true } }));
  assert.deepEqual([(await shown(typed)).nowCents, (await shown(typed)).afterCents], [23000, null]);
  // An ADP price a manager typed is not priced either.
  const agreed = await w.kid({ name: 'Rae', cents: 18900, dueOn: DUE });
  ok(await change(manager, agreed, { toPlanId: adp, amountCents: 23000, upgrade: { agreed: true } }));
  assert.equal((await shown(agreed)).afterCents, null);
});

test('the front desk sees a step down the school was asked for, and only a manager is offered the plan and the price', async () => {
  const kid = await w.kid({ name: 'Sam', cents: 25900, dueOn: DUE, planName: 'Athlete Development Program' });
  const parent = await parentOf(kid);
  ok(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: null, agree: true }));
  const can = async (who: string) => ok(await w.call(who, 'GET', '/v1/upgrades/due?locationId=waunakee')).stepDowns.map((row: any) => row.canFinish);
  assert.deepEqual([await can(desk), await can(manager), await can(owner)], [[false], [true], [true]]);
});

// --- An upgrade fee that is not paid: "Ask me each time" (owner, December 29, 2026) ---------------

const feeRows = (kid: Kid) => w.rows(
  `select d.id::text as id, u.id::text as upgrade, d.state, d.amount_cents from membership_upgrade_dues d join membership_upgrades u on u.id = d.upgrade_id where u.membership_id = $1 and d.kind = 'fee' order by d.created_at`, [kid.membership]);
const list = async (who: string) => ok(await w.call(who, 'GET', '/v1/upgrades/due?locationId=waunakee')).stepDowns;
const NOT_PAID = 'The $349.00 upgrade fee for Athlete Development Program is not paid.';
const ASK_OWNER = `${NOT_PAID} An owner decides what happens to the fee before this student leaves the program. Nothing was changed.`;
const OWNER_PICKS = `${NOT_PAID} Take it or close it under Upgrade payments first. Or tick the box to leave it open.`;

test('an upgrade fee that is not paid: the family ask is never saved by itself, and only an owner finishes it, with an answer about the fee', async () => {
  const kid = await upgradedKid({ feeOpen: true });
  const parent = await parentOf(kid);
  const fee = (await feeRows(kid))[0];
  assert.deepEqual([fee.state, fee.amount_cents], ['due', 34900]);
  // The price could be worked out, but nothing is offered: the school is asked. The family is told nothing about the fee.
  const seen = (await page(parent.login)).stepDown.students[0];
  assert.deepEqual([seen.can, seen.why, seen.onDate, seen.nowCents, seen.afterCents], [true, '', DUE, 25900, null]);
  assert.equal(JSON.stringify(seen).includes('fee'), false);
  refused(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }), 409, 'changed');
  const saved = ok(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: null, agree: true }));
  assert.deepEqual([saved.student.asked.state, saved.student.asked.afterCents], ['asked', null]);
  // No change waits, so the morning job changes nothing and the family pays as before.
  assert.deepEqual(await waiting(kid), []);
  assert.deepEqual((await applyDueTransfers(w.pool as any, DUE)).applied, 0);
  assert.deepEqual(await line(kid), { amount_cents: 25900, billing_cadence: 'monthly', plan_name: 'Athlete Development Program' });

  // The list names the fee. The front desk and a manager are told an owner decides. An owner is offered the form.
  const row = (await stepDowns(kid))[0];
  for (const who of [desk, manager]) {
    const mine = (await list(who))[0];
    assert.deepEqual([mine.id, mine.canFinish, mine.unpaidFee.cents, mine.unpaidFee.dueId, mine.unpaidFee.state, mine.unpaidFee.message],
      [row.id, false, 34900, fee.id, 'due', `${NOT_PAID} An owner decides what happens to the fee, and then sets the plan and the price.`]);
  }
  const forOwner = (await list(owner))[0];
  assert.deepEqual([forOwner.canFinish, forOwner.unpaidFee.message, forOwner.unpaidFee.tick],
    [true, OWNER_PICKS, 'Leave the fee open. It stays on the list of upgrade payments, and this change does not charge it.']);

  const finish = (who: string, body: Record<string, unknown>) => w.call(who, 'POST', `/v1/upgrades/step-downs/${row.id}/finish`, { toPlanId: standard, amountCents: 19900, ...body });
  const open = { dueId: fee.id, decision: 'stays_open' };
  // A manager cannot finish it, with or without an answer about the fee. Neither can the front desk.
  refused(await finish(desk, { unpaidFee: open }), 403, 'forbidden', 'A manager sets the plan and the price of a step down.');
  for (const body of [{}, { unpaidFee: open }]) {
    const stopped = await finish(manager, body);
    refused(stopped, 409, 'fee_unpaid', ASK_OWNER);
    assert.deepEqual([stopped.body.askOwner, stopped.body.unpaidFee.cents, stopped.body.charged], [true, 34900, false]);
  }
  // An owner is stopped until the answer names this fee.
  for (const body of [{}, { unpaidFee: true }, { unpaidFee: { decision: 'stays_open' } }, { unpaidFee: { dueId: fee.upgrade, decision: 'stays_open' } }, { unpaidFee: { dueId: fee.id, decision: 'not_owed' } }]) {
    const stopped = await finish(owner, body);
    refused(stopped, 409, 'fee_unpaid', `${OWNER_PICKS} Nothing was changed.`);
    assert.equal(stopped.body.askOwner, false);
  }
  assert.deepEqual([await waiting(kid), (await stepDowns(kid))[0].state], [[], 'asked']);

  // The owner leaves the fee open. The step down is saved, the answer is on record, and the fee row is as it was.
  const done = ok(await finish(owner, { unpaidFee: open }));
  assert.deepEqual([done.saved, done.onDate, done.amountCents, done.charged], [true, DUE, 19900, false]);
  assert.deepEqual([(await stepDowns(kid))[0].state, (await waiting(kid)).length], ['saved', 1]);
  const log = await w.rows(`select actor_email, detail from audit_log where action = 'upgrade_fee_left_open' and entity_id = $1`, [kid.membership]);
  assert.deepEqual(log.map(one => [one.actor_email, one.detail.dueId, one.detail.amountCents, one.detail.decision, one.detail.charged, one.detail.transferId]),
    [['owner@example.test', fee.id, 34900, 'stays_open', false, (await waiting(kid))[0].id]]);
  assert.deepEqual((await feeRows(kid)).map(one => one.state), ['due']);
  // Until the day the student is still in the program, so a school lead can still take the fee.
  const due = async (who: string) => ok(await w.call(who, 'GET', '/v1/upgrades/due?locationId=waunakee')).dues.map((one: any) => [one.kind, one.amountCents, one.canTake, one.why]);
  assert.deepEqual(await due(manager), [['fee', 34900, true, '']]);
  // On the day the change is made. The fee is not charged by it, and after it only an owner closes it.
  await applyDueTransfers(w.pool as any, DUE);
  assert.deepEqual(await line(kid), { amount_cents: 19900, billing_cadence: 'monthly', plan_name: 'Standard' });
  assert.deepEqual((await feeRows(kid)).map(one => one.state), ['due']);
  refused(await w.call(manager, 'POST', `/v1/upgrades/${fee.upgrade}/dues/${fee.id}/take`, { quote: true }), 409, 'upgrade_ended',
    'This student is not in this program now. This is not charged here. An owner closes it.');
  await noMoney();
});

test('once an owner closed the fee, or it is paid, the step down is as it was for everybody', async () => {
  // Closed as not owed by an owner: the family is offered the price again and saves it by itself.
  const kid = await upgradedKid({ feeOpen: true });
  const parent = await parentOf(kid);
  const fee = (await feeRows(kid))[0];
  assert.equal((await shown(kid)).afterCents, null);
  refused(await w.call(manager, 'POST', `/v1/upgrades/${fee.upgrade}/dues/${fee.id}/close`, { outcome: 'not_owed', note: 'Agreed with the family' }), 403, 'forbidden');
  ok(await w.call(owner, 'POST', `/v1/upgrades/${fee.upgrade}/dues/${fee.id}/close`, { outcome: 'not_owed', note: 'Agreed with the family' }));
  assert.equal((await shown(kid)).afterCents, 19900);
  const saved = ok(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }));
  assert.equal(saved.student.asked.state, 'saved');
  assert.equal(await w.rows(`select 1 from audit_log where action = 'upgrade_fee_left_open'`).then(rows => rows.length), 0);

  // An ask that was waiting for an owner: once the fee is paid a manager finishes it, and the list no longer names a fee.
  const other = await upgradedKid({ feeOpen: true, name: 'Kit' });
  const otherParent = await parentOf(other);
  ok(await ask(otherParent.login, { membershipId: other.membership, expectedOn: DUE, expectedAfterCents: null, agree: true }));
  const row = (await stepDowns(other))[0];
  assert.deepEqual((await list(manager)).map((one: any) => [one.id, one.canFinish, !!one.unpaidFee]), [[row.id, false, true]]);
  await feePaid(other);
  assert.deepEqual((await list(manager)).map((one: any) => [one.id, one.canFinish, one.unpaidFee]), [[row.id, true, null]]);
  ok(await w.call(manager, 'POST', `/v1/upgrades/step-downs/${row.id}/finish`, { toPlanId: standard, amountCents: 19900 }));
  assert.equal((await stepDowns(other))[0].state, 'saved');
  await noMoney();
});

test('with the upgrade step off nobody is asked about a fee: the step down is as it was', async () => {
  const kid = await upgradedKid({ feeOpen: true });
  const parent = await parentOf(kid);
  assert.equal((await shown(kid)).afterCents, null);
  await flags('upgrade_step_down');
  assert.equal((await shown(kid)).afterCents, 19900);
  const saved = ok(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: 19900, agree: true }));
  assert.equal(saved.student.asked.state, 'saved');
  assert.deepEqual((await feeRows(kid)).map(one => one.state), ['due']);
  await noMoney();
});

test('a payment of the fee that is still being checked is asked the same way, in its own words', async () => {
  const kid = await upgradedKid({ feeOpen: true });
  const parent = await parentOf(kid);
  const fee = (await feeRows(kid))[0];
  await w.pool.query(`update membership_upgrade_dues set state = 'charging', attempts = 1 where id = $1`, [fee.id]);
  assert.equal((await shown(kid)).afterCents, null);
  ok(await ask(parent.login, { membershipId: kid.membership, expectedOn: DUE, expectedAfterCents: null, agree: true }));
  const row = (await stepDowns(kid))[0];
  const checking = 'A payment of the $349.00 upgrade fee for Athlete Development Program is still being checked.';
  assert.equal((await list(manager))[0].unpaidFee.message, `${checking} An owner decides what happens to the fee, and then sets the plan and the price.`);
  refused(await w.call(manager, 'POST', `/v1/upgrades/step-downs/${row.id}/finish`, { toPlanId: standard, amountCents: 19900 }), 409, 'fee_unpaid',
    `${checking} An owner decides what happens to the fee before this student leaves the program. Nothing was changed.`);
  assert.deepEqual((await feeRows(kid)).map(one => one.state), ['charging']);
});
