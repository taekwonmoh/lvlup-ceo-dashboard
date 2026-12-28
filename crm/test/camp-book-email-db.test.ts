/**
 * The booking email of a camp payment: off until an owner turns it on, one for each payment, to the person
 * who paid, and only ever Go Ninja. A pretend payment company and mail service, invented families.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { allowRefunds, gateway, pool } from './money-desk.ts';
import {
  addWeek, ask, buyer, clearCamps, closeCamps, code, dailyJobs, familyCode, front, kid, lead, newKey, night, notice, openCamps, orderRow, owner, pay, settle, STAFF, token,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_book_email'));
after(closeCamps);
beforeEach(async () => { await clearCamps(); await allowRefunds(); await pool.query(`delete from billing_staff_tasks`); await pool.query(`delete from message_suppressions`); gateway.emails.length = 0; gateway.mailKeys.length = 0; gateway.mail.length = 0; });

const WAIVER = 'I know that a ninja course has risks. '.repeat(10);
const put = (who: string, body: Record<string, unknown>, env?: Record<string, string>) => ask(who, 'PUT', `${STAFF}/booking`, { locationId: 'goninjaW', ...body }, env);
const turnOn = async () => assert.equal((await put(owner, { emailOn: true })).status, 200);
/** The booking emails that went out. The card receipt is another one. */
const booked = () => gateway.emails.filter(mail => / signed up for /.test(mail.subject));
const state = async (key: string) => (await orderRow(key)).book_email;
const tasks = async () => (await pool.query(`select title, body, status from billing_staff_tasks where idempotency_key like 'camp-email-not-sent:%'`)).rows;
const to = (mail: any) => [mail.to].flat();

test('it starts off: a payment sends the receipt and nothing else, and turning it on later is only for what comes', async () => {
  const at = await addWeek(), first = await pay({ children: [kid([at])] });
  assert.deepEqual([first.body.status, gateway.emails.length, booked().length, await state(first.key)], ['paid', 1, 0, 'off']);
  await turnOn();
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '1 hour'`);
  await dailyJobs();
  assert.equal(booked().length, 0, 'nobody who paid before is written to');
  const next = await pay({ children: [kid([at], { first: 'Sam' })], buyer: { name: 'Lee Sample', email: 'lee@example.test', phone: '608-555-0188' } });
  assert.deepEqual([booked().length, await state(next.key)], [1, 'sent']);
});

test('only an owner turns it on, each location has its own, and it is written down', async () => {
  for (const who of [lead, front]) {
    assert.deepEqual(code(await put(who, { emailOn: true })), [403, 'forbidden']);
    assert.equal((await ask(who, 'GET', `${STAFF}/booking?locationId=goninjaW`)).body.bookEmail, undefined);
  }
  assert.deepEqual(code(await put(owner, { emailOn: 'yes' })), [400, 'bad_switch']);
  const off = (await put(owner, { emailOn: true }, { EMAIL_DELIVERY_ENABLED: '0' }));
  assert.deepEqual(code(off), [409, 'email_not_ready']);
  await turnOn();
  const seen = async (at: string) => (await ask(owner, 'GET', `${STAFF}/booking?locationId=${at}`)).body.bookEmail;
  assert.deepEqual([(await seen('goninjaW')).on, (await seen('goninjaV')).on, (await seen('goninjaW')).whyNot], [true, false, null]);
  assert.match((await seen('goninjaW')).sample.text, /^Hi Jordan,/);
  assert.equal((await pool.query(`select 1 from audit_log where action = 'gn_book_email_switch' and actor_email = 'owner@example.test' and at > now() - interval '1 minute'`)).rowCount! > 0, true);
  assert.equal((await put(owner, { emailOn: false })).body.bookEmail.on, false);
  const at = await addWeek({ locationId: 'goninjaV' });
  await turnOn();
  await pay({ children: [kid([at])], locationId: 'goninjaV' });
  assert.equal(booked().length, 0, 'Verona is still off');
});

test('the words: children, program, dates, place, what was paid, the waiver, the private page, and how to change it', async () => {
  await turnOn();
  await put(owner, { waiverText: WAIVER });
  const week = await addWeek({ name: 'Summer Camp Week 3', on: '2027-06-28' }), pno = await addWeek({ kind: 'parent_night_out', name: 'Parent Night Out', on: '2027-08-06' });
  const paid = await pay({ children: [kid([week]), kid([week, pno], { ref: 'b', first: 'Sam', birthDate: '2016-05-02' })] });
  assert.equal(paid.body.status, 'paid', JSON.stringify(paid.body.error));
  const [mail] = booked();
  assert.deepEqual([booked().length, to(mail), mail.from], [1, [buyer.email], 'Go Ninja <desk@example.test>']);
  assert.equal(mail.subject, 'Riley and Sam are signed up for Summer Camp and Parent Night Out');
  for (const words of [
    'Hi Jordan,', 'Riley and Sam are signed up at Go Ninja Waunakee.', '- Summer Camp Week 3: ', '7:45 AM to 4:30 PM', '- Parent Night Out: ', 'The first day is Monday, June 28 at 7:45 AM.', '1100 Frank H Street',
    `$${(paid.body.confirmation.totalCents / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`, 'please sign the waiver for Riley and Sam', paid.body.confirmation.familyLink, 'ask to move to another date', 'free credit',
    'Summer Camp: Take your child off 14 or more days before the first day', 'Parent Night Out: Cancel 24 hours or more', 'reply to this email or text (608) 200-5253',
  ]) assert.ok(mail.text.includes(words), `${words}\n\n${mail.text}`);
  // Go Ninja only, nothing to call, and nothing that is only for staff or only on the private page.
  const all = JSON.stringify(mail);
  for (const never of [/lvlup/i, /\bcall\b/i, new RegExp(['t', 'e', 'l'].join('') + ':', 'i'), /602-4300/, /undefined|null|NaN/, /Peanuts/, /Pat Sample/, /608-555/, /2017-05-02/, /Riley Sample/]) assert.doesNotMatch(mail.text + mail.subject + mail.from, never);
  assert.doesNotMatch(all, /html/);
});

test('without an online waiver a parent signs at the desk, and a waiver that is signed is not asked for', async () => {
  await turnOn();
  const at = await addWeek({ name: 'Summer Camp Week 1' });
  await pay({ children: [kid([at])] });
  assert.match(booked()[0].text, /A parent signs the waiver for Riley at the front desk on the first day\. This is your private page:/);
  assert.equal(booked()[0].subject, 'Riley is signed up for Summer Camp Week 1');
  assert.doesNotMatch(booked()[0].text, /free credit/, 'Summer Camp has none');
  const version = (await put(owner, { waiverText: WAIVER })).body.waiverVersion;
  const signed = await pay({ children: [kid([at], { first: 'Sam' })], waiver: { version, signerName: 'Lee Sample', agreed: true }, buyer: { name: 'Lee Sample', email: 'lee@example.test', phone: '608-555-0188' } });
  assert.equal(signed.body.status, 'paid', JSON.stringify(signed.body.error));
  assert.match(booked()[1].text, /The waiver is signed\. This is your private page:/);
});

test('one payment, one email: the same press again, a page that asks again, and the morning job', async () => {
  await turnOn();
  const at = await addWeek(), key = newKey(), cart = { key, children: [kid([at])] };
  await Promise.all([pay(cart), pay(cart)]);
  await pay(cart);
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '1 hour'`);
  for (const _ of [1, 2]) await dailyJobs();
  assert.deepEqual([booked().length, await state(key)], [1, 'sent']);
});

test('the desk books for a caller: the family gets it, and a caller without an email gets none', async () => {
  await turnOn();
  const at = await addWeek();
  const desk = async (email: string, first: string) => {
    const cart = { locationId: 'goninjaW', key: newKey(), buyer: { name: 'Kim Sample', email, phone: '608-555-0190' }, children: [kid([at], { first })], agreed: true, opaqueData: token };
    const quote = await ask(front, 'POST', `${STAFF}/orders/quote`, cart);
    const paid = await ask(front, 'POST', `${STAFF}/orders`, { ...cart, expectedTotalCents: quote.body.totalCents });
    assert.equal(paid.body.status, 'paid', JSON.stringify(paid.body));
    return cart.key;
  };
  const one = await desk('kim@example.test', 'Kai'), none = await desk('contact@letsgoninja.com', 'Jo');
  assert.deepEqual([booked().map(to), await state(one), await state(none)], [[['kim@example.test']], 'sent', 'no_email']);
  assert.deepEqual(await tasks(), []);
});

test('the answer of the bank was lost: no email until somebody knows, then the morning job sends one', async () => {
  await turnOn();
  const at = await addWeek();
  for (const how of ['staff', 'notice'] as const) {
    gateway.answer = 'drop';
    const lost = await pay({ children: [kid([at], { first: how === 'staff' ? 'Riley' : 'Sam' })] });
    gateway.answer = 'approve';
    assert.deepEqual([lost.body.status, booked().length, await state(lost.key)], ['checking', how === 'staff' ? 0 : 1, null]);
    if (how === 'staff') await settle(lost.key, '40099990076'); else await notice(lost.key);
    assert.equal((await orderRow(lost.key)).status, 'paid');
    await dailyJobs();
    assert.equal(await state(lost.key), 'sent');
  }
  assert.equal(booked().length, 2);
});

test('a declined card sends nothing', async () => {
  await turnOn();
  gateway.answer = 'decline';
  const no = await pay({ children: [kid([await addWeek()])] });
  gateway.answer = 'approve';
  assert.deepEqual([no.status, booked().length, await state(no.key)], [402, 0, null]);
});

test('the mail service is down: the payment stands, the morning job tries once more, and then the desk hears of it', async () => {
  await turnOn();
  const at = await addWeek();
  gateway.mail.push(...Array<'down'>(6).fill('down'));
  const paid = await pay({ children: [kid([at])] });
  gateway.mail.length = 0;
  assert.deepEqual([paid.body.status, booked().length, await state(paid.key), (await tasks()).length], ['paid', 0, null, 0]);
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '1 hour'`);
  await dailyJobs();
  assert.deepEqual([booked().length, await state(paid.key)], [1, 'sent']);

  // An address that bounced before: the desk gets one note, and nothing is sent.
  await pool.query(`insert into message_suppressions (channel, address, reason) values ('email', 'lee@example.test', 'bounced')`);
  const other = await pay({ children: [kid([at], { first: 'Sam' })], buyer: { name: 'Lee Sample', email: 'lee@example.test', phone: '608-555-0188' } });
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '1 hour'`);
  for (const _ of [1, 2]) await dailyJobs();
  assert.deepEqual([booked().length, await state(other.key)], [1, 'bounced']);
  assert.deepEqual((await tasks()).map(row => [row.title, row.status]), [['A camp booking email could not be sent', 'open']]);
  assert.match((await tasks())[0].body, /^Lee Sample paid for Sam\. The email address does not work\./);
});

test('paid, and no spot was left: the email waits until the desk gives a date', async () => {
  await turnOn();
  const full = await addWeek({ spots: 1, name: 'Week full' }), other = await addWeek({ name: 'Week free', from: 67 });
  gateway.answer = 'drop';
  const lost = await pay({ children: [kid([full])] });
  gateway.answer = 'approve';
  await settle(lost.key, false);
  await pool.query(`update gn_orders set held_until = now() - interval '1 minute'`);
  await pay({ children: [kid([full], { first: 'Sam' })], buyer: { name: 'Lee Sample', email: 'lee@example.test', phone: '608-555-0188' } });
  await notice(lost.key);
  await dailyJobs();
  const order = await orderRow(lost.key);
  assert.deepEqual([order.status, booked().map(to), order.book_email], ['paid', [['lee@example.test']], null]);
  const itemId = (await pool.query(`select id::text as id from gn_order_items where order_id = $1`, [order.id])).rows[0].id;
  const given = await ask(owner, 'POST', `${STAFF}/orders/${order.id}/place`, { itemId, sessionId: other });
  assert.equal(given.status, 200, JSON.stringify(given.body));
  await dailyJobs();
  assert.deepEqual([booked().length, booked()[1].subject, await state(lost.key)], [2, 'Riley is signed up for Week free', 'sent']);
});

test('before migration 225 ran: booking works, no email goes out, and the switch says why', async () => {
  await pool.query(`alter table gn_settings rename column book_email_on to book_email_on_later`);
  await pool.query(`alter table gn_orders rename column book_email to book_email_later`);
  try {
    const at = await addWeek(), paid = await pay({ children: [kid([at])] });
    assert.deepEqual([paid.body.status, booked().length], ['paid', 0]);
    await dailyJobs();
    assert.equal(booked().length, 0);
    const seen = await ask(owner, 'GET', `${STAFF}/booking?locationId=goninjaW`);
    assert.deepEqual([seen.body.bookEmail.on, seen.body.bookEmail.whyNot], [false, 'The database is not ready for this email yet.']);
    assert.deepEqual(code(await put(owner, { emailOn: true })), [409, 'email_not_ready']);
  } finally {
    await pool.query(`alter table gn_settings rename column book_email_on_later to book_email_on`);
    await pool.query(`alter table gn_orders rename column book_email_later to book_email`);
  }
});

test('the list of messages names it, and shows no link', async () => {
  await turnOn();
  const paid = await pay({ children: [kid([await night(200)])] });
  const list = await ask(owner, 'GET', '/v1/messages/history');
  const row = list.body.items.find((one: any) => /Camp booking confirmation/.test(JSON.stringify(one)));
  assert.ok(row, JSON.stringify(list.body).slice(0, 300));
  assert.ok(!JSON.stringify(list.body).includes(familyCode(paid)));
});
