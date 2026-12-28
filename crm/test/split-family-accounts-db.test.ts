/**
 * Two parents who pay separately, next to family accounts: other adults with a sign-in, newsletters, and
 * families that join. Neither parent may read the other one's people, address, amounts, or name in any
 * of them. Real Postgres, invented people, and senders that only write things down.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { Actor } from '../src/auth.ts';
import { CrmError } from '../src/errors.ts';
import { familyEmailToken, sendFamilyMail } from '../src/family-account-mail.ts';
import { handleFamilyEmail } from '../src/family-logins.ts';
import { moneyInTheWay } from '../src/family-money.ts';
import { noteFirstSignIn } from '../src/family-logins.ts';
import { handleMemberPaymentMethods } from '../src/member-payment-methods.ts';
import { newslettersBlocked, newsletterState, newslettersStopped, resumeNewsletters, stopNewsletters } from '../src/newsletter-optouts.ts';
import { handlePlatform } from '../src/platform-api.ts';
import { listContacts } from '../src/profiles.ts';
import { receiptParents } from '../src/tuition-receipts.ts';
import { deskMemberProfile } from '../src/desk-live.ts';
import { ENV, familyKit, type FamilyKit } from './family-accounts-kit.ts';

let kit: FamilyKit;
const refuses = (code: string, status: number) => (err: unknown) => err instanceof CrmError && err.code === code && err.status === status;
before(async () => { kit = await familyKit('crm_split_accounts_test'); });
after(async () => { await kit?.pool.end(); });
beforeEach(async () => {
  await kit.pool.query(`truncate family_logins, message_choices, newsletter_optouts, notification_preferences, family_account_mail, family_link_requests, member_contacts, outbound_message_log, message_suppressions, public_rate_events, tuition_receipt_choices, payment_splits, payment_profiles, members, guardian_families, guardians, families cascade`);
  kit.mail.length = 0;
  for (const key of ['family_logins', 'family_links', 'message_choices', 'split_payments']) await kit.flag(key, true);
});

const PAT = 'pat.first@example.test', KAI = 'kai.second@example.test';
/** Pat pays 60%, Kai 40%. */
async function maple(input: { split?: boolean } = {}) {
  const home = await kit.family('Maple', { parents: [['Pat', PAT], ['Kai', KAI]], students: [['Ana', '2016-04-01'], ['Abe', '2014-04-01']] });
  await kit.pool.query(`update guardians set phone = case when first_name = 'Pat' then '+16085550141' else '+16085550142' end`);
  if (input.split !== false) await kit.split(home.familyId);
  return home;
}
const person = (first: string, access: Record<string, boolean> | null, over: Record<string, unknown> = {}) => ({ firstName: first, lastName: 'Friend', relationship: 'Friend', email: `${first.toLowerCase()}@example.test`, phone: '6085550150', ...(access ? { access } : {}), ...over });
const add = async (email: string, body: Record<string, unknown>) => (await kit.call(await kit.signIn(email), 'POST', '/v1/family/contacts', body)).contact;
const page = async (email: string) => kit.call(await kit.signIn(email), 'GET', '/v1/family/contacts');
const send = () => sendFamilyMail(kit.pool as never, ENV, kit.deps());
const news = async (email: string, on: boolean) => kit.call(await kit.signIn(email), 'PUT', '/v1/me/messages', { newsletters: on });
const messages = async (email: string) => kit.call(await kit.signIn(email), 'GET', '/v1/me/messages');

test('each of two payers adds and removes their own people, and is told only of those', async () => {
  await maple();
  const uma = await add(PAT, person('Uma', { newsletters: true }));
  const vic = await add(KAI, person('Vic', { newsletters: true }));
  await send();
  const about = (to: string) => kit.mail.filter(mail => mail.to === to).map(mail => mail.subject + mail.text).join('\n');
  assert.match(about(PAT), /Uma Friend/);
  assert.doesNotMatch(about(PAT), /Vic|Kai/);
  assert.match(about(KAI), /Vic Friend/, 'Kai also pays, so Kai hears of the person Kai added');
  assert.doesNotMatch(about(KAI), /Uma|Pat/);

  const seen = await page(PAT);
  const row = (body: any, id: string) => body.contacts.find((one: any) => one.id === id);
  assert.deepEqual([row(seen, uma.id).email, row(seen, uma.id).access.newsletters], ['uma@example.test', true]);
  assert.deepEqual([row(seen, vic.id).email, row(seen, vic.id).phone, row(seen, vic.id).access, row(seen, vic.id).editable], ['', '', null, false]);
  assert.deepEqual(seen.changes.map((one: any) => [one.who, one.by]), [['Uma Friend', 'Pat Maple']]);
  assert.deepEqual((await page(KAI)).changes.map((one: any) => [one.who, one.by]), [['Vic Friend', 'Kai Maple']]);
  assert.doesNotMatch(JSON.stringify(seen), /Kai|kai\.second|vic@/);
  assert.deepEqual([seen.rules.askSchool, seen.rules.canRemove, (await page(KAI)).rules.canRemove], [true, true, true]);

  const pat = await kit.signIn(PAT), kai = await kit.signIn(KAI);
  for (const [method, path, body] of [['PUT', `/v1/family/contacts/${vic.id}/access`, { newsletters: false }], ['DELETE', `/v1/family/contacts/${vic.id}`, {}], ['PATCH', `/v1/family/contacts/${vic.id}`, { firstName: 'X' }]] as const) {
    await assert.rejects(kit.call(pat, method, path, body), refuses('not_yours', 403), method + ' of the other parent’s person');
  }
  await kit.call(kai, 'PUT', `/v1/family/contacts/${vic.id}/access`, { newsletters: false });
  await kit.call(kai, 'DELETE', `/v1/family/contacts/${vic.id}`);
  kit.mail.length = 0;
  await send();
  assert.equal(kit.mail.some(mail => mail.to === PAT), false);
});

test('nobody learns from a refusal which address the other parent uses', async () => {
  await maple();
  await add(KAI, person('Vic', { newsletters: true }));
  for (const email of [KAI, 'vic@example.test']) {
    await assert.rejects(add(PAT, person('Try', { newsletters: true }, { email })), refuses('ask_school', 409));
  }
  await assert.rejects(add(PAT, person('Try', { signIn: true })), refuses('ask_school', 409), 'a sign-in is for staff to add');
  assert.equal((await kit.pool.query(`select 1 from member_contacts where first_name = 'Try'`)).rowCount, 0);
});

test('a person staff added sees the classes and nothing of either parent’s money, cards, or messages', async () => {
  const { familyId, students } = await maple();
  await kit.membership(familyId, students[0]);
  await kit.card(familyId);
  await kit.call(kit.staff(), 'POST', `/v1/desk/members/${students[0]}/contacts`, person('Gran', { signIn: true }));
  await send();
  const told = kit.mail.filter(mail => mail.to === PAT || mail.to === KAI);
  assert.deepEqual(told.map(mail => mail.to).sort(), [KAI, PAT], 'both hear that somebody can sign in');
  assert.doesNotMatch(told.map(mail => mail.text).join('\n'), /Kai Maple|Pat Maple|card|pay/);
  const gran = await kit.signIn('gran@example.test');
  await noteFirstSignIn(kit.pool as never, gran);
  assert.deepEqual(gran.familyIds, [familyId]);
  const wallet = handleMemberPaymentMethods({ method: 'GET', parts: ['v1', 'me', 'payment-methods'], search: new URLSearchParams(), actor: gran, body: {}, pool: kit.pool as never, env: {} as never });
  await assert.rejects(wallet, refuses('guardian_only', 403));
  const platform = async (actor: Actor, method: string, path: string, body: Record<string, unknown> = {}) =>
    (await handlePlatform({ method, parts: path.split('/').filter(Boolean), search: new URLSearchParams(), actor, body, pool: kit.pool as never, env: ENV }))!.body as any;
  await assert.rejects(platform(gran, 'GET', `/v1/families/${familyId}/credits`), refuses('guardian_only', 403));
  const { thread } = await platform(await kit.signIn(KAI), 'POST', '/v1/messages/threads', { familyId, locationId: 'waunakee', body: 'Only for the school' });
  for (const email of ['gran@example.test', PAT]) {
    const reader = await kit.signIn(email);
    await assert.rejects(platform(reader, 'GET', `/v1/messages/threads/${thread.id}`), refuses('not_found', 404), email);
    assert.deepEqual((await platform(reader, 'GET', '/v1/messages/threads')).threads, []);
    assert.equal(JSON.stringify(await platform(reader, 'GET', `/v1/families/${familyId}/timeline`)).includes('"message"'), false);
  }
  assert.equal((await platform(await kit.signIn(KAI), 'GET', `/v1/messages/threads/${thread.id}`)).messages.length, 1);
  const contacts = JSON.stringify((await listContacts(kit.pool as never, gran, familyId)).body);
  assert.doesNotMatch(contacts, /16085550141|16085550142|pat\.first|kai\.second/);
  // A tuition receipt: only the parent whose money it was, and never the added person.
  await kit.pool.query(`insert into tuition_receipt_choices (email, wants, updated_by) values ('gran@example.test', true, 'test'), ($1, true, 'test'), ($2, true, 'test')`, [PAT, KAI]);
  const kaiId = String((await kit.one(`select id from guardians where email = $1`, [KAI])).id);
  assert.deepEqual((await receiptParents(kit.pool as never, familyId, kaiId)).map(one => one.email), [KAI]);
  assert.deepEqual(await receiptParents(kit.pool as never, familyId), []);
});

test('a contact that is really the other parent stays without a name, also in the emails', async () => {
  const { students } = await maple();
  await kit.call(kit.staff(), 'POST', `/v1/desk/members/${students[0]}/contacts`, person('Kai', { signIn: true }, { lastName: 'Maple', email: 'kai.other@example.test' }));
  await send();
  assert.deepEqual(kit.mail.filter(mail => mail.to === PAT), []);
  const seen = await page(PAT);
  assert.doesNotMatch(JSON.stringify(seen), /Kai|kai\./);
  assert.equal(seen.contacts[0].firstName, 'Another parent');
  assert.equal((await deskMemberProfile(kit.pool as never, kit.staff(), students[0])).status, 200);
});

test('after the split has ended each still has only their own people', async () => {
  const { familyId } = await maple();
  const vic = await add(KAI, person('Vic', { newsletters: true }));
  await kit.pool.query(`update payment_splits set ends_on = '2026-06-01', after_end = 'one_family_bill' where family_id = $1`, [familyId]);
  const seen = await page(PAT);
  assert.doesNotMatch(JSON.stringify(seen), /vic@|Kai/);
  await kit.call(await kit.signIn(KAI), 'DELETE', `/v1/family/contacts/${vic.id}`);
  assert.equal((await kit.pool.query(`select 1 from family_logins`)).rowCount, 0);
});

test('a request to add a family member is shown only to the parent who asked, and never joins a family with a split', async () => {
  const { familyId } = await maple();
  const elm = await kit.family('Elm', { parents: [['Bo', 'bo@example.test']], students: [['Bea', '2015-05-05']] });
  await kit.call(await kit.signIn(KAI), 'POST', '/v1/family/links', { firstName: 'Bea', lastName: 'Elm', birthday: '2015-05-05' });
  const asked = async (email: string) => (await kit.call(await kit.signIn(email), 'GET', '/v1/family/links')).asked.map((row: any) => row.name);
  assert.deepEqual([await asked(KAI), await asked(PAT)], [['Bea Elm'], []]);
  const bo = await kit.signIn('bo@example.test');
  const { toAnswer } = await kit.call(bo, 'GET', '/v1/family/links');
  assert.equal((await kit.call(bo, 'POST', `/v1/family/links/${toAnswer[0].id}/approve`)).state, 'with_school');
  const [request] = (await kit.call(kit.staff(), 'GET', '/v1/desk/family-requests')).requests;
  assert.ok(request.inTheWay.some((row: any) => row.code === 'split' && row.blocks), JSON.stringify(request));
  await assert.rejects(kit.call(kit.staff(), 'POST', `/v1/desk/family-requests/${request.id}/join`, { confirm: true }));
  assert.equal((await kit.one(`select family_id::text as id from members where first_name = 'Bea'`)).id, elm.familyId);
  // The other way round: the household with the split is the one that would close.
  assert.ok((await moneyInTheWay(kit.pool as never, familyId, null, elm.familyId)).some(row => row.code === 'split' && row.blocks));
});

test('a no to newsletters counts wherever it was said, and one’s own yes takes back each of them', async () => {
  const blocked = async (email: string) => (await newslettersBlocked(kit.pool as never, [email.toUpperCase()])).size > 0;
  await maple({ split: false });
  assert.equal((await messages(PAT)).newsletters.on, true);
  await news(PAT, false);
  assert.deepEqual([await blocked(PAT), await blocked(KAI), await newslettersStopped(kit.pool as never, PAT)], [true, false, 'self']);
  assert.deepEqual(await newsletterState(kit.pool as never, PAT), { stopped: true, by: 'self' });
  assert.equal(await resumeNewsletters(kit.pool as never, PAT), false, 'staff cannot take back what they chose themselves');
  assert.equal(await blocked(PAT), true);
  await news(PAT, true);
  assert.equal(await blocked(PAT), false);

  for (const reason of ['link', 'reply', 'staff', 'spam'] as const) {
    await stopNewsletters(kit.pool as never, PAT, reason);
    assert.equal((await messages(PAT)).newsletters.on, false, reason + ': the page says off');
    assert.equal((await news(PAT, true)).newsletters.on, true, reason);
    assert.equal(await blocked(PAT), false, reason);
  }
  // A no on a form is about every address of that parent, so it ends only from the main one.
  const id = (await kit.one(`update guardians set secondary_email = 'pat.work@example.test' where email = $1 returning id`, [PAT])).id;
  await kit.pool.query(`insert into notification_preferences (guardian_id, marketing, marketing_revoked_at) values ($1, false, now())`, [id]);
  await assert.rejects(news('pat.work@example.test', true), refuses('ask_school', 409));
  assert.equal((await kit.pool.query(`select 1 from message_choices where email = 'pat.work@example.test'`)).rowCount, 0, 'and nothing was saved');
  await news(PAT, true);
  assert.deepEqual([await blocked(PAT), await blocked('pat.work@example.test')], [false, false]);
});

test('the yes in an invite takes back an earlier stop, and somebody who said no is not asked again', async () => {
  await maple({ split: false });
  await stopNewsletters(kit.pool as never, 'uma@example.test', 'link');
  const uma = await add(PAT, person('Uma', { newsletters: true }));
  await send();
  assert.equal(kit.mail.some(mail => mail.to === 'uma@example.test'), false, 'the link in a newsletter was a no');
  const token = familyEmailToken(ENV, uma.id, 'uma@example.test');
  const answer = await handleFamilyEmail({ method: 'POST', token, choice: 'yes', pool: kit.pool as never, env: ENV });
  assert.match(answer.text, /You are on the list/);
  assert.equal((await newslettersBlocked(kit.pool as never, ['uma@example.test'])).size, 0);
  await stopNewsletters(kit.pool as never, 'uma@example.test', 'link');
  assert.equal((await page(PAT)).contacts[0].access.newslettersState, 'stopped');
});
