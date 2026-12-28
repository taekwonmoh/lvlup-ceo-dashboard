/** A camp payment never pays for a child who still comes, a payment that went back is never owed twice, and a child who paid can come another week. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { followUpDepsFromEnv } from '../src/payment-followup.ts';
import { sendLateSaleReceipts } from '../src/sale-receipt.ts';
import { allowRefunds, ENV, gateway, pool } from './money-desk.ts';
import {
  addWeek, ask, attention, clearCamps, closeCamps, code, day, front, kid, lead, ledger, newKey, notice, openCamps, orderRow, outside, owner, pay, refund, roster, rowOf, settle, settleAll, spots, STAFF, takeOff, taken, token, wentBack,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_owed'));
after(closeCamps);
beforeEach(async () => { await clearCamps(); await allowRefunds(); });

const refOf = async (n = 0) => String((await ledger()).filter(line => line.entry_type === 'payment')[n].payment_ref);
const billing = async (ref: string, who = owner) => (await ask(who, 'GET', '/v1/billing/transactions?limit=50')).body.transactions.find((one: any) => one.paymentRef === ref);

// ---------------------------------------------------------------------------
// 1: what is left of a payment is the money of the children who still come.
// ---------------------------------------------------------------------------

test('two weeks, one went back: Billing cannot give the other week back while the child still comes', async () => {
  const one = await addWeek({ name: 'One' }), two = await addWeek({ from: 67, name: 'Two' });
  await pay({ children: [kid([one, two])] });
  settleAll();
  const ref = await refOf();
  assert.equal((await takeOff(two)).status, 200);
  // Both windows were open before the first press.
  const first = await refund(ref, 30767), second = await refund(ref, 30767);
  assert.equal(first.status, 201);
  assert.deepEqual(code(second), [409, 'take_off_first']);
  assert.match(second.body.error.message, /\$307\.67 of this payment went back already\. What is left is for Riley on One.*still on the list/);
  assert.deepEqual([await wentBack(), gateway.moneySent().length, await taken(one)], [[['Two, Riley', 30767]], 2, 1]);
  // Off the list too, the rest can go.
  await takeOff(one);
  assert.equal((await refund(ref, 30767)).status, 201);
  assert.deepEqual(await wentBack(), [['One, Riley', 30767], ['Two, Riley', 30767]]);
});

test('two children, one refunded: a second refund of the same amount is refused, also when both are pressed at once', async () => {
  for (const together of [false, true]) {
    await clearCamps();
    await allowRefunds();
    const id = await addWeek({ name: 'Week' });
    await pay({ children: [kid([id]), kid([id], { ref: 'b', first: 'Avery' })] });
    settleAll();
    const { itemId } = (await takeOff(id, 'Avery')).body.refund, ref = await refOf();
    const answers = together ? await Promise.all([refund(ref, 30767, itemId), refund(ref, 30767)]) : [await refund(ref, 30767, itemId), await refund(ref, 30767)];
    assert.deepEqual(answers.map(answer => answer.status).sort(), [201, 409], JSON.stringify(answers));
    assert.deepEqual([await wentBack(), await taken(id)], [[['Week, Avery', 30767]], 1]);
  }
});

test('everybody who is left is off the list, one of them late: a manager can still give all that is left', async () => {
  const near = await addWeek({ from: 10, name: 'Near' }), far = await addWeek({ from: 40, name: 'Far' });
  await pay({ children: [kid([near, far])] });
  settleAll();
  await takeOff(near);
  await takeOff(far);
  const ref = await refOf();
  assert.equal((await refund(ref, 30767)).status, 201);
  assert.equal((await refund(ref, 30767)).status, 201);
  assert.deepEqual(await wentBack(), [['Far, Riley', 30767], ['Near, Riley', 30767]]);
});

test('a part went back at the bank: the rest does not leave from Billing while the child is on the list, and a dispute is still written down', async () => {
  const id = await addWeek({ name: 'Week' });
  await pay({ children: [kid([id])] });
  settleAll();
  const ref = await refOf();
  await outside(ref, 'refund', 'outside-part', 5000);
  assert.deepEqual(code(await refund(ref, 25767)), [409, 'take_off_first']);
  await outside(ref, 'chargeback', 'outside-rest', null);
  assert.deepEqual(await wentBack(), [['Week, Riley', 30767]]);
});

test('Billing says what went back, for whom, and which child and date the rest is for', async () => {
  const one = await addWeek({ name: 'One' }), two = await addWeek({ from: 67, name: 'Two' });
  await pay({ children: [kid([one, two])] });
  settleAll();
  const ref = await refOf();
  const before = (await billing(ref)).camp;
  assert.deepEqual(before.map((line: any) => [line.child, line.name, line.state, line.paidCents, line.wentBackCents, line.owedCents]), [['Riley Sample', 'One', 'on', 30767, 0, 0], ['Riley Sample', 'Two', 'on', 30767, 0, 0]]);
  const { itemId } = (await takeOff(two)).body.refund;
  assert.deepEqual((await billing(ref)).camp[1], { ...before[1], state: 'off', owedCents: 30767, mayGiveCents: 30767, mayKeepCents: 0 });
  await refund(ref, 30767, itemId);
  const after = (await billing(ref)).camp;
  assert.deepEqual(after.map((line: any) => [line.name, line.state, line.wentBackCents, line.leftCents, line.owedCents]), [['One', 'on', 0, 30767, 0], ['Two', 'off', 30767, 0, 0]]);
  assert.match(after[0].date, /^One, /);
  // Somebody who cannot refund gets no names of children here, and other payments have no such list.
  assert.equal((await billing(ref, front))?.camp, undefined);
});

// ---------------------------------------------------------------------------
// 2: two parents paid for one child on one date.
// ---------------------------------------------------------------------------

const twoPayments = async () => {
  const id = await addWeek({ name: 'Week' });
  await pay({ children: [kid([id])] });
  await pay({ children: [kid([id])], buyer: { name: 'Lee Sample', email: 'lee@example.test', phone: '608-555-0188' } });
  settleAll();
  const [one, two] = await spots();
  return { id, one, two };
};
const join = (keep: string, gone: string) => ask(owner, 'POST', `${STAFF}/kids/same`, { one: { kidId: keep }, other: { kidId: gone }, same: true });
const payerOf = async (id: string) => { const { kids } = await roster(id); return [kids.length, kids[0].payment?.buyerName, kids[0].payment?.wentBackCents]; };

test('one child, two payments, one of them went back already: the other one pays for the spot, and nothing is owed', async () => {
  for (const refunded of ['one', 'two'] as const) {
    await clearCamps();
    await allowRefunds();
    const { id, one, two } = await twoPayments();
    const gone = refunded === 'one' ? one : two;
    // Given back outside the CRM, so both lines are still on the list.
    const ref = String((await pool.query(`select payment_ref from manual_payments where ref_id = $1`, [gone.order_item_id])).rows[0].payment_ref);
    assert.equal((await refund(ref, 30767)).status, 201);
    const joined = await join(one.kid_id, two.kid_id);
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    const look = await attention();
    assert.deepEqual([await payerOf(id), look.refundsOwed, look.moneyBack], [[1, refunded === 'one' ? 'Lee Sample' : 'Jordan Sample', 0], [], []], refunded);
    // The one spot has its own refund rule, and it goes to who still has money in it.
    const off = (await takeOff(id)).body.refund;
    assert.deepEqual([off.cents, off.paymentRef === ref], [30767, false]);
    assert.equal((await refund(off.paymentRef, off.cents, off.itemId)).status, 201);
    assert.equal(gateway.moneySent().length, 4);
  }
});

test('one child, two payments, a part of one went back: the whole one stays, and only the rest of the other is owed', async () => {
  for (const part of ['one', 'two'] as const) {
    await clearCamps();
    await allowRefunds();
    const { id, one, two } = await twoPayments();
    const ref = String((await pool.query(`select payment_ref from manual_payments where ref_id = $1`, [(part === 'one' ? one : two).order_item_id])).rows[0].payment_ref);
    await outside(ref, 'refund', `outside-${part}`, 10000);
    await join(one.kid_id, two.kid_id);
    const { refundsOwed, moneyBack } = await attention();
    assert.deepEqual([await payerOf(id), refundsOwed.map((row: any) => [row.buyerName, row.refundCents, row.paymentRef]), moneyBack], [[1, part === 'one' ? 'Lee Sample' : 'Jordan Sample', 0], [[part === 'one' ? 'Jordan Sample' : 'Lee Sample', 20767, ref]], []], part);
    assert.deepEqual(code(await refund(ref, 20768, refundsOwed[0].itemId)), [409, 'refund_exceeds_original']);
    assert.equal((await refund(ref, 20767, refundsOwed[0].itemId)).status, 201);
    assert.deepEqual((await attention()).refundsOwed, []);
  }
});

test('both payments went back and the child still comes: one spot, nothing owed, and staff are asked once', async () => {
  const { id, one, two } = await twoPayments();
  for (const spot of [one, two]) assert.equal((await refund(String((await pool.query(`select payment_ref from manual_payments where ref_id = $1`, [spot.order_item_id])).rows[0].payment_ref), 30767)).status, 201);
  await join(one.kid_id, two.kid_id);
  const look = await attention();
  assert.deepEqual([await taken(id), look.refundsOwed, look.moneyBack.length], [1, [], 1]);
});

test('a card payment that went back, and a line that GymDesk was paid for: the GymDesk one stays', async () => {
  const id = await addWeek({ name: 'Week' });
  await pay({ children: [kid([id])] });
  settleAll();
  const [card] = await spots();
  assert.equal((await refund(await refOf(), 30767)).status, 201);
  const hand = (await pool.query(`insert into gn_kids (location_id, first_name, last_name, age, created_at) values ('goninjaW', 'Riley', 'Sample', 9, now() + interval '1 minute') returning id`)).rows[0].id;
  await pool.query(`insert into gn_spots (session_id, kid_id, paid_how, paid_cents) values ($1, $2, 'gymdesk', 29900)`, [id, hand]);
  await join(card.kid_id, hand);
  const { kids } = await roster(id), look = await attention();
  assert.deepEqual([kids.length, kids[0].paid.how, kids[0].paid.cents, look.refundsOwed, look.moneyBack], [1, 'gymdesk', 29900, [], []]);
});

test('while a refund of one of them has no answer yet, the two lines are not put together', async () => {
  const { id, one, two } = await twoPayments();
  gateway.answer = 'drop';
  const ref = String((await pool.query(`select payment_ref from manual_payments where ref_id = $1`, [one.order_item_id])).rows[0].payment_ref);
  assert.equal((await refund(ref, 30767)).status, 502);
  const no = await join(one.kid_id, two.kid_id);
  assert.deepEqual([...code(no), await taken(id)], [409, 'refund_waiting', 2]);
});

// ---------------------------------------------------------------------------
// 3: the first camp is over.
// ---------------------------------------------------------------------------

const over = (id: string) => pool.query(`update gn_session_days set on_day = on_day - 70 where session_id = $1`, [id]);
const move = async (id: string, to: string, who = lead) => { const row = await rowOf(id); return ask(who, 'POST', `${STAFF}/spots/${row.spotId}/move`, { version: row.version, sessionId: to }); };
const back = async (id: string, to: string, who = lead) => { const row = (await roster(id)).off[0]; return ask(who, 'POST', `${STAFF}/spots/${row.spotId}/back`, { version: row.version, sessionId: to }); };

test('the first camp is over: a manager can still give the child another week, without a refund later', async () => {
  const past = await addWeek({ name: 'Past' }), next = await addWeek({ from: 90, name: 'Next' }), night = await addWeek({ kind: 'parent_night_out' }), verona = await addWeek({ locationId: 'goninjaV', from: 80 });
  await pay({ children: [kid([past])] });
  settleAll();
  await over(past);
  assert.deepEqual([(await rowOf(past)).canMove, (await roster(past, front)).kids[0].canMove], [true, false]);
  const no = await move(past, next, front);
  assert.deepEqual([...code(no), no.body.error.message], [403, 'forbidden', 'This camp is over. Only an owner or a manager can give another date now. Nothing was changed.']);
  assert.deepEqual([code(await move(past, night)), code(await move(past, verona, owner))], [[409, 'other_program'], [409, 'other_location']]);
  const done = await move(past, next);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.row.payment.refund.cents, await taken(next), await taken(past), (await attention()).refundsOwed], [0, 1, 0, []]);
  assert.equal((await takeOff(next)).body.refund.cents, 0);
});

test('taken off late, and the camp is over: "you may move" is still true for a manager, only to a date still to come', async () => {
  const past = await addWeek({ from: 10, name: 'Past' }), next = await addWeek({ from: 90, name: 'Next' }), begun = await addWeek({ from: 0, name: 'Begun' }), also = await addWeek({ from: 20 });
  await pay({ children: [kid([past])] });
  settleAll();
  assert.equal((await takeOff(past)).body.refund.cents, 0);
  await over(past);
  assert.deepEqual([(await roster(past, lead)).off[0].canPutBack, (await roster(past, front)).off[0].canPutBack], [true, false]);
  assert.deepEqual([code(await back(past, next, front)), code(await back(past, past)), code(await back(past, begun))], [[403, 'forbidden'], [409, 'over'], [409, 'over']]);
  const done = await back(past, next);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.row.payment.refund.cents, 0);
  assert.equal((await move(next, also, front)).status, 200, 'it can move again as every child can');
  assert.equal((await takeOff(also)).body.refund.cents, 0);
});

test('not after money went back, and not a child who is still here', async () => {
  const past = await addWeek({ name: 'Past' }), next = await addWeek({ from: 90 });
  await pay({ children: [kid([past])] });
  settleAll();
  await takeOff(past);
  assert.equal((await refund(await refOf(), 30767)).status, 201);
  await over(past);
  assert.deepEqual([(await roster(past, lead)).off[0].canPutBack, code(await back(past, next))], [false, [409, 'refunded']]);

  await clearCamps();
  const night = await addWeek({ kind: 'parent_night_out', from: 40 }), later = await addWeek({ kind: 'parent_night_out', from: 90 });
  await pay({ children: [kid([night])] });
  await pool.query(`update gn_session_days set on_day = $2 where session_id = $1`, [night, day(-1)]);
  const [spot] = await spots();
  await pool.query(`insert into gn_visits (kid_id, location_id, on_day, program, session_id, arrived_at, arrived_by) values ($1, 'goninjaW', $2, 'session', $3, now() - interval '2 hours', 'x@example.test')`, [spot.kid_id, day(-1), night]);
  assert.deepEqual(code(await move(night, later)), [409, 'still_here']);
});

// ---------------------------------------------------------------------------
// 4: a child without a spot, while a refund is on its way.
// ---------------------------------------------------------------------------

async function withoutSpot() {
  const full = await addWeek({ name: 'Full', spots: 1 }), other = await addWeek({ from: 67, name: 'Other' });
  gateway.answer = 'drop';
  const late = await pay({ children: [kid([full])] });
  await settle(late.key, false);
  await pool.query(`update gn_sessions set spots = 0 where id = $1`, [full]);
  await notice(late.key);
  gateway.answer = 'approve';
  gateway.transactions.set('40099990077', { status: 'settledSuccessfully', amount: '307.67', login: 'login-goninja-waunakee', invoice: (await orderRow(late.key)).invoice_number, payment: { creditCard: { cardNumber: 'XXXX1111', expirationDate: 'XXXX', cardType: 'Visa' } } });
  const [need] = (await attention()).withoutPlace;
  return { other, need, give: () => ask(front, 'POST', `${STAFF}/orders/${need.orderId}/place`, { itemId: need.itemId, sessionId: other }) };
}

test('a child without a spot gets no date while the refund is being sent or is held, and the row says so', async () => {
  for (const trouble of ['drop', 'hold'] as const) {
    await clearCamps();
    await allowRefunds();
    const { other, need, give } = await withoutSpot();
    gateway.answer = trouble;
    assert.equal((await refund(need.paymentRef, 30767, need.itemId)).status, 502);
    const no = await give();
    assert.deepEqual([...code(no), await taken(other)], [409, 'refund_waiting', 0], trouble);
    const [row] = (await attention()).withoutPlace;
    assert.deepEqual([row.canRefund, row.canGive], [false, false]);
    assert.match(row.waitingNote, trouble === 'hold' ? /holding a refund of \$307\.67 for review/ : /A refund of \$307\.67 has no clear answer yet/);
  }
});

test('Refund and Give a date at the same moment never both go through', async () => {
  for (let i = 0; i < 6; i += 1) {
    await clearCamps();
    await allowRefunds();
    const { need, give } = await withoutSpot();
    const [sent, given] = await Promise.all([refund(need.paymentRef, 30767, need.itemId), give()]);
    assert.equal([sent.status === 201, given.status === 200].filter(Boolean).length, 1, JSON.stringify([sent, given]));
  }
});

test('a refund that is owed says too when it is on its way', async () => {
  const one = await addWeek(), two = await addWeek({ from: 67 });
  await pay({ children: [kid([one, two])] });
  settleAll();
  const off = (await takeOff(two)).body.refund;
  gateway.answer = 'hold';
  assert.equal((await refund(off.paymentRef, off.cents, off.itemId)).status, 502);
  const [row] = (await attention()).refundsOwed;
  assert.deepEqual([row.canRefund, /holding a refund/.test(row.waitingNote)], [false, true]);
});

// ---------------------------------------------------------------------------
// 5: a caller who has no email.
// ---------------------------------------------------------------------------

test('a caller booked with the address of Go Ninja: no email about the money goes to our own inbox, and the screen says so', async () => {
  const id = await addWeek(), buyer = { name: 'Jordan Sample', email: 'Contact@LetsGoNinja.com', phone: '608-555-0123' };
  const total = (await ask(front, 'POST', `${STAFF}/orders/quote`, { locationId: 'goninjaW', buyer, children: [kid([id])] })).body.totalCents;
  const paid = await ask(front, 'POST', `${STAFF}/orders`, { locationId: 'goninjaW', buyer, children: [kid([id])], agreed: true, opaqueData: token, key: newKey(), expectedTotalCents: total });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  settleAll();
  const off = (await takeOff(id)).body.refund, back = await refund(off.paymentRef, off.cents, off.itemId);
  assert.deepEqual([back.status, back.body.receipt], [201, 'no_email']);
  // The morning job sends none either, and asks nobody for an address the family does not have.
  await pool.query(`update manual_payments set recorded_at = now() - interval '20 minutes'`);
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '20 minutes', updated_at = now() - interval '20 minutes'`);
  await sendLateSaleReceipts(pool as any, followUpDepsFromEnv(ENV as any, pool as any));
  assert.deepEqual([gateway.emails, (await pool.query(`select title from billing_staff_tasks where idempotency_key like 'receipt-not-sent:%'`)).rows], [[], []]);
  // A family with an address of its own gets one, as before.
  await pay({ children: [kid([id], { first: 'Avery' })] });
  assert.deepEqual(gateway.emails.map(mail => mail.to).flat(), ['jordan@example.test']);
});
