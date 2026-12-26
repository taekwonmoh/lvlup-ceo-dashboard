/** One child with two lines: nothing on one is missed on the other, and staff put them together. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { addDate, addStudent, ask, both, clearGn, closeGn, coach, code, day, front, history, lead, newKey, openGn, pool, putKid, TODAY, verona } from './gn-desk.ts';

before(() => openGn('crm_gn_same_kid'));
after(closeGn);
beforeEach(clearGn);

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const roster = async (id: string, who = front) => (await ask(who, 'GET', `sessions/${id}`)).body;
const school = async (who = front) => (await ask(who, 'GET', 'after-school')).body.kids;
const avery = { first_name: 'Avery', last_name: 'Sample' };

/** Avery is on a camp list with an allergy, and is an After School student with somebody who may not pick up. */
async function twoLines() {
  const camp = await addDate({ on: [TODAY] });
  const typed = await putKid(camp, { ...avery, allergies: 'Peanuts', parent_phone: '(555) 010-0177', may_not: JSON.stringify([{ name: 'Pat Example', note: 'Court paper' }]) });
  const { memberId } = await addStudent({ first: 'Avery', medical: 'Asthma' });
  const here = await ask(front, 'POST', 'visits', { program: 'after_school', memberId });
  assert.equal(here.status, 201, JSON.stringify(here.body));
  return { camp, ...typed, memberId, visit: here.body.visit.id, studentKid: here.body.kidId };
}

test('each line shows the allergy and the "may NOT pick up" of the other one, and that person is stopped', async () => {
  const { camp, visit, memberId, kidId } = await twoLines();
  const [student] = await school();
  assert.deepEqual([student.allergies.map((item: any) => item.text), student.twins.length], [['Asthma'], 1]);
  assert.deepEqual([student.twins[0].kidId, student.twins[0].allergies, student.twins[0].mayNot], [kidId, ['Peanuts'], [{ name: 'Pat Example', note: 'Court paper' }]]);
  const { kid } = (await roster(camp)).kids[0];
  assert.deepEqual([kid.twins[0].memberId, kid.twins[0].allergies], [memberId, ['Asthma']]);
  // Nobody has said it is one child, and it still counts.
  assert.deepEqual(code(await ask(front, 'POST', `visits/${visit}/left`, { name: 'Pat Example', parentSaidYes: true })), [409, 'may_not_pick_up']);
  // A student who has no line of ours yet is found too.
  const other = await addDate({ on: [day(2)] });
  await putKid(other, { first_name: 'Blake', last_name: 'Test', allergies: 'Milk' });
  await addStudent({ first: 'Blake', last: 'Test' });
  assert.deepEqual((await school()).find((row: any) => row.first === 'Blake').twins[0].allergies, ['Milk']);
  assert.equal((await roster(other)).kids[0].kid.twins[0].kidId, null);
});

test('put together: every fact stays, both lists show one child, and the old line is closed', async () => {
  const { camp, kidId, memberId, studentKid } = await twoLines();
  // Also on a second date, once under each line, one of them paid.
  const night = await addDate({ on: [day(5)], kind: 'parent_night_out' });
  await pool.query(`insert into gn_spots (session_id, kid_id, paid_how, paid_cents) values ($1, $2, 'gymdesk', 3500), ($1, $3, 'not_paid', null)`, [night, kidId, studentKid]);
  await ask(front, 'POST', 'visits', { program: 'session', spotId: (await one(`select id from gn_spots where session_id = $1`, [camp])).id });
  assert.deepEqual(code(await ask(coach, 'POST', 'kids/same', { one: { kidId }, other: { memberId }, same: true })), [403, 'forbidden']);
  assert.deepEqual(code(await ask(verona, 'POST', 'kids/same', { one: { kidId }, other: { memberId }, same: true })), [404, 'not_found']);

  const both = await Promise.all([front, front].map(who => ask(who, 'POST', 'kids/same', { one: { kidId }, other: { memberId }, same: true })));
  assert.deepEqual(both.map(row => row.status), [200, 200], JSON.stringify(both.map(row => row.body)));
  const { kid } = both[0].body;
  assert.deepEqual([kid.kidId, kid.memberId, kid.allergies.map((item: any) => item.text), kid.mayNot[0].name, kid.twins], [studentKid, memberId, ['Asthma', 'Peanuts'], 'Pat Example', []]);
  // The phone the desk typed is not on the student's page, so it is kept in the note.
  assert.match(kid.note, /Another parent phone: Jordan Sample \(555\) 010-0177/);
  const camped = await roster(camp), evening = await roster(night);
  assert.deepEqual([camped.kids[0].kid.kidId, camped.kids[0].kid.visit.leftAt, camped.session.here], [studentKid, null, { in: 1, pickedUp: 0 }]);
  assert.deepEqual([evening.session.taken, evening.kids[0].paid.how, evening.kids[0].paid.cents, evening.off[0].reason], [1, 'gymdesk', 3500, 'The same child was on this list twice.']);
  assert.equal((await school()).length, 1);
  assert.deepEqual((await ask(front, 'GET', 'kids?q=avery')).body.kids.length, 1);
  assert.equal((await one(`select joined_to from gn_kids where id = $1`, [kidId])).joined_to, studentKid);
  assert.equal((await history('gn_kid')).filter(line => line.action === 'gn_kids_joined').length, 1);

  // A page from before still names the closed line. It is told, and nothing is written there.
  const stale = await ask(front, 'POST', 'kids', { kidId, version: 'old', grade: '2nd' });
  assert.deepEqual([...code(stale), stale.body.kid.kidId], [409, 'changed', studentKid]);
  assert.equal((await ask(front, 'POST', 'kids', { kidId, version: stale.body.kid.version, grade: '2nd' })).body.kid.grade, '2nd');
});

test('checked in under both lines on one day is one visit, and who picked the child up is kept', async () => {
  const camp = await addDate({ on: [TODAY] });
  const [a, b] = [await putKid(camp, avery), await putKid(camp, avery)];
  await ask(front, 'POST', 'visits', { program: 'session', spotId: a.spotId });
  const second = (await ask(front, 'POST', 'visits', { program: 'session', spotId: b.spotId })).body.visit.id;
  await ask(front, 'POST', `visits/${second}/left`, { name: 'Jordan Sample' });
  assert.equal((await ask(front, 'POST', 'kids/same', { one: { kidId: a.kidId }, other: { kidId: b.kidId }, same: true })).status, 200);
  const list = await roster(camp);
  assert.deepEqual([list.kids.length, list.kids[0].kid.visit.pickedUpBy, list.session.here], [1, 'Jordan Sample', { in: 0, pickedUp: 1 }]);
  assert.equal((await pool.query(`select 1 from gn_visits`)).rowCount, 2);
});

test('"No, two children" stops the question on both, and two students are never put together', async () => {
  const { camp, kidId, memberId } = await twoLines();
  assert.equal((await ask(front, 'POST', 'kids/same', { one: { memberId }, other: { kidId }, same: false })).status, 200);
  assert.deepEqual([(await school())[0].twins, (await roster(camp)).kids[0].kid.twins], [[], []]);
  const twin = await addStudent({ first: 'Avery', plan: null });
  assert.deepEqual(code(await ask(front, 'POST', 'kids/same', { one: { memberId }, other: { memberId: twin.memberId }, same: true })), [400, 'both_students']);
  const other = await putKid(camp, { first_name: 'Casey' });
  assert.deepEqual(code(await ask(front, 'POST', 'kids/same', { one: { kidId }, other: { kidId: other.kidId }, same: true })), [409, 'not_one_name']);
  assert.deepEqual(code(await ask(front, 'POST', 'kids/same', { one: { kidId }, other: { kidId: other.kidId } })), [400, 'bad_answer']);
});

test('the same child is not put on one list twice without a question', async () => {
  const camp = await addDate({ on: [day(3)] });
  const { kidId } = await putKid(camp, avery);
  const { memberId } = await addStudent({ first: 'Avery' });
  const asked = await ask(front, 'POST', `sessions/${camp}/kids`, { key: newKey(), memberId });
  assert.deepEqual([...code(asked), asked.body.kids[0].kidId, asked.body.error.message], [409, 'same_on_list', kidId, 'Avery Sample is already on this list. Is it the same child?']);
  assert.equal((await one(`select count(*)::int as n from gn_kids`)).n, 1);
  const made = await ask(front, 'POST', `sessions/${camp}/kids`, { key: newKey(), memberId, sameChildOk: true });
  assert.deepEqual([made.status, made.body.row.kid.twins, made.body.session.taken], [201, [], 2]);
  // A new child typed by hand as another child of the same parent is not asked about again.
  const typed = { first: 'Avery', last: 'Sample', age: 5, parentName: 'Jordan Sample', parentPhone: '5550100101' };
  assert.deepEqual(code(await ask(front, 'POST', `sessions/${camp}/kids`, { key: newKey(), new: typed })), [409, 'same_child']);
  assert.deepEqual((await ask(front, 'POST', `sessions/${camp}/kids`, { key: newKey(), new: typed, sameChildOk: true })).body.row.kid.twins, []);
});

test('an After School child who is a student of another school can be written down before the first check-in', async () => {
  const kid = await addStudent({ first: 'Avery', locationId: 'waunakee', plan: null });
  const { membershipId } = await addStudent({ first: 'Blake' });
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membershipId, kid.memberId]);
  assert.equal((await school()).length, 2);
  const saved = await ask(front, 'POST', 'kids', { memberId: kid.memberId, version: null, allergies: 'Milk' });
  assert.deepEqual([saved.status, saved.body.kid?.allergies[0].text], [200, 'Milk'], JSON.stringify(saved.body));
  const stranger = await addStudent({ first: 'Casey', locationId: 'waunakee', plan: null });
  assert.deepEqual(code(await ask(front, 'POST', 'kids', { memberId: stranger.memberId, version: null, allergies: 'Milk' })), [404, 'not_found']);
});

test('Find: After School, camps, nights, and birthdays, by child, parent, or phone, and only at my locations', async () => {
  await twoLines();
  const veronaCamp = await addDate({ on: [day(4)], locationId: 'goninjaV', kind: 'summer_week', name: 'Week 1' });
  await putKid(veronaCamp, { ...avery, location_id: 'goninjaV', last_name: 'Verona', parent_name: 'Kim Test', parent_phone: '(555) 010-0199' });
  await putKid(await addDate({ on: [day(-4)] }), { ...avery, last_name: 'Past' });
  const slot = (await one(`insert into party_slots (location_id, starts_at, ends_at, status) values ('goninjaW', now() + interval '3 days', now() + interval '3 days 2 hours', 'closed') returning id`)).id;
  await pool.query(`insert into party_bookings (slot_id, location_id, host_name, host_email, host_phone, child_name, child_age, guest_count, access_key_hash, status) values ($1, 'goninjaW', 'Lee Testfield', 'lee@example.test', '(555) 010-0155', 'Averil Testfield', '7', 10, 'invented', 'booked')`, [slot]);
  const find = async (q: string, who = front) => (await ask(who, 'GET', `find?q=${encodeURIComponent(q)}`)).body.found;
  const where = (rows: any[]) => rows.map(row => `${row.where} ${row.first} ${row.last}`);
  assert.deepEqual(where(await find('aver')), ['after_school Avery Sample', 'session Avery Sample', 'party Averil Testfield']);
  assert.deepEqual(where(await find('avery', both)), ['after_school Avery Sample', 'session Avery Sample', 'session Avery Verona']);
  assert.deepEqual(where(await find('kim', both)), ['session Avery Verona']);
  assert.deepEqual(where(await find('testf')), ['party Averil Testfield']);
  assert.deepEqual(where(await find('555 010 0155')), ['party Averil Testfield']);
  assert.deepEqual(where(await find('Avery', verona)), ['session Avery Verona']);
  assert.equal(JSON.stringify(await find('0155')).includes('010'), false);
  for (const q of ['a', '', '%', '55']) assert.deepEqual(await find(q), [], q);
  assert.equal((await find('avery', coach)).length, 2);
});

test('the name and the times of a date can be changed, and two people at once do not lose a change', async () => {
  const id = await addDate({ on: [day(3), day(4)] });
  await pool.query(`update gn_session_days set start_time = null, end_time = null where session_id = $1`, [id]);
  const was = { name: 'No School Day Camp', days: (await roster(id)).session.days };
  const send = (body: Record<string, unknown>, who = lead) => ask(who, 'PATCH', `sessions/${id}`, { was, ...body });
  assert.deepEqual([(await roster(id)).may.editDate, (await roster(id, lead)).may.editDate], [false, true]);
  assert.deepEqual(code(await send({ name: 'Fun Day', start: '08:00', end: '16:00' }, front)), [403, 'forbidden']);
  for (const bad of [{ name: '' }, { name: 'A', start: '25:00' }, { name: 'A', end: '16:00' }, { name: 'A', start: '16:00', end: '08:00' }]) assert.equal((await send(bad)).status, 400, JSON.stringify(bad));
  const saved = await send({ name: 'Fun Day', start: '08:00', end: '16:00' });
  assert.deepEqual([saved.status, saved.body.session?.name, saved.body.session?.days], [200, 'Fun Day', [{ on: day(3), start: '08:00', end: '16:00' }, { on: day(4), start: '08:00', end: '16:00' }]], JSON.stringify(saved.body));
  const late = await send({ name: 'Snow Day', start: null, end: null });
  assert.deepEqual([...code(late), late.body.session.name], [409, 'changed', 'Fun Day']);
  assert.equal((await send({ name: 'Fun Day', start: '08:00', end: '16:00' })).status, 200);
  const lines = await history('gn_session');
  assert.deepEqual(lines.map(line => [line.by, line.action, line.detail.from.name, line.detail.to.name]), [['lead@example.test', 'gn_session_changed', 'No School Day Camp', 'Fun Day']]);
  await pool.query(`update gn_sessions set status = 'canceled' where id = $1`, [id]);
  assert.deepEqual(code(await send({ name: 'Again' })), [409, 'canceled']);
});

const allergic = { ...avery, allergies: 'Peanuts', may_not: JSON.stringify([{ name: 'Pat Example', note: 'Court paper' }]) };
const texts = (kid: any) => kid.twins.map((twin: any) => [twin.allergies, twin.mayNot.map((who: any) => who.name), twin.canJoin, twin.parentName]);

test('an entry at a location this login does not have still warns, and stops the person at the door', async () => {
  // The other Avery is only at Verona. The third one is a student at LVLUP.
  await putKid(await addDate({ locationId: 'goninjaV', on: [day(3)] }), { ...allergic, location_id: 'goninjaV', parent_name: 'Kim Verona' });
  const { memberId } = await addStudent({ first: 'Avery' });
  const lvlupAvery = await addStudent({ first: 'Avery', locationId: 'waunakee', plan: null, medical: 'Bee stings' });
  await addStudent({ first: 'Avery', locationId: 'waunakee', plan: null });
  const visit = (await ask(front, 'POST', 'visits', { program: 'after_school', memberId })).body.visit.id;
  const [kid] = await school();
  // Nothing else of the other entry is told: no parent. A third student with nothing to warn about is left out.
  assert.deepEqual(texts(kid).sort(), [[['Bee stings'], [], false, ''], [['Peanuts'], ['Pat Example'], false, '']]);
  assert.deepEqual(code(await ask(front, 'POST', `visits/${visit}/left`, { name: 'Pat Example', parentSaidYes: true })), [409, 'may_not_pick_up']);
  // Only a login with both locations puts them together. This one can say it is another child.
  const other = { kidId: kid.twins.find((twin: any) => twin.kidId).kidId };
  assert.deepEqual(code(await ask(front, 'POST', 'kids/same', { one: { memberId }, other, same: true })), [404, 'not_found']);
  const stranger = await putKid(null, { first_name: 'Casey', location_id: 'goninjaV' });
  assert.deepEqual(code(await ask(front, 'POST', 'kids/same', { one: { memberId }, other: { kidId: stranger.kidId }, same: false })), [404, 'not_found']);
  assert.deepEqual((await school(both))[0].twins.map((twin: any) => twin.canJoin).sort(), [false, true]);
  assert.equal((await ask(front, 'POST', 'kids/same', { one: { memberId }, other: { memberId: lvlupAvery.memberId }, same: false })).status, 200);
  assert.deepEqual(texts((await school())[0]), [[['Peanuts'], ['Pat Example'], false, '']]);
  const joined = await ask(both, 'POST', 'kids/same', { one: { memberId }, other, same: true });
  assert.deepEqual([joined.status, joined.body.kid?.allergies[0].text], [200, 'Peanuts'], JSON.stringify(joined.body));
});

test('an After School child whose entry was made at Verona is changed by the Waunakee desk', async () => {
  const { memberId } = await addStudent({ first: 'Avery', plan: null, locationId: 'waunakee' });
  const { membershipId } = await addStudent({ first: 'Blake' });
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membershipId, memberId]);
  const { kidId } = await putKid(null, { ...avery, location_id: 'goninjaV', member_id: memberId, parent_name: null, parent_phone: null });
  const kid = (await school()).find((row: any) => row.first === 'Avery');
  const byKid = await ask(front, 'POST', 'kids', { kidId, version: kid.version, allergies: 'Milk' });
  assert.equal(byKid.status, 200, JSON.stringify(byKid.body));
  const byStudent = await ask(front, 'POST', 'kids', { memberId, version: byKid.body.kid.version, grade: '2nd' });
  assert.equal(byStudent.status, 200, JSON.stringify(byStudent.body));
  assert.equal((await ask(front, 'POST', 'visits', { program: 'after_school', memberId })).status, 201);
  // The membership ended today, and the child is still here.
  await pool.query(`update memberships set ends_on = $2 where id = $1`, [membershipId, day(-1)]);
  assert.equal((await ask(front, 'POST', 'kids', { kidId, version: byStudent.body.kid.version, grade: '3rd' })).status, 200);
  const stranger = await putKid(null, { location_id: 'goninjaV' });
  assert.deepEqual(code(await ask(front, 'POST', 'kids', { kidId: stranger.kidId, version: null, grade: '2nd' })), [404, 'not_found']);
});

test('a middle name, an accent, and a space are asked about, on the list and when a child is added', async () => {
  const camp = await addDate({ on: [day(3)] });
  for (const [typed, student] of [[['Avery Rose', 'Sample'], ['Avery', 'Sample']], [['Zoë', 'Van Dyke'], ['Zoe', 'Vandyke']], [['Kai', 'Sørensen'], ['Kai', 'Sorensen']]]) {
    const { kidId } = await putKid(camp, { first_name: typed[0], last_name: typed[1], allergies: 'Peanuts' });
    const { memberId } = await addStudent({ first: student[0], last: student[1] });
    assert.deepEqual((await school()).find((row: any) => row.memberId === memberId).twins.map((twin: any) => twin.kidId), [kidId], typed.join(' '));
    assert.deepEqual(code(await ask(front, 'POST', `sessions/${camp}/kids`, { key: newKey(), memberId })), [409, 'same_on_list']);
    assert.equal((await ask(front, 'POST', 'kids/same', { one: { memberId }, other: { kidId }, same: true })).status, 200);
  }
});

test('"No, two children" can be taken back, and an allergy on the other one is not put away in passing', async () => {
  const { camp, kidId, memberId } = await twoLines();
  const answer = (same: boolean | null, who = front) => ask(who, 'POST', 'kids/same', { one: { memberId }, other: { kidId }, same });
  const no = await answer(false);
  assert.deepEqual([no.body.kid.twins, no.body.kid.apart.map((twin: any) => twin.allergies)], [[], [['Peanuts']]]);
  assert.deepEqual(code(await answer(null, coach)), [403, 'forbidden']);
  const back = await answer(null);
  assert.deepEqual([back.status, back.body.kid?.apart, back.body.kid?.twins.length], [200, [], 1], JSON.stringify(back.body));
  assert.equal((await roster(camp)).kids[0].kid.twins.length, 1);
  assert.deepEqual((await history('gn_kid')).map(line => line.action).filter(action => action !== 'gn_kid_changed'), ['gn_kids_not_same', 'gn_kids_ask_again']);
  // Said from the other side, about a student without an entry of ours, and taken back from this side.
  const { memberId: blake } = await addStudent({ first: 'Blake' });
  const typed = await putKid(camp, { first_name: 'Blake', allergies: 'Milk' });
  await ask(front, 'POST', 'kids/same', { one: { kidId: typed.kidId }, other: { memberId: blake }, same: false });
  const row = async () => (await school()).find((one: any) => one.memberId === blake);
  assert.deepEqual([(await row()).twins.length, (await row()).apart.length], [0, 1]);
  assert.equal((await ask(front, 'POST', 'kids/same', { one: { memberId: blake }, other: { kidId: typed.kidId }, same: null })).status, 200);
  assert.deepEqual([(await row()).twins.length, (await row()).apart.length], [1, 0]);
  // "Two children" while adding: the list still asks, because the other one has an allergy.
  const added = await ask(front, 'POST', `sessions/${camp}/kids`, { key: newKey(), memberId: blake, sameChildOk: true });
  assert.deepEqual([added.status, added.body.row?.kid.twins.length], [201, 1], JSON.stringify(added.body));
});

test('put together keeps both parents apart: an email stays with its own parent, and both can pick up', async () => {
  const camp = await addDate({ on: [TODAY] });
  const kim = await putKid(camp, { ...avery, parent_name: 'Kim Test', parent_phone: '(555) 010-0110', parent_email: null });
  const lee = await putKid(null, { ...avery, parent_name: 'Lee Test', parent_phone: '(555) 010-0120', parent_email: 'lee@example.test', birth_date: '2019-05-02', age: null, grade: '2nd' });
  const visit = (await ask(front, 'POST', 'visits', { program: 'session', spotId: kim.spotId })).body.visit.id;
  const joined = await ask(front, 'POST', 'kids/same', { one: { kidId: kim.kidId }, other: { kidId: lee.kidId }, same: true });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const { kid } = joined.body;
  assert.deepEqual([kid.parents[0].name, kid.parents[0].phone, kid.parents[0].email || '', kid.grade], ['Kim Test', '(555) 010-0110', '', '2nd']);
  assert.deepEqual(kid.pickup.map((who: any) => [who.name, who.phone, who.relation]), [['Lee Test', '(555) 010-0120', 'Parent']]);
  assert.match(kid.note, /Another parent: Lee Test \(555\) 010-0120 lee@example\.test/);
  assert.equal((await ask(front, 'POST', `visits/${visit}/left`, { name: 'Lee Test' })).body.visit?.how, 'pickup');

  // The other way round: the parent of the entry that goes is not on the student's page.
  await clearGn();
  const other = await addDate({ on: [TODAY] });
  const typed = await putKid(other, { ...avery, parent_name: 'Kim Test', parent_phone: '(555) 010-0110' });
  const { memberId } = await addStudent({ first: 'Avery' });
  const here = (await ask(front, 'POST', 'visits', { program: 'session', spotId: typed.spotId })).body.visit.id;
  assert.equal((await ask(front, 'POST', 'kids/same', { one: { memberId }, other: { kidId: typed.kidId }, same: true })).status, 200);
  assert.equal((await ask(front, 'POST', `visits/${here}/left`, { name: 'Kim Test' })).body.visit?.how, 'pickup');

  // One parent, written once with a phone and once with an email: one parent with both, and no note.
  await clearGn();
  const a = await putKid(null, { ...avery, parent_name: 'Kim O Test', parent_phone: '(555) 010-0110' }), b = await putKid(null, { ...avery, parent_name: 'Kim O’Test', parent_phone: '555-010-0110', parent_email: 'kim@example.test' });
  const one = (await ask(front, 'POST', 'kids/same', { one: { kidId: a.kidId }, other: { kidId: b.kidId }, same: true })).body.kid;
  assert.deepEqual([one.parents.length, one.parents[0].email, one.pickup, one.note || ''], [1, 'kim@example.test', [], '']);
});

test('checked in again after the pickup under the other entry: both lines stay, and the child is here', async () => {
  const camp = await addDate({ on: [TODAY] });
  const [a, b] = [await putKid(camp, avery), await putKid(camp, avery)];
  const first = (await ask(front, 'POST', 'visits', { program: 'session', spotId: a.spotId })).body.visit.id;
  await ask(front, 'POST', `visits/${first}/left`, { name: 'Jordan Sample' });
  await ask(front, 'POST', 'visits', { program: 'session', spotId: b.spotId });
  assert.equal((await ask(front, 'POST', 'kids/same', { one: { kidId: a.kidId }, other: { kidId: b.kidId }, same: true })).status, 200);
  const list = await roster(camp), { visit } = list.kids[0].kid;
  assert.deepEqual([visit.leftAt, visit.earlier.length, visit.earlier[0].pickedUpBy, list.session.here], [null, 1, 'Jordan Sample', { in: 1, pickedUp: 0 }]);
});

test('an After School child who is a student of another school: found, added to a camp, and "Same child?" answered by the Waunakee desk', async () => {
  const kid = await addStudent({ first: 'Avery', last: 'Sample', locationId: 'waunakee', plan: null });
  const { membershipId } = await addStudent({ first: 'Blake' });
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membershipId, kid.memberId]);
  const camp = await addDate({ on: [day(3)] }), twin = await putKid(camp, { ...allergic });
  const [row] = (await school()).filter((one: any) => one.first === 'Avery');
  assert.deepEqual([row.kidId, row.twins[0].canJoin], [null, true]);
  const answer = (same: boolean | null) => ask(front, 'POST', 'kids/same', { one: { memberId: kid.memberId }, other: { kidId: twin.kidId }, same });
  for (const same of [false, null]) assert.equal((await answer(same)).status, 200, String(same));
  const other = await addDate({ on: [day(4)], kind: 'parent_night_out' });
  assert.deepEqual((await ask(front, 'GET', 'kids?q=aver')).body.kids.map((found: any) => found.memberId).sort(), [kid.memberId, null].sort());
  const added = await ask(front, 'POST', `sessions/${other}/kids`, { key: newKey(), memberId: kid.memberId });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const joined = await answer(true);
  assert.deepEqual([joined.status, joined.body.kid?.allergies[0].text], [200, 'Peanuts'], JSON.stringify(joined.body));
  // A student of the other school who is not in After School stays unknown here.
  const stranger = await addStudent({ first: 'Casey', locationId: 'waunakee', plan: null });
  assert.deepEqual(code(await ask(front, 'POST', `sessions/${other}/kids`, { key: newKey(), memberId: stranger.memberId })), [404, 'not_found']);
  assert.deepEqual(code(await ask(front, 'POST', 'kids/same', { one: { memberId: stranger.memberId }, other: { kidId: twin.kidId }, same: false })), [404, 'not_found']);
});

test('the allergy of a student who left still warns on a child with the same name', async () => {
  const gone = await addStudent({ first: 'Avery', medical: 'Bees. EpiPen in the bag', plan: null });
  await pool.query(`update members set status = 'cancelled' where id = $1`, [gone.memberId]);
  const camp = await addDate();
  await putKid(camp, { first_name: 'Avery' });
  const [row] = (await ask(front, 'GET', `sessions/${camp}`)).body.kids;
  assert.deepEqual(row.kid.twins.map((twin: any) => [twin.memberId, twin.allergies, twin.canJoin]), [[gone.memberId, ['Bees. EpiPen in the bag'], true]]);
});

test('a parent at a location this login does not have is not named, and the page knows there is one', async () => {
  await putKid(await addDate({ locationId: 'goninjaV', on: [day(3)] }), { ...allergic, location_id: 'goninjaV', parent_name: 'Kim Verona' });
  await addStudent({ first: 'Avery' });
  const seen = async (who?: any) => (await school(who))[0].twins.map((twin: any) => [twin.parentName, twin.parentElsewhere]);
  assert.deepEqual([await seen(), await seen(both)], [[['', true]], [['Kim Verona', false]]]);
  await pool.query(`update gn_kids set parent_name = null, parent_phone = null, parent_email = null`);
  assert.deepEqual(await seen(), [['', false]]);
});

test('more than two entries: the one this login can join comes first, and the other one still warns', async () => {
  // Noa is in After School, on a Waunakee camp list, and has an entry at Verona with an allergy.
  const noa = { first_name: 'Noa', last_name: 'Reed' };
  await putKid(await addDate({ locationId: 'goninjaV', on: [day(3)] }), { ...noa, location_id: 'goninjaV', allergies: 'Peanuts' });
  const camp = await addDate({ on: [day(3)] }), { kidId } = await putKid(camp, noa);
  await putKid(await addDate({ locationId: 'goninjaV', on: [day(4)] }), { ...noa, location_id: 'goninjaV', allergies: 'Milk' });
  const { memberId } = await addStudent({ first: 'Noa', last: 'Reed' });
  const [line] = await school(), [row] = (await roster(camp)).kids;
  assert.deepEqual([line.twins.map((twin: any) => twin.canJoin), line.twins[0].kidId], [[true, false, false], kidId]);
  assert.deepEqual([row.kid.twins.map((twin: any) => twin.canJoin), row.kid.twins[0].memberId], [[true, false, false], memberId]);
  assert.deepEqual(line.twins.flatMap((twin: any) => twin.allergies).sort(), ['Milk', 'Peanuts']);
});

test('an After School child of an LVLUP school: the camp list and the After School list say the same', async () => {
  const kid = await addStudent({ first: 'Avery', locationId: 'waunakee', plan: null });
  const camp = await addDate({ on: [day(3)] }), { kidId } = await putKid(camp, avery);
  const seen = async (who = front) => (await roster(camp, who)).kids[0].kid.twins.map((twin: any) => [twin.canJoin, twin.parentElsewhere, twin.parentName]);
  // Not in After School: an LVLUP student this login does not know. It has nothing to warn about, and it is asked about.
  assert.deepEqual(await seen(), [[false, true, '']]);
  const { membershipId } = await addStudent({ first: 'Blake' });
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membershipId, kid.memberId]);
  assert.deepEqual(await seen(), [[true, false, 'Jordan Sample']]);
  assert.deepEqual((await school()).find((row: any) => row.memberId === kid.memberId).twins.map((twin: any) => twin.canJoin), [true]);
  assert.equal((await ask(front, 'POST', 'kids/same', { one: { kidId }, other: { memberId: kid.memberId }, same: true })).status, 200);
});
