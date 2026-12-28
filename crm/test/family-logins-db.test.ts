/** Other adults on a family account: who may add them, what they may open, and what staff see. Invented people. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { CrmError } from '../src/errors.ts';
import { familyEmailToken, sendFamilyMail } from '../src/family-account-mail.ts';
import { FAMILY_LOGIN_MAX, handleFamilyEmail, noteFirstSignIn } from '../src/family-logins.ts';
import { guardianFamilies } from '../src/member-payment-methods.ts';
import { lookupParentByEmail } from '../src/parent-identity.ts';
import { deskMemberProfile } from '../src/desk-live.ts';
import { receiptParents } from '../src/tuition-receipts.ts';
import { ENV, familyKit, type FamilyKit } from './family-accounts-kit.ts';

let kit: FamilyKit;
const refuses = (code: string, status: number) => (err: unknown) => err instanceof CrmError && err.code === code && err.status === status;
const gran = (over: Record<string, unknown> = {}) => ({ firstName: 'Gran', lastName: 'Alder', relationship: 'Grandmother', email: 'gran@example.test', access: { signIn: true, newsletters: true }, ...over });

before(async () => { kit = await familyKit('crm_family_logins_test'); });
after(async () => { await kit?.pool.end(); });
beforeEach(async () => {
  await kit.pool.query(`truncate family_logins, message_choices, family_account_mail, family_link_requests, member_contacts, outbound_message_log, message_suppressions, public_rate_events, tuition_receipt_choices, members, guardian_families, guardians, families cascade`);
  kit.mail.length = 0;
  await kit.flag('family_logins', true);
});

const alder = () => kit.family('Alder', { parents: [['Pat', 'pat@example.test'], ['Sam', 'sam@example.test']], students: [['Ana', '2016-04-01'], ['Abe', '2009-04-01', 'abe@example.test']] });
const send = () => sendFamilyMail(kit.pool as never, ENV, kit.deps());

test('with the switch off nothing is new: same answers, no sign-in, and no row', async () => {
  await alder();
  await kit.flag('family_logins', false);
  const pat = await kit.signIn('pat@example.test');
  const { contact } = await kit.call(pat, 'POST', '/v1/family/contacts', gran());
  assert.equal('access' in contact, false);
  assert.deepEqual(Object.keys(await kit.call(pat, 'GET', '/v1/family/contacts')), ['contacts']);
  await assert.rejects(kit.call(pat, 'PUT', `/v1/family/contacts/${contact.id}/access`, { signIn: true }), refuses('not_found', 404));
  assert.equal((await kit.pool.query(`select 1 from family_logins`)).rowCount, 0);
  assert.equal(await lookupParentByEmail(kit.pool as never, 'gran@example.test'), null);
});

test('an added adult opens the whole family, and stops at the next request after they are removed', async () => {
  const { familyId, students } = await alder();
  const pat = await kit.signIn('pat@example.test');
  const { contact } = await kit.call(pat, 'POST', '/v1/family/contacts', gran());
  assert.deepEqual(contact.access, { signIn: true, newsletters: true, manage: false, state: 'waiting', newslettersState: 'waiting' });

  const seen = await kit.signIn('gran@example.test');
  assert.deepEqual([seen.role, seen.familyIds, seen.memberId], ['guardian', [familyId], null]);
  assert.deepEqual(await guardianFamilies(kit.pool as never, seen), [familyId]);

  await noteFirstSignIn(kit.pool as never, seen);
  const { contacts, rules } = await kit.call(pat, 'GET', '/v1/family/contacts');
  assert.deepEqual([contacts[0].access.state, contacts[0].access.newslettersState], ['on', 'on'], 'the first sign-in proves the inbox');
  assert.deepEqual(rules, { canAdd: true, canRemove: true, canLetManage: true, askSchool: false, max: 5, left: 4 });

  await send();
  assert.deepEqual(kit.mail.map(row => [row.to, row.subject]).sort(), [
    ['gran@example.test', 'Pat Alder added you to their LVLUP family account'], ['pat@example.test', 'Gran Alder was added to your family account'],
  ]);
  await kit.call(pat, 'PUT', `/v1/family/contacts/${contact.id}/access`, { signIn: false, newsletters: false });
  assert.equal(await lookupParentByEmail(kit.pool as never, 'gran@example.test'), null);
  await send();
  assert.equal(kit.mail[2].subject, 'Gran Alder was removed from your family account');
  const actions = (await kit.pool.query(`select action, actor_email from profile_audit where entity_type = 'contact' order by at, id`)).rows;
  assert.deepEqual(actions.map(row => row.action), ['login.add', 'login.first_sign_in', 'login.remove']);
  assert.equal(students.length, 2);
});

test('who may add, remove, and let others manage', async () => {
  await alder();
  const [pat, sam, abe] = [await kit.signIn('pat@example.test'), await kit.signIn('sam@example.test'), await kit.signIn('abe@example.test')];
  await assert.rejects(kit.call(abe, 'POST', '/v1/family/contacts', gran()), refuses('forbidden', 403), 'a student adds nobody');
  const { contact } = await kit.call(sam, 'POST', '/v1/family/contacts', gran());
  const url = `/v1/family/contacts/${contact.id}`;
  await assert.rejects(kit.call(sam, 'PUT', `${url}/access`, { signIn: false }), refuses('not_allowed', 403), 'only the paying parent takes a sign-in away');
  await assert.rejects(kit.call(sam, 'DELETE', url), refuses('not_allowed', 403), 'also not by deleting the contact');
  await assert.rejects(kit.call(sam, 'PUT', `${url}/access`, { manage: true }), refuses('not_allowed', 403));
  const helper = await kit.signIn('gran@example.test');
  await assert.rejects(kit.call(helper, 'POST', '/v1/family/contacts', gran({ email: 'aunt@example.test' })), refuses('not_allowed', 403));
  await assert.rejects(kit.call(helper, 'PATCH', url, { phone: '5555550110' }), refuses('not_allowed', 403));

  await kit.call(pat, 'PUT', `${url}/access`, { manage: true });
  const aunt = (await kit.call(helper, 'POST', '/v1/family/contacts', gran({ firstName: 'Aunt', email: 'aunt@example.test' }))).contact;
  await kit.call(helper, 'DELETE', `/v1/family/contacts/${aunt.id}`);
  await assert.rejects(kit.call(helper, 'POST', '/v1/family/contacts', gran({ email: 'pat@example.test' })), refuses('already_on_account', 409), 'the paying parent is not on this list');
  await assert.rejects(kit.call(pat, 'PATCH', url, { email: 'new@example.test' }), refuses('has_access', 409), 'the email behind a sign-in cannot be swapped');
  await assert.rejects(kit.call(pat, 'POST', '/v1/family/contacts', gran({ email: 'gran@example.test' })), refuses('already_on_account', 409));
  await assert.rejects(kit.call(pat, 'POST', '/v1/family/contacts', gran({ email: '', phone: '5555550111' })), refuses('email_needed', 400));
  assert.equal((await kit.pool.query(`select 1 from member_contacts`)).rowCount, 1, 'a refused add leaves no contact behind');
});

test('five people at most, and staff with no lead role cannot change a sign-in', async () => {
  const { students } = await alder();
  const pat = await kit.signIn('pat@example.test');
  for (let n = 0; n < FAMILY_LOGIN_MAX; n += 1) await kit.call(pat, 'POST', '/v1/family/contacts', gran({ email: `p${n}@example.test` }));
  await assert.rejects(kit.call(pat, 'POST', '/v1/family/contacts', gran({ email: 'p9@example.test' })), refuses('too_many_people', 409));
  const desk = kit.staff(['waunakee'], 'front_desk');
  const cid = (await kit.pool.query(`select id from member_contacts limit 1`)).rows[0].id;
  await assert.rejects(kit.call(desk, 'PUT', `/v1/desk/members/${students[0]}/contacts/${cid}/access`, { signIn: false }), refuses('forbidden', 403));
  assert.equal((await kit.call(desk, 'PUT', `/v1/desk/members/${students[0]}/contacts/${cid}/access`, { newsletters: false })).contact.access.newsletters, false);
});

test('an email somebody else already uses looks the same to the parent, opens nothing, and goes to staff', async () => {
  const { students, familyId } = await alder();
  const birch = await kit.family('Birch', { parents: [['Bo', 'bo@example.test']], students: [['Bea', '2006-01-01', 'bea@example.test']] });
  const pat = await kit.signIn('pat@example.test');
  const fresh = (await kit.call(pat, 'POST', '/v1/family/contacts', gran())).contact.access;
  for (const email of ['bo@example.test', 'bea@example.test']) {
    const { contact } = await kit.call(pat, 'POST', '/v1/family/contacts', gran({ email }));
    assert.deepEqual(contact.access, fresh, 'the same answer as for an unknown email');
  }
  const bo = await kit.signIn('bo@example.test');
  await noteFirstSignIn(kit.pool as never, bo);
  assert.deepEqual(bo.familyIds, [birch.familyId]);
  assert.deepEqual([(await kit.signIn('bea@example.test')).role, (await kit.signIn('bea@example.test')).familyIds], ['member', [birch.familyId]]);
  assert.equal((await kit.call(pat, 'GET', '/v1/family/contacts')).contacts.every((row: any) => row.access.state === 'waiting'), true);
  await send();
  assert.deepEqual(kit.mail.filter(row => /bo@|bea@/.test(row.to)), [], 'no invite to somebody else’s address');

  const lead = kit.staff();
  const list = await kit.call(lead, 'GET', '/v1/desk/family-requests');
  assert.deepEqual(list.emails.map((row: any) => [row.email, row.alsoUsedBy[0].name]), [['bo@example.test', 'Bea Birch'], ['bea@example.test', 'Bea Birch']]);
  assert.deepEqual((await kit.call(kit.staff(['verona']), 'GET', '/v1/desk/family-requests')).emails, []);
  const boRow = list.emails[0];
  const allowed = await kit.call(lead, 'PUT', `/v1/desk/members/${boRow.memberId}/contacts/${boRow.contactId}/access`, { allow: true });
  assert.equal(allowed.contact.access.needsStaff, false);
  assert.deepEqual((await kit.signIn('bo@example.test')).familyIds.sort(), [birch.familyId, familyId].sort());
  const bea = list.emails[1];
  await assert.rejects(kit.call(lead, 'PUT', `/v1/desk/members/${bea.memberId}/contacts/${bea.contactId}/access`, { allow: true }), refuses('student_elsewhere', 409), 'it would open the whole Birch account to Bea');
  assert.equal((await kit.signIn('bea@example.test')).role, 'member');
  const page = (await deskMemberProfile(kit.pool as never, lead, students[0])).body as any;
  assert.deepEqual(page.familyAccounts, { logins: true, links: false, canChange: true });
  assert.equal(page.contacts.filter((row: any) => row.access?.needsStaff).length, 1);
});

test('where two parents each pay a part, only staff add a sign-in, and that person sees no payments', async () => {
  const { familyId, students } = await alder();
  await kit.pool.query(`create table if not exists payment_splits (family_id uuid not null)`);
  await kit.pool.query(`insert into payment_splits values ($1)`, [familyId]);
  try {
    const pat = await kit.signIn('pat@example.test');
    assert.equal((await kit.call(pat, 'GET', '/v1/family/contacts')).rules.askSchool, true);
    await assert.rejects(kit.call(pat, 'POST', '/v1/family/contacts', gran()), refuses('ask_school', 409));
    await kit.call(kit.staff(), 'POST', `/v1/desk/members/${students[0]}/contacts`, gran());
    const seen = await kit.signIn('gran@example.test');
    assert.deepEqual(seen.familyIds, [familyId]);
    await assert.rejects(guardianFamilies(kit.pool as never, seen), refuses('guardian_only', 403));
    await send();
    assert.equal(kit.mail.some(row => /saved/.test(row.text)), false, 'the emails do not promise the cards');
  } finally {
    await kit.pool.query(`drop table payment_splits`);
  }
});

test('newsletters wait for a yes from that inbox, and opening the link changes nothing', async () => {
  await alder();
  const pat = await kit.signIn('pat@example.test');
  const { contact } = await kit.call(pat, 'POST', '/v1/family/contacts', gran({ access: { newsletters: true } }));
  assert.equal(await lookupParentByEmail(kit.pool as never, 'gran@example.test'), null, 'newsletters alone are no sign-in');
  await send();
  const link = kit.mail.find(row => row.to === 'gran@example.test')!.text.match(/t=(\S+)/)![1];
  assert.equal(link, familyEmailToken(ENV, contact.id, 'gran@example.test'));
  const press = (method: string, choice: string | null, token = link) => handleFamilyEmail({ method, choice, token, pool: kit.pool as never, env: ENV });
  const state = async () => (await kit.call(pat, 'GET', '/v1/family/contacts')).contacts[0]?.access?.newslettersState;
  const opened = await press('GET', 'yes');
  assert.match(opened.text, /Yes, send me newsletters/);
  assert.equal(await state(), 'waiting');
  assert.equal((await press('POST', 'yes', link.slice(0, -1) + (link.endsWith('0') ? '1' : '0'))).status, 404);
  assert.equal((await press('POST', 'yes')).status, 200);
  assert.equal(await state(), 'on');
  await press('POST', 'no');
  assert.equal((await kit.pool.query(`select 1 from family_logins`)).rowCount, 0);
  assert.equal((await press('POST', 'yes')).status, 404);
});

test('mail goes out only while the switch is on, once, and never for somebody removed again', async () => {
  await alder();
  const pat = await kit.signIn('pat@example.test');
  const { contact } = await kit.call(pat, 'POST', '/v1/family/contacts', gran());
  await kit.flag('family_logins', false);
  assert.deepEqual(await send(), { sent: 0 });
  await kit.flag('family_logins', true);
  await kit.call(pat, 'DELETE', `/v1/family/contacts/${contact.id}`);
  await send();
  await send();
  assert.deepEqual(kit.mail.map(row => row.to), ['pat@example.test', 'pat@example.test']);
});

test('an added adult can choose tuition receipts like a parent', async () => {
  const { familyId } = await alder();
  await kit.call(await kit.signIn('pat@example.test'), 'POST', '/v1/family/contacts', gran());
  await kit.pool.query(`insert into tuition_receipt_choices (email, wants, updated_by) values ('gran@example.test', true, 'gran@example.test')`);
  assert.deepEqual((await receiptParents(kit.pool as never, familyId)).map(row => row.email), ['gran@example.test']);
});
