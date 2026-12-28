/**
 * Family messages against a blank database: what goes out, when, and that nothing goes out
 * twice, to an address that bounced, or from a GET. Invented people. The provider is a stub.
 */
import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { chicagoWhen, dayLabel } from '../src/dates.ts';
import { handleClassReminderScan } from '../src/class-reminders.ts';
import { memberNoticeContact, noticeDepsFor, sendMemberNotice } from '../src/member-notices.ts';
import { DEFERRED_MAX_HOURS, flushDeferred } from '../src/outbound.ts';
import { dbOutboundLog } from '../src/outbound-log.ts';
import { migrate } from '../src/migrate.ts';
import type { Actor } from '../src/auth.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_daily_notices';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [FAMILY, PAYER, OTHER, ANA, BEN, CLASS, GONE] = Array.from({ length: 7 }, (_, i) => uuid(i + 1));
const STARTS = '2026-06-16T22:00:00.000Z';
const admin: Actor = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
const env = {
  EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1', AUTOMATION_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live',
  RESEND_API_KEY: 'test-key', TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_AUTH_TOKEN: 'test-token', TWILIO_MESSAGING_SERVICE_SID: 'MGtest',
};
const realFetch = globalThis.fetch;
let pool: pg.Pool;
let sent: string[] = [];

const reminders = (method: string) => handleClassReminderScan({ method, actor: admin, search: new URLSearchParams({ hoursAhead: '24' }), pool, env });

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  await pool.query(`insert into families (id) values ($1)`, [FAMILY]);
  await pool.query(
    `insert into guardians (id, email, first_name, last_name, phone, created_at) values
       ($1, 'payer@example.test', 'Pat', 'Payer', '6085550101', now()), ($2, 'other@example.test', 'Olive', 'Other', '6085550102', now() - interval '9 days')`,
    [PAYER, OTHER],
  );
  await pool.query(`insert into guardian_families (guardian_id, family_id, role) values ($1, $3, 'payer'), ($2, $3, 'contact')`, [PAYER, OTHER, FAMILY]);
  await pool.query(
    `insert into members (id, family_id, location_id, first_name, last_name) values ($1, $3, 'waunakee', 'Ana', 'Payer'), ($2, $3, 'waunakee', 'Ben', 'Payer')`,
    [ANA, BEN, FAMILY],
  );
});
after(async () => { if (pool) await pool.end(); });
beforeEach(async () => {
  sent = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent.push(String(init?.body || ''));
    return new Response(JSON.stringify({ id: 'p1', sid: 'SM1' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  await pool.query(`delete from outbound_message_log`);
  await pool.query(`delete from message_suppressions`);
  await pool.query(`delete from notification_preferences`);
  await pool.query(`delete from bookings`);
  await pool.query(`delete from class_sessions`);
  await pool.query(`update message_schedule_settings set scheduled_sending = false`);
});
afterEach(() => { globalThis.fetch = realFetch; });

async function classes() {
  const soon = new Date(Date.now() + 5 * 3600_000).toISOString();
  const end = new Date(Date.now() + 6 * 3600_000).toISOString();
  await pool.query(
    `insert into class_sessions (id, location_id, title, starts_at, ends_at, capacity, status) values
       ($1, 'waunakee', 'Kids', $3, $4, 20, 'scheduled'), ($2, 'waunakee', 'Canceled class', $3, $4, 20, 'cancelled')`,
    [CLASS, GONE, soon, end],
  );
  await pool.query(
    `insert into bookings (session_id, kind, member_id, status) values
       ($1, 'member', $3, 'booked'), ($1, 'member', $4, 'cancelled'), ($2, 'member', $3, 'booked')`,
    [CLASS, GONE, ANA, BEN],
  );
}

test('times and days are written for Wisconsin', () => {
  assert.equal(chicagoWhen(STARTS), 'Tue, Jun 16 at 5:00 PM');
  assert.equal(chicagoWhen(new Date('2026-01-16T03:30:00Z')), 'Thu, Jan 15 at 9:30 PM');
  assert.equal(dayLabel('2026-06-15'), 'Mon, Jun 15');
});

test('a notice goes to the paying parent, by name', async () => {
  const contact = await memberNoticeContact(pool, ANA);
  assert.equal(contact?.email, 'payer@example.test');
  assert.equal(contact?.guardianName, 'Pat');
  assert.equal(contact?.memberName, 'Ana');
});

test('looking at class reminders never sends one', async () => {
  await classes();
  await pool.query(`update message_schedule_settings set scheduled_sending = true`);
  const seen = await reminders('GET');
  assert.equal((seen.body as { total: number }).total, 1, 'only the booked student in the class that is on');
  assert.equal(sent.length, 0);
  assert.equal((await pool.query(`select 1 from outbound_message_log`)).rowCount, 0);
});

test('sending reminders is refused until the switch is on', async () => {
  await classes();
  await assert.rejects(() => reminders('POST'), (err: { code?: string }) => err.code === 'reminders_off');
  assert.equal(sent.length, 0);
});

test('with the switch on, each family is reminded once, and never if they said no', async () => {
  await classes();
  await pool.query(`update message_schedule_settings set scheduled_sending = true`);
  await pool.query(`insert into notification_preferences (guardian_id, class_reminders) values ($1, false)`, [PAYER]);
  assert.equal((await reminders('POST')).body && sent.length, 0, 'class reminders turned off by the parent');
  await pool.query(`delete from notification_preferences`);
  await reminders('POST');
  const first = sent.length;
  assert.ok(first >= 1);
  await reminders('POST');
  assert.equal(sent.length, first, 'a second run sends nothing new');
  assert.equal(sent.some(body => body.includes('Canceled class')), false);
});

test('the same notice is not sent twice, and only an address that bounced gets nothing', async () => {
  const notice = (to: string, occurrence: string) => sendMemberNotice(env, {
    template: 'booking_confirmation', channel: 'email', locationId: 'waunakee', to, entityId: ANA, occurrence,
    fields: { memberName: 'Ana', className: 'Kids', whenLabel: chicagoWhen(STARTS) },
  }, noticeDepsFor(pool, env));
  assert.equal((await notice('payer@example.test', 'one')).sent, true);
  assert.equal((await notice('payer@example.test', 'one')).sent, false);
  assert.equal(sent.length, 1);
  await pool.query(`insert into message_suppressions (channel, address, reason) values ('email', 'payer@example.test', 'email_unsubscribe')`);
  assert.equal((await notice('payer@example.test', 'two')).status, 'sent', 'their own booking is not marketing');
  await pool.query(`update message_suppressions set reason = 'bounced'`);
  assert.equal((await notice('payer@example.test', 'three')).status, 'suppressed');
  assert.equal(sent.length, 2);
});

test('texts held overnight go out once, and old ones expire', async () => {
  const log = dbOutboundLog(pool);
  const now = new Date('2026-12-09T15:00:00.000Z');
  const row = (key: string, hoursAgo: number, to: string) => log.insert({
    kind: 'booking_confirmation', channel: 'sms', locationId: 'waunakee', status: 'deferred', reason: 'quiet_hours', providerMessageId: null,
    idempotencyKey: key, memberId: null, notBefore: new Date(now.getTime() - hoursAgo * 3600_000).toISOString(), preview: null,
    payload: { to, body: key, messagingServiceSid: 'MGtest' },
  });
  await row('fresh', 1, '+16085550101');
  await row('stale', DEFERRED_MAX_HOURS + 1, '+16085550101');
  await row('stopped', 1, '+16085550102');
  await pool.query(`insert into message_suppressions (channel, address, reason) values ('sms', '+16085550102', 'manual')`);
  const texts: string[] = [];
  const deps = {
    log,
    smsSender: async (msg: { body: string }) => { texts.push(msg.body); return { providerMessageId: 'SM1' }; },
    checkSuppressed: noticeDepsFor(pool, env).checkSuppressed,
  };
  const [a, b] = await Promise.all([flushDeferred(env, deps as never, now), flushDeferred(env, deps as never, now)]);
  assert.deepEqual(texts, ['fresh']);
  assert.equal(a.flushed + b.flushed, 1);
  assert.equal(a.expired + b.expired, 1);
  const states = (await pool.query(`select idempotency_key as key, status, reason from outbound_message_log order by 1`)).rows;
  assert.deepEqual(states, [
    { key: 'fresh', status: 'sent', reason: null }, { key: 'stale', status: 'dropped', reason: 'expired' }, { key: 'stopped', status: 'suppressed', reason: 'opt_out' },
  ]);
});
