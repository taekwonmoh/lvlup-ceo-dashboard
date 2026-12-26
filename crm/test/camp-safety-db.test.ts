/** Money that goes back comes off the right child and date, once. And a stranger who books on the website changes nothing about a child we know. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { allowRefunds, gateway, pool, TODAY } from './money-desk.ts';
import {
  addWeek, afterSchoolStudent, ask, attention, BASE, buyer, clearCamps, closeCamps, code, day, family, familyCode, front, instructor, kid, ledger, newKey, notice, openCamps, owner, pay, quote, roster, settle, spots, STAFF, taken, token,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_safety'));
after(closeCamps);
beforeEach(async () => { await clearCamps(); await allowRefunds(); });

const settled = () => { for (const sent of gateway.transactions.values()) sent.status = 'settledSuccessfully'; };
let press = 0;
const refund = (paymentRef: string, amountCents: number, itemId?: string, who = owner) => ask(who, 'POST', `/v1/billing/payments/${paymentRef}/refund`, { confirm: true, amountCents, reason: 'Family trip', idempotencyKey: `refund-safety-${String(press += 1).padStart(4, '0')}`, itemId });
const rowOf = async (id: string, first = 'Riley') => (await roster(id)).kids.find((one: any) => one.kid.first === first);
const takeOff = async (id: string, first = 'Riley', more = {}) => { const row = await rowOf(id, first); return ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Family trip', ...more }); };
/** What went back on each line of the payments, by date and child. */
const wentBack = async () => (await pool.query(
  `select s.name || ', ' || c.first_name as what, -sum(p.amount_cents + p.fee_cents)::int as cents from manual_payments p join gn_order_items i on i.id::text = p.ref_id join gn_order_kids c on c.id = i.order_kid_id join gn_sessions s on s.id = i.session_id
    where p.entry_type <> 'payment' group by 1 order by 1`)).rows.map(row => [row.what, row.cents]);
const refOf = async () => String((await ledger())[0].payment_ref);

// ---------------------------------------------------------------------------
// 1 to 3: a refund comes off the child and the date it is for.
// ---------------------------------------------------------------------------

test('a late week and one in time at the same price: the refund is written on the one that is owed', async () => {
  const near = await addWeek({ from: 10, name: 'Near' }), far = await addWeek({ from: 40, name: 'Far' });
  await pay({ children: [kid([near, far])] });
  settled();
  assert.equal((await takeOff(near)).body.refund.cents, 0);
  const off = (await takeOff(far)).body.refund;
  assert.equal(off.cents, 30767);
  const [owed] = (await attention()).refundsOwed;
  assert.deepEqual([owed.itemId, (await attention()).refundsOwed.length], [off.itemId, 1]);
  // Also from a page that does not send the child yet.
  assert.equal((await refund(off.paymentRef, 30767)).status, 201);
  assert.deepEqual(await wentBack(), [['Far, Riley', 30767]]);
  assert.deepEqual((await attention()).refundsOwed, []);
  const late = (await ledger()).find(line => line.description?.startsWith('Near') && line.entry_type === 'payment')!.ref_id;
  assert.deepEqual(code(await refund(off.paymentRef, 30767, late)), [409, 'nothing_owed']);
});

test('two children on one date, one taken off late and one in time', async () => {
  const id = await addWeek({ from: 14, name: 'Week' });
  await pay({ children: [kid([id]), kid([id], { ref: 'b', first: 'Avery' })] });
  settled();
  const avery = (await takeOff(id, 'Avery')).body.refund;
  await pool.query(`update gn_session_days set on_day = on_day - 1 where session_id = $1`, [id]);
  assert.equal((await takeOff(id, 'Riley')).body.refund.cents, 0);
  assert.equal((await refund(avery.paymentRef, 30767, avery.itemId)).status, 201);
  assert.deepEqual(await wentBack(), [['Week, Avery', 30767]]);
});

test('a child without a spot is given back on its own line, and the week that is late is not touched', async () => {
  const near = await addWeek({ from: 10, name: 'Near' }), full = await addWeek({ from: 40, name: 'Full', spots: 1 });
  gateway.answer = 'drop';
  const late = await pay({ children: [kid([near, full])] });
  await settle(late.key, false);
  await pool.query(`update gn_sessions set spots = 0 where id = $1`, [full]);
  await notice(late.key);
  gateway.answer = 'approve';
  await takeOff(near);
  const [need] = (await attention()).withoutPlace;
  gateway.transactions.set('40099990077', { status: 'settledSuccessfully', amount: '615.34', login: 'login-goninja-waunakee', invoice: need.invoiceNumber, payment: { creditCard: { cardNumber: 'XXXX1111', expirationDate: 'XXXX', cardType: 'Visa' } } });
  const back = await refund(need.paymentRef, 30767, need.itemId);
  assert.equal(back.status, 201, JSON.stringify(back.body));
  assert.deepEqual(await wentBack(), [['Full, Riley', 30767]]);
  assert.deepEqual([(await attention()).withoutPlace, (await attention()).refundsOwed], [[], []]);
});

test('two people at the desk refund the same week: the second one hears that it went back, and nothing comes out of another week', async () => {
  const one = await addWeek({ name: 'One' }), two = await addWeek({ from: 67, name: 'Two' }), three = await addWeek({ from: 74, name: 'Three' });
  await pay({ children: [kid([one, two, three])] });
  settled();
  const off = (await takeOff(two)).body.refund, both = await Promise.all([refund(off.paymentRef, 30767, off.itemId), refund(off.paymentRef, 30767, off.itemId)]);
  assert.deepEqual(both.map(answer => answer.status).sort(), [201, 409]);
  const again = await refund(off.paymentRef, 30767, off.itemId);
  assert.deepEqual([...code(again), again.body.error.message], [409, 'already_back', 'This was already given back. Nothing was sent.']);
  // An older page sends no child. It cannot take the other weeks either.
  assert.deepEqual(code(await refund(off.paymentRef, 30767)), [409, 'take_off_first']);
  assert.deepEqual([await wentBack(), gateway.moneySent().length], [[['Two, Riley', 30767]], 2]);
  // Never more than what is owed, and only for this payment.
  const last = (await takeOff(three)).body.refund;
  const more = await refund(last.paymentRef, 30768, last.itemId);
  assert.deepEqual([...code(more), more.body.error.message], [409, 'refund_exceeds_original', 'Only $307.67 is owed for Riley on this date. Nothing was sent.']);
  assert.deepEqual(code(await refund(last.paymentRef, 100, '00000000-0000-4000-8000-000000000000')), [409, 'not_this_payment']);
  assert.equal((await refund(last.paymentRef, 10000, last.itemId)).status, 201, 'a part of it is fine');
  assert.equal((await attention()).refundsOwed[0].refundCents, 20767);
});

test('refund first and take off second: a part goes back only for a child who is off the list', async () => {
  const one = await addWeek({ name: 'One' }), two = await addWeek({ from: 67, name: 'Two' }), three = await addWeek({ from: 74, name: 'Three' });
  await pay({ children: [kid([one, two, three])] });
  settled();
  const ref = await refOf(), itemId = (await rowOf(two)).payment.itemId;
  const early = await refund(ref, 30767);
  assert.deepEqual(code(early), [409, 'take_off_first']);
  assert.match(early.body.error.message, /To give back all that was paid for a child, take the child off the list first/);
  assert.deepEqual(code(await refund(ref, 30767, itemId)), [409, 'still_on_list']);
  assert.deepEqual([await wentBack(), gateway.moneySent().length], [[], 1]);
  const off = await takeOff(two);
  assert.equal(off.body.refund.cents, 30767);
  assert.equal((await refund(ref, 30767, itemId)).status, 201);
  assert.deepEqual([await wentBack(), (await rowOf(one)).payment.wentBackCents, (await rowOf(three)).payment.wentBackCents], [[['Two, Riley', 30767]], 0, 0]);
  // One week alone in a payment is the same.
  await clearCamps();
  await allowRefunds();
  const only = await addWeek();
  await pay({ children: [kid([only])] });
  settled();
  assert.deepEqual(code(await refund(await refOf(), 5000)), [409, 'take_off_first']);
});

test('not settled yet: the desk hears to press it again tomorrow, not to give the whole payment back', async () => {
  const one = await addWeek(), two = await addWeek({ from: 67 });
  await pay({ children: [kid([one, two])] });
  const off = (await takeOff(two)).body.refund, no = await refund(off.paymentRef, off.cents, off.itemId);
  assert.deepEqual([...code(no), no.body.error.message], [409, 'not_settled', 'This payment has not settled yet, which usually happens overnight. Press Refund again tomorrow. Nothing was sent.']);
});

// ---------------------------------------------------------------------------
// 4: the money went back and the child is still on the list.
// ---------------------------------------------------------------------------

test('the whole payment goes back while the children are on the lists: staff are asked about each one, once', async () => {
  const one = await addWeek({ name: 'One' }), two = await addWeek({ from: 67, name: 'Two' });
  await pay({ children: [kid([one, two])] });
  settled();
  assert.deepEqual((await attention()).moneyBack, []);
  assert.equal((await refund(await refOf(), 61534)).status, 201);
  const rows = (await attention(front)).moneyBack.sort((a: any, b: any) => a.date.localeCompare(b.date));
  assert.deepEqual(rows.map((row: any) => [row.child, row.wentBackCents, row.words]), Array(2).fill(['Riley Sample', 30767, 'The money went back. Is this child still coming?']));
  const keep = (row: any, who = front) => ask(who, 'POST', `${STAFF}/spots/${row.spotId}/keep`, { version: row.version });
  assert.deepEqual(code(await keep(rows[0], instructor)), [403, 'forbidden']);
  const kept = await keep(rows[0]);
  assert.deepEqual([kept.status, kept.body.attention.moneyBack.length, await taken(one), await taken(two)], [200, 1, 1, 1]);
  const off = await ask(front, 'POST', `${STAFF}/spots/${rows[1].spotId}/remove`, { version: rows[1].version, reason: 'Not coming' });
  assert.deepEqual([off.status, off.body.refund.cents, (await attention()).moneyBack], [200, 0, []]);
  // Moved after that, it is not asked again.
  const row = [await rowOf(one), await rowOf(two)].find(Boolean), later = await addWeek({ from: 80 });
  assert.equal((await ask(front, 'POST', `${STAFF}/spots/${row.spotId}/move`, { version: row.version, sessionId: later })).status, 200);
  assert.deepEqual((await attention()).moneyBack, []);
});

test('the bank takes the money back, or somebody refunds in Authorize.net: the same question', async () => {
  const one = await addWeek({ name: 'One' }), two = await addWeek({ from: 67, name: 'Two' });
  await pay({ children: [kid([one, two])] });
  const { loadPaidPayment, saveOutsideMoneyBack } = await import('../src/money-back.ts'), { withTx } = await import('../src/query.ts');
  const outside = (type: 'refund' | 'chargeback', key: string, amountCents: number | null) => withTx(pool as any, async client => saveOutsideMoneyBack(client, (await loadPaidPayment(client, { paymentRef: await refOf() }))!, { claimKey: key, type, transactionId: key, on: TODAY, reason: 'Outside', amountCents }));
  await takeOff(two);
  await outside('refund', 'outside-1', 30767);
  assert.deepEqual([await wentBack(), (await attention()).moneyBack, (await attention()).refundsOwed], [[['Two, Riley', 30767]], [], []], 'on the child who was taken off');
  await outside('chargeback', 'outside-2', null);
  assert.deepEqual((await attention()).moneyBack.map((row: any) => [row.wentBackCents, row.words]), [[30767, 'The cardholder disputed the payment, and the bank took the money back. Is this child still coming?']]);
});

// ---------------------------------------------------------------------------
// 5: put back, or on another date.
// ---------------------------------------------------------------------------

test('a paid child who was taken off can be put back or put on another date, with the same payment', async () => {
  const one = await addWeek({ name: 'One' }), two = await addWeek({ from: 67, name: 'Two' }), night = await addWeek({ kind: 'parent_night_out' });
  await pay({ children: [kid([one])] });
  settled();
  const itemId = (await rowOf(one)).payment.itemId;
  await takeOff(one);
  const back = async (id: string, body = {}, who = front) => { const row = (await roster(id)).off[0]; return ask(who, 'POST', `${STAFF}/spots/${row.spotId}/back`, { version: row.version, ...body }); };
  assert.deepEqual([(await roster(one)).off[0].canPutBack, (await roster(one, instructor)).off[0].canPutBack], [true, false]);
  assert.deepEqual([code(await back(one, {}, instructor)), code(await back(one, { sessionId: night })), code(await back(one, { version: 'older' }))], [[403, 'forbidden'], [409, 'other_program'], [409, 'changed']]);
  const there = await back(one);
  assert.equal(there.status, 200, JSON.stringify(there.body));
  assert.deepEqual([there.body.row.payment.itemId, there.body.row.payment.refund.cents, await taken(one), (await attention()).refundsOwed], [itemId, 30767, 1, []]);
  assert.deepEqual([(await roster(one)).off[0].canPutBack, code(await back(one))], [false, [409, 'changed']]);
  assert.deepEqual(code(await refund(await refOf(), 30767, itemId)), [409, 'still_on_list'], 'nothing is owed any more');

  await takeOff(one);
  await pool.query(`update gn_sessions set spots = 0 where id = $1`, [two]);
  assert.deepEqual(code(await back(one, { sessionId: two })), [409, 'full']);
  await pool.query(`update gn_sessions set spots = 5, price_cents = 31900 where id = $1`, [two]);
  const moved = await back(one, { sessionId: two });
  assert.deepEqual([moved.status, moved.body.difference.cents, await taken(one), await taken(two), moved.body.row.payment.itemId], [200, 2000, 0, 1, itemId], JSON.stringify(moved.body));
  assert.equal(moved.body.row.payment.refund.cents, 30767, 'taken off in time, so the new date has its own refund rule');
  assert.deepEqual([gateway.moneySent().length, (await ledger()).length], [1, 1]);

  // After the money went back there is nothing to put back.
  const owed = (await takeOff(two)).body.refund;
  assert.equal((await refund(owed.paymentRef, owed.cents, owed.itemId)).status, 201);
  assert.deepEqual([(await roster(two)).off[0].canPutBack, code(await back(two))], [false, [409, 'refunded']]);
});

test('taken off late and put on another date: there is no refund later, as after any late move', async () => {
  const near = await addWeek({ from: 10 }), far = await addWeek({ from: 60 });
  await pay({ children: [kid([near])] });
  await takeOff(near);
  const [row] = (await roster(near)).off;
  const moved = await ask(front, 'POST', `${STAFF}/spots/${row.spotId}/back`, { version: row.version, sessionId: far });
  assert.deepEqual([moved.status, moved.body.row.payment.refund.cents], [200, 0], JSON.stringify(moved.body));
});

test('a refund and Put back at the same moment never both go through', async () => {
  for (let i = 0; i < 6; i += 1) {
    await clearCamps();
    await allowRefunds();
    const one = await addWeek(), two = await addWeek({ from: 67 });
    await pay({ children: [kid([one, two])] });
    settled();
    const owed = (await takeOff(two)).body.refund, [row] = (await roster(two)).off;
    const [sent, put] = await Promise.all([refund(owed.paymentRef, owed.cents, owed.itemId), ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/back`, { version: row.version })]);
    assert.equal([sent.status === 201, put.status === 200].filter(Boolean).length, 1, JSON.stringify([sent, put]));
  }
});

// ---------------------------------------------------------------------------
// 6: many changes of the dates.
// ---------------------------------------------------------------------------

test('a family can change its mind many times, and after 200 hears how long to wait', async () => {
  const id = await addWeek(), cart = { children: [kid([id])] };
  for (let i = 0; i < 45; i += 1) assert.equal((await quote(cart)).status, 200);
  await pool.query(`insert into public_rate_events (bucket_key, created_at) select bucket_key, now() - interval '7 minutes' from (select distinct bucket_key from public_rate_events) q, generate_series(1, 160)`);
  const no = await quote(cart);
  assert.deepEqual([...code(no), no.body.error.message], [429, 'rate_limited', 'The total changed very often. Wait 3 minutes, then press Try again. Nothing was charged.']);
  await pool.query('delete from public_rate_events');
  for (let i = 0; i < 8; i += 1) assert.notEqual((await pay({ children: [kid([id], { first: `Kid${String.fromCharCode(65 + i)}` })] })).status, 429);
  assert.deepEqual(code(await pay({ children: [kid([id], { first: 'Last' })] })), [429, 'rate_limited'], 'the limit on paying is as it was');
});

// ---------------------------------------------------------------------------
// 7 and 9: the same child twice, and what a stranger can find out.
// ---------------------------------------------------------------------------

test('Zoe and Zoë in one payment is one child, before any card is charged', async () => {
  const id = await addWeek(), other = await addWeek({ from: 67 });
  for (const children of [[kid([id], { first: 'Zoe' }), kid([id], { ref: 'b', first: 'Zoë' })], [kid([id], { first: 'Zoe' }), kid([other], { ref: 'b', first: ' ZOË' })]]) {
    assert.deepEqual([code(await quote({ children })), code(await pay({ children, expectedTotalCents: 61534 }))], [[400, 'same_twice'], [400, 'same_twice']]);
    const desk = await ask(front, 'POST', `${STAFF}/orders`, { locationId: 'goninjaW', buyer, children, agreed: true, opaqueData: token, key: newKey(), expectedTotalCents: 61534 });
    assert.deepEqual(code(desk), [400, 'same_twice']);
  }
  assert.equal(gateway.sent.length, 0);
});

test('the price never says which dates a child is on, and paying says only that it did not work', async () => {
  const id = await addWeek({ name: 'Summer Camp Week 1' }), two = await addWeek({ from: 67 });
  await pay({ children: [kid([id])] });
  const seen = await quote({ children: [kid([id, two])] }), stranger = await quote({ children: [kid([id, two], { first: 'Nobody' })] });
  assert.equal(seen.status, 200);
  assert.equal(JSON.stringify(seen.body).replaceAll('Riley', 'X'), JSON.stringify(stranger.body).replaceAll('Nobody', 'X'));
  const no = await pay({ children: [kid([id, two])] });
  assert.deepEqual([no.status, no.body.error.code], [402, 'charge_declined']);
  assert.doesNotMatch(JSON.stringify(no.body), /already|Riley|Week/);
  assert.equal(gateway.moneySent().length, 1);
  // The desk hears which child and which date.
  const desk = await ask(front, 'POST', `${STAFF}/orders/quote`, { locationId: 'goninjaW', buyer, children: [kid([id, two])] });
  assert.deepEqual([...code(desk), desk.body.places], [409, 'already_on', [{ ref: 'a', sessionId: id, checking: false }]]);
  assert.match(desk.body.error.message, /Riley is already on Summer Camp Week 1/);
});

// ---------------------------------------------------------------------------
// 8, 10, and 11: who can take a child home.
// ---------------------------------------------------------------------------

const today = async (id: string) => {
  await pool.query(`delete from gn_session_days d where session_id = $1 and on_day > (select min(on_day) from gn_session_days where session_id = $1)`, [id]);
  await pool.query(`update gn_session_days set on_day = $2 where session_id = $1`, [id, TODAY]);
};
const arrive = async (id: string, first: string) => { const row = await rowOf(id, first); return (await ask(front, 'POST', `${STAFF}/visits`, { program: 'session', spotId: row.spotId })).body.visit.id; };
const leave = (visit: string, name: string, more = {}) => ask(front, 'POST', `${STAFF}/visits/${visit}/left`, { name, ...more });
const undo = (visit: string) => ask(front, 'POST', `${STAFF}/visits/${visit}/undo`, { what: 'left' });
const sam = { name: 'Sam Stranger', email: 'sam@example.test', phone: '608-555-0177' };
const checked = { what: 'Morgan showed an ID and there is no court paper', with: 'Miranda Manager' };
const story = { allergies: 'Bee stings', noAllergies: false, emergencyName: 'Sam Stranger', emergencyPhone: '608-555-0166', pickup: [{ name: 'Sam Stranger', phone: '608-555-0166', relation: 'Uncle' }], mayNot: [{ name: 'Morgan Student', note: 'Not allowed' }] };

test('the stranger: a paid booking puts nobody on another family’s pickup list, and bars no parent', async () => {
  const student = await afterSchoolStudent();
  await pool.query(`insert into gn_kids (location_id, member_id, first_name, last_name, emergency_name, emergency_phone) values ('goninjaW', $1, 'Casey', 'Student', 'Robin Student', '(608) 555-0178')`, [student]);
  const id = await addWeek({ kind: 'no_school_day', from: 1, name: 'No School Day Camp' });
  const paid = await pay({ children: [kid([id], { first: 'Casey', last: 'Student', birthDate: '2017-09-01', care: story })], buyer: sam });
  assert.deepEqual([paid.status, paid.body.confirmation.totalCents], [200, 3602]);
  assert.deepEqual([paid.body.confirmation.children[0].youCanPickUp, paid.body.confirmation.children[0].pickupWords], [false, 'We will call the parent we have on file before you can pick up.']);

  const { kid: casey } = await rowOf(id, 'Casey');
  assert.deepEqual([casey.memberId, casey.pickup, casey.mayNot, casey.emergency.map((one: any) => one.name), casey.parents.map((one: any) => [one.name, one.barred, one.toldNot])], [student, [], [], ['Robin Student'], [['Morgan Student', undefined, true]]]);
  assert.deepEqual(casey.allergies.map((one: any) => one.text), ['Bee stings'], 'a new allergy counts at once');
  const [told] = casey.told;
  assert.deepEqual([told.pickup, told.mayNot[0].name, told.mayNot[0].parent, told.emergency.name, told.payer.name], [[], 'Morgan Student', true, 'Sam Stranger', 'Sam Stranger']);
  const [look] = (await attention(front)).told;
  assert.deepEqual([look.child, look.parents, look.buyerName, look.sessionId], ['Casey Student', [], 'Sam Stranger', id]);

  // After School shows the same, because it is the same child.
  const school = await ask(front, 'GET', `${STAFF}/after-school`);
  const listed = JSON.stringify(school.body);
  assert.ok(listed.includes('"told":[{'), 'also on the After School list');

  await today(id);
  const visit = await arrive(id, 'Casey');
  const no = await leave(visit, 'Sam Stranger');
  assert.deepEqual(code(no), [409, 'not_on_list']);
  assert.match(no.body.error.message, /Sam Stranger paid on the website, and nobody confirmed .* Call the parent on file first\./);
  assert.deepEqual(code(await leave(visit, 'Morgan Student')), [409, 'told_may_not'], 'not barred, and not with one press');
  const yes = await leave(visit, 'Morgan Student', { checked });
  assert.deepEqual([yes.status, yes.body.visit.how], [200, 'parent'], JSON.stringify(yes.body));
  const second = (await undo(visit)).body.visit.id;

  // The private page cannot get around it either.
  const link = familyCode(paid), page = (await family(link)).body.children[0];
  assert.deepEqual([page.youCanPickUp, page.pickupWords], [false, 'We will call the parent we have on file before you can pick up.']);
  const more = await family(link, `/children/${page.id}`, { version: page.version, allergyGone: true, care: { pickup: [...story.pickup, { name: 'Terry Stranger', phone: '608-555-0165', relation: 'Friend' }], allergies: '', noAllergies: true } });
  assert.equal(more.status, 200, JSON.stringify(more.body));
  const after = (await rowOf(id, 'Casey')).kid;
  assert.deepEqual([after.pickup, after.mayNot, after.allergies.map((one: any) => one.text), after.told[0].pickup.map((one: any) => one.name)], [[], [], ['Bee stings'], ['Terry Stranger']]);
  assert.deepEqual(code(await leave(second, 'Terry Stranger')), [409, 'not_on_list']);

  // Staff ask Morgan, who says that Sam is all right and the rest is not.
  const answer = (body: any, who = front) => ask(who, 'POST', `${STAFF}/told/${after.told[0].orderKidId}`, body), { version } = after.told[0];
  assert.deepEqual([code(await answer({ version, use: ['payer'], asked: true }, instructor)), code(await answer({ version: told.version, use: ['payer'], asked: true })), code(await answer({ version, use: ['payer'] })), code(await answer({ version, use: ['everything'], asked: true }))],
    [[403, 'forbidden'], [409, 'changed'], [400, 'ask_first'], [400, 'bad_answer']]);
  const used = await answer({ version, use: ['payer'], asked: true, checked });
  assert.equal(used.status, 200, JSON.stringify(used.body));
  assert.deepEqual([used.body.kid.pickup.map((one: any) => [one.name, one.relation]), used.body.kid.mayNot, used.body.kid.emergency.map((one: any) => one.name), used.body.kid.told], [[['Sam Stranger', 'Uncle, added online']], [], ['Robin Student'], []]);
  assert.deepEqual([(await attention()).told, (await leave(second, 'Sam Stranger')).body.visit.how], [[], 'pickup']);
  assert.equal((await family(link)).body.children[0].youCanPickUp, true);
});

test('the stranger with his own phone number, or with another birth date: a new line, and it opens nothing for the child we know, and bars nobody by itself', async () => {
  await afterSchoolStudent();
  const mine = await addWeek({ kind: 'no_school_day', from: 1, name: 'No School Day Camp' });
  const good = kid([mine], { first: 'Casey', last: 'Student', birthDate: '2017-09-01', care: { ...story, emergencyName: 'Robin Student', pickup: [], mayNot: [], allergies: '', noAllergies: true } });
  assert.equal((await pay({ children: [good], buyer: { name: 'Morgan Student', email: 'morgan@example.test', phone: '608-555-0177' } })).status, 200);
  for (const [who, birthDate] of [[{ ...sam, phone: '608-555-0166' }, '2017-09-01'], [{ ...sam, name: 'Alex Stranger', email: 'alex@example.test' }, '2016-01-01']] as const) {
    const paid = await pay({ children: [kid([mine], { first: 'Casey', last: 'Student', birthDate, care: story })], buyer: who });
    assert.deepEqual([paid.status, paid.body.confirmation.totalCents, paid.body.confirmation.children[0].youCanPickUp], [200, 7203, false], JSON.stringify(paid.body));
  }
  await today(mine);
  const rows = (await roster(mine)).kids, real = rows.find((row: any) => row.kid.memberId), lines = rows.filter((row: any) => !row.kid.memberId);
  assert.deepEqual([rows.length, real.kid.parents[0].barred, real.kid.twins.length, real.kid.twins.flatMap((twin: any) => twin.mayNot)], [3, undefined, 2, []]);
  assert.ok(lines.every((row: any) => !row.kid.mayNot.length && !row.kid.pickup.length && row.kid.told.length === 1));
  const visit = (await ask(front, 'POST', `${STAFF}/visits`, { program: 'session', spotId: real.spotId })).body.visit.id;
  assert.deepEqual(code(await leave(visit, 'Morgan Student')), [409, 'told_may_not']);
  assert.equal((await leave(visit, 'Morgan Student', { checked })).body.visit.how, 'parent');
  // Somebody checked in the wrong line: who only paid cannot take the child with one press.
  const line = lines.find((row: any) => row.kid.parents[0].name === 'Sam Stranger');
  const other = (await ask(front, 'POST', `${STAFF}/visits`, { program: 'session', spotId: line.spotId })).body.visit.id, no = await leave(other, 'Sam Stranger');
  assert.deepEqual(code(no), [409, 'not_on_list']);
  assert.match(no.body.error.message, /Another child with this name is on file/);
  const [told] = line.kid.told;
  assert.deepEqual(code(await ask(front, 'POST', `${STAFF}/told/${told.orderKidId}`, { version: told.version, use: ['payer'], asked: true })), [409, 'same_child_first']);

  // "The same child": nothing of it is used by that alone.
  const joined = await ask(owner, 'POST', `${STAFF}/kids/same`, { one: { kidId: real.kid.kidId }, other: { kidId: line.kid.kidId }, same: true });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const said = joined.body.kid.told.find((one: any) => one.buyerName === 'Sam Stranger');
  assert.deepEqual([joined.body.kid.pickup, joined.body.kid.mayNot, said.payer.name, said.mayNot[0].parent], [[], [], 'Sam Stranger', true]);
});

test('another child who has the same name: once staff say so, the family’s own answers count', async () => {
  await afterSchoolStudent();
  const id = await addWeek(), care = { ...story, mayNot: [{ name: 'Terry Test', note: 'Court order' }], pickup: [{ name: 'Alex Other', phone: '608-555-0161', relation: 'Aunt' }] };
  const paid = await pay({ children: [kid([id], { first: 'Casey', last: 'Student', birthDate: '2018-03-03', care })], buyer: { name: 'Lee Other', email: 'lee@example.test', phone: '608-555-0160' } });
  const row = await rowOf(id, 'Casey'), [twin] = row.kid.twins;
  assert.deepEqual([row.kid.pickup, row.kid.told[0].pickup[0].name], [[], 'Alex Other']);
  const apart = await ask(front, 'POST', `${STAFF}/kids/same`, { one: { kidId: row.kid.kidId }, other: { kidId: twin.kidId, memberId: twin.memberId }, same: false });
  assert.equal(apart.status, 200, JSON.stringify(apart.body));
  const now = (await rowOf(id, 'Casey')).kid;
  assert.deepEqual([now.pickup.map((one: any) => one.name), now.mayNot.map((one: any) => one.name), now.emergency[0].name, now.told], [['Alex Other'], ['Terry Test'], 'Sam Stranger', []]);
  assert.equal((await family(familyCode(paid))).body.children[0].youCanPickUp, true);
});

test('a family that books again with the same answers asks nothing, and a new name waits', async () => {
  const [one, two, three] = [await addWeek(), await addWeek({ from: 67 }), await addWeek({ from: 74 })];
  await pay({ children: [kid([one])] });
  assert.deepEqual((await rowOf(one)).kid.pickup.map((person: any) => [person.name, person.relation]), [['Pat Sample', 'Grandparent']], 'a child who is new with this booking has its answers');
  await pay({ children: [kid([two])] });
  assert.deepEqual([(await attention()).told, (await pool.query('select 1 from gn_kids')).rowCount], [[], 1]);
  const care = { ...kid([]).care, pickup: [{ name: 'Terry Test', phone: '608-555-0150', relation: 'Neighbor' }], mayNot: [{ name: 'Robin Test', note: '' }] };
  const paid = await pay({ children: [kid([three], { care })] });
  const [look] = (await attention()).told;
  assert.deepEqual([look.pickup.map((person: any) => person.name), look.mayNot.map((person: any) => [person.name, person.parent]), look.payer, look.emergency], [['Terry Test'], [['Robin Test', false]], null, null]);
  // Somebody on the pickup list who was named online as "may NOT" is not released with one press.
  await pool.query(`update gn_kids set pickup = pickup || '[{"name":"Robin Test","phone":"","relation":"Aunt"}]'`);
  await today(three);
  const visit = await arrive(three, 'Riley'), stop = await leave(visit, 'Robin Test');
  assert.deepEqual(code(stop), [409, 'told_may_not']);
  assert.match(stop.body.error.message, /typed online that Robin Test may NOT pick up Riley\. Ask a manager first\./);
  assert.deepEqual(code(await leave(visit, 'Robin Test', { parentSaidYes: true })), [409, 'told_may_not']);
  assert.equal((await leave(visit, 'Robin Test', { checked })).body.visit.how, 'pickup');
  // Not used: nothing is on the child, and nobody is asked again.
  assert.equal((await ask(front, 'POST', `${STAFF}/told/${look.orderKidId}`, { version: look.version, use: [], checked })).status, 200);
  assert.deepEqual([(await attention()).told, (await rowOf(three)).kid.mayNot, (await family(familyCode(paid))).status], [[], [], 200]);
});

test('somebody who was confirmed goes again when the same family takes the name off', async () => {
  const [one, two] = [await addWeek(), await addWeek({ from: 67 })];
  await pay({ children: [kid([one])] });
  const paid = await pay({ children: [kid([two], { care: { ...kid([]).care, pickup: [{ name: 'Terry Test', phone: '', relation: 'Neighbor' }] } })] });
  const [look] = (await attention()).told;
  await ask(front, 'POST', `${STAFF}/told/${look.orderKidId}`, { version: look.version, use: ['pickup'], asked: true });
  assert.deepEqual((await rowOf(two)).kid.pickup.map((person: any) => person.name), ['Pat Sample', 'Terry Test']);
  const page = (await family(familyCode(paid))).body.children[0];
  assert.equal((await family(familyCode(paid), `/children/${page.id}`, { care: { pickup: [] } })).status, 200);
  assert.deepEqual([(await rowOf(two)).kid.pickup.map((person: any) => person.name), (await attention()).told], [['Pat Sample'], []]);
});

test('“Dad” may NOT pick up: refused on the website, the private page, and the desk, and a saved one stops the pickup until staff looked', async () => {
  const id = await addWeek({ from: 1 }), dad = { ...kid([]).care, mayNot: [{ name: 'Dad', note: '' }] }, words = 'Type the first and last name. “Dad” cannot stop anybody at the door.';
  const web = await pay({ children: [kid([id], { care: dad })] });
  assert.deepEqual([...code(web), web.body.ref, web.body.error.message], [400, 'full_name_needed', 'a', `${words} Nothing was charged.`]);
  const desk = await ask(front, 'POST', `${STAFF}/orders`, { locationId: 'goninjaW', buyer, children: [kid([id], { care: dad })], agreed: true, opaqueData: token, key: newKey(), expectedTotalCents: 30767 });
  assert.deepEqual([...code(desk), desk.body.ref], [400, 'full_name_needed', 'a']);
  assert.equal(gateway.sent.length, 0);
  const link = familyCode(await pay({ children: [kid([id])] })), child = (await family(link)).body.children[0].id;
  const page = await family(link, `/children/${child}`, { care: { mayNot: [{ name: 'Avery’s dad' }] } });
  assert.deepEqual([...code(page), page.body.error.message], [400, 'full_name_needed', 'Type the first and last name. “Avery’s dad” cannot stop anybody at the door.']);

  // One that is there already: nobody leaves before somebody looked at an ID, also not a parent.
  await pool.query(`update gn_kids set may_not = '[{"name":"Dad","note":""}]'`);
  await today(id);
  const visit = await arrive(id, 'Riley');
  for (const name of ['Jordan Sample', 'Pat Sample', 'Terry Test']) {
    const stop = await leave(visit, name, { parentSaidYes: true });
    assert.deepEqual([...code(stop), stop.body.near], [409, 'check_id', ['Dad']]);
    assert.match(stop.body.error.message, /nobody wrote the full name\. Look at a photo ID and call the parent/);
  }
  assert.deepEqual(code(await leave(visit, 'Dad', { isNot: ['Dad'] })), [409, 'may_not_pick_up']);
  assert.deepEqual([...code(await leave(visit, 'Jordan Sample', { isNot: ['Dad'] }))], [409, 'check_id'], 'put on file today, so the name on the ID is needed too');
  const out = await leave(visit, 'Jordan Sample', { isNot: ['Dad'], idName: 'Jordan Sample' });
  assert.deepEqual([out.status, out.body.visit.how, out.body.visit.idChecked], [200, 'parent', ['Dad']]);
});

test('a caller’s answers count at once, because staff talked to them', async () => {
  await afterSchoolStudent();
  const memberId = (await pool.query(`select id from members where first_name = 'Casey' and location_id = 'goninjaW'`)).rows[0].id, id = await addWeek();
  const child = { ref: 'a', memberId, sessionIds: [id], care: { pickup: [{ name: 'Terry Test', phone: '608-555-0150' }] } };
  const total = (await ask(front, 'POST', `${STAFF}/orders/quote`, { locationId: 'goninjaW', buyer, children: [child] })).body.totalCents;
  const paid = await ask(front, 'POST', `${STAFF}/orders`, { locationId: 'goninjaW', buyer, children: [child], agreed: true, opaqueData: token, key: newKey(), expectedTotalCents: total });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.deepEqual([(await rowOf(id, 'Casey')).kid.pickup[0].name, (await attention()).told], ['Terry Test', []]);
  assert.equal((await spots()).length, 1);
  assert.equal((await ask('', 'GET', `${BASE}/switches`)).status, 200);
  assert.ok(day(0) === TODAY);
});
