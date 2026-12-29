/**
 * An upgrade fee never pays a tuition bill, and an old add-on bill does not run on next to a
 * membership that already is the upgrade.
 *
 * Everything goes through the real billing plan and the real morning run, on a real local database,
 * with a pretend card network and a pretend clock. All people are invented. Amounts are in cents.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleBillingActions } from '../src/billing-actions.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { chicagoToday } from '../src/dates.ts';
import { buildManualPaymentDraft, handleManualPayment, persistManualPayment, resolvePaymentTarget } from '../src/manual-payment.ts';
import { MEMBERSHIP_FEE, TUITION_KINDS } from '../src/payments-ledger.ts';
import { priceSale } from '../src/sale-pricing.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_fee_match_test'); });
after(async () => { await w.pool.end(); });
beforeEach(() => w.reset());

const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
const decide = async (kid: Kid, body: Record<string, unknown>) => (await handleBillingActions({
  method: 'POST', parts: ['v1', 'admin', 'billing', 'schedules', kid.schedule, 'decide'], search: new URLSearchParams(), actor: owner, body, pool: w.pool as any, env: ENV as any, deps: w.deps(), now: w.deps().now,
} as any)).body as any;
/** The bill of one student as the plan of that day sees it. */
const bill = async (kid: Kid, on: string) => (await planBillingRun(w.pool as any, { on, locationIds: ['waunakee'] })).lines.find(line => line.scheduleId === kid.schedule && line.dueOn <= on)!;
const charges = () => w.charges.map(charge => [charge.at, charge.cents]);

/** $199.00 a month, due on the 5th. December was paid in GymDesk, so a payment a few days before Jan 5 is plainly for January. */
const student = async (name: string, over: Record<string, unknown> = {}) => {
  const kid = await w.kid({ name, cents: 19900, dueOn: '2027-01-05', ...over });
  await w.gymdeskPaid(kid, '2026-12-05', 19900, { kind: 'recurring' });
  return kid;
};
/** What the owner's cash and check form on a profile records, through the same two steps the form's endpoint takes. */
const record = async (kid: Kid, on: string, cents: number, category: string, over: Record<string, unknown> = {}) => {
  const draft = buildManualPaymentDraft({ method: 'check', memberId: kid.member, paidOn: on, checkNumber: '1042', lineItems: [{ category, amountCents: cents, description: '' }], ...over }, on);
  const target = await resolvePaymentTarget(w.pool as any, draft, owner);
  const sale = await priceSale(w.pool as any, { lines: draft.lines, locationId: target.locationId, on: draft.paidOn });
  return (await persistManualPayment(w.pool as any, draft, target, owner, sale))!.paymentRef;
};

// ---------------------------------------------------------------------------
// Bug 3: a fee is not tuition
// ---------------------------------------------------------------------------

test('a $249 membership fee recorded 8 days before a $199 bill does not close it, and no later bill waits as paid ahead', async () => {
  const ada = await student('Ada');
  await record(ada, '2026-12-28', 24900, MEMBERSHIP_FEE);
  const saved = await w.one(`select kind, description, amount_cents, tuition_paid_once from manual_payments where member_id = $1`, [ada.member]);
  assert.deepEqual(saved, { kind: 'membership_fee', description: 'Membership fee', amount_cents: 24900, tuition_paid_once: false });

  const january = await bill(ada, '2027-01-05');
  assert.deepEqual([january.action, january.reason, january.tuitionCents, january.settledWith, january.openPayments], ['charge', null, 19900, [], []]);
  // January, February and March are each charged to the card on their day. Nobody has to answer anything.
  await w.through('2027-01-01', '2027-03-05');
  assert.deepEqual(charges(), [['2027-01-05', 19900], ['2027-02-05', 19900], ['2027-03-05', 19900]]);
  assert.deepEqual((await w.rows(`select bill_date::text as on, status, settled_with from recurring_billing_items where schedule_id = $1 order by 1`, [ada.schedule])),
    ['2027-01-05', '2027-02-05', '2027-03-05'].map(on => ({ on, status: 'charged', settled_with: [] })));
});

test('a real tuition payment made early still closes its bill, and one for more than a month still holds the next', async () => {
  // Bo pays January by check on Dec 28: $199.00, the price to the cent.
  const bo = await student('Bo');
  await record(bo, '2026-12-28', 19900, 'tuition');
  const january = await bill(bo, '2027-01-05');
  assert.deepEqual([january.action, january.reason, january.settledWith.map(part => part.cents)], ['settle', 'crm_payment', [19900]]);
  // Cy pays $249.00 as tuition: $199.00 is January, and the $50.00 left over may be for February.
  const cy = await student('Cy');
  await record(cy, '2026-12-28', 24900, 'tuition');
  await w.through('2027-01-01', '2027-02-05');
  // Only Bo's February went to a card. Cy's waits for a person, with the payment next to it.
  assert.deepEqual(charges(), [['2027-02-05', 19900]]);
  assert.equal(w.charges[0].profile, bo.profile);
  const february = await bill(cy, '2027-02-05');
  assert.deepEqual([february.action, february.reason, february.openPayments.map(payment => payment.cents)], ['decide', 'paid_ahead', [5000]]);
});

test('$249 saved as tuition paid once closes nothing: the bill waits, the owner charges it, and February runs by itself', async () => {
  const dee = await student('Dee');
  await record(dee, '2026-12-28', 24900, 'tuition', { tuitionPaidOnce: true });
  const january = await bill(dee, '2027-01-05');
  assert.deepEqual([january.action, january.reason, january.settledWith, january.openPayments.map(payment => payment.cents)], ['decide', 'paid_ahead', [], [24900]]);
  await w.through('2027-01-01', '2027-01-05');
  assert.deepEqual(charges(), []);
  // The owner sees it was the upgrade fee and charges the tuition.
  assert.equal((await decide(dee, { action: 'charge_now', confirm: true, expectedCents: 19900, dueOn: '2027-01-05' })).status, 'charged');
  await w.through('2027-01-06', '2027-03-05');
  assert.deepEqual(charges(), [['2027-01-05', 19900], ['2027-02-05', 19900], ['2027-03-05', 19900]]);
});

test('a year of tuition paid once is never charged to the card: every bill waits for a person, as before', async () => {
  const eli = await student('Eli');
  // 12 months at $199.00.
  await record(eli, '2026-12-28', 238800, 'tuition', { tuitionPaidOnce: true });
  await w.through('2027-01-01', '2027-01-05');
  const january = await bill(eli, '2027-01-05');
  assert.deepEqual([january.action, january.reason, january.openPayments.map(payment => payment.cents)], ['decide', 'paid_ahead', [238800]]);
  const [payment] = january.openPayments;
  // The owner says the check paid January.
  await decide(eli, { action: 'paid', dueOn: '2027-01-05', payment: `${payment.source}:${payment.ref}`, note: 'Year paid by check' });
  assert.deepEqual((await w.item(eli, '2027-01-05')).settled_with.map((part: any) => part.cents), [19900]);
  await w.through('2027-01-06', '2027-02-05');
  const february = await bill(eli, '2027-02-05');
  assert.deepEqual([february.action, february.reason, february.openPayments.map(open => open.cents)], ['decide', 'paid_ahead', [238800 - 19900]]);
  assert.deepEqual(charges(), []);
});

test('the cash and check form takes Membership fee, names it, and still refuses a category nobody has', async () => {
  assert.equal(TUITION_KINDS.includes(MEMBERSHIP_FEE), false);
  const draft = buildManualPaymentDraft({ method: 'cash', memberId: '11111111-1111-4111-8111-111111111111', lineItems: [{ category: 'membership_fee', amountCents: 24900 }] }, '2026-12-28');
  assert.deepEqual([draft.lines[0].category, draft.lines[0].categoryLabel, draft.lines[0].description, draft.lines[0].taxable, draft.byCategory], [
    'membership_fee', 'Membership fee', 'Membership fee', false, [{ category: 'membership_fee', label: 'Membership fee', amountCents: 24900 }]]);
  // A note the owner typed stays as it is.
  assert.equal(buildManualPaymentDraft({ method: 'cash', locationId: 'waunakee', lineItems: [{ category: 'membership_fee', amountCents: 100, description: 'ADP fee, Fay Sample' }] }, '2026-12-28').lines[0].description, 'ADP fee, Fay Sample');
  assert.throws(() => buildManualPaymentDraft({ method: 'cash', locationId: 'waunakee', lineItems: [{ category: 'membership_fees', amountCents: 100 }] }, '2026-12-28'), (err: any) => err.code === 'bad_category');

  // The endpoint itself, as the owner. Only an owner records cash or a check.
  const fay = await student('Fay');
  const post = (actor: any) => handleManualPayment({
    method: 'POST', parts: ['v1', 'pos', 'manual-payment'], search: new URLSearchParams(), actor, pool: w.pool as any, env: { MANUAL_PAYMENTS_ENABLED: '1' },
    body: { method: 'check', memberId: fay.member, paidOn: chicagoToday(), checkNumber: '2001', note: '', lineItems: [{ category: 'membership_fee', amountCents: 24900, description: '' }] },
  });
  await assert.rejects(post({ ...owner, role: 'staff', platformRole: 'front_desk', locationIds: ['waunakee'] }), (err: any) => err.code === 'owner_only_cash');
  const done = await post(owner);
  assert.deepEqual([done.status, (done.body as any).persisted, (done.body as any).totalCents, (done.body as any).taxCents], [201, true, 24900, 0]);
  assert.deepEqual(await w.rows(`select kind, amount_cents, tax_cents, tuition_paid_once, period_on, membership_id from manual_payments where member_id = $1`, [fay.member]),
    [{ kind: 'membership_fee', amount_cents: 24900, tax_cents: 0, tuition_paid_once: false, period_on: null, membership_id: null }]);
  // It closed no bill on the way in, and the plan does not know it.
  assert.equal((await w.rows(`select 1 from recurring_billing_items where schedule_id = $1`, [fay.schedule])).length, 0);
  assert.deepEqual((await bill(fay, '2027-01-05')).action, 'charge');
});

// ---------------------------------------------------------------------------
// Bug 3: a fee GymDesk took, loaded with the same amount as tuition
// ---------------------------------------------------------------------------

test('a GymDesk fee of exactly the tuition price is a question, not the month, and the regular payment still is the month', async () => {
  const cases: Array<[string, string, string]> = [
    ['Membership', 'ADP entry fee', 'gymdesk_unclear'], ['Recurring', 'Entry Fee', 'gymdesk_unclear'], ['Other', 'Leadership entrance fee', 'gymdesk_unclear'],
    ['Membership', 'Joining fee', 'gymdesk_unclear'], ['Membership', 'One-time fee', 'gymdesk_unclear'], ['Recurring', 'Initiation Fees', 'gymdesk_unclear'],
    ['Membership', 'Application fee', 'gymdesk_unclear'], ['Membership', 'ADP upgrade fee', 'gymdesk_unclear'], ['Other', 'ADP down payment', 'gymdesk_unclear'],
    // The month itself, under the plan's own name, GymDesk's "Fees" ending, or no words at all.
    ['Recurring', 'Standard', 'gymdesk_payment'], ['Membership', 'Standard Fees', 'gymdesk_payment'], ['Recurring', '', 'gymdesk_payment'], ['Membership', 'January tuition', 'gymdesk_payment'],
  ];
  const kids: Kid[] = [];
  for (const [kind, words] of cases) {
    const kid = await w.kid({ cents: 19900, dueOn: '2027-01-05' });
    // Taken on Dec 28, eight days before the bill, for $199.00: the same amount as the tuition.
    await w.gymdeskPaid(kid, '2026-12-28', 19900, { kind, words });
    kids.push(kid);
  }
  const plan = await planBillingRun(w.pool as any, { on: '2027-01-05', locationIds: ['waunakee'] });
  const got = kids.map(kid => { const line = plan.lines.find(row => row.scheduleId === kid.schedule)!; return line.action === 'charge' ? 'charge' : line.reason; });
  assert.deepEqual(got, cases.map(([, , reason]) => reason), cases.map(([kind, words]) => `${kind}: ${words}`).join(' | '));
  // A question is not a charge: nobody's card is charged until a person has looked.
  await w.through('2027-01-01', '2027-01-05');
  assert.deepEqual(charges(), []);
});

test('a plan that is itself named an entry fee still counts its own payment', async () => {
  const kid = await w.kid({ cents: 19900, dueOn: '2027-01-05', planName: 'ADP entry fee' });
  await w.gymdeskPaid(kid, '2026-12-28', 19900, { kind: 'Recurring', words: 'ADP entry fee' });
  assert.equal((await bill(kid, '2027-01-05')).reason, 'gymdesk_payment');
});

// ---------------------------------------------------------------------------
// Bug 1, billing half: the add-on bill next to a membership that already is the upgrade
// ---------------------------------------------------------------------------

/** A second membership with its own bill for a student who already has one. Both are due the same day. */
async function second(kid: Kid, planName: string, cents: number): Promise<Kid> {
  const other = await w.kid({ family: kid.family, planName, cents, card: false });
  await w.pool.query('update membership_members set member_id = $2 where membership_id = $1', [other.membership, kid.member]);
  return { ...other, member: kid.member };
}
const lines = async (on = '2027-01-01') => (await planBillingRun(w.pool as any, { on, locationIds: ['waunakee', 'eastmad'] })).lines.map(line => [line.planName, line.action, line.reason, line.otherPlans.map(other => other.planName).join()]).sort();

test('$189 base and a $60 add-on: once the base is changed to ADP at $239, the card pays $239 and the $60 add-on stops and asks', async () => {
  const jo = await w.kid({ name: 'Jo', planName: 'Standard', cents: 18900 });
  const addOn = await second(jo, 'ADP Add-On', 6000);
  // While the main membership is Standard, both are charged and nobody is asked. This has not changed.
  assert.deepEqual(await lines(), [['ADP Add-On', 'charge', null, ''], ['Standard', 'charge', null, '']]);
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.cents).sort((a, b) => b - a), [18900, 6000]);

  // Staff change the main membership to ADP at $239.00. This is what Change membership writes on the bill.
  await w.pool.query(`update imported_billing_schedules set plan_name = 'ADP', amount_cents = 23900, crm_amount_owned = true where id = $1`, [jo.schedule]);
  await w.at('2027-02-01');
  assert.deepEqual(await lines('2027-02-01'), [['ADP Add-On', 'decide', 'second_plan', 'ADP'], ['ADP', 'charge', null, '']]);
  await w.run();
  // February: $239.00 and no $60.00.
  assert.deepEqual(charges().slice(2), [['2027-02-01', 23900]]);
  // The add-on is on the list of bills that wait for a person, with the sentence staff already know.
  const { waiting } = (await handleBillingActions({
    method: 'GET', parts: ['v1', 'admin', 'billing', 'attention'], search: new URLSearchParams(), actor: owner, body: {}, pool: w.pool as any, env: ENV as any, deps: w.deps(), now: w.deps().now,
  } as any)).body as any;
  assert.deepEqual(waiting.map((row: any) => [row.scheduleId, row.dueOn, row.reason, row.reasonText, row.otherPlans.map((other: any) => other.planName)]),
    [[addOn.schedule, '2027-02-01', 'second_plan', 'This student is billed for two plans. Say whether both are right.', ['ADP']]]);

  // A family that really has both says so once. Then the add-on is charged, and nobody is asked again.
  assert.equal((await decide(addOn, { action: 'both_right', dueOn: '2027-02-01', note: 'Competition add-on, checked with the family' })).status, 'both_right');
  assert.deepEqual(await lines('2027-02-01'), [['ADP Add-On', 'charge', null, '']]);
  await w.through('2027-02-02', '2027-03-01');
  // March: both, each once. Which of the two goes first on the day is not fixed.
  assert.deepEqual(charges().slice(3, 4), [['2027-02-02', 6000]]);
  assert.deepEqual(charges().slice(4).sort((a, b) => Number(b[1]) - Number(a[1])), [['2027-03-01', 23900], ['2027-03-01', 6000]]);
});

test('which add-on bills stop: next to ADP, Legacy, Tiger Leaders, or a plan with a tier, and never next to a standard plan or at Go Ninja', async () => {
  const pairs: Array<[string, string, boolean]> = [
    ['Athlete Development Program', 'ADP Add On', true], ['Legacy', 'Legacy add-on', true], ['Tiger Leaders', 'Competition Team Add-On', true],
    ['Leadership 2027', 'Add-ons', true], ['DF Standard', 'ADP Add On', false], ['Black Belt Journey', 'ADP Add-On', false], ['MPK', 'Upgrade add_on', false],
  ];
  const asked: Array<[string, boolean]> = [];
  for (const [main, extra] of pairs) {
    await w.reset();
    const kid = await w.kid({ planName: main, cents: 20000 });
    await second(kid, extra, 6000);
    const found = await lines();
    // The main bill is never the one that waits.
    assert.deepEqual(found.find(line => line[0] === main), [main, 'charge', null, ''], main);
    asked.push([`${main} + ${extra}`, found.find(line => line[0] === extra)![2] === 'second_plan']);
  }
  assert.deepEqual(asked, pairs.map(([main, extra, stops]) => [`${main} + ${extra}`, stops]));

  // The name on the bill says nothing, but the membership's plan is an ADP plan.
  await w.reset();
  const kid = await w.kid({ planName: 'Taekwondo 2x', cents: 23900 });
  const extra = await second(kid, 'ADP Add-On', 6000);
  assert.equal((await lines()).filter(line => line[2] === 'second_plan').length, 0);
  await w.pool.query(`update plans set tier = 'adp' where id = (select plan_id from memberships where id = $1)`, [kid.membership]);
  assert.deepEqual(await lines(), [['ADP Add-On', 'decide', 'second_plan', 'Taekwondo 2x'], ['Taekwondo 2x', 'charge', null, '']]);
  // An add-on that has ended, or ends before its next bill, is not billed and not asked about.
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [extra.membership]);
  assert.equal((await lines()).filter(line => line[2] === 'second_plan').length, 0);

  // Go Ninja has no upgrades. A plan there with such a name is left alone.
  await w.reset();
  await w.pool.query(`update merchant_accounts set tuition_billing_on = true where location_id = 'goninjaW'`);
  await w.startOn('goninjaW', '2027-01-01');
  const ninja = await w.kid({ location: 'goninjaW', planName: 'Ninja Leadership', cents: 12900 });
  const more = await w.kid({ location: 'goninjaW', family: ninja.family, planName: 'Open gym add-on', cents: 3000, card: false });
  await w.pool.query('update membership_members set member_id = $2 where membership_id = $1', [more.membership, ninja.member]);
  const there = (await planBillingRun(w.pool as any, { on: '2027-01-01', locationIds: ['goninjaW'] })).lines.map(line => line.reason);
  assert.equal(there.includes('second_plan'), false);
});

test('two real plans still both wait, as before, and an add-on next to them changes nothing', async () => {
  const kid = await w.kid({ planName: 'Standard', cents: 18900 });
  await second(kid, 'Fitboxing', 9900);
  await second(kid, 'ADP Add-On', 6000);
  assert.deepEqual(await lines(), [['ADP Add-On', 'charge', null, ''], ['Fitboxing', 'decide', 'second_plan', 'Standard'], ['Standard', 'decide', 'second_plan', 'Fitboxing']]);
});
