/**
 * What a live profile passes to the Change membership card: the change that waits, with its price and
 * who saved it, and whether two parents split the bill. Real Postgres, invented people and prices.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { chicagoToday } from '../src/dates.ts';
import { makeWorld, type World } from './billing-world.ts';

const TODAY = chicagoToday();
const plus = (days: number) => new Date(Date.parse(TODAY) + days * 86400000).toISOString().slice(0, 10);

let w: World;
let owner = '';
let desk = '';
let coach = '';

before(async () => { w = await makeWorld('crm_plan_change_profile_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query(`delete from payment_splits`);
  await w.pool.query(`update crm_feature_flags set enabled = false where key = 'split_payments'`);
  const login = (role: string, access: Record<string, boolean>) => w.login({ role: 'staff', platformRole: role, email: `${role}@example.test`, locationIds: ['waunakee'], canFinance: false, access });
  owner = w.login();
  desk = login('front_desk', { pos: true, billing: true });
  coach = login('coach', {});
});

const rows = async (who: string, member: string) => (await w.call(who, 'GET', '/v1/desk/members/' + member)).body.memberships as Array<Record<string, any>>;

test('the profile carries the change that waits: its id, its price with the rhythm, and who saved it', async () => {
  const kid = await w.kid({ planName: 'Standard', cents: 17900, cadence: 'every_4_weeks', dueOn: plus(5) });
  const before = (await rows(owner, kid.member))[0];
  assert.deepEqual([before.changeOn, before.changeTo, before.changeId, before.changeBy, before.changeEnds, 'changeCents' in before, before.split], [null, '', null, '', '', false, false]);

  const adp = await w.plan('waunakee', 'ADP', 25900, 'every_4_weeks');
  const done = await w.plan('waunakee', 'Tiger Leaders', 22000, 'every_4_weeks');
  // One that already happened is not a waiting change.
  await w.pool.query(`insert into membership_transfers (membership_id, to_plan_id, to_location_id, effective_on, applied_at, amount_cents, created_by) values ($1, $2, 'waunakee', $3, now(), 22000, 'old@example.test')`, [kid.membership, done, plus(-30)]);
  const waiting = (await w.one(
    `insert into membership_transfers (membership_id, to_plan_id, to_location_id, effective_on, applied_at, amount_cents, created_by) values ($1, $2, 'waunakee', $3, null, 22900, 'lee@example.test') returning id::text as id`,
    [kid.membership, adp, plus(60)],
  )).id;

  const seen = (await rows(owner, kid.member))[0];
  assert.deepEqual([seen.changeOn, seen.changeTo, seen.changeId, seen.changeCents, seen.changePays, seen.changeBy], [plus(60), 'ADP', waiting, 22900, 'every 4 weeks', 'lee@example.test']);
  assert.equal((await rows(desk, kid.member))[0].changeCents, 22900, 'the desk sees payments at this school');
  assert.equal(seen.changeEnds, '', 'nothing else ends with it');

  // An add-on staff asked to end on the same day is named with the change (migration 278).
  const addOn = await w.kid({ family: kid.family, planName: 'ADP Add-On', cents: 6000, cadence: 'every_4_weeks', dueOn: plus(5) });
  await w.pool.query(`update membership_transfers set also_end_membership_ids = array[$2::uuid] where id = $1`, [waiting, addOn.membership]);
  assert.equal((await rows(owner, kid.member))[0].changeEnds, 'ADP Add-On');

  // An instructor reads the date and the name. The price is money, so it is left out.
  const read = (await rows(coach, kid.member))[0];
  assert.deepEqual([read.changeOn, read.changeTo, 'changeCents' in read, 'changePays' in read], [plus(60), 'ADP', false, false]);
});

test('a bill two parents split is marked, only while the split is open and the switch is on', async () => {
  const kid = await w.kid({ planName: 'Standard', cents: 19900, dueOn: plus(5) });
  const other = await w.kid({ planName: 'Standard', cents: 19900, dueOn: plus(5) });
  const split = (await w.one(
    `insert into payment_splits (family_id, member_id, location_id, share_kind, first_percent, start_on, created_by) values ($1, $2, 'waunakee', 'percent', 50, $3, 'owner@example.test') returning id::text as id`,
    [kid.family, kid.member, plus(-10)],
  )).id;
  const marks = async () => [(await rows(owner, kid.member))[0].split, (await rows(owner, other.member))[0].split];

  assert.deepEqual(await marks(), [false, false], 'with split payments off nobody is marked');
  await w.pool.query(`update crm_feature_flags set enabled = true where key = 'split_payments'`);
  assert.deepEqual(await marks(), [true, false], 'another family is never marked');

  await w.pool.query(`update payment_splits set ends_on = $2, after_end = 'one_family_bill', ended_by = 'owner@example.test', ended_at = now() where id = $1`, [split, plus(30)]);
  assert.deepEqual(await marks(), [true, false], 'a split that ends later still covers the next bills');
  await w.pool.query(`update payment_splits set start_on = $2, ends_on = $3 where id = $1`, [split, plus(-40), TODAY]);
  assert.deepEqual(await marks(), [false, false], 'a split that has ended is not marked');

  // Terms for every student of the family mark each of their memberships.
  await w.pool.query(`insert into payment_splits (family_id, location_id, share_kind, first_percent, start_on, created_by) values ($1, 'waunakee', 'percent', 60, $2, 'owner@example.test')`, [other.family, plus(-3)]);
  assert.deepEqual(await marks(), [false, true]);
});

test('the server answers with the fields the Change membership card reads, and Cancel takes the waiting change off the profile', async () => {
  const kid = await w.kid({ planName: 'Standard', cents: 17900, cadence: 'every_4_weeks', dueOn: plus(5) });
  const addOn = await w.kid({ family: kid.family, planName: 'ADP Add-On', cents: 6000, cadence: 'every_4_weeks', dueOn: plus(5) });
  // The add-on belongs to the same student, as GymDesk loaded it.
  await w.pool.query(`update membership_members set member_id = $2 where membership_id = $1`, [addOn.membership, kid.member]);
  const adp = (await w.one(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ('waunakee', '2027 Athlete Development Program', 'taekwondo', 25900, 'every_4_weeks'::plan_interval, true) returning id::text as id`)).id;
  const move = (body: object) => w.call(owner, 'POST', `/v1/memberships/${kid.membership}/transfer`, { toPlanId: adp, effectiveOn: plus(60), amountCents: 22900, ...body });

  const shown = (await move({ preview: true })).body;
  assert.deepEqual([shown.preview, shown.amountCents, shown.agreedPrice, shown.nowPays, shown.pays, shown.waiting, shown.shared, shown.movesSchool, shown.waitingChange],
    [true, 22900, true, 'every 4 weeks', 'every 4 weeks', true, false, false, null]);
  assert.deepEqual(shown.students.map((row: any) => row.memberId), [kid.member]);
  assert.equal(typeof shown.students[0].name, 'string');
  assert.deepEqual(shown.otherMemberships.map((row: any) => [row.membershipId, row.planName, row.canEnd, row.amountCents, row.pays, row.nextBillOn, row.endsOn]),
    [[addOn.membership, 'ADP Add-On', true, 6000, 'every 4 weeks', plus(5), null]]);

  const saved = (await move({ expectedCents: 22900, alsoEnd: [addOn.membership] })).body;
  assert.deepEqual([saved.waiting, saved.willEnd.map((row: any) => [row.planName, row.endsOn])], [true, [['ADP Add-On', plus(60)]]]);
  const row = (await rows(owner, kid.member)).find(one => one.id === kid.membership)!;
  assert.deepEqual([row.changeOn, row.changeTo, row.changeCents, row.changePays, row.changeEnds, row.changeBy], [plus(60), '2027 Athlete Development Program', 22900, 'every 4 weeks', 'ADP Add-On', 'owner@example.test']);

  // A second change is shown the one that waits, and is stopped until the screen sends its id.
  const again = (await move({ preview: true, amountCents: 23900 })).body;
  assert.deepEqual([again.waitingChange.transferId, again.waitingChange.amountCents, again.waitingChange.pays, again.waitingChange.savedBy, again.waitingChange.alsoEnd.map((one: any) => one.planName)],
    [row.changeId, 22900, 'every 4 weeks', 'owner@example.test', ['ADP Add-On']]);
  const stopped = await move({ amountCents: 23900, expectedCents: 23900 });
  assert.deepEqual([stopped.status, stopped.body.error.code], [409, 'change_waiting']);

  const cancelled = await w.call(owner, 'POST', `/v1/memberships/${kid.membership}/transfer/${row.changeId}/cancel`, {});
  assert.deepEqual([cancelled.status, cancelled.body.cancelled, cancelled.body.planName], [200, true, '2027 Athlete Development Program']);
  const after = (await rows(owner, kid.member)).find(one => one.id === kid.membership)!;
  assert.deepEqual([after.changeOn, after.changeId, after.changeEnds], [null, null, '']);
  const twice = await w.call(owner, 'POST', `/v1/memberships/${kid.membership}/transfer/${row.changeId}/cancel`, {});
  assert.equal(twice.status, 404);
  assert.match(twice.body.error.message, /not waiting any more/);
});
