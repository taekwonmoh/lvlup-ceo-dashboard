/**
 * A part of a camp payment goes back and the child still comes: a cheaper week after a move, or an
 * early price given later. The spot, the lists, and the next move or refund stay right. A pretend
 * payment company, invented families.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { allowRefunds, gateway, pool } from './money-desk.ts';
import {
  addWeek, ask, attention, clearCamps, closeCamps, code, family, familyCode, front, kid, lead, ledger, openCamps, outside, owner, pay, refund, roster, rowOf, settleAll, STAFF, taken, takeOff, wentBack,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_part'));
after(closeCamps);
beforeEach(async () => { await clearCamps(); await allowRefunds(); });

const refOf = async () => String((await ledger()).find(line => line.entry_type === 'payment')!.payment_ref);
const camp = async (ref: string, who = owner) => (await ask(who, 'GET', '/v1/billing/transactions?limit=50')).body.transactions.find((one: any) => one.paymentRef === ref).camp;
const keeps = { keepsSpot: true };
const part = (ref: string, cents: number, itemId?: string, who = owner, more: Record<string, unknown> = {}) => refund(ref, cents, itemId, who, undefined, { ...keeps, ...more });
const move = async (from: string, to: string, who = owner) => { const row = await rowOf(from); return ask(who, 'POST', `${STAFF}/spots/${row.spotId}/move`, { version: row.version, sessionId: to }); };
const back = async (id: string, body = {}) => { const row = (await roster(id)).off[0]; return ask(front, 'POST', `${STAFF}/spots/${row.spotId}/back`, { version: row.version, ...body }); };
const price = (id: string, cents: number) => pool.query(`update gn_sessions set price_cents = $2 where id = $1`, [id, cents]);

/** Riley paid $299 and the card fee for week X, and was moved to week Y, which costs $200. */
async function cheaper(who = owner) {
  const x = await addWeek({ name: 'Week X' }), y = await addWeek({ from: 67, name: 'Week Y' });
  await price(y, 20000);
  const paid = await pay({ children: [kid([x])] });
  settleAll();
  const ref = await refOf(), moved = await move(x, y, who);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  return { x, y, ref, moved, link: familyCode(paid), itemId: moved.body.row.payment.itemId as string };
}

test('a cheaper week: a manager gives the difference back, the child keeps the spot, and nobody is asked whether the child comes', async () => {
  const { y, ref, moved, itemId, link } = await cheaper(lead);
  assert.deepEqual([moved.body.difference.cents, moved.body.difference.giveBackCents], [-9900, 9900]);
  assert.match(moved.body.difference.words, /^Week Y, .* costs \$99\.00 less than was paid\. Nothing was given back\.$/);
  const [line] = await camp(ref, lead);
  assert.deepEqual([line.state, line.mayGiveCents, line.mayKeepCents], ['on', 0, 30766]);

  const answer = await part(ref, 9900, itemId, lead);
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.deepEqual([await wentBack(), await taken(y), gateway.moneySent().length], [[['Week X, Riley', 9900]], 1, 2]);
  const { payment } = await rowOf(y);
  assert.deepEqual([payment.wentBackCents, payment.difference.openCents, payment.refund.cents], [9900, 0, 20867]);
  assert.match(payment.difference.words, /costs \$99\.00 less than was paid\. \$99\.00 was given back, and the child kept the spot\.$/);
  const now = await attention();
  assert.deepEqual([now.moneyBack, now.refundsOwed], [[], []], 'nothing to ask, and nothing more is owed');
  assert.equal((await family(link)).body.children[0].places[0].wentBackCents, 9900);
  const { text } = (await pool.query(`select detail->>'text' as text from audit_log where action = 'gn_part_given_back'`)).rows[0];
  assert.equal(text, '$99.00 was given back, and the child keeps the spot: Family trip');
});

test('the difference went back, then the child is taken off and put back, or moved again: the rest still pays, and each number is right', async () => {
  const { x, y, ref, itemId } = await cheaper();
  await part(ref, 9900, itemId);
  const off = await takeOff(y);
  assert.deepEqual([off.body.refund.cents, (await roster(y)).off[0].canPutBack], [20867, true]);
  const there = await back(y);
  assert.equal(there.status, 200, JSON.stringify(there.body));
  assert.deepEqual([there.body.row.payment.wentBackCents, there.body.row.payment.difference, await taken(y), (await attention()).refundsOwed, (await attention()).moneyBack], [9900, null, 1, [], []]);
  // Back to the first week: now it costs more than what is left.
  const moved = await move(y, x);
  assert.deepEqual([moved.body.difference.cents, moved.body.difference.giveBackCents], [9900, 0]);
  assert.match(moved.body.difference.words, /^Week X, .* costs \$99\.00 more than was paid, after the \$99\.00 that went back earlier\. Nothing was charged\.$/);
  assert.deepEqual([(await attention()).moneyBack, (await rowOf(x)).payment.difference.words], [[], moved.body.difference.words]);
  // The rest goes back by the rule, and then there is nothing to put back.
  const owed = (await takeOff(x)).body.refund;
  assert.equal(owed.cents, 20867);
  assert.equal((await refund(ref, owed.cents, itemId)).status, 201);
  assert.deepEqual([(await wentBack())[0][1], (await roster(x)).off[0].canPutBack, code(await back(x))], [30767, false, [409, 'refunded']]);
});

test('only an owner or a manager, only less than what is left, only with the choice, and only while the child is on the list', async () => {
  const { y, ref, itemId } = await cheaper();
  const sent = () => gateway.moneySent().length;
  const plain = await refund(ref, 9900, itemId);
  assert.deepEqual(code(plain), [409, 'still_on_list']);
  assert.match(plain.body.error.message, /^Riley is on the list for this date\. An owner or a manager can give back a part, such as a price difference, and the child keeps the spot: reload this page, press Refund, and choose the child\. To give back all of it, take the child off the list first\. Nothing was sent\.$/);
  assert.deepEqual(code(await refund(ref, 9900, itemId, owner, undefined, { anyway: true })), [409, 'still_on_list']);
  for (const all of [30767, 30768]) assert.notEqual((await part(ref, all, itemId)).status, 201);
  assert.deepEqual(code(await part(ref, 30767, itemId)), [409, 'take_off_first']);
  assert.deepEqual(code(await part(ref, 9900)), [409, 'take_off_first'], 'without a child nobody knows whose money it is');
  assert.equal((await part(ref, 9900, itemId, front)).status, 403);
  assert.deepEqual([(await camp(ref, front) ?? [{ mayKeepCents: 0 }])[0].mayKeepCents, sent()], [0, 1]);
  // Somebody took the child off a moment ago.
  await takeOff(y);
  const late = await part(ref, 9900, itemId);
  assert.deepEqual([...code(late), late.body.error.message, sent()], [409, 'changed', 'Riley is off the list for this date now. Reload this page and look again. Nothing was sent.', 1]);
});

test('two weeks in one payment: the part comes off the week that was chosen, and the other week is not touched', async () => {
  const one = await addWeek({ name: 'One' }), two = await addWeek({ from: 67, name: 'Two' });
  await pay({ children: [kid([one, two])] });
  settleAll();
  const ref = await refOf(), itemId = (await rowOf(two)).payment.itemId;
  // The early price, given later to a family that paid full price.
  assert.equal((await part(ref, 2990, itemId, lead)).status, 201);
  assert.deepEqual([await wentBack(), (await rowOf(one)).payment.wentBackCents, (await rowOf(two)).payment.wentBackCents, (await attention()).moneyBack], [[['Two, Riley', 2990]], 0, 2990, []]);
  // A second part, up to one cent less than what is left.
  assert.deepEqual(code(await part(ref, 27777, itemId)), [409, 'take_off_first']);
  assert.equal((await part(ref, 27776, itemId)).status, 201);
  assert.deepEqual([(await rowOf(two)).payment.refund.cents, await taken(two), (await attention()).moneyBack], [1, 1, []]);
});

test('the answer of the bank was lost: the part is one refund, and nobody is asked about the child after it is found', async () => {
  const { y, ref, itemId } = await cheaper();
  gateway.answer = 'drop';
  const lost = await part(ref, 9900, itemId);
  gateway.answer = 'approve';
  assert.deepEqual(code(lost), [502, 'refund_unconfirmed']);
  assert.deepEqual(code(await part(ref, 9900, itemId)), [409, 'refund_waiting'], 'never a second time');
  const { idempotency_key: claim, invoice_number: invoice, ref_trans_id: refTransId } = (await pool.query(`select idempotency_key, invoice_number, ref_trans_id from billing_gateway_claims where kind = 'refund'`)).rows[0];
  gateway.transactions.set('40099990044', { status: 'refundSettledSuccessfully', amount: '99.00', login: 'login-goninja-waunakee', refTransId, invoice, batchId: 'b1' });
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '1 hour', updated_at = now() - interval '1 hour'`);
  const found = await ask(owner, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent(claim)}`, { outcome: 'charged', transactionId: '40099990044' });
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.deepEqual([await wentBack(), (await attention()).moneyBack, await taken(y), (await rowOf(y)).payment.difference.openCents], [[['Week X, Riley', 9900]], [], 1, 0]);
});

test('after a part, the bank takes the rest or somebody refunds in Authorize.net: then staff are asked, and Keep still works', async () => {
  const { y, ref, itemId } = await cheaper();
  await part(ref, 2000, itemId);
  await outside(ref, 'refund', 'outside-part', 7900);
  const [asked] = (await attention()).moneyBack;
  assert.deepEqual([asked.wentBackCents, asked.child], [9900, 'Riley Sample']);
  const kept = await ask(front, 'POST', `${STAFF}/spots/${asked.spotId}/keep`, { version: asked.version });
  assert.deepEqual([kept.status, kept.body.attention.moneyBack], [200, []]);
  assert.match((await rowOf(y)).payment.difference.words, /\$99\.00 was given back, and the child kept the spot\.$/);
  // Another part of ours asks nothing. The bank does.
  assert.equal((await part(ref, 1000, itemId)).status, 201);
  assert.deepEqual((await attention()).moneyBack, []);
  await takeOff(y);
  assert.equal((await back(y)).status, 200, 'staff said the child comes, and some of the payment is left');
  assert.deepEqual((await attention()).moneyBack, [], 'and it is not asked again');
  await outside(ref, 'chargeback', 'outside-rest', null);
  assert.deepEqual((await attention()).moneyBack.map((row: any) => row.wentBackCents), [30767]);
});

test('the price difference is never given back twice: two managers press it, and a window that was open since before says so', async () => {
  const { ref, itemId, y } = await cheaper();
  const url = `/v1/billing/payments/${ref}/refund`, press = (key: string, more = {}) => ({ confirm: true, amountCents: 9900, reason: 'Cheaper week', idempotencyKey: `refund-part-${key}`, itemId, keepsSpot: true, keptFor: 'difference', wentBackCents: 0, ...more });
  // One press that arrives twice is one refund.
  const once = await Promise.all([1, 2].map(() => ask(owner, 'POST', url, press('one-press'))));
  assert.ok(once.some(answer => answer.status === 201), JSON.stringify(once.map(answer => answer.body)));
  assert.deepEqual([await wentBack(), gateway.moneySent().length], [[['Week X, Riley', 9900]], 2]);
  // Another manager opened the window before that, and presses now.
  const second = await ask(lead, 'POST', url, press('two-press'));
  assert.deepEqual([...code(second), second.body.error.message], [409, 'changed', '$99.00 went back meanwhile. Look again. Nothing was sent.']);
  // The page of before does not say what it saw.
  const old = await ask(owner, 'POST', url, press('old-page', { wentBackCents: undefined }));
  assert.deepEqual([...code(old), /Reload it and look again/.test(old.body.error.message)], [409, 'changed', true]);
  assert.deepEqual([await wentBack(), gateway.moneySent().length, (await rowOf(y)).payment.difference.openCents], [[['Week X, Riley', 9900]], 2, 0]);
  // Somebody who looks again and still means it can give more.
  assert.equal((await ask(lead, 'POST', url, press('meant', { wentBackCents: 9900, keptFor: 'price', amountCents: 1000 }))).status, 201);
  assert.deepEqual(await wentBack(), [['Week X, Riley', 10900]]);
});

test('two managers at the same moment, each with an open window: one refund', async () => {
  const { ref, itemId } = await cheaper();
  const answers = await Promise.all([owner, lead].map((who, n) => ask(who, 'POST', `/v1/billing/payments/${ref}/refund`, { confirm: true, amountCents: 9900, reason: 'Cheaper week', idempotencyKey: `refund-part-both-${n}-press`, itemId, keepsSpot: true, wentBackCents: 0 })));
  assert.equal(answers.filter(answer => answer.status === 201).length, 1, JSON.stringify(answers.map(answer => answer.body)));
  assert.deepEqual([await wentBack(), gateway.moneySent().length], [[['Week X, Riley', 9900]], 2]);
});

test('a child who was taken off: the owed money, more than the rule gives, and the whole payment also look at what went back since the window opened', async () => {
  const x = await addWeek({ name: 'Week X', from: 5 });
  await pay({ children: [kid([x])] });
  settleAll();
  const ref = await refOf(), itemId = (await rowOf(x)).payment.itemId;
  assert.equal((await takeOff(x)).body.refund.cents, 0);
  assert.equal((await refund(ref, 10000, itemId, owner, undefined, { anyway: true })).status, 201);
  const again = await refund(ref, 10000, itemId, owner, undefined, { anyway: true, wentBackCents: 0 });
  assert.deepEqual(code(again), [409, 'changed']);
  assert.deepEqual(code(await refund(ref, 10000, itemId, owner, undefined, { anyway: true, wentBackCents: undefined })), [409, 'changed'], 'a page from before');
  assert.deepEqual(code(await refund(ref, 20767, undefined, owner, undefined, { everybody: true, wentBackCents: 0 })), [409, 'changed']);
  assert.deepEqual(await wentBack(), [['Week X, Riley', 10000]]);
});

test('an early price that was given later goes along to another week: the same price costs nothing more, and a difference is still a difference', async () => {
  const x = await addWeek({ name: 'Week X' }), y = await addWeek({ from: 67, name: 'Week Y' }), z = await addWeek({ from: 74, name: 'Week Z' });
  await price(z, 20000);
  await pay({ children: [kid([x])] });
  settleAll();
  const ref = await refOf(), itemId = (await rowOf(x)).payment.itemId;
  assert.equal((await part(ref, 2990, itemId, lead, { keptFor: 'price' })).status, 201);
  const same = await move(x, y);
  assert.deepEqual([same.status, same.body.difference, same.body.row.payment.difference], [200, null, null], JSON.stringify(same.body.difference));
  // The cheaper week: the family paid $269.10 for it, so the difference is what is left over that.
  const less = await move(y, z);
  assert.equal(less.body.difference.cents < 0, true);
  const open = less.body.difference.giveBackCents;
  assert.equal((await part(ref, open, itemId, lead, { keptFor: 'difference' })).status, 201);
  // Back to a full week: the difference counts again, the early price does not.
  const again = await move(z, x);
  assert.equal(again.body.difference.cents, open, again.body.difference.words);
});

test('while a part is on its way nobody can move the child, so the difference is not lost', async () => {
  const { x, y, ref, itemId } = await cheaper();
  gateway.answer = 'drop';
  assert.deepEqual(code(await part(ref, 9900, itemId, owner, { keptFor: 'difference' })), [502, 'refund_unconfirmed']);
  gateway.answer = 'approve';
  const stopped = await move(y, x);
  assert.deepEqual(code(stopped), [409, 'refund_waiting']);
  assert.deepEqual([await taken(x), await taken(y)], [0, 1]);
  const { idempotency_key: claim, invoice_number: invoice, ref_trans_id: refTransId } = (await pool.query(`select idempotency_key, invoice_number, ref_trans_id from billing_gateway_claims where kind = 'refund'`)).rows[0];
  gateway.transactions.set('40099990045', { status: 'refundSettledSuccessfully', amount: '99.00', login: 'login-goninja-waunakee', refTransId, invoice, batchId: 'b1' });
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '1 hour', updated_at = now() - interval '1 hour'`);
  assert.equal((await ask(owner, 'POST', `/v1/billing/charges-to-check/${encodeURIComponent(claim)}`, { outcome: 'charged', transactionId: '40099990045' })).status, 200);
  const moved = await move(y, x);
  assert.deepEqual([moved.status, moved.body.difference.cents], [200, 9900], 'and now the move knows about it');
});

test('two entries of one child are put together after a part went back: the spot stays, each payment keeps its own number, and nobody is asked again', async () => {
  const one = await addWeek({ name: 'One' }), two = await addWeek({ from: 67, name: 'Two' });
  await pay({ children: [kid([one])] });
  await pay({ children: [kid([two])], buyer: { name: 'Lee Sample', email: 'lee@example.test', phone: '608-555-0188' } });
  settleAll();
  const { payment } = await rowOf(two);
  assert.equal((await part(payment.paymentRef, 2000, payment.itemId)).status, 201);
  const ids = [(await rowOf(one)).kid.kidId, (await rowOf(two)).kid.kidId];
  const joined = await ask(owner, 'POST', `${STAFF}/kids/same`, { one: { kidId: ids[0] }, other: { kidId: ids[1] }, same: true });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const now = await attention();
  assert.deepEqual([now.moneyBack, now.refundsOwed, (await rowOf(one)).payment.wentBackCents, (await rowOf(two)).payment.wentBackCents, (await rowOf(two)).payment.keptSpotCents], [[], [], 0, 2000, 2000]);
});
