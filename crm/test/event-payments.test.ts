/**
 * Paying online for an event: one charge per press of Pay, the last spot sold once, and
 * nothing said to be paid or booked until it is. A pretend Authorize.net; no network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { finishEventOrders, holdEventSeats, settleEventOrder } from '../src/event-orders.ts';
import { withTx } from '../src/query.ts';
import {
  allowRefunds, call as rawCall, clearMoney, closeDesk, desk, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, pool, saveCard, TODAY,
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
  const sql = readFileSync(new URL('../migrations/180_event_online_payment.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  await pool.query(sql);
  assert.equal((await pool.query(`select 1 from event_payment_settings where take_payment_online`)).rowCount, 0);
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
  assert.equal(gateway.emails.length, 0, 'no receipt is emailed until the school turns that on');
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
  const event = await addEvent({ brand: 'goninja', location_id: 'goninjaW' });
  const res = await guestPay(event, { expectedTotalCents: 6695 });
  assert.equal(res.status, 200);
  assert.equal(gateway.sent.at(-1)!.login, 'login-goninja-waunakee');
  assert.deepEqual((await ledger()).map(row => [row.kind, row.location_id, row.merchant_location_id]), [['gn_events', 'goninjaW', 'goninja_waunakee']]);
  // An event at every school is paid at the student's own school.
  const everywhere = await addEvent({ location_id: null, all_schools: true });
  assert.equal((await quote(parent, everywhere)).body.schoolId, 'waunakee');
  assert.equal((await ask('', 'GET', `/v1/public/events/${everywhere.slug}`)).body.event.payment.online, false, 'a guest has no home school, so they call');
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
    claimKey: 'event:held-before-staff-1', eventId: busy.id, locationId: 'waunakee', merchantLocationId: 'waunakee', familyId: FAMILY, buyerName: null, buyerEmail: 'parent@example.test',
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
