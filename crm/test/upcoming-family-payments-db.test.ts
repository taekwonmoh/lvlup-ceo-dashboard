/** What a family pays next, and whether their card will work. Real database, invented families, fake cards. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleMemberPaymentMethods } from '../src/member-payment-methods.ts';
import { familyMethods } from '../src/payment-method-service.ts';
import { chicagoToday } from '../src/dates.ts';
import { addDays } from '../src/billing.ts';
import type { Actor } from '../src/auth.ts';
import { upcomingPayments, type UpcomingLine } from '../src/upcoming-family-payments.ts';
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
  await w.pool.query('create table if not exists payment_splits (family_id uuid)');
  await w.pool.query('insert into payment_splits (family_id) values ($1)', [kid.family]);
  try { assert.deepEqual(short((await page(kid)).lines), [['unknown', null, '', 0]]); } finally { await w.pool.query('drop table payment_splits'); }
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
