/** What each sign-in wants: reminders, booking emails, newsletters, and the calendar link. Invented people. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { sendDayBeforeReminders } from '../src/class-reminder-emails.ts';
import { CrmError } from '../src/errors.ts';
import { handleFamilyCalendar } from '../src/family-calendar.ts';
import { planAudience, readAudience } from '../src/newsletter-audience.ts';
import { deliverNewsletterBatch, handleNewsletters } from '../src/newsletter-studio.ts';
import { moreNewsletterAdults, wantsBookingEmails } from '../src/message-choices.ts';
import type { Actor } from '../src/auth.ts';
import { ENV, familyKit, type FamilyKit } from './family-accounts-kit.ts';

let kit: FamilyKit;
const refuses = (code: string, status: number) => (err: unknown) => err instanceof CrmError && err.code === code && err.status === status;
/** 5 PM on Tuesday in Chicago. The class is Wednesday at 5 PM. */
const NOW = new Date('2027-03-09T23:00:00Z');
const TOMORROW = '2027-03-10T23:00:00Z';

before(async () => { kit = await familyKit('crm_message_choices_test'); });
after(async () => { await kit?.pool.end(); });
beforeEach(async () => {
  await kit.pool.query(`truncate family_logins, message_choices, family_calendar_links, family_account_mail, member_contacts, outbound_message_log, message_suppressions, public_rate_events, tuition_receipt_choices, bookings, class_sessions, events, members, guardian_families, guardians, families cascade`);
  kit.mail.length = 0;
  await kit.flag('family_logins', true);
  await kit.flag('message_choices', true);
  await kit.pool.query(`update message_schedule_settings set scheduled_sending = true`);
});

const alder = () => kit.family('Alder', { parents: [['Pat', 'pat@example.test'], ['Sam', 'sam@example.test']], students: [['Ana', '2016-04-01'], ['Abe', '2009-04-01', 'abe@example.test']] });
const run = (now = NOW, env = ENV) => sendDayBeforeReminders(kit.pool as never, env, { now, deps: kit.deps(env) });
const put = async (email: string, body: Record<string, unknown>) => kit.call(await kit.signIn(email), 'PUT', '/v1/me/messages', body);

test('with the switch off the page is not there, and nothing is sent or left out', async () => {
  const { students } = await alder();
  await put('pat@example.test', { classReminders: true, bookingEmails: false });
  await kit.booked(students[0], TOMORROW);
  await kit.flag('message_choices', false);
  await assert.rejects(kit.call(await kit.signIn('pat@example.test'), 'GET', '/v1/me/messages'), refuses('not_found', 404));
  assert.deepEqual(await run(), { sent: 0 });
  assert.equal(await wantsBookingEmails(kit.pool as never, 'pat@example.test'), true);
});

test('nobody is emailed who did not choose it, and each sign-in chooses for itself', async () => {
  const { students } = await alder();
  await kit.booked(students[0], TOMORROW, 'Karate');
  await kit.booked(students[1], TOMORROW, 'Karate');
  const start = await kit.call(await kit.signIn('pat@example.test'), 'GET', '/v1/me/messages');
  assert.deepEqual([start.classReminders, start.bookingEmails, start.newsletters, start.receipts?.on, start.calendar.on], [{ on: false, sending: true }, { on: true }, { on: true }, false, false]);
  assert.deepEqual(await run(), { sent: 0 });

  await put('sam@example.test', { classReminders: true });
  await put('abe@example.test', { classReminders: true });
  assert.deepEqual(await run(), { sent: 3 });
  assert.deepEqual(kit.mail.map(row => [row.to, row.subject]).sort(), [
    ['abe@example.test', 'Tomorrow: Abe has Karate at 5:00 PM'],
    ['sam@example.test', 'Tomorrow: Abe has Karate at 5:00 PM'], ['sam@example.test', 'Tomorrow: Ana has Karate at 5:00 PM'],
  ], 'a student’s own sign-in gets only their own class');
  assert.deepEqual(await run(), { sent: 0 }, 'one for each student, class, and address');
  assert.equal((await kit.call(await kit.signIn('abe@example.test'), 'GET', '/v1/me/messages')).receipts, null);
});

test('no reminder after a cancel, for another day, at another hour, or while the sender is off', async () => {
  const { students } = await alder();
  await put('pat@example.test', { classReminders: true });
  const gone = await kit.booked(students[0], TOMORROW, 'Canceled booking');
  await kit.pool.query(`update bookings set status = 'cancelled' where id = $1`, [gone.booking]);
  const off = await kit.booked(students[0], TOMORROW, 'Canceled class');
  await kit.pool.query(`update class_sessions set status = 'cancelled' where id = $1`, [off.session]);
  await kit.booked(students[0], '2027-03-11T23:00:00Z', 'The day after');
  assert.deepEqual(await run(), { sent: 0 });
  await kit.booked(students[0], TOMORROW, 'Karate');
  assert.deepEqual(await run(new Date('2027-03-09T20:00:00Z')), { sent: 0 }, '2 PM is too early');
  assert.deepEqual(await run(new Date('2027-03-10T02:30:00Z')), { sent: 0 }, '8:30 PM is too late');
  assert.deepEqual(await run(NOW, { ...ENV, AUTOMATION_DELIVERY_ENABLED: '0' }), { sent: 0 });
  assert.equal((await kit.call(await kit.signIn('pat@example.test'), 'GET', '/v1/me/messages', {}, { ...ENV, AUTOMATION_DELIVERY_ENABLED: '0' })).classReminders.sending, false);
  assert.deepEqual(await run(), { sent: 1 });
});

test('a sign-in that was taken away gets no more reminders', async () => {
  const { students } = await alder();
  const pat = await kit.signIn('pat@example.test');
  const { contact } = await kit.call(pat, 'POST', '/v1/family/contacts', { firstName: 'Gran', lastName: 'Alder', email: 'gran@example.test', access: { signIn: true } });
  await put('gran@example.test', { classReminders: true });
  await kit.booked(students[0], TOMORROW);
  await kit.call(pat, 'DELETE', `/v1/family/contacts/${contact.id}`);
  assert.deepEqual(await run(), { sent: 0 });
});

test('newsletters: one copy for each adult who wants one, never two to an address, and a no is kept', async () => {
  const { familyId } = await alder();
  const admin = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null } as unknown as Actor;
  const to = async () => (await planAudience(kit.pool as never, admin, readAudience({ locationIds: ['waunakee'], includeMembers: true }, admin))).ready.map(row => row.email).sort();
  assert.deepEqual(await to(), ['pat@example.test'], 'the paying parent, as today');
  await put('sam@example.test', { newsletters: true });
  assert.deepEqual(await moreNewsletterAdults(kit.pool as never, [familyId]), [{ familyId, email: 'sam@example.test' }]);
  await put('pat@example.test', { newsletters: true });
  assert.deepEqual(await to(), ['pat@example.test', 'sam@example.test']);
  await put('sam@example.test', { newsletters: false });
  await kit.flag('message_choices', false);
  await kit.flag('family_logins', false);
  assert.deepEqual(await to(), ['pat@example.test']);
  await kit.flag('message_choices', true);
  await put('pat@example.test', { newsletters: false });
  await kit.flag('message_choices', false);
  assert.deepEqual(await to(), [], 'a no counts with the switch off too');
});

test('after an unsubscribe everything shows off; turning one thing on brings only that back', async () => {
  await alder();
  await kit.pool.query(`insert into message_suppressions (channel, address, reason) values ('email', 'pat@example.test', 'email_unsubscribe'), ('email', 'sam@example.test', 'bounced')`);
  const pat = await kit.signIn('pat@example.test');
  const before = await kit.call(pat, 'GET', '/v1/me/messages');
  assert.deepEqual([before.stopped, before.newsletters.on, before.bookingEmails.on], ['unsubscribed', false, false]);
  const next = await put('pat@example.test', { classReminders: true });
  assert.deepEqual([next.stopped, next.classReminders.on, next.bookingEmails.on, next.newsletters.on], ['none', true, false, false]);
  await assert.rejects(put('sam@example.test', { newsletters: true }), refuses('ask_school', 409));
  assert.equal((await put('sam@example.test', { newsletters: false })).stopped, 'school');
});

test('the calendar link follows bookings, tells little, and dies on reset, off, or losing the family', async () => {
  const { students } = await alder();
  const soon = new Date(Date.now() + 3 * 86400000).toISOString();
  const klass = await kit.booked(students[0], soon, 'Karate, all belts');
  const event = await kit.idOf(`insert into events (name, event_type, show_in_lvlup_member_portal, visible_to_brands, location_id, starts_on, start_time) values ('Belt test', 'other', true, '{LVLUP}', 'waunakee', current_date + 5, '17:30')`);
  await kit.pool.query(`insert into event_registrations (event_id, member_id, family_id, status) select $1, id, family_id, 'registered' from members where id = $2`, [event, students[1]]);
  const pat = await kit.signIn('pat@example.test');
  const { calendar } = await kit.call(pat, 'POST', '/v1/me/messages/calendar', { on: true });
  assert.match(calendar.link, /^https:\/\/lvlupma\.com\/api\/family-calendar\/[\w-]{43}\.ics$/);
  assert.match(calendar.webcal, /^webcal:\/\//);
  const read = (link: string) => handleFamilyCalendar({ parts: ['v1', 'public', 'family-calendar', link.split('/').pop()!], ip: '192.0.2.1', pool: kit.pool as never });
  const file = await read(calendar.link);
  assert.equal(file.status, 200);
  assert.match(file.text, /SUMMARY:Ana: Karate\\, all belts/);
  assert.match(file.text, /SUMMARY:Abe: Belt test/);
  assert.doesNotMatch(file.text, /Alder|example\.test|\$/);
  assert.equal(file.headers['x-robots-tag'], 'noindex, nofollow');
  assert.equal(JSON.stringify((await kit.pool.query(`select * from family_calendar_links`)).rows).includes(calendar.link.match(/([\w-]{43})\.ics/)![1]), false, 'the link itself is not stored');
  assert.equal((await kit.call(pat, 'GET', '/v1/me/messages')).calendar.link, calendar.link, 'a second phone can use the same link');
  assert.equal((await kit.call({ ...pat, viewAs: { staffEmail: 'x' } } as never, 'GET', '/v1/me/messages')).calendar.link, '', 'staff who look never see it');

  await kit.pool.query(`update bookings set status = 'cancelled' where id = $1`, [klass.booking]);
  assert.doesNotMatch((await read(calendar.link)).text, /Karate/);
  const renewed = (await kit.call(pat, 'POST', '/v1/me/messages/calendar', { on: true, reset: true })).calendar;
  assert.equal((await read(calendar.link)).status, 404);
  assert.equal((await read(renewed.link)).status, 200);
  await kit.flag('message_choices', false);
  assert.equal((await read(renewed.link)).status, 404);
  await kit.flag('message_choices', true);
  await kit.pool.query(`delete from guardian_families where guardian_id in (select id from guardians where email = 'pat@example.test')`);
  assert.equal((await read(renewed.link)).status, 404);
  const abe = (await kit.call(await kit.signIn('abe@example.test'), 'POST', '/v1/me/messages/calendar', { on: true })).calendar;
  const own = (await read(abe.link)).text;
  assert.match(own, /Abe: Belt test/);
  assert.doesNotMatch(own, /Ana/);
  for (let n = 0; n < 60; n += 1) { const last = await read(abe.link).catch((err: unknown) => err); if (last instanceof CrmError) { assert.equal(last.status, 429); return; } }
  assert.fail('reads are limited');
});

test('two timer runs at the same moment send one reminder', async () => {
  const { students } = await alder();
  await put('pat@example.test', { classReminders: true });
  await kit.booked(students[0], TOMORROW);
  const slow = { ...(kit.deps() as any) };
  const send = slow.emailSender;
  slow.emailSender = async (msg: unknown) => { await new Promise(done => setTimeout(done, 150)); return send(msg); };
  const both = await Promise.all([1, 2].map(() => sendDayBeforeReminders(kit.pool as never, ENV, { now: NOW, deps: slow })));
  assert.equal(both[0].sent + both[1].sent, 1);
  assert.equal(kit.mail.length, 1);
  assert.deepEqual(await run(), { sent: 0 });
});

test('a reminder that failed is tried again by the next run', async () => {
  const { students } = await alder();
  await put('pat@example.test', { classReminders: true });
  await kit.booked(students[0], TOMORROW);
  const down = { ...(kit.deps() as any), emailSender: async () => { throw new Error('provider down'); } };
  assert.deepEqual(await sendDayBeforeReminders(kit.pool as never, ENV, { now: NOW, deps: down }), { sent: 0 });
  assert.deepEqual(await run(), { sent: 1 });
});

test('a scheduled newsletter asks again right before it goes: a no, or a removal, since then counts', async () => {
  await alder();
  const pat = await kit.signIn('pat@example.test');
  const ids: string[] = [];
  for (const name of ['gran', 'aunt', 'uncle']) {
    ids.push((await kit.call(pat, 'POST', '/v1/family/contacts', { firstName: name, lastName: 'Alder', email: `${name}@example.test`, access: { signIn: true, newsletters: true } })).contact.id);
  }
  await kit.pool.query(`update family_logins set newsletters_confirmed_at = now()`);
  await put('sam@example.test', { newsletters: true });
  const audience = { locationIds: ['waunakee'], includeMembers: true };
  const admin = { role: 'admin', platformRole: 'owner', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null } as unknown as Actor;
  const env = { ...ENV, CRM_PUBLIC_BASE_URL: 'https://lvlupma.com' };
  const studio = async (parts: string[], body: Record<string, unknown>) => (await handleNewsletters({ method: 'POST', parts: ['v1', 'newsletters', ...parts], actor: admin, body, env, pool: kit.pool, deps: kit.deps(env), now: new Date('2027-03-01T12:00:00Z') } as never)).body as any;
  await kit.flag('newsletter_studio', true);
  const { draft } = await studio([], { brand: 'lvlup', subject: 'News', html: '<p>Hi {first}</p>', audience });
  await studio([draft.id, 'schedule'], { confirm: true, scheduledLocal: '2027-03-05T09:00', audience });
  const rows = async () => Object.fromEntries((await kit.pool.query(`select email, status, reason from newsletter_studio_recipients order by email`)).rows.map(row => [row.email.split('@')[0], [row.status, row.reason]]));
  assert.deepEqual(Object.keys(await rows()).sort(), ['aunt', 'gran', 'pat', 'sam', 'uncle']);

  await put('sam@example.test', { newsletters: false });
  await put('gran@example.test', { newsletters: false });
  await kit.call(pat, 'DELETE', `/v1/family/contacts/${ids[1]}`);
  kit.mail.length = 0;
  const due = new Date('2027-03-05T16:00:00Z');
  await deliverNewsletterBatch({ pool: kit.pool, env, deps: kit.deps(env), now: due } as never);
  assert.deepEqual(kit.mail.map(row => row.to).sort(), ['pat@example.test', 'uncle@example.test']);
  const after = await rows();
  assert.deepEqual([after.sam, after.gran, after.aunt], [['held', 'opted_out'], ['held', 'opted_out'], ['held', 'removed']]);
});
