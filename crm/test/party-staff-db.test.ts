import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { allowRefunds, gateway, login, parent, pool } from './money-desk.ts';
import {
  addSlot, ask, BASE, child, clearParties, closeParties, code, dayAhead, form, front, host, instructor, lead, ledger, lvlupLead, newKey, openParties, ops, otherLead, owner, parties, pay, slotRow, token, TOTAL,
} from './party-desk.ts';

before(() => openParties('crm_party_staff'));
after(closeParties);
beforeEach(clearParties);

const one = (id: string) => `/v1/parties/bookings/${id}`;
const open = async (id: string, who = owner) => (await ask(who, 'GET', one(id))).body;
const range = async () => `from=${await dayAhead(-5)}&to=${await dayAhead(120)}`;
const board = async (who = owner, locationId = 'goninjaW') => ask(who, 'GET', `/v1/parties/board?locationId=${locationId}&${await range()}`);
async function booked(days = 30, over: Record<string, unknown> = {}): Promise<{ id: string; slotId: string }> {
  const slotId = await addSlot(days);
  const paid = await pay(slotId, over);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  return { slotId, id: (await pool.query(`select id from party_bookings where slot_id = $1 and status = 'booked'`, [slotId])).rows[0].id };
}
const atDesk = (slotId: string, over: Record<string, unknown> = {}, who = front) =>
  ask(who, 'POST', '/v1/parties/bookings', { ...form, pay: 'card', key: newKey(), slotId, expectedTotalCents: TOTAL.goninjaW, waiveLateFee: false, ...over });

test('who may do what, on every path', async () => {
  const { id, slotId } = await booked();
  const [free, spare] = [await addSlot(50), await addSlot(51)];
  await rsvpOne(id);
  const guestId = (await open(id)).guests[0].id;
  const orderId = (await pool.query('select id from party_orders')).rows[0].id;
  const r = await range();
  // Statuses with a body that is wrong on purpose, so a person who is allowed gets past the door and changes nothing.
  const paths: Array<[string, string, Record<string, unknown>, { ok: number[]; may: string }]> = [
    ['GET', `/v1/parties/board?locationId=goninjaW&${r}`, {}, { ok: [200], may: 'owner lead ops front coach' }],
    ['GET', one(id), {}, { ok: [200], may: 'owner lead ops front coach' }],
    ['GET', '/v1/parties/pay-config?locationId=goninjaW', {}, { ok: [200], may: 'owner lead ops front' }],
    ['POST', '/v1/parties/quote', { slotId: free }, { ok: [200], may: 'owner lead ops front' }],
    ['POST', '/v1/parties/bookings', { pay: 'card', key: 'x' }, { ok: [400], may: 'owner lead ops front' }],
    ['GET', `/v1/parties/orders/${newKey()}`, {}, { ok: [404], may: 'owner lead ops front' }],
    ['PATCH', one(id), { version: 'old' }, { ok: [409], may: 'owner lead ops front' }],
    ['POST', `${one(id)}/guests`, { first: '' }, { ok: [400], may: 'owner lead ops front' }],
    ['PATCH', `${one(id)}/guests/${guestId}`, { first: '' }, { ok: [400], may: 'owner lead ops front' }],
    ['POST', '/v1/parties/times', { locationId: 'goninjaW', date: 'x' }, { ok: [400], may: 'owner lead ops' }],
    ['POST', '/v1/parties/times/weekly', { locationId: 'goninjaW', from: 'x' }, { ok: [400], may: 'owner lead ops' }],
    ['POST', `/v1/parties/times/${slotId}/close`, {}, { ok: [409], may: 'owner lead ops' }],
    ['POST', `/v1/parties/times/${slotId}/open`, {}, { ok: [409], may: 'owner lead ops' }],
    ['POST', `${one(id)}/move`, { version: 'old', slotId: spare, oldTime: 'open' }, { ok: [409], may: 'owner lead ops' }],
    ['POST', `${one(id)}/cancel`, { version: 'old', reason: 'Because', oldTime: 'open' }, { ok: [409], may: 'owner lead ops' }],
    ['POST', `/v1/parties/orders/${orderId}/time`, { slotId: free }, { ok: [409], may: 'owner lead ops' }],
    ['GET', '/v1/parties/settings/goninjaW', {}, { ok: [200], may: 'owner lead ops' }],
    ['PUT', '/v1/parties/settings/goninjaW', { bookingOn: 'yes' }, { ok: [400], may: 'owner' }],
    ['POST', '/v1/parties/bookings', { ...form, pay: 'outside', key: newKey(), slotId: free, outsideNote: 'x' }, { ok: [400], may: 'owner' }],
  ];
  const people: Record<string, string> = { owner, lead, ops, front, coach: instructor };
  for (const [method, path, body, want] of paths) {
    for (const [name, who] of Object.entries(people)) {
      const got = await ask(who, method, path, body);
      if (want.may.split(' ').includes(name)) assert.ok(want.ok.includes(got.status), `${name} ${method} ${path}: ${got.status} ${JSON.stringify(got.body)}`);
      else assert.equal(got.status, 403, `${name} ${method} ${path}: ${got.status} ${JSON.stringify(got.body)}`);
    }
    for (const [name, who] of Object.entries({ otherLead, lvlupLead })) {
      const got = await ask(who, method, path, body);
      // A key or a form that is wrong is refused before any party is looked at.
      const early = path === '/v1/parties/bookings' || path.startsWith('/v1/parties/orders/press');
      assert.ok(got.status === 404 || (early && [400, 403].includes(got.status)), `${name} ${method} ${path}: ${got.status} ${JSON.stringify(got.body)}`);
    }
    for (const who of [parent, '']) assert.ok([401, 403].includes((await ask(who, method, path, body)).status), `${who ? 'parent' : 'nobody'} ${method} ${path}`);
  }
  assert.equal((await parties()).length, 1);
});
async function rsvpOne(id: string) {
  return ask(front, 'POST', `${one(id)}/guests`, { first: 'Casey', last: 'Guest', age: 6, parentName: 'Pat Guest', parentEmail: 'pat@example.test', parentPhone: '608-555-0177', deskNote: 'milk' });
}

test('an instructor sees the party and the allergies, and no email, phone, money, notes, or links', async () => {
  const { id } = await booked(30, { notes: 'Staff only note' });
  await rsvpOne(id);
  const seen = JSON.stringify([(await board(instructor)).body, await open(id, instructor)]);
  for (const text of ['jordan@example.test', '555-0123', 'pat@example.test', '555-0177', '30767', '29900', 'Staff only note', 'guestLink', 'hostLink', 'pty', 'refundCents']) assert.ok(!seen.includes(text), text);
  for (const text of ['Riley', 'peanuts', 'milk']) assert.ok(seen.includes(text), text);
});

test('the board shows each time as it is, and what needs a look', async () => {
  const { id } = await booked(30);
  await addSlot(31);
  await addSlot(32, '13:00', 'goninjaW', { status: 'closed', reason: 'staff', note: 'Holiday' });
  await addSlot(33, '13:00', 'goninjaW', { status: 'closed', reason: 'gymdesk' });
  await addSlot(34, '13:00', 'goninjaW', { status: 'inactive' });
  await pool.query(`update party_bookings set needs_check = true, needs_check_reason = 'No phone' where id = $1`, [id]);
  const { body } = await board(front);
  assert.deepEqual(body.times.map((row: any) => [row.state, row.reason]), [['booked', null], ['open', null], ['closed', 'staff'], ['closed', 'gymdesk']]);
  assert.deepEqual([body.bookingOn, body.today, body.may.cancel, body.may.book], [true, await dayAhead(0), false, true]);
  const party = body.times[0].party;
  assert.deepEqual([party.childName, party.hostPhone, party.children, party.paid, party.waiversMissing], ['Riley Sample', '(608) 555-0123', 1, 'card', 1]);
  assert.deepEqual(body.attention.needsCheck.map((row: any) => [row.id, row.reason]), [[id, 'No phone']]);
  assert.deepEqual((await board(instructor)).body.attention, { paidWithoutTime: [], beingChecked: [], needsCheck: [], refundsOwed: [] });
  // The list older pages read has the same party, and says it was paid.
  const old = (await ask(front, 'GET', '/v1/parties/bookings?locationId=goninjaW')).body.bookings;
  assert.deepEqual(old.map((row: any) => [row.charged]), [[true]]);
  const mail = async (who: string) => (await ask(who, 'GET', '/v1/parties?locationId=goninjaW')).body.parties.map((row: any) => [row.id, row.child_name, row.host_email]);
  assert.deepEqual([await mail(front), await mail(instructor)], [[[id, 'Riley Sample', 'jordan@example.test']], [[id, 'Riley Sample', undefined]]]);
});

test('the desk books by card, with $50 more under two weeks unless a manager takes it off', async () => {
  const soon = await addSlot(5);
  const quote = (await ask(front, 'POST', '/v1/parties/quote', { slotId: soon })).body;
  assert.deepEqual([quote.lateFeeCents, quote.partyCents, quote.totalCents], [5000, 29900, 35912]);
  assert.deepEqual(code(await ask(front, 'POST', '/v1/parties/quote', { slotId: soon, waiveLateFee: true })), [403, 'forbidden']);
  assert.deepEqual(code(await atDesk(soon, { waiveLateFee: true })), [403, 'forbidden']);
  assert.equal((await ask(lead, 'POST', '/v1/parties/quote', { slotId: soon, waiveLateFee: true })).body.totalCents, TOTAL.goninjaW);
  // The desk works while families cannot book on the website.
  await pool.query('update party_settings set booking_on = false');
  const key = newKey();
  const made = await atDesk(soon, { key, expectedTotalCents: 35912 });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.deepEqual([made.body.confirmation.lines.map((line: any) => line.amountCents), typeof made.body.bookingId], [[29900, 5000, 1012], 'string']);
  assert.deepEqual((await ledger()).map(row => [row.description.split(',')[0], row.amount_cents, row.fee_cents, row.recorded_by]), [['Birthday party', 29900, 1012, 'front@example.test'], ['Booked less than 14 days ahead', 5000, 0, 'front@example.test']]);
  assert.equal((await atDesk(soon, { key, expectedTotalCents: 35912 })).body.bookingId, made.body.bookingId);
  assert.equal((await ask(front, 'GET', `/v1/parties/orders/${key}`)).body.bookingId, made.body.bookingId);
  assert.equal(gateway.moneySent().length, 1);
  // A desk payment cannot be read on the public path.
  assert.deepEqual(code(await ask('', 'GET', `${BASE}/orders/${key}`)), [404, 'not_found']);
  gateway.answer = 'decline';
  assert.equal((await atDesk(await addSlot(40))).status, 402);
});

test('a party paid somewhere else: only an owner, no card, nothing in the ledger, and once', async () => {
  const slotId = await addSlot(30);
  const body = { pay: 'outside', outsideNote: 'Paid by check at the desk', key: newKey() };
  for (const who of [lead, front]) assert.deepEqual(code(await atDesk(slotId, body, who)), [403, 'forbidden']);
  const made = await atDesk(slotId, body, owner);
  assert.deepEqual([made.status, (await atDesk(slotId, body, owner)).body.bookingId], [200, made.body.bookingId]);
  assert.deepEqual([gateway.sent.length, (await ledger()).length, (await parties()).length], [0, 0, 1]);
  const party = await open(made.body.bookingId);
  assert.deepEqual([party.paid, party.outsideNote, party.payment], ['outside', 'Paid by check at the desk', null]);
  const canceled = (await ask(owner, 'POST', `${one(party.id)}/cancel`, { version: party.version, reason: 'Moved away', oldTime: 'closed', feeCents: null })).body;
  assert.deepEqual([canceled.refundCents, canceled.paymentRef, canceled.canRefund, canceled.text], [0, null, false, 'This party was not paid in the CRM. Give any money back where it was paid.']);
  assert.deepEqual(await slotRow(slotId), { status: 'closed', reason: 'staff' });
});

test('details change only what was sent, and an old page cannot write over a newer change', async () => {
  const { id } = await booked();
  const first = await open(id);
  const saved = await ask(front, 'PATCH', one(id), { version: first.version, hostPhone: '608-555-0199', secondChild: { first: 'Sam', last: 'Sample', age: 5 } });
  assert.deepEqual([saved.status, saved.body.hostPhone, saved.body.hostEmail, saved.body.counted, saved.body.secondChild.first], [200, '(608) 555-0199', 'jordan@example.test', 2, 'Sam']);
  assert.deepEqual(code(await ask(front, 'PATCH', one(id), { version: first.version, notes: 'Late' })), [409, 'changed']);
  await pool.query(`update party_bookings set needs_check = true, needs_check_reason = 'Look' where id = $1`, [id]);
  const cleared = (await ask(front, 'PATCH', one(id), { version: saved.body.version, clearNeedsCheck: true })).body;
  assert.deepEqual([cleared.needsCheck, cleared.needsCheckReason, cleared.history[0].by], [false, null, 'front@example.test']);
  assert.ok((await pool.query(`select 1 from party_bookings where staff_changed_at is not null`)).rowCount);
});

test('moving a party: the new time is taken, the old one opens or stays closed, and the payment stays with it', async () => {
  const { id, slotId } = await booked();
  const [free, later] = [await addSlot(40), await addSlot(41)];
  const verona = await addSlot(40, '13:00', 'goninjaV');
  const move = async (body: Record<string, unknown>) => ask(lead, 'POST', `${one(id)}/move`, { version: (await open(id)).version, oldTime: 'open', ...body });
  const moved = await move({ slotId: free });
  assert.deepEqual([moved.status, moved.body.slotId, moved.body.date, moved.body.payment.totalCents], [200, free, await dayAhead(40), TOTAL.goninjaW]);
  assert.deepEqual([await slotRow(slotId), await slotRow(free)], [{ status: 'open', reason: null }, { status: 'closed', reason: 'booked' }]);
  await move({ slotId: later, oldTime: 'closed' });
  assert.deepEqual(await slotRow(free), { status: 'closed', reason: 'staff' });
  assert.deepEqual(code(await move({ slotId: free })), [409, 'slot_taken']);
  assert.equal((await ask(owner, 'POST', `${one(id)}/move`, { version: (await open(id)).version, slotId: verona, oldTime: 'open' })).status, 409);
  assert.equal(gateway.moneySent().length, 1);
  assert.match((await open(id)).history[0].text, /^Moved from /);
});

test('two parties move to one time at once, and one party moves twice at once: one winner each', async () => {
  const [a, b] = [await booked(30), await booked(31, { host: { ...host, email: 'b@example.test' } })];
  const target = await addSlot(40);
  const both = await Promise.all([a, b].map(async party => ask(lead, 'POST', `${one(party.id)}/move`, { version: (await open(party.id)).version, slotId: target, oldTime: 'open' })));
  assert.deepEqual(both.map(row => row.status).sort(), [200, 409]);
  const [x, y] = [await addSlot(50), await addSlot(51)];
  const { version } = await open(a.id);
  const twice = await Promise.all([x, y].map(slotId => ask(lead, 'POST', `${one(a.id)}/move`, { version, slotId, oldTime: 'open' })));
  assert.deepEqual(twice.map(row => row.status).sort(), [200, 409]);
  // Every closed time has its one party, and every party its time.
  const wrong = await pool.query(
    `select s.id from party_slots s left join party_bookings b on b.slot_id = s.id and b.status = 'booked' where (s.status = 'closed') <> (b.id is not null)`);
  assert.equal(wrong.rowCount, 0);
});

test('canceling: everything back at 21 days, $100 kept at 20, never below zero, and no money moves', async () => {
  const cancel = async (id: string, more: Record<string, unknown> = {}, who = lead) =>
    ask(who, 'POST', `${one(id)}/cancel`, { version: (await open(id)).version, reason: 'Family is sick', oldTime: 'open', feeCents: null, ...more });
  const far = await booked(21);
  assert.deepEqual([(await open(far.id)).cancelPreview.refundCents, (await cancel(far.id)).body.refundCents], [30767, 30767]);
  assert.deepEqual(await slotRow(far.slotId), { status: 'open', reason: null });
  const near = await booked(20, { host: { ...host, email: 'near@example.test' } });
  const preview = (await open(near.id)).cancelPreview;
  assert.deepEqual([preview.daysAhead, preview.feeCents, preview.refundCents], [20, 10000, 20767]);
  const done = (await cancel(near.id)).body;
  assert.deepEqual([done.refundCents, done.booking.status, typeof done.paymentRef], [20767, 'canceled', 'string']);
  assert.deepEqual(code(await cancel(near.id)), [409, 'canceled']);
  // A party that cost less than the fee gives back nothing, and owes nothing.
  await pool.query(`update party_packages set price_cents = 5000 where location_id = 'goninjaW' and name = 'Ninja Party'`);
  const cheap = await booked(19, { host: { ...host, email: 'cheap@example.test' }, expectedTotalCents: 5145 });
  await pool.query(`update party_packages set price_cents = 29900 where location_id = 'goninjaW' and name = 'Ninja Party'`);
  assert.equal((await cancel(cheap.id)).body.refundCents, 0);
  assert.equal(gateway.moneySent().filter(row => row.transactionType !== 'authCaptureTransaction').length, 0);
  // The board says what is still owed. It goes when the ordinary refund is done.
  assert.deepEqual((await board()).body.attention.refundsOwed.map((row: any) => row.refundCents), [20767, 30767]);
  // While card refunds are off, an owner is told that, and not to go and ask an owner.
  assert.deepEqual((await board()).body.attention.refundsOwed.map((row: any) => [row.canRefund, row.refundNote]), Array(2).fill([false, 'Card refunds are turned off. An owner can turn them on in Billing.']));
  await allowRefunds();
  const owed = (await board()).body.attention.refundsOwed[0];
  assert.deepEqual([owed.canRefund, owed.refundNote], [true, null]);
  for (const txn of gateway.transactions.values()) txn.status = 'settledSuccessfully';
  const back = await ask(owner, 'POST', `/v1/billing/payments/${owed.paymentRef}/refund`, { confirm: true, amountCents: owed.refundCents, reason: 'Party canceled', idempotencyKey: 'refund-for-party-1' });
  assert.ok(back.status < 300, JSON.stringify(back.body));
  assert.deepEqual((await board()).body.attention.refundsOwed.map((row: any) => row.refundCents), [30767]);
});

test('an owner turns booking on only when a card account, a price, and a time are there', async () => {
  const set = (body: Record<string, unknown>, env: Record<string, string> = {}, who = owner) => ask(who, 'PUT', '/v1/parties/settings/goninjaV', body, env);
  await pool.query('update party_settings set booking_on = false');
  assert.deepEqual(code(await set({ bookingOn: true })), [409, 'no_times']);
  await addSlot(30, '13:00', 'goninjaV');
  assert.deepEqual(code(await set({ bookingOn: true }, { AUTHORIZENET_TRANSACTION_KEY__GONINJA_VERONA: '' })), [409, 'no_card_account']);
  await pool.query(`update party_packages set active = false where location_id = 'goninjaV'`);
  assert.deepEqual(code(await set({ bookingOn: true })), [409, 'no_price']);
  await pool.query(`update party_packages set active = true where location_id = 'goninjaV' and name = 'Ninja Party'`);
  const view = await ask(otherLead, 'GET', '/v1/parties/settings/goninjaV');
  assert.deepEqual([view.body.canTurnOn, view.body.whyNot, view.body.bookingOn, view.body.priceCents, view.body.cardFee], [true, null, false, 27900, { percentBps: 290, fixedCents: 0, passThrough: true }]);
  assert.deepEqual(code(await set({ bookingOn: true }, {}, otherLead)), [403, 'forbidden']);
  assert.equal((await set({ bookingOn: true })).body.bookingOn, true);
  assert.equal((await pool.query(`select booking_on from party_settings where location_id = 'goninjaW'`)).rows[0].booking_on, false);
  assert.equal((await set({ bookingOn: false })).body.bookingOn, false);
  assert.equal((await pool.query(`select 1 from audit_log where action in ('party_booking_on', 'party_booking_off')`)).rowCount, 2);
});

test('old staff paths say to refresh the page', async () => {
  const { id } = await booked();
  for (const [method, path] of [['GET', '/v1/parties/roster'], ['GET', '/v1/parties/waivers'], ['GET', '/v1/parties/change-requests'], ['POST', '/v1/parties/bookings/pty_abc/refund'],
    ['POST', '/v1/parties/bookings/pty_abc/staff'], ['PATCH', '/v1/parties/bookings/pty_abc/child-name'], ['POST', '/v1/parties/rsvp'], ['POST', `${one(id)}/refund`]] as const) {
    const got = await ask(owner, method, path, {});
    assert.deepEqual([got.status, got.body.error.message], [410, 'Refresh the page to use the new party screen.'], `${method} ${path}`);
  }
  assert.ok(child && token);
});

const refund = async (paymentRef: string, amountCents: number, key: string) => {
  await allowRefunds();
  for (const txn of gateway.transactions.values()) txn.status = 'settledSuccessfully';
  const back = await ask(owner, 'POST', `/v1/billing/payments/${paymentRef}/refund`, { confirm: true, amountCents, reason: 'Party canceled', idempotencyKey: key });
  assert.ok(back.status < 300, JSON.stringify(back.body));
};
const kept = async () => (await ledger()).reduce((sum, row) => sum + Number(row.amount_cents) + Number(row.tax_cents) + Number(row.fee_cents), 0);

test('money that went back before the cancel is not asked for again', async () => {
  const { id } = await booked(16);
  await refund((await open(id)).payment.paymentRef, 20767, 'refund-went-back-first-1');
  const party = await open(id);
  assert.deepEqual([party.payment.refundedCents, party.cancelPreview.feeCents, party.cancelPreview.refundCents, party.cancelPreview.text],
    [20767, 10000, 0, 'The party is 16 days away. $100.00 is kept. $207.67 was already given back. Nothing more is owed.']);
  const done = (await ask(lead, 'POST', `${one(id)}/cancel`, { version: party.version, reason: 'Family is sick', oldTime: 'open', feeCents: null })).body;
  assert.deepEqual([done.refundCents, done.wentBackCents, done.canRefund, done.text], [0, 20767, false, 'The party is canceled. $207.67 was already given back. Nothing more is owed.']);
  assert.deepEqual([(await board()).body.attention.refundsOwed, await kept()], [[], 10000]);
});

test('a part that went back first is taken off what is still owed, and it is never below zero', async () => {
  const some = await booked(16);
  await refund((await open(some.id)).payment.paymentRef, 5000, 'refund-went-back-part-1');
  assert.match((await open(some.id)).cancelPreview.text, /\$100\.00 is kept\. \$50\.00 was already given back\. \$157\.67 still goes back\./);
  const done = (await ask(owner, 'POST', `${one(some.id)}/cancel`, { version: (await open(some.id)).version, reason: 'Family is sick', oldTime: 'open', feeCents: null })).body;
  assert.deepEqual([done.refundCents, done.canRefund], [15767, true]);
  assert.match(done.text, /\$157\.67 still has to be refunded\. That part has not moved yet\./);
  assert.deepEqual((await board()).body.attention.refundsOwed.map((row: any) => row.refundCents), [15767]);
  await refund(done.paymentRef, 15767, 'refund-went-back-part-2');
  assert.deepEqual([(await board()).body.attention.refundsOwed, await kept()], [[], 10000]);

  const all = await booked(17, { host: { ...host, email: 'all@example.test' } });
  await refund((await open(all.id)).payment.paymentRef, 30767, 'refund-went-back-all-01');
  const preview = (await open(all.id)).cancelPreview;
  assert.deepEqual([preview.feeCents, preview.refundCents], [0, 0]);
  assert.match(preview.text, /\$307\.67 was already given back\. Nothing more is owed\./);
});

test('a time that another one overlaps is not opened when its party moves or is canceled', async () => {
  for (const what of ['cancel', 'move'] as const) {
    await clearParties();
    const first = await booked(30);
    // Another party at 2:00, on top of the one at 1:00.
    const paid = await pay(await addSlot(30, '14:00'), { host: { ...host, email: 'second@example.test' } });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    const spare = await addSlot(40);
    const done = await ask(lead, 'POST', `${one(first.id)}/${what}`, { version: (await open(first.id)).version, reason: 'Family is sick', slotId: spare, oldTime: 'open', feeCents: null });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.oldTimeNote, 'The old time stays closed, because another party time is too close to it.');
    if (what === 'cancel') assert.match(done.body.text, /The old time stays closed/);
    assert.match((await open(first.id)).history[0].text, /The old time stays closed, because/);
    assert.deepEqual(await slotRow(first.slotId), { status: 'closed', reason: 'staff' });
    assert.deepEqual(code(await pay(first.slotId, { host: { ...host, email: 'next@example.test' } })), [409, 'slot_taken']);
  }
});

test('a login with payments off at this location sees the party and the guests, and no money, and takes none', async () => {
  const { id } = await booked();
  const unpaid = login({ role: 'staff', email: 'desk4@example.test', platformRole: 'front_desk', locationIds: ['goninjaW'], moneySchools: [] });
  const [own, shown] = [await open(id), await open(id, unpaid)];
  assert.ok(own.payment.totalCents > 0 && own.cancelPreview.paidCents > 0);
  assert.deepEqual([shown.hostName, shown.payment, shown.paid, shown.cancelPreview], [own.hostName, null, null, null]);
  assert.deepEqual([shown.may.book, shown.may.takeCard, shown.may.cancel], [true, false, false]);
  const cents = String(own.payment.totalCents);
  for (const text of [JSON.stringify(shown), JSON.stringify((await board(unpaid)).body)]) assert.ok(!text.includes(cents) && !text.includes((own.payment.totalCents / 100).toFixed(2)), text.slice(0, 300));
  const slotId = await addSlot(40);
  assert.deepEqual(code(await atDesk(slotId, {}, unpaid)), [403, 'no_money_here']);
  assert.equal(gateway.sent.length, 1, 'only the family paid');
});
