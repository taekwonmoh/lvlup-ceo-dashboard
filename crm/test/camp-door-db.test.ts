/**
 * Who may take a child home, after somebody typed names on the website. A "may NOT pick up" name waits
 * for a person whatever happens to the date, no press alone releases the child it is about, and
 * nobody learns from Pay which dates a child is on.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { declineFloor } from '../src/gn-orders.ts';
import { gateway, pool, TODAY } from './money-desk.ts';
import {
  addWeek, afterSchoolStudent, ask, attention, BASE, buyer, care, clearCamps, closeCamps, code, day, family, familyCode, front, instructor, kid, lead, newKey, openCamps, orderRow, owner, pay, roster, rowOf, spots, STAFF, takeOff, taken, token,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_door'));
after(closeCamps);
beforeEach(async () => { await clearCamps(); });

const mother = { name: 'Jamie Student', email: 'jamie@example.test', phone: '608-555-0177' };
const court = [{ name: 'Morgan Student', note: 'Court order' }];
const born = '2017-09-01';
const answers = (over: Record<string, unknown> = {}) => ({ allergies: '', noAllergies: true, emergencyName: 'Robin Student', emergencyPhone: '608-555-0178', pickup: [], mayNot: [], ...over });
const casey = (ids: string[], over: Record<string, unknown> = {}) => kid(ids, { first: 'Casey', last: 'Student', birthDate: born, care: answers(over) });
const checked = { what: 'Read the court papers from May', with: 'Miranda Manager' };
const childOf = async (memberId: string, who = front) => (await ask(who, 'GET', `${STAFF}/after-school`)).body.kids.find((one: any) => (one.kid ?? one).memberId === memberId);
const card = async (memberId: string) => { const row = await childOf(memberId); return row.kid ?? row; };
const arriveSchool = async (memberId: string) => (await ask(front, 'POST', `${STAFF}/visits`, { program: 'after_school', memberId })).body.visit.id;
const leave = (visit: string, name: string, more = {}, who = front) => ask(who, 'POST', `${STAFF}/visits/${visit}/left`, { name, ...more });
const undo = async (visit: string) => (await ask(front, 'POST', `${STAFF}/visits/${visit}/undo`, { what: 'left' })).body.visit.id;
const told = (one: any, body: any, who = front) => ask(who, 'POST', `${STAFF}/told/${one.orderKidId}`, { version: one.version, ...body });
const over = (id: string) => pool.query(`update gn_session_days set on_day = on_day - 90 where session_id = $1`, [id]);

// ---------------------------------------------------------------------------
// 6: a "may NOT pick up" name waits for an answer whatever happens to the date.
// ---------------------------------------------------------------------------

test('the camp is over, or the child was taken off: the name still waits on the card, at the door, and under Needs a look', async () => {
  for (const how of ['over', 'taken off', 'canceled'] as const) {
    await clearCamps();
    const student = await afterSchoolStudent(), id = await addWeek({ name: 'Week' });
    const paid = await pay({ children: [casey([id], { mayNot: court, pickup: [{ name: 'Terry Test', phone: '', relation: 'Friend' }], emergencyPhone: '608-555-0199' })], buyer: mother });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal((await card(student)).told[0].pickup[0].name, 'Terry Test');
    if (how === 'over') await over(id); else await takeOff(id, 'Casey');
    if (how === 'canceled') await pool.query(`update gn_sessions set status = 'canceled' where id = $1`, [id]);
    const [one] = (await card(student)).told;
    // Who may pick up on a day that is over is asked of nobody any more.
    assert.deepEqual([one?.mayNot, one?.pickup, one?.emergency, one?.payer, one?.waiver], [[{ ...court[0], parent: true }], [], null, null, null], how);
    const [look] = (await attention()).told;
    assert.deepEqual([look?.child, look?.mayNot[0].name, look?.sessionId, look?.over], ['Casey Student', 'Morgan Student', id, true], how);
    const visit = await arriveSchool(student);
    assert.deepEqual(code(await leave(visit, 'Morgan Student')), [409, 'told_may_not'], how);
    // Answered, it is gone, and the answer is saved.
    const done = await told(look, { use: ['may_not'], asked: true, checked });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.deepEqual([(await attention()).told, (await card(student)).mayNot, code(await leave(visit, 'Morgan Student'))], [[], court, [409, 'may_not_pick_up']]);
  }
});

test('without such a name, a date that is over asks nothing', async () => {
  const student = await afterSchoolStudent(), id = await addWeek();
  await pay({ children: [casey([id], { pickup: [{ name: 'Terry Test', phone: '', relation: 'Friend' }] })], buyer: mother });
  await over(id);
  assert.deepEqual([(await card(student)).told, (await attention()).told], [[], []]);
});

test('typed from another phone about another line with this name: the child we know has the warning too, also after the two are put together', async () => {
  const student = await afterSchoolStudent(), id = await addWeek();
  await pay({ children: [casey([id], { mayNot: court })], buyer: { ...mother, phone: '608-555-0166' } });
  const known = await card(student);
  assert.deepEqual(known.twins.map((twin: any) => twin.toldMayNot.map((one: any) => [one.name, one.note, one.buyerName])), [[['Morgan Student', 'Court order', 'Jamie Student']]]);
  assert.deepEqual(known.parents.map((one: any) => [one.name, one.barred, one.toldNot]), [['Morgan Student', undefined, true]]);
  const visit = await arriveSchool(student);
  assert.deepEqual(code(await leave(visit, 'Morgan Student')), [409, 'told_may_not']);
  await over(id);
  const line = (await spots())[0].kid_id;
  const joined = await ask(owner, 'POST', `${STAFF}/kids/same`, { one: { memberId: student }, other: { kidId: line }, same: true });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.deepEqual([joined.body.kid.told[0].mayNot[0].name, code(await leave(visit, 'Morgan Student')), (await attention()).told.length], ['Morgan Student', [409, 'told_may_not'], 1]);
  // Another child after all: then it says nothing about this one.
  await clearCamps();
  const again = await afterSchoolStudent(), week = await addWeek();
  await pay({ children: [casey([week], { mayNot: court })], buyer: { ...mother, phone: '608-555-0166' } });
  await ask(owner, 'POST', `${STAFF}/kids/same`, { one: { memberId: again }, other: { kidId: (await spots())[0].kid_id }, same: false });
  assert.equal((await leave(await arriveSchool(again), 'Morgan Student')).body.visit.how, 'parent');
});

// ---------------------------------------------------------------------------
// 7: no press alone releases the child.
// ---------------------------------------------------------------------------

test('a parent who was named online is not barred, and leaves with the child only after staff wrote what they checked and with whom', async () => {
  const student = await afterSchoolStudent(), id = await addWeek();
  await pay({ children: [casey([id], { mayNot: court })], buyer: mother });
  const visit = await arriveSchool(student);
  for (const more of [{}, { parentSaidYes: true }, { checked: { what: 'Read the papers' } }, { checked: { what: ' ', with: 'Miranda' } }, { checked: 'yes' }]) {
    const no = await leave(visit, 'Morgan Student', more);
    assert.deepEqual(code(no), [409, 'told_may_not'], JSON.stringify(more));
    assert.equal(no.body.error.message, 'Somebody typed online that Morgan Student may NOT pick up Casey. They wrote: “Court order”. Ask a manager first.');
    assert.deepEqual(no.body.told.map((one: any) => [one.name, one.note, one.buyerName]), [['Morgan Student', 'Court order', 'Jamie Student']]);
  }
  const yes = await leave(visit, 'Morgan Student', { checked });
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
  assert.deepEqual([yes.body.visit.how, yes.body.visit.checked], ['parent', { names: ['Morgan Student'], ...checked }]);
  // It is saved with the line, also after an undo, and the next pick up asks again.
  const next = await undo(visit);
  assert.deepEqual((await pool.query('select told_checked from gn_visits where id = $1', [visit])).rows[0].told_checked, { names: ['Morgan Student'], ...checked });
  assert.deepEqual(code(await leave(next, 'Morgan Student')), [409, 'told_may_not']);
  // A name that is close is the same, and somebody on no list still needs a yes of the parent as well.
  assert.deepEqual(code(await leave(next, 'Morgan T Student')), [409, 'told_may_not']);
  // Somebody who is not on file needs a photo ID, as when the name counts already.
  const other = await leave(next, 'Terry Test');
  assert.deepEqual([...code(other), other.body.needId, other.body.error.message], [409, 'check_id', true, 'Somebody typed online that a person may NOT pick up Casey. Look at this person’s photo ID first.'], 'the name may be written in another way');
  assert.deepEqual(code(await leave(next, 'Terry Test', { idName: 'Terry Test' })), [409, 'not_on_list']);
  assert.deepEqual([(await leave(next, 'Terry Test', { idName: 'Terry Test', parentSaidYes: true })).body.visit.idName], ['Terry Test']);
});

test('somebody on no list who was named needs all three: what was checked, a photo ID, and the yes of a parent', async () => {
  const student = await afterSchoolStudent(), id = await addWeek();
  await pay({ children: [casey([id], { mayNot: [{ name: 'Terry Test', note: '' }] })], buyer: mother });
  const visit = await arriveSchool(student);
  const no = await leave(visit, 'Terry Test', { parentSaidYes: true });
  assert.equal(no.body.error.message, 'Somebody typed online that Terry Test may NOT pick up Casey. Ask a manager first.');
  assert.deepEqual(code(await leave(visit, 'Terry Test', { checked, parentSaidYes: true })), [409, 'check_id']);
  assert.deepEqual(code(await leave(visit, 'Terry Test', { checked, idName: 'Terry Test' })), [409, 'not_on_list']);
  assert.equal((await leave(visit, 'Terry Test', { checked, idName: 'Terry Test', parentSaidYes: true })).body.visit.how, 'parent_said_yes');
});

test('the named person is on no list of people to call, and closing the question says what was checked', async () => {
  const student = await afterSchoolStudent(), id = await addWeek();
  await pool.query(`insert into guardians (email, phone, first_name, last_name) values ('robin@example.test', '(608) 555-0178', 'Robin', 'Student')`);
  await pool.query(`insert into guardian_families (family_id, guardian_id, role) select m.family_id, g.id, 'contact' from members m, guardians g where m.id = $1 and g.email = 'robin@example.test'`, [student]);
  await pay({ children: [casey([id], { mayNot: court })], buyer: mother });
  const [look] = (await attention()).told;
  assert.deepEqual(look.parents.map((one: any) => one.name), ['Robin Student']);
  assert.deepEqual((await card(student)).parents.map((one: any) => [one.name, one.toldNot]).sort(), [['Morgan Student', true], ['Robin Student', undefined]]);
  const none = await told(look, { use: [] });
  assert.deepEqual([...code(none), none.body.error.message], [400, 'say_what', 'Write what you checked about Morgan Student, and with whom. Nothing was saved.']);
  assert.deepEqual(code(await told(look, { use: ['payer'], asked: true })), [400, 'say_what']);
  assert.equal((await told(look, { use: [], checked })).status, 200);
  assert.deepEqual((await pool.query('select told_answer, told_checked from gn_order_kids where id = $1', [look.orderKidId])).rows[0], { told_answer: 'not_used', told_checked: { names: ['Morgan Student'], ...checked } });
  assert.equal((await leave(await arriveSchool(student), 'Morgan Student')).body.visit.how, 'parent');
  await pool.query(`delete from guardian_families where guardian_id in (select id from guardians where email = 'robin@example.test')`);
  await pool.query(`delete from guardians where email = 'robin@example.test'`);
});

test('the confirmation and the private page say that the name does not count yet, and which number to call now', async () => {
  await afterSchoolStudent();
  const id = await addWeek(), paid = await pay({ children: [casey([id], { mayNot: court })], buyer: mother });
  const words = 'We will call you before this counts. If it is urgent, text (608) 200-5253 now.';
  assert.deepEqual(paid.body.confirmation.children[0].mayNot, [{ name: 'Morgan Student', counts: false, words }]);
  const page = async () => (await family(familyCode(paid))).body.children[0].who.mayNot;
  assert.deepEqual(await page(), [{ name: 'Morgan Student', counts: false, words }]);
  const [look] = (await attention()).told;
  await told(look, { use: ['may_not'], asked: true, checked });
  assert.deepEqual(await page(), [{ name: 'Morgan Student', counts: true, words: null }]);
});

// ---------------------------------------------------------------------------
// 8: what Pay tells a stranger.
// ---------------------------------------------------------------------------

const stranger = { name: 'Sam Stranger', email: 'sam@example.test', phone: buyer.phone };
/** Everything a page can see of one press of Pay, and of asking for it again. */
const seen = async (id: string, over: Record<string, unknown> = {}) => {
  const reply = await pay({ children: [kid([id])], buyer: stranger, ...over }), later = await ask('', 'GET', `${BASE}/orders/${reply.key}`);
  return JSON.stringify([reply.status, reply.body, later.status, later.body]);
};

test('week by week with a card that is refused: every answer is the same, for the week the child is on too', async () => {
  const weeks = [await addWeek(), await addWeek({ from: 67 }), await addWeek({ from: 74 })];
  await pay({ children: [kid([weeks[1]])] });
  const charged = gateway.moneySent().length;
  gateway.answer = 'decline';
  const all = [];
  for (const id of weeks) all.push(await seen(id));
  assert.equal(new Set(all).size, 1, all.join('\n'));
  const [status, body, again, saved] = JSON.parse(all[1]);
  assert.deepEqual([status, again, body.error.code, body.error.message], [402, 402, 'charge_declined', 'We could not book this online. Nothing was charged. Check the card number, the date, the code, and the ZIP code, or use another card. If it does not work, text us at (608) 200-5253.']);
  assert.deepEqual(saved, body);
  // Nothing was asked of the card company once the child was found, and the desk has the row.
  assert.equal(gateway.moneySent().length, charged + 1);
  const stops = (await attention()).bookStops;
  assert.deepEqual(stops.map((row: any) => [row.child, row.buyerName, row.buyerPhone, row.tries, row.asked.length]), [['Riley Sample', 'Sam Stranger', '(608) 555-0123', 2, 1]]);
  assert.match(stops[0].words, /Riley is on this date already\. Nothing was charged/);
});

test('a full week says full whether the child is on it or not, and the total is checked first', async () => {
  const on = await addWeek({ name: 'Week', spots: 1 }), off = await addWeek({ name: 'Week', spots: 0 });
  await pay({ children: [kid([on])] });
  const [a, b] = [await pay({ children: [kid([on])], buyer: stranger, expectedTotalCents: 30767 }), await pay({ children: [kid([off])], buyer: stranger, expectedTotalCents: 30767 })];
  assert.deepEqual([code(a), code(b)], [[409, 'full'], [409, 'full']]);
  assert.equal(JSON.stringify({ ...a.body, sessionIds: 0 }), JSON.stringify({ ...b.body, sessionIds: 0 }));
  assert.deepEqual((await attention()).bookStops, []);
});

test('after the first hit every date of that child has the same answer for 24 hours, with a good card, another phone, or another location', async () => {
  const on = await addWeek(), free = await addWeek({ from: 67 }), verona = await addWeek({ locationId: 'goninjaV', from: 74 });
  await pay({ children: [kid([on])] });
  const first = await seen(on), sent = gateway.moneySent().length;
  for (const over of [{ children: [kid([free])] }, { children: [kid([free])], buyer: { name: 'Alex Stranger', email: 'alex@example.test', phone: '608-555-0111' } }, { children: [kid([verona])], locationId: 'goninjaV' }, { children: [kid([free], { first: ' RILEY ' })] }, { children: [kid([free], { first: 'Nobody' }), kid([free], { ref: 'b' })] }]) {
    await pool.query('delete from public_rate_events');
    assert.equal(await seen(on, over), first, JSON.stringify(over));
  }
  assert.deepEqual([gateway.moneySent().length, await taken(free)], [sent, 0]);
  // Another child with this name and another birth date books, and so does everybody else.
  assert.equal((await pay({ children: [kid([free], { birthDate: '2015-01-01' })], buyer: { ...buyer, phone: '608-555-0112', email: 'other@example.test' } })).status, 200);
  // The desk is not stopped. It hears which date.
  const desk = { locationId: 'goninjaW', buyer, children: [kid([free])], agreed: true, opaqueData: token, expectedTotalCents: 30767 };
  assert.equal((await ask(front, 'POST', `${STAFF}/orders`, { ...desk, key: newKey() })).status, 200);
  // The next day it is over.
  await pool.query(`update gn_book_stops set until = now() - interval '1 minute'`);
  await pool.query(`update gn_orders set created_at = created_at - interval '2 hours'`);
  await pool.query('delete from public_rate_events');
  assert.equal((await pay({ children: [kid([await addWeek({ from: 81 })])] })).status, 200);
});

test('it was the family: staff open booking for the child again, and that is written down', async () => {
  const on = await addWeek(), free = await addWeek({ from: 67 });
  await pay({ children: [kid([on])] });
  await seen(on);
  const [row] = (await attention()).bookStops;
  const answer = (body: any, who = front) => ask(who, 'POST', `${STAFF}/book-stops/${row.id}`, body);
  assert.deepEqual([code(await answer({ open: true }, instructor)), code(await answer({}))], [[403, 'forbidden'], [400, 'bad_answer']]);
  const kept = await answer({ open: false });
  assert.deepEqual([kept.status, kept.body.attention.bookStops], [200, []]);
  assert.equal((await pay({ children: [kid([free])] })).status, 402, 'looked at, and still closed until tomorrow');
  await pool.query(`update gn_book_stops set seen_at = null, seen_by = null`);
  assert.equal((await answer({ open: true }, lead)).status, 200);
  assert.equal((await pay({ children: [kid([free])] })).status, 200);
  assert.equal((await pool.query(`select 1 from audit_log where action = 'gn_book_stop_answered'`)).rowCount, 2);
});

test('tries are counted for each child too, whatever email is typed', async () => {
  const id = await addWeek();
  gateway.answer = 'decline';
  const tries = [];
  for (let i = 0; i < 7; i += 1) tries.push((await pay({ children: [kid([id])], buyer: { ...stranger, email: `sam${i}@example.test` } })).status);
  assert.deepEqual(tries, [402, 402, 402, 402, 402, 402, 429]);
  const keys = (await pool.query(`select bucket_key from public_rate_events where bucket_key like 'camp-pay:child%'`)).rows.map(row => row.bucket_key);
  assert.ok(keys.length && keys.every(key => !/riley|sample|2017/i.test(key)), 'the name is not written there');
});

test('a refusal takes as long when no card was sent as when the bank said no', async () => {
  const on = await addWeek(), free = await addWeek({ from: 67 }), was = declineFloor.ms;
  await pay({ children: [kid([on])] });
  declineFloor.ms = 700;
  try {
    gateway.answer = 'decline';
    for (const id of [free, on]) { const start = Date.now(); await pay({ children: [kid([id])], buyer: stranger, expectedTotalCents: 30767 }); const took = Date.now() - start; assert.ok(took >= 695 && took < 1500, String(took)); }
  } finally { declineFloor.ms = was; }
});

test('the desk still hears why the bank said no', async () => {
  const id = await addWeek();
  gateway.answer = 'decline';
  const no = await ask(front, 'POST', `${STAFF}/orders`, { locationId: 'goninjaW', buyer, children: [kid([id])], agreed: true, opaqueData: token, key: newKey(), expectedTotalCents: 30767 });
  assert.match(no.body.error.message, /The bank said no to this payment/);
  assert.equal((await orderRow(String((await pool.query(`select replace(claim_key, 'camp:', '') as key from gn_orders`)).rows[0].key))).status, 'declined');
});

// ---------------------------------------------------------------------------
// 9: a new pickup person of a family that comes again.
// ---------------------------------------------------------------------------

test('a family that books again hears for each person whether the name counts', async () => {
  const one = await addWeek(), two = await addWeek({ from: 67 });
  const first = await pay({ children: [kid([one])] });
  assert.deepEqual(first.body.confirmation.children[0].pickup, [{ name: 'Pat Sample', counts: true, words: null }]);
  const rose = { ...care, pickup: [...care.pickup, { name: 'Rose Sample', phone: '', relation: 'Grandma' }] };
  const paid = await pay({ children: [kid([two], { care: rose })] });
  const [child] = paid.body.confirmation.children;
  assert.deepEqual([child.youCanPickUp, child.pickup], [true, [{ name: 'Pat Sample', counts: true, words: null }, { name: 'Rose Sample', counts: false, words: 'We will call you before Rose Sample can pick up.' }]]);
  const page = async () => (await family(familyCode(paid))).body.children[0].who.pickup[1];
  assert.deepEqual(await page(), { name: 'Rose Sample', counts: false, words: 'We will call you before Rose Sample can pick up.' });
  const [look] = (await attention()).told;
  await told(look, { use: ['pickup'], asked: true });
  assert.deepEqual(await page(), { name: 'Rose Sample', counts: true, words: null });
  // Added later on the private page, a name waits too, and it says so at once.
  const id = (await family(familyCode(paid))).body.children[0].id;
  const more = await family(familyCode(paid), `/children/${id}`, { care: { pickup: [...rose.pickup, { name: 'Terry Test', phone: '', relation: 'Friend' }] } });
  assert.deepEqual(more.body.children[0].who.pickup.map((person: any) => person.counts), [true, true, false]);
  // Not used: it does not count, and nobody is going to call.
  const [next] = (await attention()).told;
  await told(next, { use: [] });
  assert.deepEqual((await family(familyCode(paid))).body.children[0].who.pickup[2], { name: 'Terry Test', counts: false, words: 'Terry Test is not on the pickup list. Text us at (608) 200-5253.' });
});

test('somebody who is not a parent on file reads that we call the parent on file', async () => {
  await afterSchoolStudent();
  const id = await addWeek(), paid = await pay({ children: [casey([id], { pickup: [{ name: 'Terry Test', phone: '', relation: 'Friend' }] })], buyer: { name: 'Sam Stranger', email: 'sam@example.test', phone: '608-555-0177' } });
  assert.deepEqual(paid.body.confirmation.children[0].pickup, [{ name: 'Terry Test', counts: false, words: 'We will call the parent we have on file before Terry Test can pick up.' }]);
  // Typing names until one of them counts tells nothing: the parent on file has the same answer.
  const page = (await family(familyCode(paid))).body.children[0];
  const tried = await family(familyCode(paid), `/children/${page.id}`, { care: { pickup: [{ name: 'Morgan Student', phone: '', relation: 'Friend' }] } });
  assert.deepEqual(tried.body.children[0].who.pickup, [{ name: 'Morgan Student', counts: false, words: 'We will call the parent we have on file before Morgan Student can pick up.' }]);
});

// ---------------------------------------------------------------------------
// 10: whose signature it is.
// ---------------------------------------------------------------------------

const WAIVER = 'I know what my child does at Go Ninja, and I agree to it. '.repeat(6);
const waiverOn = async () => {
  await pool.query(`update gn_settings set waiver_text = $1, waiver_version = '2026-12-26-vtest' where location_id = 'goninjaW'`, [WAIVER]);
  return (name: string) => ({ agreed: true, version: '2026-12-26-vtest', signerName: name });
};

test('the signature of a stranger is not the waiver of a child we know: it waits, and counts as missing', async () => {
  const student = await afterSchoolStudent(), id = await addWeek({ from: 1 }), sign = await waiverOn();
  const paid = await pay({ children: [casey([id])], buyer: { name: 'Sam Stranger', email: 'sam@example.test', phone: '608-555-0177' }, waiver: sign('Sam Stranger') });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  const { kid: child } = await rowOf(id, 'Casey');
  assert.deepEqual([child.waiver, child.told[0].waiver], [{ on: null, note: null, at: 'goninjaW' }, { signer: 'Sam Stranger', on: TODAY, where: 'Waunakee' }]);
  assert.equal((await roster(id)).session.missing.waiver, 1);
  assert.deepEqual((await card(student)).told[0].waiver.signer, 'Sam Stranger');
  const [look] = (await attention()).told;
  // Only the waiver is used: nobody is put on the pickup list with it.
  const used = await told(look, { use: ['waiver'], asked: true });
  assert.equal(used.status, 200, JSON.stringify(used.body));
  assert.deepEqual([used.body.kid.waiver, used.body.kid.pickup, (await roster(id)).session.missing.waiver], [{ on: TODAY, note: 'Signed online by Sam Stranger, waiver 2026-12-26-vtest', at: 'goninjaW' }, [], 0]);
});

test('a parent on file signs: it counts at once. Signed later on the private page by somebody else: it waits, also after an answer', async () => {
  await afterSchoolStudent();
  const id = await addWeek(), sign = await waiverOn();
  await pay({ children: [casey([id])], buyer: { name: 'Morgan Student', email: 'morgan@example.test', phone: '608-555-0177' }, waiver: sign('Morgan Student') });
  assert.equal((await rowOf(id, 'Casey')).kid.waiver.on, TODAY);

  await clearCamps();
  await afterSchoolStudent();
  const week = await addWeek();
  await waiverOn();
  const paid = await pay({ children: [casey([week])], buyer: { name: 'Sam Stranger', email: 'sam@example.test', phone: '608-555-0177' } });
  await told((await attention()).told[0], { use: [] });
  assert.deepEqual((await attention()).told, []);
  const signed = await family(familyCode(paid), '/waiver', sign('Sam Stranger'));
  assert.equal(signed.status, 200, JSON.stringify(signed.body));
  assert.deepEqual([(await rowOf(week, 'Casey')).kid.waiver.on, (await attention()).told[0].waiver.signer], [null, 'Sam Stranger']);
});

test('signed on a new line with the name of a child we know: joining the two brings no waiver, saying it is another child does', async () => {
  for (const same of [true, false]) {
    await clearCamps();
    const student = await afterSchoolStudent(), id = await addWeek(), sign = await waiverOn();
    await pay({ children: [casey([id])], buyer: { name: 'Sam Stranger', email: 'sam@example.test', phone: '608-555-0166' }, waiver: sign('Sam Stranger') });
    const { kid: line } = await rowOf(id, 'Casey');
    assert.deepEqual([line.waiver.on, line.told[0].waiver.signer], [null, 'Sam Stranger']);
    await ask(owner, 'POST', `${STAFF}/kids/same`, { one: { kidId: line.kidId }, other: { memberId: student }, same });
    const { kid: now } = await rowOf(id, 'Casey');
    assert.deepEqual([now.waiver.on, now.told.map((one: any) => one.waiver?.signer)], same ? [null, ['Sam Stranger']] : [TODAY, []], String(same));
  }
  void day;
});

test('online, a real name that looks like a word for a relative is taken, and the child\'s own name with "parent" is refused with the name it means', async () => {
  const id = await addWeek();
  const no = await pay({ children: [casey([id], { mayNot: [{ name: 'Terry Test', note: '' }, { name: 'Casey parent', note: '' }] })], buyer: mother });
  assert.deepEqual([...code(no), no.body.ref, no.body.name, await taken(id)], [400, 'full_name_needed', 'a', 'Casey parent', 0]);
  const yes = await pay({ children: [casey([id], { mayNot: [{ name: 'Marc Parent', note: '' }] })], buyer: mother });
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
  assert.deepEqual((await rowOf(id, 'Casey')).kid.mayNot.map((one: any) => one.name), ['Marc Parent']);
  // The same on the private page.
  const mine = familyCode(yes), child = (await family(mine)).body.children[0].id;
  const page = await family(mine, `/children/${child}`, { care: { mayNot: [{ name: 'Marc Parent', note: '' }, { name: 'Casey Student parent', note: '' }] } });
  assert.deepEqual([...code(page), page.body.name], [400, 'full_name_needed', 'Casey Student parent']);
});
