/** What a new sign-in or a join must not open on the older routes and staff tools. Real Postgres, invented people. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Actor } from '../src/auth.ts';
import { CrmError } from '../src/errors.ts';
import { handleGuardianEdit } from '../src/guardian-edit.ts';
import { handleNewsletter } from '../src/html-newsletter.ts';
import { importHouseholdsAndContacts } from '../src/import-job.ts';
import { handlePlatform } from '../src/platform-api.ts';
import { applyRealProfileEdit } from '../src/profile-edit-apply.ts';
import { applyRealHouseholdOp } from '../src/profile-household-apply.ts';
import { listContacts, replaceContacts } from '../src/profiles.ts';
import { handleStaffMessages } from '../src/staff-messages.ts';
import { ENV, familyKit, type FamilyKit } from './family-accounts-kit.ts';

let kit: FamilyKit;
const refuses = (code: string, status: number) => (err: unknown) => err instanceof CrmError && err.code === code && err.status === status;
before(async () => { kit = await familyKit('crm_family_reach_test'); });
after(async () => { await kit?.pool.end(); });
beforeEach(async () => {
  await kit.pool.query(`drop table if exists payment_splits`);
  await kit.pool.query(`truncate family_logins, message_choices, family_account_mail, family_link_requests, member_contacts, outbound_message_log, message_suppressions, public_rate_events, messages, message_threads, ledger_entries, memberships, membership_members, members, guardian_families, guardians, families cascade`);
  kit.mail.length = 0;
  for (const key of ['family_logins', 'family_links', 'message_choices']) await kit.flag(key, true);
});

const alder = () => kit.family('Alder', { parents: [['Pat', 'pat@example.test']], students: [['Lee', '2016-04-01'], ['Sam', '2000-01-01', 'sam@example.test']] });
const birch = () => kit.family('Birch', { parents: [['Bo', 'bo@example.test']], students: [['Bea', '2015-05-05']] });
const gran = { firstName: 'Gran', lastName: 'Alder', email: 'gran@example.test', access: { signIn: true } };
const addGran = (memberId: string) => kit.call(kit.staff(), 'POST', `/v1/desk/members/${memberId}/contacts`, gran);
const platform = async (email: string, method: string, path: string, body: Record<string, unknown> = {}) => {
  const [where, query] = path.split('?');
  const out = await handlePlatform({ method, parts: where.split('/').filter(Boolean), search: new URLSearchParams(query), actor: await kit.signIn(email), body, pool: kit.pool as never, env: ENV });
  return out!.body as any;
};
const move = (memberId: string, householdId: string) => applyRealHouseholdOp({ pool: kit.pool as never, actor: kit.staff(), env: { PROFILE_EDIT_ENABLED: '1' }, op: 'move', body: { memberId, householdId } });
const familyOf = async (id: string) => String((await kit.one(`select family_id from members where id = $1`, [id])).family_id);

test('a join puts another home’s contacts there, and no older route shows their phone or email to a family', async () => {
  const { familyId, students } = await alder();
  await kit.pool.query(
    `insert into member_contacts (family_id, member_id, kind, first_name, last_name, phone, email, added_by) values
       ($1, null, 'emergency', 'Kim', 'Private', '+16085550177', 'kim.private@example.test', 'staff'),
       ($1, $2, 'pickup', 'Uno', 'Imported', '+16085550178', null, null),
       ($1, null, 'other', 'Own', 'Alder', '+16085550179', 'own@example.test', 'family')`, [familyId, students[0]]);
  const read = async (actor: Actor) => ((await listContacts(kit.pool as never, actor, familyId)).body as any).contacts.map((row: any) => [row.firstName, row.phone, row.email]);
  const masked = [['Kim', 'ends in 77', 'k•••@example.test'], ['Uno', 'ends in 78', null], ['Own', '+16085550179', 'own@example.test']];
  const sorted = (rows: any[]) => rows.sort((a, b) => a[0].localeCompare(b[0]));
  assert.deepEqual(sorted(await read(await kit.signIn('pat@example.test'))), sorted(masked));
  assert.deepEqual(sorted(await read(await kit.signIn('sam@example.test'))), [['Kim', 'ends in 77', 'k•••@example.test'], ['Own', 'ends in 79', 'o•••@example.test']], 'a student reads nobody who is only for another student, and no address');
  assert.equal((await read(kit.staff())).find((row: any) => row[0] === 'Kim')[1], '+16085550177', 'staff still see all of it');
});

async function history(familyId: string, memberId: string) {
  await kit.pool.query(`insert into ledger_entries (occurred_on, family_id, member_id, location_id, source_type, source_id, amount_cents) values ('2026-05-01', $1, $2, 'waunakee', 'payment', $3, 98765)`, [familyId, memberId, randomUUID()]);
  await kit.pool.query(`insert into attendance (member_id, location_id, attended_on, source, status) values ($1, 'waunakee', '2026-05-02', 'staff', 'present')`, [memberId]);
  const thread = (await platform('pat@example.test', 'POST', '/v1/messages/threads', { familyId, memberId, locationId: 'waunakee', body: 'Private note from Pat about Lee' })).thread.id as string;
  return { thread };
}
const kinds = (body: any) => [...new Set(body.events.map((row: any) => row.kind))].sort();

test('an added person reads no messages of a parent, and no payments where two parents each pay a part', async () => {
  const { familyId, students } = await alder();
  await addGran(students[0]);
  const { thread } = await history(familyId, students[0]);
  const paths = [`/v1/families/${familyId}/timeline`, `/v1/members/${students[0]}/timeline`];
  for (const path of paths) {
    assert.deepEqual(kinds(await platform('pat@example.test', 'GET', path)), ['attendance', 'ledger', 'message']);
    assert.deepEqual(kinds(await platform('gran@example.test', 'GET', path)), ['attendance', 'ledger']);
  }
  assert.equal((await platform('gran@example.test', 'GET', `/v1/families/${familyId}/statements?year=2026`)).totalCents, 98765, 'pays with the saved cards, so sees the payments');
  await assert.rejects(platform('gran@example.test', 'GET', `/v1/messages/threads/${thread}`), refuses('not_found', 404));
  await assert.rejects(platform('gran@example.test', 'POST', `/v1/messages/threads/${thread}/messages`, { body: 'Hello' }), refuses('not_found', 404));
  assert.deepEqual((await platform('gran@example.test', 'GET', '/v1/messages/threads')).threads, []);

  const own = (await platform('gran@example.test', 'POST', '/v1/messages/threads', { familyId, locationId: 'waunakee', body: 'Can I bring Lee on Monday?' })).thread.id;
  assert.equal((await platform('gran@example.test', 'GET', `/v1/messages/threads/${own}`)).messages.length, 1, 'their own question stays readable');
  assert.deepEqual((await platform('gran@example.test', 'GET', '/v1/messages/threads')).threads.map((row: any) => row.id), [own]);
  assert.equal((await platform('pat@example.test', 'GET', '/v1/messages/threads')).threads.length, 2, 'a parent reads all of them');
  await kit.pool.query(`update message_threads set family_unread_count = 1`);
  assert.deepEqual([(await platform('gran@example.test', 'GET', '/v1/messages/unread')).count, (await platform('pat@example.test', 'GET', '/v1/messages/unread')).count], [1, 2]);

  await kit.pool.query(`create table payment_splits (family_id uuid not null)`);
  await kit.pool.query(`insert into payment_splits values ($1)`, [familyId]);
  for (const what of ['statements?year=2026', 'credits']) await assert.rejects(platform('gran@example.test', 'GET', `/v1/families/${familyId}/${what}`), refuses('guardian_only', 403));
  for (const path of paths) assert.deepEqual(kinds(await platform('gran@example.test', 'GET', path)), ['attendance']);
  assert.equal((await platform('pat@example.test', 'GET', `/v1/families/${familyId}/statements?year=2026`)).totalCents, 98765);
});

test('an adult student on a parent’s account reads only their own history and messages, and no payments', async () => {
  const { familyId, students: [lee, sam] } = await alder();
  const { thread } = await history(familyId, lee);
  await kit.pool.query(`insert into attendance (member_id, location_id, attended_on, source, status) values ($1, 'waunakee', '2026-05-03', 'staff', 'present')`, [sam]);
  for (const what of ['statements?year=2026', 'credits']) await assert.rejects(platform('sam@example.test', 'GET', `/v1/families/${familyId}/${what}`), refuses('guardian_only', 403));
  const seen = await platform('sam@example.test', 'GET', `/v1/families/${familyId}/timeline`);
  assert.deepEqual(seen.events.map((row: any) => [row.kind, row.member_id]), [['attendance', sam]]);
  await assert.rejects(platform('sam@example.test', 'GET', `/v1/members/${lee}/timeline`), refuses('not_found', 404));
  await assert.rejects(platform('sam@example.test', 'GET', `/v1/messages/threads/${thread}`), refuses('not_found', 404));
  await assert.rejects(platform('sam@example.test', 'POST', '/v1/messages/threads', { familyId, memberId: lee, locationId: 'waunakee', body: 'About Lee' }), refuses('not_found', 404));
  const own = (await platform('sam@example.test', 'POST', '/v1/messages/threads', { familyId, locationId: 'waunakee', body: 'About me' })).thread;
  assert.equal(own.member_id, sam);
  assert.deepEqual((await platform('sam@example.test', 'GET', '/v1/messages/threads')).threads.map((row: any) => row.id), [own.id]);
});

test('an adult who trains alone, with no parent on file, still reads everything written about them', async () => {
  const { familyId, students } = await kit.family('Solo', { students: [['Ira', '1990-01-01', 'ira@example.test']] });
  await kit.pool.query(`insert into message_threads (family_id, location_id, subject) values ($1, 'waunakee', 'Welcome')`, [familyId]);
  assert.equal((await platform('ira@example.test', 'GET', '/v1/messages/threads')).threads.length, 1);
  await kit.pool.query(`insert into attendance (member_id, location_id, attended_on, source, status) values ($1, 'waunakee', '2026-05-03', 'staff', 'present')`, [students[0]]);
  assert.deepEqual(kinds(await platform('ira@example.test', 'GET', `/v1/families/${familyId}/timeline`)), ['attendance']);
});

test('an adult who left is a student again when staff put them on another household', async () => {
  const from = await alder();
  const to = await birch();
  const sam = from.students[1];
  await kit.pool.query(`update members set firebase_student_key = 'gymdesk_701' where id = $1`, [sam]);
  assert.equal((await kit.call(await kit.signIn('sam@example.test'), 'POST', '/v1/family/links/leave')).state, 'left');
  const own = await familyOf(sam);
  await move(sam, to.familyId);
  const seen = await kit.signIn('sam@example.test');
  assert.deepEqual([seen.role, seen.familyIds, seen.memberId], ['member', [to.familyId], sam]);
  assert.equal((await kit.pool.query(`select 1 from guardian_families where family_id = $1`, [own])).rowCount, 0);
  assert.equal((await kit.pool.query(`select 1 from profile_audit where action = 'household.own_closed' and family_id = $1`, [to.familyId])).rowCount, 1);
  // GymDesk still lists the old parent on Sam. Loading it again must not open the new household to them.
  await importHouseholdsAndContacts(kit.pool as never, { guardians: [{ householdId: 'h1', email: 'pat@example.test', firstName: 'Pat', lastName: 'Alder', phone: '', relationship: '', isPrimary: true, memberIds: ['701'] }] as never, emergencyContacts: [] });
  assert.deepEqual((await kit.signIn('pat@example.test')).familyIds, [from.familyId]);
});

test('the merge tool makes an adult who left a student again too', async () => {
  const from = await alder();
  const to = await birch();
  await kit.call(await kit.signIn('sam@example.test'), 'POST', '/v1/family/links/leave');
  await applyRealHouseholdOp({ pool: kit.pool as never, actor: kit.staff(), env: { PROFILE_EDIT_ENABLED: '1' }, op: 'merge', body: { sourceId: await familyOf(from.students[1]), targetId: to.familyId, confirm: true } });
  const seen = await kit.signIn('sam@example.test');
  assert.deepEqual([seen.role, seen.familyIds, seen.memberId], ['member', [to.familyId], from.students[1]]);
});

test('staff cannot move a student whose email signs in somewhere else, and a move that opens nothing still works', async () => {
  const from = await alder();
  const to = await birch();
  const [lee, sam] = from.students;
  const { contact } = await kit.call(kit.staff(), 'POST', `/v1/desk/members/${lee}/contacts`, { firstName: 'Sam', lastName: 'Alder', email: 'sam@example.test', access: { signIn: true } });
  await kit.call(kit.staff(), 'PUT', `/v1/desk/members/${lee}/contacts/${contact.id}/access`, { allow: true });
  assert.equal((await kit.signIn('sam@example.test')).role, 'guardian');
  await assert.rejects(move(sam, to.familyId), refuses('shared_login', 409));
  assert.equal(await familyOf(sam), from.familyId, 'nothing was moved');
  await kit.call(kit.staff(), 'DELETE', `/v1/desk/members/${lee}/contacts/${contact.id}`);
  await move(sam, to.familyId);
  assert.equal((await kit.signIn('sam@example.test')).role, 'member');
  await move(lee, to.familyId);
  assert.equal(await familyOf(lee), to.familyId, 'a student with no email moves as always');
});

test('a parent cannot be given an email that already signs in to another family', async () => {
  const one = await alder();
  const two = await birch();
  await addGran(one.students[0]);
  const bo = String((await kit.one(`select id from guardians where email = 'bo@example.test'`)).id);
  const edit = (body: Record<string, unknown>) => handleGuardianEdit({ parts: ['v1', 'desk', 'members', two.students[0], 'guardians', bo], actor: kit.staff(), body, pool: kit.pool as never });
  for (const field of ['email', 'secondaryEmail']) await assert.rejects(edit({ [field]: 'Gran@example.test' }), refuses('email_in_use', 409));
  assert.deepEqual((await kit.signIn('gran@example.test')).familyIds, [one.familyId]);
  assert.equal((await edit({ secondaryEmail: 'bo.two@example.test' })).status, 200);
});

test('a no to newsletters, also after an unsubscribe, holds HTML newsletters and group emails, and not a personal one', async () => {
  const one = await alder();
  const two = await birch();
  await kit.flag('html_newsletter', true);
  const owner = { role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null } as unknown as Actor;
  const base = (memberIds: string[]) => ({ actor: owner, env: ENV, pool: kit.pool as never, deps: kit.deps(), now: new Date('2027-03-09T18:00:00Z'), body: { channel: 'email', subject: 'January News', body: 'Bring a friend week', html: '<p>January News</p>', memberIds, sendId: randomUUID() } });
  const both = [one.students[0], two.students[0]];
  const send = async (memberIds: string[], how: 'html' | 'staff') => {
    kit.mail.length = 0;
    const input = base(memberIds);
    const go = (confirm: boolean) => { const body = { ...input.body, confirm }; return how === 'html' ? handleNewsletter({ ...input, body }) : handleStaffMessages({ ...input, method: 'POST', parts: ['v1', 'messages', 'send'], body }); };
    const preview = (await go(false)).body as any;
    await go(true);
    assert.equal(preview.readyIds.length, kit.mail.length, 'the preview says who gets it');
    return kit.mail.map(row => row.to).sort();
  };
  assert.deepEqual(await send(both, 'html'), ['bo@example.test', 'pat@example.test']);

  await kit.call(await kit.signIn('pat@example.test'), 'PUT', '/v1/me/messages', { newsletters: false });
  assert.deepEqual([await send(both, 'html'), await send([one.students[0]], 'html'), await send(both, 'staff')], [['bo@example.test'], [], ['bo@example.test']]);
  assert.deepEqual(await send([one.students[0]], 'staff'), ['pat@example.test'], 'an email written to one family still comes');

  await kit.pool.query(`insert into message_suppressions (channel, address, reason) values ('email', 'bo@example.test', 'email_unsubscribe')`);
  assert.deepEqual(await send(both, 'staff'), []);
  await kit.call(await kit.signIn('bo@example.test'), 'PUT', '/v1/me/messages', { classReminders: true });
  await kit.flag('message_choices', false);
  assert.deepEqual([await send(both, 'staff'), await send(both, 'html')], [[], []], 'turning on reminders brings back only reminders, with the switch off too');
  await kit.flag('message_choices', true);
  await kit.call(await kit.signIn('bo@example.test'), 'PUT', '/v1/me/messages', { newsletters: true });
  assert.deepEqual([await send(both, 'staff'), await send(both, 'html')], [['bo@example.test'], ['bo@example.test']]);
});

test('saving the contact list keeps a person who was given a sign-in', async () => {
  const { familyId, students } = await alder();
  const imported = (first: string, email: string) => kit.idOf(`insert into member_contacts (family_id, member_id, kind, first_name, last_name, email) values ($1, $2, 'other', $3, 'Alder', $4)`, [familyId, students[0], first, email]);
  const uma = await imported('Uma', 'uma@example.test');
  await imported('Una', 'una@example.test');
  await kit.call(kit.staff(), 'PUT', `/v1/desk/members/${students[0]}/contacts/${uma}/access`, { signIn: true });
  const list = [{ kind: 'emergency', firstName: 'Em', lastName: 'Alder', phone: '5555550111' }];
  const names = async () => (await kit.pool.query(`select first_name from member_contacts order by 1`)).rows.map(row => row.first_name);
  await replaceContacts(kit.pool as never, kit.staff(), familyId, { contacts: list });
  assert.deepEqual(await names(), ['Em', 'Uma'], 'an imported contact with no sign-in is replaced as always');
  await applyRealProfileEdit({ pool: kit.pool as never, actor: kit.staff(), env: { PROFILE_EDIT_ENABLED: '1' }, body: { memberId: students[0], patch: { preferredName: 'Lee' }, contacts: list } });
  assert.ok((await names()).includes('Uma'));
  assert.deepEqual((await kit.signIn('uma@example.test')).familyIds, [familyId]);
});
