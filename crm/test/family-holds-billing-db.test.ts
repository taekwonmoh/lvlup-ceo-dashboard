/** Holds families place, and what the morning billing run then does. Invented families, a pretend clock, no network. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import { handleBillingActions } from '../src/billing-actions.ts';
import { paidTwice } from '../src/billing-gymdesk-check.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { CHECKS } from '../src/billing-preflight.ts';
import { endMembership, moveBillingDay, restartMembership } from '../src/billing-schedule.ts';
import { endFinishedHolds } from '../src/daily-jobs.ts';
import { handleFamilyHolds, handleStaffFamilyHolds } from '../src/family-holds.ts';
import { fillMonthEndAnchors, importBillingSchedules, importStaging } from '../src/import-job.ts';
import { freezeMembership, patchFreeze } from '../src/membership-lifecycle.ts';
import { addDays } from '../src/hold-proration.ts';
import { withTx } from '../src/query.ts';
import { decideHoldCancelRequest, scheduleCancellation, undoScheduledCancellation } from '../src/scheduled-cancel.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let world: World;
before(async () => { world = await makeWorld('family_holds_billing_test'); });
after(async () => { await world.pool.end(); });
beforeEach(async () => {
  await world.reset();
  await world.pool.query(`delete from school_settings`);
  await world.pool.query(`truncate tuition_credits, tuition_credit_events, public_rate_events cascade`);
  for (const school of ['waunakee', 'eastmad']) await settings(school, {});
});

async function settings(school: string, over: Record<string, unknown>) {
  await world.pool.query(
    `insert into school_settings (location_id, section, saved) values ($1, 'memberships', $2::jsonb) on conflict (location_id, section) do update set saved = excluded.saved`,
    [school, JSON.stringify({ familyHolds: true, familyEmail: school + '@example.test', ...over })],
  );
}
async function parent(kid: Kid): Promise<Actor> {
  const { email } = await world.one(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1`, [kid.family]);
  return { role: 'guardian', email, locationIds: [], familyIds: [kid.family], memberId: null, canFinance: false, exp: 9e9 } as Actor;
}
const noon = () => new Date(world.today() + 'T18:00:00Z');
async function ask(kid: Kid, path: string, body: Record<string, unknown>) {
  try {
    return await handleFamilyHolds({ method: 'POST', parts: ['v1', 'me', 'holds', ...path.split('/').filter(Boolean)], actor: await parent(kid), body, pool: world.pool as any, env: ENV as any, now: noon() }) as { status: number; body: any };
  } catch (err: any) {
    if (!err.code || !err.status) throw err;
    return { status: err.status as number, body: { error: { code: err.code, message: err.message } } as any };
  }
}
const place = (kid: Kid, startOn: string, more: Record<string, unknown>) => ask(kid, '', { memberId: kid.member, startOn, ...more });
const preview = (kid: Kid, startOn: string, more: Record<string, unknown>) => ask(kid, 'preview', { memberId: kid.member, startOn, ...more });
const member = (kid: Kid) => world.one(`select next_bill_on::text as next, paid_through_on::text as paid, ends_on::text as ends, anchor_day, status::text as status from memberships where id = $1`, [kid.membership]);
const charged = (kid: Kid) => world.charges.filter(row => row.profile === kid.profile).map(row => `${row.at} ${row.cents}`);
const admin = { role: 'admin', email: 'lead@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as unknown as Actor;
const staff = (path: string, body: Record<string, unknown>) => handleStaffFamilyHolds({
  method: 'POST', parts: ['v1', 'family-holds', ...path.split('/')], search: new URLSearchParams(), actor: admin, body, pool: world.pool as any, now: noon(),
}) as Promise<{ status: number; body: any }>;
const staffHold = (kid: Kid, startOn: string, endOn: string, billingMode?: string) =>
  freezeMembership(world.pool as any, ENV as any, { actor: admin, membershipId: kid.membership, startOn, endOn, reason: 'travel', billingMode } as any);
/** Every row a hold may touch, to prove that nothing was left behind. */
const trace = async (kid: Kid) => JSON.stringify([
  await world.rows(`select id, crm_next_bill_on::text, gymdesk_next_bill_on::text, crm_date_owned, crm_billed_through_on::text, amount_cents, paid_through_on::text from imported_billing_schedules where membership_id = $1`, [kid.membership]),
  await world.rows(`select status, next_bill_on::text, paid_through_on::text, ends_on::text, anchor_day from memberships where id = $1`, [kid.membership]),
]);

test('monthly: the payment before the hold is charged, two in the middle are not, and the rest follow at the same price', async () => {
  const kid = await world.kid({ dueOn: '2027-02-01', cents: 17900 });
  const seen = await preview(kid, '2027-02-10', { length: 'cycle' });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.deepEqual([seen.body.preview.lastDay, seen.body.preview.returnOn, seen.body.preview.days], ['2027-04-20', '2027-04-21', 70]);
  const plan = seen.body.preview.effect.plans[0];
  assert.deepEqual(plan.stillCharged, [{ on: '2027-02-01', amountCents: 17900 }]);
  assert.deepEqual(plan.notCharged, ['2027-03-01', '2027-04-01', '2027-05-01']);
  assert.deepEqual(plan.next, { on: '2027-05-10', amountCents: 17900, priceCents: 17900, creditCents: 0, payInPerson: false });
  assert.match(seen.body.preview.text.payments.join(' '), /Before the hold you still pay \$179\.00 on February 1, 2027\. Nothing is charged on March 1, 2027, April 1, 2027, and May 1, 2027\. The next payment after that is \$179\.00 on May 10, 2027/);
  assert.equal((await world.one(`select count(*)::int as n from family_holds`)).n, 0, 'a preview saves nothing');

  const done = await place(kid, '2027-02-10', { length: 'cycle' });
  assert.equal(done.status, 201);
  assert.deepEqual(done.body.result.effect, seen.body.preview.effect, 'what was shown is what was done');
  await world.through('2027-01-25', '2027-06-12');
  assert.deepEqual(charged(kid), ['2027-02-01 17900', '2027-05-10 17900', '2027-06-10 17900']);
  assert.equal((await member(kid)).status, 'active');
});

test('every 4 weeks: the same days are moved, and the rhythm goes on from there', async () => {
  const kid = await world.kid({ dueOn: '2027-01-22', cadence: 'every_4_weeks', cents: 14900 });
  const done = await place(kid, '2027-01-20', { length: 'month' });
  assert.deepEqual([done.status, done.body.hold.lastDay, done.body.result.days], [201, '2027-02-19', 31]);
  assert.deepEqual(done.body.result.effect.plans[0].notCharged, ['2027-01-22', '2027-02-19']);
  await world.through('2027-01-19', '2027-03-25');
  assert.deepEqual(charged(kid), ['2027-02-22 14900', '2027-03-22 14900']);
});

test('a bill due on the first day, on the last day, and on the day after the hold', async () => {
  const first = await world.kid({ dueOn: '2027-02-01' });
  const last = await world.kid({ dueOn: '2027-02-28' });
  const next = await world.kid({ dueOn: '2027-03-01', anchor: 1 });
  for (const kid of [first, last, next]) assert.equal((await place(kid, '2027-02-01', { returnOn: '2027-03-01' })).status, 201);
  await world.through('2027-01-31', '2027-04-02');
  assert.deepEqual(charged(first), ['2027-03-01 10000', '2027-04-01 10000']);
  assert.deepEqual(charged(last), ['2027-03-28 10000'], '28 days later, like everybody else');
  assert.deepEqual(charged(next), ['2027-03-29 10000'], 'four weeks were already paid when the hold began');
});

test('a month that was already charged is not given away or charged twice: the unused days come after the hold', async () => {
  const kid = await world.kid({ dueOn: '2027-01-20' });
  await world.pool.query(`update memberships set paid_through_on = '2027-01-19' where id = $1`, [kid.membership]);
  await world.through('2027-01-18', '2027-01-20');
  assert.deepEqual(charged(kid), ['2027-01-20 10000']);
  // GymDesk's file says the month is paid.
  await world.pool.query(`update memberships set paid_through_on = '2027-02-19' where id = $1`, [kid.membership]);
  assert.equal((await place(kid, '2027-01-30', { returnOn: '2027-03-01' })).status, 201);
  // 30 days on hold. 21 paid days were left on Jan 30, so the next bill is 21 days after the return.
  const now = await member(kid);
  assert.deepEqual([now.next, now.paid], ['2027-03-22', '2027-03-21']);
  await world.through('2027-01-21', '2027-04-23');
  assert.deepEqual(charged(kid), ['2027-01-20 10000', '2027-03-22 10000', '2027-04-22 10000']);
});

test('add-on plans on the same student go on hold with the main one', async () => {
  const kid = await world.kid({ dueOn: '2027-02-05', planName: 'Standard' });
  const extra = await world.kid({ family: kid.family, dueOn: '2027-02-12', planName: 'Sparring add-on', cents: 2500, card: false });
  await world.pool.query(`update membership_members set member_id = $2 where membership_id = $1`, [extra.membership, kid.member]);
  const done = await place(kid, '2027-02-01', { length: 'month' });
  assert.equal(done.status, 201);
  assert.deepEqual(done.body.result.effect.plans.map((row: any) => [row.plan, row.next.on]).sort(), [['Sparring add-on', '2027-03-12'], ['Standard', '2027-03-05']]);
  await world.through('2027-01-31', '2027-03-13');
  assert.deepEqual(world.charges.map(row => `${row.at} ${row.cents}`), ['2027-03-05 10000', '2027-03-12 2500']);
});

test('a credit that is waiting is used on the first payment after the hold, once', async () => {
  const kid = await world.kid({ dueOn: '2027-02-05' });
  const own = await world.kid({ dueOn: '2027-02-05' });
  const credit = (row: Kid, extra: string, values: unknown[]) => world.pool.query(
    `insert into tuition_credits (family_id, member_id, location_id, amount_cents, remaining_cents, reason, note${extra ? ', schedule_id, due_on' : ''})
     values ($1, $2, 'waunakee', 4000, 4000, 'manual_staff', 'Helped at camp'${extra})`, [row.family, row.member, ...values]);
  await credit(kid, '', []);
  // This one was added for the payment that the hold moves.
  await credit(own, ", $3, '2027-02-05'", [own.schedule]);
  for (const row of [kid, own]) {
    const done = await place(row, '2027-02-01', { length: 'month' });
    assert.deepEqual(done.body.result.effect.plans[0].next, { on: '2027-03-05', amountCents: 6000, priceCents: 10000, creditCents: 4000, payInPerson: false });
  }
  await world.through('2027-02-04', '2027-04-06');
  for (const row of [kid, own]) assert.deepEqual(charged(row), ['2027-03-05 6000', '2027-04-05 10000']);
});

test('a 6-month plan and a student prepaid for 2027 are moved by the same number of days', async () => {
  const half = await world.kid({ dueOn: '2027-06-01', cadence: 'every_6_months', cents: 90000 });
  const year = await world.kid({ dueOn: '2028-01-01', cents: 20900 });
  await world.pool.query(`update memberships set paid_through_on = '2027-12-31' where id = $1`, [year.membership]);
  await world.pool.query(`update imported_billing_schedules set paid_through_on = '2027-12-31' where id = $1`, [year.schedule]);
  assert.equal((await place(half, '2027-02-01', { returnOn: '2027-03-13' })).status, 201);
  const done = await place(year, '2027-07-01', { length: 'cycle' });
  assert.deepEqual(done.body.result.effect.plans[0].notCharged, ['2028-01-01', '2028-02-01', '2028-03-01']);
  assert.equal(done.body.result.effect.plans[0].next.on, '2028-03-11');
  assert.deepEqual([await world.nextBill(half), await world.nextBill(year)], ['2027-07-11', '2028-03-11']);
  assert.deepEqual((await member(year)).paid, '2028-03-10');
  await world.at('2027-07-11').run();
  assert.deepEqual(charged(half), ['2027-07-11 90000']);
  assert.deepEqual(charged(year), []);
  await world.startOn('waunakee', '2028-03-01');
  await world.through('2028-03-09', '2028-04-12');
  assert.deepEqual(charged(year), ['2028-03-11 20900', '2028-04-11 20900']);
});

test('one child on hold leaves the other one’s payment alone, date and price', async () => {
  const kid = await world.kid({ dueOn: '2027-02-05' });
  const other = await world.kid({ family: kid.family, dueOn: '2027-02-05', cents: 8900, card: false });
  const was = await trace(other);
  assert.equal((await place(kid, '2027-02-01', { length: 'month' })).status, 201);
  assert.equal(await trace(other), was);
  await world.through('2027-02-04', '2027-03-06');
  assert.deepEqual(world.charges.map(row => `${row.at} ${row.cents}`).sort(), ['2027-02-05 8900', '2027-03-05 10000', '2027-03-05 8900']);
});

test('a membership several children share goes on hold for all of them, once, and uses the year for each', async () => {
  const kid = await world.kid({ dueOn: '2027-02-05', name: 'Ana' });
  const sibling = (await world.one(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Bo', 'Sample', 'active') returning id::text as id`, [kid.family])).id;
  await world.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [kid.membership, sibling]);
  const done = await place(kid, '2027-02-01', { length: 'month' });
  assert.deepEqual(done.body.result.students.map((row: any) => row.firstName).sort(), ['Ana', 'Bo']);
  assert.equal((await world.one(`select count(*)::int as n from holds`)).n, 1);
  assert.equal(await world.nextBill(kid), '2027-03-05');
  const again = await place({ ...kid, member: sibling }, '2027-08-01', { length: 'month' });
  assert.deepEqual([again.status, again.body.error.code], [409, 'year_used']);
  // Shared with somebody in another household: staff set it up.
  const stranger = await world.kid({ dueOn: '2027-02-05' });
  const mixed = await world.kid({ dueOn: '2027-02-05' });
  await world.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [mixed.membership, stranger.member]);
  assert.equal((await place(mixed, '2027-02-01', { length: 'month' })).body.error.code, 'shared_membership');
});

test('a date and a price the CRM owns: the date moves from the CRM’s date, the price stays', async () => {
  const kid = await world.kid({ dueOn: '2027-01-15' });
  await world.pool.query(`update imported_billing_schedules set crm_next_bill_on = '2027-02-18', crm_date_owned = true, crm_amount_owned = true, amount_cents = 12345 where id = $1`, [kid.schedule]);
  await place(kid, '2027-02-01', { length: 'month' });
  await world.through('2027-02-17', '2027-04-19');
  assert.deepEqual(charged(kid), ['2027-03-18 12345', '2027-04-18 12345']);
});

test('the return date brings the student back with nobody touching it, and with the finishing job turned off', async () => {
  const kid = await world.kid({ dueOn: '2027-02-05' });
  await place(kid, '2027-02-01', { length: 'month' });
  await world.pool.query(`update recurring_billing_config set finish_memberships = false`);
  await world.through('2027-02-01', '2027-03-05');
  assert.deepEqual(charged(kid), ['2027-03-05 10000']);
  const page = await handleFamilyHolds({ method: 'GET', parts: ['v1', 'me', 'holds'], actor: await parent(kid), body: {}, pool: world.pool as any, env: ENV as any, now: noon() }) as any;
  assert.equal(page.body.students[0].holds[0].state, 'over');
});

test('across New Year it is one hold in the year it starts, and the next year’s cannot follow straight on', async () => {
  await world.at('2027-11-01');
  const kid = await world.kid({ dueOn: '2027-12-15', cents: 20000 });
  assert.equal((await place(kid, '2027-12-10', { length: 'cycle' })).status, 201);
  assert.equal(await world.nextBill(kid), '2028-02-23');
  assert.equal((await place(kid, '2028-02-18', { length: 'month' })).body.error.code, 'too_close', 'the day after');
  assert.equal((await place(kid, '2028-03-18', { length: 'month' })).body.error.code, 'too_close', 'thirty days have to be between them');
  assert.equal((await place(kid, '2028-03-19', { length: 'month' })).status, 201);
  // And the other way around: a hold in front of one that is already planned.
  const early = await world.kid({ dueOn: '2027-12-15' });
  assert.equal((await place(early, '2028-01-05', { length: 'month' })).status, 201);
  assert.equal((await place(early, '2027-11-20', { returnOn: '2028-01-02' })).body.error.code, 'too_close');
});

test('two bills and two holds in a row are each moved once', async () => {
  const kid = await world.kid({ dueOn: '2027-02-05' });
  await place(kid, '2027-02-01', { length: 'month' });
  for (let i = 0; i < 3; i += 1) await world.at('2027-02-10').run();
  assert.equal(await world.nextBill(kid), '2027-03-05');
  await world.through('2027-03-01', '2027-12-20');
  assert.equal((await place(kid, '2028-01-01', { length: 'month' })).status, 201);
  assert.equal(await world.nextBill(kid), '2028-02-05');
  await world.through('2027-12-21', '2028-02-06');
  assert.equal(charged(kid).at(-1), '2028-02-05 10000');
  assert.equal(charged(kid).length, 11, 'March to December, and February');
});

test('taking it back before it starts leaves every bill date as it was', async () => {
  const cases = [
    await world.kid({ dueOn: '2027-02-05' }),
    await world.kid({ dueOn: '2027-01-31', anchor: 31 }),
    await world.kid({ dueOn: '2027-01-15' }),
    await world.kid({ dueOn: '2028-01-01' }),
  ];
  await world.pool.query(`update memberships set paid_through_on = '2027-12-31', ends_on = '2028-06-30' where id = $1`, [cases[3].membership]);
  for (const kid of cases) {
    const was = await trace(kid);
    const done = await place(kid, '2027-01-28', { length: 'month' });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.notEqual(await trace(kid), was);
    const back = await ask(kid, `${done.body.hold.id}/withdraw`, {});
    assert.equal(back.status, 200);
    assert.deepEqual(back.body.students[0].holds, []);
    assert.equal(await trace(kid), was);
    assert.equal((await ask(kid, `${done.body.hold.id}/withdraw`, {})).status, 200, 'twice is the same as once');
    assert.equal((await place(kid, '2027-01-28', { length: 'month' })).status, 201, 'the year is free again');
  }
  // One that has started stays.
  await world.at('2027-01-28');
  const id = (await world.one(`select id::text as id from family_holds where member_id = $1 and withdrawn_at is null`, [cases[0].member])).id;
  const late = await ask(cases[0], `${id}/withdraw`, {});
  assert.deepEqual([late.status, late.body.error.code], [409, 'started']);
  assert.match(late.body.error.message, /Email us at waunakee@example\.test to come back early/);
});

test('staff bring a student back early: the bill, the paid days, and the end date all give the unused days back', async () => {
  const kid = await world.kid({ dueOn: '2027-02-15' });
  await world.pool.query(`update memberships set paid_through_on = '2027-02-14', ends_on = '2027-12-31' where id = $1`, [kid.membership]);
  const done = await place(kid, '2027-02-01', { length: 'cycle' });
  assert.deepEqual(await member(kid), { next: '2027-04-26', paid: '2027-04-25', ends: '2028-03-10', anchor_day: 26, status: 'active' });
  await world.at('2027-02-20');
  const back = await staff(`${done.body.hold.id}/change`, { returnOn: '2027-02-20' });
  assert.deepEqual([back.body.hold.state, back.body.hold.changedByStaff], ['over', true]);
  // 19 days on hold.
  assert.deepEqual(await member(kid), { next: '2027-03-06', paid: '2027-03-05', ends: '2028-01-19', anchor_day: 6, status: 'active' });
  await world.through('2027-02-20', '2027-04-07');
  assert.deepEqual(charged(kid), ['2027-03-06 10000', '2027-04-06 10000']);
});

test('the staff hold routes on a family hold do not move the paid days twice either', async () => {
  const kid = await world.kid({ dueOn: '2028-01-01', planName: 'Prepaid' });
  await world.pool.query(`update memberships set paid_through_on = '2027-12-31', ends_on = '2027-12-31' where id = $1`, [kid.membership]);
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  // The staff routes read the real clock.
  await world.at(today);
  await world.startOn('waunakee', addDays(today, -60));
  const startOn = addDays(today, 20);
  const done = await place(kid, startOn, { length: 'cycle' });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  const token = world.login();
  const resumeOn = addDays(startOn, 40);
  const res = await world.call(token, 'POST', `/v1/memberships/${kid.membership}/resume`, { endOn: resumeOn });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const now = await member(kid);
  assert.deepEqual([now.paid, now.ends, now.next], [addDays('2027-12-31', 40), addDays('2027-12-31', 40), addDays('2028-01-01', 40)]);
  // Staff cannot lay a second hold over it by accident.
  await assert.rejects(freezeMembership(world.pool as any, ENV as any, { actor: admin, membershipId: kid.membership, startOn: addDays(startOn, 5), endOn: addDays(startOn, 9) }), { code: 'hold_overlap' });
  // Nor by approving the same wish from the public form.
  const { id } = await world.one(
    `insert into hold_cancel_requests (kind, membership_id, location_id, received_on, requested_on, hold_end_on, reason)
     values ('hold', $1, 'waunakee', $2, $3, $4, 'travel') returning id::text as id`, [kid.membership, today, addDays(startOn, 5), addDays(startOn, 35)]);
  const approved = await decideHoldCancelRequest(world.pool as any, ENV as any, { actor: admin, requestId: id, decision: 'approved', today }).catch(err => ({ status: err.status, body: err }));
  assert.equal(approved.status, 409);
  assert.match(JSON.stringify(approved.body), /hold_overlap/);
});

test('a declined payment from before the hold stays owed and the hold says so', async () => {
  const kid = await world.kid({ dueOn: '2027-01-05' });
  world.answers.set(kid.profile, ['decline', 'decline', 'decline']);
  await world.at('2027-01-05').run();
  const seen = await preview(kid, '2027-01-20', { length: 'month' });
  assert.equal(seen.body.preview.effect.owedCents, 10000);
  assert.match(seen.body.preview.text.keeps.join(' '), /The \$100\.00 you already owe is still due/);
  await place(kid, '2027-01-20', { length: 'month' });
  await world.through('2027-01-19', '2027-02-10');
  assert.equal((await world.item(kid, '2027-01-05')).status === 'waived', false);
  assert.equal(await world.ledger(kid, '2027-01-05'), 'failed');
});

test('while GymDesk drafts the tuition nothing is promised, and staff have to freeze it there', async () => {
  await world.pool.query(`update merchant_accounts set billing_start_on = null where location_id = 'waunakee'`);
  const kid = await world.kid({ dueOn: '2027-02-05' });
  const seen = await preview(kid, '2027-02-01', { length: 'month' });
  assert.deepEqual([seen.body.preview.effect.billedHere, seen.body.preview.effect.plans], [false, []]);
  const said = JSON.stringify(seen.body.preview.text);
  assert.match(said, /The school will confirm which payments stop/);
  assert.doesNotMatch(said, /Nothing is charged|next payment is|price stays/);
  const done = await place(kid, '2027-02-01', { length: 'month' });
  assert.equal(done.body.hold.payments, 'waiting');
  assert.match(done.body.hold.takeBack, /^If the school has already paused your payments, it has to start them again/);
  assert.equal(await world.nextBill(kid), '2027-02-05', 'the bill date is still GymDesk’s');
  assert.match(done.body.message, /still has to pause your payments and will confirm/);
  const id = done.body.hold.id;
  const ticked = await staff(`${id}/gymdesk`, { done: true });
  assert.deepEqual([ticked.body.hold.gymdesk.task, ticked.body.hold.gymdesk.doneBy], ['freeze', 'lead@example.test']);
  // GymDesk's file now has the frozen date in it, and the CRM takes it.
  await gymdeskLoad(kid, '2027-03-05');
  assert.equal(await world.nextBill(kid), '2027-03-05');
  // A new return date means GymDesk has the wrong one again.
  assert.equal((await staff(`${id}/change`, { returnOn: '2027-03-08' })).body.hold.gymdesk.doneAt, null);
  await staff(`${id}/gymdesk`, { done: true });
  // Taken back after it was frozen there: it has to be unfrozen there.
  const back = await ask(kid, `${id}/withdraw`, {});
  assert.match(back.body.message, /If the school already paused your payments, it still has to start them again/);
  assert.equal((await ask(kid, `${id}/withdraw`, {})).body.message, back.body.message, 'the same answer when it is sent twice');
  const open = await handleStaffFamilyHolds({ method: 'GET', parts: ['v1', 'family-holds'], search: new URLSearchParams(), actor: admin, body: {}, pool: world.pool as any, now: noon() }) as any;
  assert.deepEqual(open.body.holds.map((row: any) => [row.state, row.gymdesk.task, row.gymdesk.doneAt]), [['withdrawn', 'unfreeze', null]]);
});

test('the school starts billing here during the hold: the first bill is after the hold, not twice moved', async () => {
  await world.pool.query(`update merchant_accounts set billing_start_on = null where location_id = 'waunakee'`);
  const kid = await world.kid({ dueOn: '2027-01-05' });
  const done = await place(kid, '2027-01-20', { length: 'cycle' });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  // GymDesk drafted January, froze the student, and its file says so.
  await world.gymdeskPaid(kid, '2027-01-05');
  await gymdeskLoad(kid, '2027-04-16');
  await world.startOn('waunakee', '2027-02-01');
  await world.through('2027-02-01', '2027-05-17');
  assert.deepEqual(charged(kid), ['2027-04-16 10000', '2027-05-16 10000']);
});

// ---- What GymDesk's date says, once a school starts billing here -------------

/** What a whole-school load writes for one student. */
const gymdeskLoad = (kid: Kid, next: string, over: { paidThrough?: string; holds?: Array<{ startOn: string; endOn: string }> } = {}) => withTx(world.pool as any, async client => {
  // The export only knows numbers.
  const id = String(700000 + Number(kid.gymdesk.replace(/\D/g, '')) % 100000);
  for (const table of ['memberships', 'imported_billing_schedules', 'imported_payments']) await client.query(`update ${table} set gymdesk_member_id = $2 where gymdesk_member_id = $1`, [kid.gymdesk, id]);
  kid.gymdesk = id;
  await client.query(`update members set firebase_student_key = $2 where id = $1`, [kid.member, 'waunakee:' + id]);
  const line = {
    memberId: id, firstName: kid.name, lastName: 'Sample', status: 'active', joined: '2025-01-01', rank: '', email: `x${id}@example.test`, locationId: 'waunakee', plan: 'Standard', amountCents: 10000,
    nextBillOn: next, paidThroughOn: over.paidThrough ?? null, prepaid: false, discountBps: 0, discountBlank: true, billingCadence: 'monthly', lastPaidOn: null, manualPayment: false, cardOnFile: true,
    autopayMethod: 'card', paymentMethodOnFile: true, noPaymentMethod: false, firebaseFamilyId: null, firebaseFamilyScheme: '', firebaseStudentKey: 'waunakee:' + id, subscriptionId: 'sub-' + id, explicitNextBillOn: next, anchorDay: null,
  };
  await importStaging(client as any, { members: [line], profiles: [], holds: (over.holds || []).map(row => ({ memberId: id, reason: 'travel', ...row })), waivers: [], rejected: [] } as any);
  await importBillingSchedules(client as any, { matchLine: true, schedules: [{
    memberId: id, planName: 'Standard', amountCents: 10000, frequency: 'monthly', nextBillOn: next, paymentMethodType: 'card', status: 'active', discountBps: 0, locationId: 'waunakee', locationName: 'LVLUP Waunakee', subscriptionId: 'sub-' + id, anchorDay: null,
  }] } as any);
  await fillMonthEndAnchors(client as any, 'waunakee');
});
const gymdeskSchool = async () => { await world.pool.query(`update merchant_accounts set billing_start_on = null where location_id = 'waunakee'`); await world.at('2027-01-20'); };
const holdRows = (kid: Kid) => world.rows(`select start_on::text as s, end_on::text as e, status::text as status from holds where membership_id = $1 order by start_on`, [kid.membership]);
const waiting = (kid: Kid, on: string) => planBillingRun(world.pool as any, { on, locationIds: ['waunakee'], scheduleIds: [kid.schedule] }).then(plan => plan.lines.map(line => [line.dueOn, line.action, line.reason]));

test('a forecast over several months counts from the new billing day, like the daily run', async () => {
  const kid = await world.kid({ dueOn: '2027-02-05' });
  await place(kid, '2027-02-10', { length: 'cycle' });
  const { lines } = await planBillingRun(world.pool as any, { on: '2027-08-20', since: '2027-01-01', locationIds: ['waunakee'], scheduleIds: [kid.schedule] });
  assert.deepEqual(lines.filter(line => line.reason !== 'on_hold').map(line => line.dueOn), ['2027-02-05', '2027-05-14', '2027-06-14', '2027-07-14', '2027-08-14']);
  await world.through('2027-02-01', '2027-08-20');
  assert.deepEqual(charged(kid).map(row => row.slice(0, 10)), ['2027-02-05', '2027-05-14', '2027-06-14', '2027-07-14', '2027-08-14']);
});

test('a school starts billing here after a hold GymDesk carried out: held and other students are charged on GymDesk’s next date', async () => {
  // How GymDesk went on after the hold of Feb 10 to Apr 20: the days moved, on the day back, a week later, or on the old day.
  const cases = [
    [['2027-05-14'], '2027-06-14'], [['2027-04-21', '2027-05-21'], '2027-06-21'], [['2027-04-28', '2027-05-28'], '2027-06-28'], [['2027-05-05'], '2027-06-05'],
  ] as const;
  for (const [paid, next] of cases) {
    await gymdeskSchool();
    const kid = await world.kid({ dueOn: '2027-02-05', anchor: 5 });
    const plain = await world.kid({ dueOn: '2027-02-05' });
    const done = await place(kid, '2027-02-10', { length: 'cycle' });
    await staff(`${done.body.hold.id}/gymdesk`, { done: true });
    for (const row of [kid, plain]) {
      for (const on of ['2027-02-05', ...paid]) await world.gymdeskPaid(row, on);
      await gymdeskLoad(row, next);
      assert.equal(await world.nextBill(row), next);
    }
    await world.startOn('waunakee', '2027-06-01');
    await world.through('2027-06-01', '2027-08-30');
    const days = charged(plain);
    assert.equal(days[0], `${next} 10000`);
    assert.equal(days.length, 3);
    assert.deepEqual(charged(kid), days, `GymDesk took ${paid.join()}`);
  }
});

test('GymDesk’s date from before the hold is moved here, once, also when the freeze is ticked', async () => {
  for (const tick of [false, true]) {
    await gymdeskSchool();
    const kid = await world.kid({ dueOn: '2027-02-05' });
    await world.pool.query(`update memberships set paid_through_on = '2027-02-04' where id = $1`, [kid.membership]);
    const done = await place(kid, '2027-02-10', { length: 'cycle' });
    if (tick) await staff(`${done.body.hold.id}/gymdesk`, { done: true });
    await world.gymdeskPaid(kid, '2027-02-05');
    // GymDesk still lists the date on hold.
    await gymdeskLoad(kid, '2027-03-05', { paidThrough: '2027-03-04' });
    await world.startOn('waunakee', '2027-03-01');
    await world.through('2027-03-01', '2027-06-15');
    assert.deepEqual(charged(kid), ['2027-05-14 10000', '2027-06-14 10000']);
    assert.equal((await member(kid)).paid, '2027-05-13', 'the paid days that were left moved with it');
  }
  // The first bill falls after the hold. It moves by the same days here as at a school the CRM bills.
  await gymdeskSchool();
  const later = await world.kid({ dueOn: '2027-03-01' });
  await place(later, '2027-02-01', { returnOn: '2027-03-01' });
  await world.startOn('waunakee', '2027-02-25');
  await world.through('2027-02-25', '2027-04-02');
  assert.deepEqual(charged(later), ['2027-03-29 10000']);
});

test('a hold nobody ticked in GymDesk, with payments taken since: the first bill waits for a person', async () => {
  await gymdeskSchool();
  const kid = await world.kid({ dueOn: '2027-02-05' });
  const done = await place(kid, '2027-02-10', { length: 'cycle' });
  for (const on of ['2027-02-05', '2027-04-28', '2027-05-28']) await world.gymdeskPaid(kid, on);
  await gymdeskLoad(kid, '2027-06-28');
  await world.startOn('waunakee', '2027-06-01');
  await world.through('2027-06-01', '2027-07-10');
  assert.deepEqual(charged(kid), []);
  assert.deepEqual(await waiting(kid, '2027-07-10'), [['2027-06-28', 'decide', 'gymdesk_hold']], 'however late it is, it waits');
  // Staff pick the day. That answers it for good.
  await withTx(world.pool as any, client => moveBillingDay(client as any, { scheduleId: kid.schedule, to: '2027-07-12' }));
  await world.through('2027-07-11', '2027-08-13');
  assert.deepEqual(charged(kid), ['2027-07-12 10000', '2027-08-12 10000']);

  // Or they tick the freeze, and the bill goes out on GymDesk's date.
  await gymdeskSchool();
  const other = await world.kid({ dueOn: '2027-02-05' });
  const held = await place(other, '2027-02-10', { length: 'cycle' });
  for (const on of ['2027-02-05', '2027-04-28', '2027-05-28']) await world.gymdeskPaid(other, on);
  await gymdeskLoad(other, '2027-06-28');
  await world.startOn('waunakee', '2027-06-01');
  await world.at('2027-06-28').run();
  assert.deepEqual(charged(other), []);
  await staff(`${held.body.hold.id}/gymdesk`, { done: true });
  await world.through('2027-06-29', '2027-07-28');
  assert.deepEqual(charged(other), ['2027-06-29 10000', '2027-07-28 10000']);
  assert.equal(done.status, 201);
});

test('a GymDesk file with a paid-through date loads for a student whose bill date the CRM keeps', async () => {
  await gymdeskSchool();
  const kid = await world.kid({ dueOn: '2027-02-05' });
  await place(kid, '2027-02-10', { length: 'cycle' });
  await gymdeskLoad(kid, '2027-06-21', { paidThrough: '2027-06-20' });
  assert.deepEqual([await world.nextBill(kid), (await member(kid)).paid], ['2027-06-21', '2027-06-20']);
  // Here the CRM keeps an older date, so a later paid-through date is not taken.
  const owned = await world.kid({ dueOn: '2027-02-05' });
  await world.pool.query(`update imported_billing_schedules set crm_date_owned = true where id = $1`, [owned.schedule]);
  await gymdeskLoad(owned, '2027-06-21', { paidThrough: '2027-06-20' });
  assert.deepEqual([await world.nextBill(owned), (await member(owned)).paid], ['2027-02-05', null]);
  await gymdeskLoad(owned, '2027-06-21', { paidThrough: '2027-02-04' });
  assert.equal((await member(owned)).paid, '2027-02-04');
});

test('GymDesk’s copy of the family’s hold is the same hold, and two rows for the same days move the bill once', async () => {
  const kid = await world.kid({ dueOn: '2027-02-05' });
  await place(kid, '2027-02-01', { length: 'month' });
  await gymdeskLoad(kid, '2027-02-05', { holds: [{ startOn: '2027-02-02', endOn: '2027-03-01' }, { startOn: '2027-06-01', endOn: '2027-06-20' }] });
  assert.deepEqual((await holdRows(kid)).map(row => row.s), ['2027-02-01', '2027-06-01'], 'only the one for other days is added');
  for (const [startOn, endOn] of [['2027-02-02', '2027-03-01'], ['2027-01-31', '2027-03-01'], ['2027-02-02', '2027-02-28']]) {
    await world.at('2027-01-01');
    const twice = await world.kid({ dueOn: '2027-02-05' });
    await place(twice, '2027-02-01', { length: 'month' });
    // A row an earlier load left behind.
    await world.pool.query(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, $2, $3, 'travel', 'approved')`, [twice.membership, startOn, endOn]);
    await world.at('2027-03-02');
    await endFinishedHolds(world.pool as any, '2027-03-02');
    assert.equal(await world.nextBill(twice), '2027-03-05');
    await world.through('2027-03-02', '2027-04-06');
    assert.deepEqual(charged(twice), ['2027-03-05 10000', '2027-04-05 10000']);
  }
});

// ---- Staff changes around a family's hold ------------------------------------

/** The staff routes read the real clock. */
const now = async () => {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  await world.startOn('waunakee', addDays(today, -60));
  await world.at(today);
  return today;
};

test('the pipeline’s hold today leaves the family’s coming hold alone, and refuses one that runs into it', async () => {
  const t = await now();
  const kid = await world.kid({ dueOn: addDays(t, 45) });
  const done = await place(kid, addDays(t, 40), { length: 'cycle' });
  const promised = done.body.result.effect.plans[0].next.on;
  const family = { s: addDays(t, 40), e: addDays(t, 109), status: 'approved' };
  const pipe = (action: string, body: Record<string, unknown>) => world.call(world.login(), 'POST', '/v1/members/pipeline/' + action, { memberId: kid.member, ...body });
  for (const resumeOn of [addDays(t, 50), undefined]) {
    const res = await pipe('hold', { reason: 'travel', resumeOn });
    assert.deepEqual([res.status, res.body.error?.code], [409, 'hold_overlap']);
  }
  assert.equal((await world.one(`select status from members where id = $1`, [kid.member])).status, 'active');
  assert.equal((await pipe('hold', { reason: 'travel', resumeOn: addDays(t, 10) })).status, 200);
  assert.deepEqual(await holdRows(kid), [{ s: t, e: addDays(t, 9), status: 'active' }, family]);
  assert.equal(await world.nextBill(kid), promised);
  // Back early: only the hold that has started ends.
  assert.equal((await pipe('resume', {})).status, 200);
  assert.deepEqual((await holdRows(kid)).filter(row => row.status !== 'denied'), [family]);
  await world.through(addDays(t, 1), addDays(t, 60));
  assert.deepEqual(charged(kid), [], 'nothing is charged in the hold the family was promised');
});

test('resume without saying which hold ends the one running today, never the family’s coming one', async () => {
  const t = await now();
  const kid = await world.kid({ dueOn: addDays(t, 45) });
  assert.equal((await place(kid, addDays(t, 40), { length: 'cycle' })).status, 201);
  const promised = await world.nextBill(kid);
  const resume = () => world.call(world.login(), 'POST', `/v1/memberships/${kid.membership}/resume`, {});
  assert.deepEqual([(await resume()).body.idempotent, (await holdRows(kid)).length], [true, 1], 'nothing is running');
  assert.equal((await world.call(world.login(), 'POST', `/v1/memberships/${kid.membership}/freeze`, { startOn: t, endOn: addDays(t, 20), reason: 'medical' })).status, 201);
  assert.equal((await resume()).status, 200);
  assert.deepEqual((await holdRows(kid)).map(row => [row.s, ['approved', 'active'].includes(row.status)]), [[t, false], [addDays(t, 40), true]]);
  assert.equal(await world.nextBill(kid), promised);
});

test('resume on a hold that is already over gives no extra days', async () => {
  const t = await now();
  await world.startOn('waunakee', addDays(t, -120));
  await world.pool.query(`update recurring_billing_config set finish_memberships = false`);
  await world.at(addDays(t, -80));
  const kid = await world.kid({ dueOn: addDays(t, 200) });
  await world.pool.query(`update memberships set paid_through_on = $2::date, ends_on = $2::date where id = $1`, [kid.membership, addDays(t, 199)]);
  assert.equal((await place(kid, addDays(t, -70), { length: 'month' })).status, 201);
  const was = await member(kid);
  const holds = await holdRows(kid);
  await world.at(t);
  const later = await world.call(world.login(), 'POST', `/v1/memberships/${kid.membership}/resume`, { endOn: addDays(t, 5) });
  assert.deepEqual([later.status, later.body.error?.code], [409, 'hold_over']);
  assert.equal((await world.call(world.login(), 'POST', `/v1/memberships/${kid.membership}/resume`, {})).status, 200);
  assert.deepEqual(await member(kid), was);
  assert.deepEqual((await holdRows(kid)).map(row => row.e), holds.map(row => row.e));
});

test('a payment staff moved by hand stays there when the hold ends, and staff are told when they change the hold', async () => {
  const kid = await world.kid({ dueOn: '2027-02-05' });
  const done = await place(kid, '2027-02-01', { length: 'month' });
  const id = done.body.hold.id;
  await withTx(world.pool as any, client => moveBillingDay(client as any, { scheduleId: kid.schedule, to: '2027-03-20' }));
  const refused = await ask(kid, `${id}/withdraw`, {});
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'payment_changed']);
  assert.match(refused.body.error.message, /Email us at waunakee@example\.test/);
  await world.at('2027-02-10');
  const shorter = await staff(`${id}/change`, { returnOn: '2027-02-20' });
  assert.match(shorter.body.note, /The next payment stays on March 20, 2027, because staff picked that day/);
  await world.at('2027-03-01');
  await endFinishedHolds(world.pool as any, '2027-03-01');
  assert.equal(await world.nextBill(kid), '2027-03-20');
  await world.through('2027-03-01', '2027-04-21');
  assert.deepEqual(charged(kid), ['2027-03-20 10000', '2027-04-20 10000']);
  // Without a change by hand nobody is told anything, and the date goes back as before.
  await world.at('2027-01-01');
  const plain = await world.kid({ dueOn: '2027-02-05' });
  const hold = await place(plain, '2027-02-01', { length: 'month' });
  assert.equal((await staff(`${hold.body.hold.id}/change`, { cancel: true })).body.note, null);
  assert.equal(await world.nextBill(plain), '2027-02-05');
});

test('a payment staff agreed to skip is not lost: the hold cannot move it until that change is undone', async () => {
  const kid = await world.kid({ dueOn: '2027-02-05' });
  const { id } = (await place(kid, '2027-02-01', { length: 'month' })).body.hold;
  await world.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, skip, created_by) values ($1, '2027-03-05', 10000, true, 'lead@example.test')`, [kid.membership]);
  const back = await ask(kid, `${id}/withdraw`, {});
  assert.deepEqual([back.status, back.body.error.code], [409, 'payment_changed']);
  await assert.rejects(staff(`${id}/change`, { cancel: true }), { code: 'payment_changed' });
  await world.at('2027-02-15');
  await assert.rejects(staff(`${id}/change`, { returnOn: '2027-02-15' }), (err: any) => err.code === 'payment_changed' && /payment due on March 5, 2027/.test(err.message));
  assert.equal(await world.nextBill(kid), '2027-03-05');
  await world.pool.query(`update scheduled_payment_overrides set undone_at = now()`);
  assert.equal((await staff(`${id}/change`, { returnOn: '2027-02-15' })).status, 200);
  assert.equal(await world.nextBill(kid), '2027-02-19');
});

test('a planned cancellation keeps its last day when the hold is taken back, and undoing it gives the old end date', async () => {
  const kid = await world.kid({ dueOn: '2028-01-01' });
  await world.pool.query(`update memberships set paid_through_on = '2027-12-31', ends_on = '2027-12-31' where id = $1`, [kid.membership]);
  const done = await place(kid, '2027-06-01', { length: 'cycle' });
  assert.equal((await member(kid)).ends, '2028-03-10');
  const scheduled = await scheduleCancellation(world.pool as any, ENV as any, { actor: admin, membershipId: kid.membership, effectiveOn: '2028-03-11', today: '2027-01-02' } as any);
  assert.equal(scheduled.status, 201, JSON.stringify(scheduled.body));
  assert.equal((await member(kid)).ends, '2028-03-10');
  const withdrawn = await ask(kid, `${done.body.hold.id}/withdraw`, {});
  assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.body));
  assert.equal((await member(kid)).ends, '2028-03-10');
  await undoScheduledCancellation(world.pool as any, ENV as any, { actor: admin, membershipId: kid.membership, today: '2027-01-03' } as any);
  assert.equal((await member(kid)).ends, '2027-12-31');
});

test('the preview says when a credit runs out in the hold, and when the price was going to change anyway', async () => {
  const kid = await world.kid({ dueOn: '2027-02-05' });
  const credit = (expires: string) => world.pool.query(
    `insert into tuition_credits (family_id, member_id, location_id, amount_cents, remaining_cents, reason, note, expires_on) values ($1, $2, 'waunakee', 4000, 4000, 'manual_staff', 'Helped at camp', $3)`, [kid.family, kid.member, expires]);
  await credit('2027-02-28');
  await credit('2027-12-31');
  const seen = (await preview(kid, '2027-02-01', { length: 'cycle' })).body.preview;
  assert.deepEqual(seen.effect.endingCredits, [{ amountCents: 4000, expiresOn: '2027-02-28' }], 'the other one is used on the next payment');
  assert.match(seen.text.payments.join(' '), /Your \$40\.00 credit ends on February 28, 2027, before the next payment, so it would not be used\. Email us at waunakee@example\.test first if you want to keep it\./);
  assert.ok(seen.text.keeps.includes('The hold does not change your price.'));
  assert.doesNotMatch(seen.text.keeps.join(' '), /already set to change/);

  const rise = await world.kid({ dueOn: '2027-01-23', cents: 17900 });
  await world.pool.query(`update imported_billing_schedules set rate_2027_cents = 19900, rate_effective_on = '2027-03-01', rate_source = 'test' where id = $1`, [rise.schedule]);
  const said = (await preview(rise, '2027-01-23', { length: 'cycle' })).body.preview;
  assert.match(said.text.payments.join(' '), /The next payment is \$199\.00 on April 3, 2027/);
  assert.match(said.text.keeps.join(' '), /The hold does not change your price\. Your price was already set to change to \$199\.00 on March 1, 2027\./);
});

test('taken back before staff ticked the freeze: the reminder stays until somebody has looked in GymDesk', async () => {
  await gymdeskSchool();
  const kid = await world.kid({ dueOn: '2027-02-05' });
  const { id } = (await place(kid, '2027-02-10', { length: 'month' })).body.hold;
  const list = async () => ((await handleStaffFamilyHolds({ method: 'GET', parts: ['v1', 'family-holds'], search: new URLSearchParams({ locationId: 'waunakee' }), actor: admin, body: {}, pool: world.pool as any, now: noon() })) as any)
    .body.holds.filter((row: any) => row.gymdesk && !row.gymdesk.doneAt).map((row: any) => [row.state, row.gymdesk.task]);
  assert.deepEqual(await list(), [['upcoming', 'freeze']]);
  assert.equal((await ask(kid, `${id}/withdraw`, {})).status, 200);
  assert.deepEqual(await list(), [['withdrawn', 'unfreeze']]);
  // The tick from a screen that still shows the hold was for the freeze.
  for (const body of [{ done: true }, { done: true, task: 'freeze' }]) {
    await assert.rejects(staff(`${id}/gymdesk`, body), (err: any) => err.code === 'taken_back' && /take the freeze off there/.test(err.message));
  }
  assert.deepEqual(await list(), [['withdrawn', 'unfreeze']]);
  assert.equal((await staff(`${id}/gymdesk`, { done: true, task: 'unfreeze' })).status, 200);
  assert.deepEqual(await list(), []);
  // The same when staff cancel it.
  const other = (await place(kid, '2027-02-10', { length: 'month' })).body.hold;
  assert.deepEqual((await staff(`${other.id}/change`, { cancel: true })).body.hold.gymdesk, { task: 'unfreeze', doneAt: null, doneBy: null, frozenBefore: false, earlier: false, keep: null });
});

test('a credit chosen for one payment stays with that payment: hold taken back, or billing here started during it', async () => {
  const chosen = (kid: Kid, on: string) => world.pool.query(
    `insert into tuition_credits (family_id, member_id, location_id, amount_cents, remaining_cents, reason, note, schedule_id, due_on)
     values ($1, $2, 'waunakee', 4000, 4000, 'manual_staff', 'Helped at camp', $3, $4::date)`, [kid.family, kid.member, kid.schedule, on]);
  const dueOn = async (kid: Kid) => (await world.one(`select due_on::text as on from tuition_credits where schedule_id = $1`, [kid.schedule])).on;
  const back = await world.kid({ dueOn: '2027-02-05' });
  await chosen(back, '2027-02-05');
  const done = await place(back, '2027-02-01', { length: 'month' });
  assert.equal(await dueOn(back), '2027-03-05');
  assert.equal((await ask(back, `${done.body.hold.id}/withdraw`, {})).status, 200);
  assert.deepEqual([await dueOn(back), await world.nextBill(back)], ['2027-02-05', '2027-02-05']);
  await world.through('2027-02-04', '2027-03-06');
  assert.deepEqual(charged(back), ['2027-02-05 6000', '2027-03-05 10000']);

  // GymDesk keeps the date, so the hold moves the bill in the morning run after billing starts here.
  await gymdeskSchool();
  const kid = await world.kid({ dueOn: '2027-02-05' });
  await place(kid, '2027-02-01', { length: 'month' });
  await world.startOn('waunakee', '2027-02-02');
  await chosen(kid, '2027-02-05');
  await world.through('2027-02-02', '2027-04-06');
  assert.equal(await dueOn(kid), '2027-03-05');
  assert.deepEqual(charged(kid), ['2027-03-05 6000', '2027-04-05 10000']);
});

test('staff put a 6-month plan on hold: the forecast and the daily run move the same payment by the same days', async () => {
  for (const [startOn, endOn, first] of [['2027-02-01', '2027-03-02', '2027-03-07'], ['2027-01-25', '2027-02-03', '2027-02-15']] as const) {
    const kid = await world.kid({ dueOn: '2027-02-05', cents: 60000, cadence: 'every_6_months' });
    const held = await freezeMembership(world.pool as any, ENV as any, { actor: admin, membershipId: kid.membership, startOn, endOn, reason: 'travel' } as any);
    assert.equal(held.status, 201, JSON.stringify(held.body));
    const plan = await planBillingRun(world.pool as any, { on: '2027-10-01', locationIds: ['waunakee'], scheduleIds: [kid.schedule] });
    const days = plan.lines.filter(line => line.reason !== 'on_hold').map(line => line.dueOn);
    await world.through('2027-02-01', '2027-10-01');
    const ran = charged(kid).map(row => row.slice(0, 10));
    assert.deepEqual([ran[0], days], [first, ran], `${startOn} to ${endOn}`);
    await world.at('2027-01-20');
  }
  // Saved before long prices counted days: a bill during the hold moves by the days, one after it stays.
  for (const [startOn, endOn, first] of [['2027-02-01', '2027-03-02', '2027-03-07'], ['2027-01-25', '2027-02-03', '2027-02-05']] as const) {
    const kid = await world.kid({ dueOn: '2027-02-05', cents: 60000, cadence: 'every_6_months' });
    const hold = await world.one(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, $2::date, $3::date, 'other', 'approved') returning id`, [kid.membership, startOn, endOn]);
    await world.pool.query(`insert into membership_freezes (membership_id, hold_id, start_on, end_on, auto_resume, status, billing_mode) values ($1, $2, $3::date, $4::date, true, 'active', 'keep_day_prorate')`, [kid.membership, hold.id, startOn, endOn]);
    const plan = await planBillingRun(world.pool as any, { on: '2027-03-31', locationIds: ['waunakee'], scheduleIds: [kid.schedule] });
    assert.deepEqual(plan.lines.filter(line => line.reason !== 'on_hold').map(line => line.dueOn), [first]);
    await world.through('2027-02-01', '2027-03-31');
    assert.deepEqual(charged(kid), [`${first} 60000`]);
    await world.at('2027-01-20');
  }
});

// ---- Cancelled during a hold, and back again --------------------------------

const cancelOn = (kid: Kid, day: string) => withTx(world.pool as any, client => endMembership(client, { membershipId: kid.membership, endsOn: day, today: day }));
const backOn = (kid: Kid, day: string) => withTx(world.pool as any, client => restartMembership(client, { membershipId: kid.membership, today: day }));

test('cancelled during a hold and brought back: the next bill moves only by the days really on hold', async () => {
  const kid = await world.kid({ dueOn: '2027-02-01' });
  const credit = await world.kid({ dueOn: '2027-02-01' });
  for (const row of [kid, credit]) assert.equal((await place(row, '2027-01-20', { length: 'cycle' })).status, 201);
  assert.equal(await world.nextBill(kid), '2027-04-12');
  // Chosen for the payment the hold moved.
  await world.pool.query(`insert into tuition_credits (family_id, member_id, location_id, amount_cents, remaining_cents, reason, note, schedule_id, due_on)
    values ($1, $2, 'waunakee', 4000, 4000, 'manual_staff', 'Helped at camp', $3, '2027-04-12')`, [credit.family, credit.member, credit.schedule]);
  for (const row of [kid, credit]) {
    await cancelOn(row, '2027-02-10');
    // 22 days on hold, January 20 to February 10.
    assert.equal(await backOn(row, '2027-02-12'), '2027-02-23');
  }
  assert.deepEqual([(await member(kid)).next, (await member(kid)).anchor_day], ['2027-02-23', 23]);
  await world.through('2027-02-12', '2027-04-24');
  assert.deepEqual(charged(kid), ['2027-02-23 10000', '2027-03-23 10000', '2027-04-23 10000']);
  assert.deepEqual(charged(credit), ['2027-02-23 6000', '2027-03-23 10000', '2027-04-23 10000']);
});

test('cancelled before the hold begins and brought back: the hold never happened, and the old bill date is back', async () => {
  const kid = await world.kid({ dueOn: '2027-02-01' });
  await place(kid, '2027-01-20', { length: 'cycle' });
  await cancelOn(kid, '2027-01-05');
  assert.equal(await backOn(kid, '2027-01-06'), '2027-02-01');
  assert.deepEqual((await holdRows(kid)).map(row => row.status), ['denied']);
  await world.through('2027-01-06', '2027-03-02');
  assert.deepEqual(charged(kid), ['2027-02-01 10000', '2027-03-01 10000']);
  // The year is free again, for the family and in the database.
  await world.at('2027-03-02');
  assert.equal((await place(kid, '2027-04-10', { length: 'month' })).status, 201);
});

test('cancelled during a hold and brought back, prepaid: the paid days and the first bill go back by the unused days', async () => {
  const kid = await world.kid({ dueOn: '2028-01-01', cents: 20900 });
  await world.pool.query(`update memberships set paid_through_on = '2027-12-31', ends_on = '2027-12-31' where id = $1`, [kid.membership]);
  const bare = await world.kid({ schedule: false });
  await world.pool.query(`update memberships set paid_through_on = '2027-12-31', ends_on = '2027-12-31', next_bill_on = null where id = $1`, [bare.membership]);
  await world.pool.query(`update memberships set plan_id = $2 where id = $1`, [bare.membership, await world.plan('waunakee', 'Prepaid year', 200000, 'prepaid_term')]);
  for (const row of [kid, bare]) {
    assert.equal((await place(row, '2027-06-01', { length: 'cycle' })).status, 201);
    assert.deepEqual([(await member(row)).paid, (await member(row)).ends], ['2028-03-10', '2028-03-10']);
    await cancelOn(row, '2027-06-20');
  }
  assert.equal(await backOn(kid, '2027-06-25'), '2028-01-21');
  assert.deepEqual([(await member(kid)).paid, (await member(kid)).next], ['2028-01-20', '2028-01-21']);
  assert.equal(await backOn(bare, '2027-06-25'), null);
  assert.equal((await member(bare)).paid, '2028-01-20', '20 days on hold, also without a billing schedule');
});

test('cancelled before the hold while GymDesk collects: the freeze reminder turns into taking it off', async () => {
  await gymdeskSchool();
  const kid = await world.kid({ dueOn: '2027-02-05' });
  const { id } = (await place(kid, '2027-02-10', { length: 'month' })).body.hold;
  await staff(`${id}/gymdesk`, { done: true });
  await cancelOn(kid, '2027-01-25');
  assert.deepEqual(await world.one(`select gymdesk_task as task, gymdesk_done_at as at from family_holds where id = $1`, [id]), { task: 'unfreeze', at: null });
});

test('a skip or a one-time price staff gave a payment goes along when the morning run moves that payment', async () => {
  await gymdeskSchool();
  const kids = { skip: await world.kid({ dueOn: '2027-02-15' }), price: await world.kid({ dueOn: '2027-02-15' }), late: await world.kid({ dueOn: '2027-02-15' }) };
  for (const kid of Object.values(kids)) assert.equal((await place(kid, '2027-02-10', { returnOn: '2027-03-12' })).status, 201);
  const change = (kid: Kid, cents: number | null) => world.pool.query(
    `insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, skip, created_by) values ($1, '2027-02-15', 10000, $2, $3, 'lead@example.test')`, [kid.membership, cents, cents == null]);
  await change(kids.skip, null);
  await change(kids.price, 2500);
  await change(kids.late, 2500);
  await world.startOn('waunakee', '2027-02-01');
  // One look that covers the whole hold says the same as the daily run does.
  const plan = await planBillingRun(world.pool as any, { on: '2027-03-17', locationIds: ['waunakee'], scheduleIds: [kids.skip.schedule, kids.price.schedule] });
  assert.deepEqual(plan.lines.filter(line => line.dueOn === '2027-03-17').map(line => [line.scheduleId, line.reason, line.tuitionCents]).sort(),
    [[kids.skip.schedule, 'skipped_by_staff', 10000], [kids.price.schedule, null, 2500]].sort());
  await world.through('2027-02-14', '2027-04-18');
  assert.deepEqual(charged(kids.skip), ['2027-04-17 10000']);
  assert.deepEqual(charged(kids.price), ['2027-03-17 2500', '2027-04-17 10000']);
  assert.deepEqual((await world.rows(`select due_on::text as on from scheduled_payment_overrides`)).map(row => row.on), ['2027-03-17', '2027-03-17', '2027-03-17']);
});

test('a one-time day is over once a hold moves the bill, so the bill is still charged by itself', async () => {
  const [moved, price, early] = [await world.kid({ dueOn: '2027-02-15' }), await world.kid({ dueOn: '2027-02-15' }), await world.kid({ dueOn: '2027-02-15' })];
  for (const [kid, cents] of [[moved, null], [price, 2500], [early, null]] as const) {
    await world.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, new_due_on, created_by) values ($1, '2027-02-15', 10000, $2, '2027-02-20', 'lead@example.test')`, [kid.membership, cents]);
  }
  for (const kid of [moved, price]) assert.equal((await staffHold(kid, '2027-02-10', '2027-03-11', 'shift')).status, 201);
  const kept = async (kid: Kid) => world.one(`select due_on::text as due, new_due_on::text as day, new_amount_cents as cents, undone_by as undone from scheduled_payment_overrides where membership_id = $1`, [kid.membership]);
  assert.deepEqual(await kept(moved), { due: '2027-03-17', day: null, cents: null, undone: 'moved' }, 'nothing is left of a change that was only a day');
  assert.deepEqual(await kept(price), { due: '2027-03-17', day: null, cents: 2500, undone: null });
  // Not moved by a refresh, but by looking ahead over a hold that is only on file.
  const hold = await world.one(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, '2027-02-10', '2027-03-11', 'other', 'approved') returning id`, [early.membership]);
  await world.pool.query(`insert into membership_freezes (membership_id, hold_id, start_on, end_on, auto_resume, status, billing_mode) values ($1, $2, '2027-02-10', '2027-03-11', true, 'active', 'shift')`, [early.membership, hold.id]);
  const plan = await planBillingRun(world.pool as any, { on: '2027-03-17', locationIds: ['waunakee'], scheduleIds: [early.schedule] });
  assert.deepEqual(plan.lines.map(line => [line.dueOn, line.reason, line.billOn]), [['2027-02-15', 'on_hold', '2027-02-15'], ['2027-03-17', null, '2027-03-17']]);
  await world.through('2027-02-14', '2027-04-18');
  for (const kid of [moved, early]) assert.deepEqual(charged(kid), ['2027-03-17 10000', '2027-04-17 10000']);
  assert.deepEqual(charged(price), ['2027-03-17 2500', '2027-04-17 10000']);
});

test('a bill the desk already took is not asked for again when a hold, or staff, moves it to another day', async () => {
  // Made here, and the school does not bill yet, so the desk takes the first payments by hand.
  await world.startOn('waunakee', '2027-03-01');
  const made = async () => {
    const kid = await world.kid({ dueOn: '2027-02-15' });
    await world.pool.query(`update imported_billing_schedules set source = 'crm', crm_date_owned = true where id = $1`, [kid.schedule]);
    await world.deskPaid(kid.family, '2027-02-01', 10000, { memberId: kid.member, membershipId: kid.membership, periodOn: '2027-02-15' });
    return kid;
  };
  const [held, takenBack, moved] = [await made(), await made(), await made()];
  // The card for this one was sent and nobody knows yet if it went through.
  await world.pool.query(`insert into billing_gateway_claims (idempotency_key, kind, location_id, amount_cents, invoice_number, status, detail) values ('desk-open-1', 'charge', 'waunakee', 10000, 'pos1', 'pending', $1::jsonb)`,
    [JSON.stringify({ periodOn: '2027-02-15', due: { key: `bill:${held.schedule}:2027-02-15`, periodOn: '2027-02-15' } })]);
  world.at('2027-02-02');
  for (const kid of [held, takenBack]) assert.equal((await place(kid, '2027-02-10', { returnOn: '2027-03-12' })).status, 201);
  const month = async (kid: Kid) => (await world.one(`select period_on::text as on from manual_payments where membership_id = $1`, [kid.membership])).on;
  assert.deepEqual([await world.nextBill(held), await month(held)], ['2027-03-17', '2027-03-17']);
  assert.deepEqual((await world.one(`select detail from billing_gateway_claims where idempotency_key = 'desk-open-1'`)).detail,
    { periodOn: '2027-03-17', due: { key: `bill:${held.schedule}:2027-03-17`, periodOn: '2027-03-17' } });
  // Taken back before it began: the bill and the payment are both back on the old day.
  const hold = (await world.one(`select id::text as id from family_holds where member_id = $1`, [takenBack.member])).id;
  assert.equal((await ask(takenBack, `${hold}/withdraw`, {})).status, 200);
  assert.deepEqual([await world.nextBill(takenBack), await month(takenBack)], ['2027-02-15', '2027-02-15']);
  await withTx(world.pool as any, client => moveBillingDay(client as any, { scheduleId: moved.schedule, to: '2027-03-20' }));
  await world.through('2027-03-01', '2027-04-21');
  assert.deepEqual(charged(held), ['2027-04-17 10000'], 'March 17 is the payment the desk took');
  assert.deepEqual(charged(takenBack), ['2027-03-15 10000', '2027-04-15 10000']);
  assert.deepEqual(charged(moved), ['2027-04-20 10000']);
});

test('a bill the desk already took counts for the next one when a staff hold that keeps the bill day skips it', async () => {
  const made = async () => {
    const kid = await world.kid({ dueOn: '2027-02-15' });
    await world.pool.query(`update imported_billing_schedules set source = 'crm', crm_date_owned = true where id = $1`, [kid.schedule]);
    await world.deskPaid(kid.family, '2027-02-01', 10000, { memberId: kid.member, membershipId: kid.membership, periodOn: '2027-02-15' });
    return kid;
  };
  const [held, over, atRun, unpaid] = [await made(), await made(), await made(), await world.kid({ dueOn: '2027-02-15' })];
  await world.at('2027-02-02');
  const month = async (kid: Kid) => (await world.one(`select period_on::text as on from manual_payments where membership_id = $1`, [kid.membership])).on;
  // The staff form starts on "Keep original schedule and prorate". No mode sent is the same.
  for (const kid of [held, over, unpaid]) assert.equal((await staffHold(kid, '2027-02-10', '2027-03-11')).status, 201);
  for (const kid of [held, over]) assert.deepEqual([await world.nextBill(kid), await month(kid)], ['2027-03-15', '2027-03-15']);
  // Staff end it before the bill it skipped: the bill and the payment are both back on the old day.
  const freeze = (await world.one(`select id::text as id from membership_freezes where membership_id = $1`, [over.membership])).id;
  assert.equal((await patchFreeze(world.pool as any, ENV as any, { actor: admin, membershipId: over.membership, freezeId: freeze, endOn: '2027-02-12' } as any)).status, 200);
  assert.deepEqual([await world.nextBill(over), await month(over)], ['2027-02-15', '2027-02-15']);
  // A hold that is only on file is found by the morning run, and by a look ahead of it.
  const hold = await world.one(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, '2027-02-10', '2027-03-11', 'other', 'approved') returning id`, [atRun.membership]);
  await world.pool.query(`insert into membership_freezes (membership_id, hold_id, start_on, end_on, auto_resume, status, billing_mode) values ($1, $2, '2027-02-10', '2027-03-11', true, 'active', 'keep_day_prorate')`, [atRun.membership, hold.id]);
  const plan = await planBillingRun(world.pool as any, { on: '2027-03-15', locationIds: ['waunakee'], scheduleIds: [atRun.schedule] });
  assert.deepEqual(plan.lines.map(line => [line.dueOn, line.reason]), [['2027-02-15', 'on_hold'], ['2027-03-15', 'crm_payment']]);
  await world.through('2027-02-13', '2027-04-16');
  assert.deepEqual([charged(held), charged(atRun)], [['2027-04-15 10000'], ['2027-04-15 10000']], 'March 15 is the payment the desk took');
  assert.equal(await month(atRun), '2027-03-15');
  assert.deepEqual(charged(over), ['2027-03-15 10000', '2027-04-15 10000']);
  assert.deepEqual(charged(unpaid), ['2027-03-15 10000', '2027-04-15 10000']);
});

test('right after placing it the page says that was the one hold for the year, and leaves the address to the card', async () => {
  // Next year's first day is more than 12 months away, so there is nothing to plan yet.
  const kid = await world.at('2026-12-24').kid({ dueOn: '2027-02-05', name: 'Ana' });
  const placed = await place(kid, '2027-02-05', { length: 'month' });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const said = (body: any) => { const [student] = body.students; return [student.canHold, student.why, student.message]; };
  assert.deepEqual(said(placed.body), [false, 'year_used', 'This is Ana’s one hold for 2027.']);
  const page = async () => said((await handleFamilyHolds({ method: 'GET', parts: ['v1', 'me', 'holds'], actor: await parent(kid), body: {}, pool: world.pool as any, env: ENV as any, now: noon() }) as any).body);
  // Once next year can be planned, the page says from when.
  world.at('2027-01-20');
  assert.deepEqual(await page(), [true, null, 'The next hold can start on January 1, 2028.']);
  await settings('waunakee', { familyHoldsPerYear: 1 });
  await world.pool.query(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, '2028-01-03', '2028-01-20', 'travel', 'approved')`, [kid.membership]);
  assert.deepEqual(await page(), [false, 'year_used', 'There is no hold left for Ana right now.']);
});

// ---- GymDesk still collects during a hold -----------------------------------

test('a GymDesk payment during a hold, the family’s or the staff’s, is listed, and the first bill after it waits for a person', async () => {
  const family = await world.kid({ dueOn: '2027-02-01' });
  const desk = await world.kid({ dueOn: '2027-02-01' });
  const quiet = await world.kid({ dueOn: '2027-02-01' });
  for (const kid of [family, quiet]) assert.equal((await place(kid, '2027-01-28', { returnOn: '2027-03-02' })).status, 201);
  assert.equal((await freezeMembership(world.pool as any, ENV as any, { actor: admin, membershipId: desk.membership, startOn: '2027-01-28', endOn: '2027-03-01', reason: 'travel' } as any)).status, 201);
  await world.through('2027-01-27', '2027-02-02');
  const twice = () => paidTwice(world.pool as any, { locationIds: ['waunakee'], on: world.today() });
  assert.deepEqual(await twice(), []);
  for (const kid of [family, desk]) await world.gymdeskPaid(kid, '2027-02-01');
  const who = (rows: Array<{ membershipId: string | null }>) => rows.map(row => row.membershipId).sort();
  assert.deepEqual(who(await twice()), [family.membership, desk.membership].sort());
  const row = (await twice()).find(item => item.membershipId === family.membership)!;
  assert.deepEqual([row.itemId, row.hold, row.gymdeskCents, row.gymdeskOn, row.chargedCents, row.memberId], [null, { startOn: '2027-01-28', endOn: '2027-03-01' }, 10000, '2027-02-01', 0, family.member]);
  const found = (await world.pool.query(CHECKS.find(item => item.id === 'gymdesk_also_paid')!.sql, [['waunakee'], '2027-02-02'])).rows;
  assert.equal(found.length, 2);
  assert.match(found[0].detail, /^On hold from 2027-01-28 to 2027-03-01, and GymDesk took \$100\.00 on 2027-02-01\. Stop GymDesk for this family\./);

  const first = await world.nextBill(family);
  assert.equal(first, '2027-03-06');
  await world.through('2027-02-03', first);
  assert.deepEqual([charged(family), charged(desk), charged(quiet)], [[], [], ['2027-03-06 10000']]);
  assert.deepEqual(await waiting(family, first), [[first, 'decide', 'gymdesk_during_hold']]);
  // Somebody looked, and used the payment for this bill. It holds nothing after that.
  const used = await planBillingRun(world.pool as any, { on: first, locationIds: ['waunakee'], scheduleIds: [family.schedule] });
  assert.deepEqual(used.lines[0].openPayments.map(item => [item.source, item.cents]), [['gymdesk', 10000]]);
  const now = { deps: { now: new Date(first + 'T18:00:00Z') } };
  const decide = (kid: Kid, body: Record<string, unknown>) => handleBillingActions({ method: 'POST', parts: ['v1', 'admin', 'billing', 'schedules', kid.schedule, 'decide'], search: new URLSearchParams(), actor: admin, body, pool: world.pool as any, env: ENV as any, ...now } as any);
  assert.equal((await decide(family, { action: 'paid', note: 'Paid in GymDesk', dueOn: first })).status, 200);
  assert.deepEqual(who(await twice()), [desk.membership]);
  // Answered without picking the payment: it counts as looked at too, and the bill after that is charged.
  const due = await world.nextBill(desk);
  assert.deepEqual(await waiting(desk, due), [[due, 'decide', 'gymdesk_during_hold']]);
  await world.through(addDays(first, 1), due);
  now.deps.now = new Date(due + 'T18:00:00Z');
  assert.equal((await decide(desk, { action: 'waive', note: 'They get this month', dueOn: due })).status, 200);
  assert.deepEqual(await twice(), []);
  const then = await world.nextBill(desk);
  await world.through(addDays(due, 1), then);
  assert.deepEqual([charged(desk), charged(family)[0]], [[`${then} 10000`], '2027-04-06 10000']);
});

test('a payment in the hold from before the CRM billed here, or for a bill of its own, is not listed', async () => {
  const early = await world.kid({ dueOn: '2027-02-05' });
  await place(early, '2027-01-28', { returnOn: '2027-03-12' });
  await world.startOn('waunakee', '2027-03-01');
  await world.gymdeskPaid(early, '2027-02-20');
  const own = await world.kid({ location: 'eastmad', dueOn: '2027-01-25' });
  await world.through('2027-01-25', '2027-01-26');
  await world.at('2027-01-02');
  assert.equal((await place(own, '2027-01-28', { returnOn: '2027-03-01' })).status, 201);
  await world.gymdeskPaid(own, '2027-01-29', 10000, { location: 'eastmad' });
  const rows = await paidTwice(world.pool as any, { locationIds: ['waunakee', 'eastmad'], on: '2027-03-05' });
  assert.deepEqual(rows.map(row => [row.membershipId, row.itemId != null, row.hold]), [[own.membership, true, null]], 'the January bill was charged here, so that is the month paid twice');
});

/** The other request starts once the first one has made `cut` queries, and gets as far as it can before the first one goes on. */
async function during(cut: number, first: (pool: any) => Promise<unknown>, second: () => Promise<unknown>) {
  let made = 0;
  let other: Promise<unknown> | null = null;
  const connect = async () => {
    const client = await world.pool.connect();
    return { release: () => client.release(), query: async (sql: string, params?: unknown[]) => {
      const done = await client.query(sql, params as any);
      if (++made === cut) {
        let ended = false;
        other = second().finally(() => { ended = true; });
        other.catch(() => {});
        while (!ended && !(await world.pool.query(`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rowCount) await new Promise(go => setTimeout(go, 5));
      }
      return done;
    } };
  };
  const pool = { connect, query: (sql: string, params?: unknown[]) => world.pool.query(sql, params as any) };
  const answers = [await first(pool).catch(err => err), await Promise.resolve(other).catch(err => err)];
  return { reached: made >= cut, answers };
}

test('a hold is placed while somebody moves the same bill: neither is refused, whichever is first', async () => {
  const codes: unknown[] = [];
  for (let cut = 1; ; cut += 1) {
    await world.reset();
    const kid = await world.kid({ dueOn: '2027-02-01', cents: 17900 });
    const { id } = await world.one(`select id::text as id from imported_billing_schedules where membership_id = $1`, [kid.membership]);
    const { reached, answers } = await during(cut,
      pool => freezeMembership(pool, ENV as any, { actor: admin, membershipId: kid.membership, startOn: '2027-02-10', endOn: '2027-03-10', reason: 'travel' } as any),
      () => withTx(world.pool as any, client => moveBillingDay(client, { scheduleId: id, to: '2027-02-05' })));
    codes.push(...answers.filter(answer => answer instanceof Error).map((err: any) => `${cut}: ${err.code} ${err.message}`));
    if (!reached) { assert.ok(cut > 5, String(cut)); break; }
    const left = await world.one(`select crm_next_bill_on::text as on from imported_billing_schedules where id = $1`, [id]);
    assert.notEqual(left.on, '2027-02-01');
  }
  assert.deepEqual(codes, []);
});
