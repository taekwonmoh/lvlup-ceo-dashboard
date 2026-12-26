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
  await pool.query(`insert into party_bookings (slot_id, location_id, host_name, host_email, host_phone, child_name, child_age, guest_count, access_key_hash, status) values ($1, 'goninjaW', 'Lee Testfield', 'lee@example.test', '(555) 010-0155', 'Averil Testfield', '7', 10, 'invented', 'confirmed')`, [slot]);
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
