/**
 * Outbound email and SMS. No network, no database, no real contact.
 * Flags default off. Test and parked copies deliver only to the allowlist
 * and log a drop for everyone else.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliverOutbound, flushDeferred, inQuietHours, quietUntil, type OutboundEnv } from '../src/outbound.ts';
import { memoryOutboundLog } from '../src/outbound-log.ts';
import { paymentFailedPlan, renderOutbound } from '../src/outbound-templates.ts';
import { SCHOOL_SENDERS, emailFromForSchool, emailReplyToForSchool, smsIdentityForSchool } from '../src/school-senders.ts';
import { handleOutbound } from '../src/outbound-routes.ts';
import { healthBody } from '../worker/src/app.ts';
import type { Actor } from '../src/auth.ts';
import type { EmailMessage } from '../src/email-send.ts';
import type { SmsMessage } from '../src/sms-send.ts';

const root = dirname(fileURLToPath(import.meta.url));

const MIKE = 'mike@example.test';
const OTHER = 'cam@example.test';
const MIKE_SMS = '+15555550100';
const OTHER_SMS = '+15555550199';

function senders() {
  const emails: EmailMessage[] = [];
  const texts: SmsMessage[] = [];
  return {
    emails,
    texts,
    emailSender: async (msg: EmailMessage) => {
      emails.push(msg);
      return { providerMessageId: 're_test_1' };
    },
    smsSender: async (msg: SmsMessage) => {
      texts.push(msg);
      return { providerMessageId: 'SM_test_1' };
    },
  };
}

function env(extra: OutboundEnv = {}): OutboundEnv {
  return {
    EMAIL_DELIVERY_ENABLED: '0',
    SMS_DELIVERY_ENABLED: '0',
    OUTBOUND_MODE: 'test',
    CRM_PARKED_ALLOWLIST: `${MIKE},${MIKE_SMS}`,
    OUTBOUND_ALLOWED_RECIPIENTS: `${MIKE},${MIKE_SMS}`,
    BILLING_DECLINE_RETRY_DELAY: '3d',
    ...extra,
  };
}

const staff: Actor = {
  role: 'staff',
  email: MIKE,
  locationIds: ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'],
  familyIds: [],
  memberId: null,
  canFinance: true,
  exp: 4_000_000_000,
};

test('delivery flags default off and do not call a provider', async () => {
  const s = senders();
  const log = memoryOutboundLog();
  const result = await deliverOutbound(env(), {
    kind: 'receipt',
    channel: 'email',
    locationId: 'waunakee',
    to: MIKE,
    idempotencyKey: 'r1',
    fields: { amountCents: 6000, on: '2026-12-09', invoiceNumber: 'inv-1' },
  }, { ...s, log });
  assert.equal(result.status, 'disabled');
  assert.equal(result.sent, false);
  assert.equal(s.emails.length, 0);
  assert.equal(log.rows[0].reason, 'delivery_off');
  assert.equal(log.rows[0].status, 'disabled');
});

test('test mode delivers to the allowlist and drops everyone else with a log row', async () => {
  const s = senders();
  const log = memoryOutboundLog();
  const on = env({ EMAIL_DELIVERY_ENABLED: '1' });
  const dropped = await deliverOutbound(on, {
    kind: 'receipt',
    channel: 'email',
    locationId: 'verona',
    to: OTHER,
    idempotencyKey: 'drop-1',
    fields: { amountCents: 1000, on: '2026-12-09', invoiceNumber: 'inv-2' },
  }, { ...s, log });
  assert.equal(dropped.status, 'dropped');
  assert.equal(dropped.reason, 'allowlist');
  assert.equal(s.emails.length, 0);
  assert.equal(log.rows.find(row => row.idempotencyKey === 'drop-1')?.status, 'dropped');

  const sent = await deliverOutbound(on, {
    kind: 'receipt',
    channel: 'email',
    locationId: 'verona',
    to: MIKE,
    idempotencyKey: 'send-1',
    fields: { amountCents: 1000, on: '2026-12-09', invoiceNumber: 'inv-2' },
  }, { ...s, log });
  assert.equal(sent.status, 'sent');
  assert.equal(sent.providerMessageId, 're_test_1');
  assert.equal(s.emails.length, 1);
  assert.match(String(s.emails[0].from), /LVLUP Verona/);
  assert.match(String(s.emails[0].text), /\$10\.00/);
});

test('parked mode keeps the allowlist even when outbound mode is live', async () => {
  const s = senders();
  const log = memoryOutboundLog();
  const parked = env({
    EMAIL_DELIVERY_ENABLED: '1',
    OUTBOUND_MODE: 'live',
    CRM_PARKED: '1',
  });
  const dropped = await deliverOutbound(parked, {
    kind: 'booking_confirmation',
    channel: 'email',
    locationId: 'eastmad',
    to: OTHER,
    idempotencyKey: 'park-1',
    fields: { className: 'Kids', whenLabel: 'Tue 4:30 PM' },
  }, { ...s, log });
  assert.equal(dropped.status, 'dropped');
  assert.equal(s.emails.length, 0);
});

test('live mode sends past the allowlist', async () => {
  const s = senders();
  const sent = await deliverOutbound(env({ EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', CRM_PARKED: '0' }), {
    kind: 'trial_confirmation',
    channel: 'email',
    locationId: 'goninjaW',
    to: OTHER,
    idempotencyKey: 'live-1',
    fields: { className: 'Trial', whenLabel: 'Sat 10:00 AM' },
  }, s);
  assert.equal(sent.sent, true);
  assert.match(String(s.emails[0].from), /Go Ninja Waunakee/);
  assert.match(String(s.emails[0].subject), /trial/i);
});

test('a per-member opt-out blocks member mail and still allows a staff code', async () => {
  const s = senders();
  const log = memoryOutboundLog();
  const on = env({ EMAIL_DELIVERY_ENABLED: '1' });
  const blocked = await deliverOutbound(on, {
    kind: 'receipt',
    channel: 'email',
    locationId: 'waunakee',
    to: MIKE,
    idempotencyKey: 'opt-1',
    optedOut: true,
    fields: { amountCents: 100, on: '2026-12-09', invoiceNumber: 'inv-3' },
  }, { ...s, log });
  assert.equal(blocked.status, 'suppressed');
  assert.equal(s.emails.length, 0);

  const code = await deliverOutbound(on, {
    kind: 'staff_2fa',
    channel: 'email',
    locationId: 'waunakee',
    to: MIKE,
    idempotencyKey: 'code-1',
    optedOut: true,
    fields: { code: 'AB12CD' },
  }, { ...s, log });
  assert.equal(code.sent, true);
  assert.match(String(s.emails[0].text), /AB12CD/);
  assert.equal(log.rows.find(row => row.kind === 'staff_2fa')?.preview, 'Staff sign-in code.');
  assert.equal(JSON.stringify(log.rows).includes('AB12CD'), false);
});

test('the suppression store is consulted and a lookup failure does not send', async () => {
  const s = senders();
  const on = env({ SMS_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live' });
  const blocked = await deliverOutbound(on, {
    kind: 'booking_confirmation',
    channel: 'sms',
    locationId: 'deforest',
    to: OTHER_SMS,
    idempotencyKey: 'stop-1',
    fields: { className: 'Adults', whenLabel: 'Wed 6:00 PM' },
    now: new Date('2026-12-09T15:00:00.000Z'),
  }, { ...s, checkSuppressed: async () => true });
  assert.equal(blocked.status, 'suppressed');
  assert.equal(s.texts.length, 0);

  const failed = await deliverOutbound(on, {
    kind: 'booking_confirmation',
    channel: 'sms',
    locationId: 'deforest',
    to: OTHER_SMS,
    idempotencyKey: 'stop-2',
    fields: { className: 'Adults', whenLabel: 'Wed 6:00 PM' },
    now: new Date('2026-12-09T15:00:00.000Z'),
  }, { ...s, checkSuppressed: async () => { throw new Error('db down'); } });
  assert.equal(failed.reason, 'suppression_lookup');
  assert.equal(s.texts.length, 0);
});

test('member SMS during quiet hours is deferred and flushed after 08:00 Chicago', async () => {
  const night = new Date('2026-12-09T03:30:00.000Z');
  const morning = new Date('2026-12-09T14:00:00.000Z');
  assert.equal(inQuietHours(night), true);
  assert.equal(inQuietHours(new Date('2026-12-09T02:59:00.000Z')), false);
  assert.equal(inQuietHours(new Date('2026-12-09T13:59:00.000Z')), true);
  assert.equal(inQuietHours(morning), false);
  assert.equal(quietUntil(night).toISOString(), '2026-12-09T14:00:00.000Z');

  const s = senders();
  const log = memoryOutboundLog();
  const on = env({ SMS_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', TWILIO_MESSAGING_SERVICE_SID: 'MG_shared_test' });
  const deferred = await deliverOutbound(on, {
    kind: 'booking_confirmation',
    channel: 'sms',
    locationId: 'waunakee',
    to: OTHER_SMS,
    idempotencyKey: 'quiet-1',
    fields: { className: 'Kids', whenLabel: 'Thu 5:00 PM' },
    now: night,
  }, { ...s, log });
  assert.equal(deferred.status, 'deferred');
  assert.equal(deferred.reason, 'quiet_hours');
  assert.equal(s.texts.length, 0);

  const email = await deliverOutbound(env({ EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live' }), {
    kind: 'booking_confirmation',
    channel: 'email',
    locationId: 'waunakee',
    to: OTHER,
    idempotencyKey: 'quiet-email',
    fields: { className: 'Kids', whenLabel: 'Thu 5:00 PM' },
    now: night,
  }, s);
  assert.equal(email.sent, true);

  const early = await flushDeferred(on, { ...s, log }, night);
  assert.equal(early.flushed, 0);
  assert.equal(s.texts.length, 0);

  const later = await flushDeferred(on, { ...s, log }, morning);
  assert.equal(later.flushed, 1);
  assert.equal(s.texts.length, 1);
  assert.match(String(s.texts[0].body), /Kids/);
});

test('only a staff text with an owner’s after-hours mark skips the quiet-hours wait, and nothing else does', async () => {
  const night = new Date('2026-12-09T03:30:00.000Z');
  const day = new Date('2026-12-09T18:00:00.000Z');
  const on = env({ SMS_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', TWILIO_MESSAGING_SERVICE_SID: 'MG_shared_test' });
  const s = senders();
  const log = memoryOutboundLog();
  const staffText = (key: string, extra: object = {}, at = night, e = on, deps: object = {}) => deliverOutbound(e, {
    kind: 'broadcast', channel: 'sms', locationId: 'waunakee', to: OTHER_SMS, idempotencyKey: key, fields: {},
    renderedOverride: { subject: '', text: 'See you at 5.', textBody: 'See you at 5.' }, recordText: true, recordNote: { by: MIKE }, now: at, ...extra,
  }, { ...s, log, ...deps });

  // The same text with no mark waits, as every staff text does.
  assert.deepEqual([(await staffText('late-0')).status, s.texts.length], ['deferred', 0]);
  // A reminder, a receipt or an automation cannot carry the mark: it still waits for morning.
  const reminder = await deliverOutbound(on, {
    kind: 'booking_confirmation', channel: 'sms', locationId: 'waunakee', to: OTHER_SMS, idempotencyKey: 'late-auto',
    fields: { className: 'Kids', whenLabel: 'Thu 5:00 PM' }, afterHoursBy: MIKE, now: night,
  }, { ...s, log });
  assert.deepEqual([reminder.status, reminder.reason, s.texts.length], ['deferred', 'quiet_hours', 0]);
  assert.equal((await staffText('late-blank', { afterHoursBy: '  ' })).status, 'deferred');

  // With the mark it goes now, and the log row says who chose that.
  const sent = await staffText('late-1', { afterHoursBy: MIKE });
  assert.deepEqual([sent.status, sent.notBefore, s.texts.length], ['sent', null, 1]);
  const row = log.rows.find(entry => entry.idempotencyKey === 'late-1')!;
  assert.deepEqual([row.status, row.payload?.to, row.payload?.by, row.payload?.afterHours], ['sent', OTHER_SMS, MIKE, MIKE]);
  // It did not change the next message: one request, not a setting.
  assert.equal((await staffText('late-2')).status, 'deferred');
  // In the daytime the mark means nothing and is not written.
  await staffText('day-1', { afterHoursBy: MIKE }, day);
  assert.equal(log.rows.find(entry => entry.idempotencyKey === 'day-1')!.payload?.afterHours, undefined);

  // Every other check still runs first: delivery off, test mode, and an opt-out.
  const before = s.texts.length;
  assert.equal((await staffText('late-off', { afterHoursBy: MIKE }, night, env({ SMS_DELIVERY_ENABLED: '0', OUTBOUND_MODE: 'live', TWILIO_MESSAGING_SERVICE_SID: 'MG_shared_test' }))).status, 'disabled');
  assert.equal((await staffText('late-test', { afterHoursBy: MIKE }, night, env({ SMS_DELIVERY_ENABLED: '1', TWILIO_MESSAGING_SERVICE_SID: 'MG_shared_test' }))).status, 'dropped');
  assert.equal((await staffText('late-stop', { afterHoursBy: MIKE }, night, on, { checkSuppressed: async () => true })).status, 'suppressed');
  assert.equal((await staffText('late-stop-2', { afterHoursBy: MIKE, optedOut: true })).status, 'suppressed');
  assert.equal(s.texts.length, before);

  // What was put off overnight still goes in the morning, and the text sent at night is not sent again.
  const flushed = await flushDeferred(on, { ...s, log }, new Date('2026-12-09T14:00:00.000Z'));
  assert.equal(flushed.flushed, 4);
  assert.equal(s.texts.filter(text => text.body === 'See you at 5.').length, 2 + 3);
});

test('a staff code is not held for quiet hours', async () => {
  const s = senders();
  const sent = await deliverOutbound(env({ SMS_DELIVERY_ENABLED: '1', TWILIO_MESSAGING_SERVICE_SID: 'MG_shared_test' }), {
    kind: 'staff_2fa',
    channel: 'sms',
    locationId: 'eastmad',
    to: MIKE_SMS,
    idempotencyKey: 'code-sms',
    fields: { code: 'ZZ99YY' },
    now: new Date('2026-12-09T03:30:00.000Z'),
  }, s);
  assert.equal(sent.sent, true);
  assert.match(String(s.texts[0].body), /ZZ99YY/);
});

test('the failed-payment notice names the one retry 3 days after the decline', () => {
  const plan = paymentFailedPlan({ BILLING_DECLINE_RETRY_DELAY: '3d' }, '2026-12-01', 0);
  assert.equal(plan.exhausted, false);
  assert.equal(plan.retryOn, '2026-12-04');
  const first = renderOutbound('payment_failed', {
    schoolName: 'LVLUP Waunakee',
    amountCents: 15900,
    invoiceNumber: 'inv-9',
    retryOn: plan.retryOn,
    delayDays: plan.delayDays,
    exhausted: false,
  });
  assert.match(first.text, /try again once, 3 days after the decline on 2026-12-04/i);
  assert.match(first.textBody, /try again once on 2026-12-04/i);
  const done = paymentFailedPlan({ BILLING_DECLINE_RETRY_DELAY: '3d' }, '2026-12-01', 1);
  assert.equal(done.exhausted, true);
  const second = renderOutbound('payment_failed', {
    schoolName: 'LVLUP Waunakee',
    amountCents: 15900,
    invoiceNumber: 'inv-9',
    exhausted: true,
  });
  assert.match(second.text, /one automatic retry/i);
  assert.equal(/try again once/i.test(second.text), false);
});

test('templates and the migration contain no phone-number copy', () => {
  for (const kind of ['receipt', 'payment_failed', 'booking_confirmation', 'trial_confirmation', 'staff_2fa', 'registration_moved'] as const) {
    const rendered = renderOutbound(kind, {
      schoolName: 'LVLUP DeForest',
      amountCents: 500,
      on: '2026-12-09',
      invoiceNumber: 'inv',
      retryOn: '2026-12-12',
      delayDays: 3,
      className: 'Sparring',
      whenLabel: 'Fri 7:00 PM',
      code: 'Q1W2E3',
    });
    const blob = `${rendered.subject}\n${rendered.text}\n${rendered.textBody}`;
    const callScheme = new RegExp(['t', 'e', 'l'].join('') + ':', 'i');
    const textScheme = new RegExp(['s', 'm', 's'].join('') + ':', 'i');
    assert.equal(callScheme.test(blob), false);
    assert.equal(textScheme.test(blob), false);
  }
  const sql = readFileSync(join(root, '../migrations/122_outbound_message_log.sql'), 'utf8');
  assert.match(sql, /enable row level security/i);
  assert.match(sql, /outbound_message_log/);
  assert.match(sql, /waunakee@mail\.lvlupma\.com/);
  assert.match(sql, /goninjaV/);
  assert.match(sql, /'te' \|\| 'l:'/);
  assert.match(sql, /'sm' \|\| 's:'/);
  assert.equal(/\+1\d{10}/.test(sql), false);
  assert.match(sql, /xxyndswrierztzdbjvrd/);
  assert.match(sql, /do not apply/i);
});

test('each school has its own from identity and an env override', () => {
  assert.equal(SCHOOL_SENDERS.length, 6);
  assert.deepEqual(SCHOOL_SENDERS.map(school => school.id), [
    'waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV',
  ]);
  assert.equal(emailFromForSchool({}, 'eastmad'), 'LVLUP East Madison <eastmad@mail.lvlupma.com>');
  // One shared address: a Go Ninja family still sees Go Ninja as the sender.
  for (const shared of ['LVLUP Martial Arts <hello@example.test>', 'hello@example.test']) {
    assert.equal(emailFromForSchool({ RESEND_FROM: shared }, 'goninjaW'), 'Go Ninja Waunakee <hello@example.test>');
    assert.equal(emailFromForSchool({ RESEND_FROM: shared }, 'waunakee'), shared);
  }
  assert.equal(
    emailFromForSchool({ RESEND_FROM_GONINJAV: 'Go Ninja Verona <verona@mail.goninjama.com>' }, 'goninjaV'),
    'Go Ninja Verona <verona@mail.goninjama.com>',
  );
  const sms = smsIdentityForSchool({
    TWILIO_MESSAGING_SERVICE_SID_WAUNAKEE: 'MG_waunakee_test',
    TWILIO_MESSAGING_SERVICE_SID: 'MG_shared_test',
  }, 'waunakee');
  assert.equal(sms.messagingServiceSid, 'MG_waunakee_test');
  assert.equal(sms.from, '');
  const fallback = smsIdentityForSchool({ TWILIO_MESSAGING_SERVICE_SID_GONINJA: 'MG_goninja_test' }, 'goninjaW');
  assert.equal(fallback.messagingServiceSid, 'MG_goninja_test');
});

test('each school From is RESEND_FROM_<SCHOOL> and reply-to falls back to that From', () => {
  const schools: Array<[string, string]> = [
    ['waunakee', 'WAUNAKEE'],
    ['eastmad', 'EASTMAD'],
    ['verona', 'VERONA'],
    ['deforest', 'DEFOREST'],
    ['goninjaW', 'GONINJAW'],
    ['goninjaV', 'GONINJAV'],
  ];
  for (const [id, key] of schools) {
    const from = `${key} <${id}@example.test>`;
    const reply = `replies-${id}@example.test`;
    const env = {
      [`RESEND_FROM_${key}`]: from,
      [`RESEND_REPLY_TO_${key}`]: reply,
      RESEND_FROM_LVLUP: 'Brand <brand@example.test>',
      RESEND_FROM_GONINJA: 'Brand <ninja@example.test>',
    };
    assert.equal(emailFromForSchool(env, id), from, id);
    assert.equal(emailReplyToForSchool(env, id), reply, id);
    assert.equal(emailReplyToForSchool({ [`RESEND_FROM_${key}`]: from }, id), from, id);
  }
});

test('SMS stays on the shared brand sender when a school has no number of its own', () => {
  const env = {
    TWILIO_FROM_LVLUP: '+15555550100',
    TWILIO_MESSAGING_SERVICE_SID: 'MG_shared_test',
  };
  const waunakee = smsIdentityForSchool(env, 'waunakee');
  const verona = smsIdentityForSchool(env, 'verona');
  const eastmad = smsIdentityForSchool(env, 'eastmad');
  assert.deepEqual(waunakee, verona);
  assert.deepEqual(verona, eastmad);
  assert.equal(waunakee.from, '+15555550100');
  assert.equal(waunakee.messagingServiceSid, 'MG_shared_test');
});

test('a per-school messaging service is what the SMS sender receives', async () => {
  const s = senders();
  await deliverOutbound(env({
    SMS_DELIVERY_ENABLED: '1',
    OUTBOUND_MODE: 'live',
    TWILIO_MESSAGING_SERVICE_SID_DEFOREST: 'MG_deforest_test',
  } as OutboundEnv), {
    kind: 'receipt',
    channel: 'sms',
    locationId: 'deforest',
    to: OTHER_SMS,
    idempotencyKey: 'sid-1',
    fields: { amountCents: 2000, on: '2026-12-09', invoiceNumber: 'inv-4' },
    now: new Date('2026-12-09T16:00:00.000Z'),
  }, s);
  assert.equal(s.texts[0].messagingServiceSid, 'MG_deforest_test');
  assert.equal(s.texts[0].from, undefined);
});

test('the same key is not sent twice', async () => {
  const s = senders();
  const log = memoryOutboundLog();
  const on = env({ EMAIL_DELIVERY_ENABLED: '1' });
  const req = {
    kind: 'receipt' as const,
    channel: 'email' as const,
    locationId: 'waunakee',
    to: MIKE,
    idempotencyKey: 'once',
    fields: { amountCents: 100, on: '2026-12-09', invoiceNumber: 'inv' },
  };
  assert.equal((await deliverOutbound(on, req, { ...s, log })).status, 'sent');
  assert.equal((await deliverOutbound(on, req, { ...s, log })).status, 'duplicate');
  assert.equal(s.emails.length, 1);
});

test('health and the status route report the flags as off', async () => {
  const health = healthBody({} as never, { configured: false, via: 'none', connected: false });
  assert.equal(health.emailDelivery, '0');
  assert.equal(health.smsDelivery, '0');
  assert.equal(health.outboundMode, 'test');
  assert.equal(health.automationDelivery, '0');

  const status = await handleOutbound({
    method: 'GET',
    parts: ['v1', 'outbound', 'status'],
    actor: staff,
    body: {},
    env: env(),
    pool: { query: async () => ({ rows: [], rowCount: 0 }) },
  });
  const body = status.body as { emailDelivery: string; smsDelivery: string; schools: { id: string; smsReady: boolean }[]; sent: boolean };
  assert.equal(status.status, 200);
  assert.equal(body.emailDelivery, '0');
  assert.equal(body.smsDelivery, '0');
  assert.equal(body.sent, false);
  assert.equal(body.schools.length, 6);
  assert.equal(body.schools.every(school => school.smsReady === false), true);
  assert.equal(new RegExp(['t', 'e', 'l'].join('') + ':', 'i').test(JSON.stringify(body)), false);
  assert.equal(/\+1\d{10}/.test(JSON.stringify(body)), false);
});

test('a staff send with the flag off does not echo a sign-in code', async () => {
  const calls: string[] = [];
  const pool = {
    async query(sql: string) {
      calls.push(sql);
      return { rows: [], rowCount: sql.includes('insert') ? 1 : 0 };
    },
  };
  const res = await handleOutbound({
    method: 'POST',
    parts: ['v1', 'outbound', 'messages'],
    actor: staff,
    body: {
      kind: 'staff_2fa',
      channel: 'email',
      locationId: 'waunakee',
      to: MIKE,
      code: 'AB12CD',
      idempotencyKey: 'route-code',
    },
    env: env(),
    pool,
  });
  assert.equal(res.status, 200);
  const body = res.body as { status: string; sent: boolean };
  assert.equal(body.status, 'disabled');
  assert.equal(body.sent, false);
  assert.equal(JSON.stringify(res.body).includes('AB12CD'), false);
  assert.equal(calls.some(sql => sql.includes('insert into outbound_message_log')), true);
});

test('wrangler keeps every delivery flag off', () => {
  const sandbox = readFileSync(join(root, '../worker/wrangler.jsonc'), 'utf8');
  const prod = readFileSync(join(root, '../worker/wrangler.production.jsonc.example'), 'utf8');
  for (const text of [sandbox, prod]) {
    assert.match(text, /"EMAIL_DELIVERY_ENABLED": "0"/);
    assert.match(text, /"SMS_DELIVERY_ENABLED": "0"/);
    assert.match(text, /"AUTOMATION_DELIVERY_ENABLED": "0"/);
    assert.match(text, /"OUTBOUND_MODE": "test"/);
    assert.match(text, /"TWILIO_MESSAGING_SERVICE_LVLUP": ""/);
    assert.match(text, /"TWILIO_MESSAGING_SERVICE_GONINJA": ""/);
    assert.match(text, /"TWILIO_MESSAGING_SERVICE_SID": ""/);
    assert.equal(/\+1\d{10}/.test(text), false);
  }
});
