/** What a family pays next, and whether their card will work. Real database, invented families, fake cards. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleMemberPaymentMethods } from '../src/member-payment-methods.ts';
import { familyMethods } from '../src/payment-method-service.ts';
import { chicagoToday } from '../src/dates.ts';
import { addDays } from '../src/billing.ts';
import type { Actor } from '../src/auth.ts';
import { billedPlaces, upcomingPayments, type UpcomingLine } from '../src/upcoming-family-payments.ts';
import { applyRealHouseholdOp } from '../src/profile-household-apply.ts';
import { runDueCancellations } from '../src/scheduled-cancel.ts';
import { ENV, makeWorld, type Kid } from './billing-world.ts';

let w: Awaited<ReturnType<typeof makeWorld>>;
before(async () => { w = await makeWorld('crm_upcoming_payments'); });
after(async () => { await w?.pool.end(); });
beforeEach(async () => { await w.reset(); });

/** What the page gets on the pretend day, before that morning's run. */
async function page(kid: Kid, env: Record<string, string> = ENV, schools = ['waunakee']) {
  const now = new Date(`${w.today()}T11:00:00Z`);
  const places = [];
  for (const schoolId of schools) places.push({ familyId: kid.family, schoolId, methods: await familyMethods(w.pool as any, kid.family, schoolId, w.today()) });
  return upcomingPayments(w.pool as any, env, { places, now });
}
const short = (lines: UpcomingLine[]) => lines.map(line => [line.kind, line.day, line.who, line.amountCents]);
const credit = (kid: Kid, cents: number) => w.pool.query(
  `insert into tuition_credits (family_id, member_id, location_id, amount_cents, remaining_cents, reason, note) values ($1, $2, 'waunakee', $3, $3, 'manual_staff', 'Helped at camp')`, [kid.family, kid.member, cents]);
/** What staff see for the same day under Billing run. */
async function preview(on: string) {
  // The page asks from the real today on, so the plan itself is asked with the pretend one.
  const { planBillingRun } = await import('../src/billing-plan.ts');
  return (await planBillingRun(w.pool as any, { on, locationIds: ['waunakee', 'eastmad'], env: ENV as any })).lines.filter(line => line.billOn === on);
}

test('two children who pay on different days are both listed, with the card and the fee', async () => {
  await w.pool.query('update merchant_accounts set pass_through = true');
  const ada = await w.kid({ name: 'Ada', dueOn: '2027-01-05' });
  const ben = await w.kid({ name: 'Ben', family: ada.family, dueOn: '2027-01-12', cents: 15000, card: false });
  const { lines, problems, through } = await page(ada);
  assert.equal(through, '2027-02-05');
  assert.deepEqual(short(lines), [['charge', '2027-01-05', 'Ada', 10300], ['charge', '2027-01-12', 'Ben', 15450], ['charge', '2027-02-05', 'Ada', 10300]]);
  assert.deepEqual([lines[0].feeCents, lines[0].method, lines[0].plan], [300, `Visa ending ${ada.profile.slice(-4)}`, 'Standard']);
  assert.deepEqual(problems, []);
  for (const day of ['2027-01-05', '2027-01-12', '2027-02-05']) {
    assert.deepEqual(lines.filter(line => line.day === day).map(line => line.amountCents), (await preview(day)).map(line => line.totalCents), day);
  }
  await w.through('2027-01-01', '2027-02-05');
  assert.deepEqual(w.charges.map(charge => [charge.at, charge.cents]), lines.map(line => [line.day, line.amountCents]), 'and that is what the runs took');
  assert.ok(ben.member);
});

test('a payment a credit pays all of is $0.00, and part of a credit comes off the next one', async () => {
  const kid = await w.kid({ name: 'Ada', dueOn: '2027-01-04' });
  await credit(kid, 14000);
  const { lines } = await page(kid);
  assert.deepEqual(lines.map(line => [line.kind, line.day, line.amountCents, line.creditCents]), [['covered', '2027-01-04', 0, 10000], ['charge', '2027-02-04', 6000, 4000]]);
});

test('one credit for two children is used once', async () => {
  const ada = await w.kid({ name: 'Ada', dueOn: '2027-01-04' });
  await w.kid({ name: 'Ben', family: ada.family, dueOn: '2027-01-08', card: false });
  await w.pool.query(`insert into tuition_credits (family_id, location_id, amount_cents, remaining_cents, reason, note) values ($1, 'waunakee', 3000, 3000, 'manual_staff', 'Helped at camp')`, [ada.family]);
  assert.deepEqual((await page(ada)).lines.map(line => [line.day, line.amountCents]), [['2027-01-04', 7000], ['2027-01-08', 10000], ['2027-02-04', 10000]]);
});

test('a payment moved, skipped, or changed by staff is listed as it will be', async () => {
  const kid = await w.kid({ dueOn: '2027-01-04' });
  const change = async (cents: number | null, to: string | null, skip = false) => {
    await w.pool.query('delete from scheduled_payment_overrides');
    await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents, new_due_on, skip, created_by) values ($1, '2027-01-04', 10000, $2, $3::date, $4, 'lead@example.test')`, [kid.membership, cents, to, skip]);
    return (await page(kid)).lines.map(line => [line.kind, line.day, line.amountCents]);
  };
  assert.deepEqual(await change(5000, null), [['charge', '2027-01-04', 5000], ['charge', '2027-02-04', 10000]]);
  assert.deepEqual(await change(null, '2027-01-09'), [['charge', '2027-01-09', 10000], ['charge', '2027-02-04', 10000]]);
  assert.deepEqual(await change(null, null, true), [['charge', '2027-02-04', 10000]]);
});

test('on hold says when payments start again, or that nobody has set a day', async () => {
  const kid = await w.kid({ name: 'Ada', dueOn: '2027-01-15' });
  await w.pool.query(`insert into membership_freezes (membership_id, start_on, end_on, auto_resume, status, billing_mode) values ($1, '2027-01-10', '2027-02-09', true, 'active', 'keep_day_prorate')`, [kid.membership]);
  assert.deepEqual(short((await page(kid)).lines), [['hold', '2027-02-15', 'Ada', 0]]);
  const open = await w.kid({ name: 'Ben', dueOn: '2027-01-15', status: 'hold' });
  assert.deepEqual(short((await page(open)).lines), [['hold', null, 'Ben', 0]]);
});

test('a family never reads that nothing is scheduled unless that is certain', async () => {
  const kinds = async (kid: Kid, env?: Record<string, string>, schools?: string[]) => (await page(kid, env, schools)).lines.map(line => line.kind);
  // No date on the schedule.
  const undated = await w.kid();
  await w.pool.query('update imported_billing_schedules set crm_next_bill_on = null, gymdesk_next_bill_on = null where id = $1', [undated.schedule]);
  assert.deepEqual(await kinds(undated), ['unknown']);
  // A price every month, and no schedule here.
  assert.deepEqual(await kinds(await w.kid({ schedule: false })), ['unknown']);
  // A school this app does not bill yet, and billing turned off everywhere.
  const other = await w.kid({ dueOn: '2027-01-05' });
  assert.deepEqual(await kinds(other, { ...ENV, BILLING_CHARGES_ENABLED: '' }), ['unknown']);
  await w.pool.query(`update merchant_accounts set billing_start_on = '2027-01-20' where location_id = 'waunakee'`);
  assert.deepEqual(await kinds(other), ['unknown']);
  await w.startOn('waunakee', '2027-01-01');
  // Two plans for one student: a person has to say whether both are right.
  const two = await w.kid({ dueOn: '2027-01-05' });
  await w.pool.query(`insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
    values ('waunakee', 'waunakee', $1, $2, 'Second', 5000, 'monthly', 'active', 'card', '2027-01-05', '2027-01-05')`, [`${two.gymdesk}-b`, two.membership]);
  assert.deepEqual(await kinds(two), ['unknown']);
  // Truly nothing: the plan ended, or it is free.
  const ended = await w.kid({ dueOn: '2027-01-20' });
  await w.pool.query(`update memberships set ends_on = '2027-01-10', status = 'pending_cancel' where id = $1`, [ended.membership]);
  assert.deepEqual(await kinds(ended), []);
  assert.deepEqual(await kinds(await w.kid({ cents: 0, planCents: 0 })), []);
});

test('a yearly payment far away is listed, not called nothing', async () => {
  const kid = await w.kid({ dueOn: '2027-08-01', cadence: 'yearly', cents: 180000 });
  assert.deepEqual(short((await page(kid)).lines).map(line => [line[0], line[1], line[3]]), [['charge', '2027-08-01', 180000]]);
});

test('a far payment is only that plan’s next one, not a brother’s bill of the same day', async () => {
  const ada = await w.kid({ name: 'Ada', dueOn: '2027-01-05' });
  await w.kid({ name: 'Ben', family: ada.family, dueOn: '2027-08-05', cadence: 'yearly', cents: 180000, card: false });
  assert.deepEqual(short((await page(ada)).lines), [['charge', '2027-01-05', 'Ada', 10000], ['charge', '2027-02-05', 'Ada', 10000], ['charge', '2027-08-05', 'Ben', 180000]]);
});

test('a family that paid ahead sees the first payment after that, however far it is', async () => {
  for (const [cadence, first] of [['monthly', '2028-01-15'], ['every_4_weeks', '2028-01-14'], ['every_2_weeks', '2028-01-14'], ['weekly', '2028-01-07']]) {
    const kid = await w.kid({ name: 'Ada', dueOn: '2027-01-15', cadence });
    await w.pool.query(`update imported_billing_schedules set paid_through_on = '2027-12-31' where id = $1`, [kid.schedule]);
    assert.deepEqual(short((await page(kid)).lines), [['charge', first, 'Ada', 10000]], cadence);
  }
  // Further than anybody can look.
  const far = await w.kid({ name: 'Ada', dueOn: '2027-01-15', cadence: 'weekly' });
  await w.pool.query(`update imported_billing_schedules set paid_through_on = '2030-12-31' where id = $1`, [far.schedule]);
  assert.deepEqual(short((await page(far)).lines), [['unknown', null, 'Ada', 0]]);
});

test('a bill at another school than the student is listed, with the card that is really charged', async () => {
  const kid = await w.kid({ name: 'Ada', dueOn: '2027-01-05' });
  await w.pool.query(`update members set location_id = 'eastmad' where id = $1`, [kid.member]);
  await w.card(kid.family, 'eastmad', '81990333');
  // Whoever asks for the student's school alone still never reads that nothing is scheduled.
  assert.deepEqual(short((await page(kid, ENV, ['eastmad'])).lines), [['unknown', null, '', 0]]);
  const { lines } = await page(kid, ENV, (await billedPlaces(w.pool as any, [kid.family], w.today())).map(place => place.schoolId));
  assert.deepEqual(lines.map(line => [line.day, line.schoolId, line.method]), ['2027-01-05', '2027-02-05'].map(day => [day, 'waunakee', `Visa ending ${kid.profile.slice(-4)}`]));
  await w.through('2027-01-01', '2027-01-05');
  assert.deepEqual(w.charges.map(charge => [charge.at, charge.cents, charge.profile]), [['2027-01-05', 10000, kid.profile]]);
  // A plan that ended, or was always free, does not bring its school back.
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [kid.membership]);
  assert.deepEqual(await billedPlaces(w.pool as any, [kid.family], w.today()), []);
});

test('the family site and staff who look at it get the school of the bill', async () => {
  const today = chicagoToday();
  for (const school of ['waunakee', 'eastmad']) await w.startOn(school, addDays(today, -60));
  const kid = await w.kid({ name: 'Ada', dueOn: addDays(today, 4) });
  await w.pool.query(`update members set location_id = 'eastmad' where id = $1`, [kid.member]);
  await expires(kid, 1, 2020);
  const email = (await w.one('select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1', [kid.family])).email;
  const mine = (await w.call(w.login({ role: 'guardian', email, familyIds: [kid.family], canFinance: false, platformRole: 'family' }), 'GET', '/v1/me/payment-methods')).body;
  assert.deepEqual(mine.schools.map((school: any) => [school.id, school.students]), [['waunakee', ['Ada']], ['eastmad', ['Ada']]]);
  assert.deepEqual([mine.cardProblem, mine.cardProblems[0].schoolId, mine.upcoming.lines[0].day, mine.upcoming.lines[0].kind], ['expired', 'waunakee', addDays(today, 4), 'no_card']);
  // Staff of the new school may not see the old one's money. They are not told that there is none.
  const { startViewAs } = await import('../src/view-as.ts');
  const view = await startViewAs(w.pool as any, { role: 'staff', email: 'lead@example.test', locationIds: ['eastmad'], familyIds: [], memberId: null, canFinance: false, platformRole: 'school_lead', exp: 9999999999 }, { memberId: kid.member }) as any;
  const theirs = (await w.call('Bearer ' + view.body.url.split('viewas=')[1], 'GET', '/v1/me/payment-methods')).body;
  assert.deepEqual([theirs.schools.map((school: any) => school.id), theirs.methods, theirs.upcoming.lines.map((line: any) => [line.kind, line.schoolId])], [['eastmad'], [], [['unknown', 'eastmad']]]);
});

test('a credit that ends before the day a payment was moved to is not taken off, and a card is read for that day too', async () => {
  const kid = await w.kid({ name: 'Ada', dueOn: '2027-01-03', cents: 15000 });
  await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_due_on, created_by) values ($1, '2027-01-03', 15000, '2027-01-23', 'lead@example.test')`, [kid.membership]);
  await credit(kid, 3000);
  await w.pool.query(`update tuition_credits set expires_on = '2027-01-16'`);
  const { lines } = await page(kid);
  assert.deepEqual(lines.map(line => [line.day, line.amountCents, line.creditCents]), [['2027-01-23', 15000, 0], ['2027-02-03', 15000, 0]]);
  await w.through('2027-01-01', '2027-02-03');
  assert.deepEqual(w.charges.map(charge => [charge.at, charge.cents]), lines.map(line => [line.day, line.amountCents]));
});

test('a credit that ends today is not promised once this morning’s run is over', async () => {
  const kid = await w.kid({ dueOn: '2027-01-02' });
  await credit(kid, 3000);
  await w.pool.query(`update tuition_credits set expires_on = '2027-01-01'`);
  const places = [{ familyId: kid.family, schoolId: 'waunakee', methods: await familyMethods(w.pool as any, kid.family, 'waunakee', w.today()) }];
  const { lines } = await upcomingPayments(w.pool as any, ENV, { places, now: new Date('2027-01-01T20:00:00Z') });
  assert.deepEqual([lines[0].day, lines[0].amountCents], ['2027-01-02', 10000]);
});

test('the school’s daily limit does not hide a payment', async () => {
  const kid = await w.kid({ dueOn: '2027-01-05' });
  await w.pool.query('update merchant_accounts set billing_day_cap_cents = 100');
  assert.deepEqual((await page(kid)).lines.map(line => [line.kind, line.day, line.amountCents]), [['charge', '2027-01-05', 10000], ['charge', '2027-02-05', 10000]]);
  await w.at('2027-01-07');
  assert.deepEqual((await page(kid)).lines.map(line => [line.kind, line.day]), [['charge', '2027-02-05'], ['unknown', null]], 'it waited since the 5th, and no day is promised');
});

test('a family that pays at the school, one with no card, and one that has to choose', async () => {
  const cash = await w.kid({ dueOn: '2027-01-05', cash: true });
  assert.deepEqual((await page(cash)).lines.map(line => [line.kind, line.day, line.amountCents])[0], ['in_person', '2027-01-05', 10000]);
  const none = await w.kid({ dueOn: '2027-01-05', card: false });
  assert.deepEqual((await page(none)).lines.map(line => [line.kind, line.why])[0], ['no_card', 'none']);
  const many = await w.kid({ dueOn: '2027-01-05' });
  await w.card(many.family, 'waunakee', '81990777');
  await w.pool.query('update payment_profiles set is_default = false where family_id = $1', [many.family]);
  assert.deepEqual((await page(many)).lines.map(line => [line.kind, line.why])[0], ['no_card', 'choose']);
  assert.deepEqual((await page(many)).problems, []);
});

test('each parent of a split family is told to ask, because this page cannot say whose part it is', async () => {
  const kid = await w.kid({ dueOn: '2027-01-05' });
  await w.pool.query(`insert into payment_splits (family_id, location_id, share_kind, first_percent, start_on, created_by) values ($1, 'waunakee', 'percent', 50, '2027-01-01', 'test')`, [kid.family]);
  try { assert.deepEqual(short((await page(kid)).lines), [['unknown', null, '', 0]]); } finally { await w.pool.query('delete from payment_splits'); }
});

const expires = (kid: Kid, month: number, year: number) => w.pool.query('update payment_profiles set exp_month = $2, exp_year = $3 where family_id = $1', [kid.family, month, year]);

test('a card that ran out, or will before the next payment, is a problem until a new one is saved', async () => {
  const kid = await w.kid({ dueOn: '2027-01-05' });
  const ending = `Visa ending ${kid.profile.slice(-4)}`;
  await expires(kid, 11, 2026);
  let { lines, problems } = await page(kid);
  assert.deepEqual([lines[0].kind, lines[0].why], ['no_card', 'expired']);
  assert.deepEqual(problems.map(row => [row.kind, row.method, row.expMonth, row.expYear, row.nextOn, row.nextCents]), [['expired', ending, 11, 2026, '2027-01-05', 10000]]);
  await expires(kid, 1, 2027);
  ({ lines, problems } = await page(kid));
  assert.deepEqual(lines.map(line => line.kind), ['charge', 'no_card']);
  assert.deepEqual(problems.map(row => [row.kind, row.nextOn]), [['expires_before_next', '2027-02-05']]);
  await expires(kid, 2, 2027);
  assert.deepEqual((await page(kid)).problems, []);
  await expires(kid, 11, 2026);
  await w.pool.query('update payment_profiles set is_default = false where family_id = $1', [kid.family]);
  await w.card(kid.family, 'waunakee', '81990888');
  ({ lines, problems } = await page(kid));
  assert.deepEqual([problems, lines[0].kind, lines[0].method], [[], 'charge', 'Visa ending 0888']);
});

test('an old card is a problem too when nobody can say when the next payment is', async () => {
  const kid = await w.kid({ dueOn: '2027-01-05' });
  await expires(kid, 11, 2026);
  await w.pool.query('update imported_billing_schedules set crm_next_bill_on = null, gymdesk_next_bill_on = null where id = $1', [kid.schedule]);
  assert.deepEqual((await page(kid)).problems.map(row => [row.kind, row.nextOn]), [['expired', null]]);
});

test('a declined payment says when and how much, and goes away with a new card', async () => {
  const kid = await w.kid({ name: 'Ada', dueOn: '2027-01-04' });
  w.answers.set(kid.profile, ['decline', 'decline', 'decline', 'decline']);
  await w.at('2027-01-04').run();
  w.at('2027-01-05');
  let { lines, problems } = await page(kid);
  assert.deepEqual(problems.map(row => [row.kind, row.method, row.declinedOn, row.declinedCents, row.retryOn, row.nextOn]), [['declined', `Visa ending ${kid.profile.slice(-4)}`, '2027-01-04', 10000, '2027-01-07', '2027-02-04']]);
  assert.deepEqual(lines.map(line => [line.day, line.again]), [['2027-01-07', true], ['2027-02-04', false]]);
  await w.card(kid.family, 'waunakee', '81990999');
  await w.pool.query(`update payment_profiles set is_default = (payment_profile_id = '81990999') where family_id = $1`, [kid.family]);
  ({ lines, problems } = await page(kid));
  assert.deepEqual([problems, lines[0].day, lines[0].method], [[], '2027-01-05', 'Visa ending 0999']);
  // Out of tries. The new card is not charged for it by itself.
  await w.pool.query(`update recurring_billing_items set needs_staff = true, retry_on = null where schedule_id = $1`, [kid.schedule]);
  ({ lines, problems } = await page(kid));
  assert.deepEqual([problems, lines[0].kind, lines[0].day], [[], 'with_school', '2027-01-04']);
});

const household = (op: 'move' | 'merge', body: Record<string, unknown>) => applyRealHouseholdOp({
  pool: w.pool as any, env: { PROFILE_EDIT_ENABLED: '1' } as any, op, body, actor: { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9999999999 },
});
const told = (rows: Awaited<ReturnType<typeof page>>['problems']) => rows.map(row => [row.method, row.who, row.declinedCents, row.retryOn, row.retryCents, row.then]);
/** Declined on Jan 4, and it is the next day. */
async function declined(input: Parameters<typeof w.kid>[0] = {}) {
  const kid = await w.kid({ name: 'Kai', dueOn: '2027-01-04', ...input });
  w.answers.set(kid.profile, ['decline', 'decline', 'decline', 'decline']);
  await w.at('2027-01-04').run();
  w.at('2027-01-05');
  return { kid, card: `Visa ending ${kid.profile.slice(-4)}` };
}

test('two children whose payments were declined are both said, each with a name', async () => {
  const kid = await w.kid({ name: 'Kai', dueOn: '2027-01-04' });
  await w.kid({ name: 'Ben', family: kid.family, card: false, dueOn: '2027-01-05', cents: 15000 });
  w.answers.set(kid.profile, Array(8).fill('decline'));
  await w.at('2027-01-04').run();
  w.at('2027-01-05');
  assert.deepEqual((await page(kid)).problems.map(row => row.who), [''], 'one alone needs no name');
  await w.at('2027-01-05').run();
  w.at('2027-01-06');
  const { problems } = await page(kid);
  assert.deepEqual(problems.map(row => [row.kind, row.who, row.declinedCents]).sort(), [['declined', 'Ben', 15000], ['declined', 'Kai', 10000]]);
  assert.deepEqual(new Set(problems.map(row => row.method)), new Set([`Visa ending ${kid.profile.slice(-4)}`]));
});

test('after a student is moved, the new household never sees the card the other one was declined on', async () => {
  const today = chicagoToday();
  await w.startOn('waunakee', addDays(today, -60));
  const kid = await w.kid({ name: 'Kai', dueOn: today });
  const next = await w.kid({ name: 'Mila', card: false, dueOn: addDays(today, 60) });
  w.answers.set(kid.profile, ['decline']);
  await w.at(today).run();
  const profile = (await w.one('select id::text as id from payment_profiles where family_id = $1', [kid.family])).id;
  await household('move', { memberId: kid.member, householdId: next.family });
  const email = (await w.one('select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1', [next.family])).email;
  const login = w.login({ role: 'guardian', email, familyIds: [next.family], canFinance: false, platformRole: 'family' });
  const cards = (await w.call(login, 'GET', '/v1/me/payment-methods')).body, history = (await w.call(login, 'GET', '/v1/me/billing')).body;
  assert.deepEqual(told(cards.cardProblems), [['', 'Kai', 10000, null, null, 'new_card']]);
  assert.equal(cards.cardProblems[0].methodId, null);
  for (const answer of [cards, history]) for (const secret of [kid.profile, profile, `ending ${kid.profile.slice(-4)}`]) assert.ok(!JSON.stringify(answer).includes(secret), secret);
});

test('a card of a household that was merged into this one, or that two households share, is still named', async () => {
  const { kid, card } = await declined();
  const next = await w.kid({ card: false, dueOn: '2027-06-01' });
  await household('merge', { sourceId: kid.family, targetId: next.family, confirm: true });
  assert.deepEqual(told((await page({ ...kid, family: next.family })).problems), [[card, '', 10000, null, null, 'new_card']]);
  await w.reset();
  const shared = await declined(), other = await w.kid({ card: false, dueOn: '2027-06-01' });
  await w.pool.query(`insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id) select id, $2, location_id, location_id from payment_profiles where family_id = $1`, [shared.kid.family, other.family]);
  await household('move', { memberId: shared.kid.member, householdId: other.family });
  assert.deepEqual(told((await page({ ...shared.kid, family: other.family })).problems), [[shared.card, '', 10000, '2027-01-07', 10000, 'try_again']]);
});

test('no new try is promised when no card can be tried that day, and none is made', async () => {
  const late = await w.kid({ name: 'Kai', dueOn: '2027-01-30' });
  await expires(late, 1, 2027);
  w.answers.set(late.profile, ['decline']);
  await w.at('2027-01-30').run();
  w.at('2027-01-31');
  assert.deepEqual(told((await page(late)).problems).map(row => row.slice(2)), [[10000, null, null, 'new_card']]);
  await w.through('2027-01-31', '2027-02-10');
  assert.equal(w.charges.length, 1);
  // Once the day of that try is over, a new card does not bring it back. The school takes it from here.
  assert.deepEqual(told((await page(late)).problems).map(row => row[5]), ['school']);
  await w.reset();
  // Staff took the only card off.
  const off = await declined();
  await w.pool.query('delete from payment_profiles where family_id = $1', [off.kid.family]);
  assert.deepEqual(told((await page(off.kid)).problems), [['', 'Kai', 10000, null, null, 'new_card']]);
  await w.card(off.kid.family, 'waunakee', '81990999');
  assert.deepEqual((await page(off.kid)).lines[0].day, '2027-01-05', 'and a new card is tried on the next morning');
});

test('the warning says what was tried, and what the next try takes when that is different', async () => {
  await w.pool.query('update merchant_accounts set pass_through = true');
  const { kid, card } = await declined();
  await credit(kid, 4000);
  assert.deepEqual(told((await page(kid)).problems), [[card, '', 10300, '2027-01-07', 6180, 'try_again']]);
  await w.through('2027-01-05', '2027-01-07');
  assert.deepEqual(w.charges.map(charge => [charge.at, charge.cents]), [['2027-01-04', 10300], ['2027-01-07', 6180]]);
  // That one was declined too. The day and the amount are the last try's.
  w.at('2027-01-08');
  const again = (await page(kid)).problems[0];
  assert.deepEqual([again.declinedOn, again.declinedCents, again.then], ['2027-01-07', 6180, 'try_again']);
  await w.pool.query('delete from payment_profiles where family_id = $1', [kid.family]);
  assert.equal((await page(kid)).problems[0].declinedCents, 6180, 'the card fee stays in it when there is no card any more');
});

test('the school’s daily limit does not take a new try off the page', async () => {
  const { kid } = await declined();
  await w.pool.query('update merchant_accounts set billing_day_cap_cents = 100');
  for (const day of ['2027-01-05', '2027-01-07']) {
    w.at(day);
    const { lines, problems } = await page(kid);
    assert.deepEqual([lines[0].day, lines[0].again, problems[0]?.retryOn], ['2027-01-07', true, '2027-01-07'], day);
  }
});

test('the page asks the database each thing once, however many days it looks at', async () => {
  const today = chicagoToday();
  await w.startOn('waunakee', addDays(today, -60));
  const kid = await w.kid({ dueOn: addDays(today, 3) });
  for (const days of [5, 7, 9]) await w.kid({ family: kid.family, dueOn: addDays(today, days), card: false });
  const email = (await w.one('select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1', [kid.family])).email;
  const login = w.login({ role: 'guardian', email, familyIds: [kid.family], canFinance: false, platformRole: 'family' });
  const real = w.pool.query, asked: string[] = [];
  (w.pool as any).query = function (sql: string, params: unknown[]) { asked.push(JSON.stringify([sql, params ?? []])); return (real as any).call(w.pool, sql, params); };
  try { assert.equal((await w.call(login, 'GET', '/v1/me/payment-methods')).body.upcoming.lines.length, 5); } finally { (w.pool as any).query = real; }
  assert.ok(asked.length <= 100, `${asked.length} questions`);
});

test('a disputed payment, and one GymDesk may have, are not the family’s card to fix', async () => {
  const kid = await w.kid({ dueOn: '2027-01-04' });
  w.answers.set(kid.profile, ['decline']);
  await w.at('2027-01-04').run();
  w.at('2027-01-05');
  await w.pool.query(`update recurring_billing_items set reason = 'payment_disputed', needs_staff = true, retry_on = null where schedule_id = $1`, [kid.schedule]);
  assert.deepEqual((await page(kid)).problems, []);
});

test('the family site gets it with the saved cards, another family’s never, and nothing is charged', async () => {
  const today = chicagoToday();
  await w.startOn('waunakee', addDays(today, -60));
  const due = addDays(today, 12);
  const kid = await w.kid({ name: 'Ada', dueOn: due });
  await w.kid({ name: 'Zed', dueOn: due });
  await expires(kid, 1, 2020);
  const email = (await w.one('select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1', [kid.family])).email;
  const actor: Actor = { role: 'guardian', email, locationIds: [], familyIds: [kid.family], memberId: null, canFinance: false, platformRole: 'family', exp: 9999999999 };
  const ask = async (method: string, body: Record<string, unknown> = {}, over: object = {}) => (await handleMemberPaymentMethods({
    method, parts: ['v1', 'me', 'payment-methods'], search: new URLSearchParams(), actor, body, pool: w.pool as any, env: { ...ENV, CARD_ON_FILE_ENABLED: '1' } as any, ...over,
  })).body as any;
  const before = await ask('GET');
  assert.deepEqual([before.cardProblem, before.cardProblems[0].nextOn, before.familyName], ['expired', due, 'Sample']);
  assert.deepEqual([...new Set(before.upcoming.lines.map((line: UpcomingLine) => line.who))], ['Ada']);
  const vault = async () => ({ created: true, mode: 'live', customerProfileId: '91990555', customerPaymentProfileId: '81990555', duplicate: false, messages: [], raw: {} });
  const fetchProfile = async () => ({ mode: 'live', source: 'gateway', customerProfileId: '91990555', merchantCustomerId: null, email: null, description: null,
    paymentMethods: [{ customerPaymentProfileId: '81990555', type: 'card', brand: 'Visa', last4: '0555', expMonth: 12, expYear: 2031, isDefault: true }] });
  const calls: string[] = [];
  const gatewayDeps = { fetch: (async (_url: string, init: { body: string }) => {
    calls.push(Object.keys(JSON.parse(init.body))[0]);
    return new Response(JSON.stringify({ messages: { resultCode: 'Ok', message: [{ code: 'I00001', text: 'Successful.' }] } }));
  }) as unknown as typeof fetch };
  const saved = await ask('POST', { schoolId: 'waunakee', familyId: kid.family, methodType: 'card', opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'opaque-token-value-1' }, expMonth: 12, expYear: 2031, setAsDefault: true }, { vault, fetchProfile, gatewayDeps });
  assert.deepEqual([saved.cardProblem, saved.charged, saved.upcoming.lines[0].methodId, saved.upcoming.lines[0].day], ['', false, saved.method.id, due]);
  assert.deepEqual([w.charges.length, calls.filter(name => name === 'createTransactionRequest').length], [0, 0]);
  assert.equal((await ask('GET')).cardProblem, '');
});

test('a credit that ends before a declined payment is tried again is promised to nobody', async () => {
  const { planBillingRun } = await import('../src/billing-plan.ts');
  const { stillToCome } = await import('../src/still-to-come.ts');
  const ada = await w.kid({ name: 'Ada', dueOn: '2027-01-04' });
  await w.kid({ name: 'Ben', family: ada.family, dueOn: '2027-01-06', card: false });
  await w.kid({ name: 'Cy', family: ada.family, dueOn: '2027-01-09', card: false });
  w.answers.set(ada.profile, ['decline']);
  await w.through('2027-01-01', '2027-01-04');
  const give = (cents: number, ends: string | null) => w.pool.query(`insert into tuition_credits (family_id, location_id, amount_cents, remaining_cents, reason, note, expires_on) values ($1, 'waunakee', $2, $2, 'manual_staff', 'Helped at camp', $3)`, [ada.family, cents, ends]);
  await give(3000, '2027-01-06');
  await give(2000, null);
  w.at('2027-01-05');
  // The run of Jan 6 keeps both credits for Ada's older bill. On Jan 7, when it is tried, the first one has ended.
  const { lines } = await page(ada);
  const asked = lines.filter(line => line.day! < '2027-02-01').map(line => [line.day, line.who, line.amountCents]);
  assert.deepEqual(asked, [['2027-01-06', 'Ben', 10000], ['2027-01-07', 'Ada', 8000], ['2027-01-09', 'Cy', 10000]]);
  // The owner's "still to come" counts the first tries with the same amounts. Ada's is under Past due.
  assert.deepEqual((await stillToCome(w.pool as any, ['waunakee'], '2027-01-05')).bills.map(bill => [bill.on, bill.name.split(' ')[0], bill.cents]), [['2027-01-06', 'Ben', 10000], ['2027-01-09', 'Cy', 10000]]);
  await w.through('2027-01-05', '2027-01-10');
  assert.deepEqual(w.charges.slice(1).map(charge => [charge.at, charge.cents]), asked.map(row => [row[0], row[2]]), 'and that is what the runs took');
});

/** What the page says each morning, and what that day's run then takes. */
async function days(kid: Kid, from: string, to: string, morning: () => Promise<unknown> = async () => undefined) {
  const said: Record<string, unknown[]> = {};
  for (let day = from; day <= to; day = addDays(day, 1)) {
    w.at(day);
    await morning();
    said[day] = (await page(kid)).lines.map(line => [line.kind, line.day, line.amountCents]);
    await w.run();
  }
  return said;
}
/** Payments the page promised for a day up to this one. */
const promisedBy = (said: Record<string, unknown[]>, last: string) => (Object.values(said).flat() as unknown[][]).filter(line => line[0] === 'charge' && String(line[1]) <= last);
const hold = (kid: Kid, from: string, to: string | null) => w.pool.query(
  `insert into membership_freezes (membership_id, start_on, end_on, auto_resume, status, billing_mode) values ($1, $2, $3, $4, 'active', 'keep_day_prorate')`, [kid.membership, from, to, !!to]);

test('a declined bill that waits for a hold to end uses the credit first, and the next one says what it really costs', async () => {
  const kid = await w.kid({ name: 'Ada', dueOn: '2027-02-01', cents: 20900 });
  w.answers.set(kid.profile, ['decline']);
  await w.through('2027-02-01', '2027-02-02');
  await credit(kid, 25000);
  await hold(kid, '2027-02-03', '2027-02-20');
  const said = await days(kid, '2027-02-03', '2027-03-01');
  for (const day of ['2027-02-04', '2027-02-10', '2027-02-20', '2027-02-21']) assert.deepEqual(said[day], [['covered', '2027-02-21', 0], ['charge', '2027-03-01', 16800]], day);
  assert.deepEqual(w.charges.map(charge => [charge.at, charge.cents]), [['2027-02-01', 20900], ['2027-03-01', 16800]], 'and that is what the runs took');
});

test('a declined bill stays on the page while the plan is on hold', async () => {
  const kid = await w.kid({ name: 'Ada', dueOn: '2027-02-01', cents: 20900 });
  w.answers.set(kid.profile, ['decline', 'decline', 'decline', 'decline']);
  await w.at('2027-02-01').run();
  await w.pool.query(`update recurring_billing_items set needs_staff = true, retry_on = null where schedule_id = $1`, [kid.schedule]);
  await hold(kid, '2027-02-03', '2027-02-20');
  w.at('2027-02-10');
  assert.deepEqual(short((await page(kid)).lines), [['charge', '2027-03-01', 'Ada', 20900], ['unknown', null, 'Ada', 0]]);
  // Nobody has set a day for the hold to end.
  await w.pool.query('delete from membership_freezes');
  await hold(kid, '2027-02-03', null);
  assert.deepEqual((await page(kid)).lines.map(line => line.kind).sort(), ['hold', 'unknown']);
});

test('a payment moved past the end of the membership is left out once memberships end by themselves', async () => {
  const kid = await w.kid({ name: 'Ada', dueOn: '2027-01-31', cents: 5000, cadence: 'weekly' });
  await w.pool.query(`update memberships set ends_on = '2027-02-01', status = 'pending_cancel' where id = $1`, [kid.membership]);
  await w.pool.query(`insert into scheduled_cancellations (membership_id, location_id, received_on, earliest_completion_on, effective_on, created_by) values ($1, 'waunakee', '2027-01-02', '2027-02-01', '2027-02-02', 'lead@example.test')`, [kid.membership]);
  await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_due_on, skip, created_by) values ($1, '2027-01-31', 5000, '2027-02-06', false, 'lead@example.test')`, [kid.membership]);
  const before = async () => { w.at('2027-01-28'); return short((await page(kid)).lines); };
  await w.pool.query('update recurring_billing_config set finish_memberships = false');
  assert.deepEqual(await before(), [['charge', '2027-02-06', 'Ada', 5000]]);
  await w.pool.query('update recurring_billing_config set finish_memberships = true');
  assert.deepEqual(await before(), []);
  await days(kid, '2027-01-29', '2027-02-08', () => runDueCancellations(w.pool as any, { asOf: w.today(), actorEmail: 'system' } as any));
  assert.deepEqual(w.charges, []);
  await w.pool.query('update recurring_billing_config set finish_memberships = false');
});

test('a family that paid twice is told to ask, because the run stops the next bill for a person', async () => {
  // Paid at the desk and in GymDesk, while the bill waits for the day it was moved to.
  const kid = await w.kid({ name: 'Ada', dueOn: '2027-01-25', cents: 9800, cadence: 'every_2_weeks' });
  await hold(kid, '2027-01-30', '2027-02-15');
  await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_due_on, skip, created_by) values ($1, '2027-01-25', 9800, '2027-02-07', false, 'lead@example.test')`, [kid.membership]);
  await w.at('2027-01-20').gymdeskPaid(kid, '2027-01-20', 9800);
  for (const day of ['2027-01-26', '2027-01-29']) await w.at(day).deskPaid(kid.family, day, 5000, { memberId: kid.member });
  const said = await days(kid, '2027-01-30', '2027-03-01');
  assert.deepEqual([w.charges, promisedBy(said, '2027-03-01')], [[], []]);
});

test('two children and a payment nobody can place: neither next bill is promised', async () => {
  const ada = await w.kid({ name: 'Ada', dueOn: '2027-01-25', cents: 9800 });
  await w.kid({ name: 'Ben', family: ada.family, dueOn: '2027-01-28', cents: 9800, card: false });
  await w.at('2027-01-23').deskPaid(ada.family, '2027-01-23', 19600);
  await w.through('2027-01-24', '2027-01-27');
  await w.gymdeskPaid(ada, '2027-01-27', 9800);
  const said = await days(ada, '2027-01-28', '2027-03-01');
  assert.deepEqual([w.charges, promisedBy(said, '2027-03-01')], [[], []]);
});

test('a declined payment is not promised on a day when a hold has started by then', async () => {
  // Declined Jan 12 and tried again Jan 15, which is the first day of the hold.
  const kid = await w.kid({ name: 'Ada', dueOn: '2027-01-12' });
  w.answers.set(kid.profile, ['decline']);
  await w.at('2027-01-12').run();
  await hold(kid, '2027-01-15', '2027-02-14');
  w.at('2027-01-13');
  const upcoming = await page(kid);
  assert.deepEqual(upcoming.lines.filter(line => line.kind === 'charge' && line.day! < '2027-02-14'), []);
  assert.ok(upcoming.problems.every(problem => problem.retryOn !== '2027-01-15'), 'nor in the notice');
  const said = await days(kid, '2027-01-13', '2027-02-14');
  assert.deepEqual([promisedBy(said, '2027-02-13'), w.charges.length], [[], 1], 'and nothing was taken but the first try');
});

test('a declined payment is still promised when the hold starts the day after it', async () => {
  const kid = await w.kid({ name: 'Ada', dueOn: '2027-01-12' });
  w.answers.set(kid.profile, ['decline']);
  await w.at('2027-01-12').run();
  await hold(kid, '2027-01-16', '2027-02-14');
  w.at('2027-01-13');
  assert.deepEqual(short((await page(kid)).lines)[0], ['charge', '2027-01-15', 'Ada', 10000]);
  await w.through('2027-01-13', '2027-01-15');
  assert.deepEqual(w.charges.map(charge => [charge.at, charge.cents]), [['2027-01-12', 10000], ['2027-01-15', 10000]]);
});

test('no new try is promised while a hold is anywhere between the next run and that day', async () => {
  for (const [from, to] of [['2027-01-14', '2027-01-14'], ['2027-01-13', '2027-01-14'], ['2027-01-15', '2027-01-20']]) {
    await w.reset();
    const kid = await w.kid({ name: 'Ada', dueOn: '2027-01-12' });
    w.answers.set(kid.profile, ['decline']);
    await w.at('2027-01-12').run();
    await hold(kid, from, to);
    const { lines, problems } = await page(w.at('2027-01-13') && kid);
    const label = `${from} to ${to}`;
    assert.deepEqual(lines.filter(line => line.again && line.kind === 'charge'), [], label);
    assert.ok(lines.some(line => line.kind === 'unknown' && line.who === 'Ada'), `${label}: it is still owed, so the page says to ask`);
    assert.deepEqual(problems.map(problem => [problem.kind, problem.retryOn, problem.retryCents, problem.then === 'try_again']), [['declined', null, null, false]], label);
  }
  // Over before the next run: it is promised again, and taken.
  await w.reset();
  const kid = await w.kid({ name: 'Ada', dueOn: '2027-01-12' });
  w.answers.set(kid.profile, ['decline']);
  await w.at('2027-01-12').run();
  await hold(kid, '2027-01-13', '2027-01-13');
  w.at('2027-01-14');
  const promised = await page(kid);
  assert.deepEqual([promised.problems[0].retryOn, promised.lines[0].day], ['2027-01-15', '2027-01-15']);
});

test('a family credit at a school the family leaves is used at the other school from that day, and the page says so', async () => {
  const ada = await w.kid({ name: 'Ada', dueOn: '2027-01-14', cents: 5000 });
  const ben = await w.kid({ name: 'Ben', family: ada.family, location: 'eastmad', dueOn: '2027-01-20', card: false });
  await w.pool.query(`insert into tuition_credits (family_id, location_id, amount_cents, remaining_cents, reason, note) values ($1, 'eastmad', 20000, 20000, 'manual_staff', 'Helped at camp')`, [ada.family]);
  await w.pool.query(`update memberships set status = 'pending_cancel' where id = $1`, [ben.membership]);
  await w.pool.query(`insert into scheduled_cancellations (membership_id, location_id, received_on, earliest_completion_on, effective_on, created_by) values ($1, 'eastmad', '2026-12-26', '2027-01-25', '2027-01-25', 'lead@example.test')`, [ben.membership]);
  await w.pool.query('update recurring_billing_config set finish_memberships = true');
  await w.at('2027-01-14').run();
  await w.at('2027-01-20').run();
  w.at('2027-01-22');
  const { lines } = await page(ada, ENV, ['waunakee', 'eastmad']);
  assert.deepEqual(short(lines.filter(line => line.who === 'Ada')), [['covered', '2027-02-14', 'Ada', 0]]);
  for (let day = '2027-01-22'; day <= '2027-02-14'; day = addDays(day, 1)) {
    w.at(day);
    await runDueCancellations(w.pool as any, { asOf: day, actorEmail: 'system' } as any);
    await w.run();
  }
  assert.deepEqual(w.charges.filter(charge => charge.at > '2027-01-20'), [], 'and the run took nothing');
  await w.pool.query('update recurring_billing_config set finish_memberships = false');
});
