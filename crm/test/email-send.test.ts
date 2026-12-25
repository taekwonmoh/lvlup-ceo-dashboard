/**
 * Provider-agnostic email sender + Resend adapter. DB-free and network-free:
 * a mocked fetch, injected sender, no real key.
 *
 * Proves: the gate stays shut by default (no network); the Resend adapter builds
 * the right request and parses the id; a provider error maps to a CrmError with
 * no key/PII leak; consent is enforced at the choke point (marketing opt-out is
 * refused even when enabled; a hard suppression blocks transactional too); the
 * transactional path is allowed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sendEmail,
  fromAddressFor,
  isValidEmail,
  sendProblem,
  emailDeliveryEnabled,
  type EmailMessage,
  type EmailSendRequest,
  type SendEmailDeps,
} from '../src/email-send.ts';
import { sendViaResend, resendSender, RESEND_ENDPOINT } from '../src/email-resend.ts';
import { CrmError } from '../src/errors.ts';

type Recorded = { url: string; init: RequestInit | undefined };

/** A fetch stand-in that records every call and replies with a fixed body. */
function mockFetch(body: string, status = 200) {
  const calls: Recorded[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

/** A sender stand-in that records the message and returns a fixed id. */
function recordingSender() {
  const calls: EmailMessage[] = [];
  const sender = async (msg: EmailMessage) => {
    calls.push(msg);
    return { providerMessageId: 'msg_test_123' };
  };
  return { sender, calls };
}

const RESEND_KEY = 're_test_abcdefghijklmnop';

const MARKETING: EmailSendRequest = {
  kind: 'marketing',
  to: 'parent@example.com',
  from: 'LVLUP <noreply@mail.lvlupma.com>',
  subject: 'Come back and train',
  html: '<p>We miss you</p>',
  marketingOptIn: true,
};

const TRANSACTIONAL: EmailSendRequest = {
  kind: 'transactional',
  to: 'parent@example.com',
  from: 'LVLUP <noreply@mail.lvlupma.com>',
  subject: 'Your receipt',
  text: 'Thanks for your payment.',
};

// ---------------------------------------------------------------------------
// sendEmail — the gate
// ---------------------------------------------------------------------------

test('gate OFF by default: sendEmail refuses and never calls the sender', async () => {
  const { sender, calls } = recordingSender();
  await assert.rejects(
    sendEmail(undefined, TRANSACTIONAL, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'email_delivery_disabled' && err.status === 403,
  );
  // Flag present but not '1' is still off.
  await assert.rejects(
    sendEmail({ AUTOMATION_DELIVERY_ENABLED: '0' }, TRANSACTIONAL, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'email_delivery_disabled',
  );
  assert.equal(calls.length, 0);
});

test('emailDeliveryEnabled is strict about the flag value', () => {
  assert.equal(emailDeliveryEnabled(undefined), false);
  assert.equal(emailDeliveryEnabled({}), false);
  assert.equal(emailDeliveryEnabled({ AUTOMATION_DELIVERY_ENABLED: '0' }), false);
  assert.equal(emailDeliveryEnabled({ AUTOMATION_DELIVERY_ENABLED: 'true' }), false);
  assert.equal(emailDeliveryEnabled({ AUTOMATION_DELIVERY_ENABLED: '1' }), true);
});

// ---------------------------------------------------------------------------
// sendEmail — recipient / shape validation
// ---------------------------------------------------------------------------

const ON = { AUTOMATION_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live' };

test('an empty or invalid recipient is refused, sender untouched', async () => {
  const { sender, calls } = recordingSender();
  for (const bad of ['', '   ', 'not-an-email', 'a@b', 'a b@example.com']) {
    await assert.rejects(
      sendEmail(ON, { ...TRANSACTIONAL, to: bad }, { sender }),
      (err: unknown) => err instanceof CrmError && err.code === 'bad_recipient',
    );
  }
  assert.equal(calls.length, 0);
});

test('a body-less message is refused', async () => {
  const { sender } = recordingSender();
  await assert.rejects(
    sendEmail(ON, { ...TRANSACTIONAL, text: undefined, html: undefined }, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'email_body_required',
  );
});

test('isValidEmail accepts normal addresses and rejects junk', () => {
  assert.equal(isValidEmail('a@b.com'), true);
  assert.equal(isValidEmail(' a@b.com '), true);
  assert.equal(isValidEmail('a@b'), false);
  assert.equal(isValidEmail(''), false);
  assert.equal(isValidEmail(null), false);
});

// ---------------------------------------------------------------------------
// sendEmail — consent
// ---------------------------------------------------------------------------

test('marketing to an opted-out recipient is refused even when enabled, no send', async () => {
  const { sender, calls } = recordingSender();
  await assert.rejects(
    sendEmail(ON, { ...MARKETING, marketingOptIn: false }, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'marketing_opt_out' && err.status === 403,
  );
  // Missing opt-in is also refused.
  await assert.rejects(
    sendEmail(ON, { ...MARKETING, marketingOptIn: undefined }, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'marketing_opt_out',
  );
  assert.equal(calls.length, 0);
});

test('marketing to an opted-in recipient is delivered to the sender', async () => {
  const { sender, calls } = recordingSender();
  const result = await sendEmail(ON, MARKETING, { sender });
  assert.equal(result.sent, true);
  assert.equal(result.kind, 'marketing');
  assert.equal(result.providerMessageId, 'msg_test_123');
  assert.equal(calls.length, 1);
});

test('transactional is allowed without an opt-in', async () => {
  const { sender, calls } = recordingSender();
  const result = await sendEmail(ON, TRANSACTIONAL, { sender });
  assert.equal(result.sent, true);
  assert.equal(result.kind, 'transactional');
  assert.equal(calls.length, 1);
  // Only the channel fields cross to the sender — not kind/consent.
  assert.deepEqual(Object.keys(calls[0]).sort(), ['from', 'subject', 'text', 'to']);
});

test('a hard suppression blocks EVERY kind, transactional included', async () => {
  const { sender, calls } = recordingSender();
  await assert.rejects(
    sendEmail(ON, { ...TRANSACTIONAL, hardSuppressed: true }, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'recipient_suppressed',
  );
  await assert.rejects(
    sendEmail(ON, { ...MARKETING, hardSuppressed: true }, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'recipient_suppressed',
  );
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// fromAddressFor
// ---------------------------------------------------------------------------

test('fromAddressFor resolves per-brand with a shared default and empty fallback', () => {
  const env = {
    RESEND_FROM: 'default@d.com',
    RESEND_FROM_LVLUP: 'lvlup@d.com',
    RESEND_FROM_GONINJA: 'goninja@d.com',
  };
  assert.equal(fromAddressFor(env, 'lvlup'), 'lvlup@d.com');
  assert.equal(fromAddressFor(env, 'goninja'), 'goninja@d.com');
  assert.equal(fromAddressFor(env, null), 'default@d.com');
  assert.equal(fromAddressFor({ RESEND_FROM: 'x@d.com' }, 'lvlup'), 'x@d.com');
  assert.equal(fromAddressFor({}, 'lvlup'), '');
  assert.equal(fromAddressFor(undefined, 'lvlup'), '');
});

// ---------------------------------------------------------------------------
// sendViaResend — the adapter
// ---------------------------------------------------------------------------

test('sendViaResend POSTs the right request and parses the id', async () => {
  const { fetchImpl, calls } = mockFetch('{"id":"re_msg_000111"}');
  const msg: EmailMessage = {
    to: 'parent@example.com',
    from: 'LVLUP <noreply@mail.lvlupma.com>',
    subject: 'Your receipt',
    html: '<p>Thanks</p>',
    text: 'Thanks',
    replyTo: 'frontdesk@lvlupma.com',
  };
  const result = await sendViaResend(msg, { apiKey: RESEND_KEY, fetch: fetchImpl });
  assert.equal(result.providerMessageId, 're_msg_000111');

  // Exactly one call, to the Resend endpoint.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, RESEND_ENDPOINT);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].init?.method, 'POST');

  // Auth header carries a bearer token; the shape is right and the key is in it
  // (header only — never in the body).
  const headers = calls[0].init?.headers as Record<string, string>;
  assert.equal(headers.authorization, `Bearer ${RESEND_KEY}`);
  assert.equal(headers['content-type'], 'application/json');

  // Body uses Resend's field names, reply_to included; no bearer/key in the body.
  const sent = JSON.parse(String(calls[0].init?.body));
  assert.equal(sent.from, 'LVLUP <noreply@mail.lvlupma.com>');
  assert.equal(sent.to, 'parent@example.com');
  assert.equal(sent.subject, 'Your receipt');
  assert.equal(sent.html, '<p>Thanks</p>');
  assert.equal(sent.text, 'Thanks');
  assert.equal(sent.reply_to, 'frontdesk@lvlupma.com');
  assert.equal(Object.prototype.hasOwnProperty.call(sent, 'replyTo'), false);
  assert.equal(JSON.stringify(sent).includes(RESEND_KEY), false);
});

test('a key goes along in its own header, and "sent before with other words" counts as sent', async () => {
  const msg = { to: 'a@b.com', from: 'c@d.com', subject: 's', text: 't', idempotencyKey: 'receipt:sale-1:email-abc' };
  const { fetchImpl, calls } = mockFetch('{"id":"re_msg_1"}');
  await sendViaResend(msg, { apiKey: RESEND_KEY, fetch: fetchImpl });
  assert.equal((calls[0].init?.headers as Record<string, string>)['idempotency-key'], msg.idempotencyKey);
  assert.equal(String(calls[0].init?.body).includes('receipt:sale-1'), false);
  const answered = (name: string) => (async () => new Response(JSON.stringify({ name, statusCode: 409 }), { status: 409 })) as unknown as typeof fetch;
  assert.deepEqual(await sendViaResend(msg, { apiKey: RESEND_KEY, fetch: answered('invalid_idempotent_request') }), { providerMessageId: 'sent-before' });
  // The first one is still going out, so nobody knows yet.
  await assert.rejects(sendViaResend(msg, { apiKey: RESEND_KEY, fetch: answered('concurrent_idempotent_requests') }), (err: any) => err.code === 'email_provider_error');
});

test('a mail service that never answers is given up on, whether it listens to the signal or not, or stops half way through its answer', async () => {
  const msg = { to: 'a@b.com', from: 'c@d.com', subject: 's', text: 't', idempotencyKey: 'receipt:sale-1:email-abc' };
  let stopped = 0;
  const deaf = (async () => new Promise(() => {})) as unknown as typeof fetch;
  const listens = ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => { stopped += 1; reject(new Error('aborted')); }))) as unknown as typeof fetch;
  const half = (async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) })) as unknown as typeof fetch;
  for (const hangs of [deaf, listens, half]) {
    const began = Date.now();
    const err: any = await resendSender({ apiKey: RESEND_KEY, fetch: hangs, timeoutMs: 20 })(msg).then(() => null, error => error);
    assert.equal(err?.code, 'email_provider_unreachable');
    // It may have gone out, so it is only tried again with the same key.
    assert.equal(sendProblem(err), 'unclear');
    assert.ok(Date.now() - began < 5_000);
  }
  assert.equal(stopped, 1);
});

test('sendViaResend omits optional fields that are not set', async () => {
  const { fetchImpl, calls } = mockFetch('{"id":"re_1"}');
  await sendViaResend(
    { to: 'a@b.com', from: 'c@d.com', subject: 'hi', text: 'yo' },
    { apiKey: RESEND_KEY, fetch: fetchImpl },
  );
  const sent = JSON.parse(String(calls[0].init?.body));
  assert.equal(Object.prototype.hasOwnProperty.call(sent, 'html'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(sent, 'reply_to'), false);
  assert.equal(sent.text, 'yo');
});

test('a missing api key is refused before any fetch', async () => {
  const { fetchImpl, calls } = mockFetch('{"id":"x"}');
  await assert.rejects(
    sendViaResend({ to: 'a@b.com', from: 'c@d.com', subject: 's', text: 't' }, { apiKey: '', fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'email_credentials_missing',
  );
  assert.equal(calls.length, 0);
});

test('a non-2xx Resend response maps to a CrmError with no key or recipient leak', async () => {
  const errorBody = JSON.stringify({
    statusCode: 422,
    name: 'validation_error',
    // The provider message echoes the recipient — it must NOT reach our error.
    message: 'The parent@example.com address is not allowed.',
  });
  const { fetchImpl } = mockFetch(errorBody, 422);
  await assert.rejects(
    sendViaResend(
      { to: 'parent@example.com', from: 'c@d.com', subject: 's', text: 't' },
      { apiKey: RESEND_KEY, fetch: fetchImpl },
    ),
    (err: unknown) => {
      assert.ok(err instanceof CrmError);
      assert.equal(err.code, 'email_provider_error');
      assert.equal(err.status, 502);
      // Keep only the machine code + HTTP status.
      assert.equal(err.details?.providerCode, 'validation_error');
      assert.equal(err.details?.providerStatus, 422);
      // No key, no recipient, no raw provider message anywhere in the error.
      const blob = JSON.stringify(err.details) + ' ' + err.message;
      assert.equal(blob.includes(RESEND_KEY), false);
      assert.equal(blob.includes('parent@example.com'), false);
      assert.equal(blob.toLowerCase().includes('not allowed'), false);
      return true;
    },
  );
});

test('a 2xx response with no id is a bad_response error', async () => {
  const { fetchImpl } = mockFetch('{"ok":true}');
  await assert.rejects(
    sendViaResend({ to: 'a@b.com', from: 'c@d.com', subject: 's', text: 't' }, { apiKey: RESEND_KEY, fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'email_provider_bad_response',
  );
});

test('a transport failure maps to email_provider_unreachable', async () => {
  const fetchImpl = (async () => { throw new Error('network down'); }) as unknown as typeof fetch;
  await assert.rejects(
    sendViaResend({ to: 'a@b.com', from: 'c@d.com', subject: 's', text: 't' }, { apiKey: RESEND_KEY, fetch: fetchImpl }),
    (err: unknown) => err instanceof CrmError && err.code === 'email_provider_unreachable',
  );
});

// ---------------------------------------------------------------------------
// End-to-end: sendEmail delegating to the Resend sender
// ---------------------------------------------------------------------------

test('sendEmail with the gate ON delegates to resendSender and returns the id', async () => {
  const { fetchImpl, calls } = mockFetch('{"id":"re_end_to_end"}');
  const sender = resendSender({ apiKey: RESEND_KEY, fetch: fetchImpl });
  const result = await sendEmail(ON, TRANSACTIONAL, { sender });
  assert.equal(result.sent, true);
  assert.equal(result.providerMessageId, 're_end_to_end');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, RESEND_ENDPOINT);
});

test('sendEmail with the gate OFF never reaches the Resend adapter (no fetch)', async () => {
  const { fetchImpl, calls } = mockFetch('{"id":"nope"}');
  const sender = resendSender({ apiKey: RESEND_KEY, fetch: fetchImpl });
  await assert.rejects(
    sendEmail({ AUTOMATION_DELIVERY_ENABLED: '0' }, TRANSACTIONAL, { sender }),
    (err: unknown) => err instanceof CrmError && err.code === 'email_delivery_disabled',
  );
  assert.equal(calls.length, 0);
});
