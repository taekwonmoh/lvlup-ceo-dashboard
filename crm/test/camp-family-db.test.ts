/** The private page of a family: what it shows, what it can change, and what it never says. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { gateway, pool } from './money-desk.ts';
import {
  addWeek, afterSchoolStudent, ask, attention, buyer, clearCamps, closeCamps, code, family, familyCode, front, kid, openCamps, owner, pay, roster, spots, STAFF, taken,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_family'));
after(closeCamps);
beforeEach(clearCamps);

const WAIVER = 'These are the words of an invented waiver. '.repeat(8);
const saveWaiver = (locationId = 'goninjaW', waiverText: string | null = WAIVER) => ask(owner, 'PUT', `${STAFF}/booking`, { locationId, waiverText });

test('the page has the booking, what the family said, and the refund rule for each date', async () => {
  const [far, near] = [await addWeek({ name: 'Summer Camp Week 1' }), await addWeek({ from: 13, name: 'Summer Camp Week 2' })];
  const link = familyCode(await pay({ children: [kid([near, far])] }));
  assert.match(link, /^[0-9a-f]{64}$/);
  const { status, body } = await family(link);
  assert.equal(status, 200);
  const [riley] = body.children;
  assert.deepEqual([riley.first, riley.last, riley.answers.allergies, riley.missing, riley.waiver], ['Riley', 'Sample', 'Peanuts', [], 'at_desk']);
  assert.deepEqual(riley.places.map((place: any) => [place.refund.daysAhead, place.refund.all, place.canAskToMove]), [[13, false, true], [60, true, true]]);
  assert.match(riley.places[0].refund.words, /less than 14 days, so there is no refund\. The family can move to another date\./);
  assert.ok(!/LVLUP|hold|belt|transactionId|member/i.test(JSON.stringify(body)));
  for (const wrong of ['0'.repeat(64), link.slice(1), link.toUpperCase(), 'x']) assert.deepEqual(code(await family(wrong)), [404, 'not_found']);
});

test('14 days before the first day everything goes back, and 13 days before nothing does', async () => {
  for (const [from, cents] of [[15, 30767], [14, 30767], [13, 0], [1, 0]]) {
    await clearCamps();
    const id = await addWeek({ from });
    await pay({ children: [kid([id])] });
    const row = (await roster(id)).kids[0];
    assert.deepEqual([row.payment.refund.daysAhead, row.payment.refund.cents], [from, cents]);
    const off = await ask(front, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Family called' });
    assert.deepEqual([off.status, off.body.refund.cents, (await attention()).refundsOwed.length], [200, cents, cents ? 1 : 0], `${from}`);
    assert.equal(gateway.moneySent().length, 1);
  }
});

test('answers can be corrected, and what staff or another family wrote is never taken away or shown', async () => {
  const id = await addWeek(), link = familyCode(await pay({ children: [kid([id])] })), child = (await family(link)).body.children[0].id;
  const [spot] = await spots();
  await pool.query(`update gn_kids set allergies = 'Peanuts. Bee stings', may_not = '[{"name":"Terry Test","note":"Court order"}]', pickup = pickup || '[{"name":"Alex Desk","phone":"(608) 555-0170","relation":"Aunt"}]' where id = $1`, [spot.kid_id]);
  const save = async (care: unknown) => family(link, `/children/${child}`, { care, version: (await family(link)).body.children[0].version, allergyGone: true });
  const changed = await save({ allergies: 'Tree nuts', pickup: [{ name: 'Lee Test', phone: '608-555-0171', relation: 'Neighbor' }], mayNot: [{ name: 'Robin Test', note: 'Ask us' }] });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const row = async () => (await pool.query(`select * from gn_kids where id = $1`, [spot.kid_id])).rows[0];
  const saved = await row();
  assert.equal(saved.allergies, 'Bee stings. Tree nuts');
  assert.deepEqual(saved.pickup.map((one: any) => one.name), ['Alex Desk'], 'somebody may NOT pick up this child, so a name that is added later waits for a call');
  assert.deepEqual(changed.body.children[0].who.pickup, [{ name: 'Lee Test', counts: false, words: 'We will call you before Lee Test can pick up.' }]);
  assert.deepEqual(saved.may_not.map((one: any) => one.name), ['Terry Test', 'Robin Test']);
  assert.ok(!/Bee|Terry|Alex/.test(JSON.stringify(changed.body)), 'the page says only what this family said');

  // "No allergies" from a family never hides what somebody else wrote.
  assert.equal((await save({ allergies: '', noAllergies: true })).status, 200);
  assert.deepEqual([(await row()).allergies, (await row()).no_allergies_on], ['Bee stings', null]);
  assert.deepEqual(code(await save({ allergies: '', noAllergies: false })), [400, 'allergies_needed']);
  assert.deepEqual(code(await save({ emergencyPhone: '' })), [400, 'emergency_needed']);
  // The code of the answers can be all digits by chance. That is no card number.
  const digits = '4111' + '1111'.repeat(3);
  assert.deepEqual(code(await family(link, `/children/${child}`, { care: { allergies: 'Tree nuts' }, version: digits })), [409, 'changed']);
  assert.deepEqual(code(await save({ allergies: digits })), [400, 'card_not_allowed']);
  // A name on "may NOT pick up" is only taken off by staff.
  const left = await save({ mayNot: [] });
  assert.deepEqual([left.body.children[0].answers.mayNot.length, (await row()).may_not.length], [1, 2]);
  assert.deepEqual(code(await save({ pickup: [{ name: 'robin test' }] })), [400, 'bad_people']);
  assert.deepEqual(code(await family(link, `/children/00000000-0000-4000-8000-000000000000`, { care: {} })), [404, 'not_found']);
});

test('a child of After School keeps the student’s allergies, and the page never shows them', async () => {
  const student = await afterSchoolStudent();
  await pool.query(`update members set medical_notes = 'Asthma' where id = $1`, [student]);
  const id = await addWeek({ kind: 'no_school_day', from: 30 });
  const paid = await pay({ children: [kid([id], { first: 'Casey', last: 'Student', birthDate: '2017-09-01', care: { ...kid([]).care, allergies: '', noAllergies: true } })], buyer: { ...buyer, email: 'morgan@example.test' } });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  const { kid: shown } = (await roster(id)).kids[0];
  assert.deepEqual([shown.allergies.map((one: any) => one.text), shown.noAllergiesOn], [['Asthma'], null]);
  assert.ok(!JSON.stringify((await family(familyCode(paid))).body).includes('Asthma'));
  assert.deepEqual([shown.pickup, shown.told[0].pickup.map((one: any) => [one.name, one.relation])], [[], [['Pat Sample', 'Grandparent']]], 'not on the pickup list until a parent on file was asked');
});

test('a waiver is signed for every child, only in the words that are there now, and is needed once', async () => {
  const id = await addWeek();
  const before = familyCode(await pay({ children: [kid([id]), kid([id], { ref: 'b', first: 'Avery' })] }));
  assert.deepEqual(code(await family(before, '/waiver', { signerName: 'Jordan Sample', agreed: true, version: 'x' })), [409, 'no_waiver']);
  assert.equal((await saveWaiver()).status, 200);
  const page = (await family(before)).body;
  assert.deepEqual([page.children.map((child: any) => child.waiver), page.children[0].missing, page.waiver.text], [['needed', 'needed'], ['waiver'], WAIVER.trim()]);
  assert.deepEqual(code(await family(before, '/waiver', { signerName: 'Jordan Sample', agreed: false, version: page.waiver.version })), [400, 'must_sign']);
  const old = await family(before, '/waiver', { signerName: 'Jordan Sample', agreed: true, version: 'older' });
  assert.deepEqual([...code(old), old.body.waiver.version], [409, 'waiver_changed', page.waiver.version]);
  const signed = await family(before, '/waiver', { signerName: 'Jordan Sample', agreed: true, version: page.waiver.version });
  assert.deepEqual([signed.status, signed.body.children.map((child: any) => [child.waiver.signer, child.missing])], [200, [['Jordan Sample', []], ['Jordan Sample', []]]]);
  assert.ok((await roster(id)).kids.every((row: any) => row.kid.waiver.on && /Signed online by Jordan Sample/.test(row.kid.waiver.note)));

  const two = await addWeek({ from: 67 });
  const withPay = await pay({ children: [kid([two], { first: 'Quinn' })], waiver: { version: page.waiver.version, signerName: 'Jordan Sample', agreed: true } });
  assert.equal((await family(familyCode(withPay))).body.children[0].waiver.signer, 'Jordan Sample');
  assert.ok((await pool.query(`select 1 from gn_order_kids where waiver_text_hash is not null`)).rowCount === 3);
  // The words changed while the family was typing: nothing is charged.
  await saveWaiver('goninjaW', WAIVER + ' And one more line.');
  const stale = await pay({ children: [kid([two], { first: 'Parker' })], waiver: { version: page.waiver.version, signerName: 'Jordan Sample', agreed: true } });
  assert.deepEqual([...code(stale), gateway.moneySent().length], [409, 'waiver_changed', 2]);
});

test('asking to move changes nothing by itself: staff see it, move the child, and the question is closed', async () => {
  const [one, two, night] = [await addWeek({ name: 'Summer Camp Week 1' }), await addWeek({ from: 67, name: 'Summer Camp Week 2', spots: 1 }), await addWeek({ kind: 'parent_night_out' })];
  await addWeek({ from: 74, spots: 0 });
  const link = familyCode(await pay({ children: [kid([one])] })), page = (await family(link)).body, { itemId } = page.children[0].places[0];
  assert.deepEqual(page.moveTo.map((date: any) => date.sessionId).sort(), [one, two].sort(), 'the same program, with a spot');
  assert.deepEqual(code(await family(link, '/move', { itemId, sessionId: night })), [409, 'not_open']);
  assert.deepEqual(code(await family(link, '/move', { itemId })), [400, 'no_places']);
  const asked = await family(link, '/move', { itemId, sessionId: two, note: 'We are away that week' });
  assert.deepEqual([asked.status, asked.body.children[0].places[0].asked.sessionId, await taken(one), await taken(two)], [200, two, 1, 0]);
  const [move] = (await attention(front)).movesAsked;
  assert.deepEqual([move.child, move.to.sessionId, move.note, move.buyerPhone], ['Riley Sample', two, 'We are away that week', '(608) 555-0123']);
  const done = await ask(front, 'POST', `${STAFF}/spots/${move.spotId}/move`, { version: move.version, sessionId: two, note: 'Called' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.difference, done.body.session.taken, done.body.from.taken, (await attention()).movesAsked], [null, 1, 0, []]);
  const after = (await family(link)).body.children[0].places;
  assert.deepEqual([after.length, after[0].sessionId, after[0].status, after[0].asked], [1, two, 'on', null]);
  assert.equal(gateway.moneySent().length, 1);

  await family(link, '/move', { itemId, sessionId: null, note: 'Any other week?' });
  assert.equal((await ask(front, 'POST', `${STAFF}/moves/${itemId}/done`, { note: 'They stay' })).body.attention.movesAsked.length, 0);
});

test('a child who was moved late has no refund later, and one who was moved in time does', async () => {
  const [near, far, later] = [await addWeek({ from: 10 }), await addWeek({ from: 40 }), await addWeek({ from: 80 })];
  const link = familyCode(await pay({ children: [kid([near])] }));
  const move = async (from: string, to: string) => { const row = (await roster(from)).kids[0]; return ask(front, 'POST', `${STAFF}/spots/${row.spotId}/move`, { version: row.version, sessionId: to }); };
  const moved = await move(near, far);
  assert.deepEqual([moved.body.row.payment.refund.cents, moved.body.row.payment.refund.daysAhead], [0, 40]);
  assert.match(moved.body.row.payment.refund.words, /moved here less than 14 days before/);
  assert.equal((await family(link)).body.children[0].places[0].refund.all, false);
  assert.equal((await move(far, later)).body.row.payment.refund.cents, 0, 'also after one more move');
  // When we cancel, a manager can still give everything back. The desk cannot.
  const row = (await roster(later)).kids[0], off = { version: row.version, reason: 'We canceled this week', giveBack: 'all' };
  assert.deepEqual(code(await ask(front, 'POST', `${STAFF}/spots/${row.spotId}/remove`, off)), [403, 'forbidden']);
  assert.equal((await ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/remove`, off)).body.refund.cents, 30767);
  assert.deepEqual((await family(link)).body.children[0].places[0].status, 'off');
});
