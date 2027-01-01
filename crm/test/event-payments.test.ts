/**
 * Paying online for an event: one charge per press of Pay, the last spot sold once, and
 * nothing said to be paid or booked until it is. A pretend Authorize.net; no network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reconcileWebhookEvent } from '../src/authnet-webhook.ts';
import { finishEventOrders, holdEventSeats, settleEventOrder } from '../src/event-orders.ts';
import { recordBounce } from './receipt-help.ts';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { checkReturnsForSchools } from '../src/payment-returns.ts';
import { withTx } from '../src/query.ts';
import {
  allowRefunds, call as rawCall, clearMoney, closeDesk, coach, desk, ENV, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, pool, saveCard, TODAY,
  VERONA_FAMILY, VERONA_MEMBER,
} from './money-desk.ts';

const FLAGS = { EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', CARD_ON_FILE_ENABLED: '1' };
const SIBLING = '00000000-0000-4000-8000-0000000000c3';
const OTHER_FAMILY = '00000000-0000-4000-8000-0000000000a9';
const OTHER_MEMBER = '00000000-0000-4000-8000-0000000000c9';
const otherParent = login({ role: 'guardian', email: 'other@example.test', locationIds: [], familyIds: [OTHER_FAMILY], platformRole: 'family' });
const token = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'eyJ0b2tlbiI6Im9uY2UifQ==' };
const inDays = (days: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);

const call: typeof rawCall = (who, method, path, body, opts = {}) => rawCall(who, method, path, body, { ...opts, env: { ...FLAGS, ...opts.env } });
/** An error comes back thrown from the dispatcher; the Worker turns it into its status and code. */
async function ask(who: string, method: string, path: string, body?: unknown, env?: Record<string, string>): Promise<{ status: number; body: any }> {
  try { return await call(who, method, path, body, { env }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}

let n = 0;
const newKey = () => `press-of-pay-${String(++n).padStart(6, '0')}`;

async function addEvent(over: Record<string, unknown> = {}): Promise<{ id: string; slug: string }> {
  const row: Record<string, unknown> = {
    slug: `spring-camp-${++n}`, name: 'Spring Camp', brand: 'lvlup', location_id: 'waunakee', event_type: 'camp', starts_on: inDays(20),
    capacity: 10, registered: 0, price_cents: 5000, member_price_cents: 5000, non_member_price_cents: 6500, published: true, ...over,
  };
  const keys = Object.keys(row);
  const saved = await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id, slug`, Object.values(row));
  return saved.rows[0];
}
const turnOn = (...schools: string[]) => Promise.all(schools.map(school => pool.query(
  `insert into event_payment_settings (location_id, take_payment_online) values ($1, true) on conflict (location_id) do update set take_payment_online = true`, [school])));
const registered = async (eventId: string) => Number((await pool.query(`select registered from events where id = $1`, [eventId])).rows[0].registered);
const roster = async (eventId: string) => (await pool.query(`select * from event_registrations where event_id = $1 order by status, id`, [eventId])).rows;
const order = async (key: string) => (await pool.query(`select * from event_orders where claim_key = $1`, [`event:${key}`])).rows[0];
const ledger = async () => (await pool.query(`select * from manual_payments order by recorded_at, line_no`)).rows;

const quote = (who: string, event: { id: string }, body: Record<string, unknown> = {}) =>
  ask(who, 'POST', '/v1/family/event-checkout/quote', { eventId: event.id, memberIds: [MEMBER], ...body });
const pay = (who: string, event: { id: string }, body: Record<string, unknown> = {}, env?: Record<string, string>) =>
  ask(who, 'POST', '/v1/family/event-checkout/pay', { eventId: event.id, memberIds: [MEMBER], key: newKey(), ...body }, env);
const guest = { name: 'Kim Sample', email: 'kim@example.test', phone: '608-555-0100', child: 'Casey Sample', age: 9, opaqueData: token };
const guestPay = (event: { slug: string }, body: Record<string, unknown> = {}, env?: Record<string, string>) =>
  ask('', 'POST', `/v1/public/events/${event.slug}/pay`, { ...guest, key: newKey(), ...body }, env);

before(async () => {
  await openDesk('crm_event_payments');
  await pool.query(`insert into families (id) values ($1)`, [OTHER_FAMILY]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, status) values
       ($1, $2, 'waunakee', 'Morgan', 'Sample', 'active'), ($3, $4, 'waunakee', 'Quinn', 'Second', 'active')`, [SIBLING, FAMILY, OTHER_MEMBER, OTHER_FAMILY]);
  const guardian = await pool.query(`insert into guardians (email, first_name, last_name) values ('other@example.test', 'Lee', 'Second') returning id`);
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [OTHER_FAMILY, guardian.rows[0].id]);
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-')`);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['event_registrations', 'discount_redemptions', 'event_orders', 'event_price_tiers', 'events', 'leads', 'payment_profile_links',
    'payment_profiles', 'public_rate_events', 'event_payment_settings', 'discount_definitions']) await pool.query(`delete from ${table}`);
  await pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 300, card_fee_fixed_cents = 0, ach_fee_bps = 100, ach_fee_cents = 0`);
});

test('the migration runs twice and every school starts off', async () => {
  const sql = readFileSync(new URL('../migrations/182_event_online_payment.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  await pool.query(sql);
  assert.equal((await pool.query(`select 1 from event_payment_settings where take_payment_online`)).rowCount, 0);
});

test('three identical payments for an event at once: one charge and one receipt, for a family and for a guest', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  gateway.mailMs = 80;
  for (const press of [
    (key: string) => pay(parent, event, { methodId: card, expectedTotalCents: 5150, key }),
    (key: string) => guestPay(event, { expectedTotalCents: 6695, key }),
  ]) {
    gateway.sent.length = gateway.emails.length = 0;
    const key = newKey();
    const answers = await Promise.all([1, 2, 3].map(() => press(key)));
    assert.ok(answers.some(res => res.body.status === 'paid'), JSON.stringify(answers.map(res => res.body)));
    await press(key);
    assert.deepEqual([gateway.moneySent().length, gateway.emails.length], [1, 1]);
  }
});

test('an online receipt that did not go out is sent by the morning job, once, or staff get one task', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const family = () => pay(parent, event, { methodId: card, expectedTotalCents: 5150 });
  const someone = () => guestPay(event, { expectedTotalCents: 6695 });
  const tasks = async () => (await pool.query(`select body from billing_staff_tasks where title = 'A receipt could not be emailed'`)).rows;
  // The real job, on one morning and the next.
  const morning = async () => {
    await pool.query(`update manual_payments set recorded_at = recorded_at - interval '20 minutes'`);
    await pool.query(`update billing_gateway_claims set created_at = created_at - interval '20 minutes'`);
    for (const _ of [1, 2]) { await pool.query('delete from job_runs'); await runDailyJobs(pool as any, ENV as any); }
  };
  for (const [press, to] of [[family, 'parent@example.test'], [someone, 'kim@example.test']] as const) {
    for (const trouble of ['busy', 'down', 'lost'] as const) {
      gateway.emails.length = gateway.mailKeys.length = 0;
      gateway.mail = trouble === 'lost' ? ['lost', 'down', 'down'] : [trouble, trouble, trouble];
      assert.equal((await press()).body.status, 'paid');
      assert.equal(gateway.emails.length, trouble === 'lost' ? 1 : 0);
      await morning();
      assert.deepEqual([gateway.emails.map(mail => mail.to), (await tasks()).length], [[to], 0], `${to} ${trouble}`);
      assert.equal((await ledger()).at(-1).receipt_status, 'sent');
      await pool.query('delete from event_registrations');
    }
  }
  // It fails in the morning too, or the address does not work: one task, and no email.
  gateway.emails.length = 0;
  gateway.mail = Array(9).fill('busy');
  assert.equal((await family()).body.status, 'paid');
  await morning();
  assert.deepEqual([gateway.emails.length, (await tasks()).length], [0, 1]);
  await pool.query('delete from event_registrations');
  await pool.query('delete from billing_staff_tasks');
  gateway.mail = [];
  await recordBounce(pool as any, 'parent@example.test');
  try {
    assert.equal((await family()).body.status, 'paid');
    await morning();
    assert.equal(gateway.emails.length, 0);
    assert.match((await tasks()).map(row => row.body).join('|'), /^\$51\.50 on [^|]*The email on file does not work\. Ask the family for an email that works\. Then find the payment in Billing, Transactions, press Email receipt, and type the new email\.$/);
  } finally {
    await pool.query('delete from message_suppressions');
  }
});

test('with the switch off a paid event still says to call, on every path, and nothing is saved', async () => {
  const event = await addEvent();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  for (const res of [
    await quote(parent, event),
    await pay(parent, event, { methodId: card, expectedTotalCents: 5150 }),
    await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: event.id, memberIds: [MEMBER] }),
    await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: event.id, memberIds: [MEMBER], waitlist: true }),
    await guestPay(event, { expectedTotalCents: 6695 }),
    await ask('', 'POST', `/v1/public/events/${event.slug}/pay-quote`, {}),
    await ask('', 'POST', `/v1/public/events/${event.slug}/book`, guest),
  ]) {
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'call_school');
  }
  const view = (await ask('', 'GET', `/v1/public/events/${event.slug}`)).body.event;
  assert.equal(view.payment.online, false);
  assert.equal((await ask('', 'GET', `/v1/public/events/${event.slug}/pay-config`)).body.ready, false);
  assert.equal((await ask(parent, 'GET', '/v1/family/events')).body.events[0].payOnline, false);
  assert.deepEqual([(await roster(event.id)).length, gateway.sent.length, await registered(event.id)], [0, 0, 0]);
});

test('a parent pays for two students with a saved card: one charge, a receipt, the roster, the ledger, and revenue', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const listed = (await ask(parent, 'GET', '/v1/family/events')).body.events[0];
  assert.deepEqual([listed.payOnline, listed.memberPriceCents], [true, 5000]);

  const seen = (await quote(parent, event, { memberIds: [MEMBER, SIBLING] })).body;
  assert.deepEqual(seen.quote.people.map((p: any) => [p.name, p.listCents]), [['Riley Sample', 5000], ['Morgan Sample', 5000]]);
  assert.deepEqual([seen.quote.subtotalCents, seen.quote.feeCents, seen.quote.totalCents, seen.bankQuote.totalCents], [10000, 300, 10300, 10100]);
  assert.deepEqual([seen.quote.startsOn, seen.schoolId, seen.canSaveCard, seen.spotsLeft, seen.already], [inDays(20), 'waunakee', true, 10, []]);
  assert.deepEqual(seen.methods, [{ id: card, label: 'Visa ending 1111', methodType: 'card', isDefault: true, expired: false }]);
  assert.equal(gateway.moneySent().length, 0, 'looking at the price charges nothing');

  const key = newKey();
  const res = await pay(parent, event, { memberIds: [MEMBER, SIBLING], methodId: card, expectedTotalCents: 10300, key });
  assert.equal(res.status, 200);
  assert.deepEqual([res.body.status, res.body.charged, res.body.receipt.totalCents, res.body.receipt.feeCents, res.body.receipt.methodLabel], ['paid', true, 10300, 300, 'Visa ending 1111']);
  assert.deepEqual(gateway.moneySent().map((txn: any) => [txn.transactionType, txn.amount]), [['authCaptureTransaction', '103.00']]);
  assert.equal(gateway.sent.at(-1)!.login, 'login-waunakee');

  assert.deepEqual((await roster(event.id)).map(row => [row.status, row.payment_status, row.amount_paid_cents]), [['registered', 'paid', 5150], ['registered', 'paid', 5150]]);
  assert.equal(await registered(event.id), 2);
  const rows = await ledger();
  assert.deepEqual(rows.map(row => [row.kind, row.source, row.amount_cents, row.tax_cents, row.fee_cents, row.last4, row.description]), [
    ['events', 'event', 5000, 0, 150, '1111', 'Spring Camp, Riley Sample'], ['events', 'event', 5000, 0, 150, '1111', 'Spring Camp, Morgan Sample']]);

  const staff = (await ask(desk, 'GET', `/v1/events/${event.id}/roster`)).body;
  assert.deepEqual(staff.active.map((a: any) => [a.payment.amountCents, a.payment.methodLabel, a.payment.refundedCents]), [[5150, 'Visa ending 1111', 0], [5150, 'Visa ending 1111', 0]]);
  const history = (await ask(owner, 'GET', `/v1/billing/transactions?memberId=${MEMBER}`)).body;
  assert.match(JSON.stringify(history), /Spring Camp/);
  const bills = (await ask(parent, 'GET', '/v1/me/billing')).body.items.filter((item: any) => /Spring Camp/.test(JSON.stringify(item)));
  assert.deepEqual(bills.map((item: any) => [item.amountCents, item.status]), [[10300, 'paid']], 'the family sees one payment in their history');
  const mine = (await ask(parent, 'GET', '/v1/family/reservations')).body.upcoming.events;
  assert.deepEqual(mine.map((row: any) => [row.title, row.paid.amountCents, row.paid.methodLabel, row.canCancel]), [
    ['Spring Camp', 5150, 'Visa ending 1111', true], ['Spring Camp', 5150, 'Visa ending 1111', true]]);
  assert.equal(gateway.emails.length, 1, 'the sign-up and the receipt are one email');
  assert.match(String([gateway.emails[0].to].flat()[0]), /parent@example\.test/);
  assert.match(String(gateway.emails[0].text), /Riley and Morgan are signed up for Spring Camp\.[^]*\nPaid: \$103\.00 \(\$100\.00 plus a \$3\.00 card fee\), Visa ending in 1111\nReceipt number: evt/);
  assert.equal((await ask(parent, 'GET', `/v1/family/event-checkout/${key}`)).body.status, 'paid');
  assert.equal((await ask(otherParent, 'GET', `/v1/family/event-checkout/${key}`)).status, 404);
});

test('a double tap, a retry, and a second tab never charge twice', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const key = newKey();
  const body = { methodId: card, expectedTotalCents: 5150, key };
  const both = await Promise.all([pay(parent, event, body), pay(parent, event, body), pay(parent, event, body)]);
  assert.ok(both.every(res => res.status === 200 || res.status === 202), JSON.stringify(both.map(res => res.body)));
  assert.equal(gateway.moneySent().length, 1);
  const again = await pay(parent, event, { ...body, expectedTotalCents: 1 });
  assert.deepEqual([again.status, again.body.status, again.body.receipt.totalCents], [200, 'paid', 5150], 'the same press gets the first answer');

  const otherTab = await pay(parent, event, { methodId: card, expectedTotalCents: 5150 });
  assert.deepEqual([otherTab.status, otherTab.body.error.code], [409, 'already_registered']);
  assert.deepEqual([gateway.moneySent().length, (await roster(event.id)).length, await registered(event.id)], [1, 1, 1]);

  const elsewhere = await pay(parent, await addEvent(), body);
  assert.equal(elsewhere.body.error.code, 'key_in_use');
});

test('two tabs with different keys at the same moment still charge once', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const both = await Promise.all([1, 2].map(() => pay(parent, event, { methodId: card, expectedTotalCents: 5150 })));
  assert.deepEqual(both.map(res => res.status).sort(), [200, 409]);
  assert.deepEqual([gateway.moneySent().length, (await roster(event.id)).length], [1, 1]);
});

test('two families want the last spot: one pays, the other is told it is full and is not charged', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ capacity: 3, registered: 2 });
  const cards = [await saveCard(FAMILY, 'waunakee', '01'), await saveCard(OTHER_FAMILY, 'waunakee', '02')];
  const both = await Promise.all([
    pay(parent, event, { methodId: cards[0], expectedTotalCents: 5150 }),
    pay(otherParent, event, { memberIds: [OTHER_MEMBER], methodId: cards[1], expectedTotalCents: 5150 }),
    guestPay(event, { expectedTotalCents: 6695 }),
  ]);
  assert.equal(both.filter(res => res.status === 200).length, 1);
  const lost = both.filter(res => res.status === 409);
  assert.deepEqual(lost.map(res => res.body.error.code), ['event_full', 'event_full']);
  assert.match(lost[0].body.error.message, /full.*Nothing was charged/);
  assert.deepEqual([gateway.moneySent().length, await registered(event.id), (await roster(event.id)).length], [1, 3, 1]);

  const wait = await ask(otherParent, 'POST', '/v1/family/event-registrations', { eventId: event.id, memberIds: [OTHER_MEMBER], waitlist: true });
  assert.equal(wait.status, 200);
  assert.equal(gateway.moneySent().length, 1, 'the waitlist never charges');
  const small = await addEvent({ capacity: 1 });
  const two = await pay(parent, small, { memberIds: [MEMBER, SIBLING], methodId: cards[0], expectedTotalCents: 10300 });
  assert.deepEqual([two.body.error.code, await registered(small.id)], ['event_full', 0]);
  assert.match(two.body.error.message, /Only 1 spot is left, and you picked 2 people/);
  assert.equal((await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: small.id, memberIds: [MEMBER], waitlist: true })).body.error.code, 'spots_open');
});

test('a count written over by the GymDesk refresh cannot sell a spot twice', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ capacity: 1 });
  const cards = [await saveCard(FAMILY, 'waunakee', '01'), await saveCard(OTHER_FAMILY, 'waunakee', '02')];
  gateway.answer = 'drop';
  assert.equal((await pay(parent, event, { methodId: cards[0], expectedTotalCents: 5150 })).status, 202);
  await pool.query(`update events set registered = 0 where id = $1`, [event.id]);
  gateway.answer = 'approve';
  assert.equal((await pay(otherParent, event, { memberIds: [OTHER_MEMBER], methodId: cards[1], expectedTotalCents: 5150 })).body.error.code, 'event_full');
});

test('a declined card books nothing, gives the spot back, says why, and another card works', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ capacity: 1 });
  const card = await saveCard(FAMILY, 'waunakee', '01');
  gateway.answer = 'decline';
  const key = newKey();
  const res = await pay(parent, event, { methodId: card, expectedTotalCents: 5150, key });
  assert.deepEqual([res.status, res.body.status, res.body.charged, res.body.error.code], [402, 'declined', false, 'charge_declined']);
  assert.match(res.body.error.message, /Visa ending 1111 was not charged\. The bank said no to this payment\. Nothing was booked/);
  assert.deepEqual([(await roster(event.id)).length, await registered(event.id), (await ledger()).length], [0, 0, 0]);
  gateway.answer = 'approve';
  assert.equal((await pay(parent, event, { methodId: card, expectedTotalCents: 5150, key })).status, 402, 'the same press stays declined');
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await pay(parent, event, { opaqueData: token, expectedTotalCents: 5150 })).status, 200);
  assert.equal(await registered(event.id), 1);
});

test('no answer is being checked: the spot is held, nothing is charged again, and staff settle it as charged', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ capacity: 1 });
  const card = await saveCard(FAMILY, 'waunakee', '01');
  gateway.answer = 'drop';
  const key = newKey();
  const res = await pay(parent, event, { methodId: card, expectedTotalCents: 5150, key });
  assert.deepEqual([res.status, res.body.status, res.body.charged], [202, 'checking', false]);
  assert.match(res.body.message, /being checked\. Do not pay again/);
  gateway.answer = 'approve';
  assert.equal((await pay(parent, event, { methodId: card, expectedTotalCents: 5150, key })).body.status, 'checking');
  assert.equal((await pay(parent, event, { methodId: card, expectedTotalCents: 5150 })).body.error.code, 'payment_being_checked');
  assert.equal(gateway.moneySent().length, 1);
  assert.deepEqual((await quote(parent, event)).body.already, [{ memberId: MEMBER, status: 'checking' }]);
  const held = (await ask(desk, 'GET', `/v1/events/${event.id}/roster`)).body;
  assert.deepEqual([held.active.length, held.checking[0].names, held.checking[0].totalCents], [0, ['Riley Sample'], 5150]);
  assert.deepEqual((await ask(parent, 'GET', '/v1/family/reservations')).body.upcoming.events, []);

  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '1 hour'`);
  await finishEventOrders(pool as any);
  assert.equal((await order(key)).status, 'checking', 'the daily job never guesses');
  const listed = (await ask(manager, 'GET', '/v1/billing/charges-to-check')).body.charges;
  assert.deepEqual([listed.length, listed[0].amountCents, listed[0].description], [1, 5150, 'Spring Camp, Riley Sample']);
  const settled = await ask(manager, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent(listed[0].key)}`, { outcome: 'charged', transactionId: '40099990001' });
  assert.equal(settled.status, 200);
  assert.equal((await ask(parent, 'GET', `/v1/family/event-checkout/${key}`)).body.status, 'paid');
  assert.deepEqual((await roster(event.id)).map(row => [row.status, row.amount_paid_cents]), [['registered', 5150]]);
  assert.deepEqual([await registered(event.id), (await ledger()).length], [1, 1]);
});

test('the register does not take money for a spot whose online payment is still being checked', async () => {
  await turnOn('waunakee');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const cash = async (event: { id: string }, body: Record<string, unknown>, memberId?: string) => {
    const spot = (await ask(desk, 'POST', `/v1/events/${event.id}/register`, body)).body.registrationId;
    return ask(owner, 'POST', '/v1/pos/manual-payment', {
      method: 'cash', memberId, locationId: 'waunakee', register: true, saleKey: newKey(), expectedTotalCents: 5000, due: { registrationId: spot },
      lineItems: [{ kind: 'misc', category: 'events', description: 'Spring Camp', amountCents: 5000, qty: 1 }],
    });
  };
  gateway.answer = 'drop';
  const event = await addEvent();
  assert.equal((await pay(parent, event, { methodId: card, expectedTotalCents: 5150 })).body.status, 'checking');
  // A guest pays on the event link, and the desk adds them by name alone.
  assert.equal((await guestPay(event, { expectedTotalCents: 6695 })).body.status, 'checking');
  const tries = [await cash(event, { memberId: MEMBER }, MEMBER), await cash(event, { guest: { name: 'Casey Sample' } })];
  assert.deepEqual(tries.map(res => [res.status, res.body.error?.code]), [[409, 'charge_unanswered'], [409, 'charge_unanswered']]);
  assert.match(tries[0].body.error.message, /Look for \w+ in Authorize\.net/);
  assert.equal((await ledger()).length, 0);
  // Somebody else at the same event still pays.
  assert.equal((await cash(event, { memberId: SIBLING }, SIBLING)).status, 201);
});

test('"already sent" from Authorize.net may be a payment that went through: the spot is held, not called declined', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ capacity: 1 });
  const card = await saveCard(FAMILY, 'waunakee', '01');
  gateway.answer = 'duplicate';
  const key = newKey();
  const res = await pay(parent, event, { methodId: card, expectedTotalCents: 5150, key });
  assert.deepEqual([res.status, res.body.status, res.body.charged], [202, 'checking', false]);
  assert.match(res.body.message, /being checked\. Do not pay again/);
  assert.deepEqual([(await order(key)).status, await registered(event.id), (await ledger()).length], ['checking', 1, 0]);
  gateway.answer = 'approve';
  assert.equal((await pay(parent, event, { methodId: card, expectedTotalCents: 5150 })).body.error.code, 'payment_being_checked');
  assert.equal(gateway.moneySent().length, 1);
});

test('staff find an unclear payment did not go through: the spot opens again', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ capacity: 1 });
  gateway.answer = 'drop';
  const key = newKey();
  assert.equal((await guestPay(event, { expectedTotalCents: 6695, key })).status, 202);
  assert.equal(await registered(event.id), 1);
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '1 hour'`);
  await ask(manager, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent('event:' + key)}`, { outcome: 'not_charged' });
  assert.deepEqual([(await order(key)).status, await registered(event.id), (await ledger()).length], ['declined', 0, 0]);
  gateway.answer = 'approve';
  assert.equal((await guestPay(event, { expectedTotalCents: 6695 })).status, 200);
});

test('the Worker stops right after an approval: the next look, or the daily job, puts them on the roster once', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const key = newKey();
  await pay(parent, event, { methodId: card, expectedTotalCents: 5150, key });
  // Put the database back to the moment after the claim was saved as approved.
  await pool.query(`delete from event_registrations`);
  await pool.query(`update event_orders set status = 'checking', transaction_id = null`);
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '1 hour'`);
  assert.deepEqual(await finishEventOrders(pool as any), { found: 1, finished: 1 });
  assert.deepEqual(await finishEventOrders(pool as any), { found: 0, finished: 0 });
  assert.deepEqual([(await roster(event.id)).length, await registered(event.id), (await order(key)).status], [1, 1, 'paid']);
  await withTx(pool as any, client => settleEventOrder(client, `event:${key}`, { charged: true, transactionId: null }));
  await withTx(pool as any, client => settleEventOrder(client, `event:${key}`, { charged: false }));
  assert.deepEqual([(await roster(event.id)).length, await registered(event.id), (await order(key)).status], [1, 1, 'paid']);
});

test('a price, fee, or code that changed is shown again before anything is charged', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  await pool.query(`update events set member_price_cents = 6000 where id = $1`, [event.id]);
  const res = await pay(parent, event, { methodId: card, expectedTotalCents: 5150 });
  assert.deepEqual([res.status, res.body.error.code, res.body.quote.totalCents], [409, 'total_changed', 6180]);
  assert.match(res.body.error.message, /now \$61\.80\. Nothing was charged/);
  assert.equal((await pay(parent, event, { methodId: card })).body.error.code, 'total_changed', 'a missing total is not agreement');
  assert.deepEqual([gateway.sent.length, (await roster(event.id)).length], [0, 0]);
  await pool.query(`update merchant_accounts set pass_through = false where location_id = 'waunakee'`);
  assert.equal((await quote(parent, event)).body.quote.feeCents, 0, 'a school that pays the fee itself adds none');
  assert.equal((await pay(parent, event, { methodId: card, expectedTotalCents: 6000 })).status, 200);
});

test('a card saved at another school, another family’s card, and another family’s student are refused', async () => {
  await turnOn('waunakee', 'verona');
  const event = await addEvent();
  const verona = await saveCard(FAMILY, 'verona', '03');
  const theirs = await saveCard(OTHER_FAMILY, 'waunakee', '02');
  for (const methodId of [verona, theirs, 'nonsense']) {
    const res = await pay(parent, event, { methodId, expectedTotalCents: 5150 });
    assert.deepEqual([res.status, res.body.error.code], [404, 'method_not_found']);
  }
  assert.equal((await pay(parent, event, { memberIds: [OTHER_MEMBER], methodId: theirs, expectedTotalCents: 5150 })).status, 404);
  assert.equal((await pay(parent, event, { memberIds: [MEMBER, VERONA_MEMBER], methodId: theirs, expectedTotalCents: 10300 })).status, 404);
  const away = await addEvent({ location_id: 'verona' });
  assert.equal((await quote(parent, away)).body.error.code, 'wrong_school', 'an event for another school’s members');
  const student = login({ role: 'member', email: 'riley@example.test', locationIds: [], familyIds: [FAMILY], memberId: MEMBER, platformRole: 'family' });
  assert.equal((await quote(student, event)).body.error.code, 'guardian_only');
  assert.equal((await quote(desk, event)).status, 403);
  assert.deepEqual([gateway.sent.length, await registered(event.id)], [0, 0]);
});

test('each school’s event is charged at that school’s own account', async () => {
  await turnOn('goninjaW', 'waunakee');
  const event = await addEvent({ brand: 'goninja', location_id: 'goninjaW', name: 'Obstacle Race', event_type: 'other' });
  const res = await guestPay(event, { expectedTotalCents: 6695 });
  assert.equal(res.status, 200);
  assert.equal(gateway.sent.at(-1)!.login, 'login-goninja-waunakee');
  assert.deepEqual((await ledger()).map(row => [row.kind, row.location_id, row.merchant_location_id]), [['gn_events', 'goninjaW', 'goninja_waunakee']]);
  // An event at every school is paid at the student's own school.
  const everywhere = await addEvent({ location_id: null, all_schools: true });
  assert.equal((await quote(parent, everywhere)).body.schoolId, 'waunakee');
  assert.equal((await ask('', 'GET', `/v1/public/events/${everywhere.slug}`)).body.event.payment.online, false, 'a guest has no home school, so they call');
});

test('a Go Ninja camp that goninja.net sells and a private booking are never paid for on the event link, and an earlier payment can still be looked up', async () => {
  await turnOn('goninjaW', 'waunakee');
  await pool.query(`insert into gn_settings (location_id, book_weeks_on) values ('goninjaW', true) on conflict (location_id) do update set book_weeks_on = true`);
  const cases: Array<[Record<string, unknown>, Record<string, unknown>, number, string]> = [
    [{ brand: 'goninja', location_id: 'goninjaW', name: 'Obstacle Race', event_type: 'other' }, { event_type: 'camp' }, 409, 'book_on_goninja'],
    [{ name: 'Open Gym', event_type: 'party' }, { name: 'Casey Birthday Party' }, 404, 'not_found'],
  ];
  for (const [open, change, status, code] of cases) {
    const event = await addEvent(open);
    const key = newKey();
    assert.equal((await guestPay(event, { key, expectedTotalCents: 6695 })).status, 200);
    await pool.query(`update events set ${Object.keys(change)[0]} = $2 where id = $1`, [event.id, Object.values(change)[0]]);
    const sent = gateway.sent.length;
    const base = `/v1/public/events/${event.slug}`;
    for (const res of [await ask('', 'GET', base), await ask('', 'GET', `${base}/pay-config`), await ask('', 'POST', `${base}/pay-quote`, {}), await ask('', 'POST', `${base}/quote`, {}),
      await guestPay(event, { expectedTotalCents: 6695, child: 'Drew Sample' }), await ask('', 'POST', `${base}/book`, { ...guest, opaqueData: undefined, waitlist: true })]) {
      assert.deepEqual([res.status, res.body.error?.code], [status, code]);
    }
    assert.deepEqual([gateway.sent.length, await registered(event.id)], [sent, 1], 'nothing new was charged or booked');
    assert.equal((await ask('', 'GET', `${base}/orders/${key}`)).body.status, 'paid');
    assert.equal((await guestPay(event, { key, expectedTotalCents: 6695 })).body.status, 'paid', 'the same press of Pay, sent again');
    assert.equal(gateway.sent.length, sent);
  }
});

test('a guest pays on the event link: name, contact, and a card token; the school sees who paid', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ custom_fields: JSON.stringify([{ key: 'shirt', label: 'Shirt size', type: 'text', required: true }]) });
  const view = (await ask('', 'GET', `/v1/public/events/${event.slug}`)).body.event;
  assert.deepEqual([view.payment.online, view.customFields[0].label], [true, 'Shirt size']);
  assert.deepEqual((await ask('', 'GET', `/v1/public/events/${event.slug}/pay-config`)).body, {
    environment: 'sandbox', apiLoginId: 'login-waunakee', clientKey: 'public-client-key', ready: true, message: null });
  const seen = (await ask('', 'POST', `/v1/public/events/${event.slug}/pay-quote`, {})).body;
  assert.deepEqual([seen.quote.subtotalCents, seen.quote.feeCents, seen.quote.totalCents], [6500, 195, 6695]);

  assert.equal((await guestPay(event, { expectedTotalCents: 6695 })).body.error.code, 'field_required');
  const raw = await guestPay(event, { expectedTotalCents: 6695, formData: { shirt: 'M' }, cardNumber: ['4111', '1111', '1111', '1111'].join('') });
  assert.equal(raw.body.error.code, 'card_not_accepted');
  const key = newKey();
  const res = await guestPay(event, { expectedTotalCents: 6695, formData: { shirt: 'M' }, key });
  assert.deepEqual([res.status, res.body.status, res.body.receipt.methodLabel, res.body.receipt.people[0].name], [200, 'paid', 'Visa ending 1111', 'Casey Sample']);
  const sent = gateway.moneySent()[0] as any;
  assert.deepEqual(sent.payment, { opaqueData: token });
  assert.equal(sent.profile, undefined);
  assert.equal(sent.customer, undefined, 'no email address goes to Authorize.net, so it sends none');

  const lead = (await pool.query(`select * from leads`)).rows;
  assert.deepEqual(lead.map(row => [row.guardian_name, row.child_name, row.email, row.location_id]), [['Kim Sample', 'Casey Sample', 'kim@example.test', 'waunakee']]);
  const on = (await ask(desk, 'GET', `/v1/events/${event.id}/roster`)).body.active[0];
  assert.deepEqual([on.name, on.payment.amountCents, on.payment.paidBy, on.payment.answers], [
    'Casey Sample', 6695, 'Kim Sample, kim@example.test, 6085550100', [{ label: 'Shirt size', value: 'M' }]]);
  const found = await ask(owner, 'GET', `/v1/billing/transactions?q=${encodeURIComponent('Kim Sample')}`);
  assert.match(JSON.stringify(found.body), /Paid online by Kim Sample/);
  assert.doesNotMatch(JSON.stringify((await pool.query(`select detail from billing_gateway_claims`)).rows), /eyJ0b2tlbiI6/, 'the token is not kept');
  assert.deepEqual(gateway.emails.map(mail => String([mail.to].flat()[0])), ['kim@example.test'], 'a guest gets a receipt at the email they paid with');

  assert.equal((await guestPay(event, { expectedTotalCents: 6695, formData: { shirt: 'M' } })).body.error.code, 'already_registered');
  assert.equal((await ask('', 'GET', `/v1/public/events/${event.slug}/orders/${key}`)).body.status, 'paid');
  assert.equal((await ask('', 'GET', `/v1/public/events/${(await addEvent()).slug}/orders/${key}`)).status, 404);
  assert.equal((await guestPay(event, { expectedTotalCents: 6695, formData: { shirt: 'M' }, key, email: 'someone@example.test' })).body.error.code, 'key_in_use');
});

test('trying card after card on the event link is stopped, one school at a time', async () => {
  await turnOn('waunakee', 'verona');
  const event = await addEvent({ capacity: null });
  gateway.answer = 'decline';
  const tries = [];
  for (let i = 0; i < 6; i++) tries.push((await guestPay(event, { expectedTotalCents: 6695 })).status);
  assert.deepEqual(tries, [402, 402, 402, 402, 402, 429]);
  for (let i = 0; i < 5; i++) await guestPay(event, { expectedTotalCents: 6695, email: `kim${i}@example.test` });
  const stopped = await guestPay(event, { expectedTotalCents: 6695, email: 'new@example.test' });
  assert.deepEqual([stopped.status, gateway.moneySent().length], [429, 10]);
  assert.match(stopped.body.error.message, /Nothing was charged/);
  assert.equal((await guestPay(await addEvent({ location_id: 'verona' }), { expectedTotalCents: 6695, email: 'v@example.test' })).status, 402);
});

test('closed, past, canceled, and draft events never reach the card', async () => {
  await turnOn('waunakee');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  for (const [over, code] of [
    [{ published: false }, 'not_found'], [{ cancelled_at: new Date().toISOString() }, 'cancelled'], [{ starts_on: inDays(-2) }, 'event_over'],
  ] as const) {
    const event = await addEvent(over);
    assert.equal((await pay(parent, event, { methodId: card, expectedTotalCents: 5150 })).body.error.code, code);
    assert.equal((await guestPay(event, { expectedTotalCents: 6695 })).body.error.code, code);
  }
  const lesson = await addEvent({ name: 'Private Lesson with Pat', event_type: 'other' });
  assert.equal((await quote(parent, lesson)).body.error.code, 'call_school');
  await pool.query(`update merchant_accounts set billing_paused = true where location_id = 'waunakee'`);
  const paused = await pay(parent, await addEvent(), { methodId: card, expectedTotalCents: 5150 });
  assert.ok(paused.status >= 400);
  assert.equal(gateway.sent.length, 0);
});

test('free events work as before, with the switch on or off', async () => {
  for (const on of [false, true]) {
    if (on) await turnOn('waunakee');
    const event = await addEvent({ price_cents: 0, member_price_cents: 0, non_member_price_cents: 0 });
    const res = await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: event.id, memberIds: [MEMBER] });
    assert.deepEqual([res.status, res.body.registration.registered], [200, 1]);
    assert.equal((await ask('', 'POST', `/v1/public/events/${event.slug}/book`, guest)).status, 201);
    assert.equal(await registered(event.id), 2);
    assert.equal((await ask('', 'GET', `/v1/public/events/${event.slug}`)).body.event.payment.online, false);
  }
  const paid = await addEvent();
  assert.equal((await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: paid.id, memberIds: [MEMBER] })).body.error.code, 'pay_online');
  assert.equal((await ask('', 'POST', `/v1/public/events/${paid.slug}/book`, guest)).body.error.code, 'pay_online');
  assert.equal(await registered(paid.id), 0);
  assert.equal(gateway.sent.length, 0);
});

test('price options: chosen by name, members-only hidden from guests, and a sold-out one refused', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  const tiers = (await pool.query(
    `insert into event_price_tiers (event_id, name, amount_cents, member_only, capacity, sort, active) values
       ($1, 'Half day', 3000, false, 1, 1, true), ($1, 'Team', 1000, true, null, 2, true) returning id`, [event.id])).rows.map(row => row.id);
  assert.equal((await quote(parent, event)).body.error.code, 'choose_tier');
  assert.equal((await quote(parent, event, { tierId: tiers[1] })).body.quote.subtotalCents, 1000);
  assert.equal((await guestPay(event, { tierId: tiers[1], expectedTotalCents: 1030 })).body.error.code, 'member_tier');
  assert.equal((await guestPay(event, { tierId: tiers[0], expectedTotalCents: 3090 })).status, 200);
  assert.equal((await guestPay(event, { tierId: tiers[0], expectedTotalCents: 3090, email: 'two@example.test' })).body.error.code, 'tier_full');
  assert.equal(gateway.moneySent().length, 1);
});

test('promo codes: taken off before the fee, used up at the limit, and a full discount charges nothing', async () => {
  await turnOn('waunakee');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  await saveCard(OTHER_FAMILY, 'waunakee', '02');
  await pool.query(
    `insert into discount_definitions (code, label, value_kind, value_percent, applies_to, trigger, usage_limit_total) values
       ('HALF', 'Half off', 'percent', 50, 'event', 'code', 1), ('FREE', 'Free camp', 'percent', 100, 'event', 'code', null),
       ('SHOPONLY', 'Shop', 'percent', 10, 'retail', 'code', null)`);
  await pool.query(
    `insert into discount_definitions (code, label, value_kind, value_percent, applies_to, trigger, rule_key) values (null, 'Family rate', 'percent', 20, 'any', 'automatic_rule', 'family')`);
  const event = await addEvent();
  assert.equal((await quote(parent, event)).body.quote.discountCents, 0, 'an automatic rule is never guessed');
  const seen = (await quote(parent, event, { promoCode: 'half' })).body.quote;
  assert.deepEqual([seen.discountCents, seen.promoLabel, seen.feeCents, seen.totalCents], [2500, 'Half off', 75, 2575]);
  assert.match((await quote(parent, event, { promoCode: 'SHOPONLY' })).body.quote.promoError, /does not work/);
  assert.equal((await pay(parent, event, { promoCode: 'NOPE', methodId: card, expectedTotalCents: 5150 })).body.error.code, 'promo_invalid');
  assert.equal((await pay(parent, event, { promoCode: 'HALF', methodId: card, expectedTotalCents: 2575 })).status, 200);
  assert.equal((await pool.query(`select applied_cents from discount_redemptions where status = 'applied'`)).rows[0].applied_cents, 2500);
  assert.equal((await pay(otherParent, event, { memberIds: [OTHER_MEMBER], promoCode: 'HALF', opaqueData: token, expectedTotalCents: 2575 })).body.error.code, 'promo_invalid');

  const sent = gateway.moneySent().length;
  const free = await pay(parent, event, { memberIds: [SIBLING], promoCode: 'FREE', expectedTotalCents: 0 });
  assert.deepEqual([free.status, free.body.status, free.body.charged, free.body.receipt.totalCents], [200, 'paid', false, 0]);
  assert.equal(gateway.moneySent().length, sent);
  assert.deepEqual((await roster(event.id)).map(row => row.payment_status).sort(), ['free', 'paid']);
});

test('an event payment is refunded the usual way, from a saved card and from a card used once', async () => {
  await turnOn('waunakee');
  await allowRefunds();
  const event = await addEvent();
  const card = await saveCard(FAMILY, 'waunakee', '01');
  await pay(parent, event, { methodId: card, expectedTotalCents: 5150 });
  await guestPay(event, { expectedTotalCents: 6695 });
  for (const txn of gateway.transactions.values()) txn.status = 'settledSuccessfully';
  const payments = await ledger();
  for (const [index, cents] of [[0, 5150], [1, 6695]] as const) {
    const res = await ask(owner, 'POST', `/v1/billing/payments/${payments[index].payment_ref}/refund`, { confirm: true, amountCents: cents, reason: 'Cannot come', idempotencyKey: `refund-for-event-${index}` });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  }
  const refunds = gateway.moneySent().filter((txn: any) => txn.transactionType === 'refundTransaction') as any[];
  assert.deepEqual(refunds.map(txn => txn.amount), ['51.50', '66.95']);
  const back = (await ask(desk, 'GET', `/v1/events/${event.id}/roster`)).body.active;
  assert.deepEqual(back.map((a: any) => a.payment.refundedCents).sort(), [5150, 6695]);
  assert.equal(await registered(event.id), 2, 'a refund does not take them off the roster');
});

test('a family cancels a paid spot: it opens, nothing is refunded, and staff and the family are both told', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ capacity: 2 });
  const card = await saveCard(FAMILY, 'waunakee', '01');
  await pay(parent, event, { memberIds: [MEMBER, SIBLING], methodId: card, expectedTotalCents: 10300 });
  const spot = (await roster(event.id)).find(row => row.member_id === MEMBER)!;
  assert.equal((await ask(otherParent, 'POST', `/v1/family/event-registrations/${spot.id}/cancel`, {})).status, 404);
  const res = await ask(parent, 'POST', `/v1/family/event-registrations/${spot.id}/cancel`, {});
  assert.match(res.body.message, /\$51\.50 was paid and has not been refunded\. The school will be in touch about the money/);
  assert.equal((await ask(parent, 'POST', `/v1/family/event-registrations/${spot.id}/cancel`, {})).body.already, true);
  assert.equal(await registered(event.id), 1);
  assert.equal(gateway.moneySent().length, 1, 'no refund was sent');
  const tasks = (await ask(manager, 'GET', '/v1/billing/payment-tasks')).body.tasks;
  assert.equal(tasks.length, 1);
  assert.match(tasks[0].body, /Riley Sample canceled Spring Camp.*\$51\.50 was paid with Visa ending 1111\. Nothing was refunded/);
  assert.ok(tasks[0].paymentRef);
  // They can pay again for the spot they gave up.
  assert.equal((await pay(parent, event, { methodId: card, expectedTotalCents: 5150 })).status, 200);

  const removed = await ask(desk, 'POST', `/v1/events/${event.id}/registrations/${(await roster(event.id)).find(row => row.member_id === SIBLING)!.id}/cancel`, {});
  assert.deepEqual([removed.body.paidCents, removed.body.refunded], [5150, false]);
  const imported = (await pool.query(
    `insert into event_registrations (event_id, member_id, family_id, status, source) values ($1, $2, $3, 'registered', 'gymdesk_import') returning id`, [(await addEvent()).id, MEMBER, FAMILY])).rows[0];
  assert.equal((await ask(parent, 'POST', `/v1/family/event-registrations/${imported.id}/cancel`, {})).body.error.code, 'call_school');
  const today = await addEvent({ starts_on: TODAY, price_cents: 0, member_price_cents: 0, non_member_price_cents: 0 });
  await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: today.id, memberIds: [MEMBER] });
  assert.equal((await ask(parent, 'POST', `/v1/family/event-registrations/${(await roster(today.id))[0].id}/cancel`, {})).body.error.code, 'too_late');
});

test('a waitlisted student who pays when a spot opens moves up, and a spot staff gave meanwhile is not used twice', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ capacity: 1, registered: 1 });
  await ask(parent, 'POST', '/v1/family/event-registrations', { eventId: event.id, memberIds: [MEMBER], waitlist: true });
  await pool.query(`update events set registered = 0 where id = $1`, [event.id]);
  assert.equal((await pay(parent, event, { opaqueData: token, expectedTotalCents: 5150 })).status, 200);
  assert.deepEqual((await roster(event.id)).map(row => [row.status, row.payment_status]), [['registered', 'paid']]);

  const busy = await addEvent({ capacity: 5 });
  const draft = {
    claimKey: 'event:held-before-staff-1', eventId: busy.id, locationId: 'waunakee', merchantLocationId: 'waunakee', familyId: FAMILY, payerGuardianId: null, buyerName: null, buyerEmail: 'parent@example.test',
    buyerPhone: null, attendees: [{ memberId: MEMBER, name: 'Riley Sample', listCents: 5000, discountCents: 0, feeCents: 0, totalCents: 5000 }], tierId: null, discountId: null, formData: {},
    quote: { eventName: 'Spring Camp', startsOn: null, startTime: null, tierName: null, promoLabel: null, subtotalCents: 5000, discountCents: 0, feeCents: 0, totalCents: 5000 },
    invoiceNumber: 'evt1', methodLabel: null, last4: null,
  };
  await withTx(pool as any, client => holdEventSeats(client, draft));
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, 'registered')`, [busy.id, MEMBER, FAMILY]);
  await pool.query(`update events set registered = registered + 1 where id = $1`, [busy.id]);
  await withTx(pool as any, client => settleEventOrder(client, draft.claimKey, { charged: true, transactionId: '1' }));
  assert.deepEqual([(await roster(busy.id)).length, await registered(busy.id)], [1, 1]);
});

test('the switch is off until an owner turns it on, and needs that school’s card account', async () => {
  const read = async (school: string) => (await ask(owner, 'GET', `/v1/settings/${school}`)).body.sections.payments;
  const save = async (who: string, school: string, on: boolean) =>
    ask(who, 'PATCH', `/v1/settings/${school}/payments`, { version: (await read(school)).version, changes: { eventPayments: on } });
  assert.equal((await read('waunakee')).values.eventPayments, false);
  const leader = login({ email: 'lead@example.test', platformRole: 'school_lead', canFinance: true });
  assert.equal((await save(leader, 'waunakee', true)).status, 403);
  await pool.query(`update merchant_accounts set client_key = null where location_id = 'deforest'`);
  assert.equal((await save(owner, 'deforest', true)).body.error.code, 'no_card_account');
  assert.equal((await save(owner, 'waunakee', true)).status, 200);
  assert.equal((await read('waunakee')).values.eventPayments, true);
  assert.equal((await read('verona')).values.eventPayments, false);
  const event = await addEvent();
  assert.equal((await quote(parent, event)).status, 200);
  assert.equal((await save(owner, 'waunakee', false)).status, 200);
  assert.equal((await quote(parent, event)).body.error.code, 'call_school');
});

const addTiers = async (eventId: string, ...rows: Array<[string, number, number | null]>) => {
  const ids: string[] = [];
  for (const [index, [name, cents, capacity]] of rows.entries()) {
    ids.push((await pool.query(`insert into event_price_tiers (event_id, name, amount_cents, capacity, sort) values ($1, $2, $3, $4, $5) returning id`, [eventId, name, cents, capacity, index])).rows[0].id);
  }
  return ids;
};
const FREE = { price_cents: 0, member_price_cents: 0, non_member_price_cents: 0 };
const signUp = (event: { id: string }, body: Record<string, unknown> = {}) =>
  ask(parent, 'POST', '/v1/family/event-registrations', { eventId: event.id, memberIds: [MEMBER], ...body });
const book = (event: { slug: string }, body: Record<string, unknown> = {}) => ask('', 'POST', `/v1/public/events/${event.slug}/book`, { ...guest, opaqueData: undefined, ...body });

test('an event priced only in its options is never joined for free, with the switch on or off', async () => {
  for (const on of [false, true]) {
    if (on) await turnOn('waunakee');
    const event = await addEvent(FREE);
    const [half] = await addTiers(event.id, ['Half day', 4000, null], ['Full day', 9000, null]);
    const code = on ? 'pay_online' : 'call_school';
    for (const res of [await signUp(event), await signUp(event, { tierId: half }), await book(event), await book(event, { tierId: half })]) {
      assert.deepEqual([res.status, res.body.error?.code], [409, code]);
    }
    assert.match((await signUp(event)).body.error.message, /\$90\.00/, 'with no option named, it is held to the highest');
    assert.deepEqual([(await roster(event.id)).length, await registered(event.id)], [0, 0]);
    const listed = (await ask(parent, 'GET', '/v1/family/events')).body.events.find((row: any) => row.id === event.id);
    assert.deepEqual([listed.payOnline, listed.tiers.map((tier: any) => tier.amountCents)], [on, [4000, 9000]], 'the portal can show the prices either way');
    // Asking for the waitlist while there is room does not sign anyone up either.
    assert.equal((await signUp(event, { waitlist: true })).body.error.code, on ? 'spots_open' : 'call_school');
    assert.equal((await book(event, { waitlist: true })).body.error.code, on ? 'spots_open' : 'call_school');
    assert.equal((await roster(event.id)).length, 0);
  }
});

test('the waitlist never becomes a spot, and says what each student really has', async () => {
  await turnOn('waunakee');
  const free = await addEvent(FREE);
  const refused = await signUp(free, { waitlist: true });
  assert.equal(refused.body.error.code, 'spots_open');
  assert.doesNotMatch(refused.body.error.message, /Pay/);
  assert.equal((await book(free, { waitlist: true })).body.error.code, 'spots_open');

  const event = await addEvent({ capacity: 1 });
  await pay(parent, event, { opaqueData: token, expectedTotalCents: 5150 });
  const res = (await signUp(event, { memberIds: [MEMBER, SIBLING], waitlist: true })).body.registration;
  assert.deepEqual([res.registered, res.waitlisted, res.results.map((row: any) => row.result)], [1, 1, ['registered', 'waitlisted']]);
  assert.deepEqual((await roster(event.id)).map(row => row.status), ['registered', 'waitlisted']);
});

test('a free event keeps the usual sign-up when the school takes payment online, and a code never skips the pay page', async () => {
  await turnOn('waunakee');
  const event = await addEvent(FREE);
  assert.equal((await ask(parent, 'GET', '/v1/family/events')).body.events[0].payOnline, false);
  const adult = login({ role: 'member', email: 'adult@example.test', locationIds: ['waunakee'], familyIds: [FAMILY], memberId: MEMBER, platformRole: 'family' });
  const signed = await ask(adult, 'POST', '/v1/family/event-registrations', { eventId: event.id, memberIds: [MEMBER] });
  assert.equal(signed.body.registration?.registered, 1, JSON.stringify(signed.body));

  await pool.query(`insert into discount_definitions (code, label, value_kind, value_percent, applies_to, trigger, usage_limit_total) values ('FREEDAY', 'Free day', 'percent', 100, 'event', 'code', 1)`);
  const paid = await addEvent();
  const stopped = await quote(adult, paid);
  assert.equal(stopped.body.error.code, 'guardian_only');
  assert.match(stopped.body.error.message, /call the school to sign up and pay/);
  assert.equal((await book(paid, { promoCode: 'FREEDAY' })).body.error.code, 'pay_online');
  const limited = await addEvent();
  const [watch] = await addTiers(limited.id, ['Watch', 0, 1], ['Compete', 4000, null]);
  assert.equal((await book(limited, { tierId: watch })).body.error.code, 'pay_online', 'a free option with a limit is counted on the pay page');
  assert.equal((await signUp(limited, { tierId: watch })).body.error.code, 'pay_online');
  assert.equal((await guestPay(limited, { tierId: watch, expectedTotalCents: 0, opaqueData: undefined })).body.status, 'paid');
  assert.equal((await guestPay(limited, { tierId: watch, expectedTotalCents: 0, opaqueData: undefined, email: 'two@example.test' })).body.error.code, 'tier_full');
  assert.equal(gateway.moneySent().length, 0);
});

test('the event link sends a date a page can print, and members-only events are not for guests', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ ends_on: inDays(21), start_time: '18:30', end_time: '20:00' });
  const view = (await ask('', 'GET', `/v1/public/events/${event.slug}`)).body.event;
  assert.deepEqual([view.startsOn, view.endsOn, view.startTime, view.endTime, view.audience], [inDays(20), inDays(21), '18:30', '20:00', 'public']);
  const members = await addEvent({ audience: 'members' });
  const shown = (await ask('', 'GET', `/v1/public/events/${members.slug}`)).body.event;
  assert.deepEqual([shown.audience, shown.payment.online], ['members', false]);
  for (const res of [await guestPay(members, { expectedTotalCents: 6695 }), await ask('', 'POST', `/v1/public/events/${members.slug}/pay-quote`, {}), await book(members)]) {
    assert.deepEqual([res.status, res.body.error.code], [403, 'members_only']);
  }
  assert.equal((await pay(parent, members, { opaqueData: token, expectedTotalCents: 5150 })).status, 200, 'a signed-in family still can');
});

test('a notice from Authorize.net that the lost payment went through puts them on the roster', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ capacity: 1 });
  gateway.answer = 'drop';
  const key = newKey();
  await pay(parent, event, { opaqueData: token, expectedTotalCents: 5150, key });
  const saved = await order(key);
  const notice = {
    eventType: 'net.authorize.payment.authcapture.created', transId: '40099990077', notificationId: 'n-1',
    payload: { invoiceNumber: saved.invoice_number, authAmount: 51.5, responseCode: 1 },
  };
  const effect = await withTx(pool as any, client => reconcileWebhookEvent(client, notice as any, TODAY));
  assert.equal(effect, 'settled');
  assert.deepEqual([(await order(key)).status, (await order(key)).transaction_id], ['paid', '40099990077']);
  assert.deepEqual((await roster(event.id)).map(row => [row.status, row.amount_paid_cents]), [['registered', 5150]]);
  assert.deepEqual([await registered(event.id), (await ledger()).length], [1, 1]);
});

test('opening the roster finishes a payment whose answer is already saved', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  const key = newKey();
  await pay(parent, event, { opaqueData: token, expectedTotalCents: 5150, key });
  await pool.query(`delete from event_registrations`);
  await pool.query(`update event_orders set status = 'checking'`);
  const body = (await ask(desk, 'GET', `/v1/events/${event.id}/roster`)).body;
  assert.deepEqual([body.active.map((row: any) => row.name), body.checking], [['Riley Sample'], []]);
});

test('the family sees a payment that is being checked, apart from their sign-ups', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  gateway.answer = 'drop';
  await pay(parent, event, { opaqueData: token, expectedTotalCents: 5150 });
  const upcoming = (await ask(parent, 'GET', '/v1/family/reservations')).body.upcoming;
  assert.deepEqual(upcoming.events, []);
  assert.deepEqual(upcoming.checking.map((row: any) => [row.title, row.memberId, row.status, row.startsOn, row.canCancel]), [['Spring Camp', MEMBER, 'checking', inDays(20), false]]);
  assert.deepEqual((await ask(otherParent, 'GET', '/v1/family/reservations')).body.upcoming.checking, []);
  await pool.query(`update billing_gateway_claims set status = 'declined', staff_reason = null`);
  assert.deepEqual((await ask(parent, 'GET', '/v1/family/reservations')).body.upcoming.checking, [], 'an answer that is saved is finished here');
  assert.equal(await registered(event.id), 0);
});

const refund = async (cents: number, key: string) => {
  for (const txn of gateway.transactions.values()) txn.status = 'settledSuccessfully';
  const row = (await ledger()).find(item => item.entry_type === 'payment')!;
  const res = await ask(owner, 'POST', `/v1/billing/payments/${row.payment_ref}/refund`, { confirm: true, amountCents: cents, reason: 'Cannot come', idempotencyKey: key });
  assert.equal(res.status, 201, JSON.stringify(res.body));
};
const cancel = async (event: { id: string }, memberId: string) =>
  (await ask(parent, 'POST', `/v1/family/event-registrations/${(await roster(event.id)).find(row => row.member_id === memberId)!.id}/cancel`, {})).body;
const tasks = async () => (await ask(manager, 'GET', '/v1/billing/payment-tasks')).body.tasks;

test('canceling after a full refund says it was refunded, and leaves staff nothing to do', async () => {
  await turnOn('waunakee');
  await allowRefunds();
  const event = await addEvent();
  await pay(parent, event, { opaqueData: token, expectedTotalCents: 5150 });
  await refund(5150, 'full-refund-before-cancel');
  const mine = (await ask(parent, 'GET', '/v1/family/reservations')).body.upcoming.events[0].paid;
  assert.deepEqual(mine.payment, { totalCents: 5150, refundedCents: 5150, returnedCents: 0, disputedCents: 0, people: 1 });
  const res = await cancel(event, MEMBER);
  assert.equal(res.message, 'Canceled. The $51.50 payment was refunded.');
  assert.deepEqual([res.refundedCents, res.leftCents, (await tasks()).length], [5150, 0, 0]);
});

test('canceling after part of the payment was refunded tells the family and staff both numbers', async () => {
  await turnOn('waunakee');
  await allowRefunds();
  const event = await addEvent();
  await pay(parent, event, { memberIds: [MEMBER, SIBLING], opaqueData: token, expectedTotalCents: 10300 });
  await refund(4000, 'part-refund-before-cancel');
  const res = await cancel(event, MEMBER);
  assert.equal(res.message, 'Canceled. The payment was $103.00 for 2 people, and $40.00 of it was refunded. The school will be in touch about the money.');
  assert.match((await tasks())[0].body, /Riley Sample canceled.*\$103\.00 for 2 people, and \$40\.00 of it was refunded/);
  const other = (await roster(event.id)).find(row => row.member_id === SIBLING)!;
  const staff = (await ask(desk, 'POST', `/v1/events/${event.id}/registrations/${other.id}/cancel`, {})).body;
  assert.deepEqual([staff.paid, staff.refunded, staff.paidCents, staff.paymentCents, staff.refundedCents, staff.leftCents, staff.people], [true, false, 5150, 10300, 4000, 6300, 2]);
});

test('a refund for the child who canceled comes off that child, and the history names the event once', async () => {
  await turnOn('waunakee');
  await allowRefunds();
  const event = await addEvent({ name: 'Movie, Pizza Night' });
  await pay(parent, event, { memberIds: [MEMBER, SIBLING], opaqueData: token, expectedTotalCents: 10300 });
  await cancel(event, SIBLING);
  await refund(5150, 'refund-for-the-sibling');
  const back = (await ledger()).filter(row => row.entry_type === 'refund');
  assert.deepEqual(back.map(row => [row.description, -row.total_cents]), [['Movie, Pizza Night, Morgan Sample', 5150]]);
  const history = (await ask(parent, 'GET', '/v1/me/billing')).body.items.map((row: any) => row.label.split(' · ')[0]);
  assert.deepEqual(history.sort(), ['Money returned: Movie, Pizza Night, Morgan Sample', 'Payment: Movie, Pizza Night, Riley Sample and Morgan Sample']);
  // An event the school calls off is not in the list of what is coming, and says so.
  await pool.query(`update events set cancelled_at = now() where id = $1`, [event.id]);
  const mine = (await ask(parent, 'GET', '/v1/family/reservations')).body;
  assert.deepEqual(mine.upcoming.events, []);
  assert.deepEqual(mine.past.events.filter((row: any) => row.eventId === event.id).map((row: any) => [row.eventCanceled, row.canCancel, row.when]), [[true, false, 'upcoming'], [true, false, 'upcoming']]);
});

test('staff removing someone whose payment was all refunded is told so', async () => {
  await turnOn('waunakee');
  await allowRefunds();
  const event = await addEvent();
  await pay(parent, event, { opaqueData: token, expectedTotalCents: 5150 });
  await refund(5150, 'full-refund-staff-cancel');
  const staff = (await ask(desk, 'POST', `/v1/events/${event.id}/registrations/${(await roster(event.id))[0].id}/cancel`, {})).body;
  assert.deepEqual([staff.paid, staff.refunded, staff.leftCents], [true, true, 0]);
});

/** The daily check finds that the bank or the cardholder took the event payment back. */
let took = 0;
const takeBack = async (status: 'returnedItem' | 'chargeback', cents: number) => {
  const paid = (await ledger()).find(row => row.entry_type === 'payment')!;
  const batchId = `back-${++took}`;
  // Date the return on today in Chicago. A batch from yesterday falls in the previous month on the 1st,
  // and this month's event revenue would keep the payment while the return sat in last month.
  const settledAt = `${TODAY}T18:00:00.000Z`;
  gateway.batches.push({ batchId, login: 'login-waunakee', settledAt });
  gateway.transactions.set(`88000${took}`, { status, amount: (cents / 100).toFixed(2), login: 'login-waunakee', refTransId: paid.gateway_trans_id, batchId });
  await pool.query(`update payment_controls set check_returns = true`);
  const found = await checkReturnsForSchools(pool as any, ENV as any, { now: new Date(`${TODAY}T23:00:00.000Z`) });
  assert.equal(found.schools.find(school => school.merchantLocationId === 'waunakee')!.returned, 1);
  assert.equal((await pool.query(`select to_char(paid_on, 'YYYY-MM-DD') as day from manual_payments where entry_type in ('return', 'chargeback') order by recorded_at desc limit 1`)).rows[0].day, TODAY);
};
const seenBy = async (who: string, event: { id: string }) => (await ask(who, 'GET', `/v1/events/${event.id}/roster`)).body;
const familyPayment = async () => (await ask(parent, 'GET', '/v1/family/reservations')).body.upcoming.events[0].paid.payment;
/** Every total, history, and export the school reads, for this month. */
async function schoolTotals() {
  const month = TODAY.slice(0, 7);
  const { collectedRevenue } = await import('../src/collected-revenue.ts');
  const { paymentsCsv } = await import('../src/payments-export.ts');
  const next = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 1)).toISOString().slice(0, 10);
  const revenue = await collectedRevenue(pool as any, ['waunakee'], `${month}-01`, next);
  const totals = (await ask(owner, 'GET', '/v1/billing/transactions')).body.totals;
  return {
    events: revenue.filter(row => row.category === 'events').reduce((sum, row) => sum + row.cents, 0),
    netCents: totals.netCents,
    history: (await call(owner, 'GET', '/v1/billing/transactions?format=csv')).text!,
    accountant: await paymentsCsv(pool as any, { from: `${month}-01`, to: next, locations: ['waunakee'] }),
  };
}

for (const [status, field, type, label, problem, story, note] of [
  ['returnedItem', 'returnedCents', 'return', 'Returned by the bank', 'The bank returned this payment. Collect it at the register.', 'returned by the bank',
    /There is nothing to refund\. Decide if they still owe anything\.$/],
  ['chargeback', 'disputedCents', 'chargeback', 'Card dispute', 'The cardholder disputed this payment. Answer it in Authorize.net before you collect it again.', 'taken back in a card dispute',
    /There is nothing to refund\. Decide if they still owe anything\. The dispute still has to be answered in Authorize\.net\.$/],
] as const) {
  test(`an event payment that comes back as "${label}" is not shown as paid, or as refunded, anywhere`, async () => {
    await turnOn('waunakee');
    const event = await addEvent();
    await pay(parent, event, { opaqueData: token, expectedTotalCents: 5150 });
    assert.deepEqual([(await seenBy(desk, event)).active[0].payment.problem, (await schoolTotals()).events], [null, 5000]);

    await takeBack(status, 5150);
    const { active: [row] } = await seenBy(desk, event);
    assert.deepEqual([row.payment.refundedCents, row.payment[field], row.payment.problem], [0, 5150, problem]);
    assert.equal(await registered(event.id), 1, 'they keep the spot until a person decides');
    assert.equal((await seenBy(coach, event)).active[0].payment, null);
    assert.deepEqual(await familyPayment(), { totalCents: 5150, refundedCents: 0, returnedCents: 0, disputedCents: 0, people: 1, [field]: 5150 });

    const totals = await schoolTotals();
    assert.deepEqual([totals.events, totals.netCents], [0, 0]);
    assert.match(totals.history, new RegExp(`${label},.*-51\\.50`));
    assert.match(totals.accountant, new RegExp(`,${type},events,.*-50\\.00,0\\.00,-1\\.50,-51\\.50`));

    const res = await cancel(event, MEMBER);
    assert.equal(res.message, `Canceled. The $51.50 payment was ${story}.`);
    assert.deepEqual([res.leftCents, res.refundedCents, res[field]], [0, 0, 5150]);
    const task = (await tasks()).find((item: any) => item.title === 'A family canceled a paid event');
    assert.match(task.body, note);
    assert.doesNotMatch(task.body, /not refunded|Nothing was refunded|Decide about the money/);
    assert.equal((await seenBy(desk, event)).cancelled[0].payment.problem, null, 'nobody is told to collect it for a spot that was given up');
    assert.equal(gateway.moneySent().length, 1, 'nothing was charged or refunded');
  });
}

test('staff removing someone whose payment the bank returned: nothing to refund, and billing is told when they cannot see money', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  await pay(parent, event, { memberIds: [MEMBER, SIBLING], opaqueData: token, expectedTotalCents: 10300 });
  await takeBack('returnedItem', 10300);
  const [first, second] = await roster(event.id);
  const seen = (await ask(desk, 'POST', `/v1/events/${event.id}/registrations/${first.id}/cancel`, {})).body;
  assert.deepEqual([seen.paid, seen.refunded, seen.wentBack, seen.leftCents, seen.returnedCents, seen.people], [true, false, true, 0, 10300, 2]);
  assert.equal((await tasks()).length, 1, 'only the note about the return itself');
  const hidden = (await ask(coach, 'POST', `/v1/events/${event.id}/registrations/${second.id}/cancel`, {})).body;
  assert.deepEqual([hidden.paid, hidden.refunded, hidden.wentBack, hidden.leftCents, hidden.returnedCents], [true, false, true, undefined, undefined]);
  const task = (await tasks()).find((item: any) => item.title === 'Staff removed someone who paid for an event');
  assert.match(task.body, /was taken off Spring Camp\. The \$103\.00 payment for 2 people was returned by the bank\..*There is nothing to refund/);
});

test('a refund and then a dispute on one payment are told apart, and what is left is right', async () => {
  await turnOn('waunakee');
  await allowRefunds();
  const event = await addEvent();
  await pay(parent, event, { memberIds: [MEMBER, SIBLING], opaqueData: token, expectedTotalCents: 10300 });
  await refund(4000, 'refund-before-dispute');
  await takeBack('chargeback', 2000);
  assert.deepEqual(await familyPayment(), { totalCents: 10300, refundedCents: 4000, returnedCents: 0, disputedCents: 2000, people: 2 });
  const res = await cancel(event, MEMBER);
  assert.equal(res.leftCents, 4300);
  assert.equal(res.message, 'Canceled. The payment was $103.00 for 2 people, and $40.00 of it was refunded and $20.00 of it was taken back in a card dispute. The school will be in touch about the money.');
  assert.match((await tasks()).find((item: any) => item.title === 'A family canceled a paid event').body, /Decide about the money and tell the family\. The dispute still has to be answered/);
  // The rest is disputed too, for more than is left. Only what was still counted as paid goes back.
  await takeBack('chargeback', 10300);
  const last = (await roster(event.id)).find(row => row.member_id === SIBLING)!;
  const staff = (await ask(desk, 'POST', `/v1/events/${event.id}/registrations/${last.id}/cancel`, {})).body;
  assert.deepEqual([staff.refundedCents, staff.disputedCents, staff.leftCents, staff.refunded, staff.wentBack], [4000, 6300, 0, false, true]);
});

test('editing an event keeps each price option and what was sold of it; one taken out is refused with today’s list', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  const [half, full] = await addTiers(event.id, ['Half day', 3000, 1], ['Full day', 6000, null]);
  assert.equal((await guestPay(event, { tierId: half, expectedTotalCents: 3090 })).status, 200);
  const save = (tiers: unknown) => ask(owner, 'PATCH', `/v1/events/admin/${event.id}`, {
    name: 'Spring Camp', eventType: 'camp', locationId: 'waunakee', startsOn: inDays(20), memberPriceCents: 5000, nonMemberPriceCents: 6500, capacity: 10, tiers,
  }, { EVENTS_ADMIN_ENABLED: '1', EVENTS_WRITE_ENABLED: '1' });
  const listed = async () => (await ask(owner, 'GET', '/v1/desk/events')).body.events.find((row: any) => row.id === event.id).tiers;
  assert.deepEqual((await listed()).map((tier: any) => tier.id), [half, full]);
  // Once by id with a new name, once by name only, as an older screen sends it.
  assert.equal((await save([{ id: half, name: 'Morning', amountCents: 3000, capacity: 1 }, { name: 'Full day', amountCents: 6000 }])).status, 200);
  assert.deepEqual((await listed()).map((tier: any) => [tier.id, tier.name]), [[half, 'Morning'], [full, 'Full day']]);
  assert.equal((await guestPay(event, { tierId: half, expectedTotalCents: 3090, email: 'two@example.test' })).body.error.code, 'tier_full', 'the limit still counts the one already sold');

  assert.equal((await save([{ id: full, name: 'Full day', amountCents: 7000 }])).status, 200);
  const gone = await quote(parent, event, { tierId: half });
  assert.deepEqual([gone.status, gone.body.error.code, gone.body.tiers], [400, 'bad_tier', [{ id: full, name: 'Full day', amountCents: 7000 }]]);
  assert.match(gone.body.error.message, /price options for this event changed\. Nothing was charged\. Choose one again/);
  const guestGone = await ask('', 'POST', `/v1/public/events/${event.slug}/pay-quote`, { tierId: half });
  assert.deepEqual([guestGone.body.error.code, guestGone.body.tiers.length], ['bad_tier', 1]);
  assert.deepEqual((await quote(parent, event, { tierId: full })).body.tiers.map((tier: any) => tier.id), [full]);
  assert.equal((await pool.query(`select 1 from event_orders where tier_id = $1`, [half])).rowCount, 1);
});

test('staff cannot give away a spot that is held for a payment, by adding or by moving', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ capacity: 1 });
  gateway.answer = 'drop';
  await pay(parent, event, { opaqueData: token, expectedTotalCents: 5150 });
  await pool.query(`update events set registered = 0 where id = $1`, [event.id]); // the GymDesk refresh wrote its own count
  const added = await ask(desk, 'POST', `/v1/events/${event.id}/register`, { memberId: OTHER_MEMBER });
  assert.deepEqual([added.status, added.body.draft.status], [201, 'waitlisted']);
  const other = await addEvent({ name: 'Clinic' });
  await ask(desk, 'POST', `/v1/events/${other.id}/register`, { memberId: SIBLING });
  const reg = (await roster(other.id))[0].id;
  const move = (override: boolean) => ask(desk, 'POST', `/v1/events/registrations/${reg}/move`, { targetEventId: event.id, override });
  assert.equal((await move(false)).body.error.code, 'event_full');
  assert.equal((await move(true)).body.capacityOverride, true);
});

test('staff adding two people to the last spot at once: one is on the waitlist', async () => {
  const event = await addEvent({ capacity: 1 });
  const both = await Promise.all([MEMBER, OTHER_MEMBER].map(memberId => ask(desk, 'POST', `/v1/events/${event.id}/register`, { memberId })));
  assert.deepEqual(both.map(res => res.body.draft.status).sort(), ['registered', 'waitlisted']);
  assert.equal(await registered(event.id), 1);
  const draft = await addEvent({ published: false });
  assert.equal((await ask(desk, 'POST', `/v1/events/${draft.id}/register`, { memberId: MEMBER })).body.draft.status, 'registered', 'staff can still fill a draft');
});

test('only a login that can open billing at that school sees what was paid', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  await guestPay(event, { expectedTotalCents: 6695 });
  gateway.answer = 'drop';
  await pay(parent, event, { opaqueData: token, expectedTotalCents: 5150 });
  const seen = (await ask(coach, 'GET', `/v1/events/${event.id}/roster`)).body;
  assert.deepEqual([seen.active[0].name, seen.active[0].payment], ['Casey Sample', null]);
  assert.deepEqual([seen.checking[0].names, seen.checking[0].totalCents, seen.checking[0].invoiceNumber], [['Riley Sample'], null, null]);
  assert.doesNotMatch(JSON.stringify(seen), /kim@example|6695|5150|1111/);
  const away = login({ email: 'away@example.test', locationIds: ['verona'], platformRole: 'school_lead' });
  assert.equal((await ask(away, 'GET', `/v1/events/${event.id}/roster`)).status, 404);

  const gone = await ask(coach, 'POST', `/v1/events/${event.id}/registrations/${(await roster(event.id))[0].id}/cancel`, {});
  assert.deepEqual([gone.body.paid, gone.body.refunded, gone.body.paidCents], [true, false, undefined]);
  assert.match((await tasks())[0].body, /Casey Sample was taken off Spring Camp\. The payment was not refunded/);
});

test('a school with only the shared card account cannot take event payments', async () => {
  const shared = { AUTHORIZENET_API_LOGIN_ID: 'shared-login', AUTHORIZENET_TRANSACTION_KEY: 'shared-key' };
  const own = { AUTHORIZENET_API_LOGIN_ID__DEFOREST: 'login-deforest', AUTHORIZENET_TRANSACTION_KEY__DEFOREST: 'key-deforest' };
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-deforest' where location_id = 'deforest'`);
  const save = async (env: Record<string, string>) => ask(owner, 'PATCH', '/v1/settings/deforest/payments',
    { version: (await ask(owner, 'GET', '/v1/settings/deforest')).body.sections.payments.version, changes: { eventPayments: true } }, env);
  assert.equal((await save(shared)).body.error.code, 'no_card_account');
  await turnOn('deforest');
  const event = await addEvent({ location_id: 'deforest' });
  assert.equal((await guestPay(event, { expectedTotalCents: 6695 }, shared)).body.error.code, 'call_school');
  const config = async (env: Record<string, string>) => (await ask('', 'GET', `/v1/public/events/${event.slug}/pay-config`, undefined, env)).body.ready;
  assert.deepEqual([await config(shared), await config({ ...shared, ...own })], [false, true]);
  await pool.query(`update merchant_accounts set api_login_id = 'login-verona' where location_id = 'deforest'`);
  assert.equal(await config(own), false, 'the card form has to be for the account that is charged');
  assert.equal((await save(own)).body.error.code, 'no_card_account');
  await pool.query(`update merchant_accounts set api_login_id = 'login-deforest' where location_id = 'deforest'`);
  assert.equal((await save(own)).status, 200);
  const listed = (await ask(owner, 'GET', '/v1/desk/events', undefined, own)).body;
  assert.deepEqual(listed.payOnlineSchools, ['deforest'], 'so the event editor can say how families pay');
  assert.equal(gateway.moneySent().length, 0);
});

test('a student on a family hold cannot pay for a belt test on those days, and nothing is charged', async () => {
  await turnOn('waunakee');
  const card = await saveCard(FAMILY, 'waunakee', '01');
  const plan = (await pool.query(`insert into plans (location_id, name, program, interval, amount_cents) values ('waunakee', 'Hold test plan', 'taekwondo', 'monthly', 10000) returning id`)).rows[0].id;
  const membership = (await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', $3::date - 30, $3::date - 30) returning id`, [FAMILY, plan, TODAY])).rows[0].id;
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, MEMBER]);
  await pool.query(`insert into holds (membership_id, start_on, end_on, reason, status) values ($1, $2::date, $3::date, 'other', 'approved')`, [membership, inDays(15), inDays(45)]);
  try {
    const during = await addEvent({ event_type: 'belt_test', name: 'Belt Test' });
    for (const res of [await quote(parent, during), await pay(parent, during, { methodId: card, expectedTotalCents: 5150 }), await pay(parent, during, { memberIds: [SIBLING, MEMBER], methodId: card, expectedTotalCents: 10300 })]) {
      assert.deepEqual([res.status, res.body.error?.code], [409, 'on_hold'], JSON.stringify(res.body));
      assert.match(res.body.error.message, /Riley Sample is on hold that day and cannot test\. Nothing was booked\./);
    }
    // The public link with the student's own login, for a free one.
    const free = await addEvent({ event_type: 'belt_test', name: 'Free Belt Test', price_cents: 0, member_price_cents: 0, non_member_price_cents: 0 });
    const student = login({ role: 'member', email: 'riley@example.test', locationIds: [], familyIds: [FAMILY], memberId: MEMBER, platformRole: 'family' });
    assert.equal((await ask(student, 'POST', `/v1/public/events/${free.slug}/book`, {})).body.error?.code, 'on_hold');
    assert.deepEqual([gateway.moneySent().length, (await roster(during.id)).length, (await roster(free.id)).length], [0, 0, 0]);
    // A camp in the hold and a test before it are both fine.
    for (const event of [await addEvent(), await addEvent({ event_type: 'belt_test', name: 'Early Belt Test', starts_on: inDays(10) })]) {
      assert.equal((await pay(parent, event, { methodId: card, expectedTotalCents: 5150 })).status, 200);
    }
  } finally {
    await pool.query(`delete from holds where membership_id = $1`, [membership]);
    await pool.query(`delete from membership_members where membership_id = $1`, [membership]);
    await pool.query(`delete from memberships where id = $1`, [membership]);
  }
});

const KIDS = [{ name: 'Casey Sample', age: 9 }, { name: 'Drew Sample', age: '6' }];
test('a guest pays for several children at once: one charge, a spot and a price for each, and all of them or none', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ capacity: 3 });
  const priced = (people?: number) => ask('', 'POST', `/v1/public/events/${event.slug}/pay-quote`, { people });
  const two = (await priced(2)).body;
  assert.deepEqual([two.quote.totalCents, two.quote.subtotalCents, two.quote.people.map((person: any) => person.listCents), two.short], [13390, 13000, [6500, 6500], null]);
  assert.equal((await priced()).body.quote.totalCents, 6695);
  for (const people of [0, 7, 1.5, 'two']) assert.equal((await priced(people as number)).body.error.code, 'too_many_children');

  // The total for one child is never enough for two.
  assert.equal((await guestPay(event, { children: KIDS, expectedTotalCents: 6695 })).body.error.code, 'total_changed');
  const key = newKey();
  const answers = await Promise.all([1, 2, 3].map(() => guestPay(event, { children: KIDS, expectedTotalCents: 13390, key })));
  const res = answers.find(one => one.body.status === 'paid')!;
  assert.deepEqual(res.body.receipt.people, [{ name: 'Casey Sample', amountCents: 6500 }, { name: 'Drew Sample', amountCents: 6500 }]);
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await order(key)).seats, 2);
  assert.equal(await registered(event.id), 2);
  assert.deepEqual((await roster(event.id)).map(row => [row.status, row.amount_paid_cents, row.payment_status]), [['registered', 6695, 'paid'], ['registered', 6695, 'paid']]);
  assert.deepEqual((await pool.query(`select child_name, child_age, guardian_name from leads order by child_name`)).rows,
    [{ child_name: 'Casey Sample', child_age: '9', guardian_name: 'Kim Sample' }, { child_name: 'Drew Sample', child_age: '6', guardian_name: 'Kim Sample' }]);

  // One spot is left, so two more do not fit, and nothing is charged or held.
  const more = [{ name: 'Ash Sample', age: 7 }, { name: 'Bay Sample', age: 8 }];
  assert.equal((await priced(2)).body.short, 1);
  const late = await guestPay(event, { children: more, expectedTotalCents: 13390 });
  assert.deepEqual([late.body.error.code, gateway.moneySent().length, await registered(event.id)], ['event_full', 1, 2]);
  assert.match(late.body.error.message, /Only 1 spot is left, and you picked 2 people\. Nothing was charged/);
  // A child who is already in stops the whole payment.
  const wide = await addEvent();
  const email = 'lee@example.test'; // One email may only press Pay a few times an hour.
  await guestPay(wide, { expectedTotalCents: 6695, email });
  const again = await guestPay(wide, { email, children: [more[0], KIDS[0]], expectedTotalCents: 13390 });
  assert.deepEqual([again.body.error.code, await registered(wide.id), gateway.moneySent().length], ['already_registered', 1, 2]);
});

test('a decline gives back every child’s spot, and a list that is not right is refused before any charge', async () => {
  await turnOn('waunakee');
  const event = await addEvent({ capacity: 2 });
  gateway.answer = 'decline';
  const no = await guestPay(event, { children: KIDS, expectedTotalCents: 13390 });
  assert.deepEqual([no.status, await registered(event.id), (await roster(event.id)).length], [402, 0, 0]);
  assert.match(no.body.error.message, /or text \(608\) 200-2480 and say it is for LVLUP Waunakee/);
  assert.doesNotMatch(no.body.error.message, /call/i);
  gateway.answer = 'approve';
  gateway.sent.length = 0;
  const six = Array.from({ length: 7 }, (_, i) => ({ name: `Child ${'abcdefg'[i]}`, age: 8 }));
  for (const [children, code] of [
    [[], 'bad_children'], ['Casey', 'bad_children'], [six, 'too_many_children'], [[KIDS[0], { name: 'casey  sample', age: 5 }], 'same_child'],
    [[KIDS[0], { name: '', age: 5 }], 'bad_children'], [[KIDS[0], { name: 'Drew' }], 'bad_children'], [[KIDS[0], { name: 'x@example.test', age: 5 }], 'bad_children'],
  ] as const) assert.equal((await guestPay(event, { children, expectedTotalCents: 13390 })).body.error.code, code, JSON.stringify(children).slice(0, 60));
  assert.equal(gateway.moneySent().length, 0);
});

test('a price option with one spot left does not take two children, and a limited promo code is one use for the family', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  const half = (await pool.query(`insert into event_price_tiers (event_id, name, amount_cents, member_only, capacity, sort) values ($1, 'Half', 3000, false, 1, 0) returning id`, [event.id])).rows[0].id;
  const res = await guestPay(event, { children: KIDS, tierId: half, expectedTotalCents: 6180 });
  assert.equal(res.body.error.code, 'tier_full');
  assert.match(res.body.error.message, /Only 1 spot is left at that price, and you picked 2 people\. Nothing was charged/);
  assert.equal(await registered(event.id), 0);
  await pool.query(`insert into discount_definitions (code, label, value_kind, value_percent, applies_to, trigger, usage_limit_total) values ('HALFOFF', 'Half off', 'percent', 50, 'event', 'code', 1)`);
  const plain = await addEvent();
  const paid = await guestPay(plain, { children: KIDS, promoCode: 'HALFOFF', expectedTotalCents: 6695 });
  assert.deepEqual([paid.body.status, paid.body.receipt.discountCents, await registered(plain.id)], ['paid', 6500, 2]);
});

test('a belt test is for members, however staff marked it: no guest pays for one', async () => {
  await turnOn('waunakee');
  for (const over of [{ event_type: 'belt_test' }, { rank_advancement: true }, { event_type: 'other', name: 'Belt Testing' }, { audience: 'members' }]) {
    const event = await addEvent(over);
    const shown = (await ask('', 'GET', `/v1/public/events/${event.slug}`)).body.event;
    assert.deepEqual([shown.audience, shown.payment.online], ['members', false], JSON.stringify(over));
    const res = await guestPay(event, { expectedTotalCents: 6695 });
    assert.equal(res.body.error.code, 'members_only');
    assert.match(res.body.error.message, /Sign in to the member app/);
  }
  assert.equal(gateway.moneySent().length, 0);
});

test('a canceled event takes no payment, and someone who paid before can still look theirs up', async () => {
  await turnOn('waunakee');
  const event = await addEvent();
  const key = newKey();
  await guestPay(event, { expectedTotalCents: 6695, key });
  await pool.query('update events set cancelled_at = now(), published = false where id = $1', [event.id]);
  assert.equal((await ask('', 'GET', `/v1/public/events/${event.slug}/orders/${key}`)).body.status, 'paid');
  assert.equal((await guestPay(event, { expectedTotalCents: 6695, key })).body.status, 'paid', 'the same press again is the same answer');
  for (const res of [
    await ask('', 'GET', `/v1/public/events/${event.slug}`), await ask('', 'POST', `/v1/public/events/${event.slug}/pay-quote`, {}),
    await guestPay(event, { expectedTotalCents: 6695, email: 'new@example.test' }),
  ]) assert.deepEqual([res.status, res.body.error.code, res.body.error.message], [409, 'cancelled', 'This event was canceled.']);
  assert.equal(gateway.moneySent().length, 1);
});

test('a family from another school signs up for an open event with no card saved at the school that hosts it', async () => {
  await turnOn('verona');
  const home = await saveCard(FAMILY, 'waunakee', '01');
  const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', 'Standard', 'taekwondo', 10000, 'monthly') returning id`)).rows[0].id;
  const membership = (await pool.query(
    `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on, next_bill_on, autopay_method)
     values ($1, 'waunakee', $2, 'active', '2026-01-15', '2026-01-15', '2027-01-15', 'card') returning id`, [FAMILY, plan])).rows[0].id;
  try {
    await pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, MEMBER]);
    const camp = await addEvent({ location_id: 'verona', all_schools: true, capacity: 1 });
    // The price shows. The card from the other school is not offered, because this school cannot charge it.
    const shown = await quote(parent, camp);
    assert.deepEqual([shown.status, shown.body.quote?.totalCents, shown.body.methods, shown.body.canSaveCard], [200, 5150, [], false], JSON.stringify(shown.body));
    assert.equal((await pay(parent, camp, { methodId: home, expectedTotalCents: 5150 })).body.error.code, 'method_not_found');
    assert.equal(gateway.moneySent().length, 0);
    const paid = await pay(parent, camp, { opaqueData: token, expectedTotalCents: 5150 });
    assert.equal(paid.body.status, 'paid', JSON.stringify(paid.body));
    assert.deepEqual([gateway.moneySent().length, gateway.sent.at(-1)!.login, await registered(camp.id)], [1, 'login-verona', 1]);

    // The waitlist and a free event need no card either.
    await pool.query(`update event_registrations set member_id = $2 where event_id = $1`, [camp.id, SIBLING]);
    const waiting = await signUp(camp, { waitlist: true });
    assert.equal(waiting.body.registration?.waitlisted, 1, JSON.stringify(waiting.body));
    const free = await addEvent({ ...FREE, location_id: 'verona', all_schools: true });
    const signed = await signUp(free);
    assert.equal(signed.body.registration?.registered, 1, JSON.stringify(signed.body));

    // Money that is owed still stops all of them.
    await pool.query(`insert into imported_account_balances (family_id, location_id, gymdesk_account_key, balance_cents, owed_cents, as_of) values ($1, 'waunakee', 'sample', -2500, 2500, '2026-01-01')`, [FAMILY]);
    const another = await addEvent({ location_id: 'verona', all_schools: true });
    for (const res of [await quote(parent, another), await pay(parent, another, { opaqueData: token, expectedTotalCents: 5150 }), await signUp(await addEvent({ ...FREE, location_id: 'verona', all_schools: true }))]) {
      assert.deepEqual([res.status, res.body.error?.code, res.body.error?.message], [409, 'past_due', 'Your account has a past-due balance']);
    }
    assert.equal(gateway.moneySent().length, 1);
  } finally {
    await pool.query('delete from imported_account_balances where family_id = $1', [FAMILY]);
    await pool.query('delete from membership_members where membership_id = $1', [membership]);
    await pool.query('delete from memberships where id = $1', [membership]);
  }
});

/** Pat (`parent`) and Lee pay this family's tuition apart. Pat's card was saved for the family before that. */
async function payingApart(work: (two: { pat: string; lee: string; second: string; card: string; theirs: () => Promise<unknown> }) => Promise<void>): Promise<void> {
  await turnOn('waunakee');
  const lee = String((await pool.query(`insert into guardians (email, first_name, last_name) values ('second@example.test', 'Lee', 'Sample') returning id`)).rows[0].id);
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [FAMILY, lee]);
  const pat = String((await pool.query(`select g.id from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 and g.email = 'parent@example.test'`, [FAMILY])).rows[0].id);
  const second = login({ role: 'guardian', email: 'second@example.test', locationIds: [], familyIds: [FAMILY], platformRole: 'family' });
  const card = await saveCard(FAMILY, 'waunakee', '01');
  try {
    const split = (await pool.query(`insert into payment_splits (family_id, location_id, share_kind, first_percent, start_on, created_by) values ($1, 'waunakee', 'percent', 50, $2::date, 'test') returning id`, [FAMILY, inDays(3)])).rows[0].id;
    await pool.query(`insert into payment_split_payers (split_id, slot, guardian_id) values ($1, 1, $2), ($1, 2, $3)`, [split, pat, lee]);
    // Staff say the card is Pat's.
    await work({ pat, lee, second, card, theirs: () => pool.query(`insert into payer_payment_methods (payment_profile_id, family_id, guardian_id, is_default, assigned_by) values ($1, $2, $3, true, 'test')`, [card, FAMILY, pat]) });
  } finally {
    await clearMoney();
    for (const sql of ['delete from event_registrations', 'delete from event_orders', 'delete from payer_payment_methods', 'delete from payment_split_payers', 'delete from payment_splits']) await pool.query(sql);
    await pool.query('delete from guardian_families where guardian_id = $1', [lee]);
    await pool.query('delete from guardians where id = $1', [lee]);
  }
}

test('two parents who pay apart: neither is offered the other one’s card for an event, or can pay with it', () => payingApart(async ({ pat, second, card, theirs }) => {
  const event = await addEvent();
  for (const who of [parent, second]) {
    const seen = (await quote(who, event)).body;
    assert.deepEqual([seen.methods, seen.canSaveCard, seen.quote.totalCents], [[], true, 5150], 'a card nobody was named for is offered to neither');
    assert.equal((await pay(who, event, { methodId: card, expectedTotalCents: 5150 })).body.error.code, 'method_not_found');
  }
  assert.equal(gateway.moneySent().length, 0);
  await theirs();
  assert.deepEqual([(await quote(parent, event)).body.methods.map((row: any) => row.id), (await quote(second, event)).body.methods], [[card], []]);
  assert.equal((await pay(second, event, { methodId: card, expectedTotalCents: 5150 })).body.error.code, 'method_not_found');
  const key = newKey();
  assert.equal((await pay(parent, event, { methodId: card, expectedTotalCents: 5150, key })).body.status, 'paid');
  assert.deepEqual([(await order(key)).payer_guardian_id, (await ledger()).map(row => row.payer_guardian_id)], [pat, [pat]]);
}));

test('two parents who pay apart: the one who did not pay for an event sees the sign-up, and nothing about the payment', () => payingApart(async ({ lee, second, card, theirs }) => {
  const reads = async (who: string) => (await ask(who, 'GET', '/v1/family/reservations')).body;
  // A payment at the desk is only for the parent staff picked. One nobody was picked for is shown to neither.
  const spot = (await pool.query(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, 'registered') returning id::text as id`, [(await addEvent()).id, MEMBER, FAMILY])).rows[0].id;
  await pool.query(`insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, status, kind, method, method_label, source, recorded_by, ref_id, payer_guardian_id)
    values (gen_random_uuid(), 'waunakee', $1, $2, $3::date, 4100, 'paid', 'events', 'cash', 'Cash', 'pos', 'test', $4, $5)`, [MEMBER, FAMILY, TODAY, spot, lee]);
  const paidOf = async (who: string) => (await reads(who)).upcoming.events.find((row: any) => row.id === spot).paid?.amountCents ?? null;
  assert.deepEqual([await paidOf(parent), await paidOf(second)], [null, 4100]);
  await pool.query(`update manual_payments set payer_guardian_id = null where ref_id = $1`, [spot]);
  assert.deepEqual([await paidOf(parent), await paidOf(second)], [null, null]);

  // Online. Pat pays with the card that is Pat's.
  await theirs();
  const event = await addEvent();
  const key = newKey();
  assert.equal((await pay(parent, event, { methodId: card, expectedTotalCents: 5150, key })).body.status, 'paid');
  const [mine, other] = await Promise.all([parent, second].map(async who => (await reads(who)).upcoming.events.filter((row: any) => row.id !== spot)));
  assert.deepEqual([mine[0].paid.amountCents, mine[0].paid.methodLabel], [5150, 'Visa ending 1111']);
  assert.deepEqual([other.length, other[0].status, other[0].memberId, other[0].paid], [1, 'registered', MEMBER, null]);
  assert.equal((await ask(parent, 'GET', `/v1/family/event-checkout/${key}`)).body.status, 'paid');
  assert.equal((await ask(second, 'GET', `/v1/family/event-checkout/${key}`)).status, 404);
  assert.equal((await pay(second, event, { methodId: card, expectedTotalCents: 5150, key })).body.error.code, 'key_in_use');

  // Lee gives the spot back. Lee reads that it is canceled, and staff read what was paid.
  const gone = (await ask(second, 'POST', `/v1/family/event-registrations/${other[0].id}/cancel`, {})).body;
  assert.deepEqual([gone.cancelled, gone.message], [true, 'Canceled.']);
  assert.doesNotMatch(JSON.stringify(gone), /51|1111|evt/);
  const task = (await pool.query(`select body from billing_staff_tasks where title = 'A family canceled a paid event'`)).rows[0].body;
  assert.match(task, /\$51\.50 was paid with Visa ending 1111\..*Talk about the money only with the one who paid\./s);
}));
