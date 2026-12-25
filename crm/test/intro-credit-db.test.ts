/** The same-day intro credit: who gets it, once, and what the family pays. Real Postgres, a fake card network, invented people. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withTx } from '../src/query.ts';
import { signToken } from '../src/auth.ts';
import { endMembership } from '../src/billing-schedule.ts';
import { collectedRevenue } from '../src/collected-revenue.ts';
import { chicagoToday, dayLabel } from '../src/dates.ts';
import { saveEnrollmentRequest } from '../src/enroll-household.ts';
import { introCredit, introCreditsToLedger, introMonths, type IntroAsk } from '../src/intro-credit.ts';
import { loadPaidPayment, saveMoneyBack, splitRefund } from '../src/money-back.ts';
import { listTransactions } from '../src/transactions.ts';
import { creditedDescription, creditedItems } from '../src/tuition-credits.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { ENV, makeWorld, type World } from './billing-world.ts';

const SECRET = 'test-only-secret';
const env = {
  ...ENV, CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', PUBLIC_ENROLL_ENABLED: '1', CONVERSION_BILLING_ENABLED: '1', PUBLIC_RATE_LIMIT: '1000',
};
const today = chicagoToday();
const plus = (days: number, from = today) => new Date(Date.parse(from) + days * 86400000).toISOString().slice(0, 10);
let w: World;
const plan: Record<string, string> = {};

before(async () => { w = await makeWorld('crm_intro_credit_test'); });
after(() => w.pool.end());
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate intro_credits, tuition_credits, tuition_credit_events, ledger_entries, bookings, attendance, checkins, class_sessions, leads, enrollment_requests, imported_former_members, conversion_enrollments, family_enrollments, guardians, manual_payments cascade');
  await w.pool.query(`update merchant_accounts set billing_start_on = null`);
  await w.pool.query(`update intro_credit_settings set is_on = location_id not like 'goninja%', amount_cents = 10000`);
  for (const [key, school, cents, interval] of [
    ['waunakee', 'waunakee', 20900, 'monthly'], ['verona', 'verona', 20900, 'monthly'], ['small', 'waunakee', 5900, 'monthly'], ['weeks', 'waunakee', 19900, 'every_4_weeks'],
    ['half', 'waunakee', 110000, 'every_6_months'], ['goninjaW', 'goninjaW', 15000, 'monthly'], ['trialPlan', 'waunakee', 4900, 'monthly'],
  ] as const) {
    plan[key] = String((await w.one(
      `insert into plans (location_id, name, program, amount_cents, interval, public_sale, offered) values ($1, $2, $3, $4, $5, true, true) returning id`,
      [school, key === 'trialPlan' ? 'Two week trial' : `LVLUP ${key}`, school.startsWith('goninja') ? 'goninja' : 'taekwondo', cents, interval],
    )).id);
  }
});

type Who = { role?: string; schools?: string[]; anon?: boolean };
async function api(method: string, path: string, body?: unknown, who: Who = {}) {
  const token = signToken({
    role: who.role === 'owner' ? 'admin' : 'staff', platformRole: who.role || 'front_desk', email: `${who.role || 'desk'}@example.test`, locationIds: who.role === 'owner' ? [] : who.schools || ['waunakee'],
    familyIds: [], memberId: null, canFinance: who.role === 'owner', exp: 9999999999,
  } as never, SECRET);
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method, headers: { 'content-type': 'application/json', ...(who.anon ? {} : { authorization: 'Bearer ' + token }) }, body: body == null ? undefined : JSON.stringify(body),
  }), env as never, undefined, { pool: w.pool });
  return { status: res.status, json: await res.json() as any };
}
const form = (child: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
  locationId: 'waunakee', guardian: { firstName: 'Pat', lastName: 'Vale', email: 'pat@example.test', phone: '' },
  students: [{ firstName: 'Avery', lastName: 'Vale', birthDate: '2016-05-01', planId: plan.waunakee, ...child }], ...over,
});
const enroll = (child: Record<string, unknown> = {}, over: Record<string, unknown> = {}, who: Who = {}) => api('POST', '/v1/enroll/household', form(child, over), who);
const quote = (child: Record<string, unknown> = {}, over: Record<string, unknown> = {}, who: Who = {}) => api('POST', '/v1/enroll/quote', form(child, over), who);
/** The CRM collects from this day on. */
const crmBills = (on = today, school = 'waunakee') => w.pool.query(`update merchant_accounts set billing_start_on = $1::date where location_id = $2`, [on, school]);
const n = async (sql: string, args: unknown[] = []) => Number((await w.one(`select count(*)::int as n from ${sql}`, args)).n);
const cents = async () => Number((await w.one(`select coalesce(sum(remaining_cents), 0)::int as n from tuition_credits where not voided`)).n);

async function lead(values: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = { location_id: 'waunakee', guardian_name: 'Pat Vale', child_name: 'Avery Vale', email: 'pat@example.test', pipeline_status: 'trial_booked', ...values };
  const keys = Object.keys(row);
  return String((await w.one(`insert into leads (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id`, Object.values(row))).id);
}
/** A booked free class at this moment. */
async function booking(leadId: string, at: string, status = 'booked', session = 'scheduled', school = 'waunakee') {
  const id = (await w.one(`insert into class_sessions (location_id, title, program, starts_at, ends_at, capacity, status) values ($1, 'Kids', 'taekwondo', $2::timestamptz, $2::timestamptz + interval '45 minutes', 20, $3) returning id`, [school, at, session])).id;
  return String((await w.one(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, $3) returning id`, [id, leadId, status])).id);
}
const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
const NOON = '2026-12-24T18:00:00Z';
const ask = (over: Partial<IntroAsk> = {}): IntroAsk => ({
  locationId: 'waunakee', planName: 'LVLUP Monthly', amountCents: 20900, memberId: null, familyId: null, guardianEmail: 'pat@example.test', child: { first: 'Avery', last: 'Vale', birthDate: '2016-05-01' },
  leadId: null, requestId: null, answer: null, who: 'staff', now: new Date(NOON), ...over,
});
const decide = async (over: Partial<IntroAsk> = {}) => introCredit(w.pool as never, ask(over));
const code = async (over: Partial<IntroAsk> = {}) => (await decide(over)).code;

test('on at $100 for the four LVLUP schools, off for Go Ninja, and running the migration again keeps a change', async () => {
  const sql = readFileSync(new URL('../migrations/187_intro_credit.sql', import.meta.url), 'utf8');
  await w.pool.query('delete from intro_credit_settings');
  await w.pool.query(sql);
  const rows = await w.rows(`select location_id, is_on, amount_cents from intro_credit_settings order by location_id`);
  assert.deepEqual(rows.map(row => [row.location_id, row.is_on, row.amount_cents]), [
    ['deforest', true, 10000], ['eastmad', true, 10000], ['goninjaV', false, 10000], ['goninjaW', false, 10000], ['verona', true, 10000], ['waunakee', true, 10000]]);
  await w.pool.query(`update intro_credit_settings set is_on = false, amount_cents = 5000 where location_id = 'verona'`);
  await w.pool.query(sql);
  assert.deepEqual(await w.one(`select is_on, amount_cents from intro_credit_settings where location_id = 'verona'`), { is_on: false, amount_cents: 5000 });
});

test('the words for every answer', async () => {
  assert.deepEqual(await decide({ locationId: 'goninjaW' }).then(row => [row.code, row.words]), ['off', '']);
  await w.pool.query(`delete from intro_credit_settings where location_id = 'verona'`);
  assert.equal(await code({ locationId: 'verona' }), 'off', 'no row means off');
  await w.pool.query(`insert into intro_credit_settings (location_id, is_on) values ('verona', true)`);
  assert.equal(await code({ amountCents: 0 }), 'free');
  assert.equal(await code({ planName: 'Two week trial' }), 'free');
  const open = await decide();
  assert.deepEqual([open.code, open.words, open.days, open.creditCents], ['ask', 'Was Avery’s intro class today?', ['2026-12-24'], 0]);
  assert.deepEqual(await decide({ answer: 'no' }).then(row => [row.code, row.words]), ['said_no', 'No intro credit: the intro class was not today.']);
  const yes = await decide({ answer: '2026-12-24' });
  assert.deepEqual([yes.code, yes.words, yes.creditCents, yes.introOn, yes.knownFrom], ['given', 'Intro class today: $100 off.', 10000, '2026-12-24', 'staff']);
  const parent = await decide({ who: 'parent', answer: '2026-12-24' });
  assert.deepEqual([parent.code, parent.words, parent.creditCents], ['parent_maybe', 'If your intro class was today, we will take $100 off when we confirm it.', 0]);
  await assert.rejects(decide({ answer: '2026-12-20' }), (err: any) => err.code === 'bad_intro_day');
  await assert.rejects(decide({ answer: 'yes' }), (err: any) => err.code === 'bad_intro_day');
  assert.deepEqual((await decide({ child: { first: '', last: '', birthDate: null } })).days, [], 'no question before there is a name');
});

test('a booked class that has started is the intro class, and one that has not started is only a hint', async () => {
  const id = await lead();
  const book = await booking(id, '2026-12-24T17:00:00Z');
  const proof = await decide({ leadId: id });
  assert.deepEqual([proof.code, proof.knownFrom, proof.bookingId, proof.introOn], ['given', 'booking', book, '2026-12-24']);
  assert.equal(await code({ leadId: id, answer: 'no' }), 'given', 'a record beats what somebody picked');
  assert.equal(await code({ leadId: id, who: 'parent' }), 'given');
  await w.pool.query(`update class_sessions set starts_at = '2026-12-24T23:00:00Z', ends_at = '2026-12-25T00:00:00Z'`);
  assert.deepEqual(await decide({ leadId: id }).then(row => [row.code, row.hint]), ['ask', 'They are booked for 5:00 PM today.']);
  for (const status of ['released', 'no_show', 'cancelled', 'late_cancel', 'waitlist']) {
    await w.pool.query(`update bookings set status = $1`, [status]);
    await w.pool.query(`update class_sessions set starts_at = '2026-12-24T17:00:00Z'`);
    const row = await decide({ leadId: id });
    assert.equal(row.code, 'ask', status);
    assert.equal(row.hint, status === 'released' || status === 'no_show' ? 'They were booked today but not marked here.' : '', status);
  }
  await w.pool.query(`update bookings set status = 'booked'`);
  await w.pool.query(`update class_sessions set status = 'cancelled'`);
  assert.equal(await code({ leadId: id }), 'ask', 'the class was called off');
});

test('the day is the day in Chicago', async () => {
  const id = await lead();
  await booking(id, '2026-12-25T00:00:00Z');
  assert.equal(await code({ leadId: id, now: new Date('2026-12-25T01:00:00Z') }), 'given', '6 PM class, enrolled at 7 PM, already the 25th in UTC');
  assert.equal(await code({ leadId: id, now: new Date('2026-12-25T05:30:00Z') }), 'given', '11:30 PM');
  const late = await decide({ leadId: id, now: new Date('2026-12-25T06:30:00Z') });
  assert.deepEqual([late.code, late.words], ['other_day', 'No intro credit: our records show Avery’s intro class on Thu, Dec 24.'], '12:30 AM is the next day');
  await w.pool.query(`update class_sessions set starts_at = '2026-11-01T06:30:00Z', ends_at = '2026-11-01T07:30:00Z'`);
  assert.equal(await code({ leadId: id, now: new Date('2026-11-02T05:30:00Z') }), 'given', 'the day the clocks go back has 25 hours');
});

test('the first class that happened decides, on every lead with that email and child', async () => {
  const [first, second] = [await lead(), await lead()];
  await booking(first, '2026-12-10T23:00:00Z');
  await booking(second, '2026-12-24T17:00:00Z');
  const row = await decide({ leadId: second });
  assert.deepEqual([row.code, row.introOn, row.creditCents], ['other_day', '2026-12-10', 0]);
  // Another child in the same family is another story, even when their brother's lead is on the form.
  assert.equal(await code({ leadId: second, child: { first: 'Ben', last: 'Vale', birthDate: '2018-01-01' } }), 'ask');
});

test('a lead’s trial date, a check-in, and a class mark', async () => {
  const id = await lead({ trial_on: '2026-12-24' });
  assert.deepEqual(await decide({ leadId: id }).then(row => [row.code, row.hint]), ['ask', 'Their lead says the trial is today.']);
  await w.pool.query(`update leads set pipeline_status = 'trial_attended'`);
  assert.deepEqual(await decide({ leadId: id }).then(row => [row.code, row.knownFrom]), ['given', 'lead']);
  await w.pool.query(`update leads set trial_on = '2026-12-20', pipeline_status = 'trial_booked'`);
  assert.equal((await decide({ leadId: id })).words, 'No intro credit: our records show Avery’s intro class on Sun, Dec 20.');
  await w.pool.query(`insert into attendance (lead_id, location_id, attended_on, status, source) values ($1, 'waunakee', '2026-12-24', 'present', 'staff')`, [id]);
  assert.deepEqual(await decide({ leadId: id }).then(row => [row.code, row.knownFrom]), ['given', 'check_in']);
});

test('a trial student who checked in today gets it, and nobody who was a member does', async () => {
  const kid = await w.kid({ name: 'Avery', planName: 'Trial', cents: 0, status: 'trial', memberStatus: 'trial', schedule: false, card: false });
  await w.pool.query(`insert into checkins (member_id, location_id, checkin_on, dedupe_key) values ($1, 'waunakee', '2026-12-24', 'k1')`, [kid.member]);
  const mine = { memberId: kid.member, familyId: kid.family, guardianEmail: '' };
  assert.deepEqual(await decide(mine).then(row => [row.code, row.knownFrom]), ['given', 'check_in']);
  await w.pool.query(`update memberships set status = 'superseded'`);
  assert.equal(await code(mine), 'given', 'the trial was replaced');
  await w.pool.query(`update plans set name = 'Standard' where id = (select plan_id from memberships limit 1)`);
  await w.pool.query(`update memberships set status = 'cancelled'`);
  assert.deepEqual(await decide(mine).then(row => [row.code, row.words]), ['not_first', 'No intro credit: Avery had a membership before.']);
  assert.equal(await code({ ...mine, answer: '2026-12-24' }), 'not_first', 'a Yes does not beat it');
  // Without the family on the form, the parent's email or the name and birthday still finds them.
  await w.pool.query(`update members set last_name = 'Vale', birth_date = '2016-05-01' where id = $1`, [kid.member]);
  assert.equal(await code({ guardianEmail: 'new@example.test' }), 'not_first');
  assert.equal(await code({ guardianEmail: 'new@example.test', child: { first: 'Avery', last: 'Vale', birthDate: '2015-01-01' } }), 'ask');
});

test('a former GymDesk member is not new, and somebody who only tried a class there is', async () => {
  const former = (planName: string) => w.pool.query(
    `insert into imported_former_members (location_id, gymdesk_member_id, status, first_name, last_name, email, plan_name) values ('verona', 'g1', 'inactive', 'Avery', 'Vale', 'PAT@example.test', $1)
     on conflict (location_id, gymdesk_member_id) do update set plan_name = excluded.plan_name`, [planName]);
  await former('Tigers 2x');
  assert.equal(await code(), 'not_first');
  for (const name of ['', 'Free Trial', 'Intro class']) { await former(name); assert.equal(await code(), 'ask', name); }
});

test('GymDesk collects: staff are told, the fact is saved once, and there is no credit to spend', async () => {
  assert.equal((await quote()).json.lines[0].intro.code, 'ask');
  const missing = await enroll();
  assert.deepEqual([missing.status, missing.json.error.code], [400, 'intro_answer_needed']);
  assert.match(missing.json.error.message, /Was Avery’s intro class today\?.*refresh the page/);
  assert.deepEqual([await n('members'), await n('families'), await n('intro_credits')], [0, 0, 0], 'nothing was saved');

  const seen = (await quote({ introOn: today })).json;
  assert.deepEqual([seen.lines[0].amountCents, seen.lines[0].intro.creditCents, seen.lines[0].intro.takenBy, seen.lines[0].dueCents, seen.dueCents], [20900, 10000, 'desk', 10900, 10900]);
  const done = await enroll({ introOn: today, quotedCents: 20900, quotedCreditCents: 10000 });
  assert.equal(done.status, 201, JSON.stringify(done.json));
  const kid = done.json.members[0];
  assert.deepEqual([kid.introCredit, kid.dueCents, kid.carryCents, kid.amountCents], [{ code: 'given', words: 'Intro class today: $100 off.', creditCents: 10000, takenBy: 'desk' }, 10900, 0, 20900]);
  assert.equal(await n('tuition_credits'), 0);
  const row = await w.one(`select brand, taken_by, known_from, intro_on::text, recorded_by, guardian_email, credit_id from intro_credits`);
  assert.deepEqual(row, { brand: 'lvlup', taken_by: 'desk', known_from: 'staff', intro_on: today, recorded_by: 'desk@example.test', guardian_email: 'pat@example.test', credit_id: null });
  assert.equal((await w.one(`select amount_cents::int as n from imported_billing_schedules`)).n, 20900, 'the price does not change');
  assert.equal((await w.one(`select detail->'introCredit'->>'answer' as a from audit_log where action = 'member_enrolled' order by id desc limit 1`)).a, today);
});

test('where the CRM bills: the form, the plan, the charge, and the receipt all say $109.00', async () => {
  await crmBills();
  const seen = (await quote({ introOn: today })).json;
  assert.deepEqual([seen.dueCents, seen.lines[0].intro.takenBy, seen.lines[0].carryCents], [10900, 'crm', 0]);
  const done = await enroll({ introOn: today, quotedCreditCents: 10000 });
  const kid = done.json.members[0];
  assert.deepEqual([kid.dueCents, kid.otherCreditCents, kid.introCredit.takenBy], [10900, 0, 'crm']);
  assert.equal(done.json.creditCents, 0, 'the intro credit is not counted a second time as credit on file');
  const credit = await w.one(`select amount_cents::int as amount, remaining_cents::int as left, note, reason, member_id::text as member from tuition_credits`);
  assert.deepEqual(credit, { amount: 10000, left: 10000, note: 'Same-day intro credit', reason: 'promo', member: kid.memberId });
  const profile = (await api('GET', `/v1/tuition-credits?memberId=${kid.memberId}`, undefined, { role: 'owner' })).json;
  assert.deepEqual([profile.payments[0].priceCents, profile.payments[0].creditCents, profile.payments[0].introCents, profile.payments[0].totalCents], [20900, 10000, 10000, 10900]);
  assert.deepEqual([profile.payments[1].creditCents, profile.payments[1].totalCents], [0, 20900], 'only the first payment is lower');
  assert.deepEqual([profile.credits[0].note, profile.credits[0].canCancel, profile.introCredit.takenBy], ['Same-day intro credit', true, 'crm']);
});

/** Turn on daily billing for a day, with a card on file. */
async function billed(school: string, familyId: string, day: string) {
  await w.pool.query(`update merchant_accounts set billing_paused = false, tuition_billing_on = true, environment = 'live' where location_id = $1`, [school]);
  await w.pool.query(`update recurring_billing_config set enabled = true, dry_run = false where id = 1`);
  await w.card(familyId, school, '81777001');
  return w.at(day).run();
}

test('the card is charged $109.00, the payment says why, and none of it is revenue', async () => {
  await crmBills();
  const done = await enroll({ introOn: today });
  await billed('waunakee', done.json.familyId, today);
  const bill = await w.one(`select amount_cents::int as amount, credit_cents::int as credit, status from recurring_billing_items`);
  assert.deepEqual(bill, { amount: 10900, credit: 10000, status: 'charged' });
  const paid = await w.one(`select description, amount_cents::int as amount from manual_payments where entry_type = 'payment'`);
  assert.deepEqual(paid, { description: 'LVLUP waunakee (after $100.00 same-day intro credit)', amount: 10900 });
  const revenue = await collectedRevenue(w.pool as any, null, today, plus(1));
  assert.equal(revenue.reduce((sum, row) => sum + row.cents, 0), 10900);
  const page = await listTransactions(w.pool as any, owner, {} as any, { locations: ['waunakee'], from: today, limit: 50 });
  assert.deepEqual(page.transactions.filter(row => row.type === 'credit').map(row => [row.amountCents, row.creditCents, row.description]), [[0, 10000, `Same-day intro credit used on LVLUP waunakee due ${today}`]]);
});

test('receipt lines name each credit', () => {
  assert.deepEqual(creditedItems('LVLUP Monthly', { tuitionCents: 5900, creditCents: 15000 }, 10000).map(row => [row.description, row.amountCents]),
    [['LVLUP Monthly', 20900], ['Same-day intro credit', -10000], ['Credit', -5000]]);
  assert.deepEqual(creditedItems('LVLUP Monthly', { tuitionCents: 15900, creditCents: 5000 }).map(row => row.description), ['LVLUP Monthly', 'Credit']);
  assert.equal(creditedDescription('LVLUP Monthly', 15000, 10000), 'LVLUP Monthly (after $100.00 same-day intro credit and $50.00 credit)');
  assert.equal(creditedDescription('LVLUP Monthly', 5000), 'LVLUP Monthly (after $50.00 credit)');
});

for (const [name, child, over, due, carry] of [
  ['every 4 weeks', () => ({ planId: plan.weeks }), {}, 9900, 0], ['every 6 months', () => ({ planId: plan.half }), {}, 100000, 0],
  ['less than the credit', () => ({ planId: plan.small }), {}, 0, 4100], ['10% off', () => ({}), { discountPercent: 10 }, 8810, 0],
] as const) {
  test(`the quote, the enrollment, and the billing plan agree: ${name}`, async () => {
    await crmBills();
    const seen = (await quote({ ...child(), introOn: today }, over, { role: 'school_lead' })).json;
    const done = (await enroll({ ...child(), introOn: today, quotedCents: seen.lines[0].amountCents, quotedCreditCents: 10000 }, over, { role: 'school_lead' })).json;
    const profile = (await api('GET', `/v1/tuition-credits?memberId=${done.members[0].memberId}`, undefined, { role: 'owner' })).json;
    assert.deepEqual([seen.dueCents, seen.lines[0].carryCents, done.members[0].dueCents, done.members[0].carryCents, profile.payments[0].totalCents - profile.payments[0].feeCents], [due, carry, due, carry, due]);
    if (carry) assert.equal(profile.payments[1].creditCents, carry, 'the rest comes off the next one');
  });
}

test('a card fee is worked out on what is left', async () => {
  await crmBills();
  await w.pool.query(`update merchant_accounts set billing_paused = false, tuition_billing_on = true, environment = 'live' where location_id = 'waunakee'`);
  const plain = (await quote({ introOn: 'no' })).json.lines[0];
  const less = (await quote({ introOn: today })).json.lines[0];
  assert.equal(less.cardCents - less.dueCents, Math.round((plain.cardCents - plain.dueCents) * 10900 / 20900));
  const none = (await quote({ planId: plan.small, introOn: today })).json.lines[0];
  assert.deepEqual([none.dueCents, none.cardCents, none.bankCents], [0, 0, 0]);
});

test('a brother joining a family with credit on file is quoted what the plan will ask for', async () => {
  await crmBills();
  const first = (await enroll({ introOn: 'no' })).json;
  await w.pool.query(`insert into tuition_credits (family_id, location_id, amount_cents, remaining_cents, reason, note) values ($1, 'waunakee', 25000, 25000, 'manual_staff', 'Moved')`, [first.familyId]);
  const seen = (await quote({ firstName: 'Ben', birthDate: '2018-02-02', introOn: today })).json.lines[0];
  // $209.00 of the $250.00 goes to Avery's payment today, so Ben gets the other $41.00.
  assert.deepEqual([seen.intro.creditCents, seen.otherCreditCents, seen.dueCents], [10000, 4100, 6800]);
  const ben = (await enroll({ firstName: 'Ben', birthDate: '2018-02-02', introOn: today })).json.members[0];
  const total = (await api('GET', `/v1/tuition-credits?memberId=${ben.memberId}`, undefined, { role: 'owner' })).json.payments.filter((row: any) => row.dueOn === today).reduce((sum: number, row: any) => sum + row.totalCents - row.feeCents, 0);
  assert.equal(total, 20900 * 2 - 25000 - 10000, 'both payments today, less all the credit');
});

test('the desk takes $109.00 as tuition and the bill is paid. If it takes $209.00 the credit is still there.', async () => {
  await crmBills();
  const less = (await enroll({ introOn: today })).json;
  await w.deskPaid(less.familyId, today, 10900, { memberId: less.members[0].memberId });
  await billed('waunakee', less.familyId, today);
  assert.deepEqual(w.charges, [], 'not billed again');
  assert.deepEqual([(await w.one(`select status from recurring_billing_items`)).status, await cents()], ['settled', 0]);
  await w.reset();
  await w.pool.query('truncate intro_credits, tuition_credits, tuition_credit_events, guardians cascade');
  await crmBills();
  plan.waunakee = String((await w.one(`insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', 'LVLUP waunakee', 'taekwondo', 20900, 'monthly') returning id`)).id);
  const full = (await enroll({ introOn: today })).json;
  await w.deskPaid(full.familyId, today, 20900, { memberId: full.members[0].memberId });
  await w.at(today).run();
  assert.equal(await cents(), 10000);
});

test('the register’s own tuition sale of $109.00 settles the bill', async () => {
  await crmBills();
  const done = (await enroll({ introOn: today })).json;
  const sale = await handleWorkerRequest(new Request('https://crm.test/v1/pos/manual-payment', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + signToken({ role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 } as never, SECRET) },
    body: JSON.stringify({ method: 'cash', locationId: 'waunakee', register: true, saleKey: 'pos-test-0000-0001', memberId: done.members[0].memberId, expectedTotalCents: 10900,
      lineItems: [{ kind: 'misc', taxable: false, category: 'tuition', description: 'LVLUP waunakee $209.00. Same-day intro credit -$100.00.', amountCents: 10900, qty: 1, refId: '' }] }),
  }), { ...env, MANUAL_PAYMENTS_ENABLED: '1' } as never, undefined, { pool: w.pool });
  const paid = await sale.json() as any;
  assert.equal(paid.persisted, true, JSON.stringify(paid));
  await billed('waunakee', done.familyId, today);
  assert.deepEqual([w.charges, (await w.one(`select status from recurring_billing_items`)).status, await cents()], [[], 'settled', 0]);
});

test('the start day has come but automatic billing is still off: the desk takes $109.00, and turning billing on later uses the credit on that bill', async () => {
  await crmBills();
  await w.pool.query(`update merchant_accounts set tuition_billing_on = false where location_id = 'waunakee'`);
  const done = (await enroll({ introOn: today })).json;
  assert.deepEqual([done.autoBilling, done.members[0].introCredit.takenBy, done.members[0].dueCents], [false, 'crm', 10900]);
  await w.deskPaid(done.familyId, today, 10900, { memberId: done.members[0].memberId });
  await billed('waunakee', done.familyId, plus(20));
  assert.deepEqual([w.charges, (await w.rows(`select status, credit_cents::int as credit from recurring_billing_items`)), await cents()], [[], [{ status: 'settled', credit: 10000 }], 0]);
});

test('pressing Enroll twice, or two people at once, gives one credit', async () => {
  await crmBills();
  const both = await Promise.all([enroll({ introOn: today }), enroll({ introOn: today })]);
  assert.deepEqual(both.map(row => row.status).sort(), [201, 409]);
  assert.deepEqual([await n('intro_credits'), await n('tuition_credits'), await n('memberships')], [1, 1, 1]);
});

test('the same child under another email is caught by the name and birthday, even at the same moment', async () => {
  await crmBills();
  const other = { guardian: { firstName: 'Lee', lastName: 'Vale', email: 'lee@example.test', phone: '' } };
  const both = await Promise.all([enroll({ introOn: today, quotedCreditCents: 10000 }), enroll({ introOn: today, quotedCreditCents: 10000 }, other)]);
  assert.deepEqual(both.map(row => row.status).sort(), [201, 409]);
  assert.equal(both.find(row => row.status === 409)!.json.error.code, 'intro_credit_changed');
  assert.deepEqual([await n('intro_credits'), await n('memberships'), await n('members'), await n('families')], [1, 1, 1, 1], 'no half family is left');
  const retry = other.guardian.email === (await w.one(`select guardian_email from intro_credits`)).guardian_email ? {} : other;
  assert.match((await quote({}, retry)).json.lines[0].intro.words, /^No intro credit: Avery already had it on /);
});

test('each unique index refuses a second row by itself', async () => {
  const made = (await enroll({ introOn: today })).json.members[0];
  const add = (over: Record<string, string>) => {
    const row: Record<string, string> = { brand: `'lvlup'`, member_id: 'gen_random_uuid()', first_key: `'zed'`, last_key: `'other'`, birth_date: `'2010-01-01'`, guardian_email: `'zed@example.test'`, ...over };
    return w.pool.query(`insert into intro_credits (membership_id, location_id, amount_cents, taken_by, first_payment_on, intro_on, known_from, recorded_by, ${Object.keys(row).join(', ')})
      values ('${made.membershipId}', 'waunakee', 100, 'desk', now(), now(), 'staff', 'x', ${Object.values(row).join(', ')})`);
  };
  await assert.rejects(add({ member_id: `'${made.memberId}'` }), /intro_credits_member_idx/);
  await assert.rejects(add({ first_key: `'avery'`, guardian_email: `'pat@example.test'` }), /intro_credits_email_idx/);
  await assert.rejects(add({ first_key: `'avery'`, last_key: `'vale'`, birth_date: `'2016-05-01'` }), /intro_credits_birth_idx/);
});

test('each new brother or sister gets their own, and is asked about on their own', async () => {
  await crmBills();
  const body = form({ introOn: today });
  body.students.push({ ...body.students[0], firstName: 'Ben', birthDate: '2018-02-02', introOn: 'no' } as never, { ...body.students[0], firstName: 'Cam', birthDate: '2019-02-02', introOn: today } as never);
  const done = (await api('POST', '/v1/enroll/household', body)).json;
  assert.deepEqual(done.members.map((row: any) => [row.introCredit.code, row.dueCents]), [['given', 10900], ['said_no', 20900], ['given', 10900]]);
  assert.equal(await n('tuition_credits'), 2);
});

test('canceled before it is used: the credit goes too, and enrolling again does not bring it back', async () => {
  await crmBills();
  const kid = (await enroll({ introOn: today })).json.members[0];
  const gone = await api('POST', '/v1/members/pipeline/cancel', { memberId: kid.memberId, reason: 'Moved' });
  assert.equal(gone.status, 200, JSON.stringify(gone.json));
  assert.equal(gone.json.introCreditDeskCents, undefined);
  assert.deepEqual(await w.one(`select voided, remaining_cents::int as left, void_reason from tuition_credits`), { voided: true, left: 0, void_reason: 'Enrollment canceled' });
  assert.ok((await w.one(`select undone_at from intro_credits`)).undone_at);
  const again = (await quote({ introOn: today })).json.lines[0];
  assert.equal(again.intro.words, `No intro credit: Avery already had it on ${dayLabel(today)}. It was canceled with that enrollment.`);
  const back = await enroll({ introOn: today });
  assert.deepEqual([back.status, back.json.members[0].dueCents], [201, 20900]);
  const verona = { schools: ['verona'] };
  await api('POST', '/v1/members/pipeline/cancel', { memberId: kid.memberId, reason: 'Moved' });
  assert.equal((await quote({ planId: plan.verona, introOn: today }, { locationId: 'verona' }, verona)).json.lines[0].intro.code, 'already_given', 'nor at another school of the brand');
});

test('GymDesk side, canceled: staff are told to take it out there', async () => {
  const kid = (await enroll({ introOn: today })).json.members[0];
  const gone = await api('POST', '/v1/members/pipeline/cancel', { memberId: kid.memberId, reason: 'Moved' });
  assert.equal(gone.json.introCreditDeskCents, 10000);
  assert.ok((await w.one(`select undone_at from intro_credits`)).undone_at);
});

test('after it is used, a refund gives back what was paid, and the credit does not outlive the membership', async () => {
  for (const order of ['refund then cancel', 'cancel then refund']) {
    await crmBills();
    const done = (await enroll({ firstName: order === 'refund then cancel' ? 'Avery' : 'Blake', birthDate: '2015-03-03', introOn: today }, { guardian: { firstName: 'Pat', lastName: 'Vale', email: order.replace(/ /g, '') + '@example.test', phone: '' } })).json;
    await w.pool.query(`update merchant_accounts set billing_paused = false, tuition_billing_on = true, environment = 'live' where location_id = 'waunakee'`);
    await w.pool.query(`update recurring_billing_config set enabled = true, dry_run = false where id = 1`);
    await w.card(done.familyId, 'waunakee', order === 'refund then cancel' ? '81777011' : '81777012');
    await w.at(today).run();
    const paid = await w.one(`select payment_ref::text as ref, amount_cents::int as amount from manual_payments where entry_type = 'payment' and family_id = $1`, [done.familyId]);
    assert.equal(paid.amount, 10900);
    const credit = () => w.one(`select c.remaining_cents::int as left, c.voided from tuition_credits c where c.family_id = $1`, [done.familyId]);
    const cancel = () => withTx(w.pool as any, client => endMembership(client, { membershipId: done.members[0].membershipId, endsOn: today, today, by: 'desk@example.test' }));
    const refund = async () => {
      const payment = await loadPaidPayment(w.pool as any, { paymentRef: paid.ref });
      await withTx(w.pool as any, client => saveMoneyBack(client, {
        claimKey: 'refund-' + done.familyId, type: 'refund', paid: payment!, lines: splitRefund(payment!.lines, [], payment!.totalCents), on: today, transactionId: order === 'refund then cancel' ? '70000000011' : '70000000012',
        invoiceNumber: null, reason: 'Left', actorEmail: 'lead@example.test',
      }));
    };
    if (order === 'refund then cancel') { await refund(); assert.equal((await credit()).left, 10000, 'still a member, so it waits for the next payment'); await cancel(); }
    else { await cancel(); assert.deepEqual(await credit(), { left: 0, voided: false }); await refund(); }
    assert.deepEqual(await credit(), { left: 0, voided: true }, order);
  }
});

test('part used, then canceled: only the rest is canceled', async () => {
  await crmBills();
  const done = (await enroll({ planId: plan.small, introOn: today })).json;
  await billed('waunakee', done.familyId, today);
  assert.equal(await cents(), 4100);
  await withTx(w.pool as any, client => endMembership(client, { membershipId: done.members[0].membershipId, endsOn: today, today, by: 'desk@example.test' }));
  assert.equal(await cents(), 0);
  const [month] = await introMonths(w.pool as any, 'waunakee');
  assert.deepEqual([month.students, month.amountCents, month.canceled], [1, 5900, 1], 'counted for what it was worth');
});

test('the owner sets the start date after somebody enrolled: only a later first payment moves to the CRM, once', async () => {
  await enroll({ introOn: today });
  await enroll({ firstName: 'Ben', birthDate: '2018-02-02', introOn: today }, { firstPaymentOn: plus(20) });
  const move = () => withTx(w.pool as any, client => introCreditsToLedger(client, { merchantId: 'waunakee', startOn: plus(8), today, by: 'owner@example.test' }));
  assert.equal(await move(), 1);
  assert.equal(await move(), 0);
  assert.deepEqual(await w.rows(`select first_key, taken_by from intro_credits order by first_key`), [{ first_key: 'avery', taken_by: 'desk' }, { first_key: 'ben', taken_by: 'crm' }]);
  assert.equal(await cents(), 10000);
});

test('a request keeps every day it was sent, and staff who approve it later see the right question', async () => {
  const row = (at: string) => saveEnrollmentRequest(w.pool as never, {
    locationId: 'waunakee', planId: plan.waunakee, term: 'monthly', leadId: null, guardian: { first: 'Pat', last: 'Vale', email: 'pat@example.test', phone: '' },
    child: { firstName: 'Avery', lastName: 'Vale', birthDate: '', age: '' },
  }, new Date(at));
  await row('2026-12-19T18:00:00Z');
  await row('2026-12-21T18:00:00Z');
  await row('2026-12-21T19:00:00Z');
  await w.pool.query(`update enrollment_requests set created_at = '2026-12-19T18:00:00Z'`);
  const request = await w.one(`select id::text as id, sent_days::text as days from enrollment_requests`);
  assert.equal(request.days, '{2026-12-19,2026-12-21}');
  const open = await decide({ requestId: request.id });
  assert.deepEqual([open.code, open.days, open.words], ['ask', ['2026-12-19', '2026-12-21', '2026-12-24'], 'Was Avery’s intro class the day they asked to join, or today?']);
  assert.deepEqual(await decide({ requestId: request.id, answer: '2026-12-21' }).then(item => [item.code, item.words]), ['given', 'Intro class Mon, Dec 21, the day they asked to join: $100 off.']);
  await assert.rejects(decide({ requestId: request.id, answer: '2026-12-20' }), (err: any) => err.code === 'bad_intro_day');
  await booking(await lead(), '2026-12-21T17:00:00Z');
  assert.equal(await code({ requestId: request.id }), 'given', 'the booking matches a day they sent it');
  assert.equal(await code({ requestId: request.id, locationId: 'verona' }), 'other_day', 'a request at another school says nothing here');
});

test('the public form says the same thing to everybody and cannot claim it', async () => {
  const send = (email: string, over: Record<string, unknown> = {}) => api('POST', '/v1/public/enroll/member', { school: 'waunakee', planId: plan.waunakee, email, guardianName: 'Pat Vale', childName: 'Avery Vale', introOn: today, ...over }, { anon: true });
  await booking(await lead(), new Date(Date.now() - 60000).toISOString());
  const known = await send('pat@example.test');
  const unknown = await send('nobody@example.test');
  assert.deepEqual([known.status, known.json], [201, unknown.json]);
  assert.equal(known.json.introWords, 'If your intro class was today, we will take $100 off when we confirm it.');
  assert.equal(await n('intro_credits'), 0);
  const plans = (await api('GET', '/v1/public/enroll/plans?school=waunakee', undefined, { anon: true })).json;
  assert.deepEqual(plans.introCredit, { amountCents: 10000 });
  assert.equal((await api('GET', '/v1/public/enroll/plans?school=goninjaW', undefined, { anon: true })).json.introCredit, undefined);
  await w.pool.query(`update intro_credit_settings set is_on = false where location_id = 'waunakee'`);
  assert.equal((await send('third@example.test')).json.introWords, undefined);
  assert.equal(await n(`enrollment_requests where children::text like '%introOn%'`), 0);
});

test('a school that is off answers exactly as before', async () => {
  await w.pool.query(`update intro_credit_settings set is_on = false`);
  const old = (await api('POST', '/v1/enroll/quote', { locationId: 'waunakee', planIds: [plan.waunakee] })).json;
  assert.deepEqual((await quote({ introOn: today })).json, old);
  const done = await enroll({ introOn: today });
  assert.equal(done.status, 201);
  assert.deepEqual(Object.keys(done.json.members[0]).sort(), ['amountCents', 'memberId', 'membershipId', 'name', 'nextPaymentOn', 'pays', 'planName']);
  assert.equal(await n('intro_credits'), 0);
  // An old page that sends only plan ids gets the old answer from a school that is on, too.
  await w.pool.query(`update intro_credit_settings set is_on = true`);
  assert.deepEqual((await api('POST', '/v1/enroll/quote', { locationId: 'waunakee', planIds: [plan.waunakee] })).json, old);
});

test('the offer changed while the form was open: nothing is saved', async () => {
  await w.pool.query(`update intro_credit_settings set amount_cents = 5000 where location_id = 'waunakee'`);
  const stale = await enroll({ introOn: today, quotedCreditCents: 10000 });
  assert.deepEqual([stale.status, stale.json.error.code, await n('members')], [409, 'intro_credit_changed', 0]);
  await w.pool.query(`update intro_credit_settings set is_on = false where location_id = 'waunakee'`);
  assert.equal((await enroll({ introOn: today, quotedCreditCents: 10000 })).json.error.code, 'intro_credit_changed');
});

test('converting a lead and adding a family member give the same answers', async () => {
  await crmBills();
  const convert = (leadId: string, over: Record<string, unknown> = {}) => api('POST', '/v1/members/pipeline/convert-with-plan', { leadId, planId: plan.waunakee, ...over });
  const id = await lead({ first_name: 'Avery', last_name: 'Vale' });
  assert.equal((await convert(id)).json.error.code, 'intro_answer_needed');
  assert.equal((await w.one(`select pipeline_status from leads where id = $1`, [id])).pipeline_status, 'trial_booked');
  const done = await convert(id, { introOn: today });
  assert.deepEqual([done.status, done.json.introCredit?.code, done.json.dueCents, done.json.introCredit?.takenBy], [201, 'given', 10900, 'crm'], JSON.stringify(done.json));
  // Marked as here for the trial. Converting changes the lead, and the answer must not.
  const marked = await lead({ child_name: 'Ben Vale', trial_on: today, pipeline_status: 'trial_attended' });
  const ben = await convert(marked);
  assert.deepEqual([ben.json.introCredit?.code, await n(`intro_credits where known_from = 'lead'`)], ['given', 1], JSON.stringify(ben.json));
  // Paid for the year: nothing is billed later, so the desk takes it off.
  await w.pool.query(`update plans set offered = false where id = $1`, [plan.weeks]);
  const year = await api('POST', '/v1/members/pipeline/convert-with-plan', { leadId: await lead({ child_name: 'Cam Vale' }), introOn: today, planId: plan.weeks, term: 'prepaid_12mo' }, { role: 'owner' });
  assert.deepEqual([year.json.introCredit?.takenBy, year.json.dueCents], ['desk', year.json.billingAmountCents - 10000]);

  const family = (await w.one(`select family_id::text as id from members limit 1`)).id;
  const add = (over: Record<string, unknown> = {}) => api('POST', `/v1/families/${family}/members`, { person: { firstName: 'Dee', lastName: 'Vale', birthDate: '2019-01-01' }, planId: plan.waunakee, ...over });
  assert.equal((await add()).json.error.code, 'intro_answer_needed');
  const dee = (await add({ introOn: today })).json.member;
  assert.deepEqual([dee.introCredit.code, dee.dueCents], ['given', dee.billingAmountCents - 10000]);
});

test('only the right to change prices changes the offer, and it is kept in the history', async () => {
  const save = (body: Record<string, unknown>, who: Who) => api('POST', '/v1/enroll/intro-credit', { locationId: 'waunakee', on: true, amountCents: 5000, ...body }, who);
  assert.equal((await save({}, {})).status, 403);
  assert.equal((await save({}, { role: 'coach' })).status, 403);
  assert.equal((await save({}, { anon: true })).status, 401);
  for (const bad of [{ amountCents: 99 }, { amountCents: 50001 }, { amountCents: 100.5 }, { on: 'yes' }]) assert.equal((await save(bad, { role: 'owner' })).status, 400, JSON.stringify(bad));
  assert.deepEqual((await save({ on: false }, { role: 'owner' })).json, { introCredit: { on: false, amountCents: 5000 } });
  assert.deepEqual((await w.one(`select section, subject, changes from school_settings_history order by changed_at desc limit 1`)), {
    section: 'plans', subject: 'Same-day intro credit', changes: [{ key: 'Offer', from: true, to: false }, { key: 'Amount', from: '$100', to: '$50' }] });
  await save({ on: true }, { role: 'owner' });
  await enroll({ introOn: today });
  const page = (await api('GET', '/v1/enroll/memberships?locationId=waunakee')).json;
  assert.deepEqual([page.introCredit.on, page.introCredit.amountCents, page.introCredit.months, page.can.change], [true, 5000, [{ month: today.slice(0, 7), students: 1, amountCents: 5000, canceled: 0 }], false]);
});

test('nothing is sent to anybody', async () => {
  const before = await Promise.all(['outbound_messages', 'message_outbox', 'outbound_log'].map(name => w.one(`select to_regclass($1) as t`, [name])));
  await enroll({ introOn: today });
  for (const row of before) if (row.t) assert.equal(await n(String(row.t)), 0, String(row.t));
});
