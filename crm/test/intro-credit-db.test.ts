/** The same-day intro credit: who gets it, once, and what the family pays. Real Postgres, a fake card network, invented people. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withTx } from '../src/query.ts';
import { signToken } from '../src/auth.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { endMembership } from '../src/billing-schedule.ts';
import { collectedRevenue } from '../src/collected-revenue.ts';
import { chicagoToday, dayLabel } from '../src/dates.ts';
import { issueEnrollLink, publicEnrollComplete } from '../src/enroll-desk.ts';
import { saveEnrollmentRequest } from '../src/enroll-household.ts';
import { introCredit, introMonths, placeIntroCredits, type IntroAsk } from '../src/intro-credit.ts';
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
  assert.deepEqual([late.code, late.hint], ['ask', 'They were booked on Thu, Dec 24.'], '12:30 AM is the next day');
  await w.pool.query(`update class_sessions set starts_at = '2026-11-01T06:30:00Z', ends_at = '2026-11-01T07:30:00Z'`);
  assert.equal(await code({ leadId: id, now: new Date('2026-11-02T05:30:00Z') }), 'given', 'the day the clocks go back has 25 hours');
});

test('an earlier class with proof decides, on every lead with that email and child', async () => {
  const [first, second] = [await lead(), await lead()];
  await booking(second, '2026-12-24T17:00:00Z');
  await w.pool.query(`insert into attendance (lead_id, location_id, attended_on, status, source) values ($1, 'waunakee', '2026-12-10', 'present', 'staff')`, [first]);
  const row = await decide({ leadId: second });
  assert.deepEqual([row.code, row.introOn, row.creditCents, row.words], ['other_day', '2026-12-10', 0, 'No intro credit: our records show Avery’s intro class on Thu, Dec 10.']);
  assert.equal(await code({ leadId: second, answer: '2026-12-24' }), 'other_day', 'a Yes does not beat it');
  // Another child in the same family is another story, even when their brother's lead is on the form.
  assert.equal(await code({ leadId: second, child: { first: 'Ben', last: 'Vale', birthDate: '2018-01-01' } }), 'ask');
});

test('an earlier booking nobody marked never takes the credit away: staff are asked, with the date', async () => {
  const id = await lead();
  await booking(id, '2026-12-22T23:00:00Z');
  assert.deepEqual(await decide({ leadId: id }).then(row => [row.code, row.hint]), ['ask', 'They were booked on Tue, Dec 22.']);
  const book = await booking(id, '2026-12-24T17:00:00Z');
  const row = await decide({ leadId: id });
  assert.deepEqual([row.code, row.days, row.hint], ['ask', ['2026-12-24'], 'They were also booked on Tue, Dec 22.']);
  assert.deepEqual(await decide({ leadId: id, answer: '2026-12-24' }).then(item => [item.code, item.creditCents]), ['given', 10000]);
  assert.equal(await code({ leadId: id, answer: 'no' }), 'said_no');
  assert.equal(await code({ leadId: id, who: 'parent' }), 'parent_maybe');
  // Marked as not here on the first day: today's class is the intro class, and nobody has to answer.
  for (const status of ['released', 'no_show', 'cancelled']) {
    await w.pool.query(`update bookings set status = $1 where id <> $2`, [status, book]);
    assert.deepEqual(await decide({ leadId: id }).then(item => [item.code, item.bookingId]), ['given', book], status);
  }
});

test('a trial date that passed, a missed class, or a later date is not an intro class: staff are asked, with the date', async () => {
  const id = await lead({ trial_on: '2026-12-15' });
  const hint = async () => { const row = await decide({ leadId: id }); assert.deepEqual([row.code, row.question, row.days], ['ask', 'Was Avery’s intro class today?', ['2026-12-24']]); return row.hint; };
  assert.equal(await hint(), 'Their lead says the trial was Tue, Dec 15.');
  assert.equal((await decide({ leadId: id, answer: '2026-12-24' })).creditCents, 10000);
  await booking(id, '2026-12-15T23:00:00Z', 'cancelled');
  assert.equal(await hint(), 'Their lead says the trial was Tue, Dec 15.');
  for (const status of ['released', 'no_show']) {
    await w.pool.query(`update bookings set status = $1`, [status]);
    assert.equal(await hint(), 'They were booked on Tue, Dec 15 but not marked here.', status);
  }
  await w.pool.query(`delete from bookings`);
  await w.pool.query(`update leads set trial_on = '2027-01-08'`);
  assert.equal(await hint(), 'Their lead says the trial is Fri, Jan 8.');
  await w.pool.query(`update leads set pipeline_status = 'trial_attended'`);
  assert.equal(await code({ leadId: id }), 'ask', 'nobody was at a class that is still to come');
});

test('a lead with no child’s name is about the only student on the form, and nobody when there are two', async () => {
  const id = await lead({ child_name: null, email: null });
  await booking(id, new Date(Date.now() - 60000).toISOString());
  assert.equal((await quote({}, { leadId: id })).json.lines[0].intro.code, 'given');
  const two = form({}, { leadId: id });
  two.students.push({ ...two.students[0], firstName: 'Ben', birthDate: '2018-02-02' });
  assert.deepEqual((await api('POST', '/v1/enroll/quote', two)).json.lines.map((line: any) => line.intro.code), ['ask', 'ask']);
  assert.equal((await api('POST', '/v1/enroll/household', two)).json.error.code, 'intro_answer_needed');
});

test('a lead’s trial date, a check-in, and a class mark', async () => {
  const id = await lead({ trial_on: '2026-12-24' });
  assert.deepEqual(await decide({ leadId: id }).then(row => [row.code, row.hint]), ['ask', 'Their lead says the trial is today.']);
  await w.pool.query(`update leads set pipeline_status = 'trial_attended'`);
  assert.deepEqual(await decide({ leadId: id }).then(row => [row.code, row.knownFrom]), ['given', 'lead']);
  await w.pool.query(`update leads set trial_on = '2026-12-20', pipeline_status = 'trial_booked'`);
  assert.equal((await decide({ leadId: id })).hint, 'Their lead says the trial was Sun, Dec 20.');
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
  await w.pool.query(`update memberships set status = 'cancelled'`);
  for (const [name, price] of [['Free Class', 0], ['Intro Class', 1000], ['Free Trials', 1000], ['Complimentary Week', 0]]) {
    await w.pool.query(`update plans set name = $1, amount_cents = $2 where id = (select plan_id from memberships limit 1)`, [name, price]);
    assert.equal(await code(mine), 'given', String(name));
  }
  await w.pool.query(`update plans set name = 'Standard', amount_cents = 10000 where id = (select plan_id from memberships limit 1)`);
  await w.pool.query(`update memberships set status = 'cancelled'`);
  assert.deepEqual(await decide(mine).then(row => [row.code, row.words]), ['not_first', 'No intro credit: Avery had a membership before.']);
  assert.equal(await code({ ...mine, answer: '2026-12-24' }), 'not_first', 'a Yes does not beat it');
  // Without the family on the form, the parent's email or the name and birthday still finds them.
  await w.pool.query(`update members set last_name = 'Vale', birth_date = '2016-05-01' where id = $1`, [kid.member]);
  assert.equal(await code({ guardianEmail: 'new@example.test' }), 'not_first');
  assert.equal(await code({ guardianEmail: 'new@example.test', child: { first: 'Avery', last: 'Vale', birthDate: '2015-01-01' } }), 'ask');
});

test('a former GymDesk member is not new, somebody who only tried a class there is, and a blank record is for staff to judge', async () => {
  const former = (planName: string, joined: string | null = null, canceled: string | null = null) => w.pool.query(
    `insert into imported_former_members (location_id, gymdesk_member_id, status, first_name, last_name, email, plan_name, joined_on, canceled_on) values ('verona', 'g1', 'inactive', 'Avery', 'Vale', 'PAT@example.test', $1, $2, $3)
     on conflict (location_id, gymdesk_member_id) do update set plan_name = excluded.plan_name, joined_on = excluded.joined_on, canceled_on = excluded.canceled_on`, [planName, joined, canceled]);
  await former('Tigers 2x');
  assert.equal(await code(), 'not_first');
  for (const name of ['Free Trial', 'Free Trials', 'Intro class']) { await former(name); assert.deepEqual(await decide().then(row => [row.code, row.hint]), ['ask', ''], name); }
  await former('', '2021-01-10', '2024-06-30');
  const doubt = 'GymDesk shows them as a former member, joined Jan 2021, canceled Jun 2024.';
  assert.deepEqual(await decide().then(row => [row.code, row.hint]), ['ask', doubt]);
  const id = await lead();
  await booking(id, '2026-12-24T17:00:00Z');
  assert.deepEqual(await decide({ leadId: id }).then(row => [row.code, row.hint]), ['ask', doubt], 'a class today does not settle it either');
  await former('');
  assert.equal((await decide()).hint, 'GymDesk shows them as a former member.');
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
  assert.deepEqual([kid.introCredit, kid.dueCents, kid.carryCents, kid.amountCents], [{ code: 'given', words: 'Intro class today: $100 off.', creditCents: 10000, takenBy: 'desk', crmCents: 0 }, 10900, 0, 20900]);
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
    const row: Record<string, string> = { brand: `'lvlup'`, member_id: 'gen_random_uuid()', first_key: `'zed'`, last_key: `'other'`, birth_date: `'2010-01-01'`, first_price_cents: '100', guardian_email: `'zed@example.test'`, ...over };
    return w.pool.query(`insert into intro_credits (membership_id, location_id, amount_cents, taken_by, first_payment_on, intro_on, known_from, recorded_by, ${Object.keys(row).join(', ')})
      values ('${made.membershipId}', 'waunakee', 100, 'desk', now(), now(), 'staff', 'x', ${Object.values(row).join(', ')})`);
  };
  await assert.rejects(add({ member_id: `'${made.memberId}'` }), /intro_credits_member_idx/);
  await assert.rejects(add({ first_key: `'avery'`, guardian_email: `'pat@example.test'`, birth_date: `'2016-05-01'` }), /intro_credits_(email|birth)_idx/);
  await assert.rejects(add({ first_key: `'avery'`, last_key: `'other'`, guardian_email: `'pat@example.test'`, birth_date: `'2016-05-01'` }), /intro_credits_email_idx/);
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
  assert.equal(again.intro.words, `No intro credit: Avery already had it on ${dayLabel(today)}. It was canceled.`);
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
  const move = () => withTx(w.pool as any, client => placeIntroCredits(client, { merchantId: 'waunakee', startOn: plus(8), by: 'owner@example.test' }));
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
  assert.equal(await code({ requestId: request.id, locationId: 'verona' }), 'ask', 'a request at another school says nothing here');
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

// ---- found in review ----

let sales = 1;
/** The register's own tuition sale, in cash. */
async function sale(memberId: string, amountCents: number, lines: Array<Record<string, unknown>> = [{ amountCents }], locationId = 'waunakee') {
  const res = await handleWorkerRequest(new Request('https://crm.test/v1/pos/manual-payment', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + signToken({ role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 } as never, SECRET) },
    body: JSON.stringify({ method: 'cash', locationId, register: true, saleKey: `pos-test-0000-${String(++sales).padStart(4, '0')}`, memberId, expectedTotalCents: amountCents,
      lineItems: lines.map(line => ({ kind: 'misc', taxable: false, category: 'tuition', description: 'Tuition', qty: 1, refId: '', ...line })) }),
  }), { ...env, MANUAL_PAYMENTS_ENABLED: '1' } as never, undefined, { pool: w.pool });
  const saved = await res.json() as any;
  if (res.status < 400) assert.equal(saved.persisted, true);
  return { status: res.status, json: saved };
}
/** What the button after enrolling sends: one line for each child, naming the membership. */
const familySale = (members: any[]) => sale(members[0].memberId, members.reduce((sum, row) => sum + row.dueCents, 0), members.map(row => ({ amountCents: row.dueCents, membershipId: row.membershipId })));
const patch = async (startOn: string | null) => {
  const res = await api('PATCH', '/v1/admin/billing/config', { schools: [{ locationId: 'waunakee', startOn }] }, { role: 'owner' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
};
const billingOff = () => w.pool.query(`update merchant_accounts set tuition_billing_on = false where location_id = 'waunakee'`);
const items = () => w.rows(`select bill_date::text as day, status, needs_staff as staff, amount_cents::int as amount, credit_cents::int as credit from recurring_billing_items order by bill_date, amount_cents`);
/** A GymDesk payment of somebody else's, so the pull looks fresh on that day. */
const fresh = (day: string) => w.pool.query(`insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind) values ('waunakee', 'gd-other', $1, $2::date - 1, 4200, 'paid', 'tuition')`, ['fresh-' + day, day]);
async function billedLater(familyId: string, day: string) { await fresh(day); return billed('waunakee', familyId, day); }
const sample = { birthDate: '2016-05-01', lastName: 'Vale' };
async function siblings(names: string[], planId = plan.waunakee) {
  const body = form();
  body.students = names.map((firstName, i) => ({ ...sample, firstName, birthDate: `201${i + 2}-02-02`, planId, introOn: today })) as never;
  const done = await api('POST', '/v1/enroll/household', body);
  assert.equal(done.status, 201, JSON.stringify(done.json));
  return done.json;
}
const profileOf = async (memberId: string) => (await api('GET', `/v1/desk/members/${memberId}`, undefined, { role: 'owner' })).json.upcoming;

/** What a person sees: each open bill, why it waits, and the payment it might belong to. */
const waiting = async () => (await planBillingRun(w.pool as any, { on: today, locationIds: ['waunakee'] })).lines.map(line => [line.action, line.reason, line.openPayments[0]?.cents]);

test('two children paid in one $218.00 sale under one of them: both bills are paid and no card is charged', async () => {
  await crmBills();
  const done = await siblings(['Avery', 'Ben']);
  await sale(done.members[0].memberId, 21800);
  await billed('waunakee', done.familyId, today);
  assert.deepEqual(w.charges, []);
  const paid = { day: today, status: 'settled', staff: false, amount: 10900, credit: 10000 };
  assert.deepEqual([await items(), await cents()], [[paid, paid], 0]);
});

for (const [name, kids, amount] of [['$220.00 for two', ['Avery', 'Ben'], 22000], ['the total of two when there are three', ['Avery', 'Ben', 'Cam'], 21800]] as const) {
  test(`one sale that could be for several children is for a person to look at: ${name}`, async () => {
    await crmBills();
    const done = await siblings([...kids]);
    await sale(done.members[0].memberId, amount);
    await billed('waunakee', done.familyId, today);
    assert.deepEqual(w.charges, []);
    assert.deepEqual(await waiting(), kids.map(() => ['decide', 'paid_ahead', amount]));
  });
}

test('a price where two children’s total is also one child’s full price is not guessed', async () => {
  await crmBills();
  plan.even = String((await w.one(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ('waunakee', 'LVLUP even', 'taekwondo', 20000, 'monthly', true) returning id`)).id);
  const done = await siblings(['Avery', 'Ben'], plan.even);
  await sale(done.members[0].memberId, 20000);
  await billed('waunakee', done.familyId, today);
  assert.deepEqual([w.charges, await waiting()], [[], [0, 1].map(() => ['decide', 'paid_ahead', 20000])]);
});

test('one child paid at the desk, the other by card: each gets their own credit once', async () => {
  await crmBills();
  const done = await siblings(['Avery', 'Ben']);
  await sale(done.members[0].memberId, 10900);
  await billed('waunakee', done.familyId, today);
  assert.deepEqual([w.charges.length, (await items()).map(row => [row.status, row.amount, row.credit]).sort(), await cents()], [1, [['charged', 10900, 10000], ['settled', 10900, 10000]], 0]);
});

for (const when of ['before they enroll', 'after they enroll']) {
  test(`a price under $100, the first payment at the desk and the next one here, start date set ${when}: the rest comes off by itself`, async () => {
    await billingOff();
    if (when === 'before they enroll') await patch(plus(15));
    const seen = (await quote({ planId: plan.small, introOn: today })).json.lines[0];
    const done = (await enroll({ planId: plan.small, introOn: today })).json;
    if (when === 'after they enroll') await patch(plus(15));
    else assert.deepEqual([seen.intro.crmCents, done.members[0].introCredit.crmCents, done.members[0].introCredit.takenBy], [4100, 4100, 'desk']);
    assert.deepEqual([seen.intro.takenBy, done.members[0].dueCents, done.members[0].carryCents, await cents()], ['desk', 0, 4100, 4100]);
    await patch(plus(15));
    assert.equal(await cents(), 4100, 'saving the same date again adds nothing');
    const next = done.members[0].nextPaymentOn;
    await billedLater(done.familyId, next);
    assert.deepEqual((await items()).filter(row => row.day === next), [{ day: next, status: 'charged', staff: false, amount: 1800, credit: 4100 }]);
    const given = (await api('GET', `/v1/tuition-credits?memberId=${done.members[0].memberId}`, undefined, { role: 'owner' })).json.introCredit;
    assert.deepEqual([given.takenBy, given.amountCents, given.crmCents], ['desk', 10000, 4100]);
    const [month] = await introMonths(w.pool as any, 'waunakee');
    assert.deepEqual([month.students, month.amountCents], [1, 10000]);
  });
}

test('the start date is set to today, after somebody enrolled today: the credit counts whoever took the payment', async () => {
  const day = async (paid: number) => {
    await w.reset();
    await w.pool.query('truncate intro_credits, tuition_credits, tuition_credit_events, manual_payments, guardians cascade');
    await w.pool.query(`update merchant_accounts set billing_start_on = null, tuition_billing_on = false`);
    await w.pool.query(`update recurring_billing_config set enabled = false`);
    plan.waunakee = String((await w.one(`insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', 'LVLUP waunakee', 'taekwondo', 20900, 'monthly') returning id`)).id);
    const before = w.charges.length;
    const done = (await enroll({ introOn: today })).json;
    assert.equal(done.members[0].introCredit.takenBy, 'desk');
    if (paid) await w.deskPaid(done.familyId, today, paid, { memberId: done.members[0].memberId });
    await patch(today);
    await billed('waunakee', done.familyId, today);
    return [w.charges.length - before, (await items()).map(row => [row.status, row.amount, row.credit]), await cents()];
  };
  assert.deepEqual(await day(0), [1, [['charged', 10900, 10000]], 0], 'nobody took it yet');
  assert.deepEqual(await day(10900), [0, [['settled', 10900, 10000]], 0], 'the desk took $109.00');
  assert.deepEqual(await day(20900), [0, [['settled', 20900, 0]], 10000], 'the desk took the whole price, so the credit is still there');
});

test('the start date moves later after the desk took $109.00: $100 comes off once', async () => {
  await crmBills();
  await billingOff();
  const done = (await enroll({ introOn: today })).json;
  await w.deskPaid(done.familyId, today, 10900, { memberId: done.members[0].memberId });
  await patch(plus(40));
  assert.deepEqual([await w.one(`select taken_by, credit_id from intro_credits`), await cents()], [{ taken_by: 'desk', credit_id: null }, 0]);
  await billedLater(done.familyId, plus(40));
  for (const item of await w.rows(`select id::text as id from recurring_billing_items where needs_staff order by bill_date`)) {
    await api('POST', `/v1/admin/billing/items/${item.id}/resolve`, { action: 'paid_elsewhere', note: 'Paid at the desk' }, { role: 'owner' });
  }
  await fresh(plus(62));
  await w.through(plus(58), plus(63));
  const charged = (await items()).filter(row => row.status === 'charged');
  assert.deepEqual(charged.map(row => [row.amount, row.credit]), [[20900, 0]]);
});

test('the start date moves later and nobody paid yet: the desk is told, and moving it back gives one credit', async () => {
  await crmBills();
  await billingOff();
  const kid = (await enroll({ introOn: today })).json.members[0];
  assert.equal((await profileOf(kid.memberId)).introCredit, null, 'the credit is in the ledger');
  await patch(plus(40));
  assert.deepEqual([await cents(), (await profileOf(kid.memberId)).introCredit], [0, { creditCents: 10000, dueCents: 10900 }]);
  await patch(today);
  assert.deepEqual([await cents(), (await w.one(`select taken_by from intro_credits`)).taken_by, await n('tuition_credits where not voided')], [10000, 'crm', 1]);
  await patch(null);
  assert.deepEqual([await cents(), (await w.one(`select taken_by from intro_credits`)).taken_by], [0, 'desk']);
});

test('the start date moves later after the desk took the whole price: the credit still waits for them', async () => {
  await crmBills();
  await billingOff();
  const done = (await enroll({ introOn: today })).json;
  await w.deskPaid(done.familyId, today, 20900, { memberId: done.members[0].memberId });
  await patch(plus(40));
  assert.equal(await cents(), 10000);
});

test('one sale for two children, and then the start date moves or one of them leaves: neither credit is left over', async () => {
  await crmBills();
  await billingOff();
  const done = await siblings(['Avery', 'Ben']);
  await sale(done.members[0].memberId, 21800);
  await patch(plus(40));
  assert.deepEqual([await cents(), await n(`intro_credits where taken_by = 'desk'`)], [0, 2]);
  const gone = await api('POST', '/v1/members/pipeline/cancel', { memberId: done.members[1].memberId, reason: 'Moved' });
  assert.equal(gone.json.introCreditDeskCents, undefined);
  assert.equal(await n('intro_credits where undone_at is null'), 2);
});

test('a credit staff canceled does not come back when the start date moves', async () => {
  await crmBills();
  await billingOff();
  const kid = (await enroll({ introOn: today })).json.members[0];
  const credit = (await w.one(`select id::text as id from tuition_credits`)).id;
  const gone = await api('POST', `/v1/tuition-credits/${credit}/cancel`, { reason: 'Mistake' }, { role: 'owner' });
  assert.equal(gone.status, 200, JSON.stringify(gone.json));
  await patch(plus(40));
  await patch(today);
  assert.equal(await cents(), 0);
  assert.equal((await profileOf(kid.memberId)).introCredit, null);
});

test('the desk is told $109.00 on the profile, and that it is paid once it is', async () => {
  const kid = (await enroll({ introOn: today })).json.members[0];
  const before = await profileOf(kid.memberId);
  assert.deepEqual([before.amountCents, before.deskCollects, before.introCredit, before.paidAtDesk], [20900, true, { creditCents: 10000, dueCents: 10900 }, false]);
  await sale(kid.memberId, 5000);
  assert.equal((await profileOf(kid.memberId)).paidAtDesk, false, 'part of it');
  await sale(kid.memberId, 5900);
  assert.equal((await profileOf(kid.memberId)).paidAtDesk, true);
  const plain = (await enroll({ firstName: 'Zed', birthDate: '2015-05-05', introOn: 'no' }, { guardian: { firstName: 'Lee', lastName: 'Oak', email: 'lee@example.test', phone: '' } })).json.members[0];
  assert.deepEqual(await profileOf(plain.memberId).then(row => [row.introCredit, row.paidAtDesk]), [null, false]);
});

test('two children paid in one sale at the desk are both shown as paid, and a smaller sale pays one', async () => {
  const done = await siblings(['Avery', 'Ben']);
  const paid = () => Promise.all(done.members.map((row: any) => profileOf(row.memberId).then(up => up.paidAtDesk)));
  await sale(done.members[0].memberId, 10900);
  assert.deepEqual(await paid(), [true, false]);
  await w.pool.query('truncate manual_payments cascade');
  await sale(done.members[0].memberId, 21800);
  assert.deepEqual(await paid(), [true, true]);
});

test('two children asked to join on their intro day, approved later on one form: each has their own days, and both requests are done', async () => {
  const sent = plus(-3);
  for (const firstName of ['Avery', 'Ben']) {
    await saveEnrollmentRequest(w.pool as never, { locationId: 'waunakee', planId: plan.waunakee, term: 'monthly', leadId: null, guardian: { first: 'Pat', last: 'Vale', email: 'pat@example.test', phone: '' },
      child: { firstName, lastName: 'Vale', birthDate: '', age: '' } }, new Date(sent + 'T18:00:00Z'));
  }
  await w.pool.query(`update enrollment_requests set created_at = $1::timestamptz`, [sent + 'T18:00:00Z']);
  const requestId = (await w.one(`select id::text as id from enrollment_requests where children->0->>'firstName' = 'Avery'`)).id;
  const body = form({ introOn: sent }, { requestId });
  body.students.push({ ...body.students[0], firstName: 'Ben', birthDate: '2018-02-02' });
  assert.deepEqual((await api('POST', '/v1/enroll/quote', { ...body, students: body.students.map(row => ({ ...row, introOn: '' })) })).json.lines.map((line: any) => line.intro.days), [[sent, today], [sent, today]]);
  const done = await api('POST', '/v1/enroll/household', body);
  assert.equal(done.status, 201, JSON.stringify(done.json));
  assert.deepEqual(done.json.members.map((row: any) => row.introCredit.creditCents), [10000, 10000]);
  assert.deepEqual(await w.rows(`select status, family_id::text as family from enrollment_requests`), [0, 1].map(() => ({ status: 'enrolled', family: done.json.familyId })));
});

test('a request of another family with the same first name is left alone', async () => {
  await saveEnrollmentRequest(w.pool as never, { locationId: 'waunakee', planId: plan.waunakee, term: 'monthly', leadId: null, guardian: { first: 'Lee', last: 'Oak', email: 'lee@example.test', phone: '' },
    child: { firstName: 'Avery', lastName: 'Oak', birthDate: '', age: '' } }, new Date(plus(-3) + 'T18:00:00Z'));
  assert.deepEqual((await quote()).json.lines[0].intro.days, [today]);
  await enroll({ introOn: today });
  assert.equal((await w.one(`select status from enrollment_requests`)).status, 'new');
});

test('moved to Go Ninja: the LVLUP credit is not used there, and it ends with the membership', async () => {
  await crmBills();
  const done = (await enroll({ introOn: today })).json;
  await w.pool.query(`update memberships set location_id = 'goninjaW'`);
  await w.pool.query(`update imported_billing_schedules set location_id = 'goninjaW', merchant_location_id = 'goninjaW'`);
  const plans = async () => (await planBillingRun(w.pool as any, { on: today, locationIds: ['goninjaW'] })).lines.map(line => [line.tuitionCents, line.creditCents]);
  assert.deepEqual(await plans(), [[20900, 0]]);
  await withTx(w.pool as any, client => endMembership(client, { membershipId: done.members[0].membershipId, endsOn: today, today, by: 'desk@example.test' }));
  assert.equal(await cents(), 0);
  assert.ok((await w.one(`select undone_at from intro_credits`)).undone_at);
});

test('a parent and a child with the same first name each get their own', async () => {
  await crmBills();
  assert.equal((await enroll({ firstName: 'Pat', birthDate: '1985-01-01', introOn: today })).json.members[0].introCredit.code, 'given');
  const child = await enroll({ firstName: 'Pat', birthDate: '2017-01-01', introOn: today });
  assert.deepEqual([child.status, child.json.members[0]?.introCredit.code, await n('intro_credits')], [201, 'given', 2], JSON.stringify(child.json));
});

test('the desk took $109.00 and they left before the bill was closed: the credit counts as used', async () => {
  for (const [who, start] of [['Avery', today], ['Blake', null]] as const) {
    await w.pool.query(`update merchant_accounts set billing_start_on = $1::date where location_id = 'waunakee'`, [start]);
    const done = (await enroll({ firstName: who, birthDate: '2015-03-03', introOn: today }, { guardian: { firstName: 'Pat', lastName: 'Vale', email: who.toLowerCase() + '@example.test', phone: '' } })).json;
    await sale(done.members[0].memberId, 10900);
    const gone = await api('POST', '/v1/members/pipeline/cancel', { memberId: done.members[0].memberId, reason: 'Moved' });
    assert.equal(gone.json.introCreditDeskCents, undefined, who);
  }
  assert.equal(await cents(), 0);
  assert.equal(await n('intro_credits where undone_at is null'), 2);
  assert.deepEqual(await w.rows(`select action, amount_cents::int as amount from tuition_credit_events order by created_at, id`), [{ action: 'issued', amount: 10000 }, { action: 'applied', amount: 10000 }]);
  const [month] = await introMonths(w.pool as any, 'waunakee');
  assert.deepEqual([month.students, month.amountCents, month.canceled], [2, 20000, 0]);
});

test('the public form promises nothing on a plan that cannot get it', async () => {
  const send = async (planId: string) => (await api('POST', '/v1/public/enroll/member', { school: 'waunakee', planId, email: 'pat@example.test', guardianName: 'Pat Vale', childName: 'Avery Vale' }, { anon: true })).json;
  assert.equal((await send(plan.waunakee)).introWords, 'If your intro class was today, we will take $100 off when we confirm it.');
  const trial = await send(plan.trialPlan);
  assert.deepEqual([trial.persisted, trial.introWords], [true, undefined]);
  assert.equal((await quote({ planId: plan.trialPlan })).json.lines[0].intro, undefined, 'and the form at the desk agrees');
});

test('the texted form says the same sentence to everybody, and nothing on a plan that cannot get it', async () => {
  const send = async (planId: string) => {
    const id = await lead({ first_name: 'Avery', last_name: 'Vale', email: 'other@example.test' });
    await booking(id, new Date(Date.now() - 60000).toISOString());
    const { token } = (await issueEnrollLink(w.pool as never, owner, { leadId: id, path: 'new', school: 'waunakee', plan: planId }, SECRET)).body as { token: string };
    const done = await publicEnrollComplete(w.pool as never, { token, parent: 'Pat Vale', child: 'Avery Vale', email: 'pat@example.test' }, { MEMBERS_PIPELINE_WRITE_ENABLED: '1' } as never, SECRET);
    return (done.body as { introWords?: string }).introWords;
  };
  assert.equal(await send(plan.waunakee), 'If your intro class was today, we will take $100 off when we confirm it.', 'even with a class today on file, because they may have been a member');
  assert.equal(await send(plan.trialPlan), undefined);
});

// ---- the first bill moves, or its school does ----

const HEAD = { role: 'owner' };
const intro = () => w.one(`select taken_by, first_payment_on::text as first, credit_id is not null as ledger, undone_at is not null as undone from intro_credits`);
const schedule = () => w.one(`select id::text as id, coalesce(crm_next_bill_on, gymdesk_next_bill_on)::text as due from imported_billing_schedules`);
const decideOn = async (body: Record<string, unknown>) => {
  const res = await api('POST', `/v1/admin/billing/schedules/${(await schedule()).id}/decide`, { note: 'They asked', ...body }, HEAD);
  assert.equal(res.status, 200, JSON.stringify(res.json));
};
const collects = async (school = 'waunakee') => {
  await w.pool.query(`update merchant_accounts set billing_paused = false, tuition_billing_on = true, environment = 'live' where location_id = $1`, [school]);
  await w.pool.query(`update recurring_billing_config set enabled = true, dry_run = false where id = 1`);
};
/** The card on file pays every bill from here to there. */
async function charge(familyId: string, from: string, to: string, school = 'waunakee') {
  await collects(school);
  await w.card(familyId, school, '81777001');
  await w.pool.query(`insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind) values ($1, 'gd-other', $2, $3::date - 1, 4200, 'paid', 'tuition')`, [school, 'fresh-' + from + school, from]);
  await w.through(from, to);
  return w.charges.map(row => row.cents);
}
const freeze = async (membershipId: string, startOn: string, endOn: string) => {
  const res = await api('POST', `/v1/memberships/${membershipId}/freeze`, { startOn, endOn, reason: 'medical' }, HEAD);
  assert.ok(res.status < 300, JSON.stringify(res.json));
};
const transfer = async (membershipId: string, toLocationId: string) => {
  const res = await api('POST', `/v1/memberships/${membershipId}/transfer`, { toLocationId, toPlanId: plan[toLocationId] }, HEAD);
  assert.ok(res.status < 300, JSON.stringify(res.json));
};
const reach: Record<string, (kid: any) => Promise<void>> = {
  hold: kid => freeze(kid.membershipId, plus(3), plus(34)),
  move: () => decideOn({ action: 'move_to', on: plus(36) }),
};
for (const [how, change] of Object.entries(reach)) {
  test(`a ${how} moves the first payment: the desk still takes $109.00 for it`, async () => {
    await billingOff();
    const done = (await enroll({ introOn: today }, { firstPaymentOn: plus(5) })).json;
    await change(done.members[0]);
    const due = (await schedule()).due;
    assert.ok(due > plus(30), due);
    assert.equal((await intro()).first, due);
    assert.deepEqual((await profileOf(done.members[0].memberId)).introCredit, { creditCents: 10000, dueCents: 10900 });
    await sale(done.members[0].memberId, 10900);
    assert.equal((await profileOf(done.members[0].memberId)).paidAtDesk, true, 'paid early, for the first payment');
  });

  test(`a ${how} moves the first payment, and then the start date is set before it: the card is charged $109.00 once`, async () => {
    await billingOff();
    const done = (await enroll({ introOn: today }, { firstPaymentOn: plus(5) })).json;
    await change(done.members[0]);
    const due = (await schedule()).due;
    await patch(plus(20));
    assert.deepEqual([(await intro()).taken_by, await cents()], ['crm', 10000]);
    assert.deepEqual(await charge(done.familyId, due, plus(2, due)), [10900]);
    assert.equal(await cents(), 0);
  });

  test(`the start date is known, and a ${how} moves the first payment past it: the card is charged $109.00`, async () => {
    await billingOff();
    await patch(plus(20));
    const done = (await enroll({ introOn: today }, { firstPaymentOn: plus(5) })).json;
    assert.equal((await intro()).taken_by, 'desk');
    await change(done.members[0]);
    const due = (await schedule()).due;
    assert.deepEqual([(await intro()).taken_by, await cents(), (await profileOf(done.members[0].memberId)).introCredit], ['crm', 10000, null]);
    assert.deepEqual(await charge(done.familyId, due, plus(2, due)), [10900]);
  });

  test(`the desk took $109.00, and then a ${how} moves the bill past a later start date: $100 came off once`, async () => {
    await billingOff();
    const done = (await enroll({ introOn: today }, { firstPaymentOn: plus(5) })).json;
    await sale(done.members[0].memberId, 10900);
    await change(done.members[0]);
    const due = (await schedule()).due;
    await patch(plus(20));
    assert.deepEqual(await charge(done.familyId, due, plus(2, due)), [], 'the $109.00 pays the moved bill');
    assert.deepEqual([(await items()).map(row => [row.status, row.amount, row.credit]), await cents()], [[['settled', 10900, 10000]], 0]);
  });
}

test('moved to a day before the start date and back: one credit, and the last place decides', async () => {
  await billingOff();
  await patch(plus(20));
  await enroll({ introOn: today }, { firstPaymentOn: plus(25) });
  assert.equal(await cents(), 10000);
  await decideOn({ action: 'move_to', on: plus(10) });
  assert.deepEqual([await cents(), (await intro()).taken_by], [0, 'desk']);
  await decideOn({ action: 'move_to', on: plus(28) });
  assert.deepEqual([await cents(), (await intro()).taken_by, await n('tuition_credits where not voided')], [10000, 'crm', 1]);
});

test('a hold that ends early brings the first payment back, and the credit with it', async () => {
  await billingOff();
  const done = (await enroll({ introOn: today }, { firstPaymentOn: plus(5) })).json;
  await freeze(done.members[0].membershipId, today, plus(40));
  const held = (await schedule()).due;
  const res = await api('POST', `/v1/memberships/${done.members[0].membershipId}/resume`, { resumeOn: plus(10) }, HEAD);
  assert.ok(res.status < 300, JSON.stringify(res.json));
  const due = (await schedule()).due;
  assert.ok(due < held, `${due} is before ${held}`);
  assert.equal((await intro()).first, due);
  assert.deepEqual((await profileOf(done.members[0].memberId)).introCredit, { creditCents: 10000, dueCents: 10900 });
});

test('a one-time day for the first payment leaves the credit on it', async () => {
  await crmBills(plus(20));
  await billingOff();
  const done = (await enroll({ introOn: today }, { firstPaymentOn: plus(5) })).json;
  await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_due_on, reason, created_by) select membership_id, $1::date, 20900, $2::date, 'They asked', 'owner@example.test' from imported_billing_schedules`, [plus(5), plus(25)]);
  assert.equal((await intro()).first, plus(5));
  assert.deepEqual((await profileOf(done.members[0].memberId)).introCredit, { creditCents: 10000, dueCents: 10900 });
});

test('the price changes before the first payment: $100 still comes off the new one, and what is left goes on', async () => {
  await billingOff();
  await patch(plus(20));
  const done = (await enroll({ introOn: today }, { firstPaymentOn: plus(5) })).json;
  const reprice = async (amountCents: number, expectedCents: number) => {
    const res = await api('POST', `/v1/admin/billing/schedules/${(await schedule()).id}/price`, { amountCents, expectedCents, reason: 'They asked', confirm: true }, HEAD);
    assert.equal(res.status, 200, JSON.stringify(res.json));
  };
  await reprice(18900, 20900);
  assert.deepEqual([(await profileOf(done.members[0].memberId)).introCredit, await cents()], [{ creditCents: 10000, dueCents: 8900 }, 0]);
  await reprice(5900, 18900);
  assert.deepEqual([(await profileOf(done.members[0].memberId)).introCredit, await cents()], [{ creditCents: 5900, dueCents: 0 }, 4100]);
  await reprice(20900, 5900);
  assert.deepEqual([(await profileOf(done.members[0].memberId)).introCredit, await cents()], [{ creditCents: 10000, dueCents: 10900 }, 0]);
});

test('staff skip the first payment: the credit goes to the next one, and only that one', async () => {
  await crmBills();
  const done = (await enroll({ introOn: today })).json;
  await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, skip, reason, created_by) select membership_id, $1::date, 20900, true, 'They asked', 'owner@example.test' from imported_billing_schedules`, [today]);
  await billed('waunakee', done.familyId, today);
  const next = (await schedule()).due;
  assert.ok(next > today);
  assert.deepEqual([(await intro()).first, await cents()], [next, 10000]);
  assert.deepEqual(await charge(done.familyId, next, plus(1, next)), [10900]);
});

for (const [name, start] of [['the CRM bills', today], ['the desk collects', null]] as const) {
  test(`moved to another school before the first payment, where ${name}: they still pay $109.00`, async () => {
    if (start) await crmBills(start, 'verona');
    const done = (await enroll({ introOn: today }, { firstPaymentOn: plus(5) })).json;
    await transfer(done.members[0].membershipId, 'verona');
    if (!start) {
      assert.deepEqual([(await profileOf(done.members[0].memberId)).introCredit, await cents()], [{ creditCents: 10000, dueCents: 10900 }, 0]);
      await sale(done.members[0].memberId, 10900, undefined, 'verona');
      assert.equal((await profileOf(done.members[0].memberId)).paidAtDesk, true);
    } else {
      assert.deepEqual([(await intro()).taken_by, await cents()], ['crm', 10000]);
      assert.deepEqual(await charge(done.familyId, today, plus(6), 'verona'), [10900]);
    }
    assert.deepEqual([(await introMonths(w.pool as any, 'waunakee')).length, (await introMonths(w.pool as any, 'verona')).length], [1, 0], 'it counts at the school that gave it');
  });
}

test('moved from a school the CRM bills to one the desk collects for, which starts later: $100 comes off once', async () => {
  await crmBills();
  await billingOff();
  const done = (await enroll({ introOn: today })).json;
  assert.equal(await cents(), 10000);
  await transfer(done.members[0].membershipId, 'verona');
  assert.deepEqual([await cents(), (await profileOf(done.members[0].memberId)).introCredit], [0, { creditCents: 10000, dueCents: 10900 }]);
  await sale(done.members[0].memberId, 10900, undefined, 'verona');
  const res = await api('PATCH', '/v1/admin/billing/config', { schools: [{ locationId: 'verona', startOn: plus(20) }] }, HEAD);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const next = done.members[0].nextPaymentOn;
  assert.deepEqual(await charge(done.familyId, plus(20), plus(1, next), 'verona'), [20900], 'the next month, at the normal price');
  assert.equal(await cents(), 0);
});

test('moved to another school, and its start date is set after that: the first payment is charged $109.00 there', async () => {
  await w.pool.query(`update merchant_accounts set tuition_billing_on = false`);
  const done = (await enroll({ introOn: today }, { firstPaymentOn: plus(25) })).json;
  await transfer(done.members[0].membershipId, 'verona');
  await patch(plus(3));
  assert.equal(await cents(), 0, 'the old school’s start date is not theirs any more');
  await api('PATCH', '/v1/admin/billing/config', { schools: [{ locationId: 'verona', startOn: plus(20) }] }, HEAD);
  assert.equal(await cents(), 10000);
  assert.deepEqual(await charge(done.familyId, plus(25), plus(26), 'verona'), [10900]);
});

for (const who of ['the desk', 'GymDesk'] as const) {
  test(`${who} took $109.00 last month, and a hold moves this month’s bill: the credit is not given again`, async () => {
    await billingOff();
    const done = (await enroll({ introOn: today })).json;
    const [kid] = done.members;
    const was = plus(-20);
    await w.pool.query(`update intro_credits set first_payment_on = $1::date, created_at = now() - interval '21 days'`, [was]);
    await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = $1::date`, [was]);
    await w.pool.query(`update memberships set next_bill_on = $1::date, started_on = $1::date - 1`, [was]);
    if (who === 'the desk') await w.deskPaid(done.familyId, was, 10900, { memberId: kid.memberId });
    else await w.pool.query(`insert into imported_payments (location_id, member_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind) values ('waunakee', $1, 'gd-avery', 'gd-1', $2::date, 10900, 'paid', 'tuition')`, [kid.memberId, was]);
    await decideOn({ action: 'move_to', on: plus(30) });
    assert.deepEqual([(await intro()).first, (await profileOf(kid.memberId)).introCredit], [was, null]);
    await patch(plus(20));
    assert.equal(await cents(), 0);
  });
}

test('canceled and started again: the credit is not given a second time', async () => {
  await billingOff();
  const done = (await enroll({ introOn: today })).json;
  await sale(done.members[0].memberId, 10900);
  await withTx(w.pool, client => endMembership(client, { membershipId: done.members[0].membershipId, endsOn: today, by: 'owner@example.test' } as never));
  await patch(plus(3));
  assert.deepEqual([await cents(), await n('intro_credits')], [0, 1]);
});

// ---- one child, two pages ----

test('the same child enrolled at once from the family page and from their lead gets one credit', async () => {
  const family = (await enroll({ firstName: 'Sib', birthDate: '2012-01-01', introOn: 'no' })).json.familyId;
  let given = 0;
  for (let i = 0; i < 8; i += 1) {
    const first = 'Kid' + String.fromCharCode(97 + i);
    const id = await lead({ first_name: first, last_name: 'Vale', child_name: `${first} Vale` });
    const both = await Promise.all([
      api('POST', `/v1/families/${family}/members`, { person: { firstName: first, lastName: 'Vale', birthDate: '2016-05-01' }, planId: plan.waunakee, introOn: today }),
      api('POST', '/v1/members/pipeline/convert-with-plan', { leadId: id, planId: plan.waunakee, introOn: today }),
    ]);
    assert.ok(both.some(res => res.status < 300), JSON.stringify(both.map(res => res.json)));
    for (const res of both) if (res.status >= 300) assert.equal(res.json.error.code, 'intro_credit_changed', JSON.stringify(res.json));
    assert.equal(await n('intro_credits where first_key = $1', [first.toLowerCase()]), 1, first);
    given += 1;
  }
  assert.equal(given, 8);
});

// ---- the school goes live after the desk took the lower amount ----

test('the desk took $109.00 and the school’s first start date is set after that: next month is charged by itself', async () => {
  await billingOff();
  const done = (await enroll({ introOn: today })).json;
  await sale(done.members[0].memberId, 10900);
  await patch(plus(20));
  const next = done.members[0].nextPaymentOn;
  assert.deepEqual(await charge(done.familyId, plus(20), plus(1, next)), [20900]);
  assert.deepEqual((await items()).map(row => [row.day, row.status, row.staff, row.amount, row.credit]), [[today, 'settled', false, 10900, 0], [next, 'charged', false, 20900, 0]]);
  assert.deepEqual(w.charges.map(row => row.cents), [20900]);
});

test('the start date slips after the desk took $109.00: next month is charged by itself, with nobody deciding', async () => {
  await crmBills(plus(4));
  await billingOff();
  const done = (await enroll({ introOn: today })).json;
  await sale(done.members[0].memberId, 10900);
  await patch(plus(20));
  assert.deepEqual(await charge(done.familyId, plus(20), plus(1, done.members[0].nextPaymentOn)), [20900]);
  assert.equal(await n('recurring_billing_items where needs_staff'), 0);
});

test('nobody took the first payment before the start date: staff are asked about $109.00, not $209.00', async () => {
  await billingOff();
  const done = (await enroll({ introOn: today })).json;
  await patch(plus(20));
  const [line] = (await planBillingRun(w.pool as any, { on: plus(20), locationIds: ['waunakee'] })).lines;
  assert.deepEqual([line.dueOn, line.action, line.reason, line.tuitionCents, line.creditCents, line.priceCents], [today, 'decide', 'before_start', 10900, 0, 20900]);
  await sale(done.members[0].memberId, 20900);
  const [paid] = (await planBillingRun(w.pool as any, { on: plus(20), locationIds: ['waunakee'] })).lines;
  assert.deepEqual([paid.action, paid.reason, paid.tuitionCents], ['settle', 'crm_payment', 20900], 'the whole price pays it too');
});

test('a price the credit covers: before the start date there is nothing to take and nobody to ask', async () => {
  await billingOff();
  const done = (await enroll({ planId: plan.small, introOn: today })).json;
  await patch(plus(20));
  const next = done.members[0].nextPaymentOn;
  assert.deepEqual(await charge(done.familyId, plus(20), plus(1, next)), [1800]);
  assert.deepEqual((await items()).map(row => [row.day, row.status, row.staff]), [[today, 'settled', false], [next, 'charged', false]]);
});

// ---- one sale that says whose payment it is ----

const paidFor = (members: any[]) => Promise.all(members.map(row => profileOf(row.memberId).then(up => up.paidAtDesk)));
for (const school of ['the desk collects', 'the CRM bills, automatic billing off']) {
  test(`two children at $200 every 4 weeks, paid together, where ${school}: both are paid and both credits are used`, async () => {
    if (school !== 'the desk collects') await crmBills();
    await billingOff();
    const even = String((await w.one(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ('waunakee', '2027 Standard', 'taekwondo', 20000, 'every_4_weeks', true) returning id`)).id);
    const done = await siblings(['Avery', 'Ben'], even);
    assert.deepEqual(done.members.map((row: any) => row.dueCents), [10000, 10000]);
    assert.equal((await familySale(done.members)).status, 201);
    assert.deepEqual(await w.rows(`select amount_cents, membership_id::text as id from manual_payments order by line_no`), done.members.map((row: any) => ({ amount_cents: 10000, id: row.membershipId })));
    assert.deepEqual(await paidFor(done.members), [true, true]);
    if (school === 'the desk collects') await patch(plus(10));
    const next = done.members[0].nextPaymentOn;
    assert.deepEqual(await charge(done.familyId, school === 'the desk collects' ? plus(10) : today, plus(1, next)), [20000, 20000]);
    assert.deepEqual([(await items()).filter(row => row.day === today).map(row => [row.status, row.staff, row.amount]), await cents()], [[['settled', false, 10000], ['settled', false, 10000]], 0]);
  });
}

test('one child with the credit and one without, in one $318.00 sale: both are paid', async () => {
  await billingOff();
  const body = form({ introOn: today });
  body.students.push({ ...body.students[0], firstName: 'Cara', birthDate: '2019-02-02', introOn: 'no' } as never);
  const done = (await api('POST', '/v1/enroll/household', body)).json;
  const members = done.members.map((row: any) => ({ ...row, dueCents: row.dueCents ?? row.amountCents }));
  assert.deepEqual(members.map((row: any) => row.dueCents), [10900, 20900]);
  await familySale(members);
  assert.deepEqual(await paidFor(members), [true, true]);
  await patch(plus(10));
  assert.deepEqual(await charge(done.familyId, plus(10), plus(12)), []);
  assert.deepEqual((await items()).map(row => [row.status, row.staff, row.amount]), [['settled', false, 10900], ['settled', false, 20900]]);
});

test('one child with the credit and one without, and staff type the total in themselves: both are paid', async () => {
  await billingOff();
  const body = form({ introOn: today });
  body.students.push({ ...body.students[0], firstName: 'Cara', birthDate: '2019-02-02', introOn: 'no' } as never);
  const done = (await api('POST', '/v1/enroll/household', body)).json;
  await sale(done.members[0].memberId, 31800);
  assert.deepEqual(await paidFor(done.members), [true, true]);
  assert.equal((await profileOf(done.members[1].memberId)).introCredit, null);
});

test('a line paid for one child is never counted for the other, and a refund of it opens only that bill', async () => {
  await crmBills();
  await billingOff();
  const done = await siblings(['Avery', 'Ben']);
  await sale(done.members[0].memberId, 10900, [{ amountCents: 10900, membershipId: done.members[1].membershipId }]);
  assert.deepEqual(await paidFor(done.members), [false, true]);
  await sale(done.members[0].memberId, 10900, [{ amountCents: 10900, membershipId: done.members[0].membershipId }]);
  assert.deepEqual(await paidFor(done.members), [true, true]);
  await w.pool.query('truncate manual_payments cascade');
  await familySale(done.members);
  const ref = (await w.one(`select payment_ref::text as ref from manual_payments limit 1`)).ref;
  await withTx(w.pool, async client => {
    const paid = (await loadPaidPayment(client as never, { paymentRef: ref } as never))!;
    const lines = splitRefund(paid.lines, [], 10900).length ? [paid.lines[1]] : [];
    assert.equal(await saveMoneyBack(client, { type: 'refund', paid, lines, on: today, reason: 'Changed their mind', actorEmail: 'owner@example.test', claimKey: null, transactionId: null, invoiceNumber: null } as never), true);
  });
  assert.deepEqual(await w.rows(`select amount_cents, membership_id::text as id from manual_payments where refund_of is not null`), [{ amount_cents: -10900, id: done.members[1].membershipId }]);
  assert.deepEqual(await paidFor(done.members), [true, false]);
});

test('a line can only name a membership of this family, at this school, on tuition', async () => {
  const done = await siblings(['Avery', 'Ben']);
  const other = (await enroll({ firstName: 'Zed', introOn: 'no' }, { guardian: { firstName: 'Lee', lastName: 'Oak', email: 'lee@example.test', phone: '' } })).json.members[0];
  const [kid] = done.members;
  for (const [name, line] of [
    ['another family', { membershipId: other.membershipId }], ['not tuition', { membershipId: kid.membershipId, category: 'other' }], ['two of it', { membershipId: kid.membershipId, qty: 2 }], ['no such id', { membershipId: 'abc' }],
  ] as const) {
    const res = await sale(kid.memberId, 10900 * ('qty' in line ? 2 : 1), [{ amountCents: 10900, ...line }]);
    assert.ok(res.status >= 400, `${name} ${JSON.stringify(res.json)}`);
  }
  assert.ok((await sale(kid.memberId, 10900, [{ amountCents: 10900, membershipId: kid.membershipId }], 'verona')).status >= 400, 'another school');
  assert.equal(await n('manual_payments'), 0);
});

// ---- staff cancel one the desk takes off ----

const givenTo = async (memberId: string) => (await api('GET', `/v1/tuition-credits?memberId=${memberId}`, undefined, HEAD)).json.introCredit;
const cancelIt = (id: string, who: Who = HEAD, reason = 'Not their first class') => api('POST', `/v1/tuition-credits/${id}/cancel`, { reason }, who);

test('staff cancel a credit the desk was going to take off: the price is whole again, and it is never given twice', async () => {
  await billingOff();
  const done = (await enroll({ introOn: today })).json;
  const [kid] = done.members;
  const given = await givenTo(kid.memberId);
  assert.deepEqual([given.canCancel, given.undone], [true, false]);
  assert.equal((await cancelIt(given.id, { role: 'coach' })).status, 403);
  assert.equal((await cancelIt(given.id, { schools: ['verona'] })).status, 404, 'staff of another school');
  assert.equal((await cancelIt(given.id, HEAD, ' ')).status, 400, 'a reason is needed');
  const gone = await cancelIt(given.id);
  assert.deepEqual([gone.status, gone.json], [200, { creditId: given.id, canceledCents: 10000, deskCents: 10000, charged: false }]);
  assert.deepEqual([(await profileOf(kid.memberId)).introCredit, await givenTo(kid.memberId).then(row => [row.undone, row.undoneReason, row.canCancel])], [null, [true, 'Not their first class', false]]);
  assert.equal((await cancelIt(given.id)).json.error.code, 'already_canceled');
  assert.equal(await n(`audit_log where action = 'intro_credit_canceled' and entity_id = $1`, [given.id]), 1);
  assert.deepEqual((await introMonths(w.pool as any, 'waunakee')).map(row => [row.students, row.canceled]), [[1, 1]]);
  await patch(plus(5));
  await decideOn({ action: 'move_to', on: plus(15) });
  assert.equal(await cents(), 0, 'a later start date does not bring it back');
  const again = (await quote({ introOn: today })).json.lines[0].intro;
  assert.equal(again.code, 'already_given');
});

test('cancel also takes back the part that waits here, and is refused once the desk took the lower payment', async () => {
  await billingOff();
  await patch(plus(15));
  const part = (await enroll({ planId: plan.small, introOn: today })).json.members[0];
  assert.equal(await cents(), 4100);
  const gone = await cancelIt((await givenTo(part.memberId)).id);
  assert.deepEqual([gone.json.canceledCents, gone.json.deskCents, await cents()], [10000, 5900, 0]);
  const paid = (await enroll({ firstName: 'Zed', introOn: today }, { guardian: { firstName: 'Lee', lastName: 'Oak', email: 'lee@example.test', phone: '' } })).json.members[0];
  await sale(paid.memberId, 10900);
  const given = await givenTo(paid.memberId);
  assert.equal(given.canCancel, false);
  const no = await cancelIt(given.id);
  assert.deepEqual([no.status, no.json.error.code], [409, 'already_used']);
  assert.match(no.json.error.message, /collect \$100/);
  assert.equal((await givenTo(paid.memberId)).undone, false);
});

test('GymDesk took the lower payment: the credit is used, so it cannot be canceled', async () => {
  const kid = (await enroll({ introOn: today })).json.members[0];
  await w.pool.query(`insert into imported_payments (location_id, member_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind) values ('waunakee', $1, 'gd-avery', 'gd-1', $2::date, 10900, 'paid', 'tuition')`, [kid.memberId, today]);
  const given = await givenTo(kid.memberId);
  assert.equal(given.canCancel, false);
  assert.equal((await cancelIt(given.id)).json.error.code, 'already_used');
});

test('nothing is sent to anybody', async () => {
  const before = await Promise.all(['outbound_messages', 'message_outbox', 'outbound_log'].map(name => w.one(`select to_regclass($1) as t`, [name])));
  await enroll({ introOn: today });
  for (const row of before) if (row.t) assert.equal(await n(String(row.t)), 0, String(row.t));
});
