/** Holds families place, and what the morning billing run then does. Invented families, a pretend clock, no network. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import { handleFamilyHolds, handleStaffFamilyHolds } from '../src/family-holds.ts';
import { freezeMembership } from '../src/membership-lifecycle.ts';
import { addDays } from '../src/hold-proration.ts';
import { decideHoldCancelRequest } from '../src/scheduled-cancel.ts';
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
  assert.match(done.body.hold.takeBack, /^Payments carry on as they were\./);
  assert.match(done.body.message, /still has to pause your payments and will confirm/);
  const id = done.body.hold.id;
  const ticked = await staff(`${id}/gymdesk`, { done: true });
  assert.deepEqual([ticked.body.hold.gymdesk.task, ticked.body.hold.gymdesk.doneBy], ['freeze', 'lead@example.test']);
  // GymDesk's file now has the frozen date in it. The CRM keeps its own, so the bill is not moved again.
  await world.pool.query(`update imported_billing_schedules set gymdesk_next_bill_on = '2027-03-05' where id = $1`, [kid.schedule]);
  assert.equal(await world.nextBill(kid), '2027-03-05');
  // A new return date means GymDesk has the wrong one again.
  assert.equal((await staff(`${id}/change`, { returnOn: '2027-03-08' })).body.hold.gymdesk.doneAt, null);
  await staff(`${id}/gymdesk`, { done: true });
  // Taken back after it was frozen there: it has to be unfrozen there.
  const back = await ask(kid, `${id}/withdraw`, {});
  assert.match(back.body.message, /The school still has to start your payments again/);
  assert.equal((await ask(kid, `${id}/withdraw`, {})).body.message, back.body.message, 'the same answer when it is sent twice');
  const open = await handleStaffFamilyHolds({ method: 'GET', parts: ['v1', 'family-holds'], search: new URLSearchParams(), actor: admin, body: {}, pool: world.pool as any, now: noon() }) as any;
  assert.deepEqual(open.body.holds.map((row: any) => [row.state, row.gymdesk.task, row.gymdesk.doneAt]), [['withdrawn', 'unfreeze', null]]);
  // A school that starts billing here before the hold begins charges the right day.
});

test('the school starts billing here during the hold: the first bill is after the hold, not twice moved', async () => {
  await world.pool.query(`update merchant_accounts set billing_start_on = null where location_id = 'waunakee'`);
  const kid = await world.kid({ dueOn: '2027-01-05' });
  const done = await place(kid, '2027-01-20', { length: 'cycle' });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  // GymDesk drafted January, froze the student, and its file says so.
  await world.gymdeskPaid(kid, '2027-01-05');
  await world.pool.query(`update imported_billing_schedules set gymdesk_next_bill_on = '2027-04-16' where id = $1`, [kid.schedule]);
  await world.startOn('waunakee', '2027-02-01');
  await world.through('2027-02-01', '2027-05-17');
  assert.deepEqual(charged(kid), ['2027-04-16 10000', '2027-05-16 10000']);
});
