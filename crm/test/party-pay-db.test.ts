import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { reconcileWebhookEvent } from '../src/authnet-webhook.ts';
import { collectedRevenue } from '../src/collected-revenue.ts';
import { finishPartyOrders } from '../src/party-orders.ts';
import { withTx } from '../src/query.ts';
import { allowRefunds, ENV, gateway, pool, TODAY } from './money-desk.ts';
import {
  addSlot, ask, BASE, child, clearParties, closeParties, code, dayAhead, front, host, ledger, newKey, openParties, orderRow, owner, parties, pay, slotRow, token, TOTAL,
} from './party-desk.ts';

/** Authorize.net's addresses, as they were called. Live ones are answered by the same pretend desk. */
const called: string[] = [];
before(async () => {
  await openParties('crm_party_pay');
  const pretend = globalThis.fetch;
  globalThis.fetch = ((url: any, init: any) => {
    if (/authorize\.net/.test(String(url))) called.push(String(url));
    return pretend(String(url).replace('https://api.authorize.net', 'https://apitest.authorize.net'), init);
  }) as typeof fetch;
});
after(closeParties);
beforeEach(async () => { await clearParties(); called.length = 0; });

const LIVE = { AUTHORIZENET_MODE: 'live', AUTHORIZENET_LIVE: '1' };
const claims = async () => (await pool.query(`select * from billing_gateway_claims where kind = 'charge' order by created_at`)).rows;
const settle = async (key: string, charged: string | false) => {
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '1 hour', updated_at = now() - interval '1 hour'`);
  return ask(owner, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent('party:' + key)}`, charged ? { outcome: 'charged', transactionId: charged } : { outcome: 'not_charged' });
};
const notice = async (key: string, transId = '40099990077') => {
  const order = await orderRow(key);
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '1 hour', updated_at = now() - interval '1 hour'`);
  return withTx(pool as any, client => reconcileWebhookEvent(client, {
    notificationId: `n-${transId}`, eventType: 'net.authorize.payment.authcapture.created', transId, merchantLocationId: 'goninja_waunakee',
    payload: { invoiceNumber: order.invoice_number, authAmount: Number(order.total_cents) / 100, responseCode: 1 },
  } as any, TODAY));
};

test('the open times are the ones a family can have, oldest first, and nothing when booking is off', async () => {
  const [late, first] = [await addSlot(40), await addSlot(14, '10:00')];
  await addSlot(13);
  await addSlot(50, '13:00', 'goninjaW', { status: 'closed', reason: 'staff' });
  await addSlot(51, '13:00', 'goninjaW', { status: 'inactive' });
  await addSlot(30, '13:00', 'goninjaV');
  const { status, body } = await ask('', 'GET', `${BASE}/open-times?locationId=goninjaW`);
  assert.equal(status, 200);
  assert.deepEqual(body.times, [
    { slotId: first, date: await dayAhead(14), time: '10:00', end: '11:45' }, { slotId: late, date: await dayAhead(40), time: '13:00', end: '14:45' }]);
  assert.deepEqual({ ...body, times: 0 }, {
    on: true, locationId: 'goninjaW', school: body.school, priceCents: 29900, lateFeeCents: 5000, includedChildren: 20, maxChildren: 25, extraChildCents: 500, minDaysAhead: 14, times: 0 });
  assert.equal((await ask('', 'GET', `${BASE}/open-times?locationId=goninjaV`)).body.priceCents, 27900);
  assert.deepEqual(code(await ask('', 'GET', `${BASE}/open-times?locationId=waunakee`)), [400, 'bad_location']);
  assert.deepEqual((await ask('', 'GET', `${BASE}/pay-config?locationId=goninjaV`)).body, { ready: true, environment: 'sandbox', apiLoginId: 'login-goninja-verona', clientKey: 'public-client-key' });

  const offs: Array<Record<string, string>> = [{ PARTY_BOOKING_ENABLED: '0' }, { BILLING_CHARGES_ENABLED: '0' }, { AUTHORIZENET_API_LOGIN_ID__GONINJA_WAUNAKEE: '' }];
  const off = async (env: Record<string, string>) => {
    assert.deepEqual((await ask('', 'GET', `${BASE}/open-times?locationId=goninjaW`, undefined, env)).body, { on: false, locationId: 'goninjaW' });
    assert.equal((await ask('', 'GET', `${BASE}/pay-config?locationId=goninjaW`, undefined, env)).body.ready, false);
    assert.deepEqual(code(await ask('', 'POST', `${BASE}/quote`, { slotId: late }, env)), [409, 'booking_off']);
    const paid = await pay(late, {}, env);
    assert.deepEqual(code(paid), [409, 'booking_off']);
    assert.match(paid.body.error.message, /Nothing was charged/);
  };
  for (const env of offs) await off(env);
  await pool.query(`update party_settings set booking_on = false`);
  await off({});
  assert.equal(gateway.moneySent().length, 0);
});

test('a real-mode party at each location: its own price, login, and address, one charge, one party, one ledger entry', async () => {
  for (const [locationId, login, cents] of [['goninjaW', 'login-goninja-waunakee', 30767], ['goninjaV', 'login-goninja-verona', 28709]] as const) {
    called.length = gateway.sent.length = 0;
    const slotId = await addSlot(30, '13:00', locationId);
    const quote = (await ask('', 'POST', `${BASE}/quote`, { slotId })).body;
    assert.equal(quote.totalCents, cents);
    const key = newKey();
    const { status, body } = await pay(slotId, { key, expectedTotalCents: cents }, LIVE);
    assert.equal(status, 200, JSON.stringify(body));
    assert.ok(called.length && called.every(url => url.startsWith('https://api.authorize.net/')), called.join());
    assert.deepEqual([gateway.moneySent().map(row => row.amount), gateway.sent[0].login], [[(cents / 100).toFixed(2)], login]);
    const made = body.confirmation;
    assert.deepEqual([body.status, made.totalCents, made.methodLabel, made.childFirst, made.setUpFrom, made.date], ['paid', cents, 'Visa ending 1111', 'Riley', '12:45', await dayAhead(30)]);
    // The same family on the same day at both schools: the second link has the letter of its school.
    assert.equal(made.guestLink, `https://goninja.net/p/sample${(await dayAhead(30)).slice(5).replace('-', '')}${locationId === 'goninjaV' ? 'v' : ''}`);
    assert.match(made.hostLink, /^https:\/\/goninja\.net\/h\/[a-hjkmnp-z2-9]{12}$/);
    assert.deepEqual(await slotRow(slotId), { status: 'closed', reason: 'booked' });
    const row = (await ledger()).at(-1);
    assert.deepEqual([row.source, row.kind, row.amount_cents, row.fee_cents, row.location_id, row.claim_key], ['party', 'gn_parties', cents - quote.cardFeeCents, quote.cardFeeCents, locationId, `party:${key}`]);
    assert.match(row.description, /^Birthday party, .+ at 1:00 PM, Go Ninja/);
    // The same press again: the same answer, and nothing is sent.
    assert.deepEqual((await pay(slotId, { key, expectedTotalCents: cents }, LIVE)).body, body);
    assert.equal(gateway.moneySent().length, 1);
  }
  assert.equal((await parties()).length, 2);
});

test('the card form and the charge are on the same side of Authorize.net, or there is no form', async () => {
  await addSlot(30);
  const form = async (env: Record<string, string>) => (await ask('', 'GET', `${BASE}/pay-config?locationId=goninjaW`, undefined, env)).body;
  const turnOn = (env: Record<string, string>) => ask(owner, 'PUT', '/v1/parties/settings/goninjaW', { bookingOn: true }, env);
  // The account row still says sandbox while the Worker charges live cards: the test form would refuse every real card.
  assert.equal((await form(LIVE)).ready, false);
  assert.deepEqual(code(await turnOn(LIVE)), [409, 'no_card_account']);
  await pool.query(`update merchant_accounts set environment = 'live' where location_id = 'goninja_waunakee'`);
  try {
    assert.deepEqual([(await form(LIVE)).environment, (await turnOn(LIVE)).status], ['live', 200]);
    assert.equal((await form({})).ready, false);
  } finally { await pool.query(`update merchant_accounts set environment = 'sandbox' where location_id = 'goninja_waunakee'`); }
});

test('one press that arrives five times at once charges once', async () => {
  const slotId = await addSlot();
  const key = newKey();
  const answers = await Promise.all(Array.from({ length: 5 }, () => pay(slotId, { key })));
  assert.ok(answers.every(row => row.status === 200 || row.status === 202), JSON.stringify(answers.map(row => row.body)));
  assert.equal((await ask('', 'GET', `${BASE}/orders/${key}`)).body.status, 'paid');
  assert.deepEqual([gateway.moneySent().length, (await parties()).length, (await ledger()).length], [1, 1, 1]);
  assert.deepEqual(code(await pay(slotId, { key, host: { ...host, email: 'someone@example.test' } })), [409, 'key_in_use']);
  assert.deepEqual(code(await ask('', 'GET', `${BASE}/orders/${newKey()}`)), [404, 'not_found']);
});

test('twenty families want one time: one is charged and nineteen are told it is taken', async () => {
  const slotId = await addSlot();
  const answers = await Promise.all(Array.from({ length: 20 }, (_, index) => pay(slotId, { host: { ...host, email: `family${index}@example.test` } })));
  assert.equal(answers.filter(row => row.status === 200).length, 1);
  const rest = answers.filter(row => row.status !== 200);
  assert.ok(rest.every(row => row.status === 409 && row.body.error.code === 'slot_taken' && /Nothing was charged/.test(row.body.error.message)), JSON.stringify(rest.map(row => row.body)));
  assert.deepEqual([gateway.moneySent().length, (await claims()).length, (await parties()).length], [1, 1, 1]);
  assert.equal((await pool.query(`select 1 from party_orders`)).rowCount, 1);
  assert.equal((await pool.query(`select 1 from party_slots where status = 'held'`)).rowCount, 0);
});

test('a declined card opens the time again, and never one that staff closed', async () => {
  const slotId = await addSlot();
  gateway.answer = 'decline';
  const key = newKey();
  const no = await pay(slotId, { key });
  assert.deepEqual([no.status, no.body.status, no.body.error.code], [402, 'declined', 'charge_declined']);
  assert.match(no.body.error.message, /not charged/);
  assert.deepEqual(await slotRow(slotId), { status: 'open', reason: null });
  assert.deepEqual([(await ask('', 'GET', `${BASE}/orders/${key}`)).status, (await parties()).length, (await ledger()).length], [402, 0, 0]);
  gateway.answer = 'approve';
  assert.equal((await pay(slotId)).status, 200);

  // Staff closed the time while the card was being answered.
  const other = await addSlot(31);
  gateway.answer = 'drop';
  const lost = newKey();
  assert.equal((await pay(other, { key: lost })).status, 202);
  await pool.query(`update party_slots set closed_reason = 'staff' where id = $1`, [other]);
  assert.equal((await settle(lost, false)).status, 200);
  assert.deepEqual(await slotRow(other), { status: 'closed', reason: 'staff' });
});

test('an answer that is lost keeps the time, is never sent again, and staff say how it ended', async () => {
  const [first, second] = [await addSlot(), await addSlot(31)];
  gateway.answer = 'drop';
  const key = newKey();
  const lost = await pay(first, { key });
  assert.deepEqual([lost.status, lost.body.status, lost.body.date], [202, 'checking', await dayAhead(30)]);
  assert.match(lost.body.message, /Do not pay again/);
  gateway.answer = 'approve';
  assert.equal((await pay(first, { key })).status, 202);
  assert.deepEqual(code(await pay(first, { host: { ...host, email: 'other@example.test' } })), [409, 'slot_taken']);
  // The same family tries another time while nobody knows about the first.
  const again = await pay(second);
  assert.deepEqual(code(again), [409, 'payment_being_checked']);
  assert.doesNotMatch(again.body.error.message, /Nothing was charged/);
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await ask('', 'GET', `${BASE}/open-times?locationId=goninjaW`)).body.times.length, 1);
  assert.equal((await ask(owner, 'GET', `/v1/parties/board?locationId=goninjaW&from=${await dayAhead(0)}&to=${await dayAhead(60)}`)).body.attention.beingChecked.length, 1);

  assert.equal((await settle(key, '40012345678')).status, 200);
  const found = await ask('', 'GET', `${BASE}/orders/${key}`);
  assert.deepEqual([found.status, found.body.status, (await parties()).length, (await ledger()).length], [200, 'paid', 1, 1]);
  assert.deepEqual(await slotRow(first), { status: 'closed', reason: 'booked' });

  gateway.answer = 'drop';
  const no = newKey();
  await pay(second, { key: no });
  assert.equal((await settle(no, false)).status, 200);
  assert.deepEqual([(await slotRow(second)).status, (await ask('', 'GET', `${BASE}/orders/${no}`)).status], ['open', 402]);
});

test('a notice from the payment company books the party once, and after a saved no it is one party or a call, never two', async () => {
  const [first, second, third] = [await addSlot(), await addSlot(31), await addSlot(32)];
  gateway.answer = 'drop';
  const key = newKey();
  await pay(first, { key });
  assert.equal(await notice(key), 'settled');
  await notice(key);
  assert.deepEqual([(await parties()).length, (await ledger()).length, (await orderRow(key)).status], [1, 1, 'paid']);

  // Saved as not charged, then approved after all, and the time is still free.
  const late = newKey();
  await pay(second, { key: late });
  await settle(late, false);
  assert.equal(await notice(late, '40099990078'), 'settled');
  assert.deepEqual([(await parties()).length, (await orderRow(late)).needs_time], [2, false]);

  // The same, and somebody else has the time now.
  const gone = newKey();
  await pay(third, { key: gone });
  await settle(gone, false);
  gateway.answer = 'approve';
  assert.equal((await pay(third, { host: { ...host, email: 'other@example.test' } })).status, 200);
  assert.equal(await notice(gone, '40099990079'), 'settled');
  await notice(gone, '40099990079');
  const order = await orderRow(gone);
  assert.deepEqual([(await parties()).length, order.status, order.needs_time, order.booking_id], [3, 'paid', true, null]);
  const seen = (await ask('', 'GET', `${BASE}/orders/${gone}`)).body.confirmation;
  assert.deepEqual([seen.needsCall, seen.date, seen.guestLink], [true, null, null]);
  const tasks = async (status: string) => (await pool.query(`select 1 from billing_staff_tasks where title = 'A birthday party is paid and has no time' and status = $1`, [status])).rowCount;
  assert.equal(await tasks('open'), 1);

  const board = (await ask(owner, 'GET', `/v1/parties/board?locationId=goninjaW&from=${await dayAhead(0)}&to=${await dayAhead(60)}`)).body;
  assert.deepEqual(board.attention.paidWithoutTime.map((row: any) => [row.orderId, row.totalCents]), [[order.id, TOTAL.goninjaW]]);
  assert.deepEqual(code(await ask(front, 'POST', `/v1/parties/orders/${order.id}/time`, { slotId: third })), [403, 'forbidden']);
  assert.deepEqual(code(await ask(owner, 'POST', `/v1/parties/orders/${order.id}/time`, { slotId: third })), [409, 'slot_taken']);
  const free = await addSlot(40);
  assert.equal((await ask(owner, 'POST', `/v1/parties/orders/${order.id}/time`, { slotId: free })).body.slotId, free);
  assert.deepEqual(code(await ask(owner, 'POST', `/v1/parties/orders/${order.id}/time`, { slotId: free })), [409, 'already_booked']);
  assert.deepEqual([await tasks('open'), (await ask('', 'GET', `${BASE}/orders/${gone}`)).body.confirmation.date], [0, await dayAhead(40)]);
});

test('the database fails after the bank said yes: being checked, then the next look or the daily job books it', async () => {
  for (const [broken, days] of [['update party_orders', 30], ['insert into party_bookings', 31], ['insert into manual_payments', 32]] as const) {
    const slotId = await addSlot(days);
    let on = true;
    const fail = (target: any): any => new Proxy(target, {
      get(from, name) {
        if (name === 'query') return (sql: any, ...rest: any[]) => (on && String(sql?.text ?? sql).includes(broken) ? Promise.reject(new Error('connection lost')) : from.query(sql, ...rest));
        if (name === 'connect') return async () => fail(await from.connect());
        const value = from[name];
        return typeof value === 'function' ? value.bind(from) : value;
      },
    });
    const key = newKey();
    const quiet = console.error;
    console.error = () => {};
    const paid = await pay(slotId, { key }, {}, fail(pool)).finally(() => { console.error = quiet; });
    on = false;
    // A payment that is not in the ledger yet is put there by the morning job, so that one is a party already.
    assert.deepEqual([paid.status, paid.body.status], days === 32 ? [200, 'paid'] : [202, 'checking'], `${broken} ${JSON.stringify(paid.body)}`);
    if (days === 30) {
      assert.equal((await ask('', 'GET', `${BASE}/orders/${key}`)).body.status, 'paid');
    } else {
      await pool.query(`update billing_gateway_claims set created_at = now() - interval '20 minutes', updated_at = now() - interval '20 minutes'`);
      await pool.query('delete from job_runs');
      await runDailyJobs(pool as any, ENV as any);
      assert.equal((await orderRow(key)).status, 'paid', broken);
    }
    assert.equal((await pool.query(`select 1 from manual_payments where claim_key = $1`, [`party:${key}`])).rowCount, 1, broken);
  }
  assert.deepEqual([gateway.moneySent().length, (await parties()).length], [3, 3]);
});

test('a total that is one cent off is not charged, and the new one comes back', async () => {
  const slotId = await addSlot();
  for (const expectedTotalCents of [30766, 30768, '30767', null]) {
    const { status, body } = await pay(slotId, { expectedTotalCents });
    assert.deepEqual([status, body.error.code, body.quote.totalCents], [409, 'total_changed', 30767]);
  }
  await pool.query(`update merchant_accounts set card_fee_bps = 300 where location_id = 'goninja_waunakee'`);
  assert.equal((await pay(slotId)).body.quote.totalCents, 30797);
  assert.deepEqual([gateway.sent.length, (await slotRow(slotId)).status], [0, 'open']);
});

test('what is typed is checked before any card is charged', async () => {
  const slotId = await addSlot();
  const soon = await addSlot(13);
  const wrong: Array<[Record<string, unknown>, string]> = [
    [{ host: { ...host, name: '' } }, 'bad_name'], [{ host: { ...host, email: 'x' } }, 'bad_email'], [{ host: { ...host, phone: '555' } }, 'bad_phone'],
    [{ child: { first: '', last: 'Sample', age: 7 } }, 'bad_child'], [{ child: { ...child, age: 3 } }, 'bad_age'], [{ child: { ...child, age: 18 } }, 'bad_age'],
    [{ secondChild: { first: 'Sam', last: 'Sample', age: 2 } }, 'bad_age'], [{ childrenExpected: 26 }, 'bad_children'], [{ childrenExpected: 0 }, 'bad_children'],
    [{ agreed: false }, 'must_agree'], [{ notes: 'use 4111' + ' 1111'.repeat(3) }, 'card_not_allowed'], [{ opaqueData: { dataDescriptor: 'x', dataValue: 'y' } }, 'bad_token'], [{ key: 'short' }, 'bad_key'],
  ];
  for (const [over, want] of wrong) {
    const got = await pay(slotId, over);
    assert.deepEqual(code(got), [400, want], JSON.stringify(got.body));
    assert.match(got.body.error.message, /[Nn]othing was charged/);
  }
  assert.deepEqual(code(await pay(soon)), [409, 'too_soon']);
  assert.deepEqual(code(await pay('00000000-0000-4000-8000-00000000dead')), [409, 'slot_taken']);
  assert.equal(gateway.sent.length, 0);
});

test('no card number or card token is kept, sent back, or logged', async () => {
  const slotId = await addSlot();
  const lines: string[] = [];
  const keep = { log: console.log, error: console.error, warn: console.warn };
  for (const name of ['log', 'error', 'warn'] as const) console[name] = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  let answers = '';
  try {
    answers += JSON.stringify(await pay(slotId));
    gateway.answer = 'drop';
    answers += JSON.stringify(await pay(await addSlot(31), { host: { ...host, email: 'b@example.test' } }));
    gateway.answer = 'decline';
    answers += JSON.stringify(await pay(await addSlot(32), { host: { ...host, email: 'c@example.test' } }));
  } finally { Object.assign(console, keep); }
  let saved = '';
  for (const table of ['party_orders', 'party_bookings', 'billing_gateway_claims', 'manual_payments', 'audit_log', 'billing_staff_tasks', 'public_rate_events']) saved += JSON.stringify((await pool.query(`select * from ${table}`)).rows);
  for (const text of [answers, lines.join('\n'), saved]) assert.ok(!text.includes(token.dataValue) && !text.replace(/[ -]/g, '').includes('4111' + '1111'.repeat(3)));
});

test('the one dollar daily limit is for tuition and does not stop a party. A paused location does', async () => {
  await pool.query(`update merchant_accounts set billing_day_cap_cents = 100`);
  assert.equal((await pay(await addSlot())).status, 200);
  await pool.query(`update merchant_accounts set billing_paused = true where location_id = 'goninja_waunakee'`);
  const slotId = await addSlot(31);
  const paused = await pay(slotId);
  assert.ok(paused.status >= 400 && paused.status !== 402, JSON.stringify(paused));
  assert.match(paused.body.error.message, /[Nn]othing was charged/);
  assert.deepEqual([(await slotRow(slotId)).status, gateway.moneySent().length], ['open', 1]);
  assert.equal((await ask('', 'GET', `${BASE}/pay-config?locationId=goninjaW`)).body.ready, false);
});

test('the receipt goes to whoever paid, once, and only while receipts are on', async () => {
  assert.equal((await pay(await addSlot(), {}, { PAYMENT_RECEIPTS_ENABLED: '0' })).body.confirmation.receiptEmail, null);
  assert.equal(gateway.emails.length, 0);
  const key = newKey();
  const slotId = await addSlot(31);
  assert.equal((await pay(slotId, { key })).body.confirmation.receiptEmail, 'jordan@example.test');
  await pay(slotId, { key });
  assert.deepEqual(gateway.emails.map(mail => mail.to).flat(), ['jordan@example.test']);
  // Go Ninja only: the name, the sender, the number, and the logo.
  const [mail] = gateway.emails as unknown as Array<Record<string, any>>;
  assert.equal(mail.subject, 'Your receipt from Go Ninja Waunakee');
  assert.match(mail.from, /^Go Ninja /);
  assert.match(mail.text, /Questions\? Call Go Ninja Waunakee at \(608\) 602-4300\./);
  assert.match(mail.text, /\nLocation: Go Ninja Waunakee\n/);
  assert.match(mail.html, /<img src="https:\/\/[^"]*goninja-logo\.png" alt="Go Ninja" height="128"/);
  assert.doesNotMatch(`${mail.from} ${mail.subject} ${mail.text} ${mail.html.replace(/src="[^"]*"/g, '')}`, /lvlup/i);
  // A party makes no lead, so no automatic message can start from it.
  assert.equal((await pool.query(`select count(*)::int as n from leads`)).rows[0].n, 0);
});

test('ten declined cards in an hour stop paying online at that location only', async () => {
  const slotId = await addSlot();
  await pool.query(
    `insert into party_orders (claim_key, slot_id, location_id, merchant_location_id, channel, buyer_name, buyer_email, buyer_phone, details, quote, total_cents, invoice_number, recorded_by, status)
     select 'party:declined-before-' || n, $1, 'goninjaW', 'goninja_waunakee', 'online', 'A', 'a' || n || '@example.test', '', '{}', '{}', 1, 'pty' || n, 'Online', 'declined' from generate_series(1, 10) n`, [slotId]);
  const stopped = await pay(slotId);
  assert.deepEqual(code(stopped), [429, 'rate_limited']);
  assert.match(stopped.body.error.message, /^Paying online is paused for a little while\. Nothing was charged\./);
  const verona = await addSlot(30, '13:00', 'goninjaV');
  assert.equal((await pay(verona, { expectedTotalCents: TOTAL.goninjaV })).status, 200);
  // A person who tries five times is stopped too.
  await pool.query(`delete from party_orders where status = 'declined'`);
  gateway.answer = 'decline';
  const codes = [];
  for (let i = 0; i < 6; i += 1) codes.push((await pay(slotId, { host: { ...host, email: 'again@example.test' } })).status);
  assert.deepEqual(codes, [402, 402, 402, 402, 402, 429]);
});


test('the money reports have the party under birthday parties, and part of it can be refunded the ordinary way', async () => {
  const slotId = await addSlot(5);
  const made = await ask(front, 'POST', '/v1/parties/bookings', { host, child, secondChild: null, allergies: '', notes: '', childrenExpected: 10, pay: 'card', key: newKey(), slotId, expectedTotalCents: 35912, opaqueData: token });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const money = async () => (await collectedRevenue(pool as any, ['goninjaW'], TODAY, await dayAhead(1))).map(row => [row.category, row.cents]);
  assert.deepEqual(await money(), [['gn_parties', 34900]]);
  const file = await ask(owner, 'GET', `/v1/accounting/export?format=csv&from=${TODAY}&to=${TODAY}&location=goninjaW`) as any;
  assert.deepEqual([file.status, /Birthday party/.test(file.text)], [200, true]);
  await allowRefunds();
  for (const txn of gateway.transactions.values()) txn.status = 'settledSuccessfully';
  const { payment_ref: ref } = (await ledger())[0];
  const back = await ask(owner, 'POST', `/v1/billing/payments/${ref}/refund`, { confirm: true, amountCents: 25912, reason: 'Party canceled', idempotencyKey: 'refund-part-of-party' });
  assert.ok(back.status < 300, JSON.stringify(back.body));
  assert.equal((await pool.query(`select sum(amount_cents + tax_cents + fee_cents)::int as left from manual_payments`)).rows[0].left, 10000);
});

test('a payment without a time that was given back leaves the list, closes its task, and cannot become a party', async () => {
  const [slot, free, spare] = [await addSlot(30), await addSlot(40), await addSlot(41)];
  const gone = newKey();
  gateway.answer = 'drop';
  await pay(slot, { key: gone });
  await settle(gone, false);
  gateway.answer = 'approve';
  assert.equal((await pay(slot, { host: { ...host, email: 'other@example.test' } })).status, 200);
  await notice(gone, '40099990081');
  const order = await orderRow(gone);
  assert.equal(order.needs_time, true);
  const board = async () => (await ask(owner, 'GET', `/v1/parties/board?locationId=goninjaW&from=${await dayAhead(0)}&to=${await dayAhead(60)}`)).body.attention.paidWithoutTime.length;
  const tasks = async () => (await pool.query(`select 1 from billing_staff_tasks where idempotency_key = $1 and status = 'open'`, [`party-paid-no-time:${order.id}`])).rowCount;
  const give = (slotId: string) => ask(owner, 'POST', `/v1/parties/orders/${order.id}/time`, { slotId });
  const { payment_ref: ref } = (await pool.query(`select payment_ref from manual_payments where claim_key = $1 limit 1`, [`party:${gone}`])).rows[0];
  const back = (cents: number) => pool.query(
    `insert into manual_payments (payment_ref, location_id, paid_on, method, method_label, amount_cents, description, recorded_by, entry_type, refund_of)
     select gen_random_uuid(), location_id, paid_on, method, method_label, $1::int, 'Refund', 'owner@example.test', 'refund', payment_ref from manual_payments where payment_ref = $2 limit 1`, [-cents, ref]);
  await back(10000);
  assert.deepEqual([await board(), await tasks()], [1, 1], 'a part that went back changes nothing');
  await back(TOTAL.goninjaW - 10000);
  assert.deepEqual(code(await give(free)), [409, 'refunded']);
  assert.deepEqual([(await parties()).length, (await finishPartyOrders(pool)).refunded, await tasks(), await board()], [1, 1, 0, 0]);
  assert.deepEqual(code(await give(spare)), [409, 'refunded']);
  const seen = (await ask('', 'GET', `${BASE}/orders/${gone}`)).body.confirmation;
  assert.deepEqual([seen.canceled, seen.message], [true, 'Your payment was given back. Call us with any questions.']);
});
