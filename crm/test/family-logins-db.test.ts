/** Other adults on a family account: who may add them, what they may open, and what staff see. Invented people. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { CrmError } from '../src/errors.ts';
import { familyEmailToken, sendFamilyMail } from '../src/family-account-mail.ts';
import { FAMILY_LOGIN_MAX, handleFamilyEmail, noteFirstSignIn } from '../src/family-logins.ts';
import { guardianFamilies } from '../src/member-payment-methods.ts';
import { lookupParentByEmail } from '../src/parent-identity.ts';
import { deskMemberProfile } from '../src/desk-live.ts';
import { MAX_TRIES } from '../src/family-account-mail.ts';
import { handleMemberPaymentMethods, PARENT_ONLY } from '../src/member-payment-methods.ts';
import { signToken } from '../src/auth.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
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

/** The link in the invite this address got last. */
const linkFor = (to: string) => kit.mail.filter(row => row.to === to && /t=\S+/.test(row.text)).at(-1)!.text.match(/t=(\S+)/)![1];
const press = (token: string, choice: string) => handleFamilyEmail({ method: 'POST', choice, token, pool: kit.pool as never, env: ENV });

test('a no to newsletters is theirs: a parent cannot turn it on again, a sign-in is no yes, and nobody asks again', async () => {
  await alder();
  const pat = await kit.signIn('pat@example.test');
  const { contact } = await kit.call(pat, 'POST', '/v1/family/contacts', gran());
  const url = `/v1/family/contacts/${contact.id}/access`;
  await send();
  const link = linkFor('gran@example.test');
  await press(link, 'no');
  const confirmed = async () => (await kit.one(`select newsletters_confirmed_at as at from family_logins where contact_id = $1`, [contact.id])).at;
  await kit.call(pat, 'PUT', url, { newsletters: true });
  await noteFirstSignIn(kit.pool as never, await kit.signIn('gran@example.test'));
  assert.equal(await confirmed(), null, 'signing in for the first time is not a yes after a no');
  await kit.pool.query(`update family_account_mail set done_at = now() - interval '3 days', created_at = now() - interval '3 days'`);
  await kit.call(pat, 'PUT', url, { newsletters: false });
  await kit.call(pat, 'PUT', url, { newsletters: true });
  assert.equal((await kit.pool.query(`select 1 from family_account_mail where kind = 'newsletter_invite'`)).rowCount, 0);
  const { moreNewsletterAdults } = await import('../src/message-choices.ts');
  assert.deepEqual(await moreNewsletterAdults(kit.pool as never, [String((await kit.one(`select id from families`)).id)]), []);
  // The parent still reads only "waiting". Staff read why.
  assert.equal((await kit.call(pat, 'GET', '/v1/family/contacts')).contacts[0].access.newslettersState, 'waiting');
  await kit.flag('message_choices', true);
  try {
    // Their own settings, from their own sign-in, turn it on.
    await kit.call(await kit.signIn('gran@example.test'), 'PUT', '/v1/me/messages', { newsletters: true });
    assert.notEqual(await confirmed(), null);
    // And so does a yes from their own inbox after another no.
    await press(link, 'no');
    assert.equal(await confirmed(), null);
    await press(link, 'yes');
    assert.notEqual(await confirmed(), null);
  } finally {
    await kit.flag('message_choices', false);
  }
});

test('one address is not flooded: every invite counts for the day, and one waits or was just sent', async () => {
  await alder();
  const pat = await kit.signIn('pat@example.test');
  const { contact } = await kit.call(pat, 'POST', '/v1/family/contacts', gran({ access: { signIn: true } }));
  const url = `/v1/family/contacts/${contact.id}/access`;
  for (let n = 0; n < 9; n += 1) {
    await kit.call(pat, 'PUT', url, { signIn: false });
    await kit.call(pat, 'PUT', url, { signIn: true });
    await send();
  }
  assert.equal(kit.mail.filter(row => row.to === 'gran@example.test').length, 1);
  await kit.call(pat, 'PUT', url, { signIn: false });
  await assert.rejects(kit.call(pat, 'PUT', url, { signIn: true }), (err: unknown) => err instanceof CrmError && err.status === 429, 'on and off again uses up the day');
  await kit.freshTries();
  // Another family names the same address on the same day. It is asked, but a day later.
  await kit.family('Birch', { parents: [['Bo', 'bo@example.test']], students: [['Bea', '2015-05-05']] });
  await kit.call(await kit.signIn('bo@example.test'), 'POST', '/v1/family/contacts', gran({ access: { newsletters: true } }));
  await send();
  assert.equal(kit.mail.filter(row => row.to === 'gran@example.test').length, 1);
  assert.equal((await kit.one(`select count(*)::int as n from family_account_mail where to_email = 'gran@example.test' and done_at is null and next_try_at > now() + interval '20 hours'`)).n, 1);
});

test('the parent who pays hears of a new sign-in after an unsubscribe too, and reads it in the app', async () => {
  await alder();
  await kit.pool.query(`insert into message_suppressions (channel, address, reason) values ('email', 'pat@example.test', 'email_unsubscribe')`);
  const pat = await kit.signIn('pat@example.test');
  const sam = await kit.signIn('sam@example.test');
  const { contact } = await kit.call(sam, 'POST', '/v1/family/contacts', gran());
  await send();
  assert.deepEqual(kit.mail.filter(row => row.to === 'pat@example.test').map(row => row.subject), ['Gran Alder was added to your family account']);
  const { changes } = await kit.call(pat, 'GET', '/v1/family/contacts');
  assert.deepEqual(changes.map((row: any) => [row.what, row.who, row.by, row.signIn]), [['added', 'Gran Alder', 'Sam Alder', true]]);
  assert.deepEqual((await kit.call(sam, 'GET', '/v1/family/contacts')).changes, [], 'only the parent who pays');
  await kit.call(pat, 'DELETE', `/v1/family/contacts/${contact.id}`);
  await send();
  assert.equal(kit.mail.filter(row => row.to === 'pat@example.test').length, 2);

  // An address that bounced is the one that is held, and staff see it.
  await kit.pool.query(`update message_suppressions set reason = 'bounced'`);
  await kit.call(sam, 'POST', '/v1/family/contacts', gran({ email: 'aunt@example.test', firstName: 'Aunt' }));
  await send();
  assert.equal(kit.mail.filter(row => row.to === 'pat@example.test').length, 2);
  const { unsent } = await kit.call(kit.staff(), 'GET', '/v1/desk/family-requests');
  assert.deepEqual(unsent.map((row: any) => [row.to, row.kind, row.why]), [['pat@example.test', 'login_added', 'stopped']]);
});

test('an email provider that is down for hours loses nothing, and staff see what never went out', async () => {
  await alder();
  await kit.call(await kit.signIn('pat@example.test'), 'POST', '/v1/family/contacts', gran());
  const down = { ...(kit.deps() as any), emailSender: async () => { throw new Error('provider down'); } };
  const later = (minutes: number) => kit.pool.query(`update family_account_mail set next_try_at = next_try_at - make_interval(mins => $1::int) where done_at is null`, [minutes]);
  for (let n = 0; n < 7; n += 1) { await sendFamilyMail(kit.pool as never, ENV, down); await later(5); }
  assert.equal((await kit.one(`select count(*)::int as n from family_account_mail where done_at is null`)).n, 2, 'half an hour without the provider');
  assert.ok((await kit.one(`select max(tries)::int as n from family_account_mail`)).n < MAX_TRIES);
  await later(2000);
  await send();
  assert.equal(kit.mail.length, 2);

  await kit.call(await kit.signIn('pat@example.test'), 'POST', '/v1/family/contacts', gran({ firstName: 'Aunt', email: 'aunt@example.test' }));
  for (let n = 0; n < MAX_TRIES + 2; n += 1) { await sendFamilyMail(kit.pool as never, ENV, down); await later(2000); }
  const { unsent } = await kit.call(kit.staff(), 'GET', '/v1/desk/family-requests');
  assert.deepEqual(unsent.map((row: any) => [row.to, row.why]).sort(), [['aunt@example.test', 'gave_up'], ['pat@example.test', 'gave_up']]);
  assert.ok(unsent.every((row: any) => row.memberId && row.family.length));
  assert.deepEqual((await kit.call(kit.staff(['verona']), 'GET', '/v1/desk/family-requests')).unsent, []);
});

test('where two parents each pay a part, the student list and one student show an added person no amount and no bill date', async () => {
  const { familyId, students } = await alder();
  await kit.membership(familyId, students[0]);
  await kit.pool.query(`update memberships set next_bill_on = '2027-02-01'`);
  await kit.call(kit.staff(), 'POST', `/v1/desk/members/${students[0]}/contacts`, gran());
  const look = async (email: string) => {
    const token = signToken(await kit.signIn(email) as never, 'test-only');
    const get = async (path: string) => (await handleWorkerRequest(new Request('https://crm.example.test' + path, { headers: { authorization: `Bearer ${token}` } }), { ...ENV, CRM_ALLOW_LOCAL_TOKENS: '1' } as never, undefined, { pool: kit.pool as never })).json() as Promise<any>;
    const rows = [(await get('/v1/members')).members.find((row: any) => row.id === students[0]), await get('/v1/members/' + students[0])];
    return rows.map(row => [row.firstName, row.amountCents, row.nextBillOn ? 'day' : null, row.cardExpired]);
  };
  const [before] = await look('gran@example.test');
  assert.deepEqual([before[1], before[2]], [15900, 'day'], 'with one bill for the family they do see it');
  await kit.pool.query(`create table if not exists payment_splits (family_id uuid not null)`);
  await kit.pool.query(`insert into payment_splits values ($1)`, [familyId]);
  try {
    assert.deepEqual(await look('gran@example.test'), [['Ana', null, null, false], ['Ana', null, null, false]]);
    assert.equal((await look('pat@example.test'))[1][1], 15900, 'a parent sees what they saw');
  } finally {
    await kit.pool.query(`drop table payment_splits`);
  }
});

test('an added person can pay with the saved cards and cannot add, change, remove, or choose one', async () => {
  const { familyId } = await alder();
  await kit.card(familyId);
  const cardId = String((await kit.one(`select id from payment_profiles`)).id);
  await kit.call(await kit.signIn('pat@example.test'), 'POST', '/v1/family/contacts', gran());
  const wallet = async (email: string, method = 'GET', path = '', body: Record<string, unknown> = {}) => handleMemberPaymentMethods({
    method, parts: ['v1', 'me', 'payment-methods', ...path.split('/').filter(Boolean)], actor: await kit.signIn(email), body, pool: kit.pool as never,
    env: { ...ENV, CARD_ON_FILE_ENABLED: '1', BILLING_CHARGES_ENABLED: '1' } as never,
    search: new URLSearchParams(), gatewayDeps: { fetchImpl: async () => { throw new Error('no network in tests'); } },
  } as never) as Promise<any>;
  const seen = (await wallet('gran@example.test')).body;
  assert.deepEqual([seen.canEdit, seen.editNote, seen.methods.map((row: any) => [row.id, row.editable])], [false, PARENT_ONLY, [[cardId, false]]]);
  const parent = (await wallet('pat@example.test')).body;
  assert.deepEqual([parent.canEdit, 'editNote' in parent, 'canEdit' in parent.schools[0]], [true, false, false]);
  const no = refuses('parent_only', 403);
  await assert.rejects(wallet('gran@example.test', 'POST', '', { schoolId: 'waunakee', opaqueData: { dataDescriptor: 'x', dataValue: 'y' } }), no);
  await assert.rejects(wallet('gran@example.test', 'POST', '', { replaceId: cardId }), no);
  await assert.rejects(wallet('gran@example.test', 'PATCH', cardId, { expMonth: 3, expYear: 2032 }), no);
  await assert.rejects(wallet('gran@example.test', 'DELETE', cardId), no);
  await assert.rejects(wallet('gran@example.test', 'POST', cardId + '/default'), no);
  assert.deepEqual((await wallet('pat@example.test')).body.methods, parent.methods, 'and nothing changed');
  // A parent is not stopped by this rule: their own id gets past it.
  await assert.rejects(wallet('pat@example.test', 'PATCH', cardId, { expMonth: 99 }), (err: unknown) => !(err instanceof CrmError && err.code === 'parent_only'));
});

test('a parent with children on two records: the page says which, and the same person can get both', async () => {
  const one = await kit.family('Alder', { parents: [['Pat', 'pat@example.test']], students: [['Ana', '2016-04-01']] });
  const two = await kit.idOf(`insert into families (display_name) values ('Second')`);
  await kit.pool.query(`insert into guardian_families (family_id, guardian_id, role) select $1, id, 'payer' from guardians where email = 'pat@example.test'`, [two]);
  const vera = await kit.idOf(`insert into members (family_id, location_id, first_name, last_name, birth_date, status) values ($1, 'verona', 'Vera', 'Alder', '2014-01-01', 'active')`, [two]);
  const pat = await kit.signIn('pat@example.test');
  const page = await kit.call(pat, 'GET', '/v1/family/contacts');
  assert.deepEqual(page.accounts.map((row: any) => row.students.map((kid: any) => kid.name)).sort(), [['Ana'], ['Vera']]);
  const [first, second] = page.accounts;
  await kit.call(pat, 'POST', '/v1/family/contacts', gran());
  const sees = async () => (await kit.signIn('gran@example.test')).familyIds;
  assert.deepEqual(await sees(), [first.familyId], 'only the students of the first record');
  const added = await kit.call(pat, 'POST', '/v1/family/contacts', gran({ familyId: second.familyId }));
  assert.equal((await kit.one(`select needs_staff from family_logins where contact_id = $1`, [added.contact.id])).needs_staff, false, 'their own other record is not somebody else');
  assert.deepEqual((await sees()).sort(), [one.familyId, two].sort());
  assert.deepEqual((await kit.call(pat, 'GET', '/v1/family/contacts')).contacts.map((row: any) => row.familyId).sort(), [one.familyId, two].sort());
  const birch = await kit.family('Birch', { parents: [['Bo', 'bo@example.test']], students: [['Bea', '2015-05-05']] });
  const stray = await kit.call(pat, 'POST', '/v1/family/contacts', gran({ email: 'aunt@example.test', familyId: birch.familyId }));
  assert.notEqual(String((await kit.one(`select family_id from member_contacts where id = $1`, [stray.contact.id])).family_id), birch.familyId, 'never somebody else’s record');
  assert.ok(vera);
});
