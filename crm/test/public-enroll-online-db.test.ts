/**
 * Online enrollment on a real local database: the counts that close it, the notes staff get, what
 * staff do with a payment that was not saved, the ledger and the receipt, and the next bill.
 * Invented families, a pretend card network, no email leaves this machine.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { CrmError } from '../src/errors.ts';
import { applyParentMatch, lookupParentByEmail } from '../src/parent-identity.ts';
import { runFamilyReferrals, turnReferrals } from '../src/family-referrals.ts';
import { WEBSITE_PROXY_IP } from '../src/public-guard.ts';
import {
  ENROLL_LIMITS, firstPeriodDates, handleOnlineEnrollFinish, handlePublicEnrollAccept, handlePublicEnrollCheckout, handlePublicEnrollQuote,
} from '../src/public-enroll-checkout.ts';
import { mintReferralCode } from '../src/referral-bonus.ts';
import { handlePaymentTasks } from '../src/payment-tasks.ts';
import { ENV, makeWorld, type World } from './billing-world.ts';
import { onlineTrial } from './book-online.ts';

let world: World;
let plan = '';
let waiverVersion = '';
const today = chicagoToday();
const next = firstPeriodDates(today, 'every_4_weeks').nextBillOn;
const dayBefore = new Date(Date.parse(next + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);

/** The pretend card network of this file. */
let charges: Array<Record<string, any>> = [];
let cardsKept: string[] = [];
let trans = 70000000000;
let answer: 'approve' | 'decline' | 'drop' = 'approve';
let last4 = '1111';
const charge = (async (_env: unknown, body: Record<string, any>) => {
  charges.push(body);
  if (answer === 'decline') throw new CrmError(402, 'charge_declined', 'This transaction has been declined.', { responseCode: '2', gatewayCode: '2' });
  if (answer === 'drop') throw new CrmError(502, 'gateway_unreachable', 'Could not reach Authorize.net.');
  return { submitted: true, approved: true, mode: 'live', transactionId: String(++trans), responseCode: '1', authCode: null, avsResultCode: null, messages: [], brand: 'Visa', last4, raw: {}, paymentProfileType: 'card' };
}) as never;
const cardFromPayment = (async (_env: unknown, input: { transactionId: string }) => {
  cardsKept.push(input.transactionId);
  return { customerProfileId: '9' + input.transactionId.slice(-8), paymentProfileId: '8' + input.transactionId.slice(-8), mode: 'live' as const };
}) as never;
let sent: Array<{ to: string; subject: string; text?: string; html?: string }> = [];
const followUp = {
  env: { PAYMENT_RECEIPTS_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_FROM_LVLUP: 'LVLUP <desk@example.test>' },
  emailSender: async (msg: { to: string; subject: string }) => { sent.push(msg); return { providerMessageId: 'm' + sent.length }; },
} as never;

let made = 0;
function form(over: Record<string, unknown> = {}) {
  made += 1;
  return {
    school: 'waunakee', planId: plan, email: `family${made}@example.test`, guardianName: 'Robin Sample', childName: `Kai${made} Sample`, childAge: '8',
    birthDate: '2018-03-04', displayedListCents: 22400,
    waiver: { agreed: true, signature: 'Robin Sample', guardianName: 'Robin Sample', relationship: 'Parent', versionId: waiverVersion, drawnSignature: 'drawn:10,10,20,20' },
    opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'opaque-token-value-123' },
    idempotencyKey: `enroll-key-${String(made).padStart(4, '0')}`, ...over,
  };
}
type Answer = { status: number; body: any };
async function caught(run: () => Promise<{ status: number; body: unknown }>): Promise<Answer> {
  try {
    return await run() as Answer;
  } catch (err) {
    if (!(err instanceof CrmError)) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
/** Through the website, which says who the visitor is. */
const checkout = (body: Record<string, unknown>, over: Record<string, unknown> = {}) => caught(() => handlePublicEnrollCheckout({
  body, pool: world.pool as any, env: ENV as any, clientIp: WEBSITE_PROXY_IP, visitor: `198.51.100.${made}`, userAgent: 'Test browser',
  charge, cardFromPayment, followUp, ...over,
}));
const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9, platformRole: 'owner' } as unknown as Actor;
const veronaDesk = { role: 'staff', email: 'desk@example.test', locationIds: ['verona'], familyIds: [], memberId: null, canFinance: false, exp: 9e9 } as unknown as Actor;
const notes = async (actor: Actor = owner) => ((await handlePaymentTasks({ method: 'GET', parts: ['v1', 'billing', 'payment-tasks'], actor, db: world.pool as any })).body as any).tasks as Array<Record<string, any>>;
const finish = (taskId: string, body: Record<string, unknown>, actor: Actor = owner) => caught(() => handleOnlineEnrollFinish({
  parts: ['v1', 'billing', 'online-enrollments', taskId, 'finish'], actor, body, pool: world.pool as any, followUp,
}));
const row = (key: string) => world.one(`select status, transaction_id, request, amount_cents from public_enroll_checkouts where idempotency_key = $1`, [key]);
const task = (key: string) => world.one(`select id::text as id, status, title, body, location_id, member_id, done_by from billing_staff_tasks where idempotency_key = $1`, [key]);

before(async () => { world = await makeWorld('public_enroll_online_test'); });
after(async () => { await world.pool.end(); });
beforeEach(async () => {
  await world.reset();
  await world.pool.query(`truncate public_rate_events, public_enroll_checkouts, public_enroll_card_forms, billing_staff_tasks, transactional_messages, waiver_signed_records`);
  await world.pool.query(`update crm_feature_flags set enabled = true where key = 'public_enroll_checkout'`);
  await world.startOn('waunakee', today);
  plan = await world.plan('waunakee', '2027 Standard (Black Belt Journey)', 22400, 'every_4_weeks');
  const text = 'Mock membership waiver for {participant_name} at {school}. The student follows the studio rules and safety instructions.';
  const lib = (await world.call(world.login(), 'GET', '/v1/waivers/text')).body.templates.find((t: any) => t.code === 'lvlup_membership');
  const school = lib.schools.find((s: any) => s.locationId === 'waunakee');
  if (school.body !== text) {
    const saved = await world.call(world.login(), 'PUT', '/v1/waivers/text/lvlup_membership', { versionId: school.versionId, body: text, sections: {}, requireResign: false, locationId: 'waunakee' });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
  }
  const now = (await world.call(world.login(), 'GET', '/v1/waivers/text')).body.templates.find((t: any) => t.code === 'lvlup_membership');
  waiverVersion = now.schools.find((s: any) => s.locationId === 'waunakee').versionId;
  charges = []; cardsKept = []; sent = []; answer = 'approve'; last4 = '1111'; made = 0;
});

test('a paid enrollment is in the payments ledger, gets the receipt, tells the school, and the next bill is taken once, a period later', async () => {
  const body = form();
  const done = await checkout(body);
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(charges.length, 1);
  assert.equal(charges[0].amountCents, 22400);
  assert.ok(charges[0].opaqueData && !charges[0].paymentProfileId, 'the token is charged, not a stored card');

  const paid = await world.rows(`select kind, amount_cents, period_on::text as period, membership_id, member_id, gateway_trans_id, claim_key, source, method from manual_payments`);
  assert.equal(paid.length, 1);
  assert.deepEqual([paid[0].kind, paid[0].amount_cents, paid[0].period, paid[0].claim_key, paid[0].method], ['tuition', 22400, today, `online-enroll:${body.idempotencyKey}`, 'card']);
  assert.ok(paid[0].membership_id && paid[0].member_id);
  assert.equal(paid[0].gateway_trans_id, charges.length ? String(trans) : '');

  assert.equal(sent.length, 1, 'one receipt');
  assert.equal(sent[0].to, body.email);
  assert.match(String(sent[0].text || sent[0].html), /224\.00/);

  assert.equal((await task(`online-enroll-check:${body.idempotencyKey}`)).status, 'done');
  const told = await task(`online-enroll-new:${body.idempotencyKey}`);
  assert.equal(told.status, 'open');
  assert.equal(told.location_id, 'waunakee');
  assert.match(told.body, new RegExp(`paid \\$224\\.00 by card\\. The receipt was emailed to the family\\. The next payment is \\$224\\.00 on ${next}`));
  assert.equal((await notes(veronaDesk)).length, 0, 'another school does not see it');
  assert.deepEqual((await notes()).map(note => note.kind), ['online-enroll-new']);

  const saved = await row(body.idempotencyKey);
  assert.equal(saved.status, 'charged');
  assert.equal(saved.request, null, 'what the family typed is not kept once it is settled');
  const schedule = await world.one(`select s.id::text as id, coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as on, s.amount_cents from imported_billing_schedules s where s.membership_id = $1`, [paid[0].membership_id]);
  assert.deepEqual([schedule.on, schedule.amount_cents], [next, 22400]);

  // The morning run: nothing on the day it was paid, nothing the day before the next bill, one charge on that day.
  await world.at(today).run();
  await world.at(dayBefore).run();
  assert.equal(world.charges.length, 0);
  await world.at(next).run();
  assert.deepEqual(world.charges.map(one => [one.cents, one.profile, one.at]), [[22400, '8' + String(trans).slice(-8), next]]);
  assert.equal(charges.length, 1);
});

test('tries are counted for a visitor, an email and a school, and none of the refused ones reaches the card network', async () => {
  // One visitor.
  for (let i = 0; i < ENROLL_LIMITS.visitorHour; i += 1) assert.equal((await checkout(form(), { visitor: '203.0.113.5' })).status, 201);
  const seventh = await checkout(form(), { visitor: '203.0.113.5' });
  assert.deepEqual([seventh.status, seventh.body.error.code], [429, 'rate_limited']);
  // A call through the website that does not say who is behind it shares one small count.
  await world.pool.query(`truncate public_rate_events`);
  for (let i = 0; i < ENROLL_LIMITS.visitorHour; i += 1) await checkout(form({ school: 'eastmad' }), { visitor: '' });
  assert.equal((await checkout(form(), { visitor: '' })).status, 429);
  assert.equal(charges.length, ENROLL_LIMITS.visitorHour, 'East Madison has no such plan, so those tries stopped before the card');
  // One email, whoever sends it.
  await world.pool.query(`truncate public_rate_events`);
  const before = charges.length;
  for (let i = 0; i < ENROLL_LIMITS.emailHour; i += 1) assert.equal((await checkout(form({ email: 'same@example.test' }))).status, i === 0 ? 201 : 409);
  const sixth = await checkout(form({ email: 'same@example.test' }));
  assert.deepEqual([sixth.status, sixth.body.error.code], [429, 'rate_limited']);
  assert.equal(charges.length, before + 1, 'after the first one the email is a family, so the others got the one answer and no charge');
  // One school in an hour.
  await world.pool.query(`truncate public_rate_events`);
  for (let i = 0; i < ENROLL_LIMITS.schoolHour; i += 1) assert.equal((await checkout(form())).status, 201);
  const eleventh = await checkout(form());
  assert.deepEqual([eleventh.status, eleventh.body.error.code], [429, 'rate_limited']);
  assert.equal(charges.length, before + 1 + ENROLL_LIMITS.schoolHour);
});

test('a school that reaches its count for the day closes itself and tells staff', async () => {
  await world.pool.query(`insert into public_rate_events (bucket_key) select $1 from generate_series(1, $2::int)`, [`enroll:school-day|waunakee:${today}`, ENROLL_LIMITS.schoolDay - 1]);
  assert.equal((await checkout(form())).status, 201, 'the last one of the day');
  const closed = await checkout(form());
  assert.deepEqual([closed.status, closed.body.error.code], [429, 'enroll_closed_today']);
  assert.match(closed.body.error.message, /closed for today.*Nothing was charged/);
  assert.equal(charges.length, 1);
  const told = await task(`online-enroll-closed:waunakee:${today}`);
  assert.equal(told.status, 'open');
  assert.match(told.body, /30 enrollment payments were tried on the website today/);
  // The page is told too, so it does not ask for a card it would not take.
  const page = await handlePublicEnrollAccept({ search: new URLSearchParams('school=waunakee'), pool: world.pool as any, env: ENV as any, visitor: '198.51.100.99', loadCardForm: (async () => { throw new Error('not asked'); }) as never });
  assert.equal((page.body as any).checkoutEnabled, false);
  assert.equal((page.body as any).clientKey, '');
});

test('many refused cards in an hour pause paying online at that school', async () => {
  answer = 'decline';
  for (let i = 0; i < ENROLL_LIMITS.declinesHour; i += 1) {
    const declined = await checkout(form());
    assert.deepEqual([declined.status, declined.body.declined], [402, true]);
  }
  answer = 'approve';
  const paused = await checkout(form());
  assert.deepEqual([paused.status, paused.body.error.code], [429, 'enroll_paused']);
  assert.equal(charges.length, ENROLL_LIMITS.declinesHour);
  assert.equal(cardsKept.length, 0, 'no declined card was kept');
  assert.equal((await world.one(`select count(*)::int as n from payment_profiles`)).n, 0);
  assert.equal((await task(`online-enroll-paused:waunakee:${today}`)).status, 'open');
  assert.equal((await world.one(`select count(*)::int as n from billing_staff_tasks where status = 'open' and idempotency_key like 'online-enroll-check:%'`)).n, 0, 'a decline leaves no note behind');
});

test('coupon guesses are counted apart from price checks', async () => {
  const quote = (body: Record<string, unknown>) => caught(() => handlePublicEnrollQuote({ body, pool: world.pool as any, env: ENV as any, clientIp: WEBSITE_PROXY_IP, visitor: '203.0.113.77' }));
  for (let i = 0; i < ENROLL_LIMITS.couponVisitorHour; i += 1) {
    const guess = await quote({ school: 'waunakee', planId: plan, coupon: 'GUESS' + i });
    assert.deepEqual([guess.status, guess.body.error.code], [422, 'bad_coupon']);
  }
  const ninth = await quote({ school: 'waunakee', planId: plan, coupon: 'GUESS9' });
  assert.deepEqual([ninth.status, ninth.body.error.code], [429, 'rate_limited']);
  const plain = await quote({ school: 'waunakee', planId: plan });
  assert.deepEqual([plain.status, plain.body.dueTodayCents], [200, 22400]);
});

test('a payment with no clear answer is a note that stays, blocks a second payment, and staff finish it without a charge', async () => {
  answer = 'drop';
  const body = form();
  let seenAtCharge: Record<string, any> = {};
  const unclear = await checkout(body, {
    charge: (async (env: unknown, input: Record<string, any>) => {
      // Written down before the card is touched: if the Worker stopped here, this is what would be left.
      seenAtCharge = { row: await row(body.idempotencyKey), note: await task(`online-enroll-check:${body.idempotencyKey}`) };
      return (charge as any)(env, input);
    }) as never,
  });
  assert.deepEqual([unclear.status, unclear.body.unclear], [202, true]);
  assert.equal(seenAtCharge.row.status, 'pending');
  assert.equal(seenAtCharge.note.status, 'open');
  assert.match(seenAtCharge.note.title, /being taken/);
  const note = await task(`online-enroll-check:${body.idempotencyKey}`);
  assert.equal(note.status, 'open');
  assert.equal(note.title, 'Online enrollment payment with no clear answer');
  assert.match(note.body, /Do not enroll this student at the desk before that/);
  assert.deepEqual((await notes()).map(one => one.kind), ['online-enroll-check']);
  assert.equal((await world.one(`select count(*)::int as n from memberships`)).n, 0);

  // The family presses again, in another tab: the one answer, and no second try at the card.
  answer = 'approve';
  const again = await checkout({ ...body, idempotencyKey: 'enroll-key-other-tab' });
  assert.deepEqual([again.status, again.body.error.code], [409, 'enroll_not_online']);
  assert.equal(charges.length, 1);

  // Staff of another school cannot touch it. Staff here have to say which transaction it was.
  assert.equal((await finish(note.id, { outcome: 'paid', transactionId: '60000000123' }, veronaDesk)).status, 404);
  const needs = await finish(note.id, { outcome: 'paid' });
  assert.deepEqual([needs.status, needs.body.error.code], [400, 'transaction_id_needed']);
  const finished = await finish(note.id, { outcome: 'paid', transactionId: '60000000123' });
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  assert.deepEqual([finished.body.enrolled, finished.body.charged, finished.body.nextBillOn], [true, false, next]);
  assert.equal(charges.length, 1, 'finishing did not go to the card network');
  assert.equal((await row(body.idempotencyKey)).status, 'charged');
  assert.equal((await task(`online-enroll-check:${body.idempotencyKey}`)).status, 'done');
  const paid = await world.rows(`select amount_cents, gateway_trans_id, period_on::text as period, membership_id from manual_payments`);
  assert.deepEqual(paid.map(one => [one.amount_cents, one.gateway_trans_id, one.period]), [[22400, '60000000123', today]]);
  assert.equal(sent.length, 1, 'the receipt goes out when it is known to be paid');
  // No card came back with that payment, so the school is told to ask for one.
  assert.equal((await task(`online-enroll-no-card:${body.idempotencyKey}`)).status, 'open');
  // Pressing again changes nothing and charges nothing.
  const twice = await finish(note.id, { outcome: 'paid', transactionId: '60000000123' });
  assert.deepEqual([twice.status, twice.body.enrolled, twice.body.charged], [200, true, false]);
  assert.equal((await world.one(`select count(*)::int as n from memberships`)).n, 1);
  assert.equal((await world.one(`select count(*)::int as n from manual_payments`)).n, 1);
  // The morning run on the day it was paid takes nothing for this membership.
  await world.at(today).run();
  assert.equal(world.charges.length, 0);
});

test('a payment that was taken but not saved is finished by staff with the same payment, and billed again only a period later', async () => {
  const body = form();
  let fail = true;
  const breaking = {
    query: (sql: string, params?: unknown[]) => world.pool.query(sql, params as any[]),
    connect: async () => {
      const client = await world.pool.connect();
      return {
        query: async (sql: string, params?: unknown[]) => {
          if (fail && /insert into memberships/i.test(sql)) throw new Error('the database went away');
          return client.query(sql, params as any[]);
        },
        release: () => client.release(),
      };
    },
  };
  const lost = await checkout(body, { pool: breaking });
  assert.deepEqual([lost.status, lost.body.reconcile, lost.body.charged, lost.body.persisted], [202, true, true, false]);
  fail = false;
  const paidWith = String(trans);
  const kept = await row(body.idempotencyKey);
  assert.deepEqual([kept.status, kept.transaction_id], ['reconcile', paidWith]);
  assert.equal(kept.request.childName, body.childName);
  assert.equal(JSON.stringify(kept.request).includes('opaque-token-value'), false, 'the card token is never stored');
  assert.equal((await world.one(`select count(*)::int as n from memberships`)).n, 0);
  const note = await task(`online-enroll-check:${body.idempotencyKey}`);
  assert.deepEqual([note.status, note.title], ['open', 'Online enrollment paid but not saved']);
  assert.match(note.body, new RegExp(`Authorize\\.net transaction ${paidWith}`));

  const finished = await finish(note.id, { outcome: 'paid' });
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  assert.equal(charges.length, 1, 'one charge in all');
  assert.equal(cardsKept.length, 1);
  const paid = await world.rows(`select amount_cents, gateway_trans_id, period_on::text as period from manual_payments`);
  assert.deepEqual(paid.map(one => [one.amount_cents, one.gateway_trans_id, one.period]), [[22400, paidWith, today]]);
  assert.equal((await world.one(`select count(*)::int as n from payment_profiles where payment_profile_id = $1 and is_default`, ['8' + paidWith.slice(-8)])).n, 1, 'the card of that payment is kept');
  assert.equal((await world.one(`select count(*)::int as n from waiver_signed_records`)).n, 1);
  assert.equal(sent.length, 1);

  await world.at(today).run();
  await world.at(dayBefore).run();
  assert.equal(world.charges.length, 0);
  await world.at(next).run();
  assert.deepEqual(world.charges.map(one => [one.cents, one.profile]), [[22400, '8' + paidWith.slice(-8)]]);
});

test('a payment still being taken cannot be finished yet, and one that staff clear lets the family start again', async () => {
  answer = 'drop';
  const body = form();
  await checkout(body);
  const note = await task(`online-enroll-check:${body.idempotencyKey}`);
  // As a Worker that stopped right after sending the card would leave it.
  await world.pool.query(`update public_enroll_checkouts set status = 'pending', updated_at = now() where idempotency_key = $1`, [body.idempotencyKey]);
  const early = await finish(note.id, { outcome: 'not_paid' });
  assert.deepEqual([early.status, early.body.error.code], [409, 'still_paying']);
  await world.pool.query(`update public_enroll_checkouts set updated_at = now() - interval '11 minutes' where idempotency_key = $1`, [body.idempotencyKey]);
  const cleared = await finish(note.id, { outcome: 'not_paid' });
  assert.deepEqual([cleared.status, cleared.body.enrolled, cleared.body.charged], [200, false, false]);
  const after = await row(body.idempotencyKey);
  assert.deepEqual([after.status, after.request], ['failed', null]);
  assert.equal((await task(`online-enroll-check:${body.idempotencyKey}`)).status, 'done');
  assert.equal((await world.one(`select count(*)::int as n from memberships`)).n, 0);
  assert.equal((await world.one(`select count(*)::int as n from audit_log where action = 'online_enroll_finished'`)).n, 1);
  answer = 'approve';
  const second = await checkout({ ...body, idempotencyKey: 'enroll-key-second-go' });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(charges.length, 2);
});

test('the school’s limit for one day holds an online enrollment back, and staff are told', async () => {
  await world.pool.query(`update merchant_accounts set billing_day_cap_cents = 30000 where location_id = 'waunakee'`);
  assert.equal((await checkout(form())).status, 201);
  const over = await checkout(form());
  assert.deepEqual([over.status, over.body.error.code], [409, 'over_day_limit']);
  assert.match(over.body.error.message, /Nothing was charged/);
  assert.equal(charges.length, 1);
  const told = await task(`online-enroll-over-limit:waunakee:${today}`);
  assert.equal(told.status, 'open');
  assert.match(told.body, /\$224\.00.*limit for one day \(\$300\.00, with \$224\.00 already taken/);
  // A school whose tuition billing is off, and one that is paused, take nothing.
  await world.plan('verona', '2027 Standard (Black Belt Journey)', 22400, 'every_4_weeks');
  const off = await checkout(form({ school: 'verona', planId: await world.plan('verona', '2027 Standard (Black Belt Journey)', 22400, 'every_4_weeks') }));
  assert.equal(off.status, 409);
  assert.equal(charges.length, 1);
});

test('the card form key is asked of Authorize.net at most a few times an hour, however many visitors load the page', async () => {
  let asked = 0;
  const loadCardForm = (async (_pool: unknown, _env: unknown, school: string) => {
    asked += 1;
    return { school, merchantLocationId: school, apiLoginId: 'public-login', clientKey: 'public-key-' + asked, environment: 'live', clientKeyConfigured: true, message: null };
  }) as never;
  const page = (visitor: string, school = 'waunakee') => caught(() => handlePublicEnrollAccept({ search: new URLSearchParams('school=' + school), pool: world.pool as any, env: ENV as any, clientIp: WEBSITE_PROXY_IP, visitor, loadCardForm }));
  for (let i = 0; i < 25; i += 1) {
    const one = await page('198.51.100.' + i);
    assert.deepEqual([one.status, one.body.checkoutEnabled, one.body.clientKeyConfigured, one.body.clientKey, one.body.environment], [200, true, true, 'public-key-1', 'live']);
  }
  assert.equal(asked, 1);
  // Each time the kept answer is an hour old it is asked again, but only so many times in an hour.
  for (let i = 0; i < 10; i += 1) {
    await world.pool.query(`update public_enroll_card_forms set fetched_at = now() - interval '2 hours'`);
    assert.equal((await page('198.51.101.' + i)).body.clientKeyConfigured, true);
  }
  assert.equal(asked, ENROLL_LIMITS.cardFormHour);
  // A school that is not taking enrollments, and a Go Ninja school, never reach Authorize.net.
  const verona = await page('198.51.102.1', 'verona');
  assert.deepEqual([verona.body.checkoutEnabled, verona.body.clientKey], [false, '']);
  assert.equal((await page('198.51.102.2', 'goninjaW')).status, 400);
  assert.equal(asked, ENROLL_LIMITS.cardFormHour);
  // One visitor reloading over and over is stopped.
  let last = 200;
  for (let i = 0; i <= ENROLL_LIMITS.pageVisitorTen; i += 1) last = (await page('203.0.113.200')).status;
  assert.equal(last, 429);
});

test('through the Worker’s own routes: dark while the switch is off, and the staff route needs a login with billing at that school', async () => {
  await world.pool.query(`update crm_feature_flags set enabled = false where key = 'public_enroll_checkout'`);
  const closed = { enabled: false, checkoutEnabled: false, disabled: true, persisted: false, charged: false, message: 'Online enrollment is not open yet. Nothing was charged.' };
  const before = await world.one(`select (select count(*) from public_rate_events)::int as events, (select count(*) from public_enroll_checkouts)::int as rows, (select count(*) from billing_staff_tasks)::int as notes`);
  for (const [method, path, body] of [
    ['GET', '/v1/public/enroll/accept-config?school=waunakee', undefined],
    ['GET', '/v1/public/enroll/waiver?school=waunakee', undefined],
    ['POST', '/v1/public/enroll/quote', { school: 'waunakee', planId: plan, coupon: 'ANY' }],
    ['POST', '/v1/public/enroll/checkout', form()],
  ] as const) {
    const answer = await world.call('', method, path, body);
    assert.deepEqual([answer.status, answer.body], [200, closed], path);
  }
  assert.deepEqual(await world.one(`select (select count(*) from public_rate_events)::int as events, (select count(*) from public_enroll_checkouts)::int as rows, (select count(*) from billing_staff_tasks)::int as notes`), before, 'nothing was written');
  assert.equal(charges.length, 0);
  // The plan list of the join pages is not part of this and stays as it was.
  assert.equal((await world.call('', 'GET', '/v1/public/enroll/plans?school=waunakee')).status, 200);
  const id = '00000000-0000-4000-8000-000000000001';
  assert.equal((await world.call('', 'POST', `/v1/billing/online-enrollments/${id}/finish`, { outcome: 'paid' })).status, 401);
  assert.equal((await world.call(world.login(), 'POST', `/v1/billing/online-enrollments/${id}/finish`, { outcome: 'paid' })).status, 404);
});

/** A family that trains here, and the sign-ins on it, the way the Worker proves an email. */
async function signedFamily(parents: string[], students: Array<[string, string | null]>) {
  const familyId = String((await world.one(`insert into families (display_name) values ('Alder family') returning id`)).id);
  for (const [index, email] of parents.entries()) {
    const guardian = (await world.one(`insert into guardians (email, first_name, last_name) values ($1, 'Pat', 'Alder') returning id`, [email])).id;
    await world.pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, $3)`, [familyId, guardian, index ? 'contact' : 'payer']);
  }
  const ids: string[] = [];
  for (const [first, email] of students) ids.push(String((await world.one(`insert into members (family_id, location_id, first_name, last_name, email, status) values ($1, 'waunakee', $2, 'Alder', $3, 'active') returning id`, [familyId, first, email])).id));
  return { familyId, ids };
}
const signIn = (email: string) => async () => applyParentMatch({ role: 'none', email, locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9e9 } as unknown as Actor, await lookupParentByEmail(world.pool as any, email));
const cards = () => world.rows(`select payment_profile_id as id, is_default from payment_profiles order by created_at, id`);

test('an added person, or a student with a parent on the account, cannot enroll a child online: no charge and no card', async () => {
  await world.pool.query(`update crm_feature_flags set enabled = true where key = 'family_logins'`);
  try {
    const { familyId } = await signedFamily(['pat@example.test'], [['Lee', null], ['Sam', 'sam@example.test']]);
    const child = form({ email: 'pat@example.test', childName: 'Kai Alder', makeDefault: true });
    assert.equal((await checkout(child, { verifySession: signIn('pat@example.test') })).status, 201);
    const before = await cards();
    assert.deepEqual([charges.length, before.length, before[0].is_default], [1, 1, true]);
    const contact = (await world.one(`insert into member_contacts (family_id, kind, first_name, last_name, email, added_by) values ($1, 'other', 'Gran', 'Alder', 'gran@example.test', 'family') returning id`, [familyId])).id;
    await world.pool.query(`insert into family_logins (contact_id, family_id, email, can_sign_in, added_by, added_by_kind) values ($1, $2, 'gran@example.test', true, 'pat@example.test', 'family')`, [contact, familyId]);
    for (const [who, typed, childName] of [
      ['gran@example.test', 'gran@example.test', 'Noa Alder'], ['gran@example.test', 'pat@example.test', 'Noa Alder'],
      ['gran@example.test', 'gran@example.test', 'Kai Alder'], ['sam@example.test', 'sam@example.test', 'Noa Alder'],
    ]) {
      const refused = await checkout(form({ email: typed, childName, makeDefault: true }), { verifySession: signIn(who) });
      assert.deepEqual([refused.status, refused.body.error?.code], [403, 'parent_only'], `${who} as ${typed}: ${JSON.stringify(refused.body)}`);
    }
    assert.equal(charges.length, 1, 'the card was never charged');
    assert.deepEqual(await cards(), before, 'the family keeps the card a parent chose');
  } finally {
    await world.pool.query(`update crm_feature_flags set enabled = false where key = 'family_logins'`);
  }
});

test('a child who already trains is refused before the charge, whatever email the signed-in parent types', async () => {
  const { familyId } = await signedFamily(['pat@example.test'], []);
  const kai = (over: Record<string, unknown> = {}) => form({ email: 'pat@example.test', childName: 'Kai Alder', ...over });
  assert.equal((await checkout(kai(), { verifySession: signIn('pat@example.test') })).status, 201);
  const again = await checkout(kai({ email: 'pat.new@example.test' }), { verifySession: signIn('pat@example.test') });
  assert.deepEqual([again.status, again.body.error?.code], [409, 'enroll_not_online'], JSON.stringify(again.body));
  // At another of our schools the same student is found too: it would be refused only after the payment.
  await world.pool.query(`update memberships set location_id = 'verona' where family_id = $1`, [familyId]);
  const elsewhere = await checkout(kai({ email: 'pat.new@example.test' }), { verifySession: signIn('pat@example.test') });
  assert.deepEqual([elsewhere.status, elsewhere.body.error?.code], [409, 'enroll_not_online'], JSON.stringify(elsewhere.body));
  assert.equal(charges.length, 1);
});

test('a payment still being confirmed for this child stops the same family from another email too', async () => {
  await signedFamily(['pat@example.test'], []);
  answer = 'drop';
  assert.equal((await checkout(form({ email: 'pat@example.test', childName: 'Kai Alder' }), { verifySession: signIn('pat@example.test') })).body.unclear, true);
  answer = 'approve';
  const again = await checkout(form({ email: 'pat.new@example.test', childName: 'Kai Alder' }), { verifySession: signIn('pat@example.test') });
  assert.deepEqual([again.status, charges.length], [409, 1], JSON.stringify(again.body));
});

test('an adult who trains on an account with no parent on it still enrolls themself', async () => {
  await signedFamily([], [['Ira', 'ira@example.test']]);
  const done = await checkout(form({ email: 'ira@example.test', guardianName: 'Ira Alder', childName: 'Ira Alder', childAge: '30', birthDate: '1996-03-04',
    waiver: { agreed: true, signature: 'Ira Alder', versionId: waiverVersion, drawnSignature: 'drawn:10,10,20,20' } }), { verifySession: signIn('ira@example.test') });
  assert.equal(done.status, 201, JSON.stringify(done.body));
});

test('a referral code on the online checkout says who sent them, and a wrong one stops nothing', async () => {
  const from = await world.kid({ schedule: false });
  await turnReferrals(world.pool as any, owner, true, new Date(Date.now() - 86400000));
  try {
    const { code } = (await mintReferralCode(world.pool as any, { familyId: from.family, memberId: null, locationId: 'waunakee' })).code;
    const done = await checkout(form({ referralCode: String(code).toLowerCase() }));
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.doesNotMatch(JSON.stringify(done.body), /referral/i);
    assert.deepEqual(await world.rows(`select referrer_family_id::text as id, status from family_referral_awards`), [{ id: from.family, status: 'waiting' }]);
    assert.equal((await checkout(form({ referralCode: 'WRONG123' }))).status, 201);
    assert.equal((await world.rows(`select 1 from family_referral_awards`)).length, 1);
  } finally { await turnReferrals(world.pool as any, owner, false); }
});

test('the card of an online enrollment is saved with its type and last 4, also when staff finish it later', async () => {
  const saved = () => world.rows(`select brand, last4, exp_month, exp_year from payment_profiles order by created_at`);
  assert.equal((await checkout(form())).status, 201);
  assert.deepEqual(await saved(), [{ brand: 'Visa', last4: '1111', exp_month: null, exp_year: null }]);
  // The payment goes through, and the membership is not saved.
  last4 = '2222';
  await world.pool.query(`alter table memberships add constraint break_it check (biller <> 'lvlup') not valid`);
  const body = form();
  try { assert.equal((await checkout(body)).status, 202); } finally { await world.pool.query('alter table memberships drop constraint break_it'); }
  const { id } = await task(`online-enroll-check:${body.idempotencyKey}`);
  assert.equal((await finish(id, { outcome: 'paid' })).status, 200);
  assert.deepEqual((await saved()).map(one => one.last4), ['1111', '2222']);
  assert.deepEqual((await world.rows(`select brand, last4 from manual_payments order by recorded_at`)).at(-1), { brand: 'Visa', last4: '2222' });
});

test('a second email does not make a new family: the same card, phone, or parent name goes to a person', async () => {
  const tomorrow = new Date(Date.now() + 86400000);
  await turnReferrals(world.pool as any, owner, true, new Date(Date.now() - 86400000));
  await world.pool.query(`update family_referral_settings set contest_until = '2026-01-01'`);
  try {
    const family = async (first: string, last: string, phone: string | null, card: string) => {
      const kid = await world.kid({ dueOn: next, name: `Kid${first}` });
      await world.pool.query(`update guardians set first_name = $2, last_name = $3, phone = $4 where id = (select guardian_id from guardian_families where family_id = $1)`, [kid.family, first, last, phone]);
      await world.pool.query(`update payment_profiles set last4 = $2, exp_month = 5, exp_year = 2030 where family_id = $1`, [kid.family, card]);
      return { ...kid, code: String((await mintReferralCode(world.pool as any, { familyId: kid.family, memberId: null, locationId: 'waunakee' })).code.code) };
    };
    const robin = await family('Robin', 'Sample', '608-555-0142', '1111');
    const jamie = await family('Jamie', 'Vale', null, '7777');
    /** Enrolls online, and looks at the reward the next morning. */
    const enroll = async (guardianName: string, card: string, over: Record<string, unknown> = {}) => {
      last4 = card;
      const done = await checkout(form({ guardianName, ...over }));
      assert.equal(done.status, 201, JSON.stringify(done.body));
      assert.deepEqual((await runFamilyReferrals(world.pool as any, { now: tomorrow })).failed, []);
      const got = await world.one(`select * from family_referral_awards order by created_at desc limit 1`);
      return { status: got.status, reason: got.reason, question: got.question, sender: got.referrer_family_id };
    };
    // Robin's second child, with Robin's own link and another email: the same card.
    assert.deepEqual(await enroll('Alex Other', '1111', { referralCode: robin.code }), { status: 'check', reason: 'same_card', question: `same_card:${robin.family}`, sender: robin.family });
    // Another card, and Robin's own name.
    assert.equal((await enroll('Robin Sample', '3333', { referralCode: robin.code })).question, `same_parent:${robin.family}`);
    // Another card and another name, but the free class was booked with Robin's own phone.
    const session = String((await world.one(
      `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status, trial_open, trial_program) values ('waunakee', 'First class', now() + interval '3 days', now() + interval '3 days 45 minutes', 9, 'scheduled', true, 'tigers') returning id`)).id);
    await world.pool.query(`update first_class_settings set booking_on = true where location_id = 'waunakee'`);
    await onlineTrial(world.pool, 'waunakee', { sessionId: session, guardianName: 'Lou Third', email: 'third@example.test', childName: 'Ada Third', childAge: '8', phone: '6085550142', referralCode: robin.code });
    assert.equal((await enroll('Lou Third', '4444', { email: 'third@example.test', childName: 'Ada Third' })).question, `same_contact:${robin.family}`);
    // Jamie already trains here and uses a friend's link: not a new family.
    assert.deepEqual(await enroll('Casey Else', '7777', { referralCode: robin.code }), { status: 'check', reason: 'same_card', question: `same_card:${jamie.family}`, sender: robin.family });
    assert.equal((await enroll('Jamie Vale', '5555', { referralCode: robin.code })).question, `same_parent:${jamie.family}`);
    assert.equal((await world.rows('select 1 from tuition_credits')).length, 0, 'nobody earned anything');
    // A family that is really new still earns it by itself.
    assert.equal((await enroll('Sam Newton', '6666', { referralCode: robin.code })).status, 'placed');
    assert.equal((await world.rows('select 1 from tuition_credits')).length, 1);
  } finally {
    await turnReferrals(world.pool as any, owner, false);
    await world.pool.query(`update family_referral_settings set contest_until = '2027-01-31'`);
  }
});
