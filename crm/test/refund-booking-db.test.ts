/**
 * "After the refund", with the real refund window, the real staff API, a real test database, and a
 * pretend Authorize.net: the money goes back once, then the booking as it was chosen, and what is
 * left when a step fails. Events and parties here. Camps are in gn-booking-ui-db.test.ts. No network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { sweepUnrecordedRefunds } from '../src/money-back.ts';
import { allowRefunds, coach, desk, FAMILY, gateway, manager, MEMBER, parent, pool, TODAY } from './money-desk.ts';
import { addSlot, ask as askParty, clearParties, closeParties, front, lead, openParties, otherLead, owner, parties, pay, slotRow } from './party-desk.ts';

const FLAGS = { EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', CARD_ON_FILE_ENABLED: '1' };
const ask = (who: string, method: string, path: string, body?: unknown) => askParty(who, method, path, body, FLAGS);
const SIBLING = '00000000-0000-4000-8000-0000000000c3';
const THIRD = '00000000-0000-4000-8000-0000000000c4';
const token = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'eyJ0b2tlbiI6Im9uY2UifQ==' };
const inDays = (days: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
const files = ['refund-booking.js', 'transactions-desk.js'].map(name => readFileSync(fileURLToPath(new URL('../ui/' + name, import.meta.url)), 'utf8'));
let n = 0;
const newKey = () => `refund-booking-${String(++n).padStart(6, '0')}`;

async function addEvent(over: Record<string, unknown> = {}): Promise<{ id: string }> {
  const row: Record<string, unknown> = {
    slug: `winter-camp-${++n}`, name: 'Winter Camp', brand: 'lvlup', location_id: 'waunakee', event_type: 'camp', starts_on: inDays(20), capacity: 10, registered: 0,
    price_cents: 5000, member_price_cents: 5000, non_member_price_cents: 6500, published: true, ...over,
  };
  const keys = Object.keys(row);
  return (await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id`, Object.values(row))).rows[0];
}
const settled = () => { for (const txn of gateway.transactions.values()) txn.status = 'settledSuccessfully'; };
async function payEvent(event: { id: string }, memberIds: string[], total: number) {
  const res = await ask(parent, 'POST', '/v1/family/event-checkout/pay', { eventId: event.id, memberIds, key: newKey(), opaqueData: token, expectedTotalCents: total });
  assert.equal(res.body.status, 'paid', JSON.stringify(res.body));
  settled();
}
const spot = async (event: { id: string }, memberId: string) => (await pool.query(`select id::text as id, status from event_registrations where event_id = $1 and member_id = $2`, [event.id, memberId])).rows[0];
const seats = async (event: { id: string }) => Number((await pool.query(`select registered from events where id = $1`, [event.id])).rows[0].registered);
const tasks = async () => (await pool.query(`select title, body, status from billing_staff_tasks where status = 'open' order by created_at`)).rows;
const openNotes = async () => (await ask(owner, 'GET', '/v1/billing/payment-tasks')).body.tasks as any[];
const sentBack = () => gateway.moneySent().filter((txn: any) => txn.refTransId) as any[];
const later = () => pool.query(`update billing_gateway_claims set created_at = now() - interval '20 minutes', updated_at = now() - interval '20 minutes'`);
const paidRow = async (who = owner) => (await ask(who, 'GET', '/v1/billing/transactions?limit=50')).body.transactions.find((row: any) => row.type === 'payment');
const bookings = async (who: string, ref: string) => (await ask(who, 'GET', `/v1/billing/payments/${ref}/bookings`));

/** The window for one login. `over` answers a request in place of the API. */
function open(who: string, over: (method: string, path: string) => any = () => undefined) {
  let clock = 0;
  class Clock extends Date { static now() { return Date.now() + clock; } }
  const root: any = { crypto: globalThis.crypto, scrollTo() {} };
  const fields: Record<string, any> = {};
  const calls: string[] = [];
  const context = vm.createContext({ globalThis: root, document: { getElementById: (id: string) => fields[id] || null }, Date: Clock, Intl, Uint8Array, URLSearchParams, encodeURIComponent });
  for (const file of files) vm.runInContext(file, context);
  let waiting = 0;
  const ctx: any = {
    live: true, token: () => 'token-1', render() {}, toast() {}, memberChanged() {}, school: (id: string) => ({ name: id }), schoolId: () => 'waunakee', icon: () => '',
    esc: (value: unknown) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'), money: (cents: number) => '$' + (cents / 100).toFixed(2),
    api: async (path: string, options: any = {}) => {
      const method = options.method || 'GET';
      calls.push(`${method} ${path.split('?')[0].split('/').slice(-1)[0]}`);
      waiting += 1;
      try {
        const fake = await over(method, path);
        if (fake) return fake;
        const reply = await ask(who, method, path, options.body && JSON.parse(JSON.stringify(options.body)));
        return { ok: reply.status < 300, status: reply.status, body: JSON.parse(JSON.stringify(reply.body)) };
      } finally { waiting -= 1; }
    },
  };
  const tx = root.CrmTransactions;
  const settle = async () => { for (let quiet = 0; quiet < 3;) { await new Promise(resolve => setTimeout(resolve, 5)); quiet = waiting ? 0 : quiet + 1; } };
  const text = () => String(tx.dialog(ctx)).replace(/<[^>]+>/g, ' ').replace(/’/g, "'").replace(/\s+/g, ' ');
  // Whoever presses has read what the window said before.
  const press = async (act: string, attrs: Record<string, string> = {}) => { clock += 1000; tx.handle(act, { getAttribute: (key: string) => attrs[key] ?? null }, ctx); await settle(); return text(); };
  return {
    calls, text, press, fields, html: () => String(tx.dialog(ctx)), posts: () => calls.filter(call => call.startsWith('POST')).map(call => call.slice(5)),
    choose: (id: string, to: string) => press('rb-choice', { 'data-id': id, 'data-to': to }),
    /** Opens the window and changes nothing in it. */
    look: async (row: any) => {
      assert.equal(await tx.openRefund(ctx, { paymentRef: row.paymentRef, invoiceNumber: row.invoiceNumber, locationId: row.locationId }), '');
      await settle();
      return String(tx.dialog(ctx));
    },
    start: async (row: any, dollars: string, reason = 'Sick') => {
      assert.equal(await tx.openRefund(ctx, { paymentRef: row.paymentRef, invoiceNumber: row.invoiceNumber, locationId: row.locationId }), '');
      await settle();
      fields['tx-refund-amount'] = { value: dollars };
      fields['tx-refund-reason'] = { value: reason };
      return press('tx-refund-review');
    },
  };
}

before(async () => {
  await openParties('crm_refund_booking');
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $2, 'waunakee', 'Morgan', 'Sample', 'active'), ($3, $2, 'waunakee', 'Jamie', 'Sample', 'active')`, [SIBLING, FAMILY, THIRD]);
});
after(closeParties);
beforeEach(async () => {
  await clearParties();
  for (const table of ['event_registrations', 'event_orders', 'events', 'leads', 'payment_profile_links', 'payment_profiles', 'billing_staff_tasks', 'audit_log']) await pool.query(`delete from ${table}`);
  await pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 300, card_fee_fixed_cents = 0 where location_id = 'waunakee'`);
  await pool.query(`insert into event_payment_settings (location_id, take_payment_online) values ('waunakee', true) on conflict (location_id) do update set take_payment_online = true`);
  await allowRefunds();
});

test('an event, all of it back, and the booking canceled: one refund, one free spot, one line of history, no extra email, no task', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER], 5150);
  const { id } = await spot(event, MEMBER);
  const row = await paidRow(manager);
  assert.deepEqual((await bookings(manager, row.paymentRef)).body.bookings.map((b: any) => [b.kind, b.id, b.eventId, b.name, b.what, b.partCents, b.waitlisted, b.mayCancel]), [['event', id, event.id, 'Riley Sample', 'Winter Camp', 5150, false, true]]);
  const mails = gateway.emails.length;
  const page = open(manager);
  await page.start(row, '51.50');
  assert.match(page.text(), /After the refund What happens to the booking\?/);
  await page.press('tx-refund-send');
  assert.deepEqual([page.posts(), (await spot(event, MEMBER)).status], [[], 'registered'], 'not before somebody answered');
  await page.choose(id, 'cancel');
  await page.press('tx-refund-send');
  assert.deepEqual(page.posts(), ['refund', 'cancel']);
  assert.match(page.text(), /\$51\.50 was refunded\. .*Riley is off the list of Winter Camp\. The spot is open again\./);
  assert.deepEqual([(await spot(event, MEMBER)).status, await seats(event), sentBack().length, await tasks()], ['cancelled', 0, 1, []]);
  assert.equal((await pool.query(`select count(*)::int as n from audit_log where action = 'registration_cancelled'`)).rows[0].n, 1);
  assert.ok(gateway.emails.length - mails <= 1, 'the refund receipt, as before, and nothing about the cancel');
  assert.deepEqual((await bookings(manager, row.paymentRef)).body.bookings, []);
});

test('kept on the schedule: the money goes back, the spot stays, and nobody gets a task about it', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER], 5150);
  const page = open(owner);
  await page.start(await paidRow(), '51.50');
  await page.choose((await spot(event, MEMBER)).id, 'keep');
  assert.match(await page.press('tx-refund-send'), /was refunded\. .*Riley stays on the list of Winter Camp\./);
  assert.deepEqual([(await spot(event, MEMBER)).status, await seats(event), await tasks(), sentBack().length], ['registered', 1, [], 1]);
});

test('two children: one comes off and one stays, and a part comes off the one who was taken off', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER, SIBLING], 10300);
  const [riley, morgan] = [await spot(event, MEMBER), await spot(event, SIBLING)];
  const page = open(owner);
  assert.match(await page.start(await paidRow(), '51.50'), /Choose for each one\..*Only a part of the money goes back/);
  await page.choose(morgan.id, 'cancel');
  assert.match(await page.press('tx-refund-send'), /Riley stays on the list of Winter Camp\. Morgan is off the list of Winter Camp\. The spot is open again\./);
  assert.deepEqual([(await spot(event, MEMBER)).status, (await spot(event, SIBLING)).status, await seats(event)], ['registered', 'cancelled', 1]);
  const back = (await pool.query(`select description, total_cents from manual_payments where entry_type = 'refund'`)).rows;
  assert.deepEqual(back, [{ description: 'Winter Camp, Morgan Sample', total_cents: -5150 }], 'not off the money of Riley, who still comes');
  const told = gateway.emails.at(-1)!;
  assert.match(told.text, /Refund: \$51\.50/);
  assert.match(told.text, /For: Winter Camp, Morgan Sample/);
  assert.doesNotMatch(told.text + told.html, /Riley/, 'the refund email names nobody whose money stayed');
  assert.deepEqual(await tasks(), []);
  // The rest, for Riley, is a new question.
  const rest = open(owner);
  await rest.start(await paidRow(), '51.50');
  assert.match(await rest.press('tx-refund-send'), /Choose what happens to Riley's booking first/);
  await rest.choose(riley.id, 'cancel');
  await rest.press('tx-refund-send');
  assert.deepEqual([await seats(event), sentBack().length, await tasks()], [0, 2, []]);
});

test('two children and one is off the list already: the window picks that one, fills in that part, and takes it off that part alone', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER, SIBLING], 10300);
  const [riley, morgan] = [await spot(event, MEMBER), await spot(event, SIBLING)];
  let row = await paidRow();
  assert.deepEqual(row.people.map((one: any) => [one.lineNo, one.name, one.leftCents, one.off, one.held]), [[1, 'Riley Sample', 5150, false, false], [2, 'Morgan Sample', 5150, false, false]]);
  // Both still come: the window opens as it always did, and now also says who can be chosen.
  const before = open(owner);
  let html = await before.look(row);
  assert.match(html, /Who is this for\?.*Riley Sample.*\$51\.50 is for this person.*Morgan Sample.*The whole payment.*Another amount/s);
  assert.match(html, /class="tx-part on"[^>]*data-id="any"/, 'nobody is picked for them');
  assert.match(html, /id="tx-refund-amount"/);

  assert.equal((await ask(owner, 'POST', `/v1/events/${event.id}/registrations/${riley.id}/cancel`, { refundOwed: true })).status, 200);
  row = await paidRow();
  assert.deepEqual(row.people.map((one: any) => one.off), [true, false]);
  const page = open(owner);
  html = await page.look(row);
  assert.match(html, /Riley Sample<\/strong><span>Off the list already\. \$51\.50 is for this person\./);
  assert.match(html, /class="tx-part on"[^>]*data-id="1"/, 'the one who is off the list is picked');
  assert.match(html, /id="tx-refund-amount"[^>]*value="51\.50"/, 'and that part is filled in');
  page.fields['tx-refund-reason'] = { value: 'Could not come' };
  const asked = await page.press('tx-refund-review');
  assert.match(asked, /Give back \$51\.50.*For Riley Sample\..*After the refund Riley is off the list already, so nothing about the booking changes\. Morgan stays on the list of Winter Camp\./);
  assert.doesNotMatch(asked, /Cancel the booking|Keep it on the schedule/, 'nothing to choose for somebody who is off already');
  await page.press('tx-refund-send');
  assert.deepEqual((await pool.query(`select description, total_cents from manual_payments where entry_type = 'refund'`)).rows, [{ description: 'Winter Camp, Riley Sample', total_cents: -5150 }]);
  assert.deepEqual([(await spot(event, SIBLING)).status, await seats(event), sentBack().length, await tasks()], ['registered', 1, 1, []]);

  // Later the other one cannot come either. Staff choose that child, and only that booking is asked about.
  row = await paidRow();
  assert.deepEqual(row.people.map((one: any) => [one.leftCents, one.off]), [[0, true], [5150, false]]);
  const rest = open(owner);
  html = await rest.look(row);
  assert.match(html, /class="tx-part on"[^>]*data-id="2"/, 'the only one with money left');
  rest.fields['tx-refund-reason'] = { value: 'Sick' };
  assert.match(await rest.press('tx-refund-review'), /For Morgan Sample\..*After the refund What happens to the booking\?/);
  await rest.choose(morgan.id, 'cancel');
  assert.match(await rest.press('tx-refund-send'), /Morgan is off the list of Winter Camp\. The spot is open again\./);
  assert.deepEqual([await seats(event), sentBack().length, await tasks()], [0, 2, []]);
});

test('staff choose the child who still comes: that part alone, and the booking of that child alone', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER, SIBLING], 10300);
  const morgan = await spot(event, SIBLING);
  const page = open(owner);
  await page.look(await paidRow());
  let html = await page.press('tx-refund-part', { 'data-id': '2' });
  assert.match(page.html(), /id="tx-refund-amount"[^>]*value="51\.50".*Up to \$51\.50/s);
  page.fields['tx-refund-amount'] = { value: '60.00' };
  page.fields['tx-refund-reason'] = { value: 'Sick' };
  html = await page.press('tx-refund-review');
  assert.match(page.html(), /id="tx-refund-amount"/, 'more than the part of that child is not sent');
  page.fields['tx-refund-amount'] = { value: '51.50' };
  html = await page.press('tx-refund-review');
  assert.match(html, /For Morgan Sample\..*What happens to the booking\?/);
  assert.doesNotMatch(html.split('After the refund')[1], /Riley/, 'the other child is not asked about');
  assert.match(await page.press('tx-refund-send'), /Choose what happens to Morgan's booking first/);
  await page.choose(morgan.id, 'cancel');
  await page.press('tx-refund-send');
  assert.deepEqual((await pool.query(`select description, total_cents from manual_payments where entry_type = 'refund'`)).rows, [{ description: 'Winter Camp, Morgan Sample', total_cents: -5150 }]);
  assert.deepEqual([(await spot(event, MEMBER)).status, (await spot(event, SIBLING)).status, await seats(event), await tasks()], ['registered', 'cancelled', 1, []]);
  // A page from before this, or any other caller, sends no person: it works as it did.
  const row = await paidRow();
  const res = await ask(owner, 'POST', `/v1/billing/payments/${row.paymentRef}/refund`, { amountCents: 1000, wentBackCents: 5150, reason: 'Late', idempotencyKey: newKey(), confirm: true });
  assert.equal(res.status, 201, JSON.stringify(res.body));
});

test('more than the part of the child who is taken off: their part goes back first, and only the rest comes off the one who stays', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER, SIBLING], 10300);
  const [riley, morgan] = [await spot(event, MEMBER), await spot(event, SIBLING)];
  const page = open(owner);
  await page.start(await paidRow(), '60.00');
  await page.choose(riley.id, 'cancel');
  await page.choose(morgan.id, 'keep');
  await page.press('tx-refund-send');
  assert.deepEqual([(await spot(event, MEMBER)).status, (await spot(event, SIBLING)).status, sentBack().length], ['cancelled', 'registered', 1]);
  const back = (await pool.query(`select description, total_cents from manual_payments where entry_type = 'refund' order by line_no`)).rows;
  assert.deepEqual(back, [{ description: 'Winter Camp, Riley Sample', total_cents: -5150 }, { description: 'Winter Camp, Morgan Sample', total_cents: -850 }]);
  assert.match(gateway.emails.at(-1)!.text, /For: Winter Camp, Riley Sample, Winter Camp, Morgan Sample/, 'a part of both went back');
  assert.deepEqual((await ask(owner, 'GET', `/v1/events/${event.id}/registrations/${morgan.id}/cancel`)).body.refund, { amountCents: 4300 }, 'the roster offers the rest of the part of Morgan');
  assert.deepEqual(await tasks(), [], 'nothing of the part of Riley is still at the school');
});

test('one came off before, one comes off now, one stays: the one who stays is the last to be touched', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER, SIBLING, THIRD], 15450);
  const [riley, morgan] = [await spot(event, MEMBER), await spot(event, SIBLING)];
  assert.equal((await ask(owner, 'POST', `/v1/events/${event.id}/registrations/${riley.id}/cancel`, { refundOwed: true })).status, 200);
  const send = async (amountCents: number, wentBackCents: number, takesOff: string[]) => {
    const row = await paidRow();
    const res = await ask(owner, 'POST', `/v1/billing/payments/${row.paymentRef}/refund`, { amountCents, wentBackCents, takesOff, reason: 'Sick', idempotencyKey: newKey(), confirm: true });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return (await pool.query(`select description, sum(total_cents)::int as cents from manual_payments where entry_type = 'refund' group by description, line_no order by line_no`)).rows.map(line => [line.description.split(', ')[1], line.cents]);
  };
  assert.deepEqual(await send(6000, 0, [morgan.id]), [['Riley Sample', -850], ['Morgan Sample', -5150]]);
  assert.deepEqual(await send(5000, 6000, [morgan.id]), [['Riley Sample', -5150], ['Morgan Sample', -5150], ['Jamie Sample', -700]]);
});

test('refused by the server: the booking is as it was', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER], 5150);
  const page = open(owner);
  await page.start(await paidRow(), '51.50');
  await page.choose((await spot(event, MEMBER)).id, 'cancel');
  gateway.answer = 'decline';
  assert.match(await page.press('tx-refund-send'), /Nothing was refunded\..*Nothing about the booking changed\./);
  assert.deepEqual([page.posts(), (await spot(event, MEMBER)).status, await seats(event), await tasks()], [['refund'], 'registered', 1, []]);
});

test('no clear answer from Authorize.net: the booking waits, and when the money is found to be back a task says what is left to do', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER], 5150);
  const { id } = await spot(event, MEMBER);
  const page = open(owner);
  await page.start(await paidRow(), '51.50');
  await page.choose(id, 'cancel');
  gateway.answer = 'drop';
  assert.match(await page.press('tx-refund-send'), /Your choice waits: Riley comes off the list of Winter Camp\. If the money went back, a note in Billing, under Payments to fix, says that the booking still has to be canceled\./);
  assert.deepEqual([page.posts(), (await spot(event, MEMBER)).status, await tasks()], [['refund'], 'registered', []]);
  gateway.answer = 'approve';
  await later();
  const key = (await pool.query(`select idempotency_key from billing_gateway_claims where kind = 'refund'`)).rows[0].idempotency_key;
  const paidId = [...gateway.transactions.keys()][0];
  gateway.transactions.set('40099999999', { status: 'refundSettledSuccessfully', amount: '51.50', login: 'login-waunakee', refTransId: paidId });
  const said = await ask(owner, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent(key)}`, { outcome: 'charged', transactionId: '40099999999', confirm: true });
  assert.equal(said.body.settled, true, JSON.stringify(said.body));
  assert.deepEqual((await tasks()).map(task => [task.title, task.body]), [['Refunded, and still on an event roster', 'Riley Sample was refunded for Winter Camp and is still on the roster. Open the event and press Cancel beside their name. If they are still coming, press Done here.']]);
  await ask(owner, 'POST', `/v1/events/${event.id}/registrations/${id}/cancel`, {});
  assert.deepEqual([await tasks(), await seats(event)], [[], 0], 'the cancel closes it');
});

test('the money went back and the cancel did not: a task waits, only the cancel is tried again, and one refund was sent', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER], 5150);
  let broken = true;
  const page = open(owner, (method, path) => (broken && method === 'POST' && path.endsWith('/cancel') ? { ok: false, status: 0, offline: true, body: null } : undefined));
  await page.start(await paidRow(), '51.50');
  await page.choose((await spot(event, MEMBER)).id, 'cancel');
  assert.match(await page.press('tx-refund-send'), /The money went back\. The booking is still on the schedule\./);
  assert.deepEqual([(await spot(event, MEMBER)).status, (await tasks()).length], ['registered', 1]);
  broken = false;
  assert.match(await page.press('tx-refund-cancel'), /Riley is off the list of Winter Camp/);
  assert.deepEqual([await seats(event), await tasks(), sentBack().length, page.posts()], [0, [], 1, ['refund', 'cancel', 'cancel']]);
});

test('two people have the window open: the second is told, nothing is sent twice, and the choice of the first stands', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER], 5150);
  const { id } = await spot(event, MEMBER);
  const row = await paidRow();
  const [one, two] = [open(owner), open(manager)];
  await one.start(row, '51.50');
  await two.start(row, '51.50');
  await one.choose(id, 'keep');
  await two.choose(id, 'cancel');
  await one.press('tx-refund-send');
  await two.press('tx-refund-send');
  assert.deepEqual([sentBack().length, two.posts(), (await spot(event, MEMBER)).status], [1, ['refund'], 'registered']);
  assert.doesNotMatch(two.text(), /was refunded\./);

  // Both at the same moment.
  const again = await addEvent();
  await payEvent(again, [MEMBER], 5150);
  const now = await paidRow(), ids = await spot(again, MEMBER);
  const [a, b] = [open(owner), open(manager)];
  for (const page of [a, b]) { await page.start(now, '51.50'); await page.choose(ids.id, 'cancel'); }
  await Promise.all([a.press('tx-refund-send'), b.press('tx-refund-send')]);
  assert.deepEqual([sentBack().length, await seats(again), [a, b].filter(page => page.posts().includes('cancel')).length], [2, 0, 1]);
});

test('paid at the register: the same question, and the waitlist and the others are left alone', async () => {
  const event = await addEvent();
  const id = (await ask(desk, 'POST', `/v1/events/${event.id}/register`, { memberId: MEMBER })).body.registrationId as string;
  await ask(desk, 'POST', `/v1/events/${event.id}/register`, { memberId: SIBLING });
  await pool.query(
    `insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, tax_cents, fee_cents, status, kind, description, ref_id, qty, line_no, method, method_label, source, recorded_by, claim_key)
     values (gen_random_uuid(), 'waunakee', $1, $2, $3::date, 5000, 0, 0, 'paid', 'events', 'Winter Camp', $4, 1, 1, 'cash', 'Cash', 'pos', 'owner@example.test', $5)`, [MEMBER, FAMILY, TODAY, id, newKey()]);
  const page = open(owner);
  assert.match(await page.start(await paidRow(), '50'), /Record \$50\.00 given back\?.*After the refund/);
  await page.choose(id, 'cancel');
  assert.match(await page.press('tx-refund-send'), /\$50\.00 is recorded as given back\. .*Riley is off the list of Winter Camp/);
  assert.deepEqual([(await spot(event, MEMBER)).status, (await spot(event, SIBLING)).status, await seats(event), await tasks()], ['cancelled', 'registered', 1, []]);
});

test('no question for what is over or for other payments, and a page from before this refunds as it did', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER], 5150);
  const row = await paidRow();
  assert.equal((await ask(owner, 'POST', `/v1/billing/payments/${row.paymentRef}/refund`, { amountCents: 5150, reason: 'Old page', confirm: true, idempotencyKey: newKey(), wentBackCents: 0 })).status, 201);
  assert.deepEqual([(await spot(event, MEMBER)).status, await tasks()], ['registered', []]);
  assert.equal((await bookings(owner, row.paymentRef)).body.bookings.length, 1);
  await pool.query(`update events set starts_on = $2, ends_on = $2 where id = $1`, [event.id, inDays(-1)]);
  assert.deepEqual((await bookings(owner, row.paymentRef)).body.bookings, []);
  await pool.query(`update events set starts_on = $2, ends_on = $3 where id = $1`, [event.id, inDays(-1), TODAY]);
  assert.equal((await bookings(owner, row.paymentRef)).body.bookings.length, 1, 'the last day counts');
  const tuition = (await pool.query(
    `insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, tax_cents, fee_cents, status, kind, description, qty, line_no, method, method_label, source, recorded_by, claim_key)
     values (gen_random_uuid(), 'waunakee', $1, $2, $3::date, 5000, 0, 0, 'paid', 'tuition', 'Tuition', 1, 1, 'cash', 'Cash', 'pos', 'owner@example.test', $4) returning payment_ref`, [MEMBER, FAMILY, TODAY, newKey()])).rows[0].payment_ref;
  assert.deepEqual((await bookings(owner, tuition)).body.bookings, []);
});

test('only somebody who can refund at that school reads what a payment is booked for', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER], 5150);
  const { paymentRef } = await paidRow();
  for (const who of [desk, coach, front, parent]) assert.equal((await bookings(who, paymentRef)).status >= 400, true);
  assert.deepEqual([(await bookings(otherLead, paymentRef)).status, (await bookings('', paymentRef)).status], [404, 401]);
  assert.equal((await bookings(owner, '00000000-0000-4000-8000-00000000dead')).status, 404);
  const bad = await ask(owner, 'POST', `/v1/billing/payments/${paymentRef}/refund`, { amountCents: 100, reason: 'x', confirm: true, idempotencyKey: newKey(), takesOff: ['nobody'] });
  assert.equal(bad.status, 400);
  assert.equal(sentBack().length, 0);
});

/** A party this many days away. Families cannot book one that close, so it is moved there after it was paid. */
async function partyIn(days: number): Promise<string> {
  const slot = await addSlot(30);
  await pay(slot);
  settled();
  await pool.query(`update party_slots set starts_at = starts_at - make_interval(days => $2), ends_at = ends_at - make_interval(days => $2) where id = $1`, [slot, 30 - days]);
  return slot;
}
const owed = async () => (await ask(owner, 'GET', `/v1/parties/board?locationId=goninjaW&from=${TODAY}&to=${inDays(60)}`)).body.attention.refundsOwed;

test('a party close to its day: all of it back and canceled, the fee of the rule is not asked for any more, and the time opens', async () => {
  const slot = await partyIn(5);
  const row = await paidRow();
  const [party] = (await bookings(lead, row.paymentRef)).body.bookings;
  assert.deepEqual([party.kind, party.name, party.paidCents, party.wentBackCents, party.ruleFeeCents, party.mayCancel], ['party', 'Riley', 30767, 0, 10000, true]);
  const page = open(lead);
  await page.start(row, '307.67', 'Ok');
  await page.choose(party.id, 'cancel');
  await page.press('rb-time', { 'data-id': party.id, 'data-to': 'open' });
  assert.match(await page.press('tx-refund-send'), /\$307\.67 was refunded\. .*Riley's party is canceled\. The time is open for others\. Close/);
  const [now] = await parties();
  assert.deepEqual([now.status, now.cancel_fee_cents, now.refund_due_cents, now.cancel_reason], ['canceled', 0, 30767, 'Refunded: Ok']);
  assert.deepEqual([(await slotRow(slot)).status, await owed(), await tasks(), sentBack().length], ['open', [], [], 1]);
});

test('a party: the fee is kept, or a part is still owed, and Parties says the same', async () => {
  const slot = await partyIn(5);
  const page = open(owner);
  await page.start(await paidRow(), '207.67');
  const [party] = (await bookings(owner, (await paidRow()).paymentRef)).body.bookings;
  await page.choose(party.id, 'cancel');
  assert.match(page.text(), /By the rule \$100\.00 is kept\./);
  await page.press('rb-time', { 'data-id': party.id, 'data-to': 'closed' });
  assert.match(await page.press('tx-refund-send'), /Riley's party is canceled\. The time stays closed\. Close/);
  assert.deepEqual([(await parties())[0].cancel_fee_cents, (await slotRow(slot)).status, await owed()], [10000, 'closed', []]);

  await clearParties();
  await allowRefunds();
  const far = await addSlot(40);
  await pay(far);
  settled();
  const more = open(owner);
  await more.start(await paidRow(), '200');
  const [other] = (await bookings(owner, (await paidRow()).paymentRef)).body.bookings;
  await more.choose(other.id, 'cancel');
  await more.press('rb-time', { 'data-id': other.id, 'data-to': 'open' });
  assert.match(await more.press('tx-refund-send'), /\$107\.67 more still goes back by the rule\. Parties keeps it on its list\./);
  assert.equal((await owed()).length, 1);
});

test('a party that is kept stays, and one whose page was closed after the refund leaves a task that the cancel closes', async () => {
  const slot = await addSlot(30);
  await pay(slot);
  settled();
  const row = await paidRow();
  const [party] = (await bookings(owner, row.paymentRef)).body.bookings;
  const kept = open(owner);
  await kept.start(row, '10');
  assert.match(await kept.press('tx-refund-send'), /Riley's party stays on the calendar/);
  assert.deepEqual([(await parties())[0].status, await tasks()], ['booked', []]);

  assert.equal((await ask(owner, 'POST', `/v1/billing/payments/${row.paymentRef}/refund`, { amountCents: 29767, reason: 'Moved away', confirm: true, idempotencyKey: newKey(), wentBackCents: 1000, cancelsParty: party.id })).status, 201);
  const [task] = await tasks();
  assert.equal(task.title, 'Refunded, and the party is still on the calendar');
  assert.match(task.body, /^The party for Riley on .* at 1:00 PM was refunded and is still on the calendar\. Open Parties and press Cancel the party\. If it still happens, press Done here\.$/);
  const [now] = (await bookings(owner, row.paymentRef)).body.bookings;
  assert.equal((await ask(owner, 'POST', `/v1/parties/bookings/${party.id}/cancel`, { version: now.version, reason: 'Moved away', oldTime: 'open', feeCents: null })).status, 200);
  assert.deepEqual([await tasks(), (await slotRow(slot)).status], [[], 'open']);
});

test('somebody canceled the party while the refund was on its way: it is not canceled twice', async () => {
  await pay(await addSlot(30));
  settled();
  const row = await paidRow();
  const [party] = (await bookings(owner, row.paymentRef)).body.bookings;
  const page = open(owner, async (method, path) => {
    if (method === 'POST' && path.endsWith('/cancel')) assert.equal((await ask(lead, 'POST', path, { version: party.version, reason: 'Family called', oldTime: 'closed' })).status, 200);
    return undefined;
  });
  await page.start(row, '307.67');
  await page.choose(party.id, 'cancel');
  await page.press('rb-time', { 'data-id': party.id, 'data-to': 'open' });
  assert.match(await page.press('tx-refund-send'), /was refunded\. .*Riley's party was canceled already\./);
  assert.deepEqual([(await parties())[0].cancel_reason, sentBack().length, await tasks(), await owed()], ['Family called', 1, [], []]);
});

test('somebody pressed Done on the note about an event, and a later refund cancels again: the note is back', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER], 5150);
  const { id } = await spot(event, MEMBER);
  let broken = true;
  const over = (method: string, path: string) => (broken && method === 'POST' && path.endsWith('/cancel') ? { ok: false, status: 0, offline: true, body: null } : undefined);
  const refundIt = async (dollars: string) => {
    const page = open(owner, over);
    await page.start(await paidRow(), dollars);
    await page.choose(id, 'cancel');
    assert.match(await page.press('tx-refund-send'), /a note in Billing, under Payments to fix, says that it still has to be canceled\./);
    return page;
  };
  await refundIt('10');
  const [first] = await openNotes();
  assert.equal((await ask(owner, 'POST', `/v1/billing/payment-tasks/${first.id}/done`)).status, 200);
  assert.deepEqual(await openNotes(), []);
  const page = await refundIt('41.50');
  assert.deepEqual([(await openNotes()).map(note => note.title), (await spot(event, MEMBER)).status], [['Refunded, and still on an event roster'], 'registered']);
  assert.equal((await pool.query(`select count(*)::int as n from audit_log where action = 'payment_task_done'`)).rows[0].n, 1, 'who pressed Done stays in the history');
  broken = false;
  await page.press('tx-refund-cancel');
  assert.deepEqual([await openNotes(), (await spot(event, MEMBER)).status, sentBack().length], [[], 'cancelled', 2]);
});

test('the same for a party, and a refund that keeps it on the calendar opens nothing', async () => {
  await pay(await addSlot(30));
  settled();
  const row = await paidRow();
  const [party] = (await bookings(owner, row.paymentRef)).body.bookings;
  const refundIt = async (amountCents: number, wentBackCents: number, more: object) =>
    assert.equal((await ask(owner, 'POST', `/v1/billing/payments/${row.paymentRef}/refund`, { amountCents, reason: 'Sick', confirm: true, idempotencyKey: newKey(), wentBackCents, ...more })).status, 201);
  await refundIt(1000, 0, { cancelsParty: party.id });
  await refundIt(500, 1000, { cancelsParty: party.id });
  const notes = await openNotes();
  assert.equal(notes.length, 1, 'one note for one party');
  await ask(owner, 'POST', `/v1/billing/payment-tasks/${notes[0].id}/done`);
  await refundIt(500, 1500, {});
  assert.deepEqual(await openNotes(), []);
  await refundIt(28767, 2000, { cancelsParty: party.id });
  assert.deepEqual([(await openNotes()).map(note => note.title), (await parties())[0].status], [['Refunded, and the party is still on the calendar'], 'booked']);
});

/** The gateway says yes and the ledger cannot be written, as when the database fails at that moment. */
async function withoutLedger(work: () => Promise<void>): Promise<void> {
  await pool.query(`create or replace function no_refund_rows() returns trigger language plpgsql as $$ begin raise exception 'the ledger is not there'; end $$`);
  await pool.query(`create trigger no_refund_rows before insert on manual_payments for each row when (new.entry_type = 'refund') execute function no_refund_rows()`);
  try { await work(); } finally { await pool.query('drop trigger no_refund_rows on manual_payments'); }
}

test('the refund of an event was not saved and the cancel failed too: the note comes when the refund is saved, as the window says', async () => {
  const event = await addEvent();
  await payEvent(event, [MEMBER], 5150);
  const page = open(owner, (method, path) => (method === 'POST' && path.endsWith('/cancel') ? { ok: false, status: 0, offline: true, body: null } : undefined));
  const row = await paidRow();
  await page.start(row, '51.50');
  await page.choose((await spot(event, MEMBER)).id, 'cancel');
  await withoutLedger(async () => { await page.press('tx-refund-send'); });
  assert.match(page.text(), /a note in Billing, under Payments to fix, says that it still has to be canceled\. That comes once the refund is in the payment history\./);
  assert.deepEqual(await openNotes(), []);
  await sweepUnrecordedRefunds(pool as any, row.paymentRef);
  assert.deepEqual((await openNotes()).map(note => note.title), ['Refunded, and still on an event roster']);
});

test('a party refunded whole while the ledger could not be saved: nothing more is owed, then and later', async () => {
  await partyIn(5);
  const row = await paidRow();
  const [party] = (await bookings(owner, row.paymentRef)).body.bookings;
  const page = open(owner);
  await page.start(row, '307.67');
  await page.choose(party.id, 'cancel');
  await page.press('rb-time', { 'data-id': party.id, 'data-to': 'open' });
  await withoutLedger(async () => { await page.press('tx-refund-send'); });
  assert.match(page.text(), /still catching up\. Do not refund it again\..*Riley's party is canceled\. The time is open for others\. Close/);
  assert.doesNotMatch(page.text(), /still goes back/);
  const kept = async () => { const [now] = await parties(); return [now.status, now.cancel_fee_cents, now.refund_due_cents]; };
  assert.deepEqual([await kept(), await owed()], [['canceled', 0, 30767], []]);
  assert.deepEqual(await sweepUnrecordedRefunds(pool as any, row.paymentRef), { found: 1, recorded: 1 });
  assert.deepEqual([await kept(), await owed(), await tasks(), sentBack().length], [['canceled', 0, 30767], [], [], 1]);
});

test('a part went back and is not saved yet: the rest is on the list of Parties, and its button waits', async () => {
  await partyIn(5);
  const row = await paidRow();
  const [party] = (await bookings(owner, row.paymentRef)).body.bookings;
  const page = open(owner);
  await page.start(row, '200');
  await page.choose(party.id, 'cancel');
  await page.press('rb-time', { 'data-id': party.id, 'data-to': 'closed' });
  await withoutLedger(async () => { await page.press('tx-refund-send'); });
  assert.match(page.text(), /Riley's party is canceled\. The time stays closed\. Parties says what still goes back by the rule\. Close/);
  const rows = async () => (await owed()).map((one: any) => [one.refundCents, one.canRefund, one.refundNote]);
  assert.deepEqual(await rows(), [[767, false, 'A refund of $200.00 went through and is still being saved. Do not refund it again. Refund the rest when the first refund is finished.']]);
  await sweepUnrecordedRefunds(pool as any, row.paymentRef);
  assert.deepEqual([await rows(), (await parties())[0].cancel_fee_cents], [[[767, true, null]], 10000]);
});

test('nobody knows if the refund went through, and the party is canceled by hand: Parties says so, and asks again only when it did not', async () => {
  await partyIn(5);
  const row = await paidRow();
  const [party] = (await bookings(owner, row.paymentRef)).body.bookings;
  gateway.answer = 'drop';
  assert.equal((await ask(owner, 'POST', `/v1/billing/payments/${row.paymentRef}/refund`, { amountCents: 30767, reason: 'Sick', confirm: true, idempotencyKey: newKey(), wentBackCents: 0 })).status, 502);
  gateway.answer = 'approve';
  await later();
  const words = 'A refund of $307.67 has no clear answer yet. Look it up in Authorize.net, then answer it under Billing, Charges to check. If it goes through, nothing more is owed.';
  const seen = (await ask(owner, 'GET', `/v1/parties/bookings/${party.id}`)).body;
  assert.deepEqual([seen.cancelPreview.text, seen.payment.refundedCents], [`The party is 5 days away. ${words}`, 0]);
  const done = (await ask(owner, 'POST', `/v1/parties/bookings/${party.id}/cancel`, { version: party.version, reason: 'Sick', oldTime: 'open', feeCents: null })).body;
  assert.deepEqual([done.text, done.refundCents, done.canRefund], [`The party is canceled. ${words}`, 0, false]);
  assert.match(done.booking.history[0].text, /^Canceled: Sick\. \$0\.00 is kept\. A refund of \$307\.67 was not finished yet\.$/);
  assert.deepEqual(await owed(), []);
  const key = (await pool.query(`select idempotency_key from billing_gateway_claims where kind = 'refund'`)).rows[0].idempotency_key;
  const said = await ask(owner, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent(key)}`, { outcome: 'not_charged', confirm: true });
  assert.equal(said.status, 200, JSON.stringify(said.body));
  assert.deepEqual((await owed()).map((one: any) => [one.refundCents, one.canRefund]), [[30767, true]]);
});
