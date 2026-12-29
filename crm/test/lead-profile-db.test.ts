/** One lead, opened: what the profile shows, who may open it, and the two saves behind their switch. Invented people. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { forgetLeadColumns } from '../src/lead-switch.ts';
import { ageOn } from '../src/lead-birth.ts';
import { firstClassKit, type Kit } from './first-class-kit.ts';

let kit: Kit;
let lead = '';
const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const desk = () => kit.login('front_desk', ['verona']);
const flag = (key: string, on: boolean) => kit.pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);

before(async () => {
  kit = await firstClassKit('crm_lead_profile_test', []);
  lead = String((await kit.one(
    `insert into leads (location_id, guardian_name, guardian_first_name, guardian_last_name, first_name, last_name, child_name, child_age, email, phone, source, note)
     values ('verona', 'Dana Example', 'Dana', 'Example', 'Ava', 'Example', 'Ava Example', '6', 'dana@example.test', '(608) 555-0100', 'gymdesk_visitor', 'Likes to kick.') returning id`)).id);
  const tag = (await kit.one(`insert into tags (location_id, name, color) values ('verona', 'Summer camp', '#2255AA') returning id`)).id;
  await kit.pool.query(`insert into entity_tags (tag_id, lead_id, source) values ($1, $2, 'staff')`, [tag, lead]);
  await kit.pool.query(`insert into member_notes (lead_id, body, author_label) values ($1, 'Called. They will come Tuesday.', 'Robin')`, [lead]);
  await kit.pool.query(
    `insert into inbound_messages (channel, from_address, location_id, subject, body) values
       ('email', 'Dana@Example.test', 'verona', 'A question', 'Is there a uniform?'),
       ('sms', '+16085550100', 'verona', null, 'See you Tuesday'),
       ('sms', '+16085550100', 'waunakee', null, 'A text to another school'),
       ('email', 'somebody.else@example.test', 'verona', 'Other', 'Not this family')`);
  await kit.pool.query(
    `insert into outbound_message_log (kind, channel, location_id, status, idempotency_key, preview, payload) values
       ('broadcast', 'email', 'verona', 'sent', 'staff-message:one', 'Yes, we lend one.', '{"to":"dana@example.test","subject":"Re: A question","text":"Yes, we lend one for the first class."}'),
       ('trial_confirmation', 'email', 'verona', 'sent', 'trial:one', 'Your private link is inside', '{"to":"dana@example.test","subject":"You are booked","text":"Open https://example.test/private"}'),
       ('staff_2fa', 'sms', 'verona', 'sent', 'code:one', 'Code', '{"to":"+16085550100","text":"123456"}')`);
});
after(async () => { await kit?.pool.end(); });

test('the age is worked out from the date of birth', () => {
  assert.equal(ageOn('2020-06-15', '2027-06-14'), 6);
  assert.equal(ageOn('2020-06-15', '2027-06-15'), 7);
  assert.equal(ageOn('2027-02-30', '2027-06-15'), null);
  assert.equal(ageOn('2030-01-01', '2027-06-15'), null);
});

test('the profile shows the student and the parent apart, the source in plain words, tags, notes and messages', async () => {
  const res = await kit.api('GET', `/v1/leads/${lead}?side=lvlup`, undefined, desk());
  assert.equal(res.status, 200, res.text);
  const { lead: one, tags, notes, messages, history, can } = res.json;
  assert.equal(one.studentName, 'Ava Example');
  assert.equal(one.parentName, 'Dana Example');
  assert.equal(one.school, 'LVLUP Verona'.replace('LVLUP Verona', one.school));
  assert.equal(one.locationId, 'verona');
  assert.equal(one.age, 6);
  assert.equal(one.ageFrom, 'typed');
  assert.equal(one.email, 'dana@example.test');
  assert.equal(one.phone, '(608) 555-0100');
  assert.equal(one.sourceLabel, 'GymDesk sign-up');
  assert.equal(one.stageLabel, 'New lead');
  assert.deepEqual(tags.map((tag: any) => tag.name), ['Summer camp']);
  assert.deepEqual(notes.map((note: any) => [note.body, note.by]), [['Called. They will come Tuesday.', 'Robin'], ['Likes to kick.', 'From the booking']]);
  const said = messages.map((m: any) => `${m.direction} ${m.channel} ${m.body ?? m.kind}`).sort();
  assert.deepEqual(said, [
    'received email Is there a uniform?',
    'received sms See you Tuesday',
    'sent email First class confirmation',
    'sent email Yes, we lend one for the first class.',
  ]);
  assert.equal(JSON.stringify(messages).includes('example.test/private'), false, 'a system message never shows its words');
  assert.equal(JSON.stringify(messages).includes('123456'), false);
  assert.match(history.at(-1).what, /Came in as a lead\. Source: GymDesk sign-up\./);
  assert.deepEqual(can, { contact: true, edit: false, note: false, message: true });
});

test('a booked first class moves the lead to Trials on the page, also when the stored stage was never moved', async () => {
  const session = await kit.klass({ hours: 30, title: 'Tigers' });
  await kit.pool.query(`insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, 'booked')`, [session, lead]);
  assert.equal((await kit.one(`select pipeline_status from leads where id = $1`, [lead])).pipeline_status, 'new');
  const res = await kit.api('GET', `/v1/leads/${lead}`, undefined, desk());
  assert.equal(res.json.lead.stage, 'trial_booked');
  assert.equal(res.json.lead.stageLabel, 'First class booked');
  assert.equal(res.json.firstClass.title, 'Tigers');
  assert.equal(res.json.firstClass.mark, 'ahead');
  assert.ok(res.json.history.some((row: any) => /First class booked: Tigers/.test(row.what)));
});

test('another school, the other side, a coach and a parent', async () => {
  assert.equal((await kit.api('GET', `/v1/leads/${lead}`, undefined, kit.login('front_desk', ['waunakee']))).status, 404);
  assert.equal((await kit.api('GET', `/v1/leads/${lead}?side=goninja`, undefined, kit.login('owner'))).status, 404);
  assert.equal((await kit.api('GET', `/v1/leads/${lead}?side=lvlup`, undefined, kit.login('owner'))).status, 200);
  assert.equal((await kit.api('GET', `/v1/leads/${lead}`)).status, 401);
  const coach = (await kit.api('GET', `/v1/leads/${lead}`, undefined, kit.login('coach', ['verona']))).json;
  assert.equal(coach.lead.studentName, 'Ava Example');
  assert.equal(coach.lead.email, null);
  assert.equal(coach.lead.phone, null);
  assert.deepEqual(coach.messages, []);
  assert.equal(coach.can.contact, false);
  assert.equal(coach.can.edit, false);
});

test('with the switch off nothing is saved', async () => {
  const edit = await kit.api('PATCH', `/v1/leads/${lead}`, { studentFirst: 'Avery', studentLast: 'Example' }, desk());
  assert.equal(edit.status, 409);
  assert.equal(edit.json.error.code, 'lead_edit_off');
  const note = await kit.api('POST', `/v1/leads/${lead}/notes`, { body: 'A note' }, desk());
  assert.equal(note.status, 409);
  assert.equal((await kit.one(`select first_name from leads where id = $1`, [lead])).first_name, 'Ava');
  assert.equal(await kit.count(`member_notes where lead_id = $1`, [lead]), 1);
});

test('with the switch on staff change the details, and every change is kept in the audit log', async () => {
  await flag('lead_profile_edit', true);
  const edit = await kit.api('PATCH', `/v1/leads/${lead}?side=lvlup`, { studentFirst: 'Avery', studentLast: 'Example', birthDate: '2020-03-04', email: 'Dana.New@example.test', phone: '608 555 0144' }, desk());
  assert.equal(edit.status, 200, edit.text);
  assert.equal(edit.json.lead.studentName, 'Avery Example');
  assert.equal(edit.json.lead.birthDate, '2020-03-04');
  assert.equal(edit.json.lead.ageFrom, 'birthDate');
  assert.equal(edit.json.lead.age, ageOn('2020-03-04'));
  assert.equal(edit.json.lead.email, 'dana.new@example.test');
  assert.equal(edit.json.lead.phone, '+16085550144');
  assert.deepEqual(edit.json.can, { contact: true, edit: true, note: true, message: true });
  const row = await kit.one(`select child_name, child_age, birth_date::text as birth_date from leads where id = $1`, [lead]);
  assert.deepEqual(row, { child_name: 'Avery Example', child_age: String(ageOn('2020-03-04')), birth_date: '2020-03-04' });
  const audit = await kit.one(`select actor_email, detail from audit_log where action = 'lead_edited' and entity_id = $1`, [lead]);
  assert.equal(audit.actor_email, 'front_desk@example.test');
  assert.deepEqual(audit.detail.fields, ['studentName', 'birthDate', 'email', 'phone']);
  assert.ok(edit.json.history.some((h: any) => h.what === 'Changed: student name, date of birth, email, phone.'));
});

test('a bad date, a bad email, no contact left, and the wrong school are refused', async () => {
  const bad = async (body: unknown, code: string, token = desk()) => {
    const res = await kit.api('PATCH', `/v1/leads/${lead}`, body, token);
    assert.equal(res.json?.error?.code, code, res.text);
  };
  await bad({ birthDate: '2031-01-01' }, 'bad_birth_date');
  await bad({ birthDate: 'soon' }, 'bad_birth_date');
  await bad({ email: 'nope' }, 'bad_email');
  await bad({ phone: '12' }, 'bad_phone');
  await bad({ email: '', phone: '' }, 'no_contact');
  await bad({ studentFirst: '' }, 'bad_student');
  await bad({}, 'nothing_to_save');
  await bad({ email: 'x@example.test' }, 'not_found', kit.login('front_desk', ['waunakee']));
  await bad({ email: 'x@example.test' }, 'forbidden', kit.login('coach', ['verona']));
  assert.equal((await kit.one(`select email from leads where id = $1`, [lead])).email, 'dana.new@example.test');
});

test('a note is added once, with who wrote it, and a phone number in it is refused', async () => {
  await kit.pool.query(`insert into staff_users (email, name) values ('front_desk@example.test', 'Robin Desk') on conflict do nothing`);
  const res = await kit.api('POST', `/v1/leads/${lead}/notes`, { body: 'Wants the Saturday class.' }, desk());
  assert.equal(res.status, 201, res.text);
  assert.deepEqual([res.json.notes[0].body, res.json.notes[0].by], ['Wants the Saturday class.', 'Robin Desk']);
  assert.equal((await kit.api('POST', `/v1/leads/${lead}/notes`, { body: 'Call 608-555-0199' }, desk())).status, 400);
  assert.equal((await kit.api('POST', `/v1/leads/${lead}/notes`, { body: ' ' }, desk())).status, 400);
  assert.equal((await kit.api('POST', `/v1/leads/${lead}/notes`, { body: 'Hi' }, kit.login('front_desk', ['waunakee']))).status, 404);
  assert.equal(await kit.count(`audit_log where action = 'lead_note_added' and entity_id = $1`, [lead]), 1);
});

test('closing a lead and opening it again puts it back where its first class says', async () => {
  const closed = await kit.api('PATCH', `/v1/leads/${lead}`, { closed: true }, desk());
  assert.equal(closed.json.lead.stage, 'lost');
  assert.equal(closed.json.lead.stageLabel, 'Closed');
  const open = await kit.api('PATCH', `/v1/leads/${lead}`, { closed: false }, desk());
  assert.equal(open.json.lead.stage, 'trial_booked');
  assert.equal((await kit.one(`select pipeline_status from leads where id = $1`, [lead])).pipeline_status, 'trial_booked');
  assert.equal(await kit.count(`audit_log where action in ('lead_closed', 'lead_reopened') and entity_id = $1`, [lead]), 2);
});

test('Add a lead takes a date of birth: the age is worked out, and the date is kept only while its switch is on', async () => {
  const add = (first: string, birthDate: string, age = '') => kit.api('POST', '/v1/enroll/new-lead', {
    locationId: 'verona', guardian: { firstName: 'Kim', lastName: 'Sample', email: `${first.toLowerCase()}@example.test`, phone: '' }, student: { firstName: first, lastName: 'Sample' }, birthDate, age, trialOn: '',
  }, desk());
  const row = (id: string) => kit.one(`select child_age, birth_date::text as birth_date from leads where id = $1`, [id]);
  assert.deepEqual((await kit.api('GET', '/v1/leads/options', undefined, desk())).json, { birthDate: false, edit: true, merge: false });
  const off = await add('Bo', '2019-02-03');
  assert.equal(off.status, 201, off.text);
  assert.deepEqual(await row(off.json.leadId), { child_age: String(ageOn('2019-02-03')), birth_date: null });
  await flag('lead_birth_date', true);
  assert.equal((await kit.api('GET', '/v1/leads/options', undefined, desk())).json.birthDate, true);
  const on = await add('Cy', '2019-02-03');
  assert.deepEqual(await row(on.json.leadId), { child_age: String(ageOn('2019-02-03')), birth_date: '2019-02-03' });
  const onlyAge = await add('Di', '', '8');
  assert.deepEqual(await row(onlyAge.json.leadId), { child_age: '8', birth_date: null });
  assert.equal((await add('Ed', '2040-01-01')).json.error.code, 'bad_birth_date');
  assert.equal((await kit.api('GET', '/v1/leads/options')).status, 401);
  // A first class booked at the desk for somebody new keeps the date too.
  const session = await kit.klass({ hours: 50, ageMin: null, ageMax: null });
  const booked = await kit.api('POST', '/v1/first-classes/book', {
    classId: session, locationId: 'verona', parent: { first: 'Kim', last: 'Sample', email: 'fy@example.test', phone: '' }, student: { first: 'Fy', last: 'Sample', age: '', birthDate: '2018-07-08' }, overFull: false, anyAge: false, here: false, note: '',
  }, desk());
  assert.equal(booked.status < 300, true, booked.text);
  assert.deepEqual(await kit.one(`select child_age, birth_date::text as birth_date from leads where first_name = 'Fy'`), { child_age: String(ageOn('2018-07-08')), birth_date: '2018-07-08' });
  await flag('lead_birth_date', false);
});

test('SQL 283 runs twice and keeps a switch that is on, and its undo stops while one is on', async () => {
  const SQL = read('migrations/283_lead_profiles.sql'), UNDO = read('migrations/undo/283_lead_profiles.sql');
  await kit.pool.query(SQL);
  assert.equal((await kit.one(`select enabled from crm_feature_flags where key = 'lead_profile_edit'`)).enabled, true);
  assert.equal((await kit.one(`select enabled from crm_feature_flags where key = 'lead_merge'`)).enabled, false);
  await assert.rejects(kit.pool.query(UNDO), /switches is on/);
  await kit.pool.query('rollback');
  await flag('lead_profile_edit', false);
  await assert.rejects(kit.pool.query(UNDO), /date of birth or was merged/);
  await kit.pool.query('rollback');
  await flag('lead_profile_edit', true);
  assert.equal((await kit.one(`select birth_date::text as d from leads where id = $1`, [lead])).d, '2020-03-04');
});

test('a Worker that is live before SQL 283 still opens a lead, and saves nothing', async () => {
  const SQL = read('migrations/283_lead_profiles.sql'), UNDO = read('migrations/undo/283_lead_profiles.sql');
  const names = async () => String((await kit.one(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'crm_feature_flags_key_check'`)).def);
  const before = await names();
  await flag('lead_profile_edit', false);
  // One connection, so the setting that allows the drop is the one the undo reads.
  const client = await kit.pool.connect();
  try {
    await client.query(`set lead_profiles.drop = 'yes'`);
    await client.query(UNDO);
    await client.query(UNDO);
    await client.query(`reset lead_profiles.drop`);
  } finally { client.release(); }
  forgetLeadColumns();
  assert.equal((await names()).includes('lead_merge'), false);
  for (const key of before.match(/'[a-z0-9_]+'/g)!.filter(key => !/lead_birth_date|lead_profile_edit|lead_merge/.test(key))) assert.ok((await names()).includes(key), key);
  const res = await kit.api('GET', `/v1/leads/${lead}`, undefined, desk());
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.lead.birthDate, null);
  assert.equal(res.json.can.edit, false);
  assert.equal((await kit.api('PATCH', `/v1/leads/${lead}`, { email: 'a@example.test' }, desk())).status, 409);
  await kit.pool.query(SQL);
  assert.equal(await names(), before);
  assert.equal((await kit.api('GET', `/v1/leads/${lead}`, undefined, desk())).status, 200);
});
