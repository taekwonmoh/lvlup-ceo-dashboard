/**
 * What happens the second time: a payment that turned out not charged, a second page that is open,
 * a person staff took off the list, and a number of spots that somebody reads while a payment runs.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { declineFloor } from '../src/gn-orders.ts';
import { allowRefunds, gateway, pool } from './money-desk.ts';
import {
  addWeek, afterSchoolStudent, ask, attention, BASE, buyer, care, childOnPage, clearCamps, closeCamps, code, family, familyCode, front, kid, lead, ledger, newKey, openCamps, orderRow, owner, pay, quote, refund, roster, rowOf, saveAs, settle, settleAll, spots, STAFF, takeOff, taken, token, wentBack,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_again'));
after(closeCamps);
beforeEach(async () => { await clearCamps(); await allowRefunds(); });

const second = { name: 'Lee Sample', email: 'lee@example.test', phone: buyer.phone };
const stranger = { name: 'Sam Stranger', email: 'sam@example.test', phone: buyer.phone };
const names = (list: any[]) => list.map(one => one.name);
/** Staff change the child on the list, with the version they see. */
const staffSave = async (week: string, facts: Record<string, unknown>, who = lead) => { const { kid: one } = await rowOf(week); const saved = await ask(who, 'POST', `${STAFF}/kids`, { kidId: one.kidId, version: one.version, ...facts }); assert.equal(saved.status, 200, JSON.stringify(saved.body)); return saved.body.kid; };
const plain = (list: any[]) => list.map(({ name, phone, relation }) => ({ name, phone, relation }));

// ---------------------------------------------------------------------------
// 1: the first payment did not go through.
// ---------------------------------------------------------------------------

test('a payment turns out not charged: the child is booked again at once, and staff read where the child really is', async () => {
  const one = await addWeek({ name: 'Week One' }), two = await addWeek({ from: 67, name: 'Week Two' });
  gateway.answer = 'drop';
  const first = await pay({ children: [kid([one])] });
  assert.equal(first.status, 202);
  gateway.answer = 'approve';
  assert.equal((await pay({ children: [kid([one])], buyer: second })).status, 402, 'nobody pays twice while the first one is not clear');
  const [waits] = (await attention()).bookStops;
  assert.deepEqual([waits.state, waits.closed], ['checking', true]);
  assert.match(waits.words, /^A payment for Riley is still being checked, so nobody knows yet whether Riley is on this date\./);
  assert.equal((await settle(first.key, false)).status, 200);
  assert.deepEqual([await taken(one), (await spots()).length], [0, 0]);
  const [stop] = (await attention()).bookStops;
  assert.deepEqual([stop.state, stop.closed], ['off', false]);
  assert.match(stop.words, /^Riley is on no list for this\. The earlier payment did not go through, or Riley was taken off\. .*The website books for this child again\.$/);
  assert.doesNotMatch(stop.words, /already/);
  assert.equal((await pay({ children: [kid([two])] })).status, 200, 'no 24 hours for nothing');
});

test('a stop ends when staff take the child off, stays while the child comes, and stays when the payment went through', async () => {
  const one = await addWeek({ name: 'Week One' }), two = await addWeek({ from: 67 });
  gateway.answer = 'drop';
  const first = await pay({ children: [kid([one])] });
  gateway.answer = 'approve';
  await pay({ children: [kid([one])], buyer: second });
  await settle(first.key, '40099990011');
  assert.deepEqual([(await attention()).bookStops[0].state, (await pay({ children: [kid([two])] })).status], ['on', 402]);
  await takeOff(one);
  assert.deepEqual([(await attention()).bookStops[0].state, (await pay({ children: [kid([two])] })).status], ['off', 200]);
});

test('the desk hears that a payment is being checked, not that the child is on the list', async () => {
  const one = await addWeek({ name: 'Week One' });
  gateway.answer = 'drop';
  await pay({ children: [kid([one])] });
  const no = await ask(front, 'POST', `${STAFF}/orders/quote`, { locationId: 'goninjaW', buyer: second, children: [kid([one])] });
  assert.deepEqual(code(no), [409, 'already_on']);
  assert.match(no.body.error.message, /^A payment for Riley on Week One, .* is still being checked\./);
});

// ---------------------------------------------------------------------------
// 5: the number of spots, while a payment runs.
// ---------------------------------------------------------------------------

/** Everything the website says while one press of Pay runs: the spots left on this date, and the state of this payment. */
async function watch(week: string, who = stranger) {
  await pool.query('delete from public_rate_events');
  const total = (await quote({ children: [kid([week])], buyer: who })).body.totalCents, key = newKey(), start = Date.now(), seen: string[] = [];
  const left = async () => (await ask('', 'GET', `${BASE}/open?locationId=goninjaW`)).body.sessions.find((one: any) => one.sessionId === week).left as number;
  const usual = await left();
  let done = false, freed = 0;
  const paying = pay({ key, children: [kid([week])], buyer: who, expectedTotalCents: total }).then(answer => { done = true; return { answer, took: Date.now() - start }; });
  while (!done) {
    const now = await left(), order = await ask('', 'GET', `${BASE}/orders/${key}`);
    if (seen.length && now === usual && !freed) freed = Date.now() - start;
    // The spot was freed between the two questions. The next round says what is true.
    if (await left() !== now) continue;
    const line = `${now - usual} ${order.status} ${order.body.status ?? order.body.error?.code}`;
    if (order.status !== 404 && seen.at(-1) !== line) seen.push(line);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const { answer, took } = await paying;
  return { answer: `${answer.status} ${JSON.stringify(answer.body)}`, took, freed: freed || took, seen, after: [await left() - usual, (await ask('', 'GET', `${BASE}/orders/${key}`)).body.status] };
}

test('the spots of a date move the same for a child who is on it and one who is not, and no later either', async () => {
  const on = await addWeek(), free = await addWeek({ from: 67 }), was = declineFloor.ms;
  await pay({ children: [kid([on])] });
  declineFloor.ms = 900;
  gateway.answer = 'decline';
  try {
    for (const slowMs of [150, 1500]) {
      gateway.slowMs = slowMs;
      const not = await watch(free), is = await watch(on);
      // The last look can fall between the moment the spot is free and the answer. That is a few milliseconds for both.
      const during = (one: { seen: string[] }) => one.seen.filter((line, i) => i === 0 || i < one.seen.length - 1 || line !== '0 402 declined');
      assert.deepEqual([is.answer, during(is), is.after], [not.answer, during(not), not.after]);
      assert.deepEqual([is.seen[0], is.after], ['-1 202 checking', [0, 'declined']], 'a spot is kept while it runs, and is free after');
      assert.ok(Math.abs(is.took - not.took) < 350 && Math.abs(is.freed - not.freed) < 350, JSON.stringify([is.took, not.took, is.freed, not.freed]));
      assert.ok(is.freed >= Math.max(900, slowMs) - 30, `${is.freed}`);
      // The next bank is a slower one: its own answers are the ones to copy.
      await pool.query(`delete from gn_book_stops`);
      await pool.query(`update gn_orders set channel = 'desk'`);
    }
  } finally { declineFloor.ms = was; }
});

test('while a try without a card runs: the same words for a second payment, the count of refused cards does not move early, and nothing stays when the server stops', async () => {
  const on = await addWeek({ spots: 2 }), was = declineFloor.ms;
  await pay({ children: [kid([on])] });
  declineFloor.ms = 6000;
  const key = newKey(), total = (await quote({ children: [kid([on])], buyer: stranger })).body.totalCents;
  const running = pay({ key, children: [kid([on])], buyer: stranger, expectedTotalCents: total });
  try {
    for (let i = 0; i < 200 && !(await orderRow(key)); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(await taken(on), 2);
    const other = await pay({ children: [kid([on], { first: 'Avery' })], buyer: stranger, expectedTotalCents: total });
    assert.deepEqual(code(other), [409, 'payment_being_checked']);
    assert.deepEqual(code(await quote({ children: [kid([on], { first: 'Avery' })], buyer: { ...buyer, email: 'other@example.test' } })), [409, 'full']);
    assert.deepEqual((await attention()).beingChecked, [], 'staff have nothing to check');
    assert.equal((await pool.query(`select 1 from billing_gateway_claims where idempotency_key = $1`, [`camp:${key}`])).rowCount, 0, 'no job can ask the bank about it');
    // The Worker stopped here. The time alone frees the spot.
    await pool.query(`update gn_orders set held_until = clock_timestamp() where claim_key = $1`, [`camp:${key}`]);
    assert.equal(await taken(on), 1);
    assert.equal((await ask('', 'GET', `${BASE}/orders/${key}`)).body.status, 'declined');
  } finally { declineFloor.ms = was; }
  assert.equal((await running).status, 402);
});

// ---------------------------------------------------------------------------
// 2 and 3: one child is off the list, and another one comes.
// ---------------------------------------------------------------------------

const refOf = async () => String((await ledger()).find(line => line.entry_type === 'payment')!.payment_ref);
const partsOf = async (ref: string, who = owner) => (await ask(who, 'GET', '/v1/billing/transactions?limit=50')).body.transactions.find((one: any) => one.paymentRef === ref).camp;

test('taken off too late while another week comes: an owner or a manager can give that child back anyway, with a reason, and nobody else can', async () => {
  const near = await addWeek({ from: 10, name: 'Near' }), far = await addWeek({ from: 40, name: 'Far' });
  await pay({ children: [kid([near, far])] });
  settleAll();
  const ref = await refOf(), off = await takeOff(near);
  assert.equal(off.body.refund.cents, 0);
  const [part, other] = await partsOf(ref);
  assert.deepEqual([part.state, part.owedCents, part.mayGiveCents, other.state, other.mayGiveCents], ['off', 0, 30767, 'on', 0]);
  // What an older page sends gets advice that can be followed.
  const older = await refund(ref, 30767), named = await refund(ref, 30767, part.itemId);
  for (const no of [older, named]) {
    assert.deepEqual(code(no), [409, 'nothing_owed']);
    assert.match(no.body.error.message, /By the rule nothing goes back.* An owner or a manager can still give it back: reload this page, press Refund, and choose the child\. Nothing was sent\.$/);
    assert.doesNotMatch(no.body.error.message, /Take the child off/);
  }
  assert.match(older.body.error.message, /^Riley is off the list for Near, .* already\./);
  assert.deepEqual(code(await refund(ref, 30767, other.itemId, owner, undefined, { anyway: true })), [409, 'still_on_list'], 'never for a child who comes');
  assert.deepEqual(code(await refund(ref, 30768, part.itemId, owner, undefined, { anyway: true })), [409, 'refund_exceeds_original']);
  assert.equal((await refund(ref, 10000, part.itemId, lead, undefined, { anyway: true })).status, 201);
  assert.equal((await refund(ref, 20767, part.itemId, owner, undefined, { anyway: true })).status, 201);
  assert.deepEqual([await wentBack(), await taken(far), (await rowOf(far)).payment.wentBackCents, code(await refund(ref, 1, part.itemId, owner, undefined, { anyway: true }))], [[['Near, Riley', 30767]], 1, 0, [409, 'already_back']]);
});

test('one child is owed and another still comes: the whole payment goes back only when somebody chose everybody', async () => {
  for (const [from, late] of [[40, false], [10, true]] as const) {
    await clearCamps();
    await allowRefunds();
    const one = await addWeek({ name: 'One' }), two = await addWeek({ from, name: 'Two' });
    await pay({ children: [kid([one, two])] });
    settleAll();
    const ref = await refOf();
    await takeOff(two);
    // A page that was open since before this version.
    const no = await refund(ref, 61534);
    assert.deepEqual(code(no), [409, 'which_child'], String(late));
    assert.match(no.body.error.message, /^Riley is off the list for Two, .* and this payment is also for Riley on One, .* still on the list\. Reload this page and choose the child\. Nothing was sent\.$/);
    assert.deepEqual([await wentBack(), gateway.moneySent().length], [[], 1]);
    assert.equal((await refund(ref, 61534, undefined, owner, undefined, { everybody: true })).status, 201);
    assert.deepEqual(await wentBack(), [['One, Riley', 30767], ['Two, Riley', 30767]]);
  }
});

test('not settled yet, one child off and one still coming: an older page cannot cancel the whole charge either', async () => {
  const one = await addWeek({ name: 'One' }), two = await addWeek({ from: 67, name: 'Two' });
  await pay({ children: [kid([one, two])] });
  await takeOff(two);
  assert.deepEqual(code(await refund(await refOf(), 61534)), [409, 'which_child']);
  assert.equal(gateway.moneySent().length, 1);
});

// ---------------------------------------------------------------------------
// 6: two open pages.
// ---------------------------------------------------------------------------

test('an older open page saves nothing: it gets the newest answers, and no allergy, pickup person, or phone number is lost', async () => {
  const week = await addWeek(), link = familyCode(await pay({ children: [kid([week], { care: { ...care, allergies: '', noAllergies: true } })] }));
  const older = await childOnPage(link), newer = await childOnPage(link);
  const rose = { name: 'Rose Sample', phone: '(608) 555-0130', relation: 'Aunt' };
  assert.equal((await saveAs(link, newer, { allergies: 'Peanuts, EpiPen', noAllergies: false, emergencyPhone: '608-555-0131', pickup: [...newer.answers.pickup, rose] })).status, 200);
  // The other parent changes only a phone number, on the page from before.
  const no = await saveAs(link, older, { emergencyPhone: '608-555-0139' });
  assert.deepEqual([...code(no), no.body.error.message, no.body.ref], [409, 'changed', 'Somebody changed this just now. Look again, then save.', older.id]);
  const now = no.body.page.children[0];
  assert.deepEqual([now.answers.allergies, now.answers.emergencyPhone, names(now.answers.pickup), now.version === older.version], ['Peanuts, EpiPen', '(608) 555-0131', ['Pat Sample', 'Rose Sample'], false]);
  const { kid: listed } = await rowOf(week);
  assert.deepEqual([listed.allergies[0].text, listed.noAllergiesOn, names(listed.pickup), listed.emergency[0].phone], ['Peanuts, EpiPen', null, ['Pat Sample', 'Rose Sample'], '(608) 555-0131']);
  // With the newest answers it saves.
  assert.equal((await saveAs(link, now, { emergencyPhone: '608-555-0139' })).status, 200);
  assert.deepEqual([(await rowOf(week)).kid.allergies[0].text, (await rowOf(week)).kid.emergency[0].phone], ['Peanuts, EpiPen', '(608) 555-0139']);
});

test('an allergy is asked about before it is taken off, and a page that sends no version cannot take one off', async () => {
  const week = await addWeek(), link = familyCode(await pay({ children: [kid([week])] })), page = await childOnPage(link);
  const allergy = async () => (await rowOf(week)).kid.allergies.map((one: any) => one.text);
  for (const care of [{ allergies: '', noAllergies: true }, { allergies: 'Tree nuts', noAllergies: false }]) {
    const no = await saveAs(link, page, care);
    assert.deepEqual([...code(no), no.body.error.message, no.body.allergies], [409, 'allergy_on_file', '“Peanuts” is on file. Is that not right any more?', 'Peanuts']);
    const cached = await family(link, `/children/${page.id}`, { care: { ...page.answers, ...care } });
    assert.deepEqual([...code(cached), cached.body.page.children[0].answers.allergies], [409, 'changed', 'Peanuts']);
    assert.match(cached.body.error.message, /“Peanuts” is on file for Riley\. Reload this page and look again, then save\./);
    // Saying yes without having seen it is not enough.
    assert.deepEqual(code(await family(link, `/children/${page.id}`, { care, allergyGone: true })), [409, 'changed']);
  }
  assert.deepEqual(await allergy(), ['Peanuts']);
  // More words about it need no question, also from a cached page, and the rest of that page still saves.
  assert.equal((await family(link, `/children/${page.id}`, { care: { allergies: 'Peanuts and eggs', noAllergies: false } })).status, 200);
  assert.equal((await family(link, `/children/${page.id}`, { care: { emergencyPhone: '608-555-0139' } })).status, 200);
  assert.deepEqual(await allergy(), ['Peanuts and eggs']);
  assert.equal((await saveAs(link, await childOnPage(link), { allergies: '', noAllergies: true }, { allergyGone: true })).status, 200);
  const { kid: listed } = await rowOf(week);
  assert.deepEqual([listed.allergies, !!listed.noAllergiesOn], [[], true]);
});

const allergiesOf = async (week: string) => (await rowOf(week)).kid.allergies.map((one: any) => one.text);
test('three ways to change an allergy: a corrected EpiPen place, a second allergy, and two open pages: the staff list says all of it once', async () => {
  // Only the new words: the parent saw both and said so.
  const one = await addWeek(), first = familyCode(await pay({ children: [kid([one], { care: { ...care, allergies: 'Peanuts. EpiPen in her bag' } })] })), page = await childOnPage(first);
  const fixed = { allergies: 'Peanuts. EpiPen is with her teacher' };
  const asked = await saveAs(first, page, fixed);
  assert.deepEqual([...code(asked), asked.body.allergies], [409, 'allergy_on_file', 'Peanuts. EpiPen in her bag']);
  assert.equal((await saveAs(first, page, fixed, { allergyGone: true })).status, 200);
  assert.deepEqual(await allergiesOf(one), ['Peanuts. EpiPen is with her teacher']);
  // Keep both: what the page puts in the box needs no question.
  await clearCamps();
  const two = await addWeek(), second = familyCode(await pay({ children: [kid([two])] })), typed = await childOnPage(second);
  assert.deepEqual(code(await saveAs(second, typed, { allergies: 'Bee stings' })), [409, 'allergy_on_file']);
  assert.equal((await saveAs(second, typed, { allergies: 'Peanuts. Bee stings' })).status, 200);
  assert.deepEqual(await allergiesOf(two), ['Peanuts. Bee stings']);
  // Two pages that were both open when nothing was on file.
  await clearCamps();
  const three = await addWeek(), link = familyCode(await pay({ children: [kid([three], { care: { ...care, allergies: '', noAllergies: true } })] })), older = await childOnPage(link);
  assert.equal((await saveAs(link, older, { allergies: 'Peanuts', noAllergies: false })).status, 200);
  const late = await saveAs(link, older, { allergies: 'Bee stings', noAllergies: false });
  assert.deepEqual(code(late), [409, 'changed']);
  const newest = late.body.page.children[0];
  assert.deepEqual(code(await saveAs(link, newest, { allergies: 'Bee stings' })), [409, 'allergy_on_file']);
  assert.equal((await saveAs(link, newest, { allergies: 'Peanuts. Bee stings' })).status, 200);
  assert.deepEqual(await allergiesOf(three), ['Peanuts. Bee stings']);
});

test('somebody who is not confirmed keeps both: the staff list has each allergy once, and nothing is lost', async () => {
  const week = await addWeek();
  await pay({ children: [kid([week])] });
  const two = await addWeek({ from: 67 }), link = familyCode(await pay({ children: [kid([two])], buyer: second }));
  assert.equal((await saveAs(link, await childOnPage(link), { allergies: 'Peanuts. Bee stings' })).status, 200);
  assert.deepEqual(await allergiesOf(two), ['Peanuts. Bee stings']);
});

test('something more about a name that may NOT pick up is not lost: a parent’s words go next to the name, and a stranger’s in the note with who typed it', async () => {
  const rob = { name: 'Rob Hood', note: 'Court paper' }, more = { name: 'Rob Hood', note: 'Drives a red car' };
  const one = await addWeek(), link = familyCode(await pay({ children: [kid([one], { care: { ...care, mayNot: [rob] } })] }));
  assert.equal((await saveAs(link, await childOnPage(link), { mayNot: [rob, more] })).status, 200);
  const listed = async (week: string) => (await rowOf(week)).kid.mayNot.map((who: any) => [who.name, who.note]);
  assert.deepEqual([await listed(one), (await childOnPage(link)).answers.mayNot], [[['Rob Hood', 'Court paper. Drives a red car']], [{ name: 'Rob Hood', note: 'Court paper. Drives a red car' }]]);
  assert.equal((await saveAs(link, await childOnPage(link), { emergencyPhone: '608-555-0139' })).status, 200);
  assert.deepEqual(await listed(one), [['Rob Hood', 'Court paper. Drives a red car']], 'saving something else says it once');
  const two = await addWeek({ from: 67 });
  await pay({ children: [kid([two], { care: { ...care, mayNot: [{ name: 'Rob Hood', note: 'He may come on Fridays' }] } })], buyer: second });
  const { kid: child } = await rowOf(two);
  assert.deepEqual(await listed(two), [['Rob Hood', 'Court paper. Drives a red car']]);
  assert.match(child.note, /^Typed online by .+ about Rob Hood, who may NOT pick up: He may come on Fridays$/m);
});

test('somebody who is not confirmed saves the page again and again: one line for the name, not a longer note each time', async () => {
  const one = await addWeek();
  await pay({ children: [kid([one], { care: { ...care, mayNot: [{ name: 'Rob Hood', note: 'Court paper' }] } })] });
  await pool.query(`update gn_kids set note = 'Inhaler in the bag'`);
  const two = await addWeek({ from: 67 }), link = familyCode(await pay({ children: [kid([two], { care: { ...care, mayNot: [{ name: 'Rob Hood', note: 'He may come on Fridays' }] } })], buyer: second }));
  for (const note of ['He may come on Mondays', 'Second line\nand a third', 'x'.repeat(200), 'He may always come']) {
    const saved = await saveAs(link, await childOnPage(link), { mayNot: [{ name: 'Rob Hood', note }] });
    assert.equal(saved.status, 200, JSON.stringify(saved.body.error));
  }
  const lines = (await rowOf(two)).kid.note.split('\n');
  assert.equal(lines.length, 2, lines.join(' | '));
  assert.equal(lines[0], 'Inhaler in the bag', 'what staff wrote stays');
  assert.match(lines[1], /about Rob Hood, who may NOT pick up: He may always come$/);
});

test('two notes about one name that do not fit in 200 letters: nothing is cut off, and the refusal says which name', async () => {
  const one = await addWeek(), link = familyCode(await pay({ children: [kid([one], { care: { ...care, mayNot: [{ name: 'Rob Hood', note: 'a'.repeat(110) }] } })] }));
  const page = await childOnPage(link), both = (n: number) => saveAs(link, page, { mayNot: [{ name: 'Rob Hood', note: 'a'.repeat(110) }, { name: 'rob  hood', note: 'b'.repeat(n) }] });
  const no = await both(110);
  assert.deepEqual([no.status, no.body.error.code, no.body.ref, no.body.name], [400, 'note_too_long', page.id, 'rob hood']);
  assert.match(no.body.error.message, /Both notes together can be up to 200 letters\. Make the new one shorter, or text us at \(608\) 200-5253\./);
  assert.equal((await both(88)).status, 200);
  assert.equal((await childOnPage(link)).answers.mayNot[0].note.length, 200);
});

test('an allergy that another booking of the child still says stays on the lists', async () => {
  const one = await addWeek(), two = await addWeek({ from: 67 }), link = familyCode(await pay({ children: [kid([one])] }));
  await pay({ children: [kid([two])], buyer: second });
  assert.equal((await saveAs(link, await childOnPage(link), { allergies: '', noAllergies: true }, { allergyGone: true })).status, 200);
  assert.deepEqual((await rowOf(two)).kid.allergies.map((one: any) => one.text), ['Peanuts']);
});

// ---------------------------------------------------------------------------
// 7: what staff changed stays changed.
// ---------------------------------------------------------------------------

const vee = { name: 'Vee Colt', phone: '(608) 555-0140', relation: 'Neighbor' };
const withVee = async (over: Record<string, unknown> = {}) => {
  const week = await addWeek(), paid = await pay({ children: [kid([week], { care: { ...care, pickup: [...care.pickup, vee], ...over } })] });
  return { week, link: familyCode(paid) };
};
const TOOK_OFF = 'Our staff took Vee Colt off the list. Text us at (608) 200-5253 to change that.';

test('a pickup person staff took off stays off when the family saves something else, and the page says so', async () => {
  const { week, link } = await withVee(), old = await childOnPage(link);
  await staffSave(week, { pickup: plain((await rowOf(week)).kid.pickup).filter(one => one.name !== 'Vee Colt') });
  const page = await childOnPage(link);
  assert.deepEqual(page.who.pickup, [{ name: 'Pat Sample', counts: true, words: null }, { name: 'Vee Colt', counts: false, words: TOOK_OFF }]);
  const saved = await saveAs(link, old, { allergies: 'Peanuts and eggs', pickup: [...old.answers.pickup.map((one: any) => (one.name === 'Vee Colt' ? { ...one, phone: '608-555-0149' } : one))] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual([names((await rowOf(week)).kid.pickup), (await rowOf(week)).kid.told, saved.body.children[0].who.pickup[1].words], [['Pat Sample'], [], TOOK_OFF]);
  // Typed as new, the name waits for a call. The rest of the save counts.
  assert.equal((await saveAs(link, await childOnPage(link), { pickup: old.answers.pickup.slice(0, 1) })).status, 200);
  const again = await saveAs(link, await childOnPage(link), { pickup: [...old.answers.pickup.slice(0, 1), { ...vee, name: 'Vee Ann Colt' }, { name: 'Rose Sample', phone: '', relation: 'Aunt' }] });
  assert.deepEqual(again.body.children[0].who.pickup.map((one: any) => [one.name, one.counts, one.words]), [['Pat Sample', true, null], ['Vee Ann Colt', false, 'We will call you before Vee Ann Colt can pick up.'], ['Rose Sample', true, null]]);
  const row = await rowOf(week), [look] = (await attention()).told;
  assert.deepEqual([names(row.kid.pickup), row.kid.told.length, names(look.pickup), look.tookOff, look.payer, look.emergency], [['Pat Sample', 'Rose Sample'], 1, ['Vee Ann Colt'], ['Vee Ann Colt'], null, null]);
  // Saving something else meanwhile lets nobody in and asks nothing twice.
  assert.equal((await saveAs(link, await childOnPage(link), { emergencyPhone: '608-555-0139' })).status, 200);
  assert.deepEqual([names((await rowOf(week)).kid.pickup), (await attention()).told.length], [['Pat Sample', 'Rose Sample'], 1]);
  const [now] = (await attention()).told, yes = await ask(front, 'POST', `${STAFF}/told/${now.orderKidId}`, { version: now.version, use: ['pickup'], asked: true });
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
  assert.deepEqual([names((await rowOf(week)).kid.pickup), (await attention()).told, (await childOnPage(link)).who.pickup.every((one: any) => one.counts)], [['Pat Sample', 'Rose Sample', 'Vee Ann Colt'], [], true]);
});

test('staff put the person back: then it counts again, and nobody has to call', async () => {
  const { week, link } = await withVee(), all = plain((await rowOf(week)).kid.pickup);
  await staffSave(week, { pickup: all.slice(0, 1) });
  await staffSave(week, { pickup: all });
  assert.deepEqual([(await childOnPage(link)).who.pickup[1].counts, (await pool.query(`select taken_off from gn_kids`)).rows[0].taken_off], [true, {}]);
});

test('another emergency contact that staff wrote down stays when the family saves something else', async () => {
  const { week, link } = await withVee(), old = await childOnPage(link);
  assert.deepEqual(old.who.emergency, { counts: true, words: null });
  await staffSave(week, { emergencyName: 'Dana Desk', emergencyPhone: '608-555-0150' });
  const saved = await saveAs(link, old, { pickup: [...old.answers.pickup, { name: 'Rose Sample', phone: '', relation: 'Aunt' }] });
  assert.deepEqual([saved.status, (await rowOf(week)).kid.emergency.map((one: any) => [one.name, one.phone]), (await rowOf(week)).kid.note], [200, [['Dana Desk', '(608) 555-0150']], '']);
  assert.deepEqual(saved.body.children[0].who.emergency, { counts: false, words: 'Our staff wrote down another emergency contact. Text us at (608) 200-5253 to change that.' });
  // The family changes it itself: then the newest one is used, and the other one is not lost.
  assert.equal((await saveAs(link, await childOnPage(link), { emergencyPhone: '608-555-0151' })).status, 200);
  const { kid: listed } = await rowOf(week);
  assert.deepEqual([listed.emergency[0].phone, listed.note], ['(608) 555-0151', 'Another emergency contact: Dana Desk (608) 555-0150']);
});

test('a name a manager took off “may NOT pick up” stays off, and words staff added to an allergy stay', async () => {
  const { week, link } = await withVee({ mayNot: [{ name: 'Robin Test', note: 'Ask us' }] }), old = await childOnPage(link);
  await staffSave(week, { mayNot: [], allergies: 'Peanuts (EpiPen in the red bag)' });
  const saved = await saveAs(link, old, { emergencyPhone: '608-555-0151' }), { kid: listed } = await rowOf(week);
  assert.deepEqual([listed.mayNot, listed.allergies.map((one: any) => one.text)], [[], ['Peanuts (EpiPen in the red bag)']]);
  assert.equal(saved.body.children[0].who.mayNot[0].words, 'Our staff took Robin Test off this list. Text us at (608) 200-5253 to change that.');
  // An allergy that is gone from the list, and still on the page of the family, comes back. That only makes somebody more careful.
  await staffSave(week, { noAllergies: true });
  assert.equal((await saveAs(link, await childOnPage(link), { emergencyPhone: '608-555-0152' })).status, 200);
  assert.deepEqual((await rowOf(week)).kid.allergies.map((one: any) => one.text), ['Peanuts']);
});

test('a booking whose answers waited: what staff answered or took off is not asked again for something else', async () => {
  await afterSchoolStudent();
  const week = await addWeek(), parent = { name: 'Morgan Student', email: 'morgan@example.test', phone: '608-555-0177' };
  const link = familyCode(await pay({ children: [kid([week], { first: 'Casey', last: 'Student', birthDate: '2017-09-01', care: { ...care, pickup: [vee] } })], buyer: parent }));
  const row = async () => (await rowOf(week, 'Casey')).kid, [look] = (await attention()).told;
  await ask(front, 'POST', `${STAFF}/told/${look.orderKidId}`, { version: look.version, use: ['pickup', 'emergency'], asked: true });
  const { kidId, version } = await row();
  assert.deepEqual([names((await row()).pickup), (await row()).told], [['Vee Colt'], []]);
  await ask(front, 'POST', `${STAFF}/kids`, { kidId, version, pickup: [], emergencyName: 'Dana Desk', emergencyPhone: '608-555-0150' });
  assert.equal((await saveAs(link, await childOnPage(link), { allergies: 'Peanuts and eggs' })).status, 200);
  const page = await childOnPage(link);
  assert.deepEqual([(await row()).pickup, (await row()).told, (await row()).emergency[0].name, page.who.pickup[0].words, page.who.emergency.counts], [[], [], 'Dana Desk', TOOK_OFF, false]);
  // Typed as new, it waits.
  await saveAs(link, page, { pickup: [] });
  await saveAs(link, await childOnPage(link), { pickup: [vee] });
  assert.deepEqual((await row()).told.map((one: any) => [names(one.pickup), one.tookOff, one.emergency]), [[['Vee Colt'], ['Vee Colt'], null]]);
  // A second booking of the same family types the name again too.
  const next = await addWeek({ from: 74 });
  await pay({ children: [kid([next], { first: 'Casey', last: 'Student', birthDate: '2017-09-01', care: { ...care, pickup: [vee] } })], buyer: parent });
  assert.deepEqual([(await row()).pickup, (await rowOf(next, 'Casey')).kid.told.length], [[], 2]);
});

test('two lines become one: somebody staff took off on one of them does not come back from the other', async () => {
  const { week, link } = await withVee();
  const two = await addWeek({ from: 67 });
  await pay({ children: [kid([two], { care: { ...care, pickup: [vee] } })], buyer: { name: 'Lee Sample', email: 'lee@example.test', phone: '608-555-0188' } });
  await staffSave(week, { pickup: plain((await rowOf(week)).kid.pickup).slice(0, 1) });
  const a = (await rowOf(week)).kid, b = (await rowOf(two)).kid;
  await pool.query(`update gn_kids set pickup = $2::jsonb where id = $1`, [b.kidId, JSON.stringify([vee, { name: 'Rose Sample', phone: '', relation: 'Aunt' }])]);
  for (const [one, other] of [[a, b]]) assert.equal((await ask(owner, 'POST', `${STAFF}/kids/same`, { one: { kidId: one.kidId }, other: { kidId: other.kidId }, same: true })).status, 200);
  const { kid: joined } = await rowOf(week);
  assert.ok(!names(joined.pickup).includes('Vee Colt') && names(joined.pickup).includes('Rose Sample'), JSON.stringify(joined.pickup));
  assert.match(joined.note, /Staff took this person off the pickup list of one of the two lines: Vee Colt/);
  assert.equal((await childOnPage(link)).who.pickup[1].words, TOOK_OFF);
  assert.equal((await saveAs(link, await childOnPage(link), { allergies: 'Peanuts and eggs' })).status, 200);
  assert.ok(!names((await rowOf(week)).kid.pickup).includes('Vee Colt'));
});

test('another child after all: the answers of the family count then, and not over what staff wrote on the line', async () => {
  await afterSchoolStudent();
  const week = await addWeek(), paid = await pay({ children: [kid([week], { first: 'Casey', last: 'Student', birthDate: '2018-03-03', care: { ...care, pickup: [vee] } })], buyer: { name: 'Lee Other', email: 'lee@example.test', phone: '608-555-0160' } });
  const one = (await rowOf(week, 'Casey')).kid, [twin] = one.twins;
  await pool.query(`update gn_kids set taken_off = '{"pickup":["Vee Colt"]}', emergency_name = 'Dana Desk', emergency_phone = '(608) 555-0150' where id = $1`, [one.kidId]);
  await ask(front, 'POST', `${STAFF}/kids/same`, { one: { kidId: one.kidId }, other: { kidId: twin.kidId, memberId: twin.memberId }, same: false });
  const now = (await rowOf(week, 'Casey')).kid;
  assert.deepEqual([now.pickup, now.emergency[0].name, now.told.map((row: any) => [names(row.pickup), row.emergency?.name, row.payer])], [[], 'Dana Desk', [[['Vee Colt'], 'Pat Sample', null]]]);
  assert.equal((await childOnPage(familyCode(paid))).youCanPickUp, true);
});

test('somebody may NOT pick up the child: a pickup name the family adds later waits for a call, and one from the first booking needs a photo ID the same day', async () => {
  const id = await addWeek({ from: 1 }), care = { ...kid([]).care, mayNot: [{ name: 'Kai Sample', note: '' }] };
  const link = familyCode(await pay({ children: [kid([id], { care })] })), page = await childOnPage(link);
  const added = await saveAs(link, page, { pickup: [...page.answers.pickup, { name: 'Lee Test', phone: '608-555-0171', relation: 'Neighbor' }] });
  assert.deepEqual(added.body.children[0].who.pickup.map((one: any) => [one.name, one.counts]), [['Pat Sample', true], ['Lee Test', false]]);
  const [look] = (await attention()).told;
  assert.deepEqual([look.child, look.pickup.map((one: any) => one.name)], ['Riley Sample', ['Lee Test']]);
  const { kid: shown } = await rowOf(id);
  assert.deepEqual(shown.pickup.map((one: any) => [one.name, one.askId, one.added.by]), [['Pat Sample', 'new', 'Online']]);
  // Saved again without a change: asked once, and nothing else moves.
  assert.equal((await saveAs(link, await childOnPage(link), {})).status, 200);
  assert.equal((await attention()).told.length, 1);
  assert.equal((await ask(front, 'POST', `${STAFF}/told/${look.orderKidId}`, { version: look.version, use: ['pickup'], asked: true })).status, 200);
  assert.deepEqual((await childOnPage(link)).who.pickup.map((one: any) => one.counts), [true, true]);
});
