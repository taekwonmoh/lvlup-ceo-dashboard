/**
 * Provider-agnostic SMS sender + Twilio adapter. DB-free and network-free:
 * a mocked fetch, injected sender, no real credentials.
 *
 * Proves: the gate stays shut by default (no network); the Twilio adapter builds
 * the right request (per-account endpoint, Basic auth WITHOUT exposing the token,
 * form body with MessagingServiceSid preferred over From) and parses `sid`; a Twilio
 * error maps to a CrmError with no token/number leak; consent is enforced at the
 * choke point (marketing opt-out is refused even when enabled; a hard suppression
 * blocks transactional too); a non-E.164 recipient is rejected.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sendSms,
  smsFromFor,
  isValidE164,
  smsDeliveryEnabled,
  type SmsMessage,
  type SmsSendRequest,
} from '../src/sms-send.ts';
import { sendViaTwilio, twilioSender, twilioEndpoint, TWILIO_API_BASE } from '../src/sms-twilio.ts';
import { CrmError } from '../src/errors.ts';

type Recorded = { url: string; init: RequestInit | undefined };

/** A fetch stand-in that records every call and replies with a fixed body. */
function mockFetch(body: string, status = 201) {
  const calls: Recorded[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

/** A sender stand-in that records the message and returns a fixed id. */
function recordingSender() {
  const calls: SmsMessage[] = [];
  const sender = async (msg: SmsMessage) => {
    calls.push(msg);
    return { providerMessageId: 'SM_test_123' };
  };
  return { sender, calls };
}

// Deliberately NOT a real-shaped Twilio SID (no AC+32-hex / MG+32-hex) so secret
// scanners don't flag these fixtures. Any string works — the adapter just forwards it.
const ACCOUNT_SID = 'AC_test_account_sid_not_real';
const AUTH_TOKEN = 'tw_authtoken_fake_test_value';
const MSG_SERVICE_SID = 'MG_test_messaging_service_sid';
const FROM_NUMBER = '+16085550100';

const MARKETING: SmsSendRequest = {
  kind: 'marketing',
  to: '+16085551234',
  body: 'Come back and train — reply STOP to opt out.',
  marketingOptIn: true,
};

const TRANSACTIONAL: SmsSendRequest = {
  kind: 'transactional',
  to: '+16085551234',
  body: 'Your payment was received. Thank you!',
};

const ON = { AUTOMATION_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live' };

// ---------------------------------------------------------------------------
// sendSms — the gate
// ---------------------------------------------------------------------------

test('gate OFF by default: sendSms refuses and never calls the sender', async () => {
  const { sender, calls } = recordingSender();
  await assert.rejects(
    sendSms(undefined, TRANSACTIONAL, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'sms_delivery_disabled' && err.status === 403,
  );
  // Flag present but not '1' is still off.
  await assert.rejects(
    sendSms({ AUTOMATION_DELIVERY_ENABLED: '0' }, TRANSACTIONAL, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'sms_delivery_disabled',
  );
  assert.equal(calls.length, 0);
});

test('smsDeliveryEnabled is strict about the flag value', () => {
  assert.equal(smsDeliveryEnabled(undefined), false);
  assert.equal(smsDeliveryEnabled({}), false);
  assert.equal(smsDeliveryEnabled({ AUTOMATION_DELIVERY_ENABLED: '0' }), false);
  assert.equal(smsDeliveryEnabled({ AUTOMATION_DELIVERY_ENABLED: 'true' }), false);
  assert.equal(smsDeliveryEnabled({ AUTOMATION_DELIVERY_ENABLED: '1' }), true);
});

// ---------------------------------------------------------------------------
// sendSms — recipient / shape validation
// ---------------------------------------------------------------------------

test('a non-E.164 or empty recipient is refused, sender untouched', async () => {
  const { sender, calls } = recordingSender();
  for (const bad of ['', '   ', '6085551234', '(608) 555-1234', '+1 608 555 1234', '+0123', 'not-a-number', '+1234']) {
    await assert.rejects(
      sendSms(ON, { ...TRANSACTIONAL, to: bad }, { sender }),
      (err: unknown) => err instanceof CrmError && err.code === 'bad_recipient',
    );
  }
  assert.equal(calls.length, 0);
});

test('a body-less message is refused', async () => {
  const { sender } = recordingSender();
  await assert.rejects(
    sendSms(ON, { ...TRANSACTIONAL, body: '   ' }, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'sms_body_required',
  );
});

test('isValidE164 accepts plausible numbers and rejects junk', () => {
  assert.equal(isValidE164('+16085551234'), true);
  assert.equal(isValidE164(' +16085551234 '), true);
  assert.equal(isValidE164('+441234567890'), true);
  assert.equal(isValidE164('6085551234'), false);
  assert.equal(isValidE164('+1 608 555 1234'), false);
  assert.equal(isValidE164('+0123456789'), false);
  assert.equal(isValidE164(''), false);
  assert.equal(isValidE164(null), false);
});

// ---------------------------------------------------------------------------
// sendSms — consent
// ---------------------------------------------------------------------------

test('marketing to an opted-out recipient is refused even when enabled, no send', async () => {
  const { sender, calls } = recordingSender();
  await assert.rejects(
    sendSms(ON, { ...MARKETING, marketingOptIn: false }, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'marketing_opt_out' && err.status === 403,
  );
  // Missing opt-in is also refused.
  await assert.rejects(
    sendSms(ON, { ...MARKETING, marketingOptIn: undefined }, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'marketing_opt_out',
  );
  assert.equal(calls.length, 0);
});

test('marketing to an opted-in recipient is delivered to the sender', async () => {
  const { sender, calls } = recordingSender();
  const result = await sendSms(ON, MARKETING, { sender });
  assert.equal(result.sent, true);
  assert.equal(result.kind, 'marketing');
  assert.equal(result.providerMessageId, 'SM_test_123');
  assert.equal(calls.length, 1);
});

test('transactional is allowed without an opt-in', async () => {
  const { sender, calls } = recordingSender();
  const result = await sendSms(ON, TRANSACTIONAL, { sender });
  assert.equal(result.sent, true);
  assert.equal(result.kind, 'transactional');
  assert.equal(calls.length, 1);
  // Only the channel fields cross to the sender — not kind/consent. No explicit
  // `from` was set, so the message carries just to + body.
  assert.deepEqual(Object.keys(calls[0]).sort(), ['body', 'to']);
});

test('an explicit from on the request crosses to the sender', async () => {
  const { sender, calls } = recordingSender();
  await sendSms(ON, { ...TRANSACTIONAL, from: FROM_NUMBER }, { sender });
  assert.equal(calls[0].from, FROM_NUMBER);
  assert.deepEqual(Object.keys(calls[0]).sort(), ['body', 'from', 'to']);
});

test('a hard suppression blocks EVERY kind, transactional included', async () => {
  const { sender, calls } = recordingSender();
  await assert.rejects(
    sendSms(ON, { ...TRANSACTIONAL, hardSuppressed: true }, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'recipient_suppressed',
  );
  await assert.rejects(
    sendSms(ON, { ...MARKETING, hardSuppressed: true }, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'recipient_suppressed',
  );
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// smsFromFor
// ---------------------------------------------------------------------------

test('smsFromFor resolves per-brand with an empty fallback', () => {
  const env = { TWILIO_FROM_LVLUP: '+16085550001', TWILIO_FROM_GONINJA: '+16085550002' };
  assert.equal(smsFromFor(env, 'lvlup'), '+16085550001');
  assert.equal(smsFromFor(env, 'goninja'), '+16085550002');
  assert.equal(smsFromFor(env, null), '');
  assert.equal(smsFromFor({}, 'lvlup'), '');
  assert.equal(smsFromFor(undefined, 'lvlup'), '');
});

// ---------------------------------------------------------------------------
// sendViaTwilio — the adapter
// ---------------------------------------------------------------------------

test('twilioEndpoint embeds the account sid under the Messages path', () => {
  assert.equal(
    twilioEndpoint(ACCOUNT_SID),
    `${TWILIO_API_BASE}/Accounts/${ACCOUNT_SID}/Messages.json`,
  );
  assert.equal(
    twilioEndpoint(ACCOUNT_SID),
    `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Messages.json`,
  );
});

test('sendViaTwilio POSTs the right request, prefers the messaging service, and parses sid', async () => {
  const { fetchImpl, calls } = mockFetch('{"sid":"SM000111","status":"queued"}');
  const msg: SmsMessage = { to: '+16085551234', body: 'Hello there' };
  const result = await sendViaTwilio(msg, {
    accountSid: ACCOUNT_SID,
    authToken: AUTH_TOKEN,
    messagingServiceSid: MSG_SERVICE_SID,
    // A from-number is ALSO configured, but the messaging service must win.
    from: FROM_NUMBER,
    fetch: fetchImpl,
  });
  assert.equal(result.providerMessageId, 'SM000111');

  // Exactly one call, to the per-account Twilio endpoint.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, twilioEndpoint(ACCOUNT_SID));
  assert.equal(calls[0].url, `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Messages.json`);
  assert.equal(calls[0].init?.method, 'POST');

  // Basic auth header: shape is right, the token is NOT in plaintext, and it decodes
  // to AccountSid:AuthToken.
  const headers = calls[0].init?.headers as Record<string, string>;
  assert.equal(headers['content-type'], 'application/x-www-form-urlencoded');
  assert.match(headers.authorization, /^Basic [A-Za-z0-9+/=]+$/);
  assert.equal(headers.authorization.includes(AUTH_TOKEN), false);
  const decoded = Buffer.from(headers.authorization.replace(/^Basic /, ''), 'base64').toString('utf8');
  assert.equal(decoded, `${ACCOUNT_SID}:${AUTH_TOKEN}`);

  // Form body: MessagingServiceSid preferred, From omitted; token not in the body.
  const sent = new URLSearchParams(String(calls[0].init?.body));
  assert.equal(sent.get('To'), '+16085551234');
  assert.equal(sent.get('Body'), 'Hello there');
  assert.equal(sent.get('MessagingServiceSid'), MSG_SERVICE_SID);
  assert.equal(sent.has('From'), false);
  assert.equal(String(calls[0].init?.body).includes(AUTH_TOKEN), false);
});

test('sendViaTwilio falls back to From when no messaging service is configured', async () => {
  const { fetchImpl, calls } = mockFetch('{"sid":"SM1"}');
  await sendViaTwilio(
    { to: '+16085551234', body: 'yo' },
    { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, from: FROM_NUMBER, fetch: fetchImpl },
  );
  const sent = new URLSearchParams(String(calls[0].init?.body));
  assert.equal(sent.get('From'), FROM_NUMBER);
  assert.equal(sent.has('MessagingServiceSid'), false);
});

test('missing credentials are refused before any fetch', async () => {
  const { fetchImpl, calls } = mockFetch('{"sid":"x"}');
  await assert.rejects(
    sendViaTwilio({ to: '+16085551234', body: 'hi' }, { accountSid: '', authToken: AUTH_TOKEN, from: FROM_NUMBER, fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'sms_credentials_missing',
  );
  await assert.rejects(
    sendViaTwilio({ to: '+16085551234', body: 'hi' }, { accountSid: ACCOUNT_SID, authToken: '', from: FROM_NUMBER, fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'sms_credentials_missing',
  );
  assert.equal(calls.length, 0);
});

test('a missing sending identity is refused before any fetch', async () => {
  const { fetchImpl, calls } = mockFetch('{"sid":"x"}');
  await assert.rejects(
    sendViaTwilio({ to: '+16085551234', body: 'hi' }, { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'sms_sender_identity_missing',
  );
  assert.equal(calls.length, 0);
});

test('a non-2xx Twilio response maps to a CrmError with no token or number leak', async () => {
  const errorBody = JSON.stringify({
    code: 21211,
    // Twilio echoes the recipient — it must NOT reach our error.
    message: "The 'To' number +16085551234 is not a valid phone number.",
    status: 400,
    more_info: 'https://www.twilio.com/docs/errors/21211',
  });
  const { fetchImpl } = mockFetch(errorBody, 400);
  await assert.rejects(
    sendViaTwilio(
      { to: '+16085551234', body: 'hi' },
      { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, messagingServiceSid: MSG_SERVICE_SID, fetch: fetchImpl },
    ),
    (err: unknown) => {
      assert.ok(err instanceof CrmError);
      assert.equal(err.code, 'sms_provider_error');
      assert.equal(err.status, 502);
      // Keep only the numeric provider code + HTTP status.
      assert.equal(err.details?.providerCode, 21211);
      assert.equal(err.details?.providerStatus, 400);
      // No token, no recipient number, no raw provider message anywhere in the error.
      const blob = JSON.stringify(err.details) + ' ' + err.message;
      assert.equal(blob.includes(AUTH_TOKEN), false);
      assert.equal(blob.includes('+16085551234'), false);
      assert.equal(blob.toLowerCase().includes('not a valid'), false);
      return true;
    },
  );
});

test('a 2xx response with no sid is a bad_response error', async () => {
  const { fetchImpl } = mockFetch('{"status":"queued"}');
  await assert.rejects(
    sendViaTwilio({ to: '+16085551234', body: 'hi' }, { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, from: FROM_NUMBER, fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'sms_provider_bad_response',
  );
});

test('a transport failure maps to sms_provider_unreachable', async () => {
  const fetchImpl = (async () => { throw new Error('network down'); }) as unknown as typeof fetch;
  await assert.rejects(
    sendViaTwilio({ to: '+16085551234', body: 'hi' }, { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, from: FROM_NUMBER, fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'sms_provider_unreachable',
  );
});

// ---------------------------------------------------------------------------
// End-to-end: sendSms delegating to the Twilio sender
// ---------------------------------------------------------------------------

test('sendSms with the gate ON delegates to twilioSender and returns the sid', async () => {
  const { fetchImpl, calls } = mockFetch('{"sid":"SM_end_to_end"}');
  const sender = twilioSender({ accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, messagingServiceSid: MSG_SERVICE_SID, fetch: fetchImpl });
  const result = await sendSms(ON, TRANSACTIONAL, { sender });
  assert.equal(result.sent, true);
  assert.equal(result.providerMessageId, 'SM_end_to_end');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, twilioEndpoint(ACCOUNT_SID));
});

test('sendSms with the gate OFF never reaches the Twilio adapter (no fetch)', async () => {
  const { fetchImpl, calls } = mockFetch('{"sid":"nope"}');
  const sender = twilioSender({ accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, messagingServiceSid: MSG_SERVICE_SID, fetch: fetchImpl });
  await assert.rejects(
    sendSms({ AUTOMATION_DELIVERY_ENABLED: '0' }, TRANSACTIONAL, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'sms_delivery_disabled',
  );
  assert.equal(calls.length, 0);
});
