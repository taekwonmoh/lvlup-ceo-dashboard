/** How many children fit, who is signed up, and what happens when two people press at once. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { addDate, addStudent, ask, both, clearGn, closeGn, coach, code, day, front, history, lead, lvlup, newKey, openGn, ops, owner, parent, pool, putKid, TODAY, verona } from './gn-desk.ts';

before(() => openGn('crm_gn_spots'));
after(closeGn);
beforeEach(clearGn);

const spotsOf = async (id: string) => (await pool.query(`select spots from gn_sessions where id = $1`, [id])).rows[0].spots;
const taken = async (id: string) => Number((await pool.query(`select count(*) from gn_spots where session_id = $1 and status = 'on'`, [id])).rows[0].count);
const child = (first = 'Blake', over: Record<string, unknown> = {}) => ({ first, last: 'Example', age: 8, parentName: 'Lee Example', parentPhone: '555-010-0111', ...over });
const add = (id: string, first: string, who = front, over: Record<string, unknown> = {}) => ask(who, 'POST', `sessions/${id}/kids`, { key: newKey(), new: child(first), ...over });

test('a date starts at 40, and every staff login at the location changes it in one step', async () => {
  const made = await ask(lead, 'POST', 'sessions', { key: newKey(), locationId: 'goninjaW', kind: 'parent_night_out', name: '', days: [{ on: day(30), start: '17:30', end: '21:00' }] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual([made.body.session.spots, made.body.session.name, made.body.session.words, made.body.session.signUp], [40, 'Parent Night Out', '40 spots left.', 'open']);
  const id = made.body.session.id;
  let was = 40;
  for (const [who, spots] of [[coach, 41], [front, 45], [ops, 50], [lead, 30], [owner, 40]] as const) {
    const saved = await ask(who, 'POST', `sessions/${id}/spots`, { was, spots });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual([saved.body.session.spots, saved.body.change.from, saved.body.change.to], [spots, was, spots]);
    was = spots;
  }
  const lines = await history('gn_session');
  assert.deepEqual(lines.slice(1).map(line => [line.by, line.text]), [
    ['coach@example.test', 'Changed the spots from 40 to 41.'], ['front@example.test', 'Changed the spots from 41 to 45.'], ['ops@example.test', 'Changed the spots from 45 to 50.'],
    ['lead@example.test', 'Changed the spots from 50 to 30.'], ['owner@example.test', 'Changed the spots from 30 to 40.']]);
  // The roster shows who, from what to what, and when. Newest first, with a name when there is one.
  const { changes } = (await ask(coach, 'GET', `sessions/${id}`)).body;
  assert.deepEqual(changes.map((one: any) => [one.from, one.to, one.by]), [[30, 40, 'owner@example.test'], [50, 30, 'Alex Test'], [45, 50, 'ops@example.test'], [41, 45, 'Sam Test'], [40, 41, 'coach@example.test']]);
  assert.ok(changes.every((one: any) => Math.abs(Date.now() - Date.parse(one.at)) < 60_000));
});

test('two people save at once: one is saved, the other is told who and what, and nothing is lost', async () => {
  const id = await addDate({ on: [day(3)] });
  const both = await Promise.all([ask(front, 'POST', `sessions/${id}/spots`, { was: 40, spots: 42 }), ask(lead, 'POST', `sessions/${id}/spots`, { was: 40, spots: 45 })]);
  const [won, lost] = both[0].status === 200 ? both : [both[1], both[0]];
  assert.deepEqual([won.status, ...code(lost)], [200, 409, 'changed']);
  assert.equal(await spotsOf(id), won.body.session.spots);
  assert.match(lost.body.error.message, /^(Sam|Alex) Test changed this from 40 to 4[25] at \d{1,2}:\d\d [AP]M\. Nothing was saved\. Look at the number and save again\.$/);
  assert.equal(lost.body.session.spots, won.body.session.spots);
  assert.equal((await history('gn_session')).length, 1);
  // Saving again with the number that is there now works.
  assert.equal((await ask(front, 'POST', `sessions/${id}/spots`, { was: won.body.session.spots, spots: 60 })).status, 200);
  // Pressing Save again after a lost answer writes nothing.
  const again = await ask(front, 'POST', `sessions/${id}/spots`, { was: won.body.session.spots, spots: 60 });
  assert.deepEqual([again.status, again.body.change], [200, null]);
  assert.equal((await history('gn_session')).length, 2);
});

test('below the number signed up nobody is removed, and no new child is added until it is raised', async () => {
  const id = await addDate({ on: [day(3)] });
  for (let i = 0; i < 35; i += 1) await putKid(id);
  const saved = await ask(front, 'POST', `sessions/${id}/spots`, { was: 40, spots: 30 });
  assert.deepEqual([saved.status, saved.body.session.taken, saved.body.session.left, saved.body.session.signUp, saved.body.session.words], [200, 35, 0, 'closed', '35 kids are signed up. Nobody is removed. Sign-up is closed.']);
  assert.equal(await taken(id), 35);
  for (const who of [front, owner]) {
    const refused = await add(id, 'Blake', who);
    assert.deepEqual([...code(refused), refused.body.error.message], [409, 'full', '35 kids are signed up. Nobody is removed. Sign-up is closed. Nobody was added.']);
    assert.equal(refused.body.session.taken, 35);
  }
  assert.equal(await taken(id), 35);
  assert.equal((await pool.query(`select 1 from gn_kids where first_name = 'Blake'`)).rowCount, 0);
  assert.equal((await ask(front, 'POST', `sessions/${id}/spots`, { was: 30, spots: 36 })).body.session.words, '1 spot left.');
  assert.equal((await add(id, 'Blake')).status, 201);
  assert.deepEqual([...code(await add(id, 'Cameron')), (await add(id, 'Cameron')).body.error.message], [409, 'full', 'All 36 spots are taken. Nobody was added.']);
  assert.equal((await ask(front, 'POST', `sessions/${id}/spots`, { was: 36, spots: 0 })).status, 200);
  assert.equal(await taken(id), 36);
});

test('two children for the last spot: one gets it, and the other leaves nothing behind', async () => {
  const id = await addDate({ on: [day(3)], spots: 1 });
  const answers = await Promise.all([add(id, 'Blake', front), add(id, 'Cameron', lead)]);
  assert.deepEqual(answers.map(one => one.status).sort(), [201, 409]);
  assert.equal(await taken(id), 1);
  assert.equal((await pool.query(`select 1 from gn_kids`)).rowCount, 1);
  // The number and a new child at the same moment: whatever the order, there are never more than fit.
  const next = await addDate({ on: [day(4)], spots: 1 });
  const [number, kid] = await Promise.all([ask(lead, 'POST', `sessions/${next}/spots`, { was: 1, spots: 0 }), add(next, 'Devon')]);
  assert.equal(number.status, 200);
  assert.equal(await taken(next), kid.status === 201 ? 1 : 0);
  assert.equal(number.body.session.spots, 0);
});

test('a number that is not a number, a date that is over, and a canceled one', async () => {
  const id = await addDate({ on: [day(3)] });
  for (const spots of [-1, 501, 4.5, 'forty', '', null, undefined, true, [40]]) {
    const got = await ask(front, 'POST', `sessions/${id}/spots`, { was: 40, spots });
    assert.deepEqual([...code(got), got.body.error.message], [400, 'bad_spots', 'Type a whole number from 0 to 500.'], String(spots));
  }
  assert.equal((await ask(front, 'POST', `sessions/${id}/spots`, { was: 40, spots: '55' })).body.session.spots, 55);
  assert.deepEqual(code(await ask(front, 'POST', `sessions/${await addDate({ on: [day(-3)] })}/spots`, { was: 40, spots: 41 })), [409, 'over']);
  assert.equal((await ask(lead, 'POST', `sessions/${id}/cancel`, { reason: 'No staff that day' })).body.session.words, 'This date was canceled.');
  assert.deepEqual(code(await ask(front, 'POST', `sessions/${id}/spots`, { was: 55, spots: 41 })), [409, 'canceled']);
  assert.deepEqual(code(await add(id, 'Blake')), [409, 'canceled']);
  assert.equal(await spotsOf(id), 55);
});

test('adding, changing, and taking off a child, with who did it', async () => {
  const id = await addDate({ on: [day(3)] });
  const key = newKey();
  const body = { key, new: child(), facts: { allergies: 'Bee stings', pickup: [{ name: 'Casey Example', phone: '5550100112', relation: 'Aunt' }] }, arrives: 'Dropped off', paidHow: 'gymdesk', paidCents: 7000 };
  const made = await ask(front, 'POST', `sessions/${id}/kids`, body);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const { row, session } = made.body;
  assert.deepEqual([row.kid.first, row.kid.age, row.kid.allergies, row.kid.pickup[0].phone, row.arrives, row.paid, session.taken], ['Blake', 8, [{ text: 'Bee stings', from: 'goninja' }], '(555) 010-0112', 'Dropped off', { how: 'gymdesk', cents: 7000, note: '' }, 1]);
  const again = await ask(front, 'POST', `sessions/${id}/kids`, body);
  assert.deepEqual([again.status, again.body.row.spotId, await taken(id)], [200, row.spotId, 1]);
  assert.deepEqual(code(await ask(front, 'POST', `sessions/${id}/kids`, { key: newKey(), kidId: row.kid.kidId })), [409, 'already_on']);
  const twin = await add(id, 'Blake');
  assert.deepEqual([...code(twin), twin.body.kids[0].kidId, twin.body.error.message], [409, 'same_child', row.kid.kidId, 'Blake Example with this parent is already in the CRM. Use that child.']);

  // Only an owner writes "paid another way", and says how. No money moves either way.
  assert.deepEqual(code(await ask(lead, 'PATCH', `spots/${row.spotId}`, { version: row.version, paidHow: 'other', paidNote: 'Cash, May 3' })), [403, 'forbidden']);
  assert.deepEqual(code(await ask(owner, 'PATCH', `spots/${row.spotId}`, { version: row.version, paidHow: 'other', paidNote: '' })), [400, 'note_required']);
  const paid = await ask(owner, 'PATCH', `spots/${row.spotId}`, { version: row.version, paidHow: 'other', paidNote: 'Cash, May 3' });
  assert.deepEqual([paid.status, paid.body.row.paid.how], [200, 'other']);
  assert.deepEqual(code(await ask(front, 'PATCH', `spots/${row.spotId}`, { version: paid.body.row.version, paidHow: 'not_paid', paidCents: null })), [403, 'forbidden']);
  assert.equal((await pool.query(`select 1 from manual_payments`)).rowCount, 0);
  const stale = await ask(front, 'PATCH', `spots/${row.spotId}`, { version: row.version, note: 'Late' });
  assert.deepEqual([...code(stale), stale.body.row.paid.how], [409, 'changed', 'other']);

  assert.deepEqual(code(await ask(front, 'POST', `spots/${row.spotId}/remove`, { version: paid.body.row.version, reason: '' })), [400, 'reason_required']);
  assert.equal((await ask(front, 'POST', `spots/${row.spotId}/remove`, { version: paid.body.row.version, reason: 'Family is away' })).body.session.taken, 0);
  const list = (await ask(front, 'GET', `sessions/${id}`)).body;
  assert.deepEqual([list.kids.length, list.off[0].name, list.off[0].by, list.off[0].reason], [0, 'Blake Example', 'Sam Test', 'Family is away']);
  const back = await ask(front, 'POST', `sessions/${id}/kids`, { key: newKey(), kidId: row.kid.kidId });
  assert.deepEqual([back.status, back.body.row.kid.allergies[0].text, back.body.row.spotId === row.spotId], [201, 'Bee stings', false]);
  assert.deepEqual((await history('gn_spot')).map(line => line.action), ['gn_spot_added', 'gn_spot_changed', 'gn_spot_removed', 'gn_spot_added']);
});

test('a card number is refused anywhere, also inside a note', async () => {
  const id = await addDate({ on: [day(3)] });
  const { kidId } = await putKid(id);
  const card = ['4111', '1111', '1111', '1111']; // in parts, so no long number stands in this file
  for (const note of [card.join(' '), `Card is ${card.join('-')} exp 12/29`]) {
    assert.deepEqual(code(await ask(front, 'POST', 'kids', { kidId, version: null, note })), [400, 'no_card_numbers']);
    assert.deepEqual(code(await add(id, 'Blake', front, { note })), [400, 'no_card_numbers']);
  }
});

test('a student can be found and added, and a login sees only its own locations', async () => {
  const id = await addDate({ on: [day(3)] });
  const { memberId } = await addStudent({ first: 'Avery', last: 'Other', locationId: 'waunakee', plan: null, medical: 'Asthma' });
  await addStudent({ first: 'Avery', last: 'Verona', locationId: 'goninjaV', plan: null });
  await putKid(null, { first_name: 'Avery', last_name: 'Camp' });
  const names = async (who: typeof front, q: string) => (await ask(who, 'GET', `kids?q=${encodeURIComponent(q)}&locationId=goninjaW`)).body.kids.map((kid: any) => kid.last);
  assert.deepEqual(await names(both, 'ave'), ['Camp', 'Other', 'Verona']);
  assert.deepEqual(await names(front, 'Avery'), ['Camp']);
  assert.deepEqual(await names(both, 'avery oth'), ['Other']);
  assert.deepEqual(await names(both, 'a'), []);
  assert.deepEqual(await names(both, '%%'), []);
  assert.deepEqual(code(await ask(front, 'POST', `sessions/${id}/kids`, { key: newKey(), memberId })), [404, 'not_found']);
  const made = await ask(both, 'POST', `sessions/${id}/kids`, { key: newKey(), memberId });
  assert.deepEqual([made.status, made.body.row.kid.memberId, made.body.row.kid.allergies], [201, memberId, [{ text: 'Asthma', from: 'student' }]]);
  // On this camp now, so the desk here sees the allergy too.
  assert.deepEqual((await ask(front, 'GET', `sessions/${id}`)).body.kids[0].kid.allergies, [{ text: 'Asthma', from: 'student' }]);
});

test('who may do what, the other location, and everything off', async () => {
  const id = await addDate({ on: [TODAY] });
  const { kidId, spotId } = await putKid(id, { may_not: JSON.stringify([{ name: 'Pat Sample', note: '' }]) });
  const everyone = 'owner lead ops front coach';
  // Bodies that are wrong on purpose, so a person who is allowed gets past the door and changes nothing.
  const paths: Array<[string, string, Record<string, unknown>, number, string]> = [
    ['GET', 'sessions?side=goninja', {}, 200, everyone],
    ['GET', `sessions/${id}`, {}, 200, everyone],
    ['GET', 'after-school', {}, 200, everyone],
    ['POST', `sessions/${id}/spots`, { was: 40, spots: 'x' }, 400, everyone],
    ['POST', 'visits', { program: 'session', spotId: 'x' }, 404, everyone],
    ['POST', 'kids', { kidId, version: 'old', grade: '2nd' }, 409, everyone],
    ['GET', 'kids?q=zz', {}, 200, 'owner lead ops front'],
    ['POST', 'kids', { kidId, version: 'old', parentEmail: 'a@example.test' }, 409, 'owner lead ops front'],
    ['POST', `sessions/${id}/kids`, { key: 'x' }, 400, 'owner lead ops front'],
    ['PATCH', `spots/${spotId}`, { version: 'old' }, 409, 'owner lead ops front'],
    ['POST', `spots/${spotId}/remove`, { version: 'old', reason: 'Because' }, 409, 'owner lead ops front'],
    ['POST', 'sessions', { key: 'x', locationId: 'goninjaW' }, 400, 'owner lead ops'],
    ['POST', `sessions/${id}/cancel`, { reason: 'Because' }, 409, 'owner lead ops'],
    ['GET', 'switches', {}, 200, 'owner'],
    ['PUT', 'switches', { locationId: 'x' }, 400, 'owner'],
  ];
  const people = { owner, lead, ops, front, coach };
  for (const [method, path, body, ok, may] of paths) {
    for (const [name, who] of Object.entries(people)) {
      const got = await ask(who, method, path, body);
      assert.equal(got.status, may.split(' ').includes(name) ? ok : 403, `${name} ${method} ${path}: ${JSON.stringify(got.body)}`);
    }
    if (!['GET kids?q=zz', 'POST visits', 'GET switches', 'PUT switches'].includes(`${method} ${path}`) && !path.startsWith('sessions?')) {
      assert.deepEqual(code(await ask(verona, method, path, body)), [404, 'not_found'], `verona ${method} ${path}`);
    }
    assert.deepEqual(code(await ask(lvlup, method, path, body)), [404, 'not_on'], `lvlup ${method} ${path}`);
    assert.equal((await ask(parent, method, path, body)).status, 403);
    assert.equal((await ask(null, method, path, body)).status, 401);
  }
  assert.deepEqual((await ask(verona, 'GET', 'sessions?side=goninja')).body.sessions, []);
  assert.deepEqual(code(await ask(verona, 'GET', 'sessions?locationId=goninjaW')), [404, 'not_found']);
  assert.deepEqual(code(await ask(front, 'GET', 'sessions?side=goninja&locationId=waunakee')), [400, 'bad_side']);
  assert.deepEqual(code(await ask(front, 'GET', `spots/${spotId}`)), [404, 'not_found']);
  // An instructor sees the allergies and the phone, and no email and no payment.
  await pool.query(`update gn_kids set parent_email = 'jordan@example.test', allergies = 'Peanuts'`);
  const seen = (await ask(coach, 'GET', `sessions/${id}`)).body.kids[0];
  assert.deepEqual([seen.paid, seen.kid.parents, seen.kid.allergies[0].text], [null, [{ name: 'Jordan Sample', phone: '(555) 010-0101' }], 'Peanuts']);

  // Camps off at one location, then the whole side only for owners, then off.
  assert.deepEqual((await ask(owner, 'PUT', 'switches', { locationId: 'goninjaW', camps: false })).body, { sides: 'staff', camps: { goninjaW: false, goninjaV: true } });
  for (const path of ['sessions?locationId=goninjaW', `sessions/${id}`]) assert.deepEqual(code(await ask(front, 'GET', path)), [404, 'not_on'], path);
  assert.deepEqual(code(await ask(front, 'POST', `sessions/${id}/spots`, { was: 40, spots: 41 })), [404, 'not_on']);
  assert.equal((await ask(front, 'GET', 'after-school')).status, 200);
  await pool.query(`update crm_sides set open_to = 'owners'`);
  assert.deepEqual(code(await ask(front, 'GET', 'after-school')), [404, 'not_on']);
  assert.equal((await ask(owner, 'GET', 'after-school')).status, 200);
  await pool.query(`delete from crm_sides`);
  assert.deepEqual(code(await ask(owner, 'GET', 'after-school')), [404, 'not_on']);
  assert.equal(await taken(id), 1);
});

test('adding a date twice, the same date by two people, and canceling one with children', async () => {
  const body = { key: newKey(), locationId: 'goninjaV', kind: 'summer_week', name: 'Summer Camp Week 1', days: [1, 2, 3, 4, 5].map(i => ({ on: day(40 + i), start: '07:45', end: '16:00' })) };
  const made = await ask(owner, 'POST', 'sessions', body);
  assert.deepEqual([made.status, made.body.session.from, made.body.session.to, made.body.session.days.length], [201, day(41), day(45), 5]);
  const again = await ask(owner, 'POST', 'sessions', body);
  assert.deepEqual([again.status, again.body.session.id], [200, made.body.session.id]);
  const other = await ask(verona, 'POST', 'sessions', { ...body, key: newKey() });
  assert.deepEqual([...code(other), other.body.session.id], [409, 'date_exists', made.body.session.id]);
  const night = { kind: 'parent_night_out', name: 'PNO', days: [{ on: day(50) }], locationId: 'goninjaW' };
  assert.deepEqual((await Promise.all([lead, owner].map(who => ask(who, 'POST', 'sessions', { ...night, key: newKey() })))).map(one => one.status).sort(), [201, 409]);
  for (const days of [[], [{ on: day(-1) }], [{ on: '2027-02-30' }], [{ on: day(5), end: '10:00' }], [{ on: day(5), start: '18:00', end: '17:00' }], [{ on: day(5) }, { on: day(5) }]]) {
    assert.equal((await ask(lead, 'POST', 'sessions', { ...night, key: newKey(), days })).status, 400, JSON.stringify(days));
  }
  await putKid(made.body.session.id, { location_id: 'goninjaV' });
  const kept = await ask(verona, 'POST', `sessions/${made.body.session.id}/cancel`, { reason: 'Too few' });
  assert.deepEqual([...code(kept), kept.body.error.message], [409, 'has_kids', '1 kid is signed up. Take them off first.']);
});

test('the list says what is still missing, and nothing on file is never "none"', async () => {
  const id = await addDate({ on: [TODAY] });
  await putKid(id);
  await putKid(id, { no_allergies_on: TODAY, no_allergies_by: 'front@example.test', waiver_on: TODAY });
  await putKid(id, { allergies: 'Milk', pickup: JSON.stringify([{ name: 'Casey Sample', phone: '', relation: 'Aunt' }]) });
  const list = (await ask(front, 'GET', 'sessions?side=goninja&kind=no_school_day&kind=summer_week')).body;
  assert.deepEqual([list.today, list.may, list.sessions.length], [TODAY, { addDate: false, addKid: true, spots: true, booking: true, price: [] }, 1]);
  assert.deepEqual([list.sessions[0].missing, list.sessions[0].here, list.sessions[0].words], [{ allergies: 1, pickup: 2, waiver: 2 }, { in: 0, pickedUp: 0 }, '37 spots left.']);
  const kids = (await ask(front, 'GET', `sessions/${id}`)).body.kids.map((row: any) => [row.kid.allergies.length, row.kid.noAllergiesOn]);
  assert.deepEqual(kids.sort(), [[0, null], [0, TODAY], [1, null]].sort());
  assert.deepEqual((await ask(front, 'GET', 'sessions?side=goninja&kind=parent_night_out')).body.sessions, []);
  assert.equal(JSON.stringify(list).toLowerCase().includes('none'), false);
});
