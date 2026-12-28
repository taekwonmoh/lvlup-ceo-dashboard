/** The staff side of camp booking: who may do what, prices, booking for a caller, and moving. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { gateway, pool } from './money-desk.ts';
import {
  addWeek, afterSchoolStudent, ask, attention, BASE, buyer, clearCamps, closeCamps, code, day, EARLY, front, instructor, kid, lead, ledger, lvlupLead, newKey, openCamps, otherLead, owner, pay, quote, roster, spots, STAFF, taken, token,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_staff'));
after(closeCamps);
beforeEach(clearCamps);

const booking = async (who = owner, locationId = 'goninjaW') => ask(who, 'GET', `${STAFF}/booking?locationId=${locationId}`);
const program = async (kind = 'summer_week') => (await booking()).body.programs.find((one: any) => one.kind === kind);
const cart = (children: unknown[], over: Record<string, unknown> = {}) => ({ locationId: 'goninjaW', buyer, children, agreed: true, opaqueData: token, key: newKey(), ...over });
const deskPay = async (who: string, children: unknown[], over: Record<string, unknown> = {}) => {
  const body = cart(children, over);
  const total = (await ask(who, 'POST', `${STAFF}/orders/quote`, body)).body.totalCents;
  return ask(who, 'POST', `${STAFF}/orders`, { expectedTotalCents: total, ...body });
};

test('only an owner turns booking on, and only when a family could really book', async () => {
  await pool.query(`update gn_settings set book_weeks_on = false`);
  const id = await addWeek({ open: false });
  const turn = (who: string, on = true) => ask(who, 'PUT', `${STAFF}/booking`, { locationId: 'goninjaW', on: { summer_week: on } });
  assert.deepEqual(code(await turn(lead)), [403, 'forbidden']);
  assert.deepEqual(code(await turn(owner)), [409, 'no_dates']);
  assert.equal((await program()).canTurnOn, false);
  assert.deepEqual(code(await ask(front, 'POST', `${STAFF}/sessions/${id}/booking`, { open: true })), [403, 'forbidden']);
  assert.equal((await ask(lead, 'POST', `${STAFF}/sessions/${id}/booking`, { open: true })).body.session.bookOpen, true);
  await pool.query(`update merchant_accounts set billing_paused = true where location_id = 'goninja_waunakee'`);
  assert.deepEqual(code(await turn(owner)), [409, 'no_card_account']);
  await pool.query(`update merchant_accounts set billing_paused = false`);
  const on = await turn(owner);
  assert.deepEqual([on.status, on.body.programs[0].on, on.body.programs[0].live], [200, true, true]);
  assert.equal((await ask('', 'GET', `${BASE}/switches`)).body.programs.goninjaW.summer_week, true);
  assert.equal((await turn(owner, false)).body.programs[0].on, false);
  assert.equal((await ask('', 'GET', `${BASE}/switches`)).body.programs.goninjaW.summer_week, false);
  const began = await addWeek({ from: 0, open: false });
  assert.deepEqual(code(await ask(lead, 'POST', `${STAFF}/sessions/${began}/booking`, { open: true })), [409, 'over']);
});

test('who sees it: the desk of the location, and nobody else', async () => {
  const id = await addWeek();
  const seen = await booking(front);
  assert.deepEqual([seen.status, seen.body.may], [200, { paid: true, switches: false, prices: false, dates: false, book: true, special: false }]);
  assert.deepEqual((await booking(owner)).body.may, { paid: true, switches: true, prices: true, dates: true, book: true, special: true });
  assert.deepEqual(code(await booking(instructor)), [403, 'forbidden']);
  for (const who of [otherLead, lvlupLead]) assert.equal((await booking(who)).status, 404);
  assert.equal((await ask('', 'GET', `${STAFF}/booking?locationId=goninjaW`)).status, 401);
  assert.deepEqual(code(await deskPay(instructor, [kid([id])])), [403, 'forbidden']);
  const paid = await pay({ children: [kid([id])] });
  assert.equal(paid.status, 200);
  assert.equal((await roster(id, instructor)).kids[0].payment, null, 'an instructor sees no money and no phone of who paid');
  assert.deepEqual(code(await ask(otherLead, 'GET', `${STAFF}/orders/${paid.key}`)), [404, 'not_found']);
  assert.equal((await ask(front, 'GET', `${STAFF}/orders/${paid.key}`)).body.status, 'paid');
});

test('a manager changes the usual price, the early steps, and one date, and never over somebody else', async () => {
  const id = await addWeek({ on: '2027-08-02' }), before = await program();
  const body = { locationId: 'goninjaW', kind: 'summer_week', was: before.version, prices: [{ from: null, cents: 29900, afterSchoolCents: null }, { from: '2027-08-01', cents: 31900, afterSchoolCents: null }], early: [] };
  assert.deepEqual(code(await ask(front, 'PUT', `${STAFF}/prices`, body)), [403, 'forbidden']);
  const saved = await ask(lead, 'PUT', `${STAFF}/prices`, body);
  assert.deepEqual(saved.body.programs[0].prices.map((row: any) => [row.from, row.cents]), [[null, 29900], ['2027-08-01', 31900]]);
  assert.equal((await quote({ children: [kid([id])] })).body.lines[0].cents, 31900);
  assert.deepEqual(code(await ask(owner, 'PUT', `${STAFF}/prices`, body)), [409, 'changed']);
  // The code of the prices can be all digits by chance. That is no card number.
  const digits = '4111' + '1111'.repeat(3);
  assert.deepEqual(code(await ask(owner, 'PUT', `${STAFF}/prices`, { ...body, was: digits })), [409, 'changed']);
  assert.deepEqual(code(await ask(owner, 'PUT', `${STAFF}/prices`, { ...body, note: digits })), [400, 'no_card_numbers']);
  const was = (await program()).version;
  for (const [want, over] of [['bad_price', { prices: [] }], ['bad_price', { prices: [{ from: '2027-08-01', cents: 100 }] }], ['bad_price', { prices: [{ from: null, cents: 50 }] }], ['bad_percent', { early: [{ until: day(5), percentOff: 0 }] }], ['same_twice', { early: [{ until: day(5), percentOff: 5 }, { until: day(5), percentOff: 6 }] }]] as const) {
    assert.deepEqual(code(await ask(lead, 'PUT', `${STAFF}/prices`, { ...body, was, ...over })), [400, want]);
  }
  const price = (cents: number | null, own: unknown) => ask(lead, 'POST', `${STAFF}/sessions/${id}/price`, { cents, afterSchoolCents: null, was: { cents: own, afterSchoolCents: null } });
  assert.deepEqual([(await price(20000, null)).body.session.priceCents, (await price(null, 20000)).body.session.priceCents], [20000, 31900]);
  assert.deepEqual(code(await price(25000, 20000)), [409, 'changed']);
});

test('book for a caller: also a closed date, for a child on file, with the early price somebody asked for in time', async () => {
  await pool.query(EARLY);
  await pool.query(`update gn_price_steps set until_day = until_day - 400`);
  const id = await addWeek({ open: false });
  const honored = { percentOff: 10, reason: 'Emailed us on Dec 28' };
  const paid = await deskPay(front, [kid([id], { special: honored, care: undefined })]);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.deepEqual([paid.body.confirmation.totalCents, !!paid.body.orderId], [27690, true]);
  const row = (await roster(id)).kids[0];
  assert.deepEqual([row.payment.priceWords, row.payment.reason, row.kid.allergies, row.kid.noAllergiesOn], ['Special price, 10% off', 'Emailed us on Dec 28', [], null]);
  assert.match((await ledger())[0].recorded_by, /front@example\.test/);

  // The same child again, from the list. The name comes from there.
  const two = await addWeek({ from: 67, open: false });
  assert.equal((await deskPay(front, [{ ref: 'a', kidId: row.kid.kidId, first: 'Wrong', last: 'Name', sessionIds: [two] }])).status, 200);
  assert.deepEqual([(await pool.query('select 1 from gn_kids')).rowCount, (await roster(two)).kids[0].kid.first], [1, 'Riley']);
  assert.deepEqual(code(await deskPay(front, [{ ref: 'a', kidId: row.kid.kidId, sessionIds: [two] }], { expectedTotalCents: 30767 })), [409, 'already_on']);

  for (const [who, special, want] of [[front, { percentOff: 20, reason: 'Friend' }, 'forbidden'], [front, { cents: 10000, reason: 'Friend' }, 'forbidden'], [front, { percentOff: 10, reason: '' }, 'reason_required'], [lead, { cents: 10000 }, 'reason_required'], [lead, { cents: 10, reason: 'Friend' }, 'bad_price'], [lead, { percentOff: 10, cents: 10000, reason: 'Both' }, 'bad_price']] as const) {
    assert.equal((await ask(who, 'POST', `${STAFF}/orders/quote`, cart([kid([id], { first: 'Quinn', special })]))).body.error?.code, want);
  }
  const manager = await deskPay(lead, [kid([id], { first: 'Quinn', special: { cents: 10000, reason: 'Our coach’s child' } })]);
  assert.deepEqual([manager.status, manager.body.confirmation.totalCents], [200, 10290]);
  // The website never takes a special price.
  await pool.query(`update gn_sessions set book_open = true`);
  assert.equal((await quote({ children: [kid([id], { first: 'Parker', special: { cents: 100, reason: 'Please' } })] })).body.subtotalCents, 29900);
});

test('the desk hears the same about a declined card, a wrong total, and the key of a press', async () => {
  const id = await addWeek(), key = newKey();
  gateway.answer = 'decline';
  assert.equal((await deskPay(front, [kid([id])], { key })).status, 402);
  gateway.answer = 'approve';
  assert.deepEqual(code(await ask(front, 'POST', `${STAFF}/orders`, cart([kid([id])], { expectedTotalCents: 1 }))), [409, 'total_changed']);
  assert.deepEqual(code(await ask(front, 'POST', `${STAFF}/orders`, cart([kid([id])], { expectedTotalCents: 30767, agreed: false }))), [400, 'must_agree']);
  const good = cart([kid([id])], { expectedTotalCents: 30767 });
  const both = await Promise.all([ask(front, 'POST', `${STAFF}/orders`, good), ask(front, 'POST', `${STAFF}/orders`, good)]);
  assert.ok(both.every(answer => [200, 202].includes(answer.status)));
  assert.deepEqual([gateway.moneySent().length, await taken(id)], [2, 1]);
});

test('moving to a date with another price says so, and nobody is charged or given anything', async () => {
  const [one, two, verona, night] = [await addWeek({ name: 'Week 1' }), await addWeek({ from: 67, name: 'Week 7' }), await addWeek({ locationId: 'goninjaV' }), await addWeek({ kind: 'parent_night_out' })];
  await pool.query(`update gn_sessions set price_cents = 31900 where id = $1`, [two]);
  await pay({ children: [kid([one])] });
  const row = (await roster(one)).kids[0];
  const move = (sessionId: string, version = row.version) => ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/move`, { version, sessionId });
  assert.deepEqual([code(await move(verona)), code(await move(night)), code(await move(one))], [[409, 'other_location'], [409, 'other_program'], [400, 'same_date']]);
  assert.equal((await move(two, 'older')).status, 409);
  await pool.query(`update gn_sessions set spots = 0 where id = $1`, [two]);
  assert.deepEqual(code(await move(two)), [409, 'full']);
  await pool.query(`update gn_sessions set spots = 1 where id = $1`, [two]);
  const moved = await move(two);
  assert.equal(moved.body.difference.cents, 2000);
  assert.match(moved.body.difference.words, /^Week 7, .+ costs \$20\.00 more than was paid\. Nothing was charged\.$/);
  assert.equal((await roster(two)).kids[0].payment.difference.cents, 2000);
  assert.deepEqual([gateway.moneySent().length, (await ledger()).length, await taken(one), await taken(two)], [1, 1, 0, 1]);
  assert.match((await roster(one)).off[0].reason, /^Moved to Week 7/);
  assert.deepEqual((await attention()).refundsOwed, []);
});

test('a card payment cannot be changed by hand, or typed in', async () => {
  const id = await addWeek();
  await pay({ children: [kid([id])] });
  const row = (await roster(id)).kids[0];
  assert.deepEqual(code(await ask(owner, 'PATCH', `${STAFF}/spots/${row.spotId}`, { version: row.version, paidHow: 'not_paid', paidCents: null })), [409, 'paid_by_card']);
  // An older page sends back what it was given, with a new note.
  const note = await ask(owner, 'PATCH', `${STAFF}/spots/${row.spotId}`, { version: row.version, paidHow: 'card', paidCents: row.paid.cents, note: 'Brings a brother' });
  assert.deepEqual([note.status, note.body.row.note, note.body.row.paid.how], [200, 'Brings a brother', 'card'], JSON.stringify(note.body));
  assert.deepEqual(code(await ask(owner, 'POST', `${STAFF}/sessions/${id}/kids`, { key: newKey(), new: { first: 'Avery', last: 'Sample' }, paidHow: 'card', paidCents: 100 })), [400, 'bad_pay']);
});

test('two lines for one child with a payment on each: one spot, and the second payment is owed back', async () => {
  const id = await addWeek();
  await pay({ children: [kid([id])] });
  await pay({ children: [kid([id])], buyer: { name: 'Lee Sample', email: 'lee@example.test', phone: '608-555-0188' } });
  const [one, two] = await spots();
  await pool.query(`select gn_join_kids($1, $2, 'owner@example.test')`, [one.kid_id, two.kid_id]);
  assert.equal(await taken(id), 1);
  const owed = (await attention()).refundsOwed;
  assert.deepEqual([owed.length, owed[0].refundCents, owed[0].buyerName], [1, 30767, 'Lee Sample']);

  // Added by hand and not paid, then paid online under another email: the payment stays with the one spot.
  await clearCamps();
  const again = await addWeek();
  const hand = (await pool.query(`insert into gn_kids (location_id, first_name, last_name, age) values ('goninjaW', 'Riley', 'Sample', 9) returning id`)).rows[0].id;
  await pool.query(`insert into gn_spots (session_id, kid_id) values ($1, $2)`, [again, hand]);
  await pay({ children: [kid([again])] });
  const online = (await spots()).find(row => row.paid_how === 'card');
  await pool.query(`select gn_join_kids($1, $2, 'owner@example.test')`, [hand, online.kid_id]);
  const [row] = (await roster(again)).kids;
  assert.deepEqual([(await roster(again)).kids.length, row.paid.how, row.payment.cents, (await attention()).refundsOwed], [1, 'card', 30767, []]);
});

test('every refund the desk still has to press names its payment, also for a child without a spot', async () => {
  const id = await addWeek(), full = await addWeek({ from: 70 });
  const paid = await pay({ children: [kid([id])] });
  const [row] = (await roster(id)).kids;
  const off = await ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Family trip' });
  const { invoiceNumber } = paid.body.confirmation;
  assert.deepEqual([off.body.refund.invoiceNumber, off.body.refund.cents], [invoiceNumber, paid.body.confirmation.totalCents]);
  assert.deepEqual((await attention()).refundsOwed.map((one: any) => one.invoiceNumber), [invoiceNumber]);
  const second = await pay({ children: [kid([full], { first: 'Avery' })] });
  await pool.query(`delete from gn_spots where session_id = $1`, [full]);
  await pool.query(`update gn_order_items set needs_place = true, needs_place_why = 'Full.' where session_id = $1`, [full]);
  const [without] = (await attention()).withoutPlace;
  assert.deepEqual([without.child, without.invoiceNumber, without.canRefund, typeof without.refundNote], ['Avery Sample', second.body.confirmation.invoiceNumber, false, 'string'], 'card refunds are off here, and the page says so');
  assert.equal((await ask(front, 'GET', `${STAFF}/booking?locationId=goninjaW`)).body.attention.withoutPlace[0].refundNote, null, 'the front desk is not told about a switch it cannot see');
});

test('the page of a student shows that child’s camps, and only at locations of the login', async () => {
  const memberId = await afterSchoolStudent(), soon = await addWeek({ name: 'Week 1' }), late = await addWeek({ from: 3, name: 'Week 0' }), old = await addWeek({ from: -100, name: 'Last year' });
  for (const id of [soon, late]) assert.equal((await deskPay(front, [{ ref: 'a', memberId, sessionIds: [id] }])).status, 200);
  await pool.query(`insert into gn_spots (session_id, kid_id) select $1, id from gn_kids where member_id = $2`, [old, memberId]);
  const seen = await ask(front, 'GET', `${STAFF}/kids/spots?memberId=${memberId}`);
  assert.deepEqual(seen.body.spots.map((one: any) => [one.name, one.paid.how, one.askedToMove, one.over]), [['Week 0', 'card', false, false], ['Week 1', 'card', false, false]]);
  assert.match(seen.body.spots[0].refund, /so there is no refund/);
  assert.match(seen.body.spots[1].refund, /All of the \$\d+\.\d\d goes back/);
  assert.deepEqual(code(await ask(instructor, 'GET', `${STAFF}/kids/spots?memberId=${memberId}`)), [403, 'forbidden']);
  assert.equal((await ask(lvlupLead, 'GET', `${STAFF}/kids/spots?memberId=${memberId}`)).status, 404);
  assert.equal((await ask(front, 'GET', `${STAFF}/kids/spots?memberId=nobody`)).status, 404);
  assert.equal((await ask(front, 'GET', `${STAFF}/sessions`)).body.may.booking, true);
  assert.equal((await ask(instructor, 'GET', `${STAFF}/sessions`)).body.may.booking, false);
});
