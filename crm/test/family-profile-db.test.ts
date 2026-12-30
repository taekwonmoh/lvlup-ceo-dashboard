/**
 * A family changes its own details: what is allowed, and every refusal. Real Postgres, invented
 * people. Every request goes through the Worker's own dispatcher, so the route and the switch are
 * the ones families get.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { signToken, type Actor } from '../src/auth.ts';
import { deskMemberProfile } from '../src/desk-live.ts';
import { handleFamilyProfile, isFamilyProfilePath, SAFETY_CONTACT_MAX, SELF_EDIT_ACTION } from '../src/family-profile.ts';
import { lookupParentByEmail } from '../src/parent-identity.ts';
import { handleProfileEdit } from '../src/profile-routes.ts';
import { dispatchCrm } from '../worker/src/routes.ts';
import { familyKit, type FamilyKit } from './family-accounts-kit.ts';

let kit: FamilyKit;
const SECRET = 'family-profile-test-secret';
const PAT = 'pat.first@example.test', KAI = 'kai.second@example.test', SOLO = 'sol.adult@example.test';

before(async () => { kit = await familyKit('crm_family_profile_self_test'); });
after(async () => { await kit?.pool.end(); });
beforeEach(async () => {
  await kit.pool.query(`truncate profile_audit, family_logins, family_account_mail, member_contacts, payment_splits, public_rate_events, members, guardian_families, guardians, families restart identity cascade`);
  for (const key of ['member_self_edit', 'family_logins', 'split_payments', 'profile_edit']) await kit.flag(key, false);
  await kit.flag('member_self_edit', true);
});

type Reply = { status: number; body: any };
async function http(who: string | Actor | null, method: string, path: string, body?: Record<string, unknown>): Promise<Reply> {
  const actor = typeof who === 'string' ? await kit.signIn(who) : who;
  assert.equal(isFamilyProfilePath(method, path.split('/').filter(Boolean)) || !path.startsWith('/v1/family/profile'), true, `${method} ${path} is a route`);
  const out = await dispatchCrm({
    method, url: new URL('https://crm.test' + path), authorization: actor ? 'Bearer ' + signToken(actor, SECRET) : '',
    readBody: async () => (body ? JSON.stringify(body) : ''), pool: kit.pool as never, env: {}, tokenSecret: SECRET, allowLocalTokens: true,
  });
  return { status: out.status, body: out.body as any };
}
const ok = async (who: string | Actor, method: string, path: string, body?: Record<string, unknown>) => {
  const out = await http(who, method, path, body);
  assert.ok(out.status === 200 || out.status === 201, `${method} ${path} answered ${out.status} ${JSON.stringify(out.body)}`);
  return out.body;
};
const refused = async (who: string | Actor | null, method: string, path: string, body: Record<string, unknown> | undefined, status: number, code: string) => {
  const out = await http(who, method, path, body);
  assert.deepEqual([out.status, out.body?.error?.code], [status, code], `${method} ${path}`);
  return out.body;
};

/** Pat pays, Kai is the other parent. Ana and Abe train at Waunakee. */
async function maple() {
  const home = await kit.family('Maple', { parents: [['Pat', PAT], ['Kai', KAI]], students: [['Ana', '2016-04-01'], ['Abe', '2014-04-01']] });
  await kit.pool.query(`update guardians set phone = case when first_name = 'Pat' then '+16085550141' else '+16085550142' end, phone_2 = case when first_name = 'Kai' then '+16085550143' end`);
  await kit.pool.query(`update members set address_line1 = '1 Sample St', address_city = 'Waunakee', address_region = 'WI', address_postal = '53597', medical_notes = case when first_name = 'Ana' then 'Peanut allergy' end where family_id = $1`, [home.familyId]);
  return { ...home, ana: home.students[0], abe: home.students[1] };
}
const birch = () => kit.family('Birch', { parents: [['Bo', 'bo.other@example.test']], students: [['Bea', '2015-02-02']] });
/** Everything a sign-in is matched by, and every detail a family may not change. */
const fixed = async () => JSON.stringify([
  (await kit.pool.query(`select id, email, secondary_email, email_2, first_name, last_name, relationship from guardians order by id`)).rows,
  (await kit.pool.query(`select id, family_id, location_id, first_name, last_name, birth_date::text, email, rank_label, program_label, status::text, belt_size, uniform_size from members order by id`)).rows,
  (await kit.pool.query(`select guardian_id, family_id, role::text from guardian_families order by 1, 2`)).rows,
  (await kit.pool.query(`select contact_id, email, can_sign_in, can_manage from family_logins order by 1`)).rows,
]);
const audits = async () => (await kit.pool.query(`select actor_email, actor_kind, entity_type, entity_id::text as entity_id, family_id::text as family_id, field, old_value, new_value, changed_by_parent, at from profile_audit where action = $1 order by at, field`, [SELF_EDIT_ACTION])).rows;
const everything = async () => JSON.stringify([
  (await kit.pool.query(`select * from members order by id`)).rows, (await kit.pool.query(`select * from guardians order by id`)).rows,
  (await kit.pool.query(`select * from member_contacts order by id`)).rows, (await kit.pool.query(`select count(*) from profile_audit`)).rows,
]);

test('with the switch off the page is not there and nothing is saved; on, it turns on nothing else', async () => {
  const { ana, familyId } = await maple();
  await kit.flag('member_self_edit', false);
  const was = await everything();
  await refused(PAT, 'GET', '/v1/family/profile', undefined, 404, 'not_found');
  await refused(PAT, 'PATCH', '/v1/family/profile/me', { phone: '6085550199' }, 404, 'not_found');
  await refused(PAT, 'PATCH', `/v1/family/profile/students/${ana}`, { medicalNotes: 'None' }, 404, 'not_found');
  await refused(PAT, 'PATCH', '/v1/family/profile/address', { familyId, line1: '9 New Rd', city: 'Verona', region: 'WI', postal: '53593' }, 404, 'not_found');
  await refused(PAT, 'POST', '/v1/family/profile/contacts', { kind: 'emergency', firstName: 'Gran', lastName: 'Maple', phone: '6085550150' }, 404, 'not_found');
  assert.equal(await everything(), was, 'nothing was written while the switch was off');
  await refused(null, 'GET', '/v1/family/profile', undefined, 401, 'unauthorized');

  await kit.flag('member_self_edit', true);
  assert.equal((await ok(PAT, 'GET', '/v1/family/profile')).on, true);
  // Staff editing has its own setting in the Worker, and this switch does not touch it.
  assert.deepEqual((await kit.pool.query(`select key, enabled from crm_feature_flags where key in ('profile_edit', 'member_self_edit') order by key`)).rows, [{ key: 'member_self_edit', enabled: true }, { key: 'profile_edit', enabled: false }]);
  const staffTry = await handleProfileEdit({ method: 'POST', parts: ['v1', 'profile', 'edit'], search: new URLSearchParams(), actor: kit.staff(), body: { memberId: ana, patch: { medicalNotes: 'Staff note' } }, env: {}, pool: kit.pool as never });
  assert.deepEqual([(staffTry.body as any).persisted, (staffTry.body as any).enabled], [false, false]);
  // The older self path keeps its own setting too, and stays off.
  const oldPath = await http(PAT, 'POST', '/v1/profile/edit', { memberId: ana, patch: { medicalNotes: 'Old path' } });
  assert.equal(oldPath.body.persisted, false);
  const moved = await http(PAT, 'POST', '/v1/profile/household', { op: 'merge', sourceId: familyId, targetId: (await birch()).familyId, confirm: true });
  assert.notEqual(moved.body.persisted, true);
  assert.equal((await kit.pool.query(`select medical_notes from members where id = $1`, [ana])).rows[0].medical_notes, 'Peanut allergy');
});

test('a parent reads their own family and changes a student’s name and medical notes; staff see who, when, old and new', async () => {
  const { ana, abe, familyId } = await maple();
  const before = await fixed();
  const seen = await ok(PAT, 'GET', '/v1/family/profile');
  assert.equal(seen.families.length, 1);
  const home = seen.families[0];
  assert.deepEqual(home.you, { firstName: 'Pat', lastName: 'Maple', phone: '+16085550141', phone2: '' });
  assert.deepEqual(home.students.map((row: any) => [row.firstName, row.preferredName, row.medicalNotes]), [['Abe', '', ''], ['Ana', '', 'Peanut allergy']]);
  assert.deepEqual(home.address, { line1: '1 Sample St', city: 'Waunakee', region: 'WI', postal: '53597', mixed: false });
  assert.doesNotMatch(JSON.stringify(seen), /Kai|kai\.second|5550142|5550143/, 'the other parent’s name, email and phones are not sent');

  const saved = await ok(PAT, 'PATCH', `/v1/family/profile/students/${ana}`, { preferredName: '  Annie ', medicalNotes: 'Peanut allergy.\r\nCarries an inhaler.' });
  assert.deepEqual([saved.saved, saved.changedFields], [true, ['preferredName', 'medicalNotes']]);
  assert.deepEqual(saved.families[0].students.find((row: any) => row.id === ana).preferredName, 'Annie', 'the answer is the page as it is saved');
  assert.deepEqual((await kit.pool.query(`select preferred_name, medical_notes, first_name from members where id = $1`, [ana])).rows[0], { preferred_name: 'Annie', medical_notes: 'Peanut allergy.\nCarries an inhaler.', first_name: 'Ana' });
  assert.equal((await kit.pool.query(`select medical_notes from members where id = $1`, [abe])).rows[0].medical_notes, null, 'the brother is not touched');

  const log = await audits();
  assert.deepEqual(log.map(row => [row.actor_email, row.actor_kind, row.entity_type, row.entity_id, row.family_id, row.field, row.old_value, row.new_value, row.changed_by_parent]), [
    [PAT, 'parent', 'member', ana, familyId, 'medicalNotes', 'Peanut allergy', 'Peanut allergy.\nCarries an inhaler.', true],
    [PAT, 'parent', 'member', ana, familyId, 'preferredName', null, 'Annie', true],
  ]);
  assert.ok(Date.now() - new Date(log[0].at).getTime() < 60_000);

  // The same again changes nothing and writes no second record.
  assert.deepEqual((await ok(PAT, 'PATCH', `/v1/family/profile/students/${ana}`, { preferredName: 'Annie' })).changedFields, []);
  assert.equal((await audits()).length, 2);

  // Staff: on the student's own page, newest first, with an alert for the medical notes.
  const desk = (await deskMemberProfile(kit.pool as never, kit.staff(), ana)).body as any;
  assert.deepEqual(desk.familyChanges.map((row: any) => [row.label, row.by, row.from, row.to, row.notice]).sort(), [
    ['Goes by', 'Pat Maple', '', 'Annie', false],
    ['Medical notes', 'Pat Maple', 'Peanut allergy', 'Peanut allergy.\nCarries an inhaler.', true],
  ]);
  assert.match(desk.familyChanges[0].on, /^\d{4}-\d{2}-\d{2}$/);
  const alert = desk.top.alerts.filter((row: any) => row.kind === 'family_change');
  assert.deepEqual(alert.map((row: any) => [row.tone, row.title]), [['warn', 'The family changed medical notes']]);
  assert.match(alert[0].text, /^Pat Maple on [A-Z][a-z]{2} \d+\./);
  // The brother's page has none of it, and a page nobody changed has no such key.
  const brother = (await deskMemberProfile(kit.pool as never, kit.staff(), abe)).body as any;
  assert.equal('familyChanges' in brother, false);
  assert.equal(brother.top.alerts.some((row: any) => row.kind === 'family_change'), false);
  assert.equal(await fixed(), before, 'no name, birth date, belt, school, or email moved');
});

test('anything that is not on the list is refused whole, and nothing of the request is saved', async () => {
  const { ana, familyId } = await maple();
  const other = await birch();
  const was = await everything();
  const student = [
    { firstName: 'Zed' }, { lastName: 'Zed' }, { birthDate: '2010-01-01' }, { dob: '2010-01-01' }, { email: 'new@example.test' }, { rank: 'Black Belt' }, { rankLabel: 'Black Belt' },
    { locationId: 'verona' }, { status: 'cancelled' }, { familyId: other.familyId }, { family_id: other.familyId }, { program: 'Legacy' }, { price: '0' }, { restrictions: 'none' },
    { staffNotes: 'x' }, { photo: 'x' }, { tags: 'x' }, { addressLine1: '9 New Rd' }, { emailOptIn: 'true' },
  ];
  for (const extra of student) {
    // A good change rides along, and is not saved either.
    await refused(PAT, 'PATCH', `/v1/family/profile/students/${ana}`, { medicalNotes: 'None', ...extra }, 403, 'field_not_allowed');
  }
  for (const extra of [{ email: 'new@example.test' }, { secondaryEmail: 'new@example.test' }, { email2: 'new@example.test' }, { firstName: 'Patricia' }, { lastName: 'Oak' }, { relationship: 'Owner' }, { role: 'payer' }, { guardianId: 'x' }]) {
    await refused(PAT, 'PATCH', '/v1/family/profile/me', { phone: '6085550199', ...extra }, 403, 'field_not_allowed');
  }
  for (const extra of [{ email: 'gran@example.test' }, { getsEmails: 'true' }, { getsTexts: 'true' }, { access: 'signIn' }, { addedBy: 'staff' }, { signIn: 'true' }]) {
    await refused(PAT, 'POST', '/v1/family/profile/contacts', { kind: 'emergency', firstName: 'Gran', lastName: 'Maple', phone: '6085550150', ...extra }, 403, 'field_not_allowed');
  }
  await refused(PAT, 'PATCH', '/v1/family/profile/address', { familyId, line1: '9 New Rd', city: 'Verona', region: 'WI', postal: '53593', locationId: 'verona' }, 403, 'field_not_allowed');
  // A value that is not text is no way around it.
  await refused(PAT, 'PATCH', `/v1/family/profile/students/${ana}`, { medicalNotes: { $set: 'x' } as never }, 400, 'bad_request');
  await refused(PAT, 'POST', '/v1/family/profile/contacts', { kind: 'other', firstName: 'Gran', lastName: 'Maple', phone: '6085550150' }, 400, 'bad_kind');
  // Text the database or a staff screen should never get.
  for (const medicalNotes of ['call ' + 'tel' + ':6085550100', 'see https://example.test', '<b>bold</b>', 'x'.repeat(1001)]) {
    assert.equal((await http(PAT, 'PATCH', `/v1/family/profile/students/${ana}`, { medicalNotes })).status, 400);
  }
  for (const preferredName of ['A1', 'ana@example.test', '<i>', 'x'.repeat(41), '608 555 0100']) {
    assert.equal((await http(PAT, 'PATCH', `/v1/family/profile/students/${ana}`, { preferredName })).status, 400);
  }
  for (const phone of ['12345', 'call me', '+44 20 7946 0000 99']) await refused(PAT, 'PATCH', '/v1/family/profile/me', { phone }, 400, 'bad_phone');
  await refused(PAT, 'PATCH', '/v1/family/profile/me', { phone: '' }, 400, 'phone_required');
  for (const bad of [{ postal: '5359' }, { region: 'Wisconsin' }, { line1: '' }, { city: 'x@example.test' }, { line1: 'sms' + ':6085550100' }]) {
    assert.equal((await http(PAT, 'PATCH', '/v1/family/profile/address', { familyId, line1: '9 New Rd', city: 'Verona', region: 'WI', postal: '53593', ...bad })).status, 400);
  }
  assert.equal(await everything(), was, 'not one refused request changed a row or wrote a record');
});

test('a parent cannot read or change another family', async () => {
  const { familyId } = await maple();
  const other = await birch();
  const bea = other.students[0];
  const theirs = (await ok('bo.other@example.test', 'POST', '/v1/family/profile/contacts', { kind: 'emergency', firstName: 'Nan', lastName: 'Birch', phone: '6085550160' })).contactId;
  const was = await everything();
  assert.doesNotMatch(JSON.stringify(await ok(PAT, 'GET', '/v1/family/profile')), /Birch|Bea|Nan|bo\.other/);
  await refused(PAT, 'PATCH', `/v1/family/profile/students/${bea}`, { medicalNotes: 'x' }, 404, 'not_found');
  await refused(PAT, 'PATCH', '/v1/family/profile/address', { familyId: other.familyId, line1: '9 New Rd', city: 'Verona', region: 'WI', postal: '53593' }, 404, 'not_found');
  await refused(PAT, 'POST', '/v1/family/profile/contacts', { kind: 'pickup', memberId: bea, firstName: 'Pat', lastName: 'Maple' }, 400, 'bad_member');
  await refused(PAT, 'POST', '/v1/family/profile/contacts', { kind: 'pickup', familyId: other.familyId, firstName: 'Pat', lastName: 'Maple' }, 404, 'not_found');
  await refused(PAT, 'PATCH', `/v1/family/profile/contacts/${theirs}`, { firstName: 'Mine' }, 404, 'not_found');
  await refused(PAT, 'DELETE', `/v1/family/profile/contacts/${theirs}`, undefined, 404, 'not_found');
  // Moving one's own contact onto another family's student.
  const mine = (await ok(PAT, 'POST', '/v1/family/profile/contacts', { kind: 'emergency', firstName: 'Gran', lastName: 'Maple', phone: '6085550150' })).contactId;
  await refused(PAT, 'PATCH', `/v1/family/profile/contacts/${mine}`, { memberId: bea }, 400, 'bad_member');
  await ok(PAT, 'DELETE', `/v1/family/profile/contacts/${mine}`);
  assert.equal((await kit.pool.query(`select count(*)::int as n from members where family_id = $1 and medical_notes = 'x'`, [other.familyId])).rows[0].n, 0);
  assert.equal(JSON.parse(await everything())[0].length, JSON.parse(was)[0].length);
  assert.deepEqual((await kit.pool.query(`select first_name, family_id::text as family_id from member_contacts`)).rows, [{ first_name: 'Nan', family_id: other.familyId }]);
  // A login with a family id that is not its own gets nothing either: the email decides, not the id.
  const forged = { ...(await kit.signIn(PAT)), familyIds: [familyId, other.familyId] } as Actor;
  assert.doesNotMatch(JSON.stringify(await ok(forged, 'GET', '/v1/family/profile')), /Birch|Bea/);
  await refused(forged, 'PATCH', `/v1/family/profile/students/${bea}`, { medicalNotes: 'x' }, 404, 'not_found');
});

test('somebody who was only given a sign-in, and a student’s own sign-in, cannot open or change it; an adult alone on an account can', async () => {
  const { ana, familyId } = await maple();
  await kit.flag('family_logins', true);
  const helper = (await kit.call(await kit.signIn(PAT), 'POST', '/v1/family/contacts', { firstName: 'Uma', lastName: 'Friend', email: 'uma@example.test', access: { signIn: true, manage: true } })).contact;
  assert.equal(helper.access.signIn, true);
  const uma = await kit.signIn('uma@example.test');
  assert.deepEqual(uma.familyIds, [familyId], 'she does sign in to the family');
  await kit.pool.query(`update members set email = 'ana.student@example.test' where id = $1`, [ana]);
  const child = await kit.signIn('ana.student@example.test');
  assert.deepEqual([child.role, child.familyIds], ['member', [familyId]]);
  const was = await everything();
  for (const who of [uma, child]) {
    await refused(who, 'GET', '/v1/family/profile', undefined, 403, 'parent_only');
    await refused(who, 'PATCH', `/v1/family/profile/students/${ana}`, { medicalNotes: 'None' }, 403, 'parent_only');
    await refused(who, 'PATCH', '/v1/family/profile/me', { phone: '6085550199' }, 403, 'parent_only');
    await refused(who, 'PATCH', '/v1/family/profile/address', { familyId, line1: '9 New Rd', city: 'Verona', region: 'WI', postal: '53593' }, 403, 'parent_only');
    await refused(who, 'POST', '/v1/family/profile/contacts', { kind: 'pickup', firstName: 'Uma', lastName: 'Friend' }, 403, 'parent_only');
  }
  assert.equal(await everything(), was);
  // Staff with no family of their own have no page here.
  await refused(kit.staff(), 'GET', '/v1/family/profile', undefined, 403, 'parent_only');
  // Staff who look at the family's page as the parent can read nothing new and change nothing.
  const viewing = { ...(await kit.signIn(PAT)), viewAs: { name: 'Pat Maple', canSignIn: true, partial: false, staffEmail: 'lead@example.test', expiresAt: '2099-01-01T00:00:00Z', locationIds: null } } as Actor;
  await assert.rejects(handleFamilyProfile({ method: 'PATCH', parts: ['v1', 'family', 'profile', 'students', ana], actor: viewing, body: { medicalNotes: 'None' }, pool: kit.pool as never }), (err: any) => err.code === 'view_only' && err.status === 403);
  assert.equal(await everything(), was);

  // An adult who trains, with nobody else on the account: their own details, and no phone of a parent to change.
  const solo = await kit.family('Oak', { students: [['Sol', '1990-05-05', SOLO]] });
  const page = await ok(SOLO, 'GET', '/v1/family/profile');
  assert.deepEqual([page.families.length, page.families[0].you, page.families[0].students[0].firstName], [1, null, 'Sol']);
  assert.deepEqual((await ok(SOLO, 'PATCH', `/v1/family/profile/students/${solo.students[0]}`, { medicalNotes: 'Asthma' })).changedFields, ['medicalNotes']);
  assert.deepEqual((await ok(SOLO, 'PATCH', '/v1/family/profile/address', { line1: '4 Oak Ct', city: 'De Forest', region: 'wi', postal: '53532' })).changedFields.sort(), ['addressCity', 'addressLine1', 'addressPostal', 'addressRegion']);
  await refused(SOLO, 'PATCH', '/v1/family/profile/me', { phone: '6085550199' }, 409, 'ask_front_desk');
});

test('a parent changes their own phone numbers and nobody else’s, and no sign-in email can move', async () => {
  await maple();
  const before = await fixed();
  const logins = async () => JSON.stringify([await lookupParentByEmail(kit.pool as never, PAT), await lookupParentByEmail(kit.pool as never, KAI)]);
  const who = await logins();
  const saved = await ok(KAI, 'PATCH', '/v1/family/profile/me', { phone: '(608) 555-0177', phone2: '' });
  assert.deepEqual(saved.changedFields, ['phone', 'phone2']);
  assert.deepEqual(saved.families[0].you, { firstName: 'Kai', lastName: 'Maple', phone: '+16085550177', phone2: '' });
  assert.deepEqual((await kit.pool.query(`select first_name, phone, phone_2 from guardians order by first_name`)).rows, [
    { first_name: 'Kai', phone: '+16085550177', phone_2: null }, { first_name: 'Pat', phone: '+16085550141', phone_2: null },
  ]);
  assert.deepEqual((await audits()).map(row => [row.actor_email, row.entity_type, row.field, row.old_value, row.new_value]), [
    [KAI, 'guardian', 'phone', '+16085550142', '+16085550177'], [KAI, 'guardian', 'phone2', '+16085550143', null],
  ]);
  assert.equal(await fixed(), before, 'every email and name is what it was');
  assert.equal(await logins(), who, 'both parents still sign in to the same family, and nobody else does');
});

test('the home address is for the parent who pays, one for the whole family', async () => {
  const { familyId, ana, abe } = await maple();
  await kit.pool.query(`update members set address_line1 = '2 Other St' where id = $1`, [abe]);
  // The other parent may live somewhere else: they do not read it and do not change it.
  const kai = await ok(KAI, 'GET', '/v1/family/profile');
  assert.equal(kai.families[0].address, null);
  assert.doesNotMatch(JSON.stringify(kai), /Sample St|Other St|53597/);
  const was = await everything();
  await refused(KAI, 'PATCH', '/v1/family/profile/address', { familyId, line1: '9 New Rd', city: 'Verona', region: 'WI', postal: '53593' }, 409, 'ask_front_desk');
  assert.equal(await everything(), was);

  const pat = await ok(PAT, 'GET', '/v1/family/profile');
  assert.equal(pat.families[0].address.mixed, true, 'the page says the students differ');
  const saved = await ok(PAT, 'PATCH', '/v1/family/profile/address', { familyId, line1: ' 9  New Rd ', city: 'Verona', region: 'wi', postal: '53593' });
  assert.deepEqual(saved.families[0].address, { line1: '9 New Rd', city: 'Verona', region: 'WI', postal: '53593', mixed: false });
  assert.deepEqual((await kit.pool.query(`select distinct address_line1, address_city, address_region, address_postal from members where family_id = $1`, [familyId])).rows, [{ address_line1: '9 New Rd', address_city: 'Verona', address_region: 'WI', address_postal: '53593' }]);
  const log = (await audits()).map(row => [row.entity_id, row.field, row.old_value, row.new_value]);
  assert.equal(log.length, 6, 'street, city and ZIP for each of two students; the state did not change');
  assert.ok(log.some(row => row[0] === abe && row[1] === 'addressLine1' && row[2] === '2 Other St' && row[3] === '9 New Rd'));
  assert.ok(log.some(row => row[0] === ana && row[1] === 'addressPostal' && row[2] === '53597' && row[3] === '53593'));
  const desk = (await deskMemberProfile(kit.pool as never, kit.staff(), ana)).body as any;
  assert.equal(desk.profile.address, '9 New Rd, Verona, WI 53593');
  assert.equal(desk.top.alerts.some((row: any) => row.kind === 'family_change'), false, 'an address is no alert');
});

test('emergency contacts and pickup people: add, change, remove, each with a record; the school’s own are hidden and fixed', async () => {
  const { familyId, ana } = await maple();
  const studio = await kit.idOf(`insert into member_contacts (family_id, kind, first_name, last_name, relationship, phone) values ($1, 'emergency', 'Opa', 'Maple', 'Grandpa', '+16085550170')`, [familyId]);
  const gran = (await ok(PAT, 'POST', '/v1/family/profile/contacts', { kind: 'emergency', firstName: 'Gran', lastName: 'Maple', relationship: 'Grandma', phone: '608-555-0150' }));
  assert.equal(gran.changedFields[0], 'contact');
  const pick = (await ok(KAI, 'POST', '/v1/family/profile/contacts', { kind: 'pickup', memberId: ana, firstName: 'Noor', lastName: 'Friend', relationship: 'Neighbor' })).contactId;
  await refused(PAT, 'POST', '/v1/family/profile/contacts', { kind: 'emergency', firstName: 'No', lastName: 'Phone' }, 400, 'phone_required');

  const list = (await ok(PAT, 'GET', '/v1/family/profile')).families[0].contacts;
  assert.deepEqual(list.map((row: any) => [row.kind, row.firstName, row.relationship, row.phone, row.editable, row.memberId]), [
    ['emergency', 'Opa', 'Grandpa', 'ends in 70', false, null],
    ['emergency', 'Gran', 'Grandma', '+16085550150', true, null],
    ['pickup', 'Noor', 'Neighbor', '', true, ana],
  ]);
  assert.deepEqual((await kit.pool.query(`select kind, added_by, gets_texts, gets_emails, email from member_contacts where id = $1`, [gran.contactId])).rows[0], { kind: 'emergency', added_by: 'family', gets_texts: false, gets_emails: false, email: null });

  await refused(PAT, 'PATCH', `/v1/family/profile/contacts/${studio}`, { phone: '6085550171' }, 403, 'studio_contact');
  await refused(PAT, 'DELETE', `/v1/family/profile/contacts/${studio}`, undefined, 403, 'studio_contact');
  // The older contact page cannot change these either: it keeps no record of old and new.
  const old = await kit.signIn(PAT);
  await assert.rejects(kit.call(old, 'PATCH', `/v1/family/contacts/${gran.contactId}`, { email: 'gran@example.test', getsEmails: true }), (err: any) => err.code === 'use_profile');
  await assert.rejects(kit.call(old, 'DELETE', `/v1/family/contacts/${gran.contactId}`), (err: any) => err.code === 'use_profile');

  assert.deepEqual((await ok(PAT, 'PATCH', `/v1/family/profile/contacts/${gran.contactId}`, { phone: '6085550151' })).changedFields, ['emergencyContact']);
  await refused(PAT, 'PATCH', `/v1/family/profile/contacts/${gran.contactId}`, { phone: '' }, 400, 'phone_required');
  await ok(PAT, 'DELETE', `/v1/family/profile/contacts/${pick}`);
  assert.deepEqual((await audits()).map(row => [row.actor_email, row.entity_type, row.field, row.old_value, row.new_value]), [
    [PAT, 'member_contact', 'emergencyContact', null, 'Gran Maple, Grandma, +16085550150, for every student'],
    [KAI, 'member_contact', 'pickupPerson', null, 'Noor Friend, Neighbor, for Ana'],
    [PAT, 'member_contact', 'emergencyContact', 'Gran Maple, Grandma, +16085550150, for every student', 'Gran Maple, Grandma, +16085550151, for every student'],
    [PAT, 'member_contact', 'pickupPerson', 'Noor Friend, Neighbor, for Ana', null],
  ]);
  const desk = (await deskMemberProfile(kit.pool as never, kit.staff(), ana)).body as any;
  assert.deepEqual(desk.top.alerts.filter((row: any) => row.kind === 'family_change').map((row: any) => row.title).sort(), ['The family changed an emergency contact', 'The family changed who can pick up']);
  assert.equal(desk.familyChanges.length, 4);
  assert.equal(desk.familyChanges.every((row: any) => row.notice), true);

  for (let i = 0; i < SAFETY_CONTACT_MAX - 1; i += 1) await ok(PAT, 'POST', '/v1/family/profile/contacts', { kind: 'pickup', firstName: 'Friend', lastName: 'Number' + 'abcdefghij'[i] });
  await refused(PAT, 'POST', '/v1/family/profile/contacts', { kind: 'pickup', firstName: 'One', lastName: 'More' }, 409, 'too_many_contacts');
});

test('two parents who each pay a part: neither reads the other’s phone, address, or people', async () => {
  const { familyId, ana } = await maple();
  await kit.split(familyId);
  const grans = (await ok(PAT, 'POST', '/v1/family/profile/contacts', { kind: 'emergency', firstName: 'Gran', lastName: 'Maple', relationship: 'Grandma', phone: '6085550150' })).contactId;
  // A row from before that is really the other parent, by number.
  await kit.pool.query(`insert into member_contacts (family_id, kind, first_name, last_name, relationship, phone) values ($1, 'emergency', 'K', 'M', 'Dad', '+16085550142')`, [familyId]);
  const kai = await ok(KAI, 'GET', '/v1/family/profile');
  const home = kai.families[0];
  assert.deepEqual(home.you, { firstName: 'Kai', lastName: 'Maple', phone: '+16085550142', phone2: '+16085550143' });
  assert.equal(home.address, null, 'the address is nobody’s here');
  assert.deepEqual(home.contacts.map((row: any) => [row.firstName, row.lastName, row.relationship, row.phone, row.editable]).sort(), [['Gran', 'Maple', '', '', false], ['K', 'M', '', '', false]]);
  assert.doesNotMatch(JSON.stringify(kai), /Pat|pat\.first|5550141|5550150|Sample St/);
  const pat = await ok(PAT, 'GET', '/v1/family/profile');
  assert.deepEqual(pat.families[0].contacts.map((row: any) => [row.firstName, row.phone, row.editable]).sort(), [['Another parent', '', false], ['Gran', '+16085550150', true]]);
  assert.doesNotMatch(JSON.stringify(pat), /Kai|kai\.second|5550142|5550143/);

  const was = await everything();
  await refused(KAI, 'PATCH', `/v1/family/profile/contacts/${grans}`, { phone: '6085550199' }, 403, 'not_yours');
  await refused(KAI, 'DELETE', `/v1/family/profile/contacts/${grans}`, undefined, 403, 'not_yours');
  for (const who of [PAT, KAI]) await refused(who, 'PATCH', '/v1/family/profile/address', { familyId, line1: '9 New Rd', city: 'Verona', region: 'WI', postal: '53593' }, 409, 'ask_front_desk');
  assert.equal(await everything(), was);
  // Each still looks after the student and their own number.
  assert.deepEqual((await ok(KAI, 'PATCH', `/v1/family/profile/students/${ana}`, { medicalNotes: 'Peanut allergy. EpiPen in bag.' })).changedFields, ['medicalNotes']);
  assert.deepEqual((await ok(KAI, 'PATCH', '/v1/family/profile/me', { phone2: '' })).changedFields, ['phone2']);
  assert.equal((await kit.pool.query(`select phone from guardians where first_name = 'Pat'`)).rows[0].phone, '+16085550141');
});

test('one sign-in can only make so many changes in a day', async () => {
  const { ana, familyId } = await maple();
  await kit.pool.query(
    `insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, new_value, changed_by_parent)
     select $1, 'guardian', 'parent', $2, 'member', $3, $4, 'medicalNotes', 'n' || n, true from generate_series(1, 60) n`, [PAT, SELF_EDIT_ACTION, ana, familyId]);
  await refused(PAT, 'PATCH', `/v1/family/profile/students/${ana}`, { medicalNotes: 'One more' }, 429, 'rate_limited');
  assert.deepEqual((await ok(KAI, 'PATCH', `/v1/family/profile/students/${ana}`, { medicalNotes: 'From Kai' })).changedFields, ['medicalNotes']);
});

test('LVLUP families only: a Go Ninja family has no page, and a family on both sides changes only its LVLUP students', async () => {
  // Nobody at an LVLUP school: the same answer as the switch being off, for every route.
  const ninja = await kit.family('Cedar', { parents: [['Nia', 'nia.ninja@example.test']], students: [['Noa', '2017-03-03', undefined, 'goninjaW'], ['Nell', '2018-03-03', undefined, 'goninjaV']] });
  const NIA = 'nia.ninja@example.test';
  const before = await everything();
  await refused(NIA, 'GET', '/v1/family/profile', undefined, 404, 'not_found');
  await refused(NIA, 'PATCH', '/v1/family/profile/me', { phone2: '6085550160' }, 404, 'not_found');
  await refused(NIA, 'PATCH', `/v1/family/profile/students/${ninja.students[0]}`, { medicalNotes: 'Bee stings' }, 404, 'not_found');
  await refused(NIA, 'PATCH', '/v1/family/profile/address', { familyId: ninja.familyId, line1: '9 Sample Rd', city: 'Verona', region: 'WI', postal: '53593' }, 404, 'not_found');
  await refused(NIA, 'POST', '/v1/family/profile/contacts', { kind: 'emergency', firstName: 'Gran', lastName: 'Cedar', phone: '6085550161' }, 404, 'not_found');
  assert.equal(await everything(), before, 'nothing was saved and nothing was recorded');

  // Both sides: Lio trains at Verona, Gus goes to Go Ninja Waunakee.
  const DEE = 'dee.both@example.test';
  const both = await kit.family('Elm', { parents: [['Dee', DEE]], students: [['Lio', '2015-05-05', undefined, 'verona'], ['Gus', '2017-05-05', undefined, 'goninjaW']] });
  const [lio, gus] = both.students;
  await kit.pool.query(`update guardians set phone = '+16085550162' where lower(email) = $1`, [DEE]);
  await kit.pool.query(`update members set medical_notes = 'Gus: asthma' where id = $1`, [gus]);
  const forGus = await kit.idOf(`insert into member_contacts (family_id, member_id, kind, first_name, last_name, relationship, phone, added_by) values ($1, $2, 'pickup', 'Uma', 'Elm', 'Aunt', '+16085550163', 'family')`, [both.familyId, gus]);

  const page = (await ok(DEE, 'GET', '/v1/family/profile')).families[0];
  assert.deepEqual(page.students.map((row: any) => row.firstName), ['Lio'], 'the Go Ninja student is not on the page');
  assert.deepEqual(page.contacts, [], 'and nobody who is only for that student');
  assert.doesNotMatch(JSON.stringify(page), /asthma|Uma|Gus/);

  await refused(DEE, 'PATCH', `/v1/family/profile/students/${gus}`, { medicalNotes: 'Changed', preferredName: 'Gussie' }, 404, 'not_found');
  await refused(DEE, 'POST', '/v1/family/profile/contacts', { kind: 'pickup', memberId: gus, firstName: 'Ola', lastName: 'Elm' }, 400, 'bad_member');
  await refused(DEE, 'PATCH', `/v1/family/profile/contacts/${forGus}`, { firstName: 'Other' }, 404, 'not_found');
  await refused(DEE, 'DELETE', `/v1/family/profile/contacts/${forGus}`, undefined, 404, 'not_found');
  assert.deepEqual((await kit.pool.query(`select medical_notes, preferred_name from members where id = $1`, [gus])).rows[0], { medical_notes: 'Gus: asthma', preferred_name: null });
  assert.equal((await kit.pool.query(`select first_name from member_contacts where id = $1`, [forGus])).rows[0].first_name, 'Uma');
  assert.equal((await audits()).length, 0);

  // The LVLUP student, and what belongs to the whole family, can be changed.
  assert.deepEqual((await ok(DEE, 'PATCH', `/v1/family/profile/students/${lio}`, { medicalNotes: 'Peanut allergy' })).changedFields, ['medicalNotes']);
  assert.deepEqual((await ok(DEE, 'PATCH', '/v1/family/profile/me', { phone2: '608-555-0164' })).changedFields, ['phone2']);
  const gran = await ok(DEE, 'POST', '/v1/family/profile/contacts', { kind: 'emergency', firstName: 'Gran', lastName: 'Elm', phone: '608-555-0165' });
  assert.deepEqual(gran.families[0].contacts.map((row: any) => [row.firstName, row.memberId]), [['Gran', null]]);
  await ok(DEE, 'PATCH', `/v1/family/profile/contacts/${gran.contactId}`, { memberId: lio });
  await refused(DEE, 'PATCH', `/v1/family/profile/contacts/${gran.contactId}`, { memberId: gus }, 400, 'bad_member');
  await ok(DEE, 'PATCH', '/v1/family/profile/address', { familyId: both.familyId, line1: '7 Sample Ct', city: 'Verona', region: 'WI', postal: '53593' });
  assert.deepEqual((await kit.pool.query(`select address_line1 from members where family_id = $1 order by first_name`, [both.familyId])).rows.map(row => row.address_line1), ['7 Sample Ct', '7 Sample Ct'], 'one home, so one address for both');
  assert.deepEqual((await kit.pool.query(`select medical_notes from members where id = $1`, [gus])).rows[0], { medical_notes: 'Gus: asthma' });
});
