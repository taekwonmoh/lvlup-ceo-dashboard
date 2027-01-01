/** A family books a free first class on the website: leads, spots, repeats, races, and what the answers may say. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { firstClassKit, SECRET, type Kit } from './first-class-kit.ts';
import { formStamp } from '../src/first-class.ts';

let kit: Kit;
before(async () => { kit = await firstClassKit('crm_fc_book'); });
beforeEach(() => kit.wipe());
after(() => kit.pool.end());
const mine = (link: string, step = '', body = {}) => kit.api('POST', '/v1/public/first-classes/mine' + step, { link, ...body });

test('one press makes one lead with the class, the program, the source and the ad tags', async () => {
  const id = await kit.klass();
  const got = await kit.book([{ first: 'Ava', last: 'Example', classId: id }], { note: 'Shy at first', from: { page: '/ad/verona', utm_source: 'facebook', utm_campaign: 'spring', fbclid: 'abc123' } });
  assert.equal(got.status, 200, got.text);
  assert.equal(got.json.again, false);
  assert.deepEqual(got.json.told, { email: false, text: false }, 'nothing was sent, so nothing is claimed');
  assert.equal(got.json.waiver, 'at_school', 'the sample waiver is never offered');
  assert.deepEqual(Object.keys(got.json.classes[0]).sort(), ['endsAt', 'link', 'program', 'startsAt', 'student']);
  const lead = await kit.one(`select l.*, trial_on::text as day, (select (starts_at at time zone 'America/Chicago')::date::text from class_sessions where id = $1) as class_day from leads l`, [id]);
  assert.equal(lead.child_name, 'Ava Example');
  assert.equal(lead.guardian_name, 'Dana Example');
  assert.equal(lead.phone, '+16085550100');
  assert.equal(lead.pipeline_status, 'trial_booked');
  assert.equal(lead.day, lead.class_day);
  assert.equal(lead.note, 'Shy at first');
  assert.equal(lead.text_consent_at, null);
  assert.equal(lead.utm.utm_source, 'facebook');
  const booking = await kit.one(`select kind, status, confirmed_at from bookings`);
  assert.deepEqual(booking, { kind: 'trial', status: 'booked', confirmed_at: null });
});

test('several children are all booked, or none are', async () => {
  const a = await kit.klass(); const full = await kit.klass({ capacity: 1 });
  await kit.book([{ classId: full, first: 'Zed' }], { parent: { phone: '6085550199', email: 'zed@example.test' } });
  const got = await kit.book([{ classId: a }, { first: 'Ben', classId: full }]);
  assert.equal(got.status, 409);
  assert.equal(got.json.error, 'spot_taken');
  assert.equal(got.json.student, 1);
  assert.equal(await kit.count(`bookings`), 1);
  assert.equal(await kit.count(`first_class_requests where kind = 'unfinished' and cardinality(lead_ids) = 2`), 1, 'staff can call them');
  const fine = await kit.book([{ classId: a }, { first: 'Ben', classId: a }]);
  assert.equal(fine.status, 200, fine.text);
  assert.equal(fine.json.classes.length, 2);
  assert.equal(await kit.count(`leads where email = 'dana@example.test'`), 2);
});

test('the same key later turns an unfinished request into the booking', async () => {
  const full = await kit.klass({ capacity: 1 }); const free = await kit.klass();
  await kit.book([{ classId: full, first: 'Zed' }], { parent: { phone: '6085550199', email: 'zed@example.test' } });
  const form = kit.form([{ classId: full }]);
  assert.equal((await kit.api('POST', '/v1/public/first-classes/book', form)).status, 409);
  const got = await kit.api('POST', '/v1/public/first-classes/book', { ...form, students: [{ ...form.students[0], classId: free }] });
  assert.equal(got.status, 200, got.text);
  assert.equal(await kit.count(`first_class_requests where kind = 'unfinished'`), 0);
  assert.equal(await kit.count(`leads`), 2);
});

test('a double press, a lost answer, and two tabs never make two of anything', async () => {
  const id = await kit.klass();
  const form = kit.form([{ classId: id }]);
  const send = (body: unknown) => kit.api('POST', '/v1/public/first-classes/book', body);
  const both = await Promise.all([send(form), send(form)]);
  assert.deepEqual(both.map(row => row.status), [200, 200], both.map(row => row.text).join());
  assert.equal(both[0].json.classes[0].link, both[1].json.classes[0].link);
  assert.equal(both[0].json.event, both[1].json.event);
  const third = await send(form);
  assert.equal(third.json.again, true);
  const tabs = await Promise.all([kit.book([{ classId: id }]), kit.book([{ classId: id }])]);
  for (const tab of tabs) {
    assert.equal(tab.status, 200, tab.text);
    assert.equal(tab.json.again, false, 'saying otherwise would tell a stranger the child is known');
    assert.equal(tab.json.event, both[0].json.event);
  }
  assert.equal(await kit.count(`leads`), 1);
  assert.equal(await kit.count(`bookings`), 1);
});

test('two families cannot both take the last spot', async () => {
  const id = await kit.klass({ capacity: 1 });
  const got = await Promise.all([1, 2].map(n => kit.book([{ first: 'Kid' + 'ab'[n - 1], classId: id }], { parent: { phone: `608555010${n}`, email: `p${n}@example.test` } })));
  assert.deepEqual(got.map(row => row.status).sort(), [200, 409]);
  assert.equal(await kit.count(`bookings where status = 'booked'`), 1);
});

test('the answer is the same shape for a family we know and one we do not', async () => {
  const id = await kit.klass();
  await kit.pool.query(`insert into leads (location_id, guardian_name, email, phone, child_name, source) values ('verona', 'Dana Example', 'dana@example.test', '(608) 555-0100', 'Ava Example', 'facebook')`);
  const known = await kit.book([{ classId: id }]);
  const other = await kit.book([{ classId: id, first: 'New' }], { parent: { phone: '6085550177', email: 'new@example.test' } });
  assert.deepEqual(Object.keys(known.json), Object.keys(other.json));
  assert.deepEqual(Object.keys(known.json.classes[0]), Object.keys(other.json.classes[0]));
  for (const text of [known.text, other.text]) assert.doesNotMatch(text, /Dana|Ava|example\.test|555-?01\d\d/);
  assert.equal(await kit.count(`leads`), 2, 'Ava and Ava Example are one child');
});

test('an ad lead with no child name is taken once, and lost or enrolled leads are left alone', async () => {
  const id = await kit.klass({ capacity: 5 });
  await kit.pool.query(`insert into leads (location_id, guardian_name, email, source) values ('verona', 'Dana Example', 'dana@example.test', 'facebook')`);
  await kit.book([{ classId: id }, { first: 'Ben', classId: id }]);
  assert.deepEqual((await kit.pool.query(`select child_name, source, phone from leads order by child_name`)).rows, [
    { child_name: 'Ava', source: 'facebook', phone: null }, { child_name: 'Ben', source: 'website', phone: '+16085550100' },
  ]);
  await kit.wipe();
  const again = await kit.klass();
  await kit.pool.query(`insert into leads (location_id, guardian_name, email, child_name, source, pipeline_status) values ('verona', 'Dana Example', 'dana@example.test', 'Ava', 'x', 'lost')`);
  await kit.book([{ classId: again }]);
  assert.equal(await kit.count(`leads where pipeline_status = 'lost'`), 1);
  assert.equal(await kit.count(`leads where pipeline_status = 'trial_booked'`), 1);
});

const bookedNow = (where = 'true') => kit.count(`bookings where status = 'booked' and ${where}`);
const send = (form: unknown) => kit.api('POST', '/v1/public/first-classes/book', form);

test('email and phone both matching moves the class', async () => {
  const a = await kit.klass(); const b = await kit.klass();
  const first = await kit.book([{ classId: a }]);
  const second = await kit.book([{ classId: b }]);
  assert.equal(second.json.classes[0].link, first.json.classes[0].link);
  assert.equal(await kit.count(`bookings`), 1);
  assert.equal((await kit.one(`select session_id from bookings`)).session_id, b);
});

test('a booking that moves the child’s class says which time was given up, and only to a family we are sure of', async () => {
  const [sat, tue, wed] = [await kit.klass(), await kit.klass(), await kit.klass()];
  const at = async (id: string) => new Date((await kit.one(`select starts_at from class_sessions where id = $1`, [id])).starts_at).toISOString();
  assert.equal((await kit.book([{ classId: sat }])).json.classes[0].was, undefined);
  const form = kit.form([{ classId: tue }]);
  for (const time of ['first', 'the answer was lost, so the same press again']) {
    const got = (await kit.api('POST', '/v1/public/first-classes/book', form)).json;
    assert.deepEqual([got.classes[0].startsAt, got.classes[0].was], [await at(tue), await at(sat)], time);
  }
  assert.equal((await kit.book([{ classId: tue }])).json.classes[0].was, undefined, 'the same class again is no change');
  // Somebody with only the phone, and an email of their own, hears nothing about Ava's class.
  const other = (await kit.book([{ classId: wed }], { parent: { email: 'else@example.test' } })).json;
  assert.equal(other.classes[0].was, undefined);
  await kit.pool.query(`update leads set email = null where email = 'dana@example.test'`);
  await kit.pool.query(`update first_class_requests set typed = null`);
  const blank = (await kit.book([{ classId: wed }], { parent: { email: 'third@example.test' } }));
  assert.equal(blank.json.classes?.[0]?.was, undefined, blank.text);
});

test('a new time that fills up on the change page: the family hears that the old class is still theirs', async () => {
  const [mine, full] = [await kit.klass(), await kit.klass({ capacity: 1 })];
  const link = (await kit.book([{ classId: mine }])).json.classes[0].link;
  await kit.book([{ first: 'Cy', classId: full }], { parent: { phone: '6085550177', email: 'cy@example.test' } });
  const when = (await kit.one(`select to_char(starts_at at time zone 'America/Chicago', 'FMDay, FMMonth FMDD') || ' at ' || to_char(starts_at at time zone 'America/Chicago', 'FMHH12:MI AM') as at from class_sessions where id = $1`, [mine])).at;
  const got = (await kit.api('POST', '/v1/public/first-classes/mine/move', { link, classId: full })).json;
  assert.deepEqual([got.error, got.message], ['spot_taken', `That spot was just taken. You still have your class on ${when}. Pick another time if you like.`]);
  await kit.pool.query(`update class_sessions set status = 'cancelled' where id = $1`, [full]);
  assert.match((await kit.api('POST', '/v1/public/first-classes/mine/move', { link, classId: full })).json.message, /^That class was just canceled\. You still have your class on /);
  await kit.api('POST', '/v1/public/first-classes/mine/cancel', { link });
  await kit.pool.query(`update class_sessions set status = 'scheduled' where id = $1`, [full]);
  assert.equal((await kit.api('POST', '/v1/public/first-classes/mine/move', { link, classId: full })).json.message, 'That spot was just taken. Pick another time.', 'nothing to still have');
});

test('a phone or an email with a child’s name never gives out that child’s link, on an open or a full class', async () => {
  for (const over of [{ phone: '6085550222' }, { email: 'other@example.test' }]) {
    const open = await kit.klass({ capacity: 2 });
    const family = await kit.book([{ classId: open }]);
    const stranger = await kit.book([{ classId: open }], { parent: over });
    assert.equal(stranger.status, 200, stranger.text);
    assert.notEqual(stranger.json.classes[0].link, family.json.classes[0].link);
    assert.equal((await mine(stranger.json.classes[0].link, '/cancel')).status, 200);
    assert.equal((await mine(family.json.classes[0].link)).json.state, 'booked', 'their own link still works');
    assert.deepEqual(await kit.one(`select email, phone from leads order by created_at limit 1`), { email: 'dana@example.test', phone: '+16085550100' }, 'and their contact is as it was');
    // A full class says the same whether the child is in it or not.
    await kit.wipe();
    const full = await kit.klass({ capacity: 1 });
    await kit.book([{ classId: full }]);
    const known = await kit.book([{ classId: full }], { parent: { ...over, last: 'Other' } });
    const unknown = await kit.book([{ first: 'Nobody', classId: full }], { parent: { ...over, last: 'Other' } });
    assert.deepEqual([known.status, known.text], [unknown.status, unknown.text]);
    assert.equal(known.json.error, 'spot_taken');
    await kit.wipe();
  }
});

test('the same child and email with another phone holds two spots, and Today says so on both', async () => {
  const [one, two] = [await kit.klass(), await kit.klass()];
  await kit.book([{ last: 'Example', classId: one }]);
  await kit.book([{ last: 'Example', classId: two }], { parent: { phone: '608-555-0144' } });
  const tasks = (await kit.api('GET', '/v1/first-classes/desk?locationId=verona', undefined, kit.login('front_desk'))).json.tasks;
  assert.equal(tasks.length, 2);
  for (const task of tasks) assert.match(task.people[0].flags.join(), /Also booked .* with another phone or email\. Same child\?/);
});

test('staff see that two leads may be one child', async () => {
  const id = await kit.klass();
  await kit.book([{ classId: id }]);
  await kit.book([{ classId: id }], { parent: { phone: '6085550222' } });
  const { tasks } = (await kit.api('GET', '/v1/first-classes/desk?locationId=verona', undefined, kit.login('front_desk'))).json;
  assert.equal(tasks.length, 2);
  for (const task of tasks) assert.match(task.people[0].flags.join(), /another phone or email\. Same child\?/);
});

test('a lead with only a phone, or only an email, is the same family. The class moves and the old spot is free', async () => {
  for (const have of [{ phone: '+16085550100', email: null }, { phone: null, email: 'dana@example.test' }]) {
    const a = await kit.klass({ capacity: 1 }); const b = await kit.klass();
    await kit.pool.query(`with l as (insert into leads (location_id, guardian_name, phone, email, child_name, first_name, source, pipeline_status) values ('verona', 'Dana Example', $2, $3, 'Ava', 'Ava', 'x', 'trial_booked') returning id)
      insert into bookings (session_id, kind, lead_id, status) select $1, 'trial', id, 'booked' from l`, [a, have.phone, have.email]);
    const got = await kit.book([{ classId: b }]);
    assert.equal(got.status, 200, got.text);
    assert.equal(await kit.count(`leads`), 1);
    assert.equal(await bookedNow(), 1);
    assert.equal(await bookedNow(`session_id = '${b}'`), 1);
    assert.deepEqual(await kit.one(`select phone, email from leads`), { phone: have.phone, email: have.email }, 'and the blank waits for staff');
    await kit.wipe();
  }
});

test('what was typed for a blank email is not saved on the lead until staff say it is theirs', async () => {
  const desk = kit.login('front_desk');
  const tasks = async (token = desk) => (await kit.api('GET', '/v1/first-classes/desk?locationId=verona', undefined, token)).json.tasks;
  const answer = (id: string, body: unknown, token = desk) => kit.api('POST', `/v1/first-classes/requests/${id}/contact`, body, token);
  const setUp = async () => {
    await kit.wipe();
    const id = await kit.klass({ capacity: 5 });
    await kit.pool.query(`insert into leads (location_id, guardian_name, phone, child_name, first_name, source) values ('verona', 'Robin Known', '+16085550100', 'Ava', 'Ava', 'desk')`);
    const got = await kit.book([{ classId: id }], { parent: { first: 'Sam', last: 'Sample', email: 'sam@example.test' }, texts: true });
    assert.equal(got.status, 200, got.text);
    return { id, got };
  };
  const { id, got } = await setUp();
  const lead = `select guardian_name, email, phone, text_consent_at is not null as texts from leads where guardian_name = 'Robin Known'`;
  assert.deepEqual(await kit.one(lead), { guardian_name: 'Robin Known', email: null, phone: '+16085550100', texts: false });
  const [task] = await tasks();
  const [person] = task.people;
  assert.deepEqual([person.typed.email, person.typed.phone, person.typed.by], ['sam@example.test', '', 'Sam Sample']);
  assert.equal(person.email, '');

  // The same family in a second tab gets its own booking and link, not a second one.
  const tab = await kit.book([{ classId: id }], { parent: { first: 'Sam', last: 'Sample', email: 'sam@example.test' } });
  assert.equal(tab.json.classes[0].link, got.json.classes[0].link);
  assert.equal(await kit.count(`bookings`), 1);
  // Somebody else who knows the phone cannot take the same blank, or the class.
  const other = await kit.book([{ classId: id }], { parent: { first: 'Kim', last: 'Sample', email: 'kim@example.test' } });
  assert.notEqual(other.json.classes[0].link, got.json.classes[0].link);
  assert.equal(await kit.count(`leads`), 2);
  assert.equal((await mine(got.json.classes[0].link)).json.state, 'booked');

  assert.equal((await answer(person.typed.requestId, { leadId: person.leadId, theirs: true }, kit.login('front_desk', ['waunakee']))).status, 404);
  assert.equal((await answer(person.typed.requestId, { leadId: person.leadId, theirs: true }, kit.login('coach'))).status, 403);
  assert.equal((await answer(person.typed.requestId, { leadId: person.leadId })).status, 400);
  assert.deepEqual((await answer(person.typed.requestId, { leadId: person.leadId, theirs: true })).json, { ok: true, saved: true });
  assert.deepEqual(await kit.one(lead), { guardian_name: 'Robin Known', email: 'sam@example.test', phone: '+16085550100', texts: true });
  assert.ok((await tasks()).every((row: any) => row.people.every((p: any) => !p.typed)), 'one answer closes it for every press');
  assert.deepEqual((await answer(person.typed.requestId, { leadId: person.leadId, theirs: false })).json, { ok: true, saved: false });
  assert.equal((await kit.one(lead)).email, 'sam@example.test');

  await setUp();
  const [no] = (await tasks())[0].people;
  assert.deepEqual((await answer(no.typed.requestId, { leadId: no.leadId, theirs: false })).json, { ok: true, saved: false });
  assert.deepEqual(await kit.one(lead), { guardian_name: 'Robin Known', email: null, phone: '+16085550100', texts: false });
  assert.equal((await tasks())[0].people[0].typed, null);
});

test('a phone typed for a blank one is on the staff card, and "Ask us for a time" keeps it there too', async () => {
  await kit.pool.query(`insert into leads (location_id, guardian_name, email, child_name, first_name, source) values ('verona', 'Robin Known', 'dana@example.test', 'Ava', 'Ava', 'desk')`);
  const asked = await kit.api('POST', '/v1/public/first-classes/ask', { ...kit.form([{}]), askedFor: 'Saturdays' });
  assert.equal(asked.status, 200, asked.text);
  assert.equal((await kit.one(`select phone from leads`)).phone, null);
  const { tasks } = (await kit.api('GET', '/v1/first-classes/desk?locationId=verona', undefined, kit.login('front_desk'))).json;
  assert.equal(tasks[0].kind, 'ask');
  assert.deepEqual([tasks[0].people[0].phone, tasks[0].people[0].typed.phone], ['', '+16085550100']);
});

test('a full name in the one box is a first and a last name, so the child is known next time', async () => {
  const id = await kit.klass({ capacity: 5 });
  const twice = async (first: string, second: string) => {
    assert.equal((await kit.book([{ first, last: '', classId: id }])).status, 200);
    assert.equal((await kit.book([{ first: second, last: '', classId: id }])).status, 200);
    assert.deepEqual([await kit.count(`leads`), await kit.count(`bookings`)], [1, 1], `${first}, then ${second}`);
  };
  await twice('Ava Example', 'Ava');
  assert.deepEqual(await kit.one(`select first_name, last_name, child_name from leads`), { first_name: 'Ava', last_name: 'Example', child_name: 'Ava Example' });
  await kit.pool.query(`truncate first_class_requests, bookings, attendance, leads cascade`);
  await twice('Ava', 'Ava Example');
  await kit.pool.query(`truncate first_class_requests, bookings, attendance, leads cascade`);
  // Added by the desk with two boxes, and one saved the old way with everything in the first name.
  const desk = kit.login('front_desk');
  const lead = { student: { first: 'Ava', last: 'Example', age: '6' }, parent: { first: 'Dana', last: 'Example', phone: '6085550100', email: 'dana@example.test' } };
  assert.equal((await kit.api('POST', '/v1/first-classes/book', { classId: id, locationId: 'verona', ...lead }, desk)).status, 200);
  await kit.book([{ first: 'Ava Example', last: '', classId: id }]);
  assert.deepEqual([await kit.count(`leads`), await kit.count(`bookings`)], [1, 1]);
  await kit.pool.query(`update leads set first_name = 'Ava Example', last_name = null`);
  await kit.book([{ first: 'Ava', last: 'Example', classId: id }]);
  assert.deepEqual([await kit.count(`leads`), await kit.count(`bookings`)], [1, 1]);
  await kit.book([{ first: 'Ava Other', last: '', classId: id }]);
  assert.equal(await kit.count(`leads`), 2, 'another last name is another child');
});

test('the age typed now replaces the old one, and the old one is on record', async () => {
  const id = await kit.klass(); const older = await kit.klass({ ageMin: 8, ageMax: 12, program: 'beginners' });
  await kit.pool.query(`insert into leads (location_id, guardian_name, phone, email, child_name, child_age, source) values ('verona', 'Dana Example', '+16085550100', 'dana@example.test', 'Ava', '4', 'x')`);
  const got = await kit.book([{ age: '9', classId: older }]);
  assert.equal(got.status, 200, got.text);
  assert.equal((await kit.one(`select child_age from leads`)).child_age, '9');
  const shown = await mine(got.json.classes[0].link);
  assert.ok(!shown.json.classes.some((row: any) => row.id === id), 'the link offers classes for the new age');
  assert.deepEqual((await kit.one(`select detail from audit_log where action = 'lead_age_from_family' order by at desc limit 1`)).detail, { was: '4', now: '9' });
});

test('the same press with a new time and a brother changes the booking, all or nothing', async () => {
  const a = await kit.klass(); const b = await kit.klass(); const full = await kit.klass({ capacity: 1 });
  await kit.book([{ first: 'Zed', classId: full }], { parent: { phone: '6085550199', email: 'zed@example.test' } });
  const form = kit.form([{ classId: a }]);
  const first = await send(form);
  const more = { ...form, students: [{ ...form.students[0], classId: b }, { ...form.students[0], first: 'Ben', classId: full }] };
  assert.equal((await send(more)).json.error, 'spot_taken');
  assert.equal(await bookedNow(`session_id = '${a}'`), 1, 'nothing moved');
  more.students[1].classId = b;
  const got = await send(more);
  assert.equal(got.status, 200, got.text);
  assert.equal(got.json.classes.length, 2);
  assert.equal(got.json.changed, true, 'so the page does not count a second ad conversion');
  assert.equal(got.json.classes[0].link, first.json.classes[0].link);
  assert.equal(await bookedNow(`session_id = '${b}'`), 2);
  assert.equal(await bookedNow(), 3);
  // And without the brother again, his spot is given back.
  assert.equal((await send({ ...more, students: [more.students[0]] })).status, 200);
  assert.equal(await bookedNow(`session_id = '${b}'`), 1);
});

test('the same press after staff canceled does not say booked', async () => {
  const form = kit.form([{ classId: await kit.klass() }]);
  await send(form);
  const { id } = await kit.one(`select id from bookings`);
  assert.equal((await kit.api('POST', `/v1/first-classes/${id}/cancel`, {}, kit.login('front_desk'))).status, 200);
  const got = await send(form);
  assert.equal(got.status, 409);
  assert.equal(got.json.error, 'canceled');
  assert.equal(await bookedNow(), 0);
});

test('a family may swap its own two children between full classes', async () => {
  const a = await kit.klass({ capacity: 1 }); const b = await kit.klass({ capacity: 1 });
  await kit.book([{ first: 'Ava', classId: a }, { first: 'Ben', classId: b }]);
  const got = await kit.book([{ first: 'Ava', classId: b }, { first: 'Ben', classId: a }]);
  assert.equal(got.status, 200, got.text);
  assert.equal(await kit.count(`bookings`), 2);
  assert.equal(await bookedNow(), 2);
});

test('a spot that opens goes to whoever is waiting, not to the website, and the desk is told to call', async () => {
  const cl = await kit.klass({ capacity: 1 }); const other = await kit.klass({ capacity: 9 });
  const wait = async (n: number) => String((await kit.one(
    `with l as (insert into leads (location_id, guardian_name, phone, child_name, first_name, source) values ('verona', 'Pat Waiting', $2, $3, $3, 'x') returning id)
     insert into bookings (session_id, kind, lead_id, status, created_at) select $1, 'trial', id, 'waitlist', now() + $4 * interval '1 second' from l returning id`, [cl, `+1608555019${n}`, 'Wait' + 'abc'[n], n])).id);
  const link = (await kit.book([{ classId: cl }])).json.classes[0].link;
  const [one, two, three] = [await wait(0), await wait(1), await wait(2)];
  const status = async (id: string) => (await kit.one(`select status from bookings where id = $1`, [id])).status;
  await mine(link, '/cancel');
  assert.deepEqual([await status(one), await status(two)], ['booked', 'waitlist']);
  assert.equal((await kit.one(`select l.pipeline_status from leads l join bookings b on b.lead_id = l.id where b.id = $1`, [one])).pipeline_status, 'trial_booked');
  const desk = kit.login('front_desk');
  const { tasks } = (await kit.api('GET', '/v1/first-classes/desk?locationId=verona', undefined, desk)).json;
  assert.ok(tasks.some((task: any) => task.kind === 'promoted' && task.people[0].bookingId === one), JSON.stringify(tasks));
  await kit.api('POST', `/v1/first-classes/${one}/move`, { classId: other }, desk);
  assert.equal(await status(two), 'booked', 'a move at the desk frees the place too');
  await kit.api('POST', `/v1/first-classes/${two}/not-real`, {}, desk);
  assert.equal(await status(three), 'booked', 'and so does taking off a made-up one');
  // A free place while somebody waits is not offered or sold to the website.
  await wait(0); await kit.pool.query(`update class_sessions set capacity = 5 where id = $1`, [cl]);
  assert.ok(!(await kit.api('GET', '/v1/public/first-classes?school=verona')).json.classes.some((row: any) => row.id === cl));
  assert.equal((await kit.book([{ first: 'New', classId: cl }], { parent: { phone: '6085550177', email: 'new@example.test' } })).json.error, 'spot_taken');
});

test('one visitor gets six coming spots in a day, a school twenty in an hour, and staff take a burst off at once', async () => {
  const id = await kit.klass({ capacity: 200 });
  const four = (n: number, over = {}, ip = '198.51.100.8') => kit.book(['a', 'b', 'c', 'd'].map(x => ({ first: `K${x}${'abcdefgh'[n]}`, classId: id })), { parent: { phone: `60855501${10 + n}`, email: `f${n}@example.test` }, ...over }, { headers: { 'x-lvlup-visitor': ip } });
  assert.equal((await four(0)).status, 200);
  assert.deepEqual((await Promise.all([four(1), four(2), four(3)])).map(row => row.status), [429, 429, 429], 'four and four are more than six, sent together too');
  assert.equal(await bookedNow(), 4);
  for (let n = 4; n < 8; n++) assert.equal((await four(n, {}, `198.51.100.${20 + n}`)).status, 200);
  assert.equal(await bookedNow(), 20);
  assert.equal((await kit.book([{ classId: id }], {}, { headers: { 'x-lvlup-visitor': '198.51.100.99' } })).status, 429);
  const desk = kit.login('front_desk');
  const one = (await kit.one(`select b.id from bookings b join leads l on l.id = b.lead_id where l.email = 'f0@example.test' limit 1`)).id;
  const { others } = (await kit.api('POST', `/v1/first-classes/${one}/not-real`, {}, desk)).json;
  assert.equal(others.length, 19);
  assert.equal(others.filter((row: any) => row.same).length, 3);
  const rest = others.map((row: any) => row.bookingId);
  assert.equal((await kit.api('POST', `/v1/first-classes/${rest[0]}/not-real`, { also: rest.slice(1) }, kit.login('front_desk', ['waunakee']))).status, 404);
  assert.equal((await kit.api('POST', `/v1/first-classes/${rest[0]}/not-real`, { also: rest.slice(1) }, desk)).json.removed, 19);
  assert.equal(await bookedNow(), 0);
});

test('the same press sent again and again with new addresses is stopped, and each time counts', async () => {
  const id = await kit.klass({ capacity: 500 });
  let n = 0;
  const next = (ip = `198.51.100.${n}`) => ({ parent: { email: `list${n}@example.test`, phone: `60855${50100 + n++}` }, ip });
  const press = (form: any, who = next()) => kit.api('POST', '/v1/public/first-classes/book', { ...form, parent: { ...form.parent, ...who.parent } }, undefined, { headers: { 'cf-connecting-ip': '2a06:98c0:3600::103', 'x-lvlup-visitor': who.ip } });
  const one = kit.form([{ classId: id }]);
  const seen = [];
  for (let k = 0; k < 8; k++) seen.push(await press(one));
  assert.deepEqual(seen.map(row => row.status), [200, 200, 200, 200, 429, 429, 429, 429]);
  assert.equal(seen[4].json.error, 'too_many_changes');
  assert.equal(await kit.count(`first_class_requests`), 1);
  assert.equal(await kit.count(`leads`), 1);
  // Four presses for each key, so the fifth key fills the twenty of the school.
  for (let key = 0; key < 4; key++) { const form = kit.form([{ classId: id }]); for (let k = 0; k < 4; k++) assert.equal((await press(form)).status, 200, `${key} ${k}`); }
  const over = await press(kit.form([{ classId: id }]));
  assert.deepEqual([over.status, over.json.error], [429, 'busy']);
  // A press from yesterday is no way around it.
  await kit.pool.query(`update first_class_requests set created_at = now() - interval '2 days', changes = '[]'`);
  const old = kit.form([{ classId: id }]);
  await press(old);
  await kit.pool.query(`update first_class_requests set created_at = now() - interval '2 days' where request_key = $1`, [old.key]);
  await press(old);
  assert.equal((await kit.one(`select jsonb_array_length(changes) as n from first_class_requests where request_key = $1`, [old.key])).n, 1);
});

test('a changed press counts for the visitor and for the email and phone it had', async () => {
  const ids = await Promise.all([1, 2, 3, 4].map(() => kit.klass({ capacity: 50 })));
  const put = (form: any, over: any, ip = '') => kit.api('POST', '/v1/public/first-classes/book', { ...form, ...over, parent: { ...form.parent, ...over.parent } }, undefined, { headers: ip ? { 'x-lvlup-visitor': ip } : {} });
  // A family fixes its own booking three times, and that is all of its four for the day.
  const form = kit.form([{ classId: ids[0] }]);
  for (const classId of ids) assert.equal((await put(form, { students: [{ ...form.students[0], classId }] })).status, 200);
  assert.equal(await bookedNow(), 1);
  assert.equal((await kit.book([{ classId: ids[0] }])).status, 429);
  await kit.wipe();
  // The address a press had before it was changed is not forgotten.
  const k = await kit.klass({ capacity: 50 });
  for (let n = 0; n < 4; n++) {
    const each = kit.form([{ classId: k }]);
    assert.equal((await put(each, { parent: { email: 'victim@example.test', phone: `608555012${n}` } })).status, 200, String(n));
    assert.equal((await put(each, { parent: { email: `else${n}@example.test`, phone: `608555013${n}` } })).status, 200, String(n));
  }
  assert.equal((await put(kit.form([{ classId: k }]), { parent: { email: 'victim@example.test', phone: '6085550140' } })).status, 429);
  await kit.wipe();
  const v = await kit.klass({ capacity: 50 });
  const visitor = kit.form([{ classId: v }]);
  for (let n = 0; n < 4; n++) assert.equal((await put(visitor, { parent: { email: `v${n}@example.test`, phone: `608555015${n}` } }, '198.51.100.7')).status, 200);
  // One place and three changes, so three more are too many and two are not.
  const kids = (n: number) => ['Kia', 'Kib', 'Kic'].slice(0, n).map(first => ({ ...visitor.students[0], first }));
  assert.equal((await put(kit.form(kids(3)), { parent: { email: 'w@example.test', phone: '6085550160' } }, '198.51.100.7')).status, 429);
  assert.equal((await put(kit.form(kids(2)), { parent: { email: 'w@example.test', phone: '6085550160' } }, '198.51.100.7')).status, 200);
});

test('asking for a time after the booking went through is still on the desk’s list, once', async () => {
  const id = await kit.klass();
  const form = kit.form([{ classId: id }]);
  assert.equal((await send(form)).status, 200);
  for (let n = 0; n < 2; n++) assert.equal((await kit.api('POST', '/v1/public/first-classes/ask', { ...form, askedFor: 'Saturday mornings' })).status, 200);
  assert.equal(await kit.count(`first_class_requests where kind = 'ask' and asked_for = 'Saturday mornings'`), 1);
  assert.equal(await kit.count(`leads`), 1);
  assert.equal(await bookedNow(), 1);
});

test('the website’s address with nobody named behind it shares one small limit', async () => {
  const id = await kit.klass({ capacity: 200 });
  const seen = [];
  for (let n = 0; n < 7; n++) seen.push((await kit.book([{ first: 'K' + 'abcdefgh'[n], classId: id }], { parent: { phone: `60855501${10 + n}`, email: `f${n}@example.test` } }, { headers: { 'cf-connecting-ip': '2a06:98c0:3600::103' } })).status);
  assert.deepEqual(seen, [200, 200, 200, 200, 200, 200, 429]);
});

test('one booking can be changed online five times a day', async () => {
  const a = await kit.klass(); const b = await kit.klass();
  const link = (await kit.book([{ classId: a }])).json.classes[0].link;
  for (let n = 0; n < 5; n++) assert.equal((await mine(link, '/move', { classId: n % 2 ? a : b })).status, 200, String(n));
  const got = await mine(link, '/move', { classId: a });
  assert.equal(got.status, 429);
  assert.equal(got.json.error, 'too_many_changes');
});

test('a link never says the child’s age, and an old link cannot undo a newer booking', async () => {
  const a = await kit.klass(); const b = await kit.klass(); const old = await kit.klass({ ageMin: 8, ageMax: 12 });
  const link = (await kit.book([{ classId: a }])).json.classes[0].link;
  const wrong = await mine(link, '/move', { classId: old });
  assert.equal(wrong.json.error, 'wrong_age');
  assert.doesNotMatch(wrong.text, /\b6\b/);
  await mine(link, '/cancel');
  const newer = (await kit.book([{ classId: b }])).json.classes[0].link;
  assert.notEqual(newer, link);
  const got = await mine(link, '/move', { classId: a });
  assert.equal(got.json.error, 'have_newer');
  assert.equal((await mine(newer)).json.state, 'booked');
});

test('a child marked Here before class starts cannot be moved off it', async () => {
  const a = await kit.klass({ hours: 2 }); const b = await kit.klass({ hours: 60 });
  const link = (await kit.book([{ classId: a }])).json.classes[0].link;
  const { id } = await kit.one(`select id from bookings`);
  await kit.pool.query(`update class_sessions set starts_at = now() + interval '30 minutes' where id = $1`, [a]);
  assert.equal((await kit.api('POST', `/v1/first-classes/${id}/here`, {}, kit.login('front_desk'))).status, 200);
  assert.equal((await mine(link)).json.state, 'over');
  assert.equal((await mine(link, '/cancel')).status, 409);
  await kit.book([{ classId: b }]);
  assert.equal((await kit.one(`select session_id from bookings where id = $1`, [id])).session_id, a);
});

test('a class canceled while a family books it: neither waits on the other', async () => {
  const manager = kit.login('school_lead');
  for (let n = 0; n < 6; n++) {
    const a = await kit.klass(); const b = await kit.klass();
    await kit.book([{ classId: a }]);
    const [moved, off] = await Promise.all([kit.book([{ classId: b }]), kit.api('POST', `/v1/schedule/sessions/${a}/cancel`, { reason: 'Snow' }, manager)]);
    assert.equal(off.status, 200, off.text);
    assert.equal(moved.status, 200, moved.text);
    assert.equal(await bookedNow(), 1);
    await kit.wipe();
  }
});

test('the older trial address saves, signs, and sends nothing for an LVLUP school', async () => {
  const id = await kit.klass();
  const got = await kit.api('POST', '/v1/public/trials', { sessionId: id, guardianName: 'Dana buy now example.test', email: 'dana@example.test', childName: 'Ava', childAge: '6', signerName: 'Dana', acceptTerms: true });
  assert.equal(got.status, 409);
  assert.match(got.text, /lvlupma\.com\/book/);
  assert.deepEqual([await kit.count(`leads`), await kit.count(`bookings`), await kit.count(`outbound_message_log`), await kit.count(`waiver_signatures`)], [0, 0, 0, 0]);
  assert.deepEqual((await kit.api('GET', '/v1/public/trials?locationId=verona')).json.sessions, []);
});

test('an adult books for themselves', async () => {
  const id = await kit.klass({ program: 'adults', ageMin: 18, ageMax: null });
  const got = await kit.book([{ self: true, first: '', last: '', age: '18+', classId: id }]);
  assert.equal(got.status, 200, got.text);
  const lead = await kit.one(`select child_name, child_age, guardian_name from leads`);
  assert.deepEqual(lead, { child_name: 'Dana Example', child_age: '18+', guardian_name: 'Dana Example' });
});

test('only open classes that fit are offered, and a school that is off offers none', async () => {
  const now = Date.now(); const min = 60_000;
  const soon = await kit.klass({ at: new Date(now + 61 * min) });
  await kit.klass({ at: new Date(now + 59 * min) });
  const late = await kit.klass({ at: new Date(now + 28 * 1440 * min - 5 * min), capacity: 9 });
  await kit.klass({ at: new Date(now + 29 * 1440 * min) });
  await kit.klass({ status: 'cancelled' }); await kit.klass({ open: false }); await kit.klass({ ageMin: null });
  const full = await kit.klass({ capacity: 1 });
  await kit.book([{ classId: full }]);
  const got = await kit.api('GET', '/v1/public/first-classes?school=verona');
  assert.deepEqual(got.json.classes.map((row: any) => row.id), [soon, late]);
  assert.equal('left' in got.json.classes[1], false);
  await kit.book([{ classId: soon, first: 'Other' }], { parent: { phone: '6085550188', email: 'o@example.test' } });
  assert.equal((await kit.api('GET', '/v1/public/first-classes?school=verona')).json.classes[0].left, 1);
  assert.deepEqual((await kit.api('GET', '/v1/public/first-classes?school=waunakee')).json, { on: false, classes: [] });
  assert.deepEqual((await kit.api('GET', '/v1/public/first-classes?school=goninjaW')).json, { on: false, classes: [] });
  assert.deepEqual((await kit.api('GET', '/v1/public/first-classes/schools')).json, { on: ['verona'] });
  const w = await kit.klass({ school: 'waunakee' });
  assert.equal((await kit.book([{ classId: w }], { school: 'waunakee' })).json.error, 'school_off');
  assert.equal((await kit.book([{ classId: w }])).json.error, 'class_closed', 'a class of another school');
  assert.equal((await kit.book([{ classId: late, age: '8' }])).status, 422);
});

test('what was typed wrong is named with its box, and nothing is saved', async () => {
  const id = await kit.klass();
  const cases: Array<[Record<string, unknown>, Record<string, unknown>, string]> = [
    [{ classId: id }, { parent: { phone: '555' } }, 'phone'], [{ classId: id }, { parent: { email: 'nope' } }, 'email'], [{ classId: id, first: '' }, {}, 'child'],
  ];
  for (const [student, over, field] of cases) {
    const got = await kit.book([student], over);
    assert.equal(got.status, 400, got.text);
    assert.ok(String(got.json.field).startsWith(field), got.text);
    assert.ok(got.json.message.length > 5);
  }
  assert.equal((await kit.book([{ classId: id, first: 'http://spam.example' }])).status, 400);
  assert.equal(await kit.count(`leads`), 0);
});

test('the hidden field, a missing or fresh stamp, and floods are stopped without a puzzle', async () => {
  const id = await kit.klass({ capacity: 200 });
  for (const over of [{ website: 'x' }, { form: '' }, { form: formStamp({ CRM_TOKEN_SECRET: SECRET }, new Date()) }, { form: formStamp({ CRM_TOKEN_SECRET: 'other' }, new Date(Date.now() - 10_000)) }]) {
    assert.equal((await kit.book([{ classId: id }], over)).json.error, 'press_again');
  }
  const seen = [];
  for (let n = 0; n < 8; n++) seen.push((await kit.book([{ first: 'K' + 'abcdefgh'[n], classId: id }], { parent: { phone: `60855501${10 + n}`, email: `f${n}@example.test` } }, { headers: { 'x-lvlup-visitor': '198.51.100.7' } })).status);
  assert.deepEqual(seen, [200, 200, 200, 200, 200, 200, 429, 429]);
  await kit.pool.query(`truncate first_class_requests, bookings, leads cascade`);
  const same = [];
  for (let n = 0; n < 6; n++) same.push((await kit.book([{ first: 'M' + 'abcdefgh'[n], classId: id }])).json.error || 'ok');
  assert.deepEqual(same, ['ok', 'ok', 'ok', 'ok', 'busy', 'busy']);
});

test('no open time: asking for one makes leads and one request', async () => {
  const got = await kit.api('POST', '/v1/public/first-classes/ask', kit.form([{ first: 'Ava' }], { askedFor: 'Weekday evenings', texts: true }));
  assert.deepEqual(got.json, { ok: true });
  const lead = await kit.one(`select pipeline_status, text_consent_at is not null as texts, text_consent_words from leads`);
  assert.equal(lead.pipeline_status, 'new');
  assert.equal(lead.texts, true);
  assert.match(lead.text_consent_words, /agree to receive text/);
  assert.equal((await kit.one(`select asked_for from first_class_requests where kind = 'ask'`)).asked_for, 'Weekday evenings');
});

test('the private link shows and changes that booking and nothing else', async () => {
  const a = await kit.klass(); const b = await kit.klass(); await kit.klass({ ageMin: 8, ageMax: 12, program: 'beginners' });
  const link = (await kit.book([{ classId: a }])).json.classes[0].link;
  const shown = await mine(link);
  assert.equal(shown.status, 200, shown.text);
  assert.equal(shown.json.state, 'booked');
  assert.doesNotMatch(shown.text, /Ava|Dana|example\.test|555-?01\d\d/);
  assert.ok(shown.json.classes.every((row: any) => row.program === 'tigers'));
  assert.equal((await mine(link, '/move', { classId: b })).status, 200);
  assert.equal((await mine(link, '/move', { classId: b })).status, 200, 'the same class again is fine');
  assert.equal((await kit.one(`select count(*)::int n, min(session_id::text) s from bookings`)).s, b);
  assert.ok((await kit.one(`select moved_from from bookings`)).moved_from);
  assert.equal((await mine(link, '/cancel')).json.state, 'canceled');
  assert.equal((await mine(link, '/cancel')).status, 200);
  const lead = await kit.one(`select pipeline_status, trial_on from leads`);
  assert.deepEqual(lead, { pipeline_status: 'new', trial_on: null });
  await kit.pool.query(`update first_class_settings set booking_on = false where location_id = 'verona'`);
  try {
    assert.equal((await mine(link, '/move', { classId: a })).json.state, 'booked', 'a link keeps working after the switch goes off');
  } finally { await kit.pool.query(`update first_class_settings set booking_on = true where location_id = 'verona'`); }
  await kit.pool.query(`update class_sessions set starts_at = now() - interval '5 minutes' where id = $1`, [a]);
  assert.equal((await mine(link)).json.state, 'over');
  assert.equal((await mine(link, '/cancel')).status, 409);
  // A signature that already ends in aa stays valid if those two letters are written again.
  const spoiled = link.slice(0, -2) + (link.endsWith('aa') ? 'bb' : 'aa');
  for (const bad of ['', 'x', spoiled, link.split('.')[0] + '.', null, 7]) assert.equal((await mine(bad as string)).status, 404, String(bad));
});

test('the waiver: refused while it is sample wording, then signed once for that child', async () => {
  const link = (await kit.book([{ classId: await kit.klass() }])).json.classes[0].link;
  assert.equal((await mine(link, '/waiver')).json.error, 'example_text');
  await kit.pool.query(
    `insert into waiver_template_versions (id, template_code, version_number, body, sections, published) values ('trial_class-v2', 'trial_class', 2, $1, $2::jsonb, true)`,
    ['Martial arts has risks. {participant_name} will follow the rules at {school}.', JSON.stringify([{ id: 'risk', title: 'Risk', mark: 'initials', body: 'I accept the risk for {participant_name}.' }, { id: 'rules', title: 'Rules', mark: 'checkbox', body: 'We will follow the rules.' }])],
  );
  const words = await mine(link, '/waiver');
  assert.equal(words.status, 200, words.text);
  assert.equal(words.json.minor, true);
  assert.match(words.json.consent, /electronic signature/);
  assert.doesNotMatch(words.json.consent, /sample|preview/i);
  assert.doesNotMatch(words.text, /participant_name|\{school|Ava|Dana/);
  const points = Array.from({ length: 30 }, (_, i) => [10 + i * 6, 40 + (i % 7) * 5]);
  const sign = (over = {}) => kit.api('POST', '/v1/public/first-classes/mine/waiver', {
    link, version: words.json.version, first: 'Dana', last: 'Example', relationship: 'Parent', points, consent: true, initials: { risk: 'DE' }, checks: { rules: true }, ...over,
  }, undefined, { headers: { 'x-lvlup-visitor': '198.51.100.7' } });
  assert.equal((await sign({ version: 'old' })).json.error, 'text_changed');
  assert.equal((await sign({ initials: {} })).json.error, 'initials_required');
  assert.equal((await sign({ last: '' })).json.field, 'name');
  const done = await sign();
  assert.equal(done.status, 200, done.text);
  assert.equal((await sign()).status, 200);
  assert.equal((await kit.one(`select consent_text from waiver_signed_records`)).consent_text, words.json.consent, 'what was shown is what is kept');
  assert.equal(await kit.count(`lead_waivers where minor and signer_name = 'Dana Example' and first_name = 'Ava'`), 1);
});

test('the test copy that is parked keeps the pages shut until its list has the word', async () => {
  const path = '/v1/public/first-classes/schools';
  const shut = await kit.api('GET', path, undefined, undefined, { env: { CRM_PARKED: '1', CRM_PARKED_ALLOWLIST: 'a@example.test' } });
  assert.notEqual(shut.status, 200);
  const open = await kit.api('GET', path, undefined, undefined, { env: { CRM_PARKED: '1', CRM_PARKED_ALLOWLIST: 'a@example.test,public-first-class' } });
  assert.equal(open.status, 200);
  const staff = await kit.api('GET', '/v1/first-classes/desk', undefined, undefined, { env: { CRM_PARKED: '1', CRM_PARKED_ALLOWLIST: 'a@example.test,public-first-class' } });
  assert.notEqual(staff.status, 200);
});
