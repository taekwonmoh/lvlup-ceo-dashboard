/**
 * A canceled class, and the desk's task on Today for a free first class that was in it.
 *
 * The owner's answer of Dec 29, 2026: when a class is canceled, a text or an email to that class clears the
 * "Nobody has told them" task. So the task goes when "Email and text the families who were booked" reaches
 * the family, and stays for a family it did not reach.
 *
 * Against a blank database, invented people. The mail service is a fake: nothing leaves this machine.
 */
import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { APPROVED_WORDS, runFirstClassMessages } from '../src/first-class-messages.ts';
import { noticeDepsFor } from '../src/member-notices.ts';
import { firstClassKit, SECRET, type Kit } from './first-class-kit.ts';

let kit: Kit; let desk: string; let manager: string; let owner: string;
let mail: any[] = [];
let mailWorks = true;
const realFetch = globalThis.fetch;
const REAL = [...APPROVED_WORDS];
/** Email on, texts off, and a mail service that is the fake below. */
const ON = { CRM_TOKEN_SECRET: SECRET, EMAIL_DELIVERY_ENABLED: '1', AUTOMATION_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', EMAIL_FROM_LVLUP: 'desk@example.test', RESEND_API_KEY: 'fake' };

before(async () => {
  kit = await firstClassKit('crm_r_eight_cancel_told');
  desk = kit.login('front_desk'); manager = kit.login('school_lead'); owner = kit.login('owner');
});
beforeEach(async () => {
  // The words "we had to cancel the class" count as approved here, so the test is about the task and not the wording list.
  for (const how of ['email', 'text']) for (const who of ['child', 'mini_tigers', 'adult', 'fitboxing', 'several']) APPROVED_WORDS.add(`changed_${how}:${who}`);
  mail = []; mailWorks = true;
  globalThis.fetch = (async (_url: unknown, init: any) => {
    if (!mailWorks) return new Response(JSON.stringify({ message: 'no' }), { status: 500, headers: { 'content-type': 'application/json' } });
    mail.push(JSON.parse(String(init?.body || '{}')));
    return new Response(JSON.stringify({ id: 'm' + mail.length }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as never;
  await kit.wipe();
  await kit.pool.query(`truncate outbound_message_log`);
  await kit.pool.query(`delete from audit_log where action in ('first_class_told_by_message', 'class_families_told')`);
  await turn(true);
});
afterEach(() => { globalThis.fetch = realFetch; APPROVED_WORDS.clear(); for (const line of REAL) APPROVED_WORDS.add(line); });
after(() => kit.pool.end());

/** The school's own switch for the "new time or canceled" message. */
const turn = (on: boolean) => kit.pool.query(`update first_class_settings set messages = $1::jsonb where location_id = 'verona'`, [JSON.stringify({ changed: on })]);
const tasks = async () => (await kit.api('GET', '/v1/first-classes/desk?locationId=verona', undefined, desk)).json.tasks.map((row: any) => row.kind);
const post = async (path: string, body: unknown = {}, token = manager) => {
  const res = await kit.api('POST', path, body, token, { env: ON });
  assert.equal(res.status, 200, res.text);
  return res.json;
};
/** A first class three days from now, booked by a family on the website, then canceled by the school. */
async function canceledClass(parent: Record<string, unknown> = {}) {
  const classId = await kit.klass({ hours: 72 });
  const got = await kit.book([{ last: 'Example', classId }], { parent });
  assert.equal(got.status, 200, got.text);
  const bookingId = String((await kit.one(`select id from bookings where session_id = $1`, [classId])).id);
  // The family confirmed, so the only thing left for the desk is what the cancel brings.
  await kit.pool.query(`update bookings set confirmed_at = now(), confirmed_by = 'desk' where id = $1`, [bookingId]);
  assert.deepEqual(await tasks(), []);
  await post(`/v1/schedule/sessions/${classId}/cancel`, { reason: 'Snow' });
  return { classId, bookingId };
}
const booking = (id: string) => kit.one(`select status, cancelled_with_class, call_done_at is not null as called from bookings where id = $1`, [id]);

test('a canceled class leaves a task on Today, and canceling by itself tells nobody', async () => {
  const { bookingId } = await canceledClass();
  assert.deepEqual(await tasks(), ['school_canceled']);
  assert.equal(mail.length, 0, 'canceling sends nothing');
  assert.deepEqual(await booking(bookingId), { status: 'cancelled', cancelled_with_class: 'booked', called: false });
});

test('an email to the canceled class clears the task for the family it reached', async () => {
  const { classId, bookingId } = await canceledClass();
  const told = await post(`/v1/schedule/sessions/${classId}/notify`);
  assert.deepEqual([told.reached, told.notReached], [1, 0]);
  assert.equal(mail.length, 1);
  assert.equal(mail[0].to, 'dana@example.test');
  assert.match(String(mail[0].text), /we had to cancel the class/);
  assert.deepEqual(await tasks(), [], 'the desk is not asked to call a family that was told');
  assert.deepEqual(await booking(bookingId), { status: 'cancelled', cancelled_with_class: 'booked', called: true }, 'the booking is kept as it was, only the call is done');
  // It is on record who pressed it and how the family was told.
  const log = await kit.one(`select actor_email, location_id, detail from audit_log where action = 'first_class_told_by_message' and entity_id = $1`, [bookingId]);
  assert.deepEqual([log.actor_email, log.location_id, log.detail.email, log.detail.text, log.detail.sessionId], ['school_lead@example.test', 'verona', true, false, classId]);
  // Pressing it again sends nothing more and writes nothing more.
  await post(`/v1/schedule/sessions/${classId}/notify`);
  assert.equal(mail.length, 1);
  assert.equal(await kit.count(`audit_log where action = 'first_class_told_by_message'`), 1);
});

test('the task stays when the message did not reach the family', async () => {
  // The school has the "new time or canceled" message turned off: nothing is sent, so nobody was told.
  await turn(false);
  const off = await canceledClass();
  let told = await post(`/v1/schedule/sessions/${off.classId}/notify`);
  assert.deepEqual([told.reached, told.notReached, mail.length], [0, 1, 0]);
  assert.deepEqual(await tasks(), ['school_canceled']);
  assert.equal((await booking(off.bookingId)).called, false);

  // The message is on, and the mail service refuses it.
  await kit.wipe();
  await turn(true);
  mailWorks = false;
  const failed = await canceledClass();
  told = await post(`/v1/schedule/sessions/${failed.classId}/notify`);
  assert.deepEqual([told.reached, told.notReached], [0, 1]);
  assert.deepEqual(await tasks(), ['school_canceled']);
  assert.equal((await booking(failed.bookingId)).called, false);

  // Sending is in test mode (every message goes to the test inbox): the family did not get it.
  await kit.wipe();
  mailWorks = true;
  const redirected = await canceledClass();
  const res = await kit.api('POST', `/v1/schedule/sessions/${redirected.classId}/notify`, {}, manager, { env: { ...ON, OUTBOUND_MODE: 'redirect', OUTBOUND_REDIRECT_EMAIL: 'tests@example.test' } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.reached, 0);
  assert.deepEqual(await tasks(), ['school_canceled']);
  assert.equal(await kit.count(`audit_log where action = 'first_class_told_by_message'`), 0);
});

test('with two families in the class, only the one that was reached leaves the list', async () => {
  const classId = await kit.klass({ hours: 72 });
  assert.equal((await kit.book([{ first: 'Ava', last: 'Example', classId }], { parent: { email: 'dana@example.test', phone: '608-555-0100' } })).status, 200);
  assert.equal((await kit.book([{ first: 'Ben', last: 'Sample', classId }], { parent: { first: 'Robin', last: 'Sample', email: 'robin@example.test', phone: '608-555-0101' } })).status, 200);
  await kit.pool.query(`update bookings set confirmed_at = now(), confirmed_by = 'desk'`);
  // Robin has no email on the lead, and texts are off here, so there is no way to reach that family by message.
  await kit.pool.query(`update leads set email = null where lower(email) = 'robin@example.test'`);
  await post(`/v1/schedule/sessions/${classId}/cancel`, { reason: 'Snow' });
  assert.deepEqual(await tasks(), ['school_canceled', 'school_canceled']);
  const told = await post(`/v1/schedule/sessions/${classId}/notify`);
  assert.deepEqual([told.reached, told.notReached], [1, 1]);
  assert.deepEqual(mail.map(row => row.to), ['dana@example.test']);
  const left = (await kit.api('GET', '/v1/first-classes/desk?locationId=verona', undefined, desk)).json.tasks;
  assert.deepEqual(left.map((row: any) => [row.kind, row.people[0].name]), [['school_canceled', 'Ben Sample']], 'the family that was not reached is still to be called');
});

test('a class that is put back opens a new question for the desk, and a call a person closed stays closed', async () => {
  const { classId, bookingId } = await canceledClass();
  await post(`/v1/schedule/sessions/${classId}/notify`);
  assert.deepEqual(await tasks(), []);
  // The class is back on. The family heard it was off, so the desk has a new thing to tell them, unless that message reaches them too.
  await turn(false);
  await post(`/v1/schedule/sessions/${classId}/restore`, {}, owner);
  const back = await kit.one(`select status, call_done_at is not null as called, confirmed_at is not null as confirmed from bookings where id = $1`, [bookingId]);
  assert.deepEqual(back, { status: 'booked', called: false, confirmed: false });
  assert.deepEqual(await tasks(), ['back_on']);

  // Another family: the desk pressed Done on the call themselves before anybody messaged the class. Telling the
  // class afterwards writes no second mark, and putting the class back does not take the desk's own mark off.
  await kit.wipe();
  await turn(true);
  const mine = await canceledClass();
  const done = await kit.api('POST', `/v1/first-classes/${mine.bookingId}/called`, {}, desk);
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(await tasks(), []);
  const before = await kit.count(`audit_log where action = 'first_class_told_by_message'`);
  await post(`/v1/schedule/sessions/${mine.classId}/notify`);
  assert.equal(await kit.count(`audit_log where action = 'first_class_told_by_message'`), before, 'the call was already done by a person');
  await turn(false);
  await post(`/v1/schedule/sessions/${mine.classId}/restore`, {}, owner);
  assert.equal((await kit.one(`select call_done_at is not null as called from bookings where id = $1`, [mine.bookingId])).called, true);
});

/** Texts on, and every hour of the day but the last minute counts as night, so a text pressed now is held. */
const TEXTS = { ...ON, SMS_DELIVERY_ENABLED: '1', TWILIO_ACCOUNT_SID: 'AC' + '0'.repeat(32), TWILIO_AUTH_TOKEN: 'fake', TWILIO_MESSAGING_SERVICE_SID: 'MG' + '0'.repeat(32) };
const NIGHT = { ...TEXTS, QUIET_HOURS_START: '00:00', QUIET_HOURS_END: '23:59' };
/** The five-minute timer, the next day, when nothing is quiet. */
async function morning() {
  const sent: any[] = [];
  const env = { ...TEXTS, QUIET_HOURS_START: '00:00', QUIET_HOURS_END: '00:00' } as never;
  await runFirstClassMessages(kit.pool, env, new Date(Date.now() + 25 * 3_600_000), {
    ...noticeDepsFor(kit.pool as never, env), smsSender: async (msg: any) => { sent.push(msg); return { providerMessageId: 't' + sent.length }; },
  } as never);
  return sent;
}
/** A canceled class whose family can only be texted, told at night. */
async function toldAtNight() {
  const classId = await kit.klass({ hours: 72 });
  assert.equal((await kit.book([{ last: 'Example', classId }], { texts: true })).status, 200);
  await kit.pool.query(`update bookings set confirmed_at = now(), confirmed_by = 'desk'`);
  await kit.pool.query(`update leads set email = null`);
  const bookingId = String((await kit.one(`select id from bookings where session_id = $1`, [classId])).id);
  await post(`/v1/schedule/sessions/${classId}/cancel`, { reason: 'Snow' });
  const res = await kit.api('POST', `/v1/schedule/sessions/${classId}/notify`, {}, manager, { env: NIGHT });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual([res.json.reached, res.json.notReached], [0, 1], 'nothing has left yet');
  assert.equal(await kit.count(`outbound_message_log where status = 'deferred' and channel = 'sms'`), 1);
  return { classId, bookingId };
}

test('a text held for the night clears the task once it has gone out, and not before', async () => {
  const { classId, bookingId } = await toldAtNight();
  assert.deepEqual(await tasks(), ['school_canceled'], 'while it waits, nobody has been told');
  const sent = await morning();
  assert.equal(sent.length, 1);
  assert.deepEqual(await tasks(), []);
  assert.deepEqual(await booking(bookingId), { status: 'cancelled', cancelled_with_class: 'booked', called: true });
  const log = await kit.one(`select actor_email, location_id, detail from audit_log where action = 'first_class_told_by_message' and entity_id = $1`, [bookingId]);
  assert.deepEqual([log.actor_email, log.location_id, log.detail.text, log.detail.held, log.detail.sessionId], [null, 'verona', true, true, classId]);
  // The next pass of the timer writes nothing more.
  await morning();
  assert.equal(await kit.count(`audit_log where action = 'first_class_told_by_message'`), 1);
  assert.equal(await kit.count(`audit_log where action = 'class_families_told'`), 1);

  // They were told it was off, so putting it back is something to tell them, as after a message sent at once.
  await turn(false);
  await post(`/v1/schedule/sessions/${classId}/restore`, {}, owner);
  assert.deepEqual(await tasks(), ['back_on']);
});

test('a held text that did not reach the family clears nothing', async () => {
  const { bookingId } = await toldAtNight();
  const set = async (change: string) => { await kit.pool.query(`update outbound_message_log set ${change}`); await morning(); };
  // Still waiting, dropped as out of date, and a test copy that went to the test phone and not to the family.
  for (const change of [`status = 'deferred', not_before = now() + interval '9 days'`, `status = 'dropped', payload = null`, `status = 'sent', original_masked = '***0100'`,
    // A text of an earlier canceling of the same class is not this one.
    `original_masked = null, created_at = now() - interval '2 days'`]) {
    await set(change);
    assert.deepEqual(await tasks(), ['school_canceled'], change);
    assert.equal((await booking(bookingId)).called, false, change);
  }
  // The same row as a real text of this canceling does clear it, so the four above were refused for what they are.
  await set(`created_at = now()`);
  assert.deepEqual(await tasks(), []);
});
