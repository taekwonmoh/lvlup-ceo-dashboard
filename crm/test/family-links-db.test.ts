/** Asking for a relative who already trains here, the answer, the join, and what each old sign-in opens after it. Invented people. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { CrmError } from '../src/errors.ts';
import { sendFamilyMail } from '../src/family-account-mail.ts';
import { endOldRequests } from '../src/family-links.ts';
import { importHouseholdsAndContacts } from '../src/import-job.ts';
import { lookupParentByEmail } from '../src/parent-identity.ts';
import { applyRealHouseholdOp } from '../src/profile-household-apply.ts';
import { ENV, familyKit, type FamilyKit } from './family-accounts-kit.ts';

let kit: FamilyKit;
const refuses = (code: string, status: number) => (err: unknown) => err instanceof CrmError && err.code === code && err.status === status;

before(async () => { kit = await familyKit('crm_family_links_test'); });
after(async () => { await kit?.pool.end(); });
beforeEach(async () => {
  await kit.pool.query(`truncate member_photos, member_photo_blobs, family_logins, message_choices, family_account_mail, family_link_requests, member_contacts, outbound_message_log, message_suppressions, public_rate_events, memberships, membership_members, payment_profiles, tuition_credits, members, guardian_families, guardians, families cascade`);
  kit.mail.length = 0;
  await kit.flag('family_logins', true);
  await kit.flag('family_links', true);
});

const alder = () => kit.family('Alder', { parents: [['Pat', 'pat@example.test']], students: [['Ana', '2016-04-01']] });
const birch = () => kit.family('Birch', { parents: [['Bo', 'bo@example.test']], students: [['Bea', '2015-05-05']] });
const adult = () => kit.family('Alder', { parents: [['Gus', 'gus@example.test']], students: [['Gus', '1960-05-05', 'gus@example.test']] });
const ask = async (first: string, last: string, birthday: string, email = 'pat@example.test') => kit.call(await kit.signIn(email), 'POST', '/v1/family/links', { firstName: first, lastName: last, birthday });
const links = async (email: string) => kit.call(await kit.signIn(email), 'GET', '/v1/family/links');
const answer = async (email: string, id: string, what: 'approve' | 'decline') => kit.call(await kit.signIn(email), 'POST', `/v1/family/links/${id}/${what}`);
const state = async () => (await kit.pool.query(`select state from family_link_requests order by created_at`)).rows.map(row => row.state);
const familyOf = async (id: string) => String((await kit.one(`select family_id from members where id = $1`, [id])).family_id);
const send = () => sendFamilyMail(kit.pool as never, ENV, kit.deps());

test('with the switch off there is no page', async () => {
  await alder();
  await kit.flag('family_links', false);
  await assert.rejects(links('pat@example.test'), refuses('not_found', 404));
  await assert.rejects(ask('Bea', 'Birch', '2015-05-05'), refuses('not_found', 404));
});

test('the same words whether or not somebody matched, also on the list', async () => {
  await alder();
  await birch();
  const hit = await ask('bea', 'BIRCH', '2015-05-05');
  const miss = await ask('Bea', 'Birch', '2015-05-06');
  assert.deepEqual(hit, miss);
  const { asked } = await links('pat@example.test');
  assert.deepEqual(asked.map((row: any) => [row.name.toLowerCase(), row.state]), [['bea birch', 'sent']], 'the same name twice in a row is one ask');
  assert.equal((await kit.pool.query(`select 1 from family_account_mail`)).rowCount, 1);
});

test('two students with the same name and birthday, another brand, or not active: nobody is asked', async () => {
  await alder();
  await kit.family('Birch', { parents: [['Bo', 'bo@example.test']], students: [['Bea', '2015-05-05'], ['Cy', '2014-01-01', undefined, 'goninjaW']] });
  const twin = await kit.family('Birch', { parents: [['Kim', 'kim@example.test']], students: [['Bea', '2015-05-05']] });
  await ask('Bea', 'Birch', '2015-05-05');
  await ask('Cy', 'Birch', '2014-01-01');
  assert.deepEqual(await state(), ['no_match', 'no_match']);
  await kit.pool.query(`update members set status = 'inactive' where family_id = $1`, [twin.familyId]).catch(async () => { await kit.pool.query(`update members set status = 'cancelled' where family_id = $1`, [twin.familyId]); });
  assert.deepEqual((await links('bo@example.test')).toAnswer, []);
});

test('tries run out for one sign-in, and for one student across sign-ins', async () => {
  await alder();
  for (let n = 1; n <= 5; n += 1) await ask(`Kid${'abcde'[n - 1]}`, 'Birch', '2015-05-05');
  await assert.rejects(ask('Another', 'Birch', '2015-05-05'), (err: unknown) => err instanceof CrmError && err.status === 429);
  await kit.freshTries();
  for (let n = 0; n < 5; n += 1) {
    await kit.family('Cedar', { parents: [['P', `p${n}@example.test`]], students: [['Kid', '2016-01-01']] });
    await ask('Bea', 'Birch', '2015-05-05', `p${n}@example.test`);
  }
  await assert.rejects(ask('Bea', 'Birch', '2015-05-05'), (err: unknown) => err instanceof CrmError && err.status === 429);
});

test('a yes joins two accounts with no money on them, and the old parent sign-in opens nothing', async () => {
  const keep = await alder();
  const old = await birch();
  await kit.pool.query(`insert into member_contacts (family_id, kind, first_name, last_name, phone) values ($1, 'emergency', 'Nan', 'Birch', '+15555550100')`, [old.familyId]);
  await ask('Bea', 'Birch', '2015-05-05');
  assert.equal(await familyOf(old.students[0]), old.familyId, 'nothing is joined before a yes');
  const [request] = (await links('bo@example.test')).toAnswer;
  assert.deepEqual([request.by, request.student, request.self, request.others], ['Pat Alder', 'Bea', false, []]);
  await assert.rejects(answer('pat@example.test', request.id, 'approve'), refuses('not_found', 404), 'the one who asked cannot say yes');
  await send();
  assert.deepEqual(kit.mail.map(row => row.to), ['bo@example.test']);

  assert.equal((await answer('bo@example.test', request.id, 'approve')).state, 'joined');
  assert.equal(await familyOf(old.students[0]), keep.familyId);
  assert.equal(await lookupParentByEmail(kit.pool as never, 'bo@example.test'), null);
  assert.deepEqual((await kit.signIn('pat@example.test')).familyIds, [keep.familyId]);
  assert.equal((await links('pat@example.test')).asked[0].state, 'joined');
  // GymDesk still lists Bo on Bea. Loading it again must not let Bo in.
  await kit.pool.query(`update members set firebase_student_key = 'gymdesk_501' where id = $1`, [old.students[0]]);
  await importHouseholdsAndContacts(kit.pool as never, { guardians: [{ householdId: 'h1', email: 'bo@example.test', firstName: 'Bo', lastName: 'Birch', phone: '', relationship: '', isPrimary: true, memberIds: ['501'] }] as never, emergencyContacts: [] });
  assert.equal(await lookupParentByEmail(kit.pool as never, 'bo@example.test'), null);
  const nan = await kit.one(`select family_id::text as f, member_id::text as m from member_contacts where first_name = 'Nan'`);
  assert.deepEqual([nan.f, nan.m], [keep.familyId, old.students[0]]);
  assert.deepEqual((await kit.one(`select detached->'parents'->0->>'role' as role from family_link_requests`)).role, 'payer', 'staff can see who was taken off');
  await assert.rejects(answer('bo@example.test', request.id, 'approve'), (err: unknown) => err instanceof CrmError);
  await send();
  assert.deepEqual(kit.mail.map(row => row.subject), ['Pat Alder would like Bea on their family account', 'Bea is now on your family account']);
  const steps = (await kit.pool.query(`select action from profile_audit where action like 'family_request.%' or action like 'household.%' order by at, action`)).rows.map(row => row.action);
  assert.deepEqual([...new Set(steps)].sort(), ['family_request.approved', 'family_request.asked', 'family_request.joined', 'household.merge']);
});

test('an adult says yes for themself, keeps their sign-in, and sees and pays for only themself', async () => {
  const keep = await alder();
  await kit.card(keep.familyId);
  const gus = await adult();
  await ask('Gus', 'Alder', '1960-05-05');
  const [request] = (await links('gus@example.test')).toAnswer;
  assert.equal(request.self, true);
  assert.equal((await answer('gus@example.test', request.id, 'approve')).state, 'joined');
  const now = await kit.signIn('gus@example.test');
  assert.deepEqual([now.role, now.memberId], ['member', gus.students[0]]);
  const { guardianFamilies } = await import('../src/member-payment-methods.ts');
  await assert.rejects(guardianFamilies(kit.pool as never, now), refuses('guardian_only', 403));
  assert.equal((await kit.signIn('pat@example.test')).role, 'guardian');

  // And out again, from their own sign-in.
  assert.deepEqual((await links('gus@example.test')).leave, { can: true, waiting: false });
  assert.equal((await kit.call(now, 'POST', '/v1/family/links/leave')).state, 'left');
  const own = await kit.signIn('gus@example.test');
  assert.equal(own.role, 'guardian');
  assert.notEqual(own.familyIds[0], keep.familyId);
  assert.equal(await familyOf(gus.students[0]), own.familyIds[0]);
  assert.equal(own.familyIds.includes(keep.familyId), false);
  await assert.rejects(kit.call(await kit.signIn('pat@example.test'), 'POST', '/v1/family/links/leave'), refuses('not_allowed', 403));
});

test('a parent cannot answer for an adult, and an adult with no email goes to staff', async () => {
  await alder();
  await kit.family('Birch', { parents: [['Bo', 'bo@example.test']], students: [['Max', '2000-01-01', 'max@example.test'], ['Zed', '1999-01-01']] });
  await ask('Max', 'Birch', '2000-01-01');
  assert.deepEqual((await links('bo@example.test')).toAnswer, []);
  const [request] = (await links('max@example.test')).toAnswer;
  assert.equal((await answer('max@example.test', request.id, 'approve')).state, 'with_school', 'the other adult has to agree too');
  await ask('Zed', 'Birch', '1999-01-01');
  assert.deepEqual(await state(), ['with_school', 'with_school']);
  const list = await kit.call(kit.staff(), 'GET', '/v1/desk/family-requests');
  assert.deepEqual(list.requests.map((row: any) => row.canJoin), [false, false]);
});

for (const [what, code, blocks] of [['a bill', 'bill', true], ['a credit', 'credit', true], ['a saved card', 'card', false]] as const) {
  test(`${what} on the other account goes to staff`, async () => {
    const keep = await alder();
    const old = await birch();
    if (code === 'bill') await kit.membership(old.familyId, old.students[0]);
    if (code === 'card') await kit.card(old.familyId);
    if (code === 'credit') await kit.pool.query(`insert into tuition_credits (family_id, location_id, amount_cents, remaining_cents, reason) values ($1, 'waunakee', 5000, 5000, 'manual_staff')`, [old.familyId]);
    await ask('Bea', 'Birch', '2015-05-05');
    const [request] = (await links('bo@example.test')).toAnswer;
    const said = await answer('bo@example.test', request.id, 'approve');
    assert.deepEqual([said.state, /card|bill|credit|money/i.test(said.message)], ['with_school', false]);
    assert.equal(await familyOf(old.students[0]), old.familyId);

    const lead = kit.staff();
    const [row] = (await kit.call(lead, 'GET', '/v1/desk/family-requests')).requests;
    assert.deepEqual([row.inTheWay.map((one: any) => one.code), row.canJoin], [[code], !blocks]);
    await assert.rejects(kit.call(kit.staff(['waunakee'], 'front_desk'), 'POST', `/v1/desk/family-requests/${row.id}/join`), refuses('forbidden', 403));
    if (!blocks) {
      assert.equal((await kit.call(lead, 'POST', `/v1/desk/family-requests/${row.id}/join`)).state, 'joined');
      assert.equal(await familyOf(old.students[0]), keep.familyId);
      assert.equal(String((await kit.one(`select family_id from payment_profiles`)).family_id), old.familyId, 'the card stays behind');
      return;
    }
    await assert.rejects(kit.call(lead, 'POST', `/v1/desk/family-requests/${row.id}/join`), refuses('in_the_way', 409));
    const bill = code === 'bill' ? await kit.one(`select plan_id, next_bill_on, family_id::text as f from memberships`) : null;
    if (bill) assert.equal(bill.f, old.familyId);
    // Settled by staff, and then one press.
    await kit.pool.query(`update memberships set status = 'cancelled'`);
    await kit.pool.query(`update tuition_credits set remaining_cents = 0`);
    assert.equal((await kit.call(lead, 'POST', `/v1/desk/family-requests/${row.id}/join`)).state, 'joined');
    await assert.rejects(kit.call(lead, 'POST', `/v1/desk/family-requests/${row.id}/join`), refuses('already_answered', 409));
  });
}

test('a bill moves with one press only when both accounts already pay with the same card', async () => {
  const keep = await alder();
  const old = await birch();
  const bill = await kit.membership(old.familyId, old.students[0]);
  await kit.membership(keep.familyId, keep.students[0]);
  await kit.card(old.familyId);
  await kit.card(keep.familyId);
  await ask('Bea', 'Birch', '2015-05-05');
  const [request] = (await links('bo@example.test')).toAnswer;
  await answer('bo@example.test', request.id, 'approve');
  const lead = kit.staff();
  const row = async () => (await kit.call(lead, 'GET', '/v1/desk/family-requests')).requests[0];
  assert.deepEqual([(await row()).canJoin, (await row()).inTheWay.map((one: any) => one.code)], [false, ['bill', 'card']]);

  // The same card on both: the kept family's default is the card the other one pays with.
  await kit.pool.query(`insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id, is_default) select id, $1, 'waunakee', 'waunakee', true from payment_profiles where family_id = $2`, [keep.familyId, old.familyId]);
  assert.deepEqual([(await row()).canJoin, (await row()).inTheWay.map((one: any) => one.code)], [true, ['bill_same_card']]);
  const before = await kit.one(`select plan_id, status::text as status, next_bill_on, started_on, anchor_on from memberships where id = $1`, [bill]);
  await kit.call(lead, 'POST', `/v1/desk/family-requests/${(await row()).id}/join`);
  assert.deepEqual(await kit.one(`select plan_id, status::text as status, next_bill_on, started_on, anchor_on from memberships where id = $1`, [bill]), before);
  assert.equal(String((await kit.one(`select family_id from memberships where id = $1`, [bill])).family_id), keep.familyId);
  assert.equal(await lookupParentByEmail(kit.pool as never, 'bo@example.test'), null);
});

test('a no changes nothing, the asker is not told, and asking again sends nothing', async () => {
  await alder();
  const old = await birch();
  await ask('Bea', 'Birch', '2015-05-05');
  const [request] = (await links('bo@example.test')).toAnswer;
  await answer('bo@example.test', request.id, 'decline');
  assert.equal(await familyOf(old.students[0]), old.familyId);
  assert.equal((await links('pat@example.test')).asked[0].state, 'sent');
  await ask('Bea', 'Birch', '2015-05-05');
  assert.deepEqual(await state(), ['declined', 'no_match'], 'the second one looks like nobody was found');
  assert.deepEqual((await links('bo@example.test')).toAnswer, []);
  assert.equal((await kit.pool.query(`select 1 from family_account_mail`)).rowCount, 1);
});

test('one email for two adults would open the kept family, so nothing is joined by itself', async () => {
  await alder();
  // Bo is the paying parent of the old account, and also on the account that stays through a second student with that email.
  const old = await kit.family('Birch', { parents: [['Bo', 'bo@example.test']], students: [['Bea', '2015-05-05', 'bo@example.test'], ['Ben', '2013-05-05', 'bo@example.test']] });
  await ask('Bea', 'Birch', '2015-05-05');
  const [request] = (await links('bo@example.test')).toAnswer;
  const { state: next } = await answer('bo@example.test', request.id, 'approve');
  if (next === 'joined') {
    const bo = await kit.signIn('bo@example.test');
    assert.equal(bo.role, 'member');
    assert.equal(bo.memberId, null);
    assert.fail('a login for two students must not follow into the kept family');
  }
  assert.equal(await familyOf(old.students[0]), old.familyId);
  assert.equal((await kit.signIn('bo@example.test')).role, 'guardian', 'and nothing was taken from Bo');
});

test('staff start one from a profile: first what would happen, then the join', async () => {
  const keep = await alder();
  const old = await birch();
  const lead = kit.staff();
  const start = (confirm: boolean, studentId = old.students[0], actor = lead) => kit.call(actor, 'POST', `/v1/desk/members/${keep.students[0]}/family-join`, { studentId, confirm });
  const check = await start(false);
  assert.deepEqual([check.state, check.canJoin, check.inTheWay.map((row: any) => row.code)], ['check', true, ['ask_first']]);
  assert.equal(await familyOf(old.students[0]), old.familyId);
  await assert.rejects(start(true, old.students[0], kit.staff(['verona'])), refuses('not_found', 404));
  await assert.rejects(start(true, old.students[0], kit.staff(['waunakee'], 'front_desk')), refuses('forbidden', 403));
  assert.equal((await start(true)).state, 'joined');
  assert.equal(await familyOf(old.students[0]), keep.familyId);

  const gus = await adult();
  assert.equal((await start(true, gus.students[0])).state, 'asked', 'an adult with a sign-in is asked first');
  await assert.rejects(start(true, gus.students[0]), refuses('already_asked', 409));
  assert.equal((await links('gus@example.test')).toAnswer.length, 1);
});

test('leaving with a bill on it goes to staff', async () => {
  const fam = await kit.family('Alder', { parents: [['Pat', 'pat@example.test']], students: [['Ana', '2016-04-01'], ['Max', '2000-01-01', 'max@example.test']] });
  await kit.membership(fam.familyId, fam.students[1]);
  const max = await kit.signIn('max@example.test');
  assert.equal((await kit.call(max, 'POST', '/v1/family/links/leave')).state, 'with_school');
  assert.equal(await familyOf(fam.students[1]), fam.familyId);
  const [row] = (await kit.call(kit.staff(), 'GET', '/v1/desk/family-requests')).requests;
  assert.deepEqual([row.kind, row.canJoin, row.student.name], ['leave', false, 'Max Alder']);
  await assert.rejects(kit.call(await kit.signIn('pat@example.test'), 'POST', '/v1/family/links/leave'), refuses('not_allowed', 403));
  // Staff moved Max another way. The request goes away by itself.
  const other = await birch();
  await kit.pool.query(`update members set family_id = $2 where id = $1`, [fam.students[1], other.familyId]);
  assert.deepEqual((await kit.call(kit.staff(), 'GET', '/v1/desk/family-requests')).requests, []);
  await endOldRequests(kit.pool as never);
  assert.deepEqual(await state(), ['ended']);
});

test('a request nobody answers ends after 30 days', async () => {
  await alder();
  await birch();
  await ask('Bea', 'Birch', '2015-05-05');
  await ask('Nobody', 'Here', '2015-05-05');
  await kit.pool.query(`update family_link_requests set expires_at = now() - interval '1 minute'`);
  assert.deepEqual((await links('bo@example.test')).toAnswer, []);
  await endOldRequests(kit.pool as never);
  assert.deepEqual(await state(), ['ended']);
});

const codes = (row: any) => row.inTheWay.map((one: any) => one.code).sort();
const staffRow = async () => (await kit.call(kit.staff(), 'GET', '/v1/desk/family-requests')).requests[0];

test('a parent who is on both accounts cannot answer their own request, from any of their addresses', async () => {
  await alder();
  // Pat lives apart from Mom Birch and is on her account with another address. She has no email on file.
  const old = await kit.family('Birch', { parents: [['Mom', 'mom@placeholder.invalid'], ['Pat', 'pat2@example.test']], students: [['Bea', '2015-05-05']] });
  await kit.pool.query(`update guardians set last_name = 'Alder' where email = 'pat2@example.test'`);
  await ask('Bea', 'Birch', '2015-05-05');
  assert.deepEqual(await state(), ['with_school']);
  assert.equal((await kit.pool.query(`select 1 from family_account_mail`)).rowCount, 0, 'Pat is not asked about their own request');
  for (const email of ['pat@example.test', 'pat2@example.test']) assert.deepEqual((await links(email)).toAnswer, []);
  const row = await staffRow();
  assert.deepEqual([row.askedBy, row.saidYes], [{ name: 'Pat Alder', email: 'pat@example.test' }, []]);
  assert.ok(row.inTheWay.some((one: any) => one.words === 'Pat Alder asked for this and is also a parent on that account. Their own yes does not count.'), JSON.stringify(row.inTheWay));
  assert.ok(codes(row).includes('ask_first'));
  assert.equal(await familyOf(old.students[0]), old.familyId);
});

test('one parent says yes and there is another: it waits for staff, and the other one can still say no', async () => {
  await alder();
  const old = await kit.family('Birch', { parents: [['Bo', 'bo@example.test'], ['Mom', 'mom@example.test']], students: [['Bea', '2015-05-05']] });
  await ask('Bea', 'Birch', '2015-05-05');
  const [request] = (await links('bo@example.test')).toAnswer;
  assert.equal((await answer('bo@example.test', request.id, 'approve')).state, 'with_school');
  const row = await staffRow();
  assert.deepEqual([row.askedBy.name, row.saidYes], ['Pat Alder', [{ name: 'Bo Birch', email: 'bo@example.test' }]]);
  assert.ok(row.inTheWay.some((one: any) => one.words === 'Mom Birch is also a parent there and has not said yes.'));
  assert.deepEqual((await links('bo@example.test')).toAnswer, []);
  assert.equal((await links('mom@example.test')).toAnswer.length, 1);
  await answer('mom@example.test', request.id, 'decline');
  assert.deepEqual(await state(), ['declined']);
  await assert.rejects(kit.call(kit.staff(), 'POST', `/v1/desk/family-requests/${request.id}/join`), refuses('already_answered', 409));
  assert.equal(await familyOf(old.students[0]), old.familyId);

  // A parent with no email on file counts as well.
  const cedar = await kit.family('Cedar', { parents: [['Cal', 'cal@example.test'], ['Dee', 'dee@placeholder.invalid']], students: [['Cy', '2015-06-06']] });
  await ask('Cy', 'Cedar', '2015-06-06');
  assert.equal((await answer('cal@example.test', (await links('cal@example.test')).toAnswer[0].id, 'approve')).state, 'with_school');
  assert.equal(await familyOf(cedar.students[0]), cedar.familyId);
  assert.ok((await staffRow()).inTheWay.some((one: any) => one.words.startsWith('Dee Cedar is also a parent there')));
});

test('when every parent there said yes, it is one account', async () => {
  const keep = await alder();
  const old = await kit.family('Birch', { parents: [['Bo', 'bo@example.test'], ['Mom', 'mom@example.test']], students: [['Bea', '2015-05-05']] });
  await kit.pool.query(`delete from guardian_families where family_id = $1 and guardian_id = (select id from guardians where email = 'mom@example.test')`, [old.familyId]);
  await ask('Bea', 'Birch', '2015-05-05');
  assert.equal((await answer('bo@example.test', (await links('bo@example.test')).toAnswer[0].id, 'approve')).state, 'joined');
  assert.equal(await familyOf(old.students[0]), keep.familyId);
});

test('an adult who left stays on their own after the next GymDesk load', async () => {
  const fam = await kit.family('Alder', { parents: [['Pat', 'pat@example.test']], students: [['Ana', '2016-04-01'], ['Max', '2000-01-01', 'max@example.test']] });
  await kit.pool.query(`update members set firebase_student_key = 'gymdesk_601' where id = $1`, [fam.students[1]]);
  assert.equal((await kit.call(await kit.signIn('max@example.test'), 'POST', '/v1/family/links/leave')).state, 'left');
  const own = await familyOf(fam.students[1]);
  assert.notEqual(own, fam.familyId);
  const load = () => importHouseholdsAndContacts(kit.pool as never, { guardians: [{ householdId: 'h1', email: 'pat@example.test', firstName: 'Pat', lastName: 'Alder', phone: '', relationship: '', isPrimary: true, memberIds: ['601'] }] as never, emergencyContacts: [] });
  await load();
  await load();
  assert.deepEqual((await kit.signIn('pat@example.test')).familyIds, [fam.familyId]);
  assert.deepEqual((await kit.signIn('max@example.test')).familyIds, [own]);
  assert.equal((await kit.pool.query(`select 1 from guardian_families where family_id = $1`, [own])).rowCount, 1);
});

/** A saved photo of a student, the way the app stores one. */
async function photo(memberId: string, familyId: string) {
  const path = `${familyId}/${memberId}/one.jpg`;
  await kit.pool.query(`insert into member_photo_blobs (storage_path, bucket, family_id, member_id, location_id, content_type, bytes, byte_size) values ($1, 'member-photos', $2, $3, 'waunakee', 'image/jpeg', '\\x01', 1)`, [path, familyId, memberId]);
  await kit.pool.query(`insert into member_photos (family_id, member_id, location_id, storage_path, content_type, byte_size) values ($1, $2, 'waunakee', $3, 'image/jpeg', 1)`, [familyId, memberId, path]);
}
const photoFamilies = async (memberId: string) => [...new Set((await kit.pool.query(`select family_id::text as f from member_photos where member_id = $1 union all select family_id::text from member_photo_blobs where member_id = $1`, [memberId])).rows.map(row => row.f))];

test('photos go with the student, into a join and out again', async () => {
  const keep = await alder();
  const gus = await adult();
  await photo(gus.students[0], gus.familyId);
  await ask('Gus', 'Alder', '1960-05-05');
  assert.equal((await answer('gus@example.test', (await links('gus@example.test')).toAnswer[0].id, 'approve')).state, 'joined');
  assert.deepEqual(await photoFamilies(gus.students[0]), [keep.familyId]);
  await kit.call(await kit.signIn('gus@example.test'), 'POST', '/v1/family/links/leave');
  const own = await familyOf(gus.students[0]);
  assert.notEqual(own, keep.familyId);
  assert.deepEqual(await photoFamilies(gus.students[0]), [own], 'the family they left can no longer open them');
});

test('event sign-ups go with the student, so the emails about them reach the household they are in now', async () => {
  const keep = await alder();
  const old = await birch();
  const event = await kit.idOf(`insert into events (slug, name, event_type, location_id, starts_on, capacity) values ('kick-camp-links', 'Kick Camp', 'camp', 'waunakee', '2027-06-01', 10)`);
  for (const status of ['waitlisted', 'cancelled']) await kit.pool.query(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, $4)`, [event, old.students[0], old.familyId, status]);
  const families = async () => (await kit.pool.query(`select status, family_id::text as f from event_registrations order by status desc`)).rows.map(row => [row.status, row.f]);
  await ask('Bea', 'Birch', '2015-05-05');
  assert.equal((await answer('bo@example.test', (await links('bo@example.test')).toAnswer[0].id, 'approve')).state, 'joined');
  assert.deepEqual(await families(), [['waitlisted', keep.familyId], ['cancelled', old.familyId]]);
});

test('a join takes only the emergency and pickup contacts, hidden like the school’s own', async () => {
  const keep = await alder();
  const old = await birch();
  for (const [kind, name, by] of [['emergency', 'Nan', 'family'], ['pickup', 'Uncle', 'staff'], ['other', 'Lawyer', 'family'], ['other', 'Coach', 'staff']]) {
    await kit.pool.query(`insert into member_contacts (family_id, kind, first_name, last_name, phone, email, added_by) values ($1, $2, $3, 'Birch', '+16085550177', 'private@example.test', $4)`, [old.familyId, kind, name, by]);
  }
  await ask('Bea', 'Birch', '2015-05-05');
  await answer('bo@example.test', (await links('bo@example.test')).toAnswer[0].id, 'approve');
  const rows = (await kit.pool.query(`select first_name, family_id::text as f, added_by from member_contacts order by first_name`)).rows;
  assert.deepEqual(rows.map(row => [row.first_name, row.f === keep.familyId, row.added_by]), [['Coach', false, 'staff'], ['Lawyer', false, 'family'], ['Nan', true, 'staff'], ['Uncle', true, 'staff']]);
  const shown = JSON.stringify(await kit.call(await kit.signIn('pat@example.test'), 'GET', '/v1/family/contacts'));
  assert.doesNotMatch(shown, /Lawyer|Coach|private@example|5550177/);
});

test('a father with the same name does not say yes for his grown son', async () => {
  await alder();
  // The son has an email of his own: only that one is asked.
  const sr = await kit.family('Oak', { parents: [['Rob', 'rob.sr@example.test']], students: [['Rob', '2000-01-01', 'rob.jr@example.test']] });
  await ask('Rob', 'Oak', '2000-01-01');
  assert.deepEqual((await links('rob.sr@example.test')).toAnswer, []);
  const [request] = (await links('rob.jr@example.test')).toAnswer;
  assert.equal((await answer('rob.jr@example.test', request.id, 'approve')).state, 'with_school');
  assert.ok((await staffRow()).inTheWay.some((one: any) => one.words === 'Rob Oak is also a parent there and has not said yes.'));
  assert.equal(await familyOf(sr.students[0]), sr.familyId);
});

test('an adult with no email whose only parent has the same name: staff say whether it is one person', async () => {
  const keep = await alder();
  const one = await kit.family('Elm', { parents: [['Lou', 'lou@example.test']], students: [['Lou', '1970-01-01']] });
  await ask('Lou', 'Elm', '1970-01-01');
  assert.equal((await answer('lou@example.test', (await links('lou@example.test')).toAnswer[0].id, 'approve')).state, 'with_school');
  const row = await staffRow();
  assert.deepEqual([codes(row), row.canJoin], [['same_person'], true]);
  await kit.call(kit.staff(), 'POST', `/v1/desk/family-requests/${row.id}/join`);
  assert.equal(await familyOf(one.students[0]), keep.familyId);
  assert.equal((await kit.signIn('lou@example.test')).memberId, one.students[0], 'they keep their sign-in, for only themself');

  // With a second student there, the same name proves nothing: nobody is asked.
  await kit.family('Fir', { parents: [['Lee', 'lee@example.test']], students: [['Lee', '1990-01-01'], ['Kit', '2015-01-01']] });
  await ask('Lee', 'Fir', '1990-01-01');
  assert.deepEqual((await links('lee@example.test')).toAnswer, []);
});

test('a wrong birthday does not stand in the way of the right one', async () => {
  await alder();
  await birch();
  await ask('Bea', 'Birch', '2015-05-06');
  await ask('Bea', 'Birch', '2015-05-05');
  await ask('Bea', 'Birch', '2015-05-05');
  assert.deepEqual(await state(), ['no_match', 'asked', 'no_match']);
  assert.equal((await links('bo@example.test')).toAnswer.length, 1);
  assert.equal((await links('pat@example.test')).asked.length, 1, 'the parent sees one line for the name');
  await send();
  assert.deepEqual(kit.mail.map(row => row.to), ['bo@example.test'], 'the other adult is asked once');
});

test('staff merge two records with their own tool: the people who were added keep their sign-in', async () => {
  const keep = await alder();
  const old = await birch();
  const { contact } = await kit.call(await kit.signIn('bo@example.test'), 'POST', '/v1/family/contacts', { firstName: 'Gran', lastName: 'Birch', email: 'gran@example.test', phone: '6085550177', access: { signIn: true } });
  await photo(old.students[0], old.familyId);
  const merged = await applyRealHouseholdOp({ pool: kit.pool as never, actor: kit.staff(), env: { PROFILE_EDIT_ENABLED: '1' }, op: 'merge', body: { sourceId: old.familyId, targetId: keep.familyId, confirm: true } });
  assert.equal(merged?.movedMembers, 1);
  const gran = await kit.signIn('gran@example.test');
  assert.deepEqual([gran.role, gran.familyIds], ['guardian', [keep.familyId]]);
  assert.deepEqual(await photoFamilies(old.students[0]), [keep.familyId]);
  const seen = await kit.call(await kit.signIn('pat@example.test'), 'GET', '/v1/family/contacts');
  assert.deepEqual(seen.contacts.map((row: any) => [row.id, row.access.signIn]), [[contact.id, true]]);
  assert.ok((await kit.pool.query(`select 1 from profile_audit where action = 'login.merged' and entity_id::text = $1`, [contact.id])).rowCount);
  await send();
  assert.ok(kit.mail.some(row => row.to === 'pat@example.test' && row.subject === 'Gran Birch was added to your family account'), 'the parent who stays hears of it');
});
