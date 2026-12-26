/**
 * We canceled: everything goes back. Also for a child who was taken off that date earlier by the usual
 * rule, whose free credit was used up then, or whose payment had stayed with it. And one child on two
 * lines of a night, one paid and one with a free credit. A pretend payment company, invented families.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { allowRefunds, pool } from './money-desk.ts';
import {
  addWeek, ask, attention, clearCamps, closeCamps, code, family, familyCode, front, kid, later, lead, ledger, night, openCamps, owner, pay, refund, roster, rowOf, settleAll, spots, STAFF, taken, takeOff, wentBack,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_canceled'));
after(closeCamps);
beforeEach(async () => { await clearCamps(); await allowRefunds(); });

const credits = async (who = front) => (await ask(who, 'GET', `${STAFF}/credits`)).body.credits;
const use = (id: string, sessionId: string, who = front) => ask(who, 'POST', `${STAFF}/credits/${id}/use`, { sessionId });
const cancel = (id: string, who = lead) => ask(who, 'POST', `${STAFF}/sessions/${id}/cancel`, { reason: 'Snow' });
const refOf = async () => String((await ledger()).find(line => line.entry_type === 'payment')!.payment_ref);

/** Riley paid for night A, got a credit for it, used it on night B, and was taken off B three hours before it starts. */
async function creditUsedUp() {
  const a = await night(200, { name: 'Night A' }), paid = await pay({ children: [kid([a])] });
  settleAll();
  const itemId = (await rowOf(a)).payment.itemId as string;
  await later(a, 20);
  await takeOff(a);
  const b = await night(300, { name: 'Night B' }), id = (await credits())[0].id as string;
  assert.equal((await use(id, b)).status, 201);
  await later(b, 3);
  const off = await takeOff(b);
  assert.deepEqual([off.status, off.body.credit, await credits()], [200, null, []], 'by the usual rule the credit is used up');
  return { a, b, id, itemId, link: familyCode(paid), ref: await refOf() };
}

test('a night is canceled after a child with a free credit was taken off it too late: the credit is there again', async () => {
  const { a, b, id, link } = await creditUsedUp();
  const done = await cancel(b);
  assert.deepEqual([done.status, done.body.creditsBack], [200, 1], JSON.stringify(done.body));
  assert.deepEqual((await credits()).map((one: any) => [one.id, one.state, one.child]), [[id, 'open', 'Riley Sample']]);
  assert.equal((await family(link)).body.children[0].places[0].credit.state, 'open', 'the family sees it too');
  const next = await night(400, { name: 'Night C' });
  assert.equal((await use(id, next)).status, 201);
  assert.equal(await taken(next), 1);
  assert.equal((await roster(a)).off[0].credit.state, 'used');
  assert.deepEqual([(await cancel(b)).status, (await credits()).length], [200, 0], 'the same press again gives nothing twice');
});

test('the wrong child was taken off three hours before: a manager gives the used credit back, and the money can go back instead', async () => {
  const { b, id, itemId, ref } = await creditUsedUp();
  const gone = (await roster(b)).off[0];
  assert.deepEqual([gone.canGiveCredit, gone.usedCredit, (await roster(b, front)).off[0].canGiveCredit], [true, true, false]);
  const give = (version: string, who = lead) => ask(who, 'POST', `${STAFF}/credits`, { spotId: gone.spotId, version, reason: 'The wrong child was taken off' });
  assert.equal((await give(gone.version, front)).status, 403);
  const given = await give(gone.version);
  assert.equal(given.status, 201, JSON.stringify(given.body.error));
  assert.deepEqual(given.body.credits.map((one: any) => one.id), [id], 'the same credit, not a second one');
  assert.deepEqual(code(await give((await roster(b)).off[0].version)), [409, 'changed']);
  assert.equal((await use(id, b)).status, 201, 'and the child is on that night again');
  assert.deepEqual(code(await ask(lead, 'POST', `${STAFF}/credits/${id}/end`, { reason: 'Moves away', money: true })), [409, 'used'], 'not while the child comes with it');
  await takeOff(b);
  const ended = await ask(lead, 'POST', `${STAFF}/credits/${id}/end`, { reason: 'Moves away', money: true });
  assert.deepEqual([ended.status, ended.body.refund?.cents], [200, 3602], JSON.stringify(ended.body.error));
  assert.equal((await refund(ref, 3602, itemId, lead)).status, 201);
  assert.deepEqual([await wentBack(), await credits()], [[['Night A, Riley', 3602]], []]);
});

test('a camp week is canceled five days after a child was taken off without a refund: it needs a look, and a manager gives the money back', async () => {
  const week = await addWeek({ from: 5, name: 'Week 1' }), other = await addWeek({ from: 40, name: 'Week 2' });
  await pay({ children: [kid([week])] });
  settleAll();
  const { itemId } = (await rowOf(week)).payment, ref = await refOf(), off = await ask(front, 'POST', `${STAFF}/spots/${(await rowOf(week)).spotId}/remove`, { version: (await rowOf(week)).version, reason: 'Family trip' });
  assert.deepEqual([off.status, off.body.refund.cents, (await attention()).canceled], [200, 0, []], 'on a date that is on, the rule holds');
  const done = await cancel(week);
  assert.deepEqual([done.body.creditsBack, done.body.toLookAt], [0, 1]);
  const [row] = (await attention()).canceled;
  assert.deepEqual([row.child, row.paidHow, row.leftCents, row.canGive, (await attention(front)).canceled[0].canGive], ['Riley Sample', 'card', 30767, true, false]);
  const answer = (who: string, body: object) => ask(who, 'POST', `${STAFF}/spots/${row.spotId}/canceled`, { version: row.version, wentBackCents: row.wentBackCents, ...body });
  assert.equal((await answer(front, { giveBack: true })).status, 403);
  assert.deepEqual(code(await answer(lead, {})), [400, 'bad_answer']);
  assert.deepEqual(code(await answer(lead, { giveBack: true, wentBackCents: 500 })), [409, 'changed'], 'another amount had gone back when this page was opened');
  const given = await answer(lead, { giveBack: true });
  assert.deepEqual([given.status, given.body.refund.cents, given.body.attention.canceled, given.body.attention.refundsOwed.map((one: any) => one.refundCents)], [200, 30767, [], [30767]], JSON.stringify(given.body.error));
  assert.equal((await refund(ref, 30767, itemId)).status, 201);
  assert.deepEqual([await wentBack(), (await attention()).refundsOwed], [[['Week 1, Riley', 30767]], []]);
  assert.equal(await taken(other), 0);
});

test('or the child goes to another week with that payment, and the new week has its own refund', async () => {
  const week = await addWeek({ from: 5, name: 'Week 1' }), other = await addWeek({ from: 40, name: 'Week 2' });
  await pay({ children: [kid([week])] });
  settleAll();
  await takeOff(week);
  await cancel(week);
  const gone = (await roster(week)).off[0], back = await ask(front, 'POST', `${STAFF}/spots/${gone.spotId}/back`, { version: gone.version, sessionId: other });
  assert.equal(back.status, 200, JSON.stringify(back.body.error));
  assert.deepEqual([back.body.row.payment.refund.cents, (await attention()).canceled], [30767, []], 'we canceled, so this was no late move');
});

test('"nothing goes back" is an answer too, and a child who paid in GymDesk is asked about in other words', async () => {
  const week = await addWeek({ from: 5, name: 'Week 1' });
  await pay({ children: [kid([week])] });
  settleAll();
  const added = await ask(front, 'POST', `${STAFF}/sessions/${week}/kids`, { key: 'press-uma-gymdesk', new: { first: 'Uma', last: 'Sample', birthDate: '2017-01-02', parentName: 'Jordan Sample', parentPhone: '608-555-0123' }, paidHow: 'gymdesk', paidCents: 29900 });
  assert.equal(added.status, 201);
  await takeOff(week);
  await takeOff(week, 'Uma');
  assert.equal((await cancel(week)).body.toLookAt, 2);
  const rows = (await attention()).canceled, uma = rows.find((one: any) => one.child === 'Uma Sample'), riley = rows.find((one: any) => one.child === 'Riley Sample');
  assert.deepEqual([uma.paidHow, uma.leftCents], ['gymdesk', 0]);
  assert.match(uma.words, /in GymDesk/);
  const answer = (row: any, giveBack: boolean) => ask(lead, 'POST', `${STAFF}/spots/${row.spotId}/canceled`, { version: row.version, wentBackCents: row.wentBackCents, giveBack });
  assert.deepEqual(code(await answer(uma, true)), [409, 'not_paid']);
  assert.equal((await answer(uma, false)).status, 200);
  assert.deepEqual([(await answer(riley, false)).body.attention.canceled, (await attention()).refundsOwed], [[], []]);
  assert.deepEqual(code(await answer(riley, true)), [409, 'changed'], 'it was answered already');
});

test('a night that a child was taken off after the start, and one with a free credit from it: only who has nothing needs a look', async () => {
  const from = await night(200, { name: 'Night A' });
  await pay({ children: [kid([from]), kid([from], { ref: 'b', first: 'Avery' })] });
  settleAll();
  await later(from, 20);
  await takeOff(from, 'Avery');
  await later(from, 0);
  await pool.query(`update gn_session_days set start_time = '00:00' where session_id = $1 and on_day = (now() at time zone 'America/Chicago')::date`, [from]);
  await takeOff(from);
  await cancel(from);
  assert.deepEqual([(await attention()).canceled.map((row: any) => row.child), (await credits()).map((one: any) => one.child)], [['Riley Sample'], ['Avery Sample']]);
});

/** One child on two lines of one night: one line paid with a free credit, the other one in GymDesk. */
async function twoLines(creditFirst: boolean) {
  const a = await night(200, { name: 'Night A' });
  await pay({ children: [kid([a])] });
  settleAll();
  await later(a, 20);
  await takeOff(a);
  const b = await night(300, { name: 'Night B' }), id = (await credits())[0].id as string;
  await use(id, b);
  const added = await ask(front, 'POST', `${STAFF}/sessions/${b}/kids`, { key: 'press-other-line', new: { first: 'Riley', last: 'Sample', birthDate: '2017-05-02', parentName: 'Jordan Sample', parentPhone: '608-555-0123' }, sameChildOk: true, paidHow: 'gymdesk', paidCents: 3500, paidNote: 'Order 77' });
  assert.equal(added.status, 201, JSON.stringify(added.body.error));
  const kids = (await roster(b)).kids, credit = kids.find((row: any) => row.paid.how === 'credit').kid.kidId, paid = kids.find((row: any) => row.paid.how === 'gymdesk').kid.kidId;
  // The older child of two is the one that stays.
  if (!creditFirst) await pool.query(`update gn_kids set created_at = created_at - interval '1 day' where id = $1`, [paid]);
  const joined = await ask(owner, 'POST', `${STAFF}/kids/same`, creditFirst ? { one: { kidId: credit }, other: { kidId: paid }, same: true } : { one: { kidId: paid }, other: { kidId: credit }, same: true });
  assert.equal(joined.status, 200, JSON.stringify(joined.body.error));
  return { b, id, credit, paid };
}
for (const creditFirst of [true, false]) {
  test(`one child on two lines, paid in GymDesk and with a free credit (${creditFirst ? 'the credit' : 'the payment'} on the line that stays): the payment pays, and the credit is free again`, async () => {
    const { b, id, credit, paid } = await twoLines(creditFirst), list = await roster(b);
    assert.deepEqual(list.kids.map((row: any) => row.kid.kidId), [creditFirst ? credit : paid], 'the line that stays is the one this test is about');
    assert.deepEqual(list.kids.map((row: any) => [row.paid.how, row.paid.cents, row.paid.note]), [['gymdesk', 3500, 'Order 77']]);
    assert.deepEqual((await credits()).map((one: any) => one.id), [id]);
    assert.deepEqual((await spots()).filter(spot => spot.status === 'on').map(spot => [spot.paid_how, spot.credit_id]), [['gymdesk', null]]);
    assert.equal((await pool.query(`select count(*)::int as n from audit_log where action = 'gn_credit_back' and entity_id = $1`, [id])).rows[0].n, 1, 'and it is written down');
    assert.equal((await use(id, await night(500, { name: 'Night C' }))).status, 201);
    assert.equal(list.off.some((row: any) => row.canGiveCredit), false, 'the line that was closed gives no second credit');
  });
}
