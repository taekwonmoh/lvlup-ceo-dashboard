import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { after, before } from 'node:test';
import { planBillingRun } from '../src/billing-plan.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';
import { ordinaryFamilies } from './no-split-families.ts';
import { agreeWhole, payerCard, sharesOf, splitKid, type SplitKid } from './split-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_split_plan_test'); });
after(async () => { await w.pool.end(); });

const asBefore = JSON.parse(fs.readFileSync(new URL('./fixtures/no-split-plans.json', import.meta.url), 'utf8'));

test('a family with no split has the same plan, run, bills, and payments as before split payments existed', async () => {
  assert.deepEqual(await ordinaryFamilies(w), asBefore);
});

const planOf = async (on: string, over: Partial<Parameters<typeof planBillingRun>[1]> = {}) =>
  (await planBillingRun(w.pool as never, { on, locationIds: ['waunakee', 'eastmad'], ...over })).lines;
const lineOf = async (kid: Kid, on: string, over = {}) => (await planOf(on, over)).filter(line => line.scheduleId === kid.schedule);

test('nothing changes for them when another family in the same run has a split', async () => {
  let shared: SplitKid | undefined;
  assert.deepEqual(await ordinaryFamilies(w, async () => {
    shared = await splitKid(w);
    await splitKid(w, { hand: [1, 2] });
  }), asBefore);
  // The other family was billed in those runs, as two shares.
  assert.equal((await sharesOf(w, shared!, '2027-01-01')).length, 2);
});

test('a plan line of a family with no split has no new keys', async () => {
  await w.reset();
  const kid = await w.kid();
  await splitKid(w);
  const [line] = await lineOf(kid, '2027-01-01');
  assert.equal(line.action, 'charge');
  assert.ok(!('split' in line) && !('share' in line));
});

test('the whole bill is worked out first, and then shared', async () => {
  await w.reset();
  await w.pool.query(`update merchant_accounts set pass_through = true`);
  const kid = await splitKid(w, { cents: 20901 });
  const [line] = await lineOf(kid, '2027-01-01');
  assert.equal(line.action, 'split');
  assert.equal(line.priceCents, 20901);
  assert.equal(line.tuitionCents, 20901);
  assert.equal(line.method, null);
  assert.deepEqual(line.split!.shares.map(share => [share.slot, share.name, share.mode, share.amountCents, share.feeCents, share.reason]),
    [[1, 'Pat Sample', 'auto', 10451, 313, null], [2, 'Lee Sample', 'auto', 10450, 313, null]]);
  assert.equal(line.totalCents, 20901 + 626);
  assert.deepEqual(line.split!.shares.map(share => share.method!.paymentProfileId), [kid.pat.profile, kid.lee.profile]);

  // A credit comes off the bill before it is shared.
  await w.pool.query(`insert into tuition_credits (location_id, family_id, member_id, amount_cents, remaining_cents, reason) values ('waunakee', $1, $2, 901, 901, 'manual_staff')`, [kid.family, kid.member]);
  assert.deepEqual((await lineOf(kid, '2027-01-01'))[0].split!.shares.map(share => share.amountCents), [10000, 10000]);
  await w.pool.query(`update tuition_credits set amount_cents = 30000, remaining_cents = 30000`);
  const [covered] = await lineOf(kid, '2027-01-01');
  assert.deepEqual([covered.action, covered.reason, covered.split], ['settle', 'account_credit', undefined]);
});

test('everything that stops or changes a whole bill does the same to a shared one', async () => {
  await w.reset();
  const cases: Array<[string, Parameters<typeof splitKid>[1], (kid: SplitKid) => Promise<unknown>, string, string | null]> = [
    ['on hold', {}, kid => w.pool.query(`insert into holds (membership_id, start_on, end_on, status, reason) values ($1, '2026-12-28', '2027-01-20', 'active', (enum_range(null::hold_reason))[1])`, [kid.membership]), 'skip', 'on_hold'],
    ['skipped', {}, kid => w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, skip) values ($1, '2027-01-01', 20900, true)`, [kid.membership]), 'skip', 'skipped_by_staff'],
    ['moved', {}, kid => w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_due_on) values ($1, '2027-01-01', 20900, '2027-01-09')`, [kid.membership]), 'skip', 'moved_by_staff'],
    ['prepaid', {}, kid => w.pool.query(`update imported_billing_schedules set paid_through_on = '2027-06-01' where id = $1`, [kid.schedule]), 'skip', 'already_paid'],
    ['free', { cents: 0 }, async () => {}, 'skip', 'no_charge'],
    ['paid in GymDesk', {}, kid => w.gymdeskPaid(kid, '2026-12-31', 20900), 'settle', 'gymdesk_payment'],
    ['paid at the desk', {}, kid => w.deskPaid(kid.family, '2027-01-01', 20900), 'settle', 'crm_payment'],
    ['part paid, nobody said by whom', {}, kid => w.deskPaid(kid.family, '2027-01-01', 5000), 'decide', 'partial_payment'],
    ['an odd GymDesk payment', {}, kid => w.gymdeskPaid(kid, '2026-12-31', 5100), 'decide', 'gymdesk_unclear'],
    ['cancelled', { status: 'cancelled' }, async () => {}, 'skip', 'cancelled'],
    ['cash before', { cash: true }, async () => {}, 'split', null],
  ];
  for (const [name, input, change, action, reason] of cases) {
    const kid = await splitKid(w, input);
    await change(kid);
    const [line] = await lineOf(kid, '2027-01-01');
    assert.deepEqual([line?.action, line?.reason], [action, reason], name);
  }
  const twin = await splitKid(w, {});
  const second = await w.kid({ family: twin.family, card: false, planName: 'Second', name: 'Twin' });
  await w.pool.query(`update membership_members set member_id = $2 where membership_id = $1`, [second.membership, twin.member]);
  assert.equal((await lineOf(twin, '2027-01-01'))[0].reason, 'second_plan');
  const late = await splitKid(w, { dueOn: '2027-01-02' });
  const [asked] = await lineOf(late, '2027-01-20');
  assert.deepEqual([asked.action, asked.reason, asked.split!.shares.length], ['decide', 'late', 2]);
});

test('the 2027 price is shared from its first day', async () => {
  await w.reset();
  const kid = await splitKid(w, { cents: 20000 });
  await w.pool.query(`update imported_billing_schedules set rate_2027_cents = 21000, rate_effective_on = '2027-01-01' where id = $1`, [kid.schedule]);
  await w.pool.query(`update split_agreements set terms = jsonb_build_array(jsonb_build_object('membershipId', $2::text, 'cadence', 'monthly', 'from', '2026-01-01', 'priceCents', 20000, 'shareCents', 10000)) where split_id = $1`, [kid.split, kid.membership]);
  const [line] = await lineOf(kid, '2027-01-01');
  // Nobody told them about the new price, so it is due by hand and nobody is charged.
  assert.deepEqual(line.split!.shares.map(share => [share.amountCents, share.mode, share.reason, share.method]), [[10500, 'hand', 'share_over_agreed', null], [10500, 'hand', 'share_over_agreed', null]]);
  assert.equal(line.totalCents, 0);
});

test('a payer who is not ready is by hand, and never puts the bill on the other one', async () => {
  await w.reset();
  const shares = async (input: Parameters<typeof splitKid>[1], change?: (kid: SplitKid) => Promise<unknown>) => {
    const kid = await splitKid(w, input);
    await change?.(kid);
    const [line] = await lineOf(kid, '2027-01-01');
    assert.equal(line.action, 'split');
    assert.equal(line.split!.shares[0].method!.paymentProfileId, kid.pat.profile);
    assert.equal(line.totalCents, 10450);
    const lee = line.split!.shares[1];
    return [lee.mode, lee.reason, lee.amountCents];
  };
  assert.deepEqual(await shares({ hand: [2] }), ['hand', 'pays_by_hand', 10450]);
  assert.deepEqual(await shares({ noCard: [2], notAgreed: [2] }), ['hand', 'share_no_method', 10450]);
  assert.deepEqual(await shares({ notAgreed: [2] }), ['hand', 'share_not_agreed', 10450]);
  assert.deepEqual(await shares({ noCard: [2] }), ['auto', 'share_no_method', 10450]);
  assert.deepEqual(await shares({ noCard: [2] }, kid => payerCard(w, kid.family, kid.lee, { expYear: 2025 })), ['auto', 'share_no_method', 10450]);
  assert.deepEqual(await shares({ noCard: [2] }, kid => payerCard(w, kid.family, kid.lee, { location: 'eastmad' })), ['auto', 'share_no_method', 10450]);
  // Staff put a card on Lee after Lee agreed: that is not a card Lee said yes to.
  assert.deepEqual(await shares({ noCard: [2] }, kid => payerCard(w, kid.family, kid.lee, { assignedBy: 'staff@example.test' })), ['hand', 'share_not_agreed', 10450]);
  assert.deepEqual(await shares({}, kid => w.pool.query(`update split_agreements set first_charge_on = null where split_id = $1 and slot = 2`, [kid.split])), ['hand', 'share_date_not_told', 10450]);
  assert.deepEqual(await shares({}, kid => w.pool.query(`update split_agreements set revoked_at = now(), revoked_by = 'test' where split_id = $1 and slot = 2`, [kid.split])), ['hand', 'share_not_agreed', 10450]);
});

test('an ended split, or a payer who left, is not billed to anybody', async () => {
  await w.reset();
  const ended = await splitKid(w, {});
  await w.pool.query(`update payment_splits set ends_on = '2027-01-01', ended_by = 'test', ended_at = now() where id = $1`, [ended.split]);
  assert.deepEqual((await lineOf(ended, '2027-01-01')).map(line => [line.action, line.reason, line.moveTo]), [['decide', 'split_ended', null]]);
  const left = await splitKid(w, {});
  await w.pool.query(`delete from guardian_families where guardian_id = $1`, [left.lee.id]);
  assert.deepEqual((await lineOf(left, '2027-01-01')).map(line => [line.action, line.reason, line.moveTo]), [['decide', 'split_payer_left', null]]);
  await w.run();
  assert.equal(w.charges.length, 0);
  assert.equal((await w.rows(`select 1 from recurring_billing_items`)).length, 0);
});

test('a bill that is not split never uses a payer\'s own card, unless staff said that payer pays it', async () => {
  await w.reset();
  for (const [otherBills, reason] of [[undefined, 'other_bills_payer'], [1, 'other_bills_not_agreed'], [2, 'other_bills_not_agreed']] as const) {
    const kid = await splitKid(w, { noCard: [1], otherBills });
    const sibling = await w.kid({ family: kid.family, card: false, name: 'Max' });
    // Pat's older card still belongs to the family.
    await w.card(kid.family, 'waunakee', `8400000${otherBills || 0}`);
    const card = (await w.one(`select id from payment_profiles where family_id = $1`, [kid.family])).id;
    await w.pool.query(`insert into payer_payment_methods (payment_profile_id, family_id, guardian_id, assigned_by) values ($1, $2, $3, 'staff@example.test')`, [card, kid.family, kid.pat.id]);
    assert.deepEqual((await lineOf(sibling, '2027-01-01')).map(line => [line.action, line.reason, line.moveTo]), [['decide', reason, null]], String(otherBills));
    if (!otherBills) continue;
    // With a yes to all of it, and only on that payer's own card.
    const payer = otherBills === 1 ? kid.pat : kid.lee;
    await agreeWhole(w, kid, payer, sibling);
    const [line] = await lineOf(sibling, '2027-01-01');
    if (otherBills === 1) { assert.equal(line.reason, 'other_bills_not_agreed', 'staff gave Pat this card after Pat agreed'); await w.pool.query(`update payer_payment_methods set assigned_by = 'payer' where payment_profile_id = $1`, [card]); }
    const [ready] = await lineOf(sibling, '2027-01-01');
    assert.deepEqual([ready.action, ready.method?.paymentProfileId, ready.payer?.guardianId], ['charge', otherBills === 1 ? '84000001' : kid.lee.profile, payer.id]);
  }
});

test('a payment one payer already made goes on their own share', async () => {
  await w.reset();
  const kid = await splitKid(w, {});
  await w.deskPaid(kid.family, '2027-01-01', 10450, { payerGuardianId: kid.pat.id });
  const [line] = await lineOf(kid, '2027-01-01');
  assert.equal(line.action, 'split');
  assert.deepEqual(line.split!.shares.map(share => [share.parts.reduce((sum, part) => sum + part.cents, 0), share.totalCents]), [[10450, 0], [0, 10450]]);
  const some = await splitKid(w, {});
  await w.deskPaid(some.family, '2027-01-01', 5000, { payerGuardianId: some.lee.id });
  assert.deepEqual((await lineOf(some, '2027-01-01'))[0].split!.shares.map(share => share.totalCents), [10450, 5450]);
  // Two months ahead: a person looks at Lee's share, and Pat is charged as always.
  const ahead = await splitKid(w, {});
  await w.deskPaid(ahead.family, '2026-12-05', 18000, { payerGuardianId: ahead.lee.id });
  const [held] = await lineOf(ahead, '2027-01-01');
  assert.deepEqual(held.split!.shares.map(share => [share.mode, share.totalCents]), [['auto', 10450], ['hand', 0]]);
});

test('the daily limit holds back the whole bill', async () => {
  await w.reset();
  const kid = await splitKid(w, {});
  await w.pool.query(`update merchant_accounts set billing_day_cap_cents = 15000 where location_id = 'waunakee'`);
  assert.deepEqual((await lineOf(kid, '2027-01-01')).map(line => [line.action, line.reason]), [['skip', 'over_day_cap']]);
  await w.run();
  assert.equal(w.charges.length, 0);
  await w.pool.query(`update merchant_accounts set billing_day_cap_cents = 21000 where location_id = 'waunakee'`);
  await w.run();
  assert.equal(w.charges.length, 2);
  // Both shares count against today's limit.
  const other = await w.kid();
  assert.equal((await lineOf(other, '2027-01-01'))[0].reason, 'over_day_cap');
});
