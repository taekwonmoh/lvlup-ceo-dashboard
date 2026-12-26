/**
 * No-school days and Parent Night Out: everything back until 24 hours before the start, then one free
 * credit until it starts. The credit is used once, by staff or by the family on its private page, and
 * there is never a credit and the money. A pretend payment company, invented families.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { allowRefunds, gateway, pool } from './money-desk.ts';
import {
  addWeek, afterSchoolStudent, ask, attention, buyer, care, clearCamps, closeCamps, code, day, family, familyCode, front, kid, lead, ledger, openCamps, outside, owner, pay, refund, roster, rowOf, settleAll, spots, STAFF, taken, takeOff, wentBack, type DateOver,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_credits'));
after(closeCamps);
beforeEach(async () => { await clearCamps(); await allowRefunds(); });

/** A night that starts this many hours from now, by the clock in Wisconsin. */
async function night(hours: number, over: DateOver = {}): Promise<string> {
  const wall = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(Date.now() + hours * 3_600_000 + 60_000));
  const part = (type: string) => wall.find(one => one.type === type)!.value;
  const id = await addWeek({ kind: 'parent_night_out', name: 'Parent Night Out', on: `${part('year')}-${part('month')}-${part('day')}`, ...over });
  await pool.query(`update gn_session_days set start_time = $2::time, end_time = null where session_id = $1`, [id, `${part('hour')}:${part('minute')}`]);
  return id;
}
const later = async (id: string, hours: number) => { const other = await night(hours); await pool.query(`update gn_session_days d set on_day = o.on_day, start_time = o.start_time from gn_session_days o where d.session_id = $1 and o.session_id = $2`, [id, other]); await pool.query(`delete from gn_session_days where session_id = $1`, [other]); await pool.query(`delete from gn_sessions where id = $1`, [other]); };
const refOf = async () => String((await ledger()).find(line => line.entry_type === 'payment')!.payment_ref);
const credits = async (who = front) => (await ask(who, 'GET', `${STAFF}/credits`)).body;
const use = (id: string, sessionId: string, who = front) => ask(who, 'POST', `${STAFF}/credits/${id}/use`, { sessionId });
/** Paid for a night that was a week away, and now it starts in `hours`. */
async function paidLate(hours = 20, over: Record<string, unknown> = {}) {
  const from = await night(200), paid = await pay({ children: [kid([from], over)] });
  assert.equal(paid.body.status, 'paid', JSON.stringify(paid.body.error));
  settleAll();
  await later(from, hours);
  return { from, paid, link: familyCode(paid), itemId: (await rowOf(from)).payment.itemId as string, ref: await refOf() };
}

test('24 hours or more ahead: everything goes back, card fee too, and there is no credit', async () => {
  const { from, itemId, ref } = await paidLate(25);
  const { rule } = await rowOf(from);
  assert.deepEqual([rule.cents, rule.credit], [3602, false]);
  const off = await takeOff(from);
  assert.deepEqual([off.status, off.body.refund.cents, off.body.credit, (await credits()).credits], [200, 3602, null, []]);
  assert.equal((await refund(ref, 3602, itemId)).status, 201);
  assert.deepEqual(await wentBack(), [['Parent Night Out, Riley', 3602]]);
});

test('less than 24 hours: no money, one free credit, and the desk uses it once, at the other location, without a charge', async () => {
  const { from, itemId, ref } = await paidLate(20);
  const { rule } = await rowOf(from);
  assert.deepEqual([rule.cents, rule.credit], [0, true]);
  assert.match(rule.words, /That is less than 24 hours, so no money goes back\. The family gets one free credit for another Parent Night Out date\./);
  const off = await takeOff(from);
  assert.deepEqual([off.body.refund?.cents ?? 0, off.body.credit.state, off.body.credit.child], [0, 'open', 'Riley Sample']);
  assert.match(off.body.credit.words, /^One free Parent Night Out date, from /);
  assert.deepEqual([(await attention()).refundsOwed, await taken(from)], [[], 0]);

  // The money and the credit are never both.
  assert.deepEqual(code(await refund(ref, 3602, itemId, owner, undefined, { anyway: true })), [409, 'has_credit']);
  assert.deepEqual(code(await refund(ref, 3602, undefined, owner, undefined, { everybody: true })), [409, 'has_credit']);

  const verona = await night(400, { locationId: 'goninjaV', name: 'Verona night' }), camp = await addWeek({ kind: 'no_school_day' });
  const list = await credits(), all = await credits(owner);
  assert.deepEqual([list.credits.length, all.dates.map((one: any) => one.sessionId), list.may.end, all.may.end], [1, [from, verona], false, true]);
  const id = list.credits[0].id, charged = gateway.moneySent().length;
  assert.deepEqual([code(await use(id, camp)), code(await use(id, from))], [[409, 'other_program'], [409, 'same_date']]);
  const booked = await use(id, verona, owner);
  assert.deepEqual([booked.status, booked.body.row.paid.how, booked.body.credits], [201, 'credit', []], JSON.stringify(booked.body.error));
  assert.deepEqual([(await use(id, verona, owner)).status, await taken(verona)], [200, 1], 'the same press again');
  const other = await night(500, { name: 'Another night' });
  assert.deepEqual(code(await use(id, other)), [409, 'used']);
  assert.deepEqual([gateway.moneySent().length, (await ledger()).length], [charged, 1], 'nothing was charged, and nothing is in the ledger');
  assert.deepEqual((await rowOf(verona)).kid.allergies.map((one: any) => one.text ?? one), ['Peanuts'], 'the answers come along');
  assert.deepEqual(code(await refund(ref, 3602, itemId, owner, undefined, { anyway: true })), [409, 'has_credit'], 'also when it is used');
});

test('two people use one credit at the same moment: one date', async () => {
  const { from } = await paidLate(20), one = await night(400, { name: 'One' }), two = await night(500, { name: 'Two' });
  await takeOff(from);
  const { id } = (await credits()).credits[0], answers = await Promise.all([use(id, one), use(id, two, owner)]);
  assert.deepEqual(answers.map(answer => answer.status).sort(), [201, 409]);
  assert.equal(await taken(one) + await taken(two), 1);
});

test('a date that was booked with a credit: in time it comes back, and too late it is used up', async () => {
  const { from } = await paidLate(20), next = await night(300, { name: 'Next' });
  await takeOff(from);
  const id = (await credits()).credits[0].id;
  await use(id, next);
  assert.match((await rowOf(next)).rule.words, /The free credit comes back, for another Parent Night Out date\./);
  const inTime = await takeOff(next);
  assert.deepEqual([inTime.body.credit.id, inTime.body.credit.state, (await credits()).credits.length], [id, 'open', 1]);
  // Again, and now too late.
  await use(id, next);
  await later(next, 5);
  const late = await takeOff(next);
  assert.deepEqual([late.body.credit, (await credits()).credits, (await attention()).refundsOwed], [null, [], []]);
});
test('we cancel a date: money back for who paid, and the credit back for who used one', async () => {
  const { from } = await paidLate(20), next = await night(300, { name: 'Next' });
  await takeOff(from);
  await use((await credits()).credits[0].id, next);
  await pay({ children: [kid([next], { first: 'Sam', birthDate: '2016-05-02' })], buyer: { name: 'Lee Sample', email: 'lee@example.test', phone: '608-555-0188' } });
  await later(next, 3);
  assert.deepEqual([(await rowOf(next)).rule.credit, (await rowOf(next, 'Sam')).rule.credit], [false, true], 'by the rule it is too late');
  const off = await takeOff(next, 'Riley', { giveBack: 'all' }), paid = await takeOff(next, 'Sam', { giveBack: 'all' });
  assert.equal((await ask(owner, 'POST', `${STAFF}/sessions/${next}/cancel`, { reason: 'Snow' })).status, 200);
  assert.deepEqual([off.body.credit.state, paid.body.refund.cents, paid.body.credit], ['open', 3602, null]);
});

test('after the start there is nothing, unless a manager gives the credit or the money', async () => {
  const { from, itemId, ref } = await paidLate(-1);
  assert.deepEqual([(await rowOf(from)).rule.cents, (await rowOf(from)).rule.credit], [0, false]);
  const row = await rowOf(from), off = (who: string, giveBack?: string) => ask(who, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Was sick', giveBack });
  assert.equal((await off(front, 'credit')).status, 403);
  const plain = await off(front);
  assert.deepEqual([plain.status, plain.body.credit, plain.body.refund.cents], [200, null, 0]);
  const gone = (await roster(from)).off[0];
  assert.deepEqual([gone.canGiveCredit, (await roster(from, front)).off[0].canGiveCredit], [true, false], 'only for a manager');
  const give = (who: string, reason = 'Was sick') => ask(who, 'POST', `${STAFF}/credits`, { spotId: gone.spotId, version: gone.version, reason });
  assert.equal((await give(front)).status, 403);
  assert.deepEqual(code(await give(lead, '')), [400, 'reason_required']);
  const given = await give(lead);
  assert.equal(given.status, 201, JSON.stringify(given.body.error));
  assert.deepEqual([code(await give(lead)), (await credits(lead)).credits.length], [[409, 'changed'], 1]);

  // A manager gives the money instead: the credit ends first, and then the money is owed.
  const { id } = (await credits(lead)).credits[0], end = (who: string, more = {}) => ask(who, 'POST', `${STAFF}/credits/${id}/end`, { reason: 'Moves away', ...more });
  assert.equal((await end(front, { money: true })).status, 403);
  const ended = await end(lead, { money: true });
  assert.deepEqual([ended.status, ended.body.credits, ended.body.refund.cents], [200, [], 3602], JSON.stringify(ended.body.error));
  assert.deepEqual(code(await use(id, await night(300))), [409, 'changed']);
  assert.equal((await refund(ref, 3602, itemId, lead)).status, 201);
  gone.version = (await roster(from)).off[0].version;
  assert.deepEqual(code(await give(lead)), [409, 'refunded'], 'the money went back, so no credit any more');
});

test('no start time: the hours count from the start of the day, and the list says so', async () => {
  const from = await addWeek({ kind: 'no_school_day', from: 1 });
  await pool.query(`update gn_session_days set start_time = null, end_time = null where session_id = $1`, [from]);
  await pay({ children: [kid([from])] });
  const { rule } = await rowOf(from);
  assert.deepEqual([rule.cents, rule.credit], [0, true]);
  assert.match(rule.words, /No start time is set, so it counts from the start of that day\./);
});

test('a late move is not a way around the 24 hours, and an early one keeps the whole refund', async () => {
  const { from } = await paidLate(20), next = await night(300, { name: 'Next' });
  const row = await rowOf(from), move = (spot: any, sessionId: string) => ask(owner, 'POST', `${STAFF}/spots/${spot.spotId}/move`, { version: spot.version, sessionId });
  assert.equal(row.canMove, false);
  assert.deepEqual(code(await move(row, next)), [409, 'use_credit']);
  await later(from, 30);
  const moved = await move(await rowOf(from), next);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual([moved.body.row.rule?.cents ?? moved.body.row.payment.refund.cents, moved.body.row.payment.refund.credit], [3602, false], 'the old rule about a late move is for summer weeks only');
  // On a date with a credit nothing moves: the child is taken off, and the credit is there again.
});

test('put back on the same date: the credit ends, and it cannot be used as well', async () => {
  const { from } = await paidLate(20), next = await night(300, { name: 'Next' });
  await takeOff(from);
  const { id } = (await credits()).credits[0], back = async (more = {}) => { const row = (await roster(from)).off[0]; return ask(front, 'POST', `${STAFF}/spots/${row.spotId}/back`, { version: row.version, ...more }); };
  assert.deepEqual(code(await back({ sessionId: next })), [409, 'use_credit']);
  await use(id, next);
  assert.deepEqual(code(await back()), [409, 'credit_used']);
  await takeOff(next);
  const there = await back();
  assert.deepEqual([there.status, (await credits()).credits, await taken(from)], [200, [], 1], JSON.stringify(there.body.error));
  assert.deepEqual(code(await use(id, next)), [409, 'changed']);
});

test('the family uses the credit on its private page, without a card, and reads where it is booked', async () => {
  const { from, link } = await paidLate(20), verona = await night(400, { locationId: 'goninjaV', name: 'Verona night' }), closed = await night(420, { name: 'Closed', open: false }), full = await night(440, { name: 'Full', spots: 0 });
  const before = (await family(link)).body.children[0].places[0];
  assert.deepEqual([before.refund.all, before.refund.credit, before.canAskToMove], [false, true, false]);
  assert.match(before.refund.family, /Call us before it starts and you get one free credit for another date\./);
  await takeOff(from);
  const page = (await family(link)).body, place = page.children[0].places[0];
  assert.deepEqual([place.status, place.credit.state, place.credit.words], ['off', 'open', 'Riley has one free Parent Night Out date. It has no end date.']);
  assert.deepEqual(page.creditDates.map((one: any) => [one.sessionId, one.school]), [[verona, 'Verona']]);
  const press = (sessionId: string) => family(link, `/credits/${place.credit.id}`, { sessionId });
  const no = await press(closed);
  assert.deepEqual([...code(no), no.body.page.children.length], [409, 'not_open', 1]);
  assert.deepEqual(code(await press(full)), [409, 'full']);
  const booked = await press(verona);
  assert.equal(booked.status, 200, JSON.stringify(booked.body));
  const [old, free] = booked.body.children[0].places;
  assert.deepEqual([old.credit.state, free.withCredit, free.itemId, free.status, free.where], ['used', true, null, 'on', 'Go Ninja Verona']);
  assert.deepEqual([booked.body.creditDates, await taken(verona), gateway.moneySent().length], [[], 1, 1]);
  assert.equal((await press(verona)).status, 200, 'the same press again');
  assert.deepEqual([(await family('x'.repeat(link.length), `/credits/${place.credit.id}`, { sessionId: verona })).status, await taken(verona)], [404, 1]);
});

test('the private page never says who is on a list, and one family cannot use the credit of another', async () => {
  const { from, link } = await paidLate(20), next = await night(300, { name: 'Next' });
  await pay({ children: [kid([next])] });
  await takeOff(from);
  const id = (await family(link)).body.children[0].places[0].credit.id;
  const no = await family(link, `/credits/${id}`, { sessionId: next });
  assert.deepEqual(code(no), [409, 'credit_no']);
  assert.match(no.body.error.message, /^We could not book this date online\. Your free credit is still there\. Call us at/);
  assert.doesNotMatch(no.body.error.message, /already|on that date/);
  const other = await pay({ children: [kid([await night(500, { name: 'Other' })], { first: 'Sam' })], buyer: { name: 'Lee Sample', email: 'lee@example.test', phone: '608-555-0188' } });
  assert.equal((await family(familyCode(other), `/credits/${id}`, { sessionId: next })).status, 404);
});

test('a child from GymDesk gets a credit too, and never a card refund here', async () => {
  const from = await night(20), next = await night(300, { name: 'Next' });
  const added = await ask(front, 'POST', `${STAFF}/sessions/${from}/kids`, { key: 'press-uma-gymdesk', new: { first: 'Uma', last: 'Sample', birthDate: '2017-01-02', parentName: 'Jordan Sample', parentPhone: '608-555-0123' }, paidHow: 'gymdesk', paidCents: 3500 });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal((await rowOf(from, 'Uma')).rule.credit, true);
  const off = await takeOff(from, 'Uma');
  assert.deepEqual([off.body.credit.state, off.body.refund], ['open', null]);
  const id = off.body.credit.id;
  assert.deepEqual(code(await ask(lead, 'POST', `${STAFF}/credits/${id}/end`, { reason: 'Wants money', money: true })), [409, 'not_paid']);
  assert.equal((await use(id, next)).status, 201);
});

test('the bank takes the money back: the credit cannot be used, and a date that was booked with it needs a look', async () => {
  const { from, ref } = await paidLate(20), next = await night(300, { name: 'Next' });
  await takeOff(from);
  const { id } = (await credits()).credits[0];
  await outside(ref, 'chargeback', 'bank-took-it', null);
  assert.equal((await credits()).credits[0].moneyBack, true);
  assert.deepEqual(code(await use(id, next)), [409, 'refunded']);
});

test('a credit was used and then the bank takes the money: the child is under what needs a look', async () => {
  const { from, ref } = await paidLate(20), next = await night(300, { name: 'Next' });
  await takeOff(from);
  await use((await credits()).credits[0].id, next);
  assert.deepEqual((await attention()).moneyBack, []);
  await outside(ref, 'chargeback', 'bank-took-it-2', null);
  assert.deepEqual((await attention()).moneyBack.map((row: any) => [row.child, row.sessionId]), [['Riley Sample', next]]);
});

test('ages: the website says 7 and up and to call, the desk adds a younger child, also at the After School price', async () => {
  for (const kind of ['no_school_day', 'parent_night_out', 'summer_week']) {
    const id = await addWeek({ kind, name: kind }), young = kid([id], { first: 'Uma', birthDate: `${Number(day(60).slice(0, 4)) - 6}-01-02` });
    const no = await pay({ children: [young], expectedTotalCents: 1 } as any);
    assert.deepEqual(code(no), [400, 'bad_age'], kind);
    assert.match(no.body.error.message, /is for ages 7 and up\. Uma is 6 on .*\. Call us at \(608\) 602-4300 or text \(608\) 200-5253, and we will look at it with you\./);
  }
  const student = await afterSchoolStudent({ first: 'Casey' });
  await pool.query(`update members set birth_date = $2 where id = $1`, [student, `${Number(day(60).slice(0, 4)) - 6}-01-02`]);
  const camp = await addWeek({ kind: 'no_school_day', name: 'Day off' });
  const asked = await ask(front, 'POST', `${STAFF}/orders/quote`, { locationId: 'goninjaW', buyer, children: [{ ref: 'a', memberId: student, sessionIds: [camp], care }, { ref: 'b', first: 'Uma', last: 'Young', age: 5, sessionIds: [camp], care }] });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.deepEqual(asked.body.lines.map((line: any) => line.amountCents ?? line.cents).slice(0, 2), [3500, 7000]);
  assert.equal((await ask(front, 'POST', `${STAFF}/sessions/${camp}/kids`, { key: 'press-kim-by-hand', new: { first: 'Kim', last: 'Young', birthDate: `${Number(day(60).slice(0, 4)) - 5}-01-02`, parentName: 'Jordan Sample', parentPhone: '608-555-0123' }, paidHow: 'not_paid' })).status, 201, 'by hand on the list, too');
});

test('two lines of one child are put together: the credit comes along', async () => {
  const { from } = await paidLate(20), week = await night(300, { name: 'Next' });
  await pay({ children: [kid([week])], buyer: { name: 'Lee Sample', email: 'lee@example.test', phone: '608-555-0188' } });
  const one = (await rowOf(from)).kid.kidId, two = (await rowOf(week)).kid.kidId;
  await takeOff(from);
  assert.notEqual(one, two);
  const joined = await ask(owner, 'POST', `${STAFF}/kids/same`, { one: { kidId: two }, other: { kidId: one }, same: true });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const last = await night(500, { name: 'Last' }), booked = await use((await credits()).credits[0].id, last);
  assert.equal(booked.status, 201, JSON.stringify(booked.body.error));
  assert.equal(booked.body.row.kid.kidId, (await rowOf(week)).kid.kidId);
  assert.equal((await spots()).filter(spot => spot.credit_id).length, 1);
});
