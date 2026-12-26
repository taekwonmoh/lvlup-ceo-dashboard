/** The After School list: who is on it, what is on file, and what each login may see. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { addDate, addStudent, ask, clearGn, closeGn, coach, code, day, front, history, lead, openGn, owner, pool, putKid } from './gn-desk.ts';

before(() => openGn('crm_after_school'));
after(closeGn);
beforeEach(clearGn);

// A Tuesday in the middle of the school year, 3 PM in Wisconsin.
const NOW = new Date('2027-01-19T21:00:00Z');
const list = async (who = owner, search = '', now = NOW) => (await ask(who, 'GET', 'after-school' + search, {}, now)).body;
const save = (body: Record<string, unknown>, who = front) => ask(who, 'POST', 'kids', body, NOW);

test('$129, $119, and $109, a sibling, one who starts later, and one whose last day passed', async () => {
  const usual = await addStudent({ first: 'Avery', cents: 12900, next: '2027-01-26' });
  await addStudent({ first: 'Blake', familyId: usual.familyId, membershipId: usual.membershipId });
  const also = await addStudent({ first: 'Cameron', cents: 11900, next: '2027-01-26' });
  await addStudent({ first: 'Cameron', familyId: also.familyId, locationId: 'waunakee', plan: 'Standard' });
  await addStudent({ first: 'Devon', cents: 10900, next: '2027-01-26' });
  await addStudent({ first: 'Emery', startsOn: '2027-02-01', next: '2027-02-02' });
  await addStudent({ first: 'Finley', endsOn: '2027-01-18' });
  await addStudent({ first: 'Harper', endsOn: '2027-01-19', next: '2027-01-26' });
  await addStudent({ first: 'Jules', plan: 'Ninja Class' });
  // The billing line decides, also when the membership has another name. Without a line, the membership does.
  await addStudent({ first: 'Kit', plan: 'Standard', line: 'Afterschool Program', next: '2027-01-26' });
  await addStudent({ first: 'Lee', plan: 'After-School', line: null, cents: 12900, endsOn: null });
  const gone = await addStudent({ first: 'Morgan' });
  await pool.query(`update members set status = 'cancelled' where id = $1`, [gone.memberId]);
  const page = await list();
  assert.deepEqual([page.on, page.canCheckIn, page.count, page.here, page.pickedUp], ['2027-01-19', true, 7, 0, 0]);
  assert.deepEqual(page.kids.map((kid: any) => [kid.first, kid.tuition.weeklyCents, kid.tuition.nextBillOn, kid.lastDay, kid.startsLater, kid.comesToday, kid.tuition.sharedWith]), [
    ['Avery', 12900, '2027-01-26', '2027-06-09', false, true, ['Blake']], ['Blake', 12900, '2027-01-26', '2027-06-09', false, true, ['Avery']], ['Cameron', 11900, '2027-01-26', '2027-06-09', false, true, []],
    ['Devon', 10900, '2027-01-26', '2027-06-09', false, true, []], ['Emery', 12900, '2027-02-02', '2027-06-09', true, false, []], ['Harper', 12900, null, '2027-01-19', false, true, []],
    ['Kit', 12900, '2027-01-26', '2027-06-09', false, true, []], ['Lee', 12900, null, null, false, true, []]]);
  assert.deepEqual(code(await ask(owner, 'GET', 'after-school?locationId=goninjaV')), [404, 'no_after_school']);
});

test('nothing on file stays empty, both sources are shown, and "none" on the student page is not an answer', async () => {
  await addStudent({ first: 'Avery', medical: 'None', restrictions: 'n/a' });
  const { memberId, familyId } = await addStudent({ first: 'Blake', medical: 'Peanuts', restrictions: 'Peanuts' });
  const sister = await addStudent({ first: 'Cameron', familyId, plan: null });
  const contact = (kind: string, first: string, member: string | null) => pool.query(`insert into member_contacts (family_id, member_id, kind, first_name, last_name, phone, relationship) values ($1, $2, $3, $4, 'Sample', '(555) 010-0103', 'Grandparent')`, [familyId, member, kind, first]);
  await contact('pickup', 'Lee', null);
  await contact('pickup', 'Kit', sister.memberId);
  await contact('emergency', 'Robin', memberId);
  const [avery, blake] = (await list(front)).kids;
  assert.deepEqual([avery.kidId, avery.version, avery.allergies, avery.noAllergiesOn, avery.pickup, avery.mayNot, avery.emergency, avery.grade, avery.days], [null, null, [], null, [], [], [], null, null]);
  assert.deepEqual(blake.allergies, [{ text: 'Peanuts', from: 'student' }]);
  assert.deepEqual(blake.pickup, [{ name: 'Lee Sample', phone: '(555) 010-0103', relation: 'Grandparent', from: 'student' }]);
  assert.deepEqual(blake.emergency.map((one: any) => one.name), ['Robin Sample']);

  // The first save makes the row. Go Ninja writes only its own part.
  const saved = await save({ memberId, version: null, grade: '2nd', arrives: 'Bus 12', days: ['wed', 'mon'], allergies: 'Bee stings', pickup: [{ name: 'Casey Sample', phone: '555 010 0102', relation: 'Aunt' }] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const { kid } = saved.body;
  assert.deepEqual([kid.grade, kid.arrives, kid.days, kid.allergies.map((one: any) => one.from), kid.pickup.map((one: any) => one.from)], ['2nd', 'Bus 12', ['mon', 'wed'], ['student', 'goninja'], ['student', 'goninja']]);
  assert.equal((await pool.query(`select medical_notes from members where id = $1`, [memberId])).rows[0].medical_notes, 'Peanuts');
  assert.equal((await list(front)).kids[1].comesToday, false);
  const no = await save({ kidId: kid.kidId, version: kid.version, noAllergies: true });
  assert.deepEqual([...code(no), no.body.error.message], [409, 'has_allergies', 'The student’s page says: Peanuts. Change it there. Nothing was saved.']);

  // A parent said there are none: the date is kept, and an allergy written later takes it away.
  const clear = (await save({ memberId: avery.memberId, version: null, noAllergies: true })).body.kid;
  assert.deepEqual([clear.allergies, clear.noAllergiesOn], [[], '2027-01-19']);
  assert.equal((await pool.query(`select no_allergies_by from gn_kids where id = $1`, [clear.kidId])).rows[0].no_allergies_by, 'front@example.test');
  const milk = (await save({ kidId: clear.kidId, version: clear.version, allergies: 'Milk' })).body.kid;
  assert.deepEqual([milk.allergies, milk.noAllergiesOn], [[{ text: 'Milk', from: 'goninja' }], null]);
  assert.deepEqual(code(await save({ kidId: clear.kidId, version: milk.version, allergies: 'none' })), [400, 'say_no_allergies']);
  const lines = await history('gn_kid');
  assert.deepEqual([lines[0].by, lines[0].text], ['front@example.test', 'Changed allergies and medical, who can pick up, grade, how they get here, days.']);
  assert.deepEqual(lines[2].detail.changes.allergies, { from: null, to: 'Milk' });
});

test('two people change one child: the second is shown what is there now', async () => {
  const { memberId } = await addStudent({ first: 'Avery' });
  const both = await Promise.all([save({ memberId, version: null, grade: '2nd' }), save({ memberId, version: null, grade: '3rd' }, lead)]);
  const [won, lost] = both[0].status === 200 ? both : [both[1], both[0]];
  assert.deepEqual([won.status, ...code(lost), lost.body.kid.grade], [200, 409, 'changed', won.body.kid.grade]);
  assert.equal((await pool.query(`select 1 from gn_kids`)).rowCount, 1);
  // A child who was only checked in has nothing written, so an open form still saves.
  const other = await addStudent({ first: 'Blake', startsOn: '2026-09-01', endsOn: null });
  assert.equal((await ask(front, 'POST', 'visits', { program: 'after_school', memberId: other.memberId })).status, 201);
  assert.equal((await save({ memberId: other.memberId, version: null, grade: '4th' })).status, 200);
});

test('anybody adds a name to the "may NOT pick up" list, and only a manager takes one off or changes it', async () => {
  const { memberId } = await addStudent();
  const put = (version: string | null, mayNot: unknown, who = coach) => save({ memberId, version, mayNot }, who);
  const pat = { name: 'Pat Sample', note: 'Court paper' }, kim = { name: 'Kim Test', note: '' };
  const one = (await put(null, [pat])).body.kid;
  const two = (await put(one.version, [pat, kim])).body.kid;
  assert.deepEqual(two.mayNot, [pat, kim]);
  for (const next of [[], [kim], [{ ...pat, note: 'Fine now' }, kim], [{ ...pat, name: 'Pat Other' }, kim]]) {
    for (const who of [coach, front]) assert.deepEqual(code(await put(two.version, next, who)), [403, 'forbidden'], JSON.stringify(next));
  }
  assert.deepEqual((await put(two.version, [kim], lead)).body.kid.mayNot, [kim]);
  const last = (await history('gn_kid')).at(-1)!;
  assert.deepEqual([last.by, last.detail.changes.may_not.from.length, last.detail.changes.may_not.to.length], ['lead@example.test', 2, 1]);
});

test('what was typed is checked, and a student’s name is changed on the student’s page', async () => {
  const { memberId } = await addStudent();
  for (const [body, want] of [
    [{ days: ['sat'] }, 'bad_days'], [{ days: 'mon' }, 'bad_days'], [{ grade: 'x'.repeat(21) }, 'too_long'], [{ pickup: Array(11).fill({ name: 'Kim Test' }) }, 'too_long'], [{ pickup: [{ name: '' }] }, 'bad_name'],
    [{ emergencyPhone: '123' }, 'bad_phone'], [{ waiverOn: '2027-01-20' }, 'bad_date'], [{ waiverOn: '2027-02-30' }, 'bad_date'], [{ first: 'Other' }, 'bad_child'], [{ parentEmail: 'x' }, 'bad_email'], [{ allergies: 'Milk', noAllergies: true }, 'bad_allergies'],
  ] as const) assert.deepEqual(code(await save({ memberId, version: null, ...body })), [400, want], JSON.stringify(body));
  assert.equal((await pool.query(`select 1 from gn_kids`)).rowCount, 0);
  const camp = await putKid(await addDate(), { age: 7 });
  assert.deepEqual(code(await save({ kidId: camp.kidId, version: 'old', age: 18 })), [400, 'bad_age']);
});

test('the price and a declined card only show on a login that may see billing', async () => {
  const { scheduleId, membershipId } = await addStudent({ first: 'Avery', next: '2027-01-26' });
  const run = (await pool.query(`insert into recurring_billing_runs (run_date, mode, triggered_by) values ('2027-01-19', 'live', 'cron') returning id`)).rows[0].id;
  await pool.query(`insert into recurring_billing_items (run_id, schedule_id, bill_date, location_id, membership_id, amount_cents, fee_cents, total_cents, status, live_claim, reason) values ($1, $2, '2027-01-19', 'goninjaW', $3, 12900, 0, 12900, 'declined', true, 'Declined.')`, [run, scheduleId, membershipId]);
  for (const who of [owner, lead]) assert.deepEqual((await list(who)).kids[0].tuition, { weeklyCents: 12900, nextBillOn: '2027-01-26', declined: true, sharedWith: [] });
  const seen = await list(coach);
  assert.deepEqual([seen.may, seen.kids[0].tuition, seen.kids[0].parents[0].email], [{ facts: true, same: false, takeOffMayNot: false, pickupNames: false, money: false }, null, undefined]);
  assert.ok(!JSON.stringify(seen).includes('12900'));
  assert.ok((await list(front)).kids[0].parents[0].email);
});

test('an earlier day, a weekend, and a child whose membership ended while they were here', async () => {
  const { memberId, membershipId } = await addStudent({ first: 'Avery', startsOn: '2026-09-01', endsOn: null });
  const { body } = await ask(front, 'POST', 'visits', { program: 'after_school', memberId });
  await pool.query(`update memberships set status = 'cancelled' where id = $1`, [membershipId]);
  const today = await list(front, '', new Date());
  assert.deepEqual([today.kids.map((kid: any) => kid.first), today.here, today.kids[0].visit.id], [['Avery'], 1, body.visit.id]);
  assert.equal((await ask(front, 'POST', `visits/${body.visit.id}/left`, { name: 'Jordan Sample' })).status, 200);
  const before = await list(front, `?on=${day(-1)}`, new Date());
  assert.deepEqual([before.on, before.canCheckIn, before.kids.length], [day(-1), false, 0]);
  for (const on of [day(1), day(-61), 'x']) assert.equal((await ask(front, 'GET', `after-school?on=${on}`)).status, 400);
  await addStudent({ first: 'Blake' });
  assert.equal((await list(front, '', new Date('2027-01-23T21:00:00Z'))).kids.find((kid: any) => kid.first === 'Blake').comesToday, false);
});

test('a no-school day: nobody comes to After School, the camp is named, and a child who came anyway stays on the list', async () => {
  const on = '2027-01-18', now = new Date('2027-01-18T15:00:00Z');
  const { memberId } = await addStudent({ first: 'Avery' });
  await addStudent({ first: 'Blake' });
  const come = (body: any) => body.kids.filter((kid: any) => kid.comesToday).length;
  const seen = await list(front, '', now);
  assert.deepEqual([seen.camp, come(seen)], [null, 2]);
  await addDate({ on: [on], locationId: 'goninjaV' });
  await addDate({ on: [on], kind: 'parent_night_out', name: 'Parent Night Out' });
  assert.deepEqual([(await list(front, '', now)).camp, come(await list(front, '', now))], [null, 2]);
  const id = await addDate({ on: [on] });
  const day = await list(front, '', now);
  assert.deepEqual([day.camp, come(day), day.kids.length], [{ id, name: 'No School Day Camp' }, 0, 2]);
  assert.equal((await ask(front, 'POST', 'visits', { program: 'after_school', memberId }, now)).status, 201);
  assert.deepEqual([(await list(front, '', now)).here], [1]);
  await pool.query(`update gn_sessions set status = 'canceled' where id = $1`, [id]);
  assert.equal((await list(front, '', now)).camp, null);
  await pool.query(`update gn_sessions set status = 'on' where id = $1`, [id]);
  await pool.query(`update gn_settings set camps_on = false where location_id = 'goninjaW'`);
  assert.equal((await list(front, '', now)).camp, null);
});
