/**
 * Taking somebody off an event, and giving their money back: what the window is told, one refund
 * for one press, only that person's part, and what is left when a step fails. A real test
 * database and a pretend Authorize.net; no network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcileWebhookEvent } from '../src/authnet-webhook.ts';
import { loadPaidPayment, lockPayment, saveOutsideMoneyBack, takeFoundRefund } from '../src/money-back.ts';
import { withTx } from '../src/query.ts';
import {
  allowRefunds, call, clearMoney, closeDesk, coach, desk, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, pool, saveCard, TODAY,
} from './money-desk.ts';

const FLAGS = { EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', CARD_ON_FILE_ENABLED: '1' };
const SIBLING = '00000000-0000-4000-8000-0000000000c3';
const THIRD = '00000000-0000-4000-8000-0000000000c4';
const card = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'eyJ0b2tlbiI6Im9uY2UifQ==' };
const inDays = (days: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);

/** An error comes back thrown from the dispatcher; the Worker turns it into its status and code. */
async function ask(who: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  try { return await call(who, method, path, body, { env: FLAGS }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
/**
 * A reply as text, without its ids. An id is random, so by chance it can hold "5150" or "1111". It is
 * never an amount or the end of a card number, and a check for those must not trip on it.
 */
const withoutIds = (reply: unknown) => JSON.stringify(reply).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '(id)');
let n = 0;
const newKey = () => `event-cancel-refund-${String(++n).padStart(6, '0')}`;

async function addEvent(over: Record<string, unknown> = {}): Promise<{ id: string }> {
  const row: Record<string, unknown> = {
    slug: `winter-camp-${++n}`, name: 'Winter Camp', brand: 'lvlup', location_id: 'waunakee', event_type: 'camp', starts_on: inDays(20),
    capacity: 10, registered: 0, price_cents: 5000, member_price_cents: 5000, non_member_price_cents: 6500, published: true, ...over,
  };
  const keys = Object.keys(row);
  return (await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id`, Object.values(row))).rows[0];
}
async function payOnline(event: { id: string }, memberIds: string[], total: number, settled = true) {
  const res = await ask(parent, 'POST', '/v1/family/event-checkout/pay', { eventId: event.id, memberIds, key: newKey(), opaqueData: card, expectedTotalCents: total });
  assert.equal(res.body.status, 'paid', JSON.stringify(res.body));
  if (settled) for (const txn of gateway.transactions.values()) txn.status = 'settledSuccessfully';
}
/** A student put on the roster by staff and paid at the register. */
async function payAtDesk(event: { id: string }, method: 'cash' | 'card') {
  const rid = (await ask(desk, 'POST', `/v1/events/${event.id}/register`, { memberId: MEMBER })).body.registrationId as string;
  await pool.query(
    `insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, tax_cents, fee_cents, status, kind, description, ref_id, qty, line_no, method, method_label, source, recorded_by, claim_key)
     values (gen_random_uuid(), 'waunakee', $1, $2, $3::date, 5000, 0, 0, 'paid', 'events', 'Winter Camp', $4, 1, 1, $5, 'Cash', 'pos', 'owner@example.test', $6)`,
    [MEMBER, FAMILY, TODAY, rid, method, newKey()]);
  return rid;
}
const spotOf = async (event: { id: string }, memberId: string) =>
  String((await pool.query(`select id from event_registrations where event_id = $1 and member_id = $2 order by registered_at desc limit 1`, [event.id, memberId])).rows[0].id);
const statusOf = async (rid: string) => (await pool.query(`select status from event_registrations where id = $1`, [rid])).rows[0].status;
const seats = async (event: { id: string }) => Number((await pool.query(`select registered from events where id = $1`, [event.id])).rows[0].registered);
const look = (who: string, event: { id: string }, rid: string) => ask(who, 'GET', `/v1/events/${event.id}/registrations/${rid}/cancel`);
const takeOff = (who: string, event: { id: string }, rid: string, body: Record<string, unknown> = {}) => ask(who, 'POST', `/v1/events/${event.id}/registrations/${rid}/cancel`, body);
/** Exactly what the window sends: the amount and the payment it was shown, and the sign-up. */
const refund = (who: string, seen: any, over: Record<string, unknown> = {}) => ask(who, 'POST', `/v1/billing/payments/${seen.payment.paymentRef}/refund`, {
  amountCents: seen.refund?.amountCents ?? seen.payment.leftCents, reason: `Not coming to ${seen.eventName}`, confirm: true, idempotencyKey: newKey(), registrationId: seen.registrationId, ...over,
});
const refundsSent = () => gateway.moneySent().filter((txn: any) => txn.transactionType !== 'authCaptureTransaction' && txn.refTransId) as any[];
const back = async () => (await pool.query(`select entry_type, description, amount_cents, fee_cents, total_cents, note from manual_payments where entry_type <> 'payment' order by recorded_at, line_no`)).rows;
/** The open ones, which is what the Billing page lists. */
const tasks = async () => (await pool.query(`select title, body, location_id, payment_ref from billing_staff_tasks where status = 'open' order by created_at`)).rows;

before(async () => {
  await openDesk('crm_event_cancel_refund');
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'waunakee', 'Morgan', 'Sample', 'active'), ($3, $2, 'waunakee', 'Jamie', 'Sample', 'active')`, [SIBLING, FAMILY, THIRD]);
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-')`);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['event_registrations', 'event_orders', 'events', 'leads', 'payment_profile_links', 'payment_profiles', 'public_rate_events']) await pool.query(`delete from ${table}`);
  await pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 300, card_fee_fixed_cents = 0`);
  await pool.query(`insert into event_payment_settings (location_id, take_payment_online) values ('waunakee', true) on conflict (location_id) do update set take_payment_online = true`);
});

test('the window is told what was paid, how, and what can go back; the refund and the roster are two steps', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER], 5150);
  const rid = await spotOf(event, MEMBER);
  const seen = (await look(owner, event, rid)).body;
  assert.deepEqual([seen.name, seen.eventName, seen.ask, seen.enabled, seen.refund], ['Riley Sample', 'Winter Camp', true, true, { amountCents: 5150 }]);
  assert.deepEqual([seen.payment.methodLabel, seen.payment.amountCents, seen.payment.leftCents, seen.payment.people, seen.payment.paidOn, seen.payment.byHand], ['Visa ending 1111', 5150, 5150, 1, TODAY, false]);
  assert.equal(await statusOf(rid), 'registered', 'looking changes nothing');

  const paid = await refund(owner, seen);
  assert.deepEqual([paid.status, paid.body.type, paid.body.amountCents], [201, 'refund', 5150], JSON.stringify(paid.body));
  assert.deepEqual([await statusOf(rid), await seats(event)], ['registered', 1], 'the refund alone takes nobody off');
  const off = (await takeOff(owner, event, rid)).body;
  assert.deepEqual([off.persisted, off.paid, off.refunded, off.told], [true, true, true, false]);
  assert.deepEqual([await statusOf(rid), await seats(event), (await tasks()).length], ['cancelled', 0, 0]);
  assert.deepEqual((await back()).map(row => [row.entry_type, row.amount_cents, row.fee_cents, row.total_cents, row.note]), [['refund', -5000, -150, -5150, 'Not coming to Winter Camp']]);
});

test('someone who paid nothing, or is on the waitlist, has nothing to be asked about', async () => {
  const event = await addEvent({ capacity: 1 });
  const first = (await ask(desk, 'POST', `/v1/events/${event.id}/register`, { memberId: MEMBER })).body.registrationId;
  const waits = (await ask(desk, 'POST', `/v1/events/${event.id}/register`, { guest: { name: 'Kim Sample' } })).body.registrationId;
  for (const [rid, status, name] of [[first, 'registered', 'Riley Sample'], [waits, 'waitlisted', 'Kim Sample']]) {
    const seen = (await look(coach, event, rid)).body;
    assert.deepEqual([seen.name, seen.status, seen.ask, seen.payment, seen.refund], [name, status, false, null, null]);
    assert.deepEqual([(await takeOff(coach, event, rid)).body.paid, await statusOf(rid)], [false, 'cancelled']);
  }
  assert.deepEqual([await seats(event), (await tasks()).length], [0, 0]);
  const gone = await look(coach, event, first);
  assert.deepEqual([gone.status, gone.body.error.code], [404, 'not_on_roster']);
  const other = await addEvent();
  assert.equal((await look(owner, other, first)).status, 404);
});

test('a double press, a lost answer, and a reload are one refund', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER], 5150);
  const rid = await spotOf(event, MEMBER);
  const seen = (await look(owner, event, rid)).body;
  const key = newKey();
  const pressed = await Promise.all([1, 2, 3].map(() => refund(owner, seen, { idempotencyKey: key })));
  assert.ok(pressed.some(res => res.status === 201), JSON.stringify(pressed.map(res => res.body)));
  assert.ok(pressed.every(res => res.status === 201 || res.status === 200 || res.body.error.code === 'refund_unconfirmed'));
  assert.equal(refundsSent().length, 1);
  // The answer was lost on the way back. The same request number gets the same answer.
  const again = await refund(owner, seen, { idempotencyKey: key });
  assert.deepEqual([again.status, again.body.duplicate, again.body.amountCents], [200, true, 5150]);
  // A page that was loaded again has a new number, and an old window still shows the money.
  const reloaded = await refund(owner, seen);
  assert.deepEqual([reloaded.status, reloaded.body.error.code], [409, 'refund_exceeds_original']);
  const now = (await look(owner, event, rid)).body;
  assert.deepEqual([now.ask, now.refund, now.payment.refundedCents, now.payment.leftCents, now.tells], [true, null, 5150, 0, false]);
  assert.match(now.why, /nothing left to give back/);
  assert.deepEqual([refundsSent().length, (await back()).length], [1, 1]);
});

test('the same request arriving many times at once is one refund, and none of them is told no', async () => {
  // A browser sends a request again by itself when the connection drops, while the first one is still running.
  await allowRefunds();
  for (let round = 1; round <= 15; round += 1) {
    const event = await addEvent();
    await payOnline(event, [MEMBER], 5150);
    const seen = (await look(owner, event, await spotOf(event, MEMBER))).body;
    const key = newKey();
    const answers = await Promise.all([1, 2, 3, 4, 5, 6].map(() => refund(owner, seen, { idempotencyKey: key })));
    const said = answers.map(res => res.body.error?.code ?? res.status);
    assert.equal(said.filter(code => code === 201).length, 1, JSON.stringify(said));
    assert.ok(said.every(code => code === 201 || code === 200 || code === 'refund_unconfirmed'), `round ${round}: ${JSON.stringify(said)}`);
    assert.equal(refundsSent().length, round);
    // Fifteen payments in a minute is more than a family may make.
    await pool.query('delete from public_rate_events');
  }
});

test('brothers and sisters on one payment: only that child’s part goes back, once, and the other stays signed up and paid', async () => {
  await allowRefunds();
  const event = await addEvent({ name: 'Movie, Pizza Night' });
  await payOnline(event, [MEMBER, SIBLING, THIRD], 15450);
  const [riley, morgan, jamie] = [await spotOf(event, MEMBER), await spotOf(event, SIBLING), await spotOf(event, THIRD)];
  const seen = (await look(manager, event, morgan)).body;
  assert.deepEqual([seen.refund, seen.payment.amountCents, seen.payment.paymentCents, seen.payment.people], [{ amountCents: 5150 }, 5150, 15450, 3]);
  // Two people press at two computers, each with their own number.
  const both = await Promise.all([refund(manager, seen), refund(owner, seen)]);
  assert.deepEqual(both.map(res => res.status).sort(), [201, 409], JSON.stringify(both.map(res => res.body)));
  const late = await refund(owner, seen);
  assert.deepEqual([late.status, late.body.error.message], [409, 'Their part of this payment was already given back. Nothing was sent.']);
  assert.equal(refundsSent().length, 1);
  assert.deepEqual((await back()).map(row => [row.description, row.amount_cents, row.fee_cents]), [['Movie, Pizza Night, Morgan Sample', -5000, -150]]);

  const off = (await takeOff(manager, event, morgan)).body;
  assert.deepEqual([off.refunded, off.told, (await tasks()).length], [true, false, 0]);
  assert.deepEqual([await statusOf(riley), await statusOf(jamie), await seats(event)], ['registered', 'registered', 2]);
  const left = (await look(manager, event, riley)).body;
  assert.deepEqual([left.payment.refundedCents, left.payment.leftCents, left.refund], [0, 5150, { amountCents: 5150 }], 'nothing of the brother’s part was touched');
  // More than their part is refused, and so is a sign-up from another payment.
  assert.equal((await refund(owner, left, { amountCents: 5151 })).body.error.code, 'refund_exceeds_original');
  const elsewhere = await addEvent();
  await payOnline(elsewhere, [MEMBER], 5150);
  assert.equal((await refund(owner, left, { registrationId: await spotOf(elsewhere, MEMBER) })).body.error.code, 'not_this_payment');
  assert.equal(refundsSent().length, 1);
});

test('after part of the payment went back from Transactions, each child is offered what is left of their own part', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER, SIBLING], 10300);
  const rid = await spotOf(event, MEMBER);
  const first = (await look(owner, event, rid)).body;
  await refund(owner, first, { amountCents: 2000, registrationId: undefined });
  const now = (await look(owner, event, rid)).body;
  assert.deepEqual([now.payment.refundedCents, now.payment.leftCents, now.refund], [1000, 4150, { amountCents: 4150 }]);
  assert.equal((await refund(owner, now)).status, 201);
  assert.deepEqual([(await look(owner, event, rid)).body.payment.leftCents, (await look(owner, event, await spotOf(event, SIBLING))).body.payment.leftCents], [0, 4150]);
});

test('a refund that is refused changes nothing, and taking them off then leaves a task about the money', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER], 5150);
  const rid = await spotOf(event, MEMBER);
  const seen = (await look(owner, event, rid)).body;
  gateway.answer = 'decline';
  const no = await refund(owner, seen);
  assert.deepEqual([no.status, no.body.error.code], [402, 'refund_refused']);
  assert.match(no.body.error.message, /No money went back/);
  assert.deepEqual([await statusOf(rid), await seats(event), (await back()).length], ['registered', 1, 0]);
  gateway.answer = 'approve';
  assert.deepEqual((await look(owner, event, rid)).body.refund, { amountCents: 5150 }, 'it can be tried again');
  const off = (await takeOff(owner, event, rid, { refundOwed: true })).body;
  assert.deepEqual([off.paid, off.refunded, off.told, off.leftCents], [true, false, true, 5150]);
  const [task, ...more] = await tasks();
  assert.equal(more.length, 0);
  assert.equal(task.title, 'Refund someone who was taken off an event');
  assert.match(task.body, /^Riley Sample was taken off Winter Camp\. A refund of \$51\.50 to Visa ending 1111 was asked for and did not go through, so nothing went back\./);
  assert.equal(task.payment_ref, seen.payment.paymentRef);
});

test('no clear answer: nobody says refunded, nothing more is sent, and taking them off says the refund is being looked up', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER], 5150);
  const rid = await spotOf(event, MEMBER);
  const seen = (await look(owner, event, rid)).body;
  gateway.answer = 'drop';
  const lost = await refund(owner, seen);
  assert.deepEqual([lost.status, lost.body.error.code], [502, 'refund_unconfirmed']);
  gateway.answer = 'approve';
  const now = (await look(owner, event, rid)).body;
  assert.deepEqual([now.refund, now.tells, await statusOf(rid)], [null, false, 'registered']);
  assert.match(now.why, /no clear answer yet.*Charges to check/);
  assert.equal((await refund(owner, seen)).body.error.code, 'refund_waiting');
  assert.equal(refundsSent().length, 1);
  const off = (await takeOff(owner, event, rid, { refundOwed: true })).body;
  assert.deepEqual([off.refunded, off.told, (await tasks()).length], [false, false, 0], 'it is already listed under Charges to check');
  assert.match(off.waitingNote, /no clear answer yet/);
});

test('a payment that is still going through: a whole one is canceled, and one child’s part has to wait', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER, SIBLING], 10300, false);
  const rid = await spotOf(event, MEMBER);
  const seen = (await look(owner, event, rid)).body;
  const part = await refund(owner, seen);
  assert.deepEqual([part.status, part.body.error.code, refundsSent().length, await statusOf(rid)], [409, 'not_settled', 0, 'registered']);
  // They come off today, and the next day the task's refund comes off the right child.
  assert.equal((await takeOff(owner, event, rid, { refundOwed: true })).body.told, true);
  for (const txn of gateway.transactions.values()) txn.status = 'settledSuccessfully';
  assert.equal((await refund(owner, seen)).status, 201);
  assert.deepEqual((await back()).map(row => [row.description, row.total_cents]), [['Winter Camp, Riley Sample', -5150]]);

  const alone = await addEvent({ name: 'Clinic' });
  await payOnline(alone, [THIRD], 5150, false);
  const whole = await refund(owner, (await look(owner, alone, await spotOf(alone, THIRD))).body);
  assert.deepEqual([whole.status, whole.body.type], [201, 'void']);
});

test('a login that cannot refund, or cannot see the money, gets no refund choice, and the people who can are told', async () => {
  await allowRefunds();
  // An id that happens to hold the digits is not a leak. An amount or a card ending anywhere else still is.
  const unlucky = { registrationId: '5150a1b2-1111-4c3d-8e4f-515011110000', eventId: '00005150-5150-4111-8111-111151505150' };
  assert.doesNotMatch(withoutIds(unlucky), /5150|51\.50|1111/);
  for (const leak of [{ amountCents: 5150 }, { why: 'They paid $51.50.' }, { methodLabel: 'Visa ending 1111' }]) assert.match(withoutIds({ ...unlucky, ...leak }), /5150|51\.50|1111/);
  const cases = [
    [coach, /Refunds are not on your login/, false],
    [desk, /Only an owner or a manager can refund\. The people who can refund get a note/, true],
    // Money at another school only.
    [login({ email: 'half@example.test', canFinance: true, platformRole: 'school_lead', locationIds: ['waunakee', 'verona'], moneySchools: ['verona'] }), /Refunds are not on your login/, false],
  ] as const;
  for (const [who, says, sees] of cases) {
    await pool.query('delete from billing_staff_tasks');
    const event = await addEvent();
    await payOnline(event, [MEMBER], 5150);
    const rid = await spotOf(event, MEMBER);
    const seen = (await look(who, event, rid)).body;
    assert.deepEqual([seen.ask, seen.refund, seen.tells, !!seen.payment], [true, null, true, sees]);
    assert.match(seen.why, says);
    if (!sees) assert.doesNotMatch(withoutIds(seen), /5150|51\.50|1111/);
    const ref = (await look(owner, event, rid)).body.payment.paymentRef;
    const tried = await ask(who, 'POST', `/v1/billing/payments/${ref}/refund`, { amountCents: 5150, reason: 'x', confirm: true, idempotencyKey: newKey(), registrationId: rid });
    assert.ok([403, 404].includes(tried.status), JSON.stringify(tried));
    const off = (await takeOff(who, event, rid)).body;
    assert.deepEqual([off.persisted, off.paid, off.refunded, off.told], [true, true, false, true]);
    const [task] = await tasks();
    assert.deepEqual([task.title, task.location_id, task.payment_ref], ['Staff removed someone who paid for an event', 'waunakee', ref]);
    assert.match(task.body, /was not refunded\. Decide about the money and tell the family/);
    await pool.query(`delete from event_registrations where id = $1`, [rid]);
  }
  assert.equal(refundsSent().length, 0);
});

test('cash: an owner writes down what was handed back, and a manager is told who can', async () => {
  const event = await addEvent();
  const rid = await payAtDesk(event, 'cash');
  const lead = (await look(manager, event, rid)).body;
  assert.deepEqual([lead.refund, lead.tells, lead.payment.methodLabel], [null, true, 'Cash']);
  assert.match(lead.why, /Only an owner can give back cash or a check/);
  assert.equal((await refund(manager, lead)).body.error.code, 'owner_only_cash');
  const seen = (await look(owner, event, rid)).body;
  assert.deepEqual([seen.refund, seen.payment.byHand], [{ amountCents: 5000 }, true], 'even with card refunds off');
  const key = newKey();
  const twice = await Promise.all([refund(owner, seen, { idempotencyKey: key }), refund(owner, seen, { idempotencyKey: key })]);
  assert.deepEqual(twice.map(res => [res.body.type, res.body.duplicate]).sort(), [['recorded', false], ['recorded', true]]);
  assert.deepEqual([gateway.moneySent().length, (await back()).length], [0, 1]);
  assert.equal((await takeOff(owner, event, rid)).body.refunded, true);
});

test('GymDesk took the payment, or may have: it says to refund it there', async () => {
  await allowRefunds();
  const event = await addEvent();
  const rid = (await ask(desk, 'POST', `/v1/events/${event.id}/register`, { memberId: MEMBER })).body.registrationId;
  const set = (status: string, cents: number | null) => pool.query(`update event_registrations set source = 'gymdesk_import', payment_status = $2, amount_paid_cents = $3 where id = $1`, [rid, status, cents]);
  await set('paid', 4500);
  const seen = (await look(owner, event, rid)).body;
  assert.deepEqual([seen.ask, seen.payment, seen.refund, seen.why, seen.tells], [true, null, null, 'GymDesk took this payment of $45.00, so it has to be refunded in GymDesk.', false]);
  const hidden = (await look(coach, event, rid)).body;
  assert.deepEqual([hidden.why, hidden.tells], ['GymDesk took this payment, so it has to be refunded in GymDesk. The people who can refund get a note about it.', true]);
  await set('unknown', null);
  assert.match((await look(owner, event, rid)).body.why, /does not know if it was paid\. If it was, it has to be refunded in GymDesk/);
  for (const [status, cents] of [['free', 0], ['refunded', 4500]] as const) {
    await set(status, cents);
    assert.equal((await look(owner, event, rid)).body.ask, false);
  }
  await set('paid', 4500);
  assert.equal((await takeOff(coach, event, rid)).body.told, true);
  assert.match((await tasks())[0].body, /GymDesk took the payment, so it has to be refunded in GymDesk/);
});

test('card refunds turned off, and money the bank took back, are said in words', async () => {
  const event = await addEvent();
  await payOnline(event, [MEMBER], 5150);
  const rid = await spotOf(event, MEMBER);
  const seen = (await look(owner, event, rid)).body;
  assert.deepEqual([seen.refund, seen.tells], [null, true]);
  assert.match(seen.why, /Card refunds are turned off\. An owner can turn them on in Billing/);
  const paid = (await pool.query(`select * from manual_payments where entry_type = 'payment'`)).rows[0];
  await pool.query(
    `insert into manual_payments (payment_ref, refund_of, entry_type, location_id, member_id, paid_on, amount_cents, tax_cents, fee_cents, status, kind, description, qty, line_no, method, method_label, source, recorded_by, claim_key)
     values (gen_random_uuid(), $1, 'chargeback', 'waunakee', $2, $3::date, -5000, 0, -150, 'paid', 'events', 'Winter Camp', 1, 1, 'card', 'Visa ending 1111', 'event', 'system', 'chargeback-1')`, [paid.payment_ref, MEMBER, TODAY]);
  await allowRefunds();
  const now = (await look(owner, event, rid)).body;
  assert.deepEqual([now.refund, now.tells, now.payment.disputedCents], [null, false, 5150]);
  assert.match(now.why, /disputed this payment, so there is nothing to refund/);
  assert.equal((await takeOff(owner, event, rid)).body.refunded, false, 'the cardholder took it back, nobody refunded it');
});

/** Two children on one payment, and the refund for the second one gets this answer from the card network. */
async function siblingRefund(answer: 'hold' | 'drop') {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER, SIBLING], 10300);
  const [riley, morgan] = [await spotOf(event, MEMBER), await spotOf(event, SIBLING)];
  const key = newKey();
  gateway.answer = answer;
  assert.equal((await refund(owner, (await look(owner, event, morgan)).body, { idempotencyKey: key })).body.error.code, 'refund_unconfirmed');
  gateway.answer = 'approve';
  return { event, riley, morgan, key };
}

test('a refund for a sister that is not finished is not shown as his, and his own money is not forgotten', async () => {
  for (const who of [desk, coach, owner]) {
    await clearMoney();
    for (const table of ['event_registrations', 'event_orders', 'events', 'public_rate_events']) await pool.query(`delete from ${table}`);
    const { event, riley, morgan } = await siblingRefund('hold');
    const seen = (await look(who, event, riley)).body;
    assert.deepEqual([seen.refund, seen.tells], [null, true]);
    if (who !== coach) {
      assert.deepEqual([seen.payment.leftCents, seen.payment.refundedCents], [5150, 0]);
      assert.match(seen.why, /^A refund for somebody else on this payment is not finished, so the \$51\.50 for Riley Sample cannot go back yet\./);
    }
    const off = (await takeOff(who, event, riley)).body;
    assert.deepEqual([off.paid, off.refunded, off.told, off.waiting, off.keptCents], [true, false, true, false, who === coach ? undefined : 5150]);
    const [task, ...more] = await tasks();
    assert.equal(more.length, 0);
    assert.match(task.body, /^Riley Sample was taken off Winter Camp\. The \$51\.50 for Riley Sample was not refunded/);
    // Her own refund is on Charges to check, so whoever can see the money needs no second note.
    const hers = (await look(who, event, morgan)).body;
    assert.deepEqual([hers.refund, hers.tells], [null, who === coach]);
    assert.doesNotMatch(hers.why, /already went back|somebody else/);
    const gone = (await takeOff(who, event, morgan)).body;
    assert.deepEqual([gone.refunded, gone.waiting, gone.told], [false, true, who === coach]);
  }
});

test('a child whose part went back is not told about a refund for somebody else', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER, SIBLING], 10300);
  const [riley, morgan] = [await spotOf(event, MEMBER), await spotOf(event, SIBLING)];
  assert.equal((await refund(owner, (await look(owner, event, riley)).body)).status, 201);
  gateway.answer = 'hold';
  await refund(owner, (await look(owner, event, morgan)).body);
  gateway.answer = 'approve';
  const seen = (await look(owner, event, riley)).body;
  assert.deepEqual([seen.why, seen.tells], ['There is nothing left to give back.', false]);
  const off = (await takeOff(owner, event, riley)).body;
  assert.deepEqual([off.refunded, off.told, off.waiting, (await tasks()).length], [true, false, false, 0]);
});

/** A connection that dies at the first statement after the one that has `words` in it. */
function dyingPool(words: string) {
  let dead = false;
  const query = (db: any) => (...args: any[]) => {
    if (dead) return Promise.reject(new Error('connection terminated'));
    if (String(args[0]).includes(words)) dead = true;
    return db.query(...args);
  };
  return {
    query: query(pool),
    connect: async () => {
      const client: any = await pool.connect();
      return new Proxy(client, { get(target, key) {
        // The real client still rolls back, as the database does when a connection is lost.
        if (key === 'query') return (...args: any[]) => (/^\s*rollback/i.test(String(args[0])) ? target.query(...args) : query(target)(...args));
        return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
      } });
    },
  };
}

test('the roster and the note about the money are saved together, and asking again gives the same answer', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER, SIBLING], 10300, false);
  const rid = await spotOf(event, MEMBER);
  for (const words of [`set status = 'cancelled'`, `'registration_cancelled'`]) {
const cut = await call(owner, 'POST', `/v1/events/${event.id}/registrations/${rid}/cancel`, { refundOwed: true }, { env: FLAGS, pool: dyingPool(words) });
    assert.equal(cut.status, 500, JSON.stringify(cut.body));
    assert.deepEqual([await statusOf(rid), await seats(event), (await tasks()).length], ['registered', 2, 0], 'all of it or none of it');
  }
  const first = (await takeOff(owner, event, rid, { refundOwed: true })).body;
  // The answer was lost on the way back, so the window asks once more.
  const again = await takeOff(owner, event, rid, { refundOwed: true });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual([first.already, again.body.already], [false, true]);
  for (const off of [first, again.body]) assert.deepEqual([off.persisted, off.paid, off.refunded, off.told, off.keptCents], [true, true, false, true, 5150]);
  assert.deepEqual([await statusOf(rid), await seats(event), (await tasks()).length], ['cancelled', 1, 1]);
  assert.equal(Number((await pool.query(`select count(*) from audit_log where action = 'registration_cancelled' and entity_id = $1`, [rid])).rows[0].count), 1);
});

test('a smaller refund in Transactions, after somebody came off and their payment was kept, leaves the others alone', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER, SIBLING, THIRD], 15450);
  const [riley, morgan, jamie] = [await spotOf(event, MEMBER), await spotOf(event, SIBLING), await spotOf(event, THIRD)];
  const seen = (await look(owner, event, riley)).body;
  await takeOff(owner, event, riley);
  // As Transactions sends it: the payment and an amount, and no sign-up.
  assert.equal((await refund(owner, seen, { amountCents: 2500, registrationId: undefined })).status, 201);
  assert.deepEqual((await back()).map(row => [row.description, row.total_cents]), [['Winter Camp, Riley Sample', -2500]]);
  const hers = async (rid: string) => { const { body } = await look(owner, event, rid); return [body.payment.refundedCents, body.refund]; };
  assert.deepEqual(await hers(morgan), [0, { amountCents: 5150 }]);
  // Two of them are off: it comes off those two, and never off the one who is still going.
  await takeOff(owner, event, morgan);
  assert.equal((await refund(owner, seen, { amountCents: 4000, registrationId: undefined })).status, 201);
  assert.deepEqual(await hers(jamie), [0, { amountCents: 5150 }]);
  // More than theirs: what is left of theirs goes back first, and only the rest comes off the one who is still going.
  assert.equal((await refund(owner, seen, { amountCents: 7000, registrationId: undefined })).status, 201);
  assert.deepEqual(await hers(jamie), [3200, { amountCents: 1950 }]);
  assert.equal((await back()).reduce((sum, row) => sum - Number(row.total_cents), 0), 13500);
});

test('a refund made in Authorize.net for more than the part of the one who is off: only the rest comes off who is still going', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER, SIBLING], 10300);
  const [riley, morgan] = [await spotOf(event, MEMBER), await spotOf(event, SIBLING)];
  const { paymentRef } = (await look(owner, event, riley)).body.payment;
  await takeOff(owner, event, riley, { refundOwed: true });
  assert.equal((await tasks()).length, 1);
  const paid = (await loadPaidPayment(pool, { paymentRef }))!;
  const refunded = { type: 'refund' as const, on: TODAY, reason: 'Refunded in Authorize.net' };
  assert.equal(await withTx(pool, client => saveOutsideMoneyBack(client, paid, { ...refunded, claimKey: 'outside-refund:1', transactionId: '60000000991', amountCents: 6000 })), 6000);
  assert.deepEqual((await back()).map(row => [row.description, row.total_cents]).sort(), [['Winter Camp, Morgan Sample', -850], ['Winter Camp, Riley Sample', -5150]]);
  assert.deepEqual([(await look(owner, event, morgan)).body.refund, await tasks()], [{ amountCents: 4300 }, []]);
});

test('somebody moved to another event while the window was open: nothing is refunded, and the window is told where they are', async () => {
  await allowRefunds();
  const event = await addEvent();
  const clinic = await addEvent({ name: 'Clinic' });
  await payOnline(event, [MEMBER], 5150);
  const rid = await spotOf(event, MEMBER);
  const seen = (await look(owner, event, rid)).body;
  assert.equal((await ask(owner, 'POST', `/v1/events/registrations/${rid}/move`, { targetEventId: clinic.id })).status, 200);
  const no = await refund(owner, seen, { eventId: event.id });
  assert.deepEqual([no.status, no.body.error.code, refundsSent().length], [409, 'moved', 0]);
  assert.match(no.body.error.message, /^Riley Sample was moved to Clinic while this was open\. Nothing was refunded\.$/);
  for (const res of [await look(owner, event, rid), await takeOff(owner, event, rid)]) {
    assert.deepEqual([res.status, res.body.error.code, res.body.movedTo], [409, 'moved', { eventId: clinic.id, eventName: 'Clinic' }]);
    assert.match(res.body.error.message, /Riley Sample was moved to Clinic and is signed up there/);
  }
  assert.deepEqual([await statusOf(rid), await seats(clinic)], ['registered', 1]);
  assert.equal((await refund(owner, seen, { eventId: clinic.id })).status, 201);
  assert.equal((await takeOff(owner, clinic, rid)).body.refunded, true);
});

test('a refund with no answer that did not go through: somebody already off the event is not forgotten', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER, SIBLING], 10300);
  const [riley, morgan] = [await spotOf(event, MEMBER), await spotOf(event, SIBLING)];
  const answerNo = async (rid: string) => {
    const key = newKey();
    gateway.answer = 'drop';
    await refund(owner, (await look(owner, event, rid)).body, { idempotencyKey: key });
    gateway.answer = 'approve';
    if (rid === riley) assert.equal((await takeOff(owner, event, rid)).body.told, false);
    await pool.query(`update billing_gateway_claims set created_at = now() - interval '20 minutes', updated_at = now() - interval '20 minutes'`);
    const said = await ask(owner, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent('refund:' + key)}`, { outcome: 'not_charged' });
    assert.equal(said.body.settled, true, JSON.stringify(said.body));
  };
  await answerNo(riley);
  const [task, ...more] = await tasks();
  assert.equal(more.length, 0);
  assert.equal(task.title, 'Refund someone who was taken off an event');
  assert.match(task.body, /^Riley Sample was taken off Winter Camp\. A refund of \$51\.50 to Visa ending 1111 was asked for and did not go through, so nothing went back\./);
  // Somebody who is still on the roster is not in the way of anybody's memory: no note.
  await answerNo(morgan);
  assert.equal((await tasks()).length, 1);
});

test('somebody else takes them off while the refund is being sent, and then the card network says no', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER], 5150);
  const rid = await spotOf(event, MEMBER);
  const seen = (await look(owner, event, rid)).body;
  const real = globalThis.fetch;
  gateway.answer = 'decline';
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(init?.body).includes('refundTransaction')) assert.deepEqual([(await takeOff(manager, event, rid)).body.waiting, (await tasks()).length], [true, 0]);
    return real(url, init);
  }) as typeof fetch;
  try { assert.equal((await refund(owner, seen)).body.error.code, 'refund_refused'); } finally { globalThis.fetch = real; }
  assert.deepEqual((await tasks()).map(task => task.title), ['Refund someone who was taken off an event']);
});

/** What the refund window in Transactions sends: no sign-up, and what it said could go back. */
const fromTransactions = (who: string, row: any, amountCents: number, over: Record<string, unknown> = {}) => ask(who, 'POST', `/v1/billing/payments/${row.paymentRef}/refund`, {
  amountCents, reason: 'Note in Billing', confirm: true, idempotencyKey: newKey(), wentBackCents: row.amountCents - row.refundableCents, ...over,
});
const rowOf = async (who: string, paymentRef: string) => (await ask(who, 'GET', '/v1/billing/transactions?limit=50')).body.transactions.find((row: any) => row.paymentRef === paymentRef);
/** Hours went by, so an answer that did not come is on Charges to check. */
const later = () => pool.query(`update billing_gateway_claims set created_at = now() - interval '20 minutes', updated_at = now() - interval '20 minutes'`);
const answerCheck = async (who: string, key: string, body: Record<string, unknown>) => {
  const said = await ask(who, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent(key)}`, body);
  assert.equal(said.body.settled, true, JSON.stringify(said.body));
  return said.body;
};

test('the note to refund somebody closes when their money has gone back, and a second person cannot take it off the brother or sister', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER, SIBLING], 10300, false);
  const [riley, morgan] = [await spotOf(event, MEMBER), await spotOf(event, SIBLING)];
  const seen = (await look(owner, event, riley)).body;
  assert.equal((await refund(owner, seen)).body.error.code, 'not_settled');
  await takeOff(owner, event, riley, { refundOwed: true });
  assert.equal((await tasks()).length, 1);
  for (const txn of gateway.transactions.values()) txn.status = 'settledSuccessfully';
  // Two people have the payment open.
  const mine = await rowOf(owner, seen.payment.paymentRef);
  const other = await rowOf(manager, seen.payment.paymentRef);
  assert.deepEqual([mine.refundableCents, mine.wentBackFor], [10300, []]);
  assert.equal((await fromTransactions(owner, mine, 5150)).status, 201);
  assert.deepEqual(await tasks(), [], 'nobody is asked to do it again');
  const second = await fromTransactions(manager, other, 5150);
  assert.deepEqual([second.status, second.body.error.code], [409, 'changed'], JSON.stringify(second.body));
  assert.match(second.body.error.message, /\$51\.50 went back meanwhile\. Look again\. Nothing was sent/);
  assert.equal(refundsSent().length, 1);
  // Opened again, it says whose money went back.
  assert.deepEqual((await rowOf(manager, seen.payment.paymentRef)).wentBackFor, ['$51.50 for Winter Camp, Riley Sample']);
  assert.deepEqual((await look(owner, event, morgan)).body.refund, { amountCents: 5150 });
  // The same request again is still answered from what was saved.
  const key = newKey();
  const now = await rowOf(owner, seen.payment.paymentRef);
  assert.equal((await fromTransactions(owner, now, 100, { idempotencyKey: key })).status, 201);
  assert.deepEqual([(await fromTransactions(owner, now, 100, { idempotencyKey: key })).body.duplicate, refundsSent().length], [true, 2]);
});

test('the note says how much is left after a part went back, and closes with the rest, cash too', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER], 5150);
  const rid = await spotOf(event, MEMBER);
  const ref = (await look(owner, event, rid)).body.payment.paymentRef;
  assert.equal((await takeOff(desk, event, rid)).body.told, true);
  assert.equal((await fromTransactions(owner, await rowOf(owner, ref), 2000)).status, 201);
  const [task, ...more] = await tasks();
  assert.equal(more.length, 0);
  assert.match(task.body, /^Riley Sample was taken off Winter Camp\. \$20\.00 of the \$51\.50 paid went back, and \$31\.50 is still at the school\./);
  assert.equal((await fromTransactions(owner, await rowOf(owner, ref), 3150)).status, 201);
  assert.deepEqual(await tasks(), []);

  const cash = await addEvent({ name: 'Clinic' });
  const paid = await payAtDesk(cash, 'cash');
  const cashRef = (await look(owner, cash, paid)).body.payment.paymentRef;
  assert.equal((await takeOff(manager, cash, paid)).body.told, true);
  assert.equal((await fromTransactions(owner, await rowOf(owner, cashRef), 5000)).status, 201);
  assert.deepEqual(await tasks(), []);
});

test('a refund sent from Transactions that did not go through: whoever is off the event gets a note, and the person who answers is told', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER, SIBLING, THIRD], 15450);
  const [riley, morgan] = [await spotOf(event, MEMBER), await spotOf(event, SIBLING)];
  const ref = (await look(owner, event, riley)).body.payment.paymentRef;
  const key = newKey();
  gateway.answer = 'hold';
  assert.equal((await fromTransactions(owner, await rowOf(owner, ref), 15450, { idempotencyKey: key })).body.error.code, 'refund_unconfirmed');
  gateway.answer = 'approve';
  const off = (await takeOff(desk, event, morgan)).body;
  assert.deepEqual([off.waiting, off.told, (await tasks()).length], [true, false, 0]);
  for (const txn of gateway.transactions.values()) if (txn.status === 'FDSPendingReview') txn.status = 'declined';
  await later();
  const said = await answerCheck(owner, `refund:${key}`, { outcome: 'not_charged' });
  assert.deepEqual(said.offEvent, ['Morgan Sample']);
  const [task, ...more] = await tasks();
  assert.equal(more.length, 0);
  assert.equal(task.title, 'Refund someone who was taken off an event');
  assert.match(task.body, /^Morgan Sample was taken off Winter Camp\. A refund of \$154\.50 to Visa ending 1111 was asked for and did not go through, so nothing went back\. \$51\.50 of it was for Morgan Sample\./);
  assert.equal(task.payment_ref, ref);
  // Refused again: still one note. Then it works, and the note is gone.
  gateway.answer = 'decline';
  assert.equal((await fromTransactions(owner, await rowOf(owner, ref), 5150)).body.error.code, 'refund_refused');
  gateway.answer = 'approve';
  assert.equal((await tasks()).length, 1);
  assert.equal((await fromTransactions(owner, await rowOf(owner, ref), 5150)).status, 201);
  assert.deepEqual([await tasks(), (await look(owner, event, riley)).body.payment.leftCents], [[], 5150]);
});

test('a card charged at the desk with no answer is not "paid nothing", and once it is known, somebody who is off is not forgotten', async () => {
  await allowRefunds();
  await saveCard(FAMILY, 'waunakee', '001');
  const method = (await pool.query(`select id from payment_profiles where family_id = $1`, [FAMILY])).rows[0].id;
  for (const answer of ['charged', 'not_charged'] as const) {
    const event = await addEvent();
    const rid = (await ask(desk, 'POST', `/v1/events/${event.id}/register`, { memberId: MEMBER })).body.registrationId as string;
    const key = newKey();
    gateway.answer = 'drop';
    const sale = await ask(owner, 'POST', '/v1/pos/charge', {
      locationId: 'waunakee', memberId: MEMBER, paymentMethodId: method, idempotencyKey: key, due: { registrationId: rid }, expectedTotalCents: 5000,
      lineItems: [{ kind: 'misc', category: 'events', description: 'Winter Camp', amountCents: 5000, qty: 1 }],
    });
    gateway.answer = 'approve';
    assert.equal(sale.body.error?.code, 'charge_unconfirmed', JSON.stringify(sale.body));
    const seen = (await look(desk, event, rid)).body;
    assert.deepEqual([seen.ask, seen.payment, seen.refund, seen.sending], [true, null, null, false]);
    assert.match(seen.why, /^A card charge of \$50\.00 to Visa ending 1111 for this spot has no clear answer yet\. Look for pos\w+ in Authorize\.net/);
    const hidden = (await look(coach, event, rid)).body;
    assert.equal(hidden.ask, true);
    assert.deepEqual([hidden.payment, hidden.refund], [null, null]);
    assert.doesNotMatch(withoutIds(hidden), /50\.00|1111/);
    const off = (await takeOff(desk, event, rid)).body;
    assert.deepEqual([off.paid, off.told], [false, false]);
    assert.match(off.chargeNote, /has no clear answer yet/);
    await later();
    await answerCheck(owner, key, answer === 'charged' ? { outcome: 'charged', transactionId: '700000001' } : { outcome: 'not_charged' });
    const told = await tasks();
    if (answer === 'not_charged') { assert.deepEqual(told, []); continue; }
    assert.deepEqual(told.map(task => task.title), ['Paid for an event spot that was canceled']);
    assert.match(told[0].body, /^\$50\.00 was taken for Winter Camp, and the spot is canceled\. Nothing was refunded\./);
    gateway.transactions.set('700000001', { status: 'settledSuccessfully', amount: '50.00', login: 'login-waunakee' });
    assert.equal((await fromTransactions(owner, await rowOf(owner, told[0].payment_ref), 5000)).status, 201);
    assert.deepEqual(await tasks(), []);
  }
});

test('refunded from the roster and never taken off: a note says so until they are off', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER, SIBLING], 10300);
  const [riley, morgan] = [await spotOf(event, MEMBER), await spotOf(event, SIBLING)];
  // The page was left while the refund was being sent.
  assert.equal((await refund(owner, (await look(owner, event, riley)).body)).status, 201);
  const [task, ...more] = await tasks();
  assert.equal(more.length, 0);
  assert.equal(task.title, 'Refunded, and still on an event roster');
  assert.match(task.body, /^Riley Sample was refunded for Winter Camp and is still on the roster\./);
  assert.equal((await takeOff(owner, event, riley)).body.refunded, true);
  assert.deepEqual(await tasks(), []);
  // The same when a refund that was held is approved the next day, and when the family gives up the spot.
  const key = newKey();
  gateway.answer = 'hold';
  await refund(owner, (await look(owner, event, morgan)).body, { idempotencyKey: key });
  gateway.answer = 'approve';
  assert.deepEqual(await tasks(), []);
  for (const txn of gateway.transactions.values()) if (txn.status === 'FDSPendingReview') txn.status = 'refundPendingSettlement';
  await later();
  await answerCheck(owner, `refund:${key}`, { outcome: 'charged' });
  assert.match((await tasks())[0].body, /^Morgan Sample was refunded for Winter Camp and is still on the roster/);
  assert.equal((await ask(parent, 'POST', `/v1/family/event-registrations/${morgan}/cancel`, {})).status, 200);
  assert.deepEqual(await tasks(), []);
  // Money given back from Transactions to somebody who is still coming is nobody's mistake.
  const clinic = await addEvent({ name: 'Clinic' });
  await payOnline(clinic, [MEMBER], 5150);
  const ref = (await look(owner, clinic, await spotOf(clinic, MEMBER))).body.payment.paymentRef;
  assert.equal((await fromTransactions(owner, await rowOf(owner, ref), 5150)).status, 201);
  assert.deepEqual(await tasks(), []);
});

test('while a sister is being refunded the window says to wait a moment, and does not send anybody to Authorize.net', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER, SIBLING], 10300);
  const [riley, morgan] = [await spotOf(event, MEMBER), await spotOf(event, SIBLING)];
  const [his, hers] = [(await look(owner, event, riley)).body, (await look(manager, event, morgan)).body];
  const real = globalThis.fetch;
  let looked = 0;
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(init?.body).includes('refundTransaction') && !looked++) {
      const no = await refund(owner, his);
      assert.equal(no.body.error.code, 'refund_waiting');
      assert.match(no.body.error.message, /^A refund of \$51\.50 is being sent right now\. Wait a minute, then look again\. Nothing was sent\.$/);
      const now = (await look(owner, event, riley)).body;
      assert.deepEqual([now.sending, now.refund, now.tells], [true, null, true]);
      assert.match(now.why, /^A refund for somebody else on this payment is being sent right now\./);
      assert.doesNotMatch(now.why, /Authorize\.net|Charges to check/);
    }
    return real(url, init);
  }) as typeof fetch;
  try { assert.equal((await refund(manager, hers)).status, 201); } finally { globalThis.fetch = real; }
  assert.equal(looked, 1);
  const then = (await look(owner, event, riley)).body;
  assert.deepEqual([then.sending, then.refund], [false, { amountCents: 5150 }]);
});

test('Authorize.net has a refund after all that was marked as not sent: the note to refund it closes, and opens again if it is declined there', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER], 5150);
  const rid = await spotOf(event, MEMBER);
  const key = newKey();
  gateway.answer = 'drop';
  await refund(owner, (await look(owner, event, rid)).body, { idempotencyKey: key });
  gateway.answer = 'approve';
  await takeOff(owner, event, rid);
  await later();
  await answerCheck(owner, `refund:${key}`, { outcome: 'not_charged' });
  assert.equal((await tasks())[0].title, 'Refund someone who was taken off an event');
  const claim = (await pool.query(`select idempotency_key, kind, invoice_number, detail from billing_gateway_claims where idempotency_key = $1`, [`refund:${key}`])).rows[0];
  await withTx(pool as any, client => takeFoundRefund(client, claim, { transactionId: '700000009', on: TODAY, held: true }));
  assert.deepEqual((await tasks()).map(task => task.title), ['A refund marked as not sent is in Authorize.net']);
  const notice = { notificationId: 'n-held-1', eventType: 'net.authorize.payment.fraud.declined', payload: { id: '700000009', entityName: 'transaction' }, transId: '700000009' };
  assert.equal(await withTx(pool as any, client => reconcileWebhookEvent(client, notice, TODAY)), 'staff_note');
  const task = (await tasks()).find(row => row.title === 'Refund someone who was taken off an event')!;
  assert.match(task.body, /\(transaction 700000009\) was held for review in Authorize\.net and then declined or canceled, so nothing went back/);
  assert.equal((await tasks()).length, 2, 'one note for him, and not a second one that never closes');
});

test('taken off in the same moment the refund is saved: no note is left that says they are still on the roster', async () => {
  await allowRefunds();
  const event = await addEvent();
  await payOnline(event, [MEMBER], 5150);
  const rid = await spotOf(event, MEMBER);
  const ref = (await look(owner, event, rid)).body.payment.paymentRef;
  let off: Promise<{ status: number; body: any }> | null = null;
  // The refund holds the payment, reads the roster, and writes the note while the other press waits for it.
  await withTx(pool as any, async client => {
    await lockPayment(client, ref);
    off = takeOff(manager, event, rid);
    await new Promise(resolve => setTimeout(resolve, 300));
    await client.query(`insert into billing_staff_tasks (idempotency_key, location_id, invoice_number, title, body) values ($1, 'waunakee', '', 'Refunded, and still on an event roster', 'x')`, [`event-refunded-on-roster:${rid}`]);
  });
  assert.equal((await off!).status, 200);
  assert.deepEqual((await tasks()).filter(task => /still on/.test(task.title)), []);
});
