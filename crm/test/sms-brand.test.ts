/**
 * Per-brand Twilio Messaging Service on the outbound SMS path.
 * Mocked fetch only. Placeholders are not real SIDs, tokens, or member numbers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliverOutbound, type OutboundEnv } from '../src/outbound.ts';
import { memoryOutboundLog } from '../src/outbound-log.ts';
import { sendMemberNotice } from '../src/member-notices.ts';
import { sendSms } from '../src/sms-send.ts';
import { twilioSender } from '../src/sms-twilio.ts';
import { CrmError } from '../src/errors.ts';

const ACCOUNT = 'AC_test_account_sid_not_real';
const TOKEN = 'tw_authtoken_fake_test_value';
const LVLUP = 'MG_lvlup_brand_test';
const NINJA = 'MG_goninja_brand_test';
const SHARED = 'MG_shared_sender_test';
const ALLOWED = '+15555550100';
const OTHER = '+15555550199';

type Recorded = { url: string; init: RequestInit | undefined };

function harness() {
  const calls: Recorded[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response('{"sid":"SM_brand_test"}', { status: 201, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return {
    calls,
    smsSender: twilioSender({ accountSid: ACCOUNT, authToken: TOKEN, fetch: fetchImpl }),
  };
}

function formOf(call: Recorded | undefined): URLSearchParams {
  return new URLSearchParams(String(call?.init?.body || ''));
}

function baseEnv(extra: OutboundEnv = {}): OutboundEnv {
  return {
    SMS_DELIVERY_ENABLED: '1',
    EMAIL_DELIVERY_ENABLED: '0',
    AUTOMATION_DELIVERY_ENABLED: '0',
    OUTBOUND_MODE: 'live',
    CRM_PARKED: '0',
    OUTBOUND_ALLOWED_RECIPIENTS: ALLOWED,
    QUIET_HOURS_START: '00:00',
    QUIET_HOURS_END: '00:00',
    TWILIO_MESSAGING_SERVICE_LVLUP: LVLUP,
    TWILIO_MESSAGING_SERVICE_GONINJA: NINJA,
    ...extra,
  };
}

async function sendAt(locationId: string, extra: OutboundEnv = {}, to = ALLOWED) {
  const h = harness();
  const log = memoryOutboundLog();
  const result = await deliverOutbound(baseEnv(extra), {
    kind: 'booking_confirmation',
    channel: 'sms',
    locationId,
    to,
    idempotencyKey: `brand-${locationId}-${to}`,
    fields: { className: 'Kids', whenLabel: 'Tue 4:30 PM' },
    now: new Date('2026-06-15T18:00:00.000Z'),
  }, { smsSender: h.smsSender, log });
  return { result, calls: h.calls, log };
}

test('a LVLUP school posts the LVLUP Messaging Service and not From', async () => {
  for (const school of ['waunakee', 'eastmad', 'verona', 'deforest']) {
    const { result, calls } = await sendAt(school, { TWILIO_MESSAGING_SERVICE_SID: SHARED });
    assert.equal(result.status, 'sent', school);
    assert.equal(calls.length, 1, school);
    assert.match(calls[0].url, /\/Messages\.json$/);
    assert.equal(calls[0].init?.method, 'POST');
    const form = formOf(calls[0]);
    assert.equal(form.get('MessagingServiceSid'), LVLUP, school);
    assert.equal(form.get('To'), ALLOWED);
    assert.equal(form.has('From'), false, school);
    assert.equal(String(calls[0].init?.body).includes(TOKEN), false);
  }
});

test('a Go Ninja school posts the Go Ninja Messaging Service', async () => {
  for (const school of ['goninjaW', 'goninjaV']) {
    const { result, calls } = await sendAt(school, { TWILIO_MESSAGING_SERVICE_SID: SHARED });
    assert.equal(result.status, 'sent', school);
    assert.equal(calls.length, 1, school);
    const form = formOf(calls[0]);
    assert.equal(form.get('MessagingServiceSid'), NINJA, school);
    assert.equal(form.has('From'), false, school);
  }
});

test('an unset brand var falls back to the shared Messaging Service', async () => {
  const lvlup = await sendAt('verona', {
    TWILIO_MESSAGING_SERVICE_LVLUP: '',
    TWILIO_MESSAGING_SERVICE_GONINJA: '',
    TWILIO_MESSAGING_SERVICE_SID: SHARED,
  });
  assert.equal(lvlup.result.status, 'sent');
  assert.equal(formOf(lvlup.calls[0]).get('MessagingServiceSid'), SHARED);
  assert.equal(formOf(lvlup.calls[0]).has('From'), false);

  const ninja = await sendAt('goninjaW', {
    TWILIO_MESSAGING_SERVICE_LVLUP: '   ',
    TWILIO_MESSAGING_SERVICE_GONINJA: '',
    TWILIO_MESSAGING_SERVICE_SID: SHARED,
  });
  assert.equal(ninja.result.status, 'sent');
  assert.equal(formOf(ninja.calls[0]).get('MessagingServiceSid'), SHARED);
});

test('neither a brand service nor the shared service sends, and the reason is logged', async () => {
  const h = harness();
  const log = memoryOutboundLog();
  const result = await deliverOutbound(baseEnv({
    TWILIO_MESSAGING_SERVICE_LVLUP: '',
    TWILIO_MESSAGING_SERVICE_GONINJA: '',
    TWILIO_MESSAGING_SERVICE_SID: '',
    TWILIO_FROM_LVLUP: ALLOWED,
  } as OutboundEnv), {
    kind: 'receipt',
    channel: 'sms',
    locationId: 'eastmad',
    to: ALLOWED,
    idempotencyKey: 'no-sender',
    fields: { amountCents: 2500, on: '2026-12-09', invoiceNumber: 'inv-9' },
    now: new Date('2026-06-15T18:00:00.000Z'),
  }, { smsSender: h.smsSender, log });
  assert.equal(result.status, 'failed');
  assert.equal(result.sent, false);
  assert.equal(result.reason, 'sms_sender_unset');
  assert.equal(h.calls.length, 0);
  assert.equal(log.rows[0]?.status, 'failed');
  assert.equal(log.rows[0]?.reason, 'sms_sender_unset');
});

test('redirect mode still uses the original school Messaging Service', async () => {
  const h = harness();
  const log = memoryOutboundLog();
  const result = await deliverOutbound(baseEnv({
    OUTBOUND_MODE: 'redirect',
    OUTBOUND_ALLOWED_RECIPIENTS: ALLOWED,
    OUTBOUND_REDIRECT_PHONE: ALLOWED,
  }), {
    kind: 'class_reminder',
    channel: 'sms',
    locationId: 'goninjaV',
    to: OTHER,
    idempotencyKey: 'redir-brand',
    fields: { className: 'Kids', whenLabel: 'Tue 4:30 PM', memberName: 'Ada' },
    now: new Date('2026-06-15T18:00:00.000Z'),
  }, { smsSender: h.smsSender, log });
  assert.equal(result.status, 'sent');
  assert.equal(h.calls.length, 1);
  const form = formOf(h.calls[0]);
  assert.equal(form.get('To'), ALLOWED);
  assert.equal(form.get('MessagingServiceSid'), NINJA);
  assert.equal(form.has('From'), false);
  assert.match(String(form.get('Body')), /^\[TEST for \*\*\*-0199\] /);
  assert.equal(log.rows.find(row => row.idempotencyKey === 'redir-brand')?.originalMasked, '***-0199');
});

test('delivery guards deny before any Twilio request', async () => {
  const off = await sendAt('waunakee', { SMS_DELIVERY_ENABLED: '0' });
  assert.equal(off.result.status, 'disabled');
  assert.equal(off.result.reason, 'delivery_off');
  assert.equal(off.calls.length, 0);

  const empty = await sendAt('deforest', { OUTBOUND_MODE: 'test', OUTBOUND_ALLOWED_RECIPIENTS: '' });
  assert.equal(empty.result.status, 'dropped');
  assert.equal(empty.result.reason, 'allowlist');
  assert.equal(empty.calls.length, 0);

  const testDrop = await sendAt('eastmad', { OUTBOUND_MODE: 'test', OUTBOUND_ALLOWED_RECIPIENTS: ALLOWED }, OTHER);
  assert.equal(testDrop.result.status, 'dropped');
  assert.equal(testDrop.result.reason, 'allowlist');
  assert.equal(testDrop.calls.length, 0);

  const h = harness();
  const journey = await sendMemberNotice(baseEnv({ AUTOMATION_DELIVERY_ENABLED: '0', SMS_DELIVERY_ENABLED: '1' }), {
    template: 'class_reminder',
    channel: 'sms',
    locationId: 'waunakee',
    to: ALLOWED,
    entityId: 'journey-1',
    occurrence: '1',
    requiresAutomation: true,
    fields: { className: 'Kids', whenLabel: 'Tue 4:30 PM', memberName: 'Ada' },
    now: new Date('2026-06-15T18:00:00.000Z'),
  }, { smsSender: h.smsSender });
  assert.equal(journey.status, 'dry_run');
  assert.equal(journey.reason, 'automation_off');
  assert.equal(h.calls.length, 0);

  await assert.rejects(
    () => sendSms(
      { AUTOMATION_DELIVERY_ENABLED: '0', OUTBOUND_MODE: 'live' },
      { to: ALLOWED, body: 'Hello', kind: 'transactional', messagingServiceSid: LVLUP },
      { sender: h.smsSender },
    ),
    (err: unknown) => err instanceof CrmError && err.code === 'sms_delivery_disabled',
  );
  assert.equal(h.calls.length, 0);
});
