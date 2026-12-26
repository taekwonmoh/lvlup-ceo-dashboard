/**
 * Taking somebody off an event, and giving their money back: what the window is told, one refund
 * for one press, only that person's part, and what is left when a step fails. A real test
 * database and a pretend Authorize.net; no network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  allowRefunds, call, clearMoney, closeDesk, coach, desk, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, pool, TODAY,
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
const tasks = async () => (await pool.query(`select title, body, location_id, payment_ref from billing_staff_tasks order by created_at`)).rows;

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
    if (!sees) assert.doesNotMatch(JSON.stringify(seen), /5150|51\.50|1111/);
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
