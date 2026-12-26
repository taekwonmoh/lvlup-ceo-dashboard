/** Here, Picked up, and Undo: who took the child home, who saved it, and nobody who may not. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { handleStaffContacts } from '../src/family-contacts.ts';
import { guardPagePickup } from '../src/gn-kids.ts';
import { replaceContacts } from '../src/profiles.ts';
import { addDate, addStudent, ask, both, clearGn, closeGn, coach, code, day, front, history, lead, newKey, openGn, pool, putKid, TODAY, verona, type Reply } from './gn-desk.ts';

before(() => openGn('crm_gn_visits'));
after(closeGn);
beforeEach(clearGn);

const lines = async () => (await pool.query(`select *, on_day::text as on_day from gn_visits order by coalesce(undone_at, 'infinity'), arrived_at`)).rows;
const here = (spotId: string, who = front, now?: Date) => ask(who, 'POST', 'visits', { program: 'session', spotId }, now);
const left = (id: string, name: string, who = front, over: Record<string, unknown> = {}) => ask(who, 'POST', `visits/${id}/left`, { name, ...over });
const words = (reply: Reply) => reply.body.error?.message;
const said = (reply: Reply) => code(reply).filter(Boolean).join();

async function kidHere(over: Record<string, unknown> = {}): Promise<{ id: string; kidId: string; spotId: string; session: string }> {
  const session = await addDate();
  const made = await putKid(session, { first_name: 'Avery', pickup: JSON.stringify([{ name: 'Casey Sample', phone: '', relation: 'Aunt' }]), may_not: JSON.stringify([{ name: 'Pat Example', note: 'Court paper in the file' }]), ...over });
  const visit = await here(made.spotId, coach);
  assert.equal(visit.status, 201, JSON.stringify(visit.body));
  return { ...made, session, id: visit.body.visit.id };
}

test('here, then picked up, with both logins and the name of the person', async () => {
  const { id, spotId, session } = await kidHere();
  const twice = await here(spotId);
  assert.deepEqual([twice.status, twice.body.visit.id, twice.body.visit.arrivedBy], [200, id, 'coach@example.test']);
  assert.deepEqual((await ask(front, 'GET', `sessions/${session}`)).body.session.here, { in: 1, pickedUp: 0 });
  const gone = await left(id, 'jordan  sample');
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.deepEqual([gone.body.visit.pickedUpBy, gone.body.visit.how, gone.body.visit.releasedBy], ['jordan sample', 'parent', 'Sam Test']);
  assert.deepEqual((await ask(front, 'GET', `sessions/${session}`)).body.session.here, { in: 0, pickedUp: 1 });
  const [row] = await lines();
  assert.deepEqual([row.on_day, row.arrived_by, row.released_by], [TODAY, 'coach@example.test', 'front@example.test']);
});

test('two staff press Picked up at once: one line, and the second is told who was first', async () => {
  const { id } = await kidHere();
  const both = await Promise.all([left(id, 'Jordan Sample', front), left(id, 'Casey Sample', lead)]);
  const [won, lost] = both[0].status === 200 ? both : [both[1], both[0]];
  assert.deepEqual([won.status, ...code(lost)], [200, 409, 'already_picked_up']);
  const { pickedUpBy, releasedBy } = won.body.visit;
  assert.match(words(lost), new RegExp(`^Avery was already picked up at \\d{1,2}:\\d\\d [AP]M by ${pickedUpBy}\\. ${releasedBy} saved it\\.$`));
  assert.deepEqual(lost.body.visit, won.body.visit);
  assert.equal((await lines()).length, 1);
  // Two people press Here at once: one line too.
  const session = await addDate(), { spotId } = await putKid(session);
  assert.deepEqual((await Promise.all([here(spotId), here(spotId, lead)])).map(one => one.status).sort(), [200, 201]);
});

test('somebody on the "may NOT pick up" list is stopped, however the name is written, and there is no way past it', async () => {
  const { id, kidId } = await kidHere({ may_not: JSON.stringify([{ name: 'Pat Sample', note: '' }]) });
  for (const [name, over] of [['Pat Sample', {}], ['  PAT SAMPLE ', { parentSaidYes: true }], ['Patrick Sample', { parentSaidYes: true }], ['Sample, Pat', {}], ['Pat', { parentSaidYes: true }]] as const) {
    const stopped = await left(id, name, lead, over);
    assert.deepEqual(code(stopped), [409, 'may_not_pick_up'], name);
    assert.match(words(stopped), /Pat Sample.*may NOT pick up Avery\. Do not let Avery leave\. Call the parent\./);
  }
  assert.equal(words(await left(id, 'Pat Sample')), 'Pat Sample may NOT pick up Avery. Do not let Avery leave. Call the parent.');
  // Also when that person is a parent on file, or on the pickup list.
  await pool.query(`update gn_kids set parent_name = 'Pat Sample', pickup = '[{"name":"Pat Sample","phone":"","relation":"Dad"}]' where id = $1`, [kidId]);
  assert.deepEqual(code(await left(id, 'Pat Sample')), [409, 'may_not_pick_up']);
  assert.equal((await lines())[0].left_at, null);
  // The name goes on the list while somebody is at the door: whoever is second sees it.
  await pool.query(`update gn_kids set parent_name = 'Jordan Sample', may_not = '[]', staff_changed_at = null where id = $1`, [kidId]);
  const [listed, taken] = await Promise.all([ask(coach, 'POST', 'kids', { kidId, version: null, mayNot: [{ name: 'Jordan Sample' }] }), left(id, 'Jordan Sample')]);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const [line] = await lines(), saved = (await pool.query(`select updated_at from gn_kids where id = $1`, [kidId])).rows[0].updated_at;
  if (taken.status === 200) assert.ok(line.left_at <= saved); else assert.deepEqual([...code(taken), line.left_at], [409, 'may_not_pick_up', null]);
});

test('a parent whose name is close to one on the "may NOT" list is asked for an ID, and is not stuck', async () => {
  // Bob is written down as Robert on the pickup list. Only the last name gives it away.
  for (const [listed, person, first] of [['Bob Sample', 'Robert Sample', 'check_id'], ['Mary Sample', 'Mark Sample', 'may_not_pick_up'], ['Christina Sample', 'Chris Sample', 'may_not_pick_up']]) {
    await clearGn();
    const { id } = await kidHere({ parent_name: person, may_not: JSON.stringify([{ name: listed, note: '' }]) });
    const asked = await left(id, person);
    assert.deepEqual([...code(asked), asked.body.near], [409, first, [listed]], person);
    assert.match(words(asked), new RegExp(`${listed}.*may NOT pick up Avery`));
    // A yes from the parent, or a look at another name, does not answer it.
    assert.equal((await left(id, person, front, { parentSaidYes: true })).status, 409);
    assert.equal((await left(id, person, front, { isNot: ['Somebody Else'] })).status, 409);
    assert.deepEqual(code(await left(id, listed, front, { isNot: [listed], parentSaidYes: true })), [409, 'may_not_pick_up']);
    const gone = await left(id, person, front, { isNot: [listed] });
    assert.deepEqual([gone.status, gone.body.visit?.how, gone.body.visit?.idChecked], [200, 'parent', [listed]], JSON.stringify(gone.body));
    assert.deepEqual((await lines())[0].id_checked, [listed]);
  }
  await clearGn();
  // Somebody who is not on the list needs both: the ID and the parent.
  const { id } = await kidHere({ may_not: JSON.stringify([{ name: 'Bob Sample', note: '' }]) });
  assert.deepEqual(code(await left(id, 'Robert Sample', front, { isNot: ['Bob Sample'], idName: 'Robert Sample' })), [409, 'not_on_list']);
  assert.deepEqual(code(await left(id, 'Robert Sample', front, { isNot: ['Bob Sample'], parentSaidYes: true })), [409, 'check_id']);
  assert.equal((await left(id, 'Robert Sample', front, { isNot: ['Bob Sample'], idName: 'Robert Sample', parentSaidYes: true })).status, 200);
});

test('a parent who is also on the "may NOT" list is marked wherever the name is', async () => {
  const { kidId, session } = await kidHere({ parent_name: 'Pat Sample', emergency_name: 'Pat J. Sample', pickup: JSON.stringify([{ name: 'Pat Sample', phone: '', relation: 'Dad' }, { name: 'Casey Sample', phone: '', relation: 'Aunt' }]), may_not: JSON.stringify([{ name: 'Pat Sample', note: '' }]) });
  const { kid } = (await ask(front, 'GET', `sessions/${session}`)).body.kids[0];
  assert.deepEqual([kid.kidId, kid.parents[0].barred, kid.emergency[0].barred, kid.pickup.map((one: any) => one.barred === true)], [kidId, true, true, [true, false]]);
});

test('somebody who is not on the list needs a yes from the parent, and that is saved', async () => {
  const { id } = await kidHere({ may_not: '[]' });
  assert.deepEqual(code(await left(id, 'Kim')), [400, 'bad_name']);
  assert.deepEqual(code(await left(id, '')), [400, 'bad_name']);
  const asked = await left(id, 'Kim Test');
  assert.deepEqual([...code(asked), words(asked)], [409, 'not_on_list', 'Kim Test is not on Avery’s pickup list. Call the parent first.']);
  assert.equal((await lines())[0].left_at, null);
  const { visit } = (await left(id, 'Kim Test', front, { parentSaidYes: true })).body;
  assert.deepEqual([visit.how, visit.idName, visit.idChecked], ['parent_said_yes', null, []]);
});

/** Two ways to write one name, or to say it. No comparing finds them all. */
const TWO_WAYS = [['Kim Lee', 'Kim Li'], ['Kim Lee', 'Kim Ly'], ['Pat Vue', 'Pat Wu'], ['Pat Cole', 'Pat Kohl'], ['Sarah Allen', 'Sara Alan'], ['Christina Olson', 'Kristina Olsen'], ['Shawn Smith', 'Sean Smyth'], ['Kaitlyn Meyer', 'Caitlin Meier'],
  ['Robert Smith', 'Bob Smyth'], ['William Miller', 'Bill Miler'], ['Kim Le', 'Lee Kim'], ['Pat Le', 'Pat E'], ['Pat Example', 'Dana Test']];

test('while somebody may NOT pick up a child, everybody who is not on file needs a photo ID, whatever the name is', async () => {
  for (const [listed, person] of TWO_WAYS) {
    await clearGn();
    const { id } = await kidHere({ may_not: JSON.stringify([{ name: listed, note: '' }]) });
    for (const over of [{}, { parentSaidYes: true }, { parentSaidYes: true, idName: '  ' }]) {
      const asked = await left(id, person, front, over);
      assert.deepEqual([...code(asked), words(asked), asked.body.needId], [409, 'check_id', 'Somebody may NOT pick up Avery. Look at this person’s photo ID first.', true], person);
    }
    // The ID has the name on the list: nobody gets past that, also not by typing the other name first.
    for (const typed of [person, listed]) assert.deepEqual(code(await left(id, typed, front, { parentSaidYes: true, idName: listed, isNot: [listed] })), [409, 'may_not_pick_up'], listed);
    assert.deepEqual(code(await left(id, person, front, { parentSaidYes: true, idName: 'Robin Park' })), [400, 'bad_name']);
    assert.deepEqual(code(await left(id, person, front, { idName: person })), [409, 'not_on_list']);
    assert.equal((await lines())[0].left_at, null);
    const gone = await left(id, person, front, { parentSaidYes: true, idName: person });
    assert.deepEqual([gone.status, gone.body.visit?.how, gone.body.visit?.idName], [200, 'parent_said_yes', person], JSON.stringify(gone.body));
    const [line] = await lines();
    assert.deepEqual([line.id_name, line.released_by, line.picked_up_by], [person, 'front@example.test', person]);
  }
});

test('a parent on file and somebody on the pickup list need no ID while another person is on the "may NOT" list', async () => {
  for (const [person, how] of [['Jordan Sample', 'parent'], ['Casey Sample', 'pickup']]) {
    await clearGn();
    const { visit } = (await left((await kidHere()).id, person)).body;
    assert.deepEqual([visit?.how, visit?.idName], [how, null], person);
  }
});

test('a name on another entry of the child, also one this login cannot open, asks everybody else for an ID', async () => {
  const { id } = await kidHere({ may_not: '[]' });
  const other = await putKid(await addDate({ locationId: 'goninjaV' }), { location_id: 'goninjaV', first_name: 'Avery', may_not: JSON.stringify([{ name: 'Pat Example', note: '' }]) });
  const kim = (over: Record<string, unknown>) => left(id, 'Kim Test', front, { parentSaidYes: true, ...over });
  assert.deepEqual(code(await kim({})), [409, 'check_id']);
  assert.deepEqual(code(await left(id, 'Pat Example', front, { parentSaidYes: true, idName: 'Pat Example' })), [409, 'may_not_pick_up']);
  assert.equal((await kim({ idName: 'Kim Test' })).body.visit?.idName, 'Kim Test');
  // Staff said it is another child: then nothing more is asked.
  await ask(front, 'POST', `visits/${id}/undo`, { what: 'left' });
  await pool.query(`update gn_kids set not_same = array[(select kid_id from gn_visits where id = $1)] where id = $2`, [id, other.kidId]);
  const open = (await lines()).find(line => !line.undone_at)!.id;
  assert.equal((await left(open, 'Kim Test', front, { parentSaidYes: true })).status, 200);
});

test('the words say "the same last name" only when it is', async () => {
  const { id } = await kidHere({ parent_name: 'Robert Sample-Test', pickup: JSON.stringify([{ name: 'Juan De Leon', phone: '', relation: 'Uncle' }, { name: 'Kim Sample', phone: '', relation: 'Aunt' }]), may_not: JSON.stringify([{ name: 'Pat Sample', note: '' }, { name: 'Rosa De La Cruz', note: '' }]) });
  assert.equal(words(await left(id, 'Kim Sample')), 'Pat Sample may NOT pick up Avery and has the same last name. Look at a photo ID. Is Kim Sample somebody else?');
  assert.equal(words(await left(id, 'Robert Sample-Test')), 'Pat Sample may NOT pick up Avery and has a name that is partly the same. Look at a photo ID. Is Robert Sample-Test somebody else?');
  assert.equal((await left(id, 'Juan De Leon')).status, 200);
});

test('undo keeps both lines, and only today', async () => {
  const { id, spotId } = await kidHere();
  assert.deepEqual(code(await ask(front, 'POST', `visits/${id}/undo`, { what: 'left' })), [409, 'changed']);
  await left(id, 'Casey Sample');
  const first = await ask(front, 'POST', `visits/${id}/undo`, { what: 'here' });
  assert.deepEqual([...code(first), words(first)], [409, 'undo_left_first', 'Avery was picked up. Undo that first.']);
  const undone = await ask(lead, 'POST', `visits/${id}/undo`, { what: 'left' });
  assert.equal(undone.status, 200);
  const { visit } = undone.body;
  assert.ok(visit.id !== id && visit.leftAt === null && visit.arrivedBy === 'coach@example.test');
  let [old, now] = await lines();
  assert.deepEqual([old.id, old.picked_up_by, old.released_by, old.undone_by, old.undone_what], [id, 'Casey Sample', 'front@example.test', 'lead@example.test', 'left']);
  assert.deepEqual([now.id, now.copied_from, +now.arrived_at], [visit.id, id, +old.arrived_at]);
  // The old line is closed. Pressing it says so and gives the one that counts.
  const stale = await left(id, 'Jordan Sample');
  assert.deepEqual([...code(stale), stale.body.visit.id], [409, 'changed', visit.id]);

  assert.deepEqual((await ask(front, 'POST', `visits/${visit.id}/undo`, { what: 'here' })).body, { visit: null });
  assert.deepEqual([...code(await ask(front, 'POST', `visits/${visit.id}/undo`, { what: 'here' }))], [409, 'changed']);
  assert.equal((await here(spotId)).status, 201);
  assert.equal((await lines()).length, 3);
  await pool.query(`update gn_visits set on_day = on_day - 1, arrived_at = arrived_at - interval '1 day' where undone_at is null`);
  const today = (await lines())[2].id;
  for (const [path, body] of [['undo', { what: 'here' }], ['left', { name: 'Jordan Sample' }]] as const) assert.deepEqual(code(await ask(front, 'POST', `visits/${today}/${path}`, body)), [409, 'day_over']);
});

test('a camp that is not today, one that was canceled, a child taken off, and the other location', async () => {
  const later = await putKid(await addDate({ on: [day(1), day(2)] }));
  const early = await here(later.spotId);
  assert.deepEqual([...code(early), words(early)], [409, 'not_today', 'This camp is not today.']);
  const { id, spotId, session } = await kidHere();
  assert.deepEqual(code(await here(spotId, verona)), [404, 'not_found']);
  assert.deepEqual(code(await left(id, 'Jordan Sample', verona)), [404, 'not_found']);
  assert.deepEqual(code(await ask(verona, 'POST', `visits/${id}/undo`, { what: 'here' })), [404, 'not_found']);
  const { version } = (await ask(front, 'GET', `sessions/${session}`)).body.kids[0];
  const off = await ask(front, 'POST', `spots/${spotId}/remove`, { version, reason: 'Went home sick' });
  assert.deepEqual([...code(off), words(off)], [409, 'still_here', 'Avery is here now. Press Picked up first.']);
  await left(id, 'Jordan Sample');
  assert.equal((await ask(front, 'POST', `spots/${spotId}/remove`, { version, reason: 'Went home sick' })).status, 200);
  assert.deepEqual(code(await here(spotId)), [409, 'changed']);
  const other = await putKid(await addDate({ kind: 'parent_night_out' }));
  await pool.query(`update gn_sessions set status = 'canceled' where kind = 'parent_night_out'`);
  assert.deepEqual(code(await here(other.spotId)), [409, 'canceled']);
});

test('After School and Parent Night Out on one day are two visits for one child', async () => {
  const { memberId } = await addStudent({ first: 'Avery' });
  const night = await addDate({ kind: 'parent_night_out', name: 'Parent Night Out' });
  const school = await ask(front, 'POST', 'visits', { program: 'after_school', memberId });
  assert.equal(school.status, 201, JSON.stringify(school.body));
  const { kidId } = school.body;
  assert.equal((await ask(front, 'POST', 'visits', { program: 'after_school', memberId })).status, 200);
  const spot = await ask(front, 'POST', `sessions/${night}/kids`, { key: 'press-night-01', memberId });
  assert.deepEqual([spot.status, spot.body.row.kid.kidId, spot.body.row.kid.visit], [201, kidId, null]);
  await left(school.body.visit.id, 'Jordan Sample');
  const evening = await here(spot.body.row.spotId);
  assert.equal(evening.status, 201);
  assert.deepEqual((await lines()).map(line => [line.program, line.left_at !== null]).sort(), [['after_school', true], ['session', false]]);
  assert.equal((await ask(front, 'GET', 'after-school')).body.pickedUp, 1);
});

test('the day is the day in Wisconsin, around midnight and on both clock changes', async () => {
  // Each is a camp day, the last minute of it, and the first minute after it.
  for (const [on, last, after] of [
    ['2027-01-18', '2027-01-19T05:59:00Z', '2027-01-19T06:00:00Z'], ['2027-03-13', '2027-03-14T05:59:00Z', '2027-03-14T06:00:00Z'], ['2027-03-14', '2027-03-15T04:59:00Z', '2027-03-15T05:00:00Z'],
    ['2027-11-06', '2027-11-07T04:59:00Z', '2027-11-07T05:00:00Z'], ['2027-11-07', '2027-11-08T05:59:00Z', '2027-11-08T06:00:00Z'],
  ]) {
    const session = await addDate({ on: [on] }), { spotId } = await putKid(session);
    assert.deepEqual(code(await here(spotId, front, new Date(after))), [409, 'not_today'], on);
    const made = await here(spotId, front, new Date(last));
    assert.equal(made.status, 201, on);
    assert.equal((await pool.query(`select on_day::text as d from gn_visits where id = $1`, [made.body.visit.id])).rows[0].d, on);
    const seen = (await ask(front, 'GET', `sessions/${session}`, {}, new Date(last))).body;
    assert.deepEqual([seen.on, seen.canCheckIn, seen.kids[0].kid.visit.id, seen.session.days], [on, true, made.body.visit.id, [{ on, start: '09:00', end: '16:00' }]]);
    const next = (await ask(front, 'GET', `sessions/${session}`, {}, new Date(after))).body;
    assert.deepEqual([next.canCheckIn, next.session.words], [false, 'This is over.']);
  }
});

test('a child who was picked up comes back the same day: a second line, and undo goes back step by step', async () => {
  const { id, spotId, session } = await kidHere();
  await left(id, 'Jordan Sample');
  // The old "Check in" from a page that is not new says who picked the child up. It starts nothing.
  const old = await here(spotId);
  assert.deepEqual([old.status, old.body.visit.id, old.body.visit.pickedUpBy], [200, id, 'Jordan Sample']);
  const back = () => ask(front, 'POST', 'visits', { program: 'session', spotId, again: id });
  const both = await Promise.all([back(), back()]);
  assert.deepEqual(both.map(one => one.status).sort(), [200, 201]);
  const again = both[0].body.visit;
  assert.deepEqual([again.id === id, again.leftAt, again.earlier.map((one: any) => [one.id, one.pickedUpBy])], [false, null, [[id, 'Jordan Sample']]]);
  const count = async () => (await ask(front, 'GET', `sessions/${session}`)).body.session.here;
  assert.deepEqual(await count(), { in: 1, pickedUp: 0 });
  const stuck = await ask(front, 'POST', `visits/${id}/undo`, { what: 'left' });
  assert.deepEqual(code(stuck), [409, 'came_back']);
  await left(again.id, 'Casey Sample');
  assert.deepEqual(await count(), { in: 0, pickedUp: 1 });
  const undone = (await ask(front, 'POST', `visits/${again.id}/undo`, { what: 'left' })).body.visit;
  assert.deepEqual([undone.leftAt, undone.earlier.length], [null, 1]);
  const before = (await ask(front, 'POST', `visits/${undone.id}/undo`, { what: 'here' })).body.visit;
  assert.deepEqual([before.id, before.pickedUpBy, before.earlier], [id, 'Jordan Sample', []]);
});

test('"Dad" cannot go on the "may NOT pick up" list, and the page says what to do', async () => {
  const { kidId } = await putKid(await addDate(), { first_name: 'Avery', staff_changed_at: null });
  const put = (mayNot: unknown[]) => ask(coach, 'POST', 'kids', { kidId, version: null, mayNot });
  for (const name of ['Dad', 'Avery’s dad', 'Uncle Pat', 'Pat']) {
    const said = await put([{ name }]);
    assert.deepEqual(code(said), [400, 'bad_name'], name);
    assert.match(words(said), /first and last name.*cannot stop anybody.*“Other note”\. Nothing was saved\./);
  }
  assert.equal((await put([{ name: 'Uncle Pat Example' }])).status, 200);
});

test('Parent Night Out ends after midnight: the list stays, the child is picked up and that can be undone, and nobody is checked in', async () => {
  const on = '2027-02-13', evening = new Date('2027-02-14T03:00:00Z'), after = new Date('2027-02-14T06:05:00Z'), morning = new Date('2027-02-14T16:00:00Z');
  const night = await addDate({ on: [on], kind: 'parent_night_out', name: 'Parent Night Out' });
  const [avery, blake] = [await putKid(night, { first_name: 'Avery' }), await putKid(night, { first_name: 'Blake' })];
  const visits = [];
  for (const kid of [avery, blake]) {
    const made = await here(kid.spotId, front, evening);
    assert.equal(made.status, 201);
    // The database writes the real time. These two came at 9 PM.
    await pool.query(`update gn_visits set arrived_at = $2 where id = $1`, [made.body.visit.id, evening]);
    visits.push(made.body.visit.id);
  }
  const list = async (now: Date) => (await ask(front, 'GET', 'sessions?side=goninja', {}, now)).body.sessions.map((one: any) => [one.id, one.late, one.here]);
  const roster = async (now: Date) => { const { body } = await ask(front, 'GET', `sessions/${night}`, {}, now); return [body.on, body.canCheckIn, body.canPickUp]; };
  assert.deepEqual([await list(evening), await roster(evening)], [[[night, 0, { in: 2, pickedUp: 0 }]], [on, true, true]]);
  assert.deepEqual([await list(after), await roster(after)], [[[night, 2, null]], [on, false, true]]);
  const gone = await ask(front, 'POST', `visits/${visits[0]}/left`, { name: 'Jordan Sample' }, after);
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.deepEqual([(await list(after))[0][1], await roster(after)], [1, [on, false, true]]);
  const undone = await ask(front, 'POST', `visits/${visits[0]}/undo`, { what: 'left' }, after);
  assert.deepEqual([undone.status, undone.body.visit.leftAt], [200, null]);
  assert.equal((await ask(front, 'POST', `visits/${undone.body.visit.id}/left`, { name: 'Jordan Sample' }, after)).status, 200);
  assert.deepEqual(code(await here(avery.spotId, front, after)), [409, 'not_today']);
  assert.deepEqual(code(await ask(front, 'POST', `visits/${visits[1]}/left`, { name: 'Jordan Sample' }, new Date('2027-02-14T15:01:00Z'))), [409, 'day_over']);
  assert.deepEqual([await list(morning), await roster(morning)], [[], [on, false, false]]);
});

test('after midnight a child who is still here cannot be taken off the list, as before midnight', async () => {
  const on = '2027-02-13', evening = new Date('2027-02-14T02:00:00Z'), after = new Date('2027-02-14T06:05:00Z');
  const night = await addDate({ on: [on], kind: 'parent_night_out', name: 'Parent Night Out' });
  const avery = await putKid(night, { first_name: 'Avery' });
  const visit = (await here(avery.spotId, front, evening)).body.visit.id;
  await pool.query(`update gn_visits set arrived_at = $2 where id = $1`, [visit, evening]);
  const { version } = (await ask(front, 'GET', `sessions/${night}`, {}, evening)).body.kids[0];
  const off = (now: Date) => ask(front, 'POST', `spots/${avery.spotId}/remove`, { version, reason: 'Wrong list' }, now);
  for (const now of [evening, after]) assert.deepEqual([...code(await off(now)), words(await off(now))], [409, 'still_here', 'Avery is here now. Press Picked up first.']);
  const list = (await ask(front, 'GET', `sessions/${night}`, {}, after)).body;
  assert.deepEqual([list.kids.length, list.canPickUp, list.session.late], [1, true, 1]);
  assert.equal((await ask(front, 'POST', `visits/${visit}/left`, { name: 'Jordan Sample' }, after)).status, 200);
  assert.equal((await off(after)).status, 200);
});

test('a child who was picked up and then taken off the list is not counted as picked up, so "not here yet" is right', async () => {
  const { id, spotId, session } = await kidHere();
  for (let n = 0; n < 4; n += 1) await putKid(session);
  await left(id, 'Jordan Sample');
  const view = async () => { const { session: one } = (await ask(front, 'GET', `sessions/${session}`)).body; return [one.taken, one.here]; };
  assert.deepEqual(await view(), [5, { in: 0, pickedUp: 1 }]);
  const { version } = (await ask(front, 'GET', `sessions/${session}`)).body.kids.find((row: any) => row.spotId === spotId);
  assert.equal((await ask(front, 'POST', `spots/${spotId}/remove`, { version, reason: 'Went home sick' })).status, 200);
  assert.deepEqual(await view(), [4, { in: 0, pickedUp: 0 }]);
  assert.equal((await lines()).length, 1);
});

test('one wrong letter, or a word in front of the name, does not let a barred person past', async () => {
  for (const [listed, person] of [['Pat Example', 'Pat Exampel'], ['Pat Smith', 'Pat Smyth'], ['Boyfriend Rick Stone', 'Rick S'], ['Son Tran', 'Son Tram'], ['Kim Lee', 'Kim Le'], ['Mai Wu', 'Mai Vu'], ['John Smith', 'Jon Smyth']]) {
    await clearGn();
    const { id, kidId } = await kidHere({ may_not: '[]', staff_changed_at: null });
    const put = await ask(lead, 'POST', 'kids', { kidId, version: null, mayNot: [{ name: listed, full: listed === 'Son Tran' }] });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const asked = await left(id, person, front, { parentSaidYes: true });
    assert.deepEqual([...code(asked), asked.body.near], [409, 'may_not_pick_up', [listed]], person);
    assert.deepEqual(code(await left(id, person, front, { parentSaidYes: true, isNot: [listed] })), [409, 'check_id']);
    const gone = await left(id, person, front, { parentSaidYes: true, isNot: [listed], idName: person });
    assert.deepEqual([gone.status, gone.body.visit?.idChecked, gone.body.visit?.idName], [200, [listed], person]);
  }
});

test('Marc Parent, Son Tran and My Nguyen go on the "may NOT pick up" list after one question, and "Older brother" does not', async () => {
  const session = await addDate();
  const { kidId } = await putKid(session, { first_name: 'Avery', staff_changed_at: null });
  const put = (name: string) => ask(lead, 'POST', 'kids', { kidId, version: null, mayNot: [{ name }] });
  for (const name of ['Older brother', 'Dads girlfriend', 'Court order', 'See note', 'No one', 'Pat Unknown', 'Papa Joe', 'Nana Sue', 'Mother in law', 'White truck', 'Call mom first', 'Avery parent', 'Avery Sample parent']) assert.deepEqual(code(await put(name)), [400, 'bad_name'], name);
  const asked = await put('The Nguyen');
  assert.deepEqual([...code(asked), asked.body.ask], [409, 'is_full_name', 'The Nguyen']);
  assert.match(words(asked), /^Is “The Nguyen” the person’s full name\?.*Nothing was saved\.$/);
  const names = ['Marc Parent', 'Son Tran', 'My Nguyen', 'The Nguyen', 'Marc A Parent', 'No Lee'];
  const saved = await ask(lead, 'POST', 'kids', { kidId, version: null, mayNot: names.map(name => ({ name, full: true })) });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  // The answer itself is not kept on the list, and "full" does not let "Papa Joe" in.
  const onFile = names.map(name => ({ name, note: '' }));
  assert.deepEqual(saved.body.kid.mayNot, onFile);
  // A name on file is not asked about again.
  const more = await ask(lead, 'POST', 'kids', { kidId, version: saved.body.kid.version, mayNot: [...onFile, { name: 'Pat Example' }] });
  assert.deepEqual([more.status, more.body.kid?.mayNot.length], [200, 7]);
  assert.deepEqual(code(await ask(lead, 'POST', 'kids', { kidId, version: more.body.kid.version, mayNot: [{ name: 'Papa Joe', full: true }] })), [400, 'bad_name']);
  // A new child, and a student, whose name is on the student's page.
  const typed = { first: 'Blake', last: 'Sample', age: 7, parentName: 'Jordan Sample', parentPhone: '(555) 010-0101' };
  assert.deepEqual(code(await ask(front, 'POST', `sessions/${session}/kids`, { key: newKey(), new: typed, facts: { mayNot: [{ name: 'Blake parent', full: true }] } })), [400, 'bad_name']);
  const { memberId } = await addStudent({ first: 'Rowan', last: 'Test' });
  assert.deepEqual(code(await ask(lead, 'POST', 'kids', { memberId, version: null, mayNot: [{ name: 'Rowan parent', full: true }] })), [400, 'bad_name']);
});

test('a barred parent called Son, My, The, No, or Tia with the last name of the child goes on the list, and is stopped at the door', async () => {
  for (const [name, last] of [['Son Nguyen', 'Nguyen'], ['My Nguyen', 'Nguyen'], ['The Nguyen', 'Nguyen'], ['Son Tran', 'Tran'], ['No Lee', 'Lee'], ['Tia Lopez', 'Lopez']]) {
    await clearGn();
    const { id, kidId } = await kidHere({ last_name: last, may_not: '[]', staff_changed_at: null });
    const put = (over: Record<string, unknown>) => ask(lead, 'POST', 'kids', { kidId, version: null, mayNot: [{ name, ...over }] });
    const asked = await put({});
    assert.deepEqual([...code(asked), asked.body.ask], [409, 'is_full_name', name]);
    assert.equal((await put({ full: true })).status, 200, name);
    assert.deepEqual(code(await left(id, name, front, { parentSaidYes: true, idName: name })), [409, 'may_not_pick_up'], name);
  }
});

test('Undo of a pickup and Take off, pressed at the same moment, never stop each other in the database', async () => {
  const session = await addDate();
  for (let round = 0; round < 15; round += 1) {
    const { kidId, spotId } = await putKid(session, { last_name: 'Round' + 'abcdefghijklmno'[round] });
    const { id } = (await here(spotId)).body.visit;
    assert.equal((await left(id, 'Jordan Sample')).status, 200);
    const { version } = (await ask(front, 'GET', `sessions/${session}`)).body.kids.find((row: any) => row.spotId === spotId);
    const [undo, off] = await Promise.all([ask(front, 'POST', `visits/${id}/undo`, { what: 'left' }), ask(lead, 'POST', `spots/${spotId}/remove`, { version, reason: 'Went home' })]);
    // One waits for the other, and is told in words.
    assert.ok([['200', '409,still_here'], ['409,off_list', '200']].some(([a, b]) => a === said(undo) && b === said(off)), `${said(undo)} and ${said(off)}`);
    assert.equal((await pool.query(`select 1 from gn_visits v where v.kid_id = $1 and v.undone_at is null and v.left_at is null and not exists (select 1 from gn_spots p where p.kid_id = v.kid_id and p.status = 'on')`, [kidId])).rowCount, 0);
  }
});

test('a pickup of a child who was taken off the list cannot be undone, until the child is added again', async () => {
  const { id, kidId, spotId, session } = await kidHere();
  assert.equal((await left(id, 'Jordan Sample')).status, 200);
  const { version } = (await ask(front, 'GET', `sessions/${session}`)).body.kids.find((row: any) => row.spotId === spotId);
  assert.equal((await ask(front, 'POST', `spots/${spotId}/remove`, { version, reason: 'Went home sick' })).status, 200);
  const undo = () => ask(front, 'POST', `visits/${id}/undo`, { what: 'left' });
  const stopped = await undo();
  assert.deepEqual([...code(stopped), words(stopped)], [409, 'off_list', 'Avery was taken off the list. Add Avery to the list again first, then press Undo.']);
  assert.deepEqual((await ask(front, 'GET', `sessions/${session}`)).body.session.here, { in: 0, pickedUp: 0 });
  assert.equal((await lines()).length, 1);
  assert.equal((await ask(front, 'POST', `sessions/${session}/kids`, { key: newKey(), kidId })).status, 201);
  assert.equal((await undo()).status, 200);
  assert.deepEqual((await ask(front, 'GET', `sessions/${session}`)).body.session.here, { in: 1, pickedUp: 0 });
});

const PAT = JSON.stringify([{ name: 'Pat Example', note: 'Court paper' }]);
const onList = (name: string, over: Record<string, unknown> = {}) => JSON.stringify([{ name, phone: '', relation: '', ...over }]);

test('"Dad" or "Mike" on file approves nobody while somebody may NOT pick up: the page asks for the name on the photo ID', async () => {
  for (const [name, barred] of [['Dad', 'Pat Example'], ['Mike', 'Michael Example'], ['Bill', 'William Example'], ['Grandpa', 'Bill Example'], ['Grandpa Bill', 'Pat Example'], ['Uncle Mike', 'Pat Example'], ['Avery’s dad', 'Pat Example'], ['Mike E', 'Pat Test']]) {
    for (const where of ['pickup', 'parent']) {
      await clearGn();
      const { id, session } = await kidHere({ may_not: JSON.stringify([{ name: barred, note: '' }]), ...(where === 'pickup' ? { pickup: onList(name) } : { parent_name: name }) });
      const { kid } = (await ask(front, 'GET', `sessions/${session}`)).body.kids[0];
      assert.equal((where === 'pickup' ? kid.pickup : kid.parents)[0].askId, 'no_name', name);
      for (const over of [{}, { parentSaidYes: true }]) {
        const asked = await left(id, name, front, over);
        assert.deepEqual([...code(asked), asked.body.needId, asked.body.noName], [409, 'check_id', true, true], name);
        assert.equal(words(asked), `Somebody may NOT pick up Avery, and “${name}” does not say who this is. Look at this person’s photo ID first.`);
      }
      // "Dad" is not a name on a photo ID either, and the barred person is still stopped.
      assert.equal((await left(id, name, front, { parentSaidYes: true, idName: name })).status, name === 'Mike E' ? 200 : 400, name);
      if (name === 'Mike E') continue;
      assert.deepEqual(code(await left(id, barred, front, { parentSaidYes: true, idName: barred })), [409, 'may_not_pick_up']);
      assert.deepEqual(code(await left(id, 'Robin Park', front, { idName: 'Robin Park' })), [409, 'not_on_list']);
      const { visit } = (await left(id, 'Robin Park', front, { parentSaidYes: true, idName: 'Robin Park' })).body;
      assert.deepEqual([visit.how, visit.idName], ['parent_said_yes', 'Robin Park']);
    }
  }
  // With nobody barred nothing is different.
  for (const over of [{ pickup: onList('Dad') }, { parent_name: 'Dad' }, { pickup: onList('Dad', { by: 'front@example.test', at: new Date().toISOString() }) }]) {
    await clearGn();
    const { id, session } = await kidHere({ may_not: '[]', ...over });
    const { kid } = (await ask(front, 'GET', `sessions/${session}`)).body.kids[0];
    for (const person of [...kid.parents, ...kid.pickup]) assert.deepEqual([person.askId, person.added], [undefined, undefined]);
    assert.deepEqual((await left(id, 'Dad')).body.visit?.idName, null);
  }
});

test('a name that can be a word too, like Marc Parent or Mike Cousin, needs the ID once and no yes from the parent', async () => {
  for (const name of ['Marc Parent', 'Mike Cousin', 'My Nguyen']) {
    await clearGn();
    const { id } = await kidHere({ pickup: onList(name) });
    assert.deepEqual(code(await left(id, name)), [409, 'check_id'], name);
    const { visit } = (await left(id, name, front, { idName: name })).body;
    assert.deepEqual([visit?.how, visit?.idName], ['pickup', name]);
  }
});

test('while somebody may NOT pick up, a coach cannot add or rename anybody on the pickup list, and can change a phone number', async () => {
  const { kidId, id } = await kidHere({ may_not: JSON.stringify([{ name: 'Kim Lee', note: '' }]), staff_changed_at: null });
  const casey = { name: 'Casey Sample', phone: '', relation: 'Aunt' };
  const put = (who: typeof coach, pickup: unknown[], version: unknown = null, over = {}) => ask(who, 'POST', 'kids', { kidId, version, pickup, ...over });
  for (const pickup of [[casey, { name: 'Kim Li' }], [{ ...casey, name: 'Kim Li' }], [{ ...casey, name: 'Casey' }]]) {
    const no = await put(coach, pickup);
    assert.deepEqual([...code(no), words(no)], [403, 'forbidden', 'Somebody may NOT pick up this child. Only the front desk can add a person or change a name on the pickup list. Nothing was saved.']);
  }
  assert.deepEqual(code(await left(id, 'Kim Li', coach, { parentSaidYes: true })), [409, 'check_id']);
  const phone = await put(coach, [{ ...casey, phone: '5550100112' }]);
  assert.deepEqual([phone.status, phone.body.kid?.pickup[0].phone, phone.body.kid?.pickup[0].added], [200, '(555) 010-0112', undefined], JSON.stringify(phone.body));
  assert.equal((await put(front, [casey, { name: 'Kim Li' }], phone.body.kid.version)).status, 200);
  // A name that goes on "May NOT" in the same save counts, and so does one on another entry of the child.
  await clearGn();
  const free = await putKid(await addDate(), { first_name: 'Blake', staff_changed_at: null });
  assert.deepEqual(code(await ask(coach, 'POST', 'kids', { kidId: free.kidId, version: null, pickup: [{ name: 'Kim Li' }], mayNot: [{ name: 'Kim Lee' }] })), [403, 'forbidden']);
  await putKid(await addDate({ locationId: 'goninjaV' }), { location_id: 'goninjaV', first_name: 'Blake', may_not: PAT });
  assert.deepEqual(code(await ask(coach, 'POST', 'kids', { kidId: free.kidId, version: null, pickup: [{ name: 'Kim Li' }] })), [403, 'forbidden']);
  // With nobody barred a coach can, as before.
  await clearGn();
  const open = await putKid(await addDate(), { first_name: 'Cleo', staff_changed_at: null });
  assert.equal((await ask(coach, 'POST', 'kids', { kidId: open.kidId, version: null, pickup: [{ name: 'Kim Li' }] })).status, 200);
});

test('somebody put on the pickup list today needs the photo ID today, not the next day, and who added them is shown', async () => {
  const { kidId, id, session, spotId } = await kidHere({ staff_changed_at: null });
  const casey = { name: 'Casey Sample', phone: '', relation: 'Aunt' };
  const saved = await ask(front, 'POST', 'kids', { kidId, version: null, pickup: [casey, { name: 'Robin Park', relation: 'Neighbor' }] });
  const [old, fresh] = saved.body.kid.pickup;
  assert.deepEqual([old.added, old.askId, fresh.added.by, fresh.askId], [undefined, undefined, 'Sam Test', 'new']);
  const asked = await left(id, 'Robin Park', lead, { parentSaidYes: true });
  assert.deepEqual([...code(asked), words(asked), asked.body.noName], [409, 'check_id', 'Somebody may NOT pick up Avery, and Robin Park was put on file today. Look at this person’s photo ID first.', undefined]);
  // A new phone number by somebody else keeps who added the name. The history has it too.
  const phone = await ask(lead, 'POST', 'kids', { kidId, version: saved.body.kid.version, pickup: [casey, { name: 'Robin Park', phone: '5550100112', relation: 'Neighbor' }] });
  assert.deepEqual(phone.body.kid.pickup[1].added, fresh.added);
  assert.equal((await history('gn_kid')).filter(row => row.text === 'Changed who can pick up.')[0].by, 'front@example.test');
  const { visit } = (await left(id, 'Robin Park', front, { idName: 'Robin Park' })).body;
  assert.deepEqual([visit.how, visit.idName], ['pickup', 'Robin Park']);
  // Another name for the same person is a new name.
  const renamed = await ask(lead, 'POST', 'kids', { kidId, version: phone.body.kid.version, pickup: [{ ...casey, name: 'Casey Test' }, { name: 'Robin Park', phone: '5550100112', relation: 'Neighbor' }] });
  assert.deepEqual([renamed.body.kid.pickup[0].added.by, renamed.body.kid.pickup[0].askId], ['Alex Test', 'new']);
  // The next day the list is the approval again.
  await pool.query(`update gn_kids set pickup = (select jsonb_agg(x || jsonb_build_object('at', now() - interval '1 day')) from jsonb_array_elements(pickup) x) where id = $1`, [kidId]);
  const { kid } = (await ask(front, 'GET', `sessions/${session}`)).body.kids[0];
  assert.deepEqual([kid.pickup[1].askId, kid.pickup[1].added.by], [undefined, 'Sam Test']);
  const back = await ask(front, 'POST', 'visits', { program: 'session', spotId, again: visit.id });
  assert.equal((await left(back.body.visit.id, 'Robin Park')).body.visit?.idName, null);
});

test('a night that ends after midnight is one day: who was put on the list that evening still needs the ID', async () => {
  const { kidId, id } = await kidHere({ staff_changed_at: null });
  await pool.query(`update gn_kids set pickup = $2 where id = $1`, [kidId, onList('Robin Park', { by: 'front@example.test', at: new Date().toISOString() })]);
  const late = new Date(Date.now() + 86_400_000);
  // The next morning by the clock, for a child who came this evening.
  await pool.query(`update gn_visits set arrived_at = $2 where id = $1`, [id, new Date(+late - 3_600_000)]);
  assert.deepEqual(code(await ask(front, 'POST', `visits/${id}/left`, { name: 'Robin Park' }, late)), [409, 'check_id']);
});

test('a parent typed or renamed today needs the ID too, also after two entries were put together', async () => {
  const { kidId, id } = await kidHere({ staff_changed_at: null });
  const parent = await ask(front, 'POST', 'kids', { kidId, version: null, parentName: 'Robin Park' });
  assert.deepEqual([parent.body.kid.parents[0].askId, parent.body.kid.parents[0].added.by], ['new', 'Sam Test']);
  assert.deepEqual(code(await left(id, 'Robin Park', front, { parentSaidYes: true })), [409, 'check_id']);
  // A new entry with another parent, put together with this one: that parent comes along, with the day.
  const typed = { first: 'Avery', last: 'Sample', age: 7, parentName: 'Kim Li', parentPhone: '(555) 010-0155' };
  const made = await ask(front, 'POST', `sessions/${await addDate()}/kids`, { key: newKey(), new: typed, sameChildOk: true });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const joined = await ask(front, 'POST', 'kids/same', { one: { kidId }, other: { kidId: made.body.row.kid.kidId }, same: true });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const kim = [...joined.body.kid.pickup, ...joined.body.kid.parents].find((one: any) => one.name === 'Kim Li');
  assert.deepEqual([kim.askId, kim.added.by], ['new', 'Sam Test']);
  assert.deepEqual(code(await left(id, 'Kim Li')), [409, 'check_id']);
});

test('the pickup names of the student page follow the same rule: today’s needs the ID, a coach or a parent cannot add one, and a parent is not told why', async () => {
  const { memberId, familyId } = await addStudent({ first: 'Avery' });
  const checked = await ask(front, 'POST', 'visits', { program: 'after_school', memberId });
  const pickup = (firstName: string, lastName: string) => ({ kind: 'pickup', firstName, lastName, memberId });
  const put = (who: any, contacts: unknown[]) => replaceContacts(pool as any, who, familyId, { contacts }).then(() => 'saved', (err: any) => `${err.status} ${err.message}`);
  const coachHere = { ...coach, locationIds: ['goninjaW'] };
  assert.equal(await put(coachHere, [pickup('Casey', 'Sample')]), 'saved');
  await pool.query(`update gn_kids set may_not = $2 where id = $1`, [checked.body.kidId, PAT]);
  assert.match(await put(coachHere, [pickup('Casey', 'Sample'), pickup('Kim', 'Li')]), /^403 Somebody may NOT pick up this child\. Only the front desk/);
  assert.equal(await put(coachHere, [pickup('Casey', 'Sample')]), 'saved');
  assert.equal(await put(both, [pickup('Casey', 'Sample'), pickup('Robin', 'Park')]), 'saved');
  const edit = async (who: any, firstName: string) => { const contact = (await pool.query(`select id from member_contacts where first_name = 'Casey'`)).rows[0].id; return handleStaffContacts({ method: 'PATCH', parts: ['v1', 'desk', 'members', memberId, 'contacts', contact], actor: who, body: { firstName, phone: '6085550112' }, pool: pool as any }).then(() => 'saved', (err: any) => err.status); };
  assert.deepEqual([await edit(coachHere, 'Kim'), await edit(coachHere, 'Casey')], [403, 'saved']);
  const family = { ...coach, role: 'guardian', platformRole: 'family', familyIds: [familyId], locationIds: [] } as any;
  const said = await guardPagePickup(pool as any, family, familyId, [{ name: 'Kim Li', memberId }]).then(() => '', (err: any) => err.message);
  assert.equal(said, 'Ask the front desk to change who can pick up. Nothing was saved.');
  assert.deepEqual(code(await left(checked.body.visit.id, 'Robin Park')), [409, 'check_id']);
  await pool.query(`update member_contacts set updated_at = now() - interval '2 days'`);
  assert.equal((await left(checked.body.visit.id, 'Robin Park')).status, 200);
  // A lead gave the parent on the student page another name today.
  await ask(front, 'POST', `visits/${checked.body.visit.id}/undo`, { what: 'left' });
  const open = (await lines()).find(line => !line.undone_at)!.id;
  await pool.query(`insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value) select 'lead@example.test', 'staff', 'staff', 'guardian.edit', 'guardian', guardian_id, family_id, 'firstName', 'Lou', 'Jordan' from guardian_families where family_id = $1`, [familyId]);
  assert.deepEqual(code(await left(open, 'Jordan Sample')), [409, 'check_id']);
  assert.equal((await left(open, 'Jordan Sample', front, { idName: 'Jordan Sample' })).body.visit?.how, 'parent');
});
