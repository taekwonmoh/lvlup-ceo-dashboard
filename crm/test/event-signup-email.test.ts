/**
 * The email about a sign-up for an event: one for each way somebody gets signed up, one with the
 * receipt when it was paid, never two, and none for an import, an old sign-up, or a payment nobody
 * knows the answer to. Invented people and a pretend mail service; no network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { sendLateSaleReceipts } from '../src/sale-receipt.ts';
import { finishEventOrders } from '../src/event-orders.ts';
import { eventWhen, schoolStreet, sendLateSignupEmails, sendsSignupEmail, soonOr } from '../src/event-signup-email.ts';
import { handleEmailInbound } from '../src/email-inbound.ts';
import { newslettersStopped, resumeNewsletters } from '../src/newsletter-optouts.ts';
import { followUpDepsFromEnv } from '../src/payment-followup.ts';
import { SCHOOL_SENDERS, schoolPhone } from '../src/school-senders.ts';
import { recordBounce } from './receipt-help.ts';
import { allowRefunds, call as rawCall, clearMoney, closeDesk, desk, ENV, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, pool, saveCard, TODAY } from './money-desk.ts';

const FLAGS = { EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', CARD_ON_FILE_ENABLED: '1' };
const SIBLING = '00000000-0000-4000-8000-0000000000c3';
const NO_EMAIL_FAMILY = '00000000-0000-4000-8000-0000000000a7';
const NO_EMAIL_MEMBER = '00000000-0000-4000-8000-0000000000c7';
const token = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'eyJ0b2tlbiI6Im9uY2UifQ==' };
const inDays = (days: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
const longDay = (on: string) => new Date(on + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
const DAY = longDay(inDays(20));
const STREET = schoolStreet('waunakee');

type Env = Record<string, string>;
async function ask(who: string, method: string, path: string, body?: unknown, env?: Env): Promise<{ status: number; body: any }> {
  try { return await rawCall(who, method, path, body, { env: { ...FLAGS, ...env } }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}

let n = 0;
const newKey = () => `sign-up-press-${String(++n).padStart(6, '0')}`;
async function addEvent(over: Record<string, unknown> = {}): Promise<{ id: string; slug: string }> {
  const row: Record<string, unknown> = {
    slug: `kick-camp-${++n}`, name: 'Kick Camp', brand: 'lvlup', location_id: 'waunakee', event_type: 'camp', starts_on: inDays(20), start_time: '08:00', end_time: '12:00',
    capacity: 10, registered: 0, price_cents: 0, member_price_cents: 0, non_member_price_cents: 0, published: true, ...over,
  };
  const keys = Object.keys(row);
  return (await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id, slug`, Object.values(row))).rows[0];
}
const PRICED = { price_cents: 3500, member_price_cents: 3500, non_member_price_cents: 3500 };
type Ev = { id: string; slug: string };

const family = (event: Ev, body: object = {}, env?: Env) => ask(parent, 'POST', '/v1/family/event-registrations', { eventId: event.id, memberIds: [MEMBER], ...body }, env);
const familyPay = async (event: Ev, body: object = {}, env?: Env) =>
  ask(parent, 'POST', '/v1/family/event-checkout/pay', { eventId: event.id, memberIds: [MEMBER], key: newKey(), methodId: CARD, expectedTotalCents: 3605, ...body }, env);
const GUEST = { name: 'Kim Guest', email: 'kim@example.test', child: 'Casey' };
const book = (event: Ev, body: object = {}, env?: Env, who = '') => ask(who, 'POST', `/v1/public/events/${event.slug}/book`, { ...GUEST, ...body }, env);
const guestPay = (event: Ev, body: object = {}) => ask('', 'POST', `/v1/public/events/${event.slug}/pay`, { ...GUEST, opaqueData: token, key: newKey(), expectedTotalCents: 3605, ...body });
const staff = (event: Ev, body: object = { memberId: MEMBER }, env?: Env) => ask(desk, 'POST', `/v1/events/${event.id}/register`, body, env);
const takeCash = (registrationId: string, memberId?: string) => ask(owner, 'POST', '/v1/pos/manual-payment', {
  method: 'cash', memberId, locationId: 'waunakee', register: true, saleKey: newKey(), expectedTotalCents: 3500, due: { registrationId },
  lineItems: [{ kind: 'misc', category: 'events', description: 'Kick Camp', amountCents: 3500, qty: 1 }],
});

const mails = () => gateway.emails.map(mail => [mail.to].flat().join(','));
const last = () => gateway.emails.at(-1)!;
const roster = async (event: Ev) => (await pool.query(`select status from event_registrations where event_id = $1 order by registered_at nulls first, status`, [event.id])).rows.map(row => row.status);
const seats = async (event: Ev) => (await pool.query(`select registered from events where id = $1`, [event.id])).rows[0].registered;
const owed = async () => (await pool.query(`select distinct split_part(idempotency_key, ':', 2) from transactional_messages where status = 'sending' and idempotency_key like 'event-signup:%'`)).rowCount;
const tasks = async () => (await pool.query(`select title, body from billing_staff_tasks where status = 'open' order by created_at`)).rows;
/** The next morning: everything of today is an hour old, and the two email jobs run, twice. */
async function morning(env: Env = {}) {
  const followUp = followUpDepsFromEnv({ ...ENV, ...env } as any, pool as any);
  await pool.query(`update manual_payments set recorded_at = recorded_at - interval '1 hour'`);
  await pool.query(`update billing_gateway_claims set created_at = created_at - interval '1 hour'`);
  await pool.query(`update transactional_messages set created_at = created_at - interval '1 hour', taken_at = taken_at - interval '1 hour' where status = 'sending'`);
  for (const _ of [1, 2]) { await sendLateSaleReceipts(pool as any, followUp); await sendLateSignupEmails(pool as any, followUp); }
}

let CARD = '';
before(async () => {
  await openDesk('crm_event_signup_email');
  await pool.query(`insert into families (id) values ($1)`, [NO_EMAIL_FAMILY]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name, status) values
       ($1, $2, 'waunakee', 'Morgan', 'Sample', 'active'), ($3, $4, 'waunakee', 'Quinn', 'Silent', 'active')`, [SIBLING, FAMILY, NO_EMAIL_MEMBER, NO_EMAIL_FAMILY]);
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-'),
    pass_through = true, card_fee_bps = 300, card_fee_fixed_cents = 0, ach_fee_bps = 100, ach_fee_cents = 0`);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['event_registrations', 'discount_redemptions', 'event_orders', 'event_price_tiers', 'events', 'leads', 'payment_profile_links', 'payment_profiles',
    'public_rate_events', 'discount_definitions', 'transactional_messages', 'message_suppressions', 'member_activity']) await pool.query(`delete from ${table}`);
  await pool.query(`update guardians set secondary_email = null`);
  await pool.query(`insert into event_payment_settings (location_id, take_payment_online) select unnest(array['waunakee','verona','goninjaW']), true on conflict (location_id) do update set take_payment_online = true`);
  CARD = await saveCard(FAMILY, 'waunakee', '01');
});

// ---------------------------------------------------------------------------
// Every way to be signed up.
// ---------------------------------------------------------------------------

test('family app, free: one email that names both students, to the parent and the second email, and never again', async () => {
  await pool.query(`update guardians set secondary_email = 'second@example.test' where email = 'parent@example.test'`);
  const event = await addEvent();
  const res = await family(event, { memberIds: [MEMBER, SIBLING] });
  assert.deepEqual(res.body.registration.confirmation, { status: 'sent', to: ['parent@example.test', 'second@example.test'] });
  assert.deepEqual(mails(), ['parent@example.test', 'second@example.test']);
  assert.equal(last().subject, 'Riley and Morgan are signed up: Kick Camp');
  assert.equal(last().text, [
    'Hi Jordan,', '', 'Riley and Morgan are signed up for Kick Camp.', '', `When: ${DAY}, 8:00 AM to 12:00 PM`, `Where: LVLUP Waunakee, ${STREET}`, '',
    'Need to change something? Just reply to this email.', '', 'See you there!', '', '- Team LVLUP'].join('\n'));
  assert.doesNotMatch(JSON.stringify(last()), /(tel|sms):|Paid|Receipt number|\(608\)/);

  const again = await family(event, { memberIds: [MEMBER, SIBLING] });
  assert.deepEqual(again.body.registration.confirmation, { status: 'sent', to: [] });
  await morning();
  assert.deepEqual([gateway.emails.length, await owed(), (await tasks()).length], [2, 0, 0]);
});

test('family app: two presses at once are one sign-up and one email, and a brother added later gets his own', async () => {
  const event = await addEvent();
  gateway.mailMs = 60;
  await Promise.all([family(event), family(event), family(event)]);
  assert.deepEqual([mails(), await roster(event)], [['parent@example.test'], ['registered']]);
  await family(event, { memberIds: [MEMBER, SIBLING] });
  assert.equal(gateway.emails.length, 2);
  assert.equal(last().subject, 'Morgan is signed up: Kick Camp', 'Riley was told before');
});

test('family app: one spot left for two is one email that says who has the spot and who waits', async () => {
  const event = await addEvent({ capacity: 1 });
  await family(event, { memberIds: [MEMBER, SIBLING] });
  assert.equal(gateway.emails.length, 1);
  assert.equal(last().subject, 'Riley is signed up, Morgan is on the waitlist: Kick Camp');
  assert.match(last().text, /Riley is signed up for Kick Camp\. Morgan is on the waitlist\.\n[^]*We will contact you if a spot opens\.[^]*See you there!/);
});

test('an adult a parent added signs a child up, free or paid: the email greets that adult, not the child', async () => {
  const contact = (await pool.query(`insert into member_contacts (family_id, kind, first_name, last_name, email) values ($1, 'other', 'Robin', 'Sample', 'robin@example.test') returning id`, [FAMILY])).rows[0].id;
  try {
    await pool.query(`insert into family_logins (contact_id, family_id, email, can_sign_in, added_by, added_by_kind) values ($1, $2, 'robin@example.test', true, 'parent@example.test', 'family')`, [contact, FAMILY]);
    await pool.query(`update crm_feature_flags set enabled = true where key = 'family_logins'`);
    const robin = login({ role: 'guardian', email: 'robin@example.test', locationIds: [], familyIds: [FAMILY], platformRole: 'family' });
    const free = await ask(robin, 'POST', '/v1/family/event-registrations', { eventId: (await addEvent()).id, memberIds: [MEMBER] });
    assert.deepEqual(free.body.registration.confirmation, { status: 'sent', to: ['robin@example.test'] });
    assert.match(last().text, /^Hi Robin,\n\nRiley is signed up for Kick Camp\./);
    const paid = await ask(robin, 'POST', '/v1/family/event-checkout/pay', { eventId: (await addEvent(PRICED)).id, memberIds: [MEMBER], key: newKey(), methodId: CARD, expectedTotalCents: 3605 });
    assert.deepEqual([paid.body.status, paid.body.confirmation], ['paid', { status: 'sent', to: ['robin@example.test'] }]);
    assert.match(last().text, /^Hi Robin,\n\nRiley is signed up for Kick Camp\.[^]*Paid: \$36\.05/);
    assert.equal((await pool.query(`select buyer_name from event_orders`)).rows[0].buyer_name, 'Robin Sample');
  } finally {
    await pool.query(`update crm_feature_flags set enabled = false where key = 'family_logins'`);
    await pool.query(`delete from member_contacts where id = $1`, [contact]);
  }
});

test('family app, waitlist: it says so, and never "See you there"', async () => {
  for (const event of [await addEvent({ capacity: 1, registered: 1 }), await addEvent({ capacity: 1, registered: 1, ...PRICED })]) {
    gateway.emails.length = 0;
    const res = await family(event, { waitlist: true });
    assert.deepEqual([res.body.registration.waitlisted, res.body.registration.confirmation.status], [1, 'sent']);
    assert.equal(last().subject, 'Riley is on the waitlist: Kick Camp');
    assert.match(last().text, /^Hi Jordan,\n\nRiley is on the waitlist for Kick Camp\.\n\nWhen: [^]*We will contact you if a spot opens\./);
    assert.doesNotMatch(last().text, /See you there|signed up|Paid/);
    await family(event, { waitlist: true });
    assert.equal(gateway.emails.length, 1);
  }
});

test('family app, paid: the sign-up and the receipt are one email, and Email receipt still sends the plain one', async () => {
  await pool.query(`update guardians set secondary_email = 'second@example.test' where email = 'parent@example.test'`);
  const event = await addEvent(PRICED);
  const key = newKey();
  const res = await familyPay(event, { key });
  const both = { status: 'sent', to: ['parent@example.test', 'second@example.test'] };
  assert.deepEqual([res.body.status, res.body.confirmation], ['paid', both]);
  assert.deepEqual(mails(), both.to);
  assert.equal(last().subject, 'Riley is signed up: Kick Camp');
  assert.equal(last().text, [
    'Hi Jordan,', '', 'Riley is signed up for Kick Camp.', '', `When: ${DAY}, 8:00 AM to 12:00 PM`, `Where: LVLUP Waunakee, ${STREET}`,
    'Paid: $36.05 ($35.00 plus a $1.05 card fee), Visa ending in 1111', `Receipt number: ${res.body.receipt.invoiceNumber}`, '',
    'Need to change something? Just reply to this email.', '', 'See you there!', '', '- Team LVLUP'].join('\n'));
  assert.deepEqual((await familyPay(event, { key })).body.confirmation, both);
  assert.deepEqual((await ask(parent, 'GET', `/v1/family/event-checkout/${key}`)).body.confirmation, both);
  await morning();
  assert.equal(gateway.emails.length, 2, 'the same press and the morning job send nothing');

  const ref = (await pool.query(`select payment_ref from manual_payments`)).rows[0].payment_ref;
  assert.equal((await ask(owner, 'POST', `/v1/billing/payments/${ref}/receipt`, { sendKey: newKey() })).body.receipt, 'sent');
  assert.equal(gateway.emails.length, 3);
  assert.match(last().text, /Kick Camp, Riley Sample: \$35\.00/);
  assert.doesNotMatch(last().text, /signed up/);
});

test('a promo code for everything, in the app and on the public link: one email with no payment lines', async () => {
  await pool.query(`insert into discount_definitions (code, label, value_kind, value_percent, applies_to, trigger) values ('FREEDAY', 'Free day', 'percent', 100, 'event', 'code')`);
  const event = await addEvent(PRICED);
  for (const [press, to] of [[familyPay, 'parent@example.test'], [guestPay, 'kim@example.test']] as const) {
    gateway.emails.length = 0;
    const key = newKey();
    const body = { key, promoCode: 'FREEDAY', expectedTotalCents: 0 };
    const res = await press(event, body);
    assert.deepEqual([res.body.status, res.body.confirmation], ['paid', { status: 'sent', to: [to] }], JSON.stringify(res.body));
    assert.deepEqual((await press(event, body)).body.confirmation, { status: 'sent', to: [to] });
    await morning();
    assert.deepEqual(mails(), [to]);
    assert.doesNotMatch(last().text, /Paid|Receipt number/);
  }
  await recordBounce(pool as any, 'kim@example.test');
  assert.equal((await guestPay(event, { child: 'Drew', promoCode: 'FREEDAY', expectedTotalCents: 0 })).body.confirmation.status, 'bounced');
});

test('public link, free: the guest gets one email, and pressing again keeps one spot and sends nothing', async () => {
  const event = await addEvent();
  const res = await book(event);
  assert.deepEqual([res.status, res.body.booking.status, res.body.confirmation], [201, 'registered', { status: 'sent', to: ['kim@example.test'] }]);
  assert.equal(last().subject, 'Casey is signed up: Kick Camp');
  assert.match(last().text, /^Hi Kim,\n\nCasey is signed up for Kick Camp\./);
  const again = await book(event, { email: 'KIM@example.test' });
  assert.deepEqual([again.body.booking.registrationId, again.body.booking.already, again.body.confirmation.status], [res.body.booking.registrationId, true, 'sent']);
  assert.deepEqual([gateway.emails.length, await roster(event)], [1, ['registered']]);
  await book(event, { child: 'Drew' });
  assert.equal(last().subject, 'Drew is signed up: Kick Camp', 'another child is another sign-up');
  assert.equal(gateway.emails.length, 2);
});

test('public link, several children: one email that names them all, free or paid, and pressing again sends nothing', async () => {
  const children = [{ name: 'Casey Sample', age: 9 }, { name: 'Drew Sample', age: 6 }];
  const event = await addEvent();
  const res = await book(event, { children });
  assert.deepEqual([res.status, res.body.confirmation], [201, { status: 'sent', to: ['kim@example.test'] }]);
  assert.match(last().subject, /^Casey Sample and Drew Sample are signed up/);
  assert.equal((await book(event, { children })).body.booking.already, true);
  assert.equal(gateway.emails.length, 1);
  const paid = await guestPay(await addEvent(PRICED), { children, expectedTotalCents: 7210 });
  assert.deepEqual([paid.body.status, gateway.emails.length], ['paid', 2], JSON.stringify(paid.body));
  assert.match(last().subject, /^Casey Sample and Drew Sample are signed up/);
});

test('public link: the waitlist, and then a spot when one opened before they pressed again', async () => {
  const event = await addEvent({ capacity: 1, registered: 1 });
  assert.equal((await book(event)).body.booking.status, 'waitlisted');
  assert.match(last().text, /Casey is on the waitlist for Kick Camp\./);
  await pool.query(`update events set capacity = 2 where id = $1`, [event.id]);
  const res = await book(event);
  assert.deepEqual([res.body.booking.status, res.body.booking.already, await roster(event)], ['registered', undefined, ['registered']]);
  assert.match(last().text, /Casey is signed up for Kick Camp\./);
  assert.equal(gateway.emails.length, 2);
});

test('public link, a student named by somebody who is not signed in: the family is told, and the page does not say where', async () => {
  const event = await addEvent();
  const res = await book(event, { memberId: MEMBER });
  assert.equal(res.status, 201);
  assert.deepEqual([res.body.confirmation, mails()], [{ status: 'sent', to: [] }, ['parent@example.test']]);
  assert.doesNotMatch(JSON.stringify(res.body), /parent@/);
});

test('public link, paid: one email with the receipt', async () => {
  const event = await addEvent(PRICED);
  const key = newKey();
  const res = await guestPay(event, { key });
  assert.deepEqual([res.body.status, res.body.confirmation], ['paid', { status: 'sent', to: ['kim@example.test'] }], JSON.stringify(res.body));
  assert.match(last().text, /^Hi Kim,\n\nCasey is signed up for Kick Camp\.[^]*Paid: \$36\.05 \(\$35\.00 plus a \$1\.05 card fee\), Visa ending in 1111\nReceipt number: evt/);
  assert.equal((await ask('', 'GET', `/v1/public/events/${event.slug}/orders/${key}`)).body.confirmation.status, 'sent');
  await morning();
  assert.equal(gateway.emails.length, 1);
});

test('no email while the payment has no clear answer or was declined, and one once it is really paid', async () => {
  const event = await addEvent(PRICED);
  gateway.answer = 'decline';
  const no = await familyPay(event);
  assert.deepEqual([no.status, no.body.confirmation], [402, undefined]);
  gateway.answer = 'drop';
  const maybe = await familyPay(event);
  assert.deepEqual([maybe.status, maybe.body.confirmation], [202, undefined]);
  await finishEventOrders(pool as any);
  await morning();
  assert.equal(gateway.emails.length, 0);
  gateway.answer = 'approve';
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '1 hour'`);
  const [open] = (await ask(manager, 'GET', '/v1/billing/charges-to-check')).body.charges;
  await ask(manager, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent(open.key)}`, { outcome: 'charged', transactionId: '40099990001' });
  await morning();
  assert.deepEqual(mails(), ['parent@example.test']);
  assert.match(last().text, /Riley is signed up for Kick Camp\.[^]*Paid: \$36\.05/);
});

test('staff add a student to a free event: the family is told at every address, and staff see where it went', async () => {
  await pool.query(`update guardians set secondary_email = 'second@example.test' where email = 'parent@example.test'`);
  const res = await staff(await addEvent());
  assert.deepEqual([res.status, res.body.confirmation], [201, { status: 'sent', to: ['parent@example.test', 'second@example.test'] }]);
  assert.match(last().text, /^Hi Jordan,\n\nRiley is signed up for Kick Camp\./);
});

test('staff: a full event is a waitlist email, a guest is told at the email staff typed, and no email or a bad one is said on the screen', async () => {
  assert.equal((await staff(await addEvent({ capacity: 1, registered: 1 }))).body.confirmation.status, 'sent');
  assert.match(last().text, /Riley is on the waitlist for Kick Camp/);
  assert.equal((await staff(await addEvent({ capacity: 1, registered: 1, ...PRICED }))).body.confirmation.status, 'sent', 'nobody pays to wait');
  const event = await addEvent();
  assert.deepEqual((await staff(event, { guest: { name: 'Lou Walker', email: 'lou@example.test' } })).body.confirmation, { status: 'sent', to: ['lou@example.test'] });
  assert.match(last().text, /^Hi,\n\nLou Walker is signed up for Kick Camp\./);
  gateway.emails.length = 0;
  assert.deepEqual((await staff(event, { guest: { name: 'Pat Walker' } })).body.confirmation, { status: 'no_email', to: [] });
  assert.deepEqual((await staff(event, { memberId: NO_EMAIL_MEMBER })).body.confirmation, { status: 'no_email', to: [] });
  await recordBounce(pool as any, 'parent@example.test');
  assert.deepEqual((await staff(event)).body.confirmation, { status: 'bounced', to: [] });
  assert.equal((await staff(await addEvent(PRICED), { guest: { name: 'Pat Walker' } })).body.confirmation.status, 'no_email');
  await morning();
  assert.deepEqual([gateway.emails.length, await owed(), (await tasks()).length], [0, 0, 0], 'staff read it already, so no task');
});

test('desk sale: staff add somebody to a paid event, and the email waits for the money and has the receipt in it', async () => {
  const event = await addEvent(PRICED);
  for (const [who, memberId, name] of [[{ memberId: MEMBER }, MEMBER, 'Riley'], [{ guest: { name: 'Lou Walker', email: 'lou@example.test' } }, undefined, 'Lou Walker']] as const) {
    gateway.emails.length = 0;
    const added = await staff(event, who);
    assert.deepEqual([added.body.confirmation, gateway.emails.length], [{ status: 'with_payment', to: [] }, 0]);
    const sale = await takeCash(added.body.registrationId, memberId);
    assert.deepEqual([sale.status, sale.body.receiptEmail], [201, 'sent'], JSON.stringify(sale.body));
    assert.match(last().text, new RegExp(`${name} is signed up for Kick Camp\\.[^]*\\nPaid: \\$35\\.00, Cash\\nReceipt number: `));
    await morning();
    assert.deepEqual([gateway.emails.length, await owed()], [1, 0]);
  }
});

test('desk sale: with no payment by the next morning the sign-up email goes out alone, and the later payment is a plain receipt', async () => {
  const event = await addEvent(PRICED);
  const added = await staff(event);
  await morning();
  assert.deepEqual(mails(), ['parent@example.test']);
  assert.match(last().text, /Riley is signed up for Kick Camp/);
  assert.doesNotMatch(last().text, /Paid|Receipt number/);
  await takeCash(added.body.registrationId, MEMBER);
  assert.equal(gateway.emails.length, 2);
  assert.doesNotMatch(last().text, /signed up/);
  assert.equal((await staff(await addEvent({ ...PRICED, starts_on: TODAY }))).body.confirmation.status, 'only_with_payment', 'no morning is left for an event today');
});

test('desk sale: when the one email did not go out, the morning job sends it with the day and the place', async () => {
  const added = await staff(await addEvent(PRICED));
  gateway.mail = Array(9).fill('down');
  assert.equal((await takeCash(added.body.registrationId, MEMBER)).body.receiptEmail, 'not_sent');
  gateway.mail = [];
  await morning();
  assert.deepEqual([mails(), await owed(), (await tasks()).length], [['parent@example.test'], 0, 0]);
  assert.match(last().text, /When: [^]*Where: [^]*Paid: \$35\.00, Cash/);
});

test('waitlist to a spot: paying online, or staff move them to an event with room', async () => {
  const full = await addEvent({ capacity: 1, registered: 1, name: 'Full Camp', ...PRICED });
  await family(full, { waitlist: true });
  await pool.query(`update events set capacity = 2 where id = $1`, [full.id]);
  assert.equal((await familyPay(full)).body.confirmation.status, 'sent');
  assert.match(last().text, /Riley is signed up for Full Camp\.[^]*Paid: \$36\.05/);
  assert.equal(gateway.emails.length, 2, 'the waitlist, then the spot');

  const busy = await addEvent({ capacity: 1, registered: 1, name: 'Busy Camp' });
  const waits = (await staff(busy, { memberId: SIBLING })).body.registrationId;
  const move = (to: Ev) => ask(desk, 'POST', `/v1/events/registrations/${waits}/move`, { targetEventId: to.id }, { AUTOMATION_DELIVERY_ENABLED: '1' });
  gateway.emails.length = 0;
  const moved = await move(await addEvent({ name: 'Open Camp' }));
  assert.deepEqual([moved.body.status, moved.body.confirmation], ['registered', { status: 'sent', to: ['parent@example.test'] }]);
  assert.equal(gateway.emails.length, 1, 'and no second notice about the move');
  assert.equal(last().subject, 'Morgan is signed up: Open Camp');
  assert.match(last().text, /Good news! Morgan moved from the waitlist for Busy Camp to a spot in Open Camp\.\n[^]*See you there!/);
  // Somebody who already had a spot: the old move notice, as before.
  const second = await move(await addEvent({ name: 'Third Camp' }));
  assert.equal(second.body.confirmation, undefined);
  await morning();
  assert.equal(gateway.emails.filter(mail => /Good news|signed up for/.test(mail.text)).length, 1);
});

// ---------------------------------------------------------------------------
// Never two, never a wrong address.
// ---------------------------------------------------------------------------

/** Somebody answers the one charge nobody was sure about. */
async function settle(outcome: object) {
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '1 hour'`);
  const [open] = (await ask(manager, 'GET', '/v1/billing/charges-to-check')).body.charges;
  const res = await ask(manager, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent(open.key)}`, outcome);
  assert.equal(res.status, 200, JSON.stringify(res.body));
}
const cardAtDesk = (registrationId: string) => ask(owner, 'POST', '/v1/pos/charge', {
  memberId: MEMBER, locationId: 'waunakee', paymentMethodId: CARD, saleKey: newKey(), idempotencyKey: newKey(), expectedTotalCents: 3500, due: { registrationId },
  lineItems: [{ kind: 'misc', category: 'events', description: 'Kick Camp', amountCents: 3500, qty: 1 }],
});
const second = () => pool.query(`update guardians set secondary_email = 'second@example.test' where email = 'parent@example.test'`);

/** Two people pay for this family: Jordan, and Lee, who each have a card and a second email of their own. */
async function twoPayers(work: (who: Record<'Jordan' | 'Lee', { id: string; card: string; emails: string[] }>) => Promise<void>) {
  const one = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows[0].id as string;
  const jordan = await one(`select id from guardians where email = 'parent@example.test'`);
  const lee = await one(`insert into guardians (email, first_name, last_name, secondary_email) values ('lee@example.test', 'Lee', 'Sample', 'lee.second@example.test') returning id`);
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [FAMILY, lee]);
  // The family's old second email is Lee's own address. It is still Lee who reads it.
  await pool.query(`update guardians set secondary_email = 'lee@example.test' where id = $1`, [jordan]);
  await pool.query(`update crm_feature_flags set enabled = true where key = 'split_payments'`);
  const split = await one(`insert into payment_splits (family_id, member_id, location_id, share_kind, first_percent, start_on, created_by) values ($1, $2, 'waunakee', 'percent', 50, current_date - 5, 'test') returning id`, [FAMILY, MEMBER]);
  const cards: string[] = [];
  for (const [slot, id] of [[1, jordan], [2, lee]] as const) {
    await pool.query(`insert into payment_split_payers (split_id, slot, guardian_id, pays_by_hand) values ($1, $2, $3, false)`, [split, slot, id]);
    const card = await one(`insert into payment_profiles (location_id, family_id, customer_profile_id, payment_profile_id, brand, last4, exp_month, exp_year, environment, method_type, link_status)
      values ('waunakee', null, $1, $2, 'Visa', $3, 12, 2099, 'sandbox', 'card', 'confirmed') returning id`, [`9200000${slot}`, `8200000${slot}`, `222${slot}`]);
    await pool.query(`insert into payer_payment_methods (payment_profile_id, family_id, guardian_id, is_default, assigned_by) values ($1, $2, $3, true, 'payer')`, [card, FAMILY, id]);
    cards.push(card);
  }
  try {
    await work({ Jordan: { id: jordan, card: cards[0], emails: ['parent@example.test'] }, Lee: { id: lee, card: cards[1], emails: ['lee@example.test', 'lee.second@example.test'] } });
  } finally {
    await clearMoney();
    await pool.query(`delete from payer_payment_methods`);
    await pool.query(`delete from event_registrations`);
    await pool.query(`delete from payment_split_payers`);
    await pool.query(`delete from payment_splits`);
    await pool.query(`delete from guardian_families where guardian_id = $1`, [lee]);
    await pool.query(`delete from guardians where id = $1`, [lee]);
    await pool.query(`update crm_feature_flags set enabled = false where key = 'split_payments'`);
  }
}
const MONEY = /\$|Paid|Receipt number|Visa|Cash|ending/;

test('two payers: what one of them pays at the desk is only in their own email, with cash and with a card, each way round', async () => {
  await twoPayers(async who => {
    for (const [payer, other] of [['Lee', 'Jordan'], ['Jordan', 'Lee']] as const) {
      for (const how of ['cash', 'card'] as const) {
        const said = `${payer} by ${how}`;
        const added = await staff(await addEvent(PRICED));
        gateway.emails.length = 0;
        const sale = how === 'cash'
          ? await ask(owner, 'POST', '/v1/pos/manual-payment', {
            memberId: MEMBER, method: 'cash', register: true, saleKey: newKey(), payerGuardianId: who[payer].id, expectedTotalCents: 3500, due: { registrationId: added.body.registrationId },
            lineItems: [{ kind: 'misc', category: 'events', description: 'Kick Camp', amountCents: 3500, qty: 1 }],
          })
          : await ask(owner, 'POST', '/v1/pos/charge', {
            memberId: MEMBER, locationId: 'waunakee', paymentMethodId: who[payer].card, saleKey: newKey(), idempotencyKey: newKey(), expectedTotalCents: 3500, due: { registrationId: added.body.registrationId },
            lineItems: [{ kind: 'misc', category: 'events', description: 'Kick Camp', amountCents: 3500, qty: 1 }],
          });
        assert.ok(sale.status < 300 && sale.body.receiptEmail === 'sent', `${said}: ${JSON.stringify(sale.body)}`);
        const paid = gateway.emails.filter(mail => MONEY.test(JSON.stringify([mail.subject, mail.text, mail.html])));
        assert.deepEqual(paid.map(mail => [mail.to].flat().join(',')), who[payer].emails, said);
        for (const mail of paid) assert.match(mail.text, new RegExp(`^Hi ${payer},\\n[^]*Paid: \\$35\\.00`), said);
        const rest = gateway.emails.filter(mail => !paid.includes(mail));
        // The other parent reads that the student is going, and nothing about who paid, or how much.
        assert.deepEqual(rest.map(mail => [mail.to].flat().join(',')), [who[other].emails[0]], said);
        assert.match(rest[0].text, new RegExp(`^Hi ${other},\\n\\nRiley is signed up for Kick Camp\\.`), said);
        assert.doesNotMatch(JSON.stringify([rest[0].subject, rest[0].text]), new RegExp(payer), said);
        const count = gateway.emails.length;
        await morning();
        assert.deepEqual([gateway.emails.length, await owed()], [count, 0], `${said}: nobody is written to again`);
      }
    }
  });
});

test('two payers: nobody reads an amount when staff do not know who paid', async () => {
  await twoPayers(async () => {
    const added = await staff(await addEvent(PRICED));
    gateway.emails.length = 0;
    const sale = await ask(owner, 'POST', '/v1/pos/manual-payment', {
      memberId: MEMBER, method: 'cash', register: true, saleKey: newKey(), payerGuardianId: 'unknown', expectedTotalCents: 3500, due: { registrationId: added.body.registrationId },
      lineItems: [{ kind: 'misc', category: 'events', description: 'Kick Camp', amountCents: 3500, qty: 1 }],
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    assert.deepEqual(mails(), ['parent@example.test', 'lee@example.test']);
    for (const mail of gateway.emails) assert.doesNotMatch(JSON.stringify([mail.subject, mail.text, mail.html]), MONEY);
  });
});

test('two payers: the sign-up email of a spot nobody paid for greets each parent by their own name', async () => {
  await twoPayers(async () => {
    await staff(await addEvent(PRICED));
    gateway.emails.length = 0;
    await morning();
    assert.deepEqual(gateway.emails.map(mail => [[mail.to].flat().join(','), mail.text.split('\n')[0]]), [['parent@example.test', 'Hi Jordan,'], ['lee@example.test', 'Hi Lee,']]);
  });
});

test('an event staff made for all schools is from the school of the student: LVLUP for LVLUP, Go Ninja for Go Ninja', async () => {
  const made = await ask(owner, 'POST', '/v1/events/admin', { name: 'All School Picnic', eventType: 'other', startsOn: inDays(9), startTime: '10:00', memberPriceCents: 0, nonMemberPriceCents: 0, allSchools: true }, { EVENTS_WRITE_ENABLED: '1' });
  assert.ok(made.status < 300, JSON.stringify(made.body));
  await pool.query(`update events set published = true`);
  const event = (await pool.query(`select id, slug, brand, location_id from events`)).rows[0];
  assert.deepEqual([event.brand, event.location_id], [null, null]);
  const env = { RESEND_FROM_LVLUP: '' };
  await staff(event, { memberId: NO_EMAIL_MEMBER }, env);
  await pool.query(`update members set email = 'quinn@example.test' where id = $1`, [NO_EMAIL_MEMBER]);
  try {
    for (const press of [() => ask(owner, 'POST', `/v1/events/${event.id}/register`, { memberId: MEMBER }, env), () => family(event, { memberIds: [SIBLING] }, env), () => book(event, { locationId: 'waunakee' }, env)]) {
      const before = gateway.emails.length;
      const res = await press();
      assert.equal(gateway.emails.length, before + 1, JSON.stringify(res.body));
      assert.match(last().from, /^LVLUP Waunakee </);
      assert.match(last().text, /Call LVLUP Waunakee at \(608\) 850-7094\.[^]*- Team LVLUP$/);
      assert.doesNotMatch(last().text, /Go Ninja/);
    }
    await pool.query(`delete from event_registrations`);
    await pool.query(`update members set location_id = 'goninjaV' where id = $1`, [MEMBER]);
    await ask(owner, 'POST', `/v1/events/${event.id}/register`, { memberId: MEMBER }, env);
    assert.match(last().from, /^Go Ninja Verona </);
    assert.match(last().text, /- Team Go Ninja$/);
    assert.doesNotMatch(last().text, /LVLUP/);
  } finally {
    await pool.query(`update members set location_id = 'waunakee' where id = $1`, [MEMBER]);
    await pool.query(`update members set email = null where id = $1`, [NO_EMAIL_MEMBER]);
  }
});

test('public link: a stranger who types a parent’s email never sees the other address on file', async () => {
  await pool.query(`update guardians set secondary_email = 'private-second@example.test' where email = 'parent@example.test'`);
  await pool.query(`insert into discount_definitions (code, label, value_kind, value_percent, applies_to, trigger) values ('FREEDAY', 'Free day', 'percent', 100, 'event', 'code')`);
  const stranger = { name: 'Total Stranger', email: 'parent@example.test' };
  const typed = { status: 'sent', to: ['parent@example.test'] };
  const answers = [await book(await addEvent(), stranger)];
  for (const body of [{ promoCode: 'FREEDAY', expectedTotalCents: 0 }, {}]) {
    const event = await addEvent(PRICED);
    const key = newKey();
    answers.push(await guestPay(event, { ...stranger, ...body, key }), await guestPay(event, { ...stranger, ...body, key }), await ask('', 'GET', `/v1/public/events/${event.slug}/orders/${key}`));
  }
  for (const res of answers) {
    assert.deepEqual(res.body.confirmation, typed, JSON.stringify(res.body));
    assert.doesNotMatch(JSON.stringify(res.body), /private-second/);
  }
  await recordBounce(pool as any, 'parent@example.test');
  const only = await book(await addEvent(), stranger);
  assert.deepEqual(only.body.confirmation, { status: 'sent', to: [] }, 'the other address got it, and the page does not name it');
});

test('a payment being checked, staff add the student meanwhile, then it is found paid: one email with the receipt', async () => {
  const event = await addEvent(PRICED);
  gateway.answer = 'drop';
  assert.equal((await familyPay(event)).status, 202);
  gateway.answer = 'approve';
  assert.equal((await staff(event)).body.confirmation.status, 'with_payment');
  await morning();
  assert.deepEqual([gateway.emails.length, await owed()], [0, 1], 'nobody knows yet if they paid, so it waits');
  await settle({ outcome: 'charged', transactionId: '40099990001' });
  await finishEventOrders(pool as any);
  await sendLateSignupEmails(pool as any, followUpDepsFromEnv(ENV as any, pool as any));
  assert.equal(gateway.emails.length, 0, 'the receipt carries it, also when this job runs first');
  await morning();
  await morning();
  assert.deepEqual([mails(), await owed(), await roster(event)], [['parent@example.test'], 0, ['registered']]);
  assert.match(last().text, /Riley is signed up for Kick Camp\.[^]*Paid: \$36\.05[^]*Receipt number: /);
});

test('the same, but it was declined: the sign-up email goes out alone', async () => {
  const event = await addEvent(PRICED);
  gateway.answer = 'drop';
  await familyPay(event);
  await staff(event);
  await settle({ outcome: 'not_charged' });
  await morning();
  assert.deepEqual([mails(), await owed()], [['parent@example.test'], 0]);
  assert.doesNotMatch(last().text, /Paid|Receipt number/);
});

test('an event tomorrow does not wait for a payment being checked, and the later receipt does not sign them up a second time', async () => {
  const event = await addEvent({ ...PRICED, starts_on: inDays(1) });
  gateway.answer = 'drop';
  await familyPay(event);
  await staff(event);
  await morning();
  assert.equal(gateway.emails.length, 1);
  assert.match(last().text, /Riley is signed up for Kick Camp/);
  await settle({ outcome: 'charged', transactionId: '40099990002' });
  await morning();
  assert.equal(gateway.emails.length, 2);
  assert.doesNotMatch(last().text, /signed up/);
  assert.match(last().text, /Total: \$36\.05/);
});

test('a card at the desk with no clear answer: the email waits, and goes out once with the receipt', async () => {
  const added = await staff(await addEvent(PRICED));
  gateway.answer = 'drop';
  const sale = await cardAtDesk(added.body.registrationId);
  assert.equal(sale.body.error?.code, 'charge_unconfirmed', JSON.stringify(sale.body));
  await morning();
  assert.deepEqual([gateway.emails.length, await owed(), (await tasks()).filter(row => /sign-up/.test(row.title)).length], [0, 1, 0]);
  gateway.answer = 'approve';
  await settle({ outcome: 'charged', transactionId: '40099990009' });
  await morning();
  await morning();
  assert.deepEqual([mails(), await owed()], [['parent@example.test'], 0]);
  assert.match(last().text, /Riley is signed up for Kick Camp\.[^]*Paid: \$35\.00/);
});

test('the page names the address that got it, and the one that does not work', async () => {
  await second();
  await recordBounce(pool as any, 'parent@example.test');
  const really = { status: 'sent', to: ['second@example.test'], bounced: ['parent@example.test'] };
  const event = await addEvent(PRICED);
  const key = newKey();
  assert.deepEqual((await familyPay(event, { key })).body.confirmation, really);
  assert.deepEqual((await familyPay(event, { key })).body.confirmation, really);
  assert.deepEqual((await family(await addEvent())).body.registration.confirmation, really);
  assert.deepEqual((await staff(await addEvent())).body.confirmation, really);
  assert.deepEqual([...new Set(mails())], ['second@example.test']);
  await morning();
  assert.deepEqual([gateway.emails.length, await owed(), (await tasks()).length], [3, 0, 0], 'somebody in the family was told each time');
});

test('one of two addresses missed it: only that one is tried again, and staff hear when it still did not work', async () => {
  await second();
  const desks = async () => takeCash((await staff(await addEvent(PRICED))).body.registrationId, MEMBER);
  for (const press of [async () => family(await addEvent()), async () => familyPay(await addEvent(PRICED)), desks]) {
    for (const works of [true, false]) {
      gateway.emails.length = gateway.mailKeys.length = 0;
      await pool.query(`delete from billing_staff_tasks`);
      gateway.mail = ['down', 'down', 'down'];
      const res = await press();
      const said = res.body.registration?.confirmation || res.body.confirmation;
      if (said) assert.deepEqual(said, { status: 'sent', to: ['second@example.test'] });
      else assert.equal(res.body.receiptEmail, 'sent');
      gateway.mail = works ? [] : Array(9).fill('down');
      await morning();
      gateway.mail = [];
      await morning();
      assert.deepEqual([mails(), await owed()], [works ? ['second@example.test', 'parent@example.test'] : ['second@example.test'], 0]);
      const about = await tasks();
      assert.equal(about.length, works ? 0 : 1, JSON.stringify(about));
      if (!works) assert.deepEqual(about[0], { title: 'A sign-up email could not be sent',
        body: `Riley Sample: Kick Camp, ${DAY}, 8:00 AM to 12:00 PM. The email went to second@example.test, but it may not have reached parent@example.test. Please make sure they know the day, the time, and the place.` });
      await clearMoney();
      CARD = await saveCard(FAMILY, 'waunakee', '01');
    }
  }
});

test('an event with its price only in the options is a paid event: one email, with the receipt', async () => {
  const priced = async (over = {}) => {
    const event = await addEvent(over);
    await pool.query(`insert into event_price_tiers (event_id, name, amount_cents, sort) values ($1, 'Half day', 3500, 0), ($1, 'Full day', 5000, 1)`, [event.id]);
    return event;
  };
  const added = await staff(await priced());
  assert.equal(added.body.confirmation.status, 'with_payment');
  await takeCash(added.body.registrationId, MEMBER);
  await morning();
  assert.equal(gateway.emails.length, 1);
  assert.match(last().text, /Riley is signed up for Kick Camp\.[^]*Paid: \$35\.00, Cash/);

  const waits = await staff(await addEvent({ capacity: 1, registered: 1, name: 'Busy Camp' }), { memberId: SIBLING });
  const moved = await ask(desk, 'POST', `/v1/events/registrations/${waits.body.registrationId}/move`, { targetEventId: (await priced({ name: 'Open Camp' })).id });
  assert.deepEqual([moved.body.status, moved.body.confirmation.status], ['registered', 'with_payment']);
});

test('staff send the same guest twice: one spot and one email', async () => {
  const event = await addEvent();
  const guest = { guest: { name: 'Lou Walker', email: 'lou@example.test' } };
  const answers = await Promise.all([staff(event, guest), staff(event, guest)]);
  assert.deepEqual(answers.map(res => res.status).sort(), [201, 409]);
  assert.equal(answers.find(res => res.status === 409)!.body.error.message, 'That guest is already on this roster.');
  assert.equal((await staff(event, { guest: { name: 'lou walker', email: 'LOU@example.test' } })).status, 409);
  assert.deepEqual([await roster(event), mails()], [['registered'], ['lou@example.test']]);
  assert.equal((await staff(event, { guest: { name: 'Sam Walker', email: 'lou@example.test' } })).status, 201, 'a brother with the same email is another guest');
});

const KIM = { guest: { name: 'casey', email: 'KIM@example.test' } };

test('a guest staff added who then pays online keeps that one spot, and gets one email with the receipt', async () => {
  const event = await addEvent(PRICED);
  assert.equal((await staff(event, KIM)).body.confirmation.status, 'with_payment');
  const paid = await guestPay(event);
  assert.deepEqual([paid.body.status, paid.body.confirmation], ['paid', { status: 'sent', to: ['kim@example.test'] }], JSON.stringify(paid.body));
  await morning();
  assert.deepEqual([mails(), await owed(), await roster(event), await seats(event)], [['kim@example.test'], 0, ['registered'], 1]);
  assert.match(last().text, /^Hi Kim,\n\nCasey is signed up for Kick Camp\.[^]*Paid: \$36\.05/);
  const again = await guestPay(event);
  assert.deepEqual([again.status, again.body.error.code, gateway.moneySent().length], [409, 'already_registered', 1]);
});

test('a guest whose payment is being checked, and staff add them meanwhile: one spot and one email', async () => {
  const event = await addEvent(PRICED);
  gateway.answer = 'drop';
  assert.equal((await guestPay(event)).status, 202);
  gateway.answer = 'approve';
  assert.equal((await staff(event, KIM)).body.confirmation.status, 'with_payment');
  await morning();
  assert.deepEqual([gateway.emails.length, await owed()], [0, 1]);
  await settle({ outcome: 'charged', transactionId: '40099990031' });
  await finishEventOrders(pool as any);
  await morning();
  await morning();
  assert.deepEqual([mails(), await owed(), await roster(event), await seats(event)], [['kim@example.test'], 0, ['registered'], 1]);
  assert.match(last().text, /Casey is signed up for Kick Camp\.[^]*Paid: \$36\.05[^]*Receipt number: /);
});

test('a guest who was told already gets a plain receipt, a promo code for everything ends the wait, and the waitlist moves up', async () => {
  await pool.query(`insert into discount_definitions (code, label, value_kind, value_percent, applies_to, trigger) values ('FREEDAY', 'Free day', 'percent', 100, 'event', 'code')`);
  const free = { promoCode: 'FREEDAY', expectedTotalCents: 0 };
  for (const told of [true, false]) {
    for (const body of [{}, free]) {
      const event = await addEvent(PRICED);
      gateway.emails.length = 0;
      await staff(event, KIM);
      if (told) await morning();
      const res = await guestPay(event, body);
      assert.deepEqual([res.body.status, res.body.confirmation], ['paid', { status: 'sent', to: ['kim@example.test'] }], JSON.stringify(res.body));
      await morning();
      await morning();
      assert.equal(gateway.emails.filter(mail => /signed up/.test(mail.text)).length, 1, JSON.stringify([told, body, gateway.emails.map(mail => mail.text)]));
      assert.deepEqual([gateway.emails.length, await owed(), await roster(event), await seats(event)], [told && body !== free ? 2 : 1, 0, ['registered'], 1]);
    }
  }
  const full = await addEvent({ ...PRICED, capacity: 1, registered: 1 });
  await staff(full, KIM);
  await pool.query(`update events set capacity = 2 where id = $1`, [full.id]);
  assert.equal((await guestPay(full)).body.status, 'paid');
  assert.deepEqual([await roster(full), await seats(full)], [['registered'], 2]);
});

test('a guest who paid at the desk is not charged again online, and another guest with the same email is', async () => {
  const event = await addEvent(PRICED);
  await takeCash((await staff(event, KIM)).body.registrationId);
  const again = await guestPay(event);
  assert.deepEqual([again.status, again.body.error.message], [409, 'Casey is already signed up for this event. Nothing was charged.']);
  assert.deepEqual([gateway.moneySent().length, await roster(event), await seats(event)], [0, ['registered'], 1]);
  assert.equal((await guestPay(event, { child: 'Drew' })).body.status, 'paid');
  assert.deepEqual([await roster(event), await seats(event)], [['registered', 'registered'], 2]);
});

test('a parent who pays with an address that does not work reads that on the page', async () => {
  await recordBounce(pool as any, 'parent@example.test');
  const event = await addEvent(PRICED);
  const key = newKey();
  const bad = { status: 'bounced', to: [] };
  assert.deepEqual((await familyPay(event, { key })).body.confirmation, bad);
  assert.deepEqual((await ask(parent, 'GET', `/v1/family/event-checkout/${key}`)).body.confirmation, bad);
  await morning();
  assert.deepEqual((await familyPay(event, { key })).body.confirmation, bad);
  assert.deepEqual([gateway.emails.length, (await tasks()).length], [0, 1]);
  await recordBounce(pool as any, 'kim@example.test');
  assert.deepEqual((await guestPay(event)).body.confirmation, bad);
});

test('all of the money went back before the email went out: whoever still has the spot is told about it, with no payment in it', async () => {
  for (const online of [true, false]) {
    for (const stays of [true, false]) {
      await allowRefunds();
      const event = await addEvent(PRICED);
      gateway.mail = Array(9).fill('down');
      if (online) await familyPay(event);
      else await cardAtDesk((await staff(event)).body.registrationId);
      gateway.mail = [];
      const { ref, cents } = (await pool.query(`select payment_ref as ref, sum(total_cents)::int as cents from manual_payments where entry_type = 'payment' group by 1`)).rows[0];
      const back = await ask(owner, 'POST', `/v1/billing/payments/${ref}/refund`, { amountCents: cents, reason: 'mistake', confirm: true, key: newKey(), idempotencyKey: newKey(), refundKey: newKey() });
      assert.equal(back.status, 201, JSON.stringify(back.body));
      if (!stays) await pool.query(`update event_registrations set status = 'cancelled' where event_id = $1`, [event.id]);
      await morning();
      await morning();
      assert.deepEqual(gateway.emails.map(mail => mail.subject), ['Your charge from LVLUP Waunakee was canceled', ...(stays ? ['Riley is signed up: Kick Camp'] : [])]);
      if (stays) assert.doesNotMatch(last().text, /Paid|Receipt number|Given back|\$/);
      assert.deepEqual([await owed(), (await tasks()).length], [0, 0], JSON.stringify([online, stays]));
      await clearMoney();
      CARD = await saveCard(FAMILY, 'waunakee', '01');
    }
  }
});

test('one of two was taken off before the email went out: it says who the payment was for', async () => {
  const event = await addEvent(PRICED);
  gateway.mail = Array(9).fill('down');
  await familyPay(event, { memberIds: [MEMBER, SIBLING], expectedTotalCents: 7210 });
  gateway.mail = [];
  await pool.query(`update event_registrations set status = 'cancelled' where event_id = $1 and member_id = $2`, [event.id, SIBLING]);
  await morning();
  assert.equal(gateway.emails.length, 1);
  assert.equal(last().subject, 'Riley is signed up: Kick Camp');
  assert.match(last().text, /Paid: \$72\.10 \(\$70\.00 plus a \$2\.10 card fee\), Visa ending in 1111\nThis payment was for Riley and Morgan\.\nReceipt number: /);
  await familyPay(await addEvent(PRICED), { memberIds: [MEMBER, SIBLING], expectedTotalCents: 7210 });
  assert.doesNotMatch(last().text, /This payment was for/);
});

test('a mail service that does not answer keeps nobody waiting after they paid, online or at the desk, and each address still gets one email', async () => {
  await second();
  const [event, other] = [await addEvent(PRICED), await addEvent({ ...PRICED, name: 'Desk Camp' })];
  const added = await staff(other);
  gateway.mailMs = 60_000;
  const start = Date.now();
  const timed = async (work: Promise<{ body: any }>) => ({ body: (await work).body, ms: Date.now() - start });
  const [online, desks] = await Promise.all([timed(familyPay(event)), timed(takeCash(added.body.registrationId, MEMBER))]);
  gateway.mailMs = 0;
  // Two addresses at 10 seconds each took 20. The page goes on after 8, and a busy computer needs some room.
  assert.ok(online.ms < 18_000 && desks.ms < 18_000, `${online.ms} ms online, ${desks.ms} ms at the desk`);
  assert.deepEqual([online.body.status, online.body.confirmation, desks.body.receiptEmail], ['paid', { status: 'later', to: [] }, 'sending']);
  assert.deepEqual([await roster(event), await roster(other)], [['registered'], ['registered']]);
  // What was started goes on by itself. Nobody reads its answer, so the desk payment is the morning job's too.
  for (let i = 0; i < 100 && gateway.emails.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 100));
  await new Promise(resolve => setTimeout(resolve, 3_000));
  await morning();
  await morning();
  const each = gateway.emails.map(mail => `${mail.to} ${mail.subject}`).sort();
  assert.deepEqual(each, ['parent@example.test Riley is signed up: Desk Camp', 'parent@example.test Riley is signed up: Kick Camp',
    'second@example.test Riley is signed up: Desk Camp', 'second@example.test Riley is signed up: Kick Camp']);
  assert.deepEqual([await owed(), (await tasks()).length], [0, 0]);
});

// ---------------------------------------------------------------------------
// Never.
// ---------------------------------------------------------------------------

test('never for imports or anything saved another way, and never for old sign-ups when the switch is turned on', async () => {
  const event = await addEvent();
  const paid = await addEvent(PRICED);
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status, source) values ($1, $2, $3, 'registered', 'gymdesk_import')`, [event.id, MEMBER, FAMILY]);
  await morning();
  const off = { PAYMENT_RECEIPTS_ENABLED: '0' };
  assert.deepEqual((await family(event, { memberIds: [SIBLING] }, off)).body.registration.confirmation, { status: 'off', to: [] });
  assert.equal((await book(event, {}, off)).body.confirmation.status, 'off');
  assert.equal((await staff(event, { guest: { name: 'Lou Walker', email: 'lou@example.test' } }, off)).body.confirmation.status, 'off');
  assert.equal((await familyPay(paid, {}, off)).body.confirmation.status, 'off');
  await morning();
  assert.deepEqual((await family(event, { memberIds: [MEMBER, SIBLING] })).body.registration.confirmation.status, 'none', 'pressed again after it was turned on');
  await morning();
  assert.deepEqual([gateway.emails.length, await owed()], [0, 0]);
});

test('an email still owed when the switch is turned off is dropped, so turning it on writes about nothing old', async () => {
  gateway.mail = Array(9).fill('down');
  await family(await addEvent());
  gateway.mail = [];
  assert.equal(await owed(), 1);
  await morning({ PAYMENT_RECEIPTS_ENABLED: '0' });
  assert.equal(await owed(), 0);
  await morning();
  assert.equal(gateway.emails.length, 0);
});

test('never for belt tests, private lessons, birthday parties, or an event that is over or canceled', async () => {
  const base = { name: 'Kick Camp', event_type: 'camp', first_day: inDays(3), last_day: inDays(4), start_time: null, end_time: null, cancelled_at: null, instructor_id: null, rank_advancement: false, tournament: false };
  assert.equal(sendsSignupEmail(base), true);
  for (const over of [{ event_type: 'belt_test' }, { rank_advancement: true }, { event_type: 'other', name: 'March Belt Test' }, { instructor_id: 'x' }, { name: 'Private Lesson with Lee' },
    { event_type: 'party', name: "Sam's birthday party" }, { last_day: inDays(-1) }, { cancelled_at: new Date() }]) assert.equal(sendsSignupEmail({ ...base, ...over } as any), false, JSON.stringify(over));
  for (const over of [{ event_type: 'party', name: 'Holiday party' }, { event_type: 'pno' }, { event_type: 'tournament' }, { last_day: null }]) assert.equal(sendsSignupEmail({ ...base, ...over } as any), true, JSON.stringify(over));

  assert.equal((await staff(await addEvent({ event_type: 'belt_test', name: 'Belt Test' }))).body.confirmation.status, 'none');
  await morning();
  assert.equal(gateway.emails.length, 0);
  const paid = await staff(await addEvent({ event_type: 'belt_test', name: 'Belt Test', ...PRICED }), { memberId: SIBLING });
  await takeCash(paid.body.registrationId, SIBLING);
  assert.equal(gateway.emails.length, 1);
  assert.match(last().text, /Kick Camp: \$35\.00/, 'a belt test paid at the desk still gets its plain receipt');
  assert.doesNotMatch(last().text, /signed up/);
});

test('somebody who left before the email went out is not told they are signed up', async () => {
  gateway.mail = Array(9).fill('down');
  await family(await addEvent());
  await staff(await addEvent(PRICED), { memberId: SIBLING });
  gateway.mail = [];
  await pool.query(`update event_registrations set status = 'cancelled'`);
  await morning();
  assert.deepEqual([gateway.emails.length, await owed(), (await tasks()).length], [0, 0, 0]);
});

// ---------------------------------------------------------------------------
// When the email fails.
// ---------------------------------------------------------------------------

test('a mail service that fails never loses the sign-up: the morning job sends it once, or staff get one task', async () => {
  for (const [press, to] of [[family, 'parent@example.test'], [book, 'kim@example.test'], [staff, 'parent@example.test']] as const) {
    for (const trouble of ['busy', 'down', 'lost'] as const) {
      const event = await addEvent();
      gateway.emails.length = gateway.mailKeys.length = 0;
      gateway.mail = trouble === 'lost' ? ['lost', 'down', 'down', 'down'] : Array(9).fill(trouble);
      const res = await press(event);
      assert.equal((res.body.registration || res.body).confirmation.status, 'later', `${to} ${trouble}`);
      assert.deepEqual(await roster(event), ['registered']);
      gateway.mail = [];
      await morning();
      assert.deepEqual([mails(), await owed(), (await tasks()).length], [[to], 0, 0], `${to} ${trouble}`);
    }
  }
  gateway.emails.length = 0;
  gateway.mail = Array(30).fill('down');
  await family(await addEvent(), { memberIds: [MEMBER, SIBLING] });
  await morning();
  assert.deepEqual([gateway.emails.length, await owed()], [0, 0]);
  assert.deepEqual(await tasks(), [{ title: 'A sign-up email could not be sent',
    body: `Riley Sample, Morgan Sample: Kick Camp, ${DAY}, 8:00 AM to 12:00 PM. The email may not have gone out. Please tell the family the day, the time, and the place.` }]);
});

test('an address that does not work: the page says so, and staff get one task', async () => {
  await recordBounce(pool as any, 'parent@example.test');
  assert.deepEqual((await family(await addEvent())).body.registration.confirmation, { status: 'bounced', to: [] });
  await morning();
  assert.match((await tasks()).map(row => row.body).join('|'), /^Riley Sample: Kick Camp, [^|]*The email on file does not work\. Please tell the family the day, the time, and the place, and ask for an email that works\.$/);
});

test('an email that comes back from the mail service is a task about the sign-up, not about a receipt', async () => {
  await family(await addEvent());
  const secret = 'whsec_' + Buffer.from('pretend-secret').toString('base64');
  const rawBody = JSON.stringify({ type: 'email.bounced', data: { email_id: 'email-1', to: ['parent@example.test'], bounce: { type: 'Permanent' } } });
  const at = String(Math.floor(Date.now() / 1000));
  const sign = 'v1,' + createHmac('sha256', Buffer.from('pretend-secret')).update(`msg_1.${at}.${rawBody}`).digest('base64');
  const res = await handleEmailInbound({ rawBody, headers: { id: 'msg_1', timestamp: at, signature: sign }, env: { RESEND_WEBHOOK_SECRET: secret } as any, pool: pool as any });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual((await tasks()).map(row => row.title), ['A sign-up email came back']);
  assert.match((await tasks())[0].body, /^Riley Sample: Kick Camp, .*Please tell the family the day, the time, and the place, and save an email that works\.$/);
});

test('"spam", then staff turn newsletters back on, then Resend calls it a bounce: receipts and sign-up emails still go out', async () => {
  const hook = (type: string, more: object = {}) => {
    const rawBody = JSON.stringify({ type, data: { email_id: 'email-x', to: ['parent@example.test'], ...more } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = 'v1,' + createHmac('sha256', Buffer.from('test-secret')).update(`msg_1.${timestamp}.${rawBody}`).digest('base64');
    return handleEmailInbound({ rawBody, headers: { id: 'msg_1', timestamp, signature }, env: { RESEND_WEBHOOK_SECRET: 'whsec_' + Buffer.from('test-secret').toString('base64') }, pool });
  };
  for (const subType of ['Suppressed', 'OnAccountSuppressionList']) {
    await hook('email.complained');
    assert.equal(await newslettersStopped(pool, 'parent@example.test'), 'spam');
    assert.equal(await resumeNewsletters(pool, 'parent@example.test'), true);
    assert.equal((await hook('email.bounced', { bounce: { type: 'Permanent', subType } })).status, 200);
    assert.equal((await pool.query(`select 1 from message_suppressions`)).rowCount, 0, subType);
    assert.deepEqual((await family(await addEvent())).body.registration.confirmation, { status: 'sent', to: ['parent@example.test'] });
    const paid = await familyPay(await addEvent(PRICED));
    assert.equal(paid.status, 200);
    assert.match(String(last().text), /Paid/);
  }
  assert.deepEqual(mails(), Array(4).fill('parent@example.test'));
  // A mailbox that is really gone is still marked, and then nothing goes there.
  await hook('email.bounced', { bounce: { type: 'Permanent', subType: 'General' } });
  assert.deepEqual((await family(await addEvent())).body.registration.confirmation, { status: 'bounced', to: [] });
});

test('a note that cannot be saved never undoes the sign-up, and a slow mail service does not keep the page waiting', async () => {
  await pool.query(`create or replace function refuse_note() returns trigger language plpgsql as $$ begin if new.action = 'event_signup' then raise exception 'no room'; end if; return new; end $$`);
  await pool.query(`create trigger refuse_note before insert on audit_log for each row execute function refuse_note()`);
  try {
    const events = [await addEvent(), await addEvent(), await addEvent()];
    assert.equal((await family(events[0])).body.registration.registered, 1);
    assert.equal((await book(events[1])).status, 201);
    assert.equal((await staff(events[2])).status, 201);
    for (const event of events) assert.deepEqual(await roster(event), ['registered']);
  } finally { await pool.query(`drop trigger refuse_note on audit_log`); }
  assert.equal(await soonOr(new Promise(resolve => setTimeout(() => resolve('late'), 200)), 'page goes on', 10), 'page goes on');
  assert.equal(await soonOr(Promise.resolve('in time'), 'page goes on', 1000), 'in time');
});

// ---------------------------------------------------------------------------
// The words.
// ---------------------------------------------------------------------------

test('a reply reaches the school at all six, and a placeholder address gives the phone number instead', async () => {
  const inbox: Record<string, string> = { waunakee: 'waunakee@example.test', eastmad: 'eastmadison@example.test', verona: 'verona@example.test', deforest: 'deforest@example.test', goninjaW: 'contact@goninja.example.test', goninjaV: 'contact@goninja.example.test' };
  for (const school of SCHOOL_SENDERS) {
    const goNinja = school.brand === 'goninja';
    const own = { RESEND_FROM_LVLUP: '', [`RESEND_FROM_${school.envKey}`]: `${school.name} <${inbox[school.id]}>` };
    const add = (env: Env) => addEvent({ location_id: school.id, brand: school.brand }).then(event => ask(owner, 'POST', `/v1/events/${event.id}/register`, { memberId: MEMBER }, env));
    await add(own);
    assert.match([last().reply_to].flat().join(','), new RegExp(inbox[school.id].replace(/\./g, '\\.')), school.id);
    assert.match(last().from, new RegExp(inbox[school.id].replace(/\./g, '\\.')));
    assert.match(last().text, /Need to change something\? Just reply to this email\./);
    assert.doesNotMatch(last().text, /\(608\)/);
    assert.match(last().text, new RegExp(`Where: ${school.name}, \\d+ .*WI 5\\d{4}\\n[^]*- Team ${goNinja ? 'Go Ninja' : 'LVLUP'}$`), school.id);
    if (goNinja) assert.doesNotMatch(`${last().subject} ${last().text} ${last().html.replace(/src="[^"]*"/g, '')} ${last().from}`, /LVLUP/i);

    await add({ RESEND_FROM_LVLUP: '' });
    assert.ok(last().text.includes(`Need to change something? Call ${school.name} at ${schoolPhone(school.id)}.`), last().text);
    assert.doesNotMatch(last().text + last().html, /reply to this email|(tel):/i);
  }
});

test('a missing day, time, or place leaves the line out, and everything is escaped in the HTML', async () => {
  const at = (over: object) => eventWhen({ first_day: '2026-12-29', last_day: '2026-12-29', start_time: '08:00', end_time: '12:00', ...over });
  assert.deepEqual([at({}), at({ end_time: null }), at({ start_time: null }), at({ first_day: null }), at({ last_day: '2026-12-31', start_time: '13:30:00', end_time: 'later' })], [
    'Tuesday, December 29, 8:00 AM to 12:00 PM', 'Tuesday, December 29, 8:00 AM', 'Tuesday, December 29', null, 'Tuesday, December 29 to Thursday, December 31, 1:30 PM']);
  const event = await addEvent({ name: '<b>Kick</b> & "Camp"', starts_on: null, start_time: null, end_time: null, location_id: null });
  const res = await book(event, { child: '<img src=x>', name: 'Kim visit evil.example.com', locationId: 'waunakee' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.doesNotMatch(last().text, /When:|Where:|null|undefined|evil\.example/);
  assert.match(last().html, /&lt;b&gt;Kick&lt;\/b&gt; &amp;/);
  assert.doesNotMatch(last().html, /<b>Kick|<img src=x/);
  await staff(await addEvent({ event_type: 'tournament', name: 'Winter Open' }));
  assert.match(last().text, /When: /);
  assert.doesNotMatch(last().text, /Where: /, 'a tournament can be in another town, and the CRM does not know where');
});

test('two students with the same first name, an event for every Go Ninja school, and how it is listed for staff', async () => {
  await pool.query(`update members set first_name = 'Riley', last_name = 'Second' where id = $1`, [SIBLING]);
  try { await family(await addEvent(), { memberIds: [MEMBER, SIBLING] }); }
  finally { await pool.query(`update members set first_name = 'Morgan', last_name = 'Sample' where id = $1`, [SIBLING]); }
  assert.match(last().text, /Riley Sample and Riley Second are signed up/);
  await ask(owner, 'POST', `/v1/events/${(await addEvent({ location_id: null, brand: 'goninja' })).id}/register`, { memberId: MEMBER }, { RESEND_FROM_LVLUP: '' });
  assert.match(last().from, /^Go Ninja Waunakee </);
  assert.match(last().text, /- Team Go Ninja$/);
  const listed = (await ask(owner, 'GET', '/v1/messages/history?limit=10')).body;
  assert.match(JSON.stringify(listed), /Event sign-up/);
  assert.doesNotMatch(JSON.stringify(listed), /Payment receipt/);
});
