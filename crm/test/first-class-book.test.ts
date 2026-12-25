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
    { child_name: 'Ava', source: 'facebook', phone: '+16085550100' }, { child_name: 'Ben', source: 'website', phone: '+16085550100' },
  ]);
  await kit.wipe();
  const again = await kit.klass();
  await kit.pool.query(`insert into leads (location_id, guardian_name, email, child_name, source, pipeline_status) values ('verona', 'Dana Example', 'dana@example.test', 'Ava', 'x', 'lost')`);
  await kit.book([{ classId: again }]);
  assert.equal(await kit.count(`leads where pipeline_status = 'lost'`), 1);
  assert.equal(await kit.count(`leads where pipeline_status = 'trial_booked'`), 1);
});

test('email and phone both matching moves the class. Only one of them adds a class and leaves the first', async () => {
  const a = await kit.klass(); const b = await kit.klass(); const c = await kit.klass();
  await kit.book([{ classId: a }]);
  await kit.book([{ classId: b }]);
  assert.equal(await kit.count(`bookings`), 1);
  assert.equal((await kit.one(`select session_id from bookings`)).session_id, b);
  await kit.book([{ classId: c }], { parent: { phone: '6085550222' } });
  assert.equal(await kit.count(`bookings where status = 'booked'`), 2);
  assert.equal(await kit.count(`leads`), 1);
  assert.equal((await kit.one(`select phone from leads`)).phone, '+16085550100', 'a stranger with the email cannot change the phone');
  assert.equal((await kit.one(`select other_phone from first_class_requests where other_phone is not null`)).other_phone, '+16085550222');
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
  for (const bad of ['', 'x', link.slice(0, -2) + 'aa', link.split('.')[0] + '.', null, 7]) assert.equal((await mine(bad as string)).status, 404, String(bad));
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
