/** "Email me when I book a class": one email for each press of Book, only for a sign-in that asked. Invented people. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '../src/auth.ts';
import { confirmOwnBooking, confirmOwnBookingQuietly, confirmationWords } from '../src/booking-confirm-emails.ts';
import { addDays, mondayOf } from '../src/class-access.ts';
import { chicagoToday } from '../src/dates.ts';
import { CrmError } from '../src/errors.ts';
import { handleFamilyBooking } from '../src/family-booking.ts';
import { noticeDepsFor } from '../src/member-notices.ts';
import { wantsBookingEmails, wantsSelfBookingEmails } from '../src/message-choices.ts';
import { actorViewingAsFamily } from '../src/parked-access.ts';
import { ENV as BASE, familyKit, type FamilyKit } from './family-accounts-kit.ts';

type Sent = { to: string; subject: string; text: string; files: Array<{ filename: string; contentType?: string; contentId?: string; words: string }> };
let kit: FamilyKit;
const sent: Sent[] = [];
const ENV = { ...BASE, BOOKING_ENABLED: '1' } as any;
/** Wednesday of next week, so the class is always ahead. */
const DAY = addDays(mondayOf(chicagoToday()), 9);
const refuses = (code: string, status: number) => (err: unknown) => err instanceof CrmError && err.code === code && err.status === status;

const sender = async (msg: any) => {
  sent.push({ to: String(msg.to), subject: String(msg.subject), text: String(msg.text ?? ''), files: (msg.attachments ?? []).map((file: any) => ({
    filename: file.filename, contentType: file.contentType, contentId: file.contentId, words: Buffer.from(String(file.content), 'base64').toString('utf8'),
  })) });
  return { providerMessageId: 'm' + sent.length };
};
const deps = (emailSender: (msg: any) => Promise<{ providerMessageId: string }> = sender, env = ENV) => ({ ...noticeDepsFor(kit.pool as never, env), emailSender }) as never;

before(async () => { kit = await familyKit('crm_booking_confirm_email_test'); });
after(async () => { await kit?.pool.end(); });
beforeEach(async () => {
  await kit.pool.query(`alter table message_choices add column if not exists self_booking_emails boolean`);
  await kit.pool.query(`truncate family_logins, message_choices, family_calendar_links, family_account_mail, member_contacts, outbound_message_log, message_suppressions, public_rate_events, tuition_receipt_choices, bookings, class_sessions, events, members, guardian_families, guardians, families cascade`);
  sent.length = 0;
  await kit.flag('family_logins', true);
  await kit.flag('message_choices', true);
});

const alder = () => kit.family('Alder', { parents: [['Pat', 'pat@example.test'], ['Sam', 'sam@example.test']], students: [['Ana', '2016-04-01'], ['Abe', '2009-04-01', 'abe@example.test']] });
const put = async (email: string, body: Record<string, unknown>) => kit.call(await kit.signIn(email), 'PUT', '/v1/me/messages', body);
const get = async (email: string) => kit.call(await kit.signIn(email), 'GET', '/v1/me/messages');
async function lesson(over: { title?: string; capacity?: number; waitlist?: number; school?: string } = {}): Promise<string> {
  return kit.idOf(
    `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, waitlist_capacity, status)
     values ($1, $2, ($3::date + time '17:00') at time zone 'America/Chicago', ($3::date + time '17:45') at time zone 'America/Chicago', $4, $5, 'scheduled')`,
    [over.school ?? 'waunakee', over.title ?? 'Karate', DAY, over.capacity ?? 20, over.waitlist ?? 5],
  );
}
async function book(actor: Actor, sessionId: string, memberIds: string[], over: { env?: any; emailSender?: (msg: any) => Promise<{ providerMessageId: string }> } = {}) {
  const env = over.env ?? ENV;
  const res = await handleFamilyBooking({ method: 'POST', parts: ['v1', 'family', 'class-bookings'], body: { sessionId, memberIds }, actor, pool: kit.pool as never, env, deps: { notices: deps(over.emailSender, env) } });
  assert.equal(res.status, 200);
  return (res.body as any).booking as { booked: number; waitlisted: number; results: Array<{ result: string; bookingId: string | null; message: string }> };
}
const seats = async (sessionId: string) => (await kit.pool.query(`select status, count(*)::int as n from bookings where session_id = $1 group by 1 order by 1`, [sessionId])).rows.map(row => `${row.status}:${row.n}`).join(' ');

test('the words: one class, who is booked and who waits, with the day, both times, and the school', () => {
  const both = confirmationWords({ booked: ['Ana'], waiting: ['Abe'], className: 'Karate', startsAt: '2027-03-10T23:00:00Z', endsAt: '2027-03-10T23:45:00Z', school: 'LVLUP Martial Arts Waunakee', goninja: false });
  assert.equal(both.subject, 'Booked: Ana. Waitlist: Abe. Karate, Wed, Mar 10 at 5:00 PM');
  for (const line of ['Ana is booked for Karate.', 'Abe is on the waitlist for the same class. That is not a seat yet.', 'Class: Karate', 'Day: Wednesday, March 10', 'Time: 5:00 PM to 5:45 PM', 'School: LVLUP Martial Arts Waunakee', 'Team LVLUP']) {
    assert.ok(both.text.split('\n').includes(line), line);
  }
  const two = confirmationWords({ booked: ['Abe', 'Ana'], waiting: [], className: 'Ninja Skills', startsAt: '2027-03-10T23:00:00Z', endsAt: '2027-03-10T23:45:00Z', school: 'Go Ninja Verona', goninja: true });
  assert.equal(two.subject, 'Booked: Abe and Ana in Ninja Skills, Wed, Mar 10 at 5:00 PM');
  assert.match(two.text, /Abe and Ana are booked for Ninja Skills\.[\s\S]*calendar file[\s\S]*Team Go Ninja$/);
  assert.doesNotMatch(two.text, /waitlist/i);
  const waits = confirmationWords({ booked: [], waiting: ['Ana'], className: 'Karate', startsAt: '2027-03-10T23:00:00Z', endsAt: '2027-03-10T23:45:00Z', school: 'LVLUP Martial Arts Waunakee', goninja: false });
  assert.equal(waits.subject, 'On the waitlist: Ana for Karate, Wed, Mar 10 at 5:00 PM');
  assert.doesNotMatch(waits.text, /calendar file/);
});

test('off until a sign-in turns it on; then one email for one press of Book, with one calendar file', async () => {
  const { students } = await alder();
  const start = await get('pat@example.test');
  assert.deepEqual([start.selfBookingEmails, start.bookingEmails], [{ on: false }, { on: true }]);
  const first = await lesson({ title: 'Never chosen' });
  assert.equal((await book(await kit.signIn('pat@example.test'), first, students)).booked, 2);
  assert.equal(sent.length, 0, 'nobody chose it');

  const chosen = await put('pat@example.test', { selfBookingEmails: true });
  assert.deepEqual([chosen.selfBookingEmails, chosen.bookingEmails, chosen.classReminders.on], [{ on: true }, { on: true }, false], 'the other switches stay as they were');
  assert.equal(await wantsBookingEmails(kit.pool as never, 'pat@example.test'), true);
  assert.equal((await get('sam@example.test')).selfBookingEmails.on, false, 'the other parent chooses alone');

  const session = await lesson();
  assert.equal((await book(await kit.signIn('pat@example.test'), session, students)).booked, 2);
  assert.equal(sent.length, 1, 'two children, one press, one email');
  const [mail] = sent;
  assert.equal(mail.to, 'pat@example.test');
  assert.match(mail.subject, /^Booked: Abe and Ana in Karate, \w{3}, \w{3} \d+ at 5:00 PM$/);
  assert.match(mail.text, /Abe and Ana are booked for Karate\./);
  assert.match(mail.text, /Time: 5:00 PM to 5:45 PM\nSchool: LVLUP Martial Arts Waunakee/);
  assert.equal(mail.files.length, 1);
  assert.deepEqual([mail.files[0].filename, mail.files[0].contentType, mail.files[0].contentId], ['class.ics', 'text/calendar', undefined]);
  const file = mail.files[0].words;
  assert.equal(file.match(/BEGIN:VEVENT/g)?.length, 1);
  assert.match(file, new RegExp(`UID:class-${session}@lvlupma\\.com`));
  assert.match(file, /SUMMARY:Abe and Ana: Karate\r\n/);
  assert.match(file, new RegExp(`DTSTART:${DAY.replace(/-/g, '')}T2[23]0000Z\\r\\nDTEND:${DAY.replace(/-/g, '')}T2[23]4500Z`));
  assert.doesNotMatch(file, /REFRESH-INTERVAL|X-WR-CALNAME/, 'a file sent once is not a feed');

  // The other parent books another class: they did not ask, so nothing comes, also not to the one who did.
  await book(await kit.signIn('sam@example.test'), await lesson({ title: 'Sparring' }), [students[0]]);
  assert.equal(sent.length, 1);
  await put('pat@example.test', { selfBookingEmails: false });
  await book(await kit.signIn('pat@example.test'), await lesson({ title: 'Forms' }), [students[0]]);
  assert.equal(sent.length, 1, 'turned off again');
});

test('a student who signs in books for themself and gets their own', async () => {
  const { students } = await alder();
  await put('abe@example.test', { selfBookingEmails: true });
  await put('pat@example.test', { selfBookingEmails: true });
  const actor = await kit.signIn('abe@example.test');
  assert.equal(actor.role, 'member');
  await book(actor, await lesson(), [students[1]]);
  assert.deepEqual(sent.map(row => [row.to, row.subject.startsWith('Booked: Abe in Karate')]), [['abe@example.test', true]]);
});

test('the waitlist is said as the waitlist, and a waitlist spot gets no calendar file', async () => {
  const { students } = await alder();
  await put('pat@example.test', { selfBookingEmails: true });
  const oneSeat = await lesson({ capacity: 1 });
  const mixed = await book(await kit.signIn('pat@example.test'), oneSeat, students);
  assert.deepEqual([mixed.booked, mixed.waitlisted], [1, 1]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /^Booked: Ana\. Waitlist: Abe\. Karate, /);
  assert.match(sent[0].text, /Abe is on the waitlist for the same class\. That is not a seat yet\./);
  assert.match(sent[0].files[0].words, /SUMMARY:Ana: Karate\r\n/, 'only the student with a seat is in the file');

  const other = await kit.family('Birch', { parents: [['Kim', 'kim@example.test']], students: [['Bo', '2015-01-01']] });
  const full = await lesson({ capacity: 1, title: 'Full class' });
  await book(await kit.signIn('kim@example.test'), full, other.students);
  sent.length = 0;
  const waits = await book(await kit.signIn('pat@example.test'), full, [students[0]]);
  assert.deepEqual([waits.booked, waits.waitlisted], [0, 1]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /^On the waitlist: Ana for Full class, /);
  assert.equal(sent[0].files.length, 0);
  assert.doesNotMatch(sent[0].text, /calendar file/);
});

test('no email with the switch off, with email delivery off, to a stopped address, or for staff on a family’s page', async () => {
  const { familyId, students } = await alder();
  await put('pat@example.test', { selfBookingEmails: true });
  const pat = await kit.signIn('pat@example.test');

  await kit.flag('message_choices', false);
  assert.equal((await book(pat, await lesson({ title: 'A' }), students)).booked, 2);
  await kit.flag('message_choices', true);

  const off = { ...ENV, EMAIL_DELIVERY_ENABLED: '0' };
  assert.equal((await book(pat, await lesson({ title: 'B' }), students, { env: off })).booked, 2);
  assert.equal((await book(pat, await lesson({ title: 'C' }), students, { env: { ...ENV, EMAIL_DELIVERY_ENABLED: undefined } })).booked, 2);

  for (const reason of ['email_unsubscribe', 'bounced', 'manual']) {
    await kit.pool.query(`insert into message_suppressions (channel, address, reason) values ('email', 'pat@example.test', $1)`, [reason]);
    assert.equal((await get('pat@example.test')).selfBookingEmails.on, false, reason);
    assert.equal(await wantsSelfBookingEmails(kit.pool as never, 'pat@example.test'), false, reason);
    assert.equal((await book(pat, await lesson({ title: `Stopped ${reason}` }), students)).booked, 2);
    await kit.pool.query(`delete from message_suppressions`);
  }

  // Staff who are a parent elsewhere, with their own switch on, open this family's page.
  const desk = await kit.family('Cedar', { parents: [['Lee', 'lead@example.test']], students: [['Cy', '2014-01-01']] });
  await put('lead@example.test', { selfBookingEmails: true });
  const viewing = actorViewingAsFamily(kit.staff(), familyId);
  assert.equal((await book(viewing, await lesson({ title: 'D' }), students)).booked, 2);
  const readOnly = { ...pat, viewAs: { name: 'Pat Alder', canSignIn: true, partial: false, staffEmail: 'lead@example.test', expiresAt: '2099-01-01T00:00:00Z', locationIds: null } } as Actor;
  assert.deepEqual(await confirmOwnBooking(kit.pool as never, ENV, { actor: readOnly, sessionId: await lesson({ title: 'E' }), results: [{ memberId: students[0], result: 'booked', bookingId: '00000000-0000-4000-8000-000000000001' }], deps: deps() }), { sent: false, reason: 'staff_view' });
  assert.equal(sent.length, 0);

  // And the same people do get one for their own booking.
  await book(await kit.signIn('lead@example.test'), await lesson({ title: 'F' }), desk.students);
  await book(pat, await lesson({ title: 'G' }), students);
  assert.deepEqual(sent.map(row => row.to), ['lead@example.test', 'pat@example.test']);
});

test('a sender that fails or never answers does not fail the booking or hold it', async () => {
  const { students } = await alder();
  await put('pat@example.test', { selfBookingEmails: true });
  const pat = await kit.signIn('pat@example.test');
  const broken = await lesson({ title: 'Broken sender' });
  const res = await book(pat, broken, students, { emailSender: async () => { throw new Error('mail service down'); } });
  assert.equal(res.booked, 2);
  assert.equal(await seats(broken), 'booked:2');

  const slow = await lesson({ title: 'Slow sender' });
  await kit.pool.query(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`, [slow, students[0]]);
  const id = String((await kit.one(`select id::text as id from bookings where session_id = $1`, [slow])).id);
  let release = () => {};
  const never = new Promise<{ providerMessageId: string }>(resolve => { release = () => resolve({ providerMessageId: 'late' }); });
  const began = Date.now();
  await confirmOwnBookingQuietly(kit.pool as never, ENV, { actor: pat, sessionId: slow, results: [{ memberId: students[0], result: 'booked', bookingId: id }], deps: deps(() => never) }, 150);
  assert.ok(Date.now() - began < 2000, 'it stopped waiting');
  release();
  await new Promise(resolve => setTimeout(resolve, 100));

  // A database that throws is also not the family's problem.
  const dead = { query: async () => { throw new Error('database gone'); } };
  await confirmOwnBookingQuietly(dead as never, ENV, { actor: pat, sessionId: slow, results: [{ memberId: students[0], result: 'booked', bookingId: id }] });
});

test('before migration 318 there is no switch, the other choices still save, and booking sends nothing', async () => {
  const { students } = await alder();
  await put('pat@example.test', { selfBookingEmails: true });
  await kit.pool.query(`alter table message_choices drop column self_booking_emails`);
  const page = await get('pat@example.test');
  assert.equal('selfBookingEmails' in page, false);
  assert.deepEqual([page.bookingEmails, page.classReminders.on], [{ on: true }, false]);
  const saved = await put('pat@example.test', { bookingEmails: false, classReminders: true });
  assert.deepEqual([saved.bookingEmails, saved.classReminders.on], [{ on: false }, true]);
  await assert.rejects(put('pat@example.test', { selfBookingEmails: true }), refuses('bad_setting', 400));
  assert.equal(await wantsSelfBookingEmails(kit.pool as never, 'pat@example.test'), false);
  const session = await lesson();
  assert.equal((await book(await kit.signIn('pat@example.test'), session, students)).booked, 2);
  assert.equal(await seats(session), 'booked:2');
  assert.equal(sent.length, 0);
});

test('an unsubscribe turns it off with the rest, and turning another one on does not bring it back', async () => {
  await alder();
  await put('pat@example.test', { selfBookingEmails: true });
  await kit.pool.query(`insert into message_suppressions (channel, address, reason) values ('email', 'pat@example.test', 'email_unsubscribe')`);
  const next = await put('pat@example.test', { classReminders: true });
  assert.deepEqual([next.stopped, next.classReminders.on, next.selfBookingEmails.on, next.bookingEmails.on], ['none', true, false, false]);
  assert.equal(await wantsSelfBookingEmails(kit.pool as never, 'pat@example.test'), false);
});
