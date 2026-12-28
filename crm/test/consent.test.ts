/**
 * Consent loop (com-consent): the unified suppression store, the inbound Twilio
 * STOP/START/HELP webhook, the email one-click unsubscribe, and the senders
 * honoring a suppression on every path. DB-free and network-free: an in-memory
 * query mock stands in for Postgres, injected senders stand in for the providers,
 * and no live credentials are used.
 *
 * Proves:
 *   - suppress/unsuppress/isSuppressed round-trip with address normalization;
 *   - a valid X-Twilio-Signature passes and a tampered body/URL/token fails
 *     (constant-time path); the route is 404 without TWILIO_AUTH_TOKEN;
 *   - STOP suppresses the number and START lifts it; HELP is a no-op; repeated
 *     STOPs are idempotent;
 *   - a valid unsubscribe token suppresses the email and a forged/altered token
 *     does nothing (400); scope `marketing` revokes marketing only;
 *   - `List-Unsubscribe` + `List-Unsubscribe-Post` are present on a marketing
 *     email and absent on a transactional one;
 *   - `isSuppressed` wired into `sendEmail`/`sendSms` refuses BOTH a marketing and
 *     a transactional send.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  isSuppressed,
  suppress,
  unsuppress,
  normalizeSuppressionAddress,
  suppressionCheckFor,
  type Queryable,
} from '../src/message-suppressions.ts';
import {
  verifyTwilioSignature,
  twilioSignatureBase,
  parseFormBody,
  classifyInboundKeyword,
  handleTwilioInbound,
  isTwilioInboundPath,
  EMPTY_TWIML,
} from '../src/sms-inbound.ts';
import {
  unsubscribeToken,
  verifyUnsubscribeToken,
  unsubscribeHeaders,
  handleUnsubscribe,
  isUnsubscribePath,
} from '../src/unsubscribe.ts';
import { sendEmail, type EmailMessage, type EmailSendRequest } from '../src/email-send.ts';
import { sendSms, type SmsMessage, type SmsSendRequest } from '../src/sms-send.ts';
import { CrmError } from '../src/errors.ts';

// --- in-memory suppression store -------------------------------------------

/** A tiny query mock backing message_suppressions + notification_preferences. */
class MockDb implements Queryable {
  suppressions = new Map<string, { reason: string }>(); // key: channel\0address
  newsletters = new Set<string>(); // who said no to newsletters
  marketing = new Map<string, boolean>(); // key: lower(email) -> marketing flag
  guardians = new Map<string, string>(); // lower(email) -> guardian_id
  constructor(guardianEmails: string[] = []) {
    guardianEmails.forEach((e, i) => this.guardians.set(e.toLowerCase(), 'g' + i));
  }
  async query(sql: string, params: unknown[] = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^select 1 from message_suppressions/i.test(s)) {
      const [channel, address] = params as [string, string];
      const has = this.suppressions.has(channel + '\0' + address);
      return { rows: has ? [{ '?column?': 1 }] : [], rowCount: has ? 1 : 0 };
    }
    if (/^insert into message_suppressions/i.test(s)) {
      const [channel, address, reason] = params as [string, string, string];
      this.suppressions.set(channel + '\0' + address, { reason });
      return { rows: [], rowCount: 1 };
    }
    if (/^delete from message_suppressions/i.test(s)) {
      const [channel, address] = params as [string, string];
      const existed = this.suppressions.delete(channel + '\0' + address);
      return { rows: [], rowCount: existed ? 1 : 0 };
    }
    if (/^insert into newsletter_optouts/i.test(s)) {
      this.newsletters.add(String(params[0]));
      return { rows: [], rowCount: 1 };
    }
    if (/insert into notification_preferences/i.test(s)) {
      const [email] = params as [string];
      // Only a matching guardian gets a row (mirrors the `select ... from guardians`).
      if (this.guardians.has(email)) this.marketing.set(email, false);
      return { rows: [], rowCount: this.guardians.has(email) ? 1 : 0 };
    }
    // Incoming messages are filed too. Matching the sender is covered in conversations.test.ts.
    if (/^(with hits as|select location_id from inbound_messages|insert into inbound_messages)/i.test(s)) return { rows: [], rowCount: 0 };
    throw new Error('unexpected SQL: ' + s);
  }
}

// --- suppression store ------------------------------------------------------

test('normalizeSuppressionAddress lowercases email and E.164-coerces sms', () => {
  assert.equal(normalizeSuppressionAddress('email', '  Parent@Example.COM '), 'parent@example.com');
  assert.equal(normalizeSuppressionAddress('email', 'not-an-email'), null);
  assert.equal(normalizeSuppressionAddress('sms', '(608) 555-1234'), '+16085551234');
  assert.equal(normalizeSuppressionAddress('sms', '+16085551234'), '+16085551234');
  assert.equal(normalizeSuppressionAddress('sms', 'abc'), null);
});

test('suppress / isSuppressed / unsuppress round-trip, normalized and idempotent', async () => {
  const db = new MockDb();
  assert.equal(await isSuppressed(db, 'sms', '6085551234'), false);
  assert.equal(await suppress(db, 'sms', '(608) 555-1234', 'sms_stop'), '+16085551234');
  // Matches regardless of input formatting, because both sides normalize.
  assert.equal(await isSuppressed(db, 'sms', '+1 608 555 1234'), true);
  // A repeat STOP is idempotent — still exactly one row.
  await suppress(db, 'sms', '+16085551234', 'sms_stop');
  assert.equal(db.suppressions.size, 1);
  // START lifts it.
  assert.equal(await unsuppress(db, 'sms', '6085551234'), true);
  assert.equal(await isSuppressed(db, 'sms', '+16085551234'), false);
  // A non-normalizable address is never "suppressed" and never throws.
  assert.equal(await isSuppressed(db, 'sms', 'junk'), false);
});

// --- Twilio signature -------------------------------------------------------

const AUTH_TOKEN = 'twilio-sandbox-auth-token-xxxxxxxx';
const INBOUND_URL = 'https://api.example.com/v1/webhooks/twilio-inbound';

/** Sign exactly as Twilio does: base64(HMAC-SHA1(token, url + sorted name+value)). */
function twilioSign(url: string, params: Record<string, string>, token = AUTH_TOKEN): string {
  const names = Object.keys(params).sort();
  let base = url;
  for (const n of names) base += n + params[n];
  return createHmac('sha1', token).update(base, 'utf8').digest('base64');
}

test('twilioSignatureBase concatenates url + alphabetical name+value', () => {
  const base = twilioSignatureBase('https://h/x', { B: '2', a: '1' });
  // Names sorted: 'B' (uppercase) sorts before 'a' in code-point order.
  assert.equal(base, 'https://h/xB2a1');
});

test('a valid Twilio signature passes; a tampered body or URL fails', () => {
  const params = { From: '+16085551234', Body: 'STOP', To: '+18885550000' };
  const sig = twilioSign(INBOUND_URL, params);
  assert.equal(verifyTwilioSignature(INBOUND_URL, params, sig, AUTH_TOKEN), true);
  // Tamper the body → different base → fails.
  assert.equal(verifyTwilioSignature(INBOUND_URL, { ...params, Body: 'START' }, sig, AUTH_TOKEN), false);
  // Tamper the URL → fails.
  assert.equal(verifyTwilioSignature('https://evil/x', params, sig, AUTH_TOKEN), false);
  // Wrong token → fails.
  assert.equal(verifyTwilioSignature(INBOUND_URL, params, sig, 'wrong-token'), false);
  // Missing header / token → false, never throws.
  assert.equal(verifyTwilioSignature(INBOUND_URL, params, null, AUTH_TOKEN), false);
  assert.equal(verifyTwilioSignature(INBOUND_URL, params, sig, ''), false);
});

test('classifyInboundKeyword matches STOP/START/HELP families, case/word-lenient', () => {
  assert.equal(classifyInboundKeyword('STOP'), 'stop');
  assert.equal(classifyInboundKeyword('  stop  '), 'stop');
  assert.equal(classifyInboundKeyword('Stop please'), 'stop');
  assert.equal(classifyInboundKeyword('unsubscribe'), 'stop');
  assert.equal(classifyInboundKeyword('START'), 'start');
  assert.equal(classifyInboundKeyword('yes'), 'start');
  assert.equal(classifyInboundKeyword('HELP'), 'help');
  assert.equal(classifyInboundKeyword('when is my class?'), 'none');
  assert.equal(classifyInboundKeyword(undefined), 'none');
  assert.equal(classifyInboundKeyword('Stop.'), 'stop');
  assert.equal(classifyInboundKeyword('Cancel'), 'stop');
  // Families write to us now. An ordinary sentence must not opt them out or back in.
  for (const text of ['Cancel his class today', 'End of year party?', 'Quit asking, he will be there!', 'Yes we will be there', 'Start time?', 'Stop by at 5?', 'Help him find his belt']) {
    assert.equal(classifyInboundKeyword(text), 'none', text);
  }
});

// --- Twilio inbound handler -------------------------------------------------

const PATH = ['v1', 'webhooks', 'twilio-inbound'];

function form(params: Record<string, string>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) u.set(k, v);
  return u.toString();
}

test('inbound route is 404 without TWILIO_AUTH_TOKEN (disabled)', async () => {
  const db = new MockDb();
  const params = { From: '+16085551234', Body: 'STOP' };
  const res = await handleTwilioInbound({
    method: 'POST', parts: PATH, rawBody: form(params), requestUrl: INBOUND_URL,
    signature: twilioSign(INBOUND_URL, params), env: {}, pool: db,
  });
  assert.equal(res?.status, 404);
  assert.equal(db.suppressions.size, 0);
});

test('a bad signature is 401 before any write', async () => {
  const db = new MockDb();
  const params = { From: '+16085551234', Body: 'STOP' };
  const res = await handleTwilioInbound({
    method: 'POST', parts: PATH, rawBody: form(params), requestUrl: INBOUND_URL,
    signature: 'not-the-real-signature', env: { TWILIO_AUTH_TOKEN: AUTH_TOKEN }, pool: db,
  });
  assert.equal(res?.status, 401);
  assert.equal(db.suppressions.size, 0); // no side effect
});

test('STOP suppresses the sender; a future send is then refused', async () => {
  const db = new MockDb();
  const params = { From: '+16085551234', Body: 'STOP', To: '+18885550000' };
  const res = await handleTwilioInbound({
    method: 'POST', parts: PATH, rawBody: form(params), requestUrl: INBOUND_URL,
    signature: twilioSign(INBOUND_URL, params), env: { TWILIO_AUTH_TOKEN: AUTH_TOKEN }, pool: db,
  });
  assert.equal(res?.status, 200);
  assert.equal(res?.text, EMPTY_TWIML);
  assert.equal(await isSuppressed(db, 'sms', '+16085551234'), true);
});

test('the signing URL can be pinned via TWILIO_INBOUND_WEBHOOK_URL (proxy case)', async () => {
  const db = new MockDb();
  const params = { From: '+16085551234', Body: 'STOP' };
  // Twilio signed the PUBLIC url; the worker observed a different internal one.
  const res = await handleTwilioInbound({
    method: 'POST', parts: PATH, rawBody: form(params), requestUrl: 'http://internal:8787/v1/webhooks/twilio-inbound',
    signature: twilioSign(INBOUND_URL, params),
    env: { TWILIO_AUTH_TOKEN: AUTH_TOKEN, TWILIO_INBOUND_WEBHOOK_URL: INBOUND_URL }, pool: db,
  });
  assert.equal(res?.status, 200);
  assert.equal(await isSuppressed(db, 'sms', '+16085551234'), true);
});

test('START lifts a prior suppression; HELP is a no-op', async () => {
  const db = new MockDb();
  await suppress(db, 'sms', '+16085551234', 'sms_stop');
  const start = { From: '+16085551234', Body: 'START' };
  await handleTwilioInbound({
    method: 'POST', parts: PATH, rawBody: form(start), requestUrl: INBOUND_URL,
    signature: twilioSign(INBOUND_URL, start), env: { TWILIO_AUTH_TOKEN: AUTH_TOKEN }, pool: db,
  });
  assert.equal(await isSuppressed(db, 'sms', '+16085551234'), false);
  // HELP changes nothing.
  await suppress(db, 'sms', '+16085551234', 'sms_stop');
  const help = { From: '+16085551234', Body: 'HELP' };
  await handleTwilioInbound({
    method: 'POST', parts: PATH, rawBody: form(help), requestUrl: INBOUND_URL,
    signature: twilioSign(INBOUND_URL, help), env: { TWILIO_AUTH_TOKEN: AUTH_TOKEN }, pool: db,
  });
  assert.equal(await isSuppressed(db, 'sms', '+16085551234'), true); // still suppressed
});

test('isTwilioInboundPath only matches POST on the exact path', () => {
  assert.equal(isTwilioInboundPath('POST', PATH), true);
  assert.equal(isTwilioInboundPath('GET', PATH), false);
  assert.equal(isTwilioInboundPath('POST', ['v1', 'webhooks', 'authnet']), false);
});

test('parseFormBody decodes urlencoded params', () => {
  const parsed = parseFormBody('From=%2B16085551234&Body=STOP+now');
  assert.equal(parsed.From, '+16085551234');
  assert.equal(parsed.Body, 'STOP now');
});

// --- email unsubscribe ------------------------------------------------------

const SECRET = 'unsub-test-secret';

test('a valid unsubscribe token verifies; a forged/altered one does not', () => {
  const token = unsubscribeToken(SECRET, 'Parent@Example.com', 'all')!;
  const parsed = verifyUnsubscribeToken(SECRET, token);
  assert.deepEqual(parsed, { channel: 'email', address: 'parent@example.com', scope: 'all' });
  // Wrong secret → null.
  assert.equal(verifyUnsubscribeToken('other-secret', token), null);
  // Tampered payload (swap the encoded address) → signature no longer matches.
  const tampered = token.replace(/^[^.]+/, Buffer.from('email\nevil@example.com\nall').toString('base64url'));
  assert.equal(verifyUnsubscribeToken(SECRET, tampered), null);
  // Garbage / empty → null, never throws.
  assert.equal(verifyUnsubscribeToken(SECRET, 'nope'), null);
  assert.equal(verifyUnsubscribeToken(SECRET, ''), null);
});

test('unsubscribeHeaders emits List-Unsubscribe + One-Click when configured', () => {
  const headers = unsubscribeHeaders(
    { CRM_TOKEN_SECRET: SECRET, CRM_PUBLIC_BASE_URL: 'https://api.example.com/', UNSUBSCRIBE_MAILTO: 'unsub@example.com' },
    'parent@example.com',
  );
  assert.match(headers['List-Unsubscribe'], /<mailto:unsub@example\.com\?subject=unsubscribe>/);
  assert.match(headers['List-Unsubscribe'], /<https:\/\/api\.example\.com\/v1\/unsubscribe\?t=/);
  assert.equal(headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  // It stops marketing. A class, an event, or a payment of their own is still told.
  const token = new URL(/<(https:[^>]+)>/.exec(headers['List-Unsubscribe'])![1]).searchParams.get('t');
  assert.equal(verifyUnsubscribeToken(SECRET, token)?.scope, 'marketing');
});

test('unsubscribeHeaders returns nothing without a configured base/mailto', () => {
  assert.deepEqual(unsubscribeHeaders({ CRM_TOKEN_SECRET: SECRET }, 'parent@example.com'), {});
  assert.deepEqual(unsubscribeHeaders(undefined, 'parent@example.com'), {});
});

test('opening the link changes nothing; its button suppresses the email; a bad token is 400', async () => {
  const db = new MockDb();
  const token = unsubscribeToken(SECRET, 'parent@example.com', 'all')!;
  const page = await handleUnsubscribe({
    method: 'GET', parts: ['v1', 'unsubscribe'], token, env: { CRM_TOKEN_SECRET: SECRET }, pool: db,
  });
  assert.match(String(page?.text), /<form method="post"/);
  assert.equal(await isSuppressed(db, 'email', 'parent@example.com'), false);
  const ok = await handleUnsubscribe({
    method: 'POST', parts: ['v1', 'unsubscribe'], token, page: true, env: { CRM_TOKEN_SECRET: SECRET }, pool: db,
  });
  assert.equal(ok?.status, 200);
  assert.match(String(ok?.text), /unsubscribed/i);
  assert.equal(await isSuppressed(db, 'email', 'parent@example.com'), true);
  // A forged token does nothing.
  const bad = await handleUnsubscribe({
    method: 'POST', parts: ['v1', 'unsubscribe'], token: 'forged', env: { CRM_TOKEN_SECRET: SECRET }, pool: db,
  });
  assert.equal(bad?.status, 400);
});

test('unsubscribe scope `marketing` stops newsletters to that address only, not a hard suppression', async () => {
  const db = new MockDb(['parent@example.com']);
  const token = unsubscribeToken(SECRET, 'parent@example.com', 'marketing')!;
  const res = await handleUnsubscribe({
    method: 'POST', parts: ['v1', 'unsubscribe'], token, env: { CRM_TOKEN_SECRET: SECRET }, pool: db,
  });
  assert.equal(res?.status, 200);
  // Not a "no" for the whole record: the other parent on it keeps theirs. Receipts still flow.
  assert.equal(db.marketing.has('parent@example.com'), false);
  assert.equal(db.newsletters.has('parent@example.com'), true);
  assert.equal(await isSuppressed(db, 'email', 'parent@example.com'), false);
});

test('isUnsubscribePath matches GET/POST on /v1/unsubscribe only', () => {
  assert.equal(isUnsubscribePath('GET', ['v1', 'unsubscribe']), true);
  assert.equal(isUnsubscribePath('POST', ['v1', 'unsubscribe']), true);
  assert.equal(isUnsubscribePath('GET', ['v1', 'unsubscribe', 'x']), false);
  assert.equal(isUnsubscribePath('DELETE', ['v1', 'unsubscribe']), false);
});

// --- senders honor the store on every path ----------------------------------

const ENV = { AUTOMATION_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live' };

function recordingEmail() {
  const calls: EmailMessage[] = [];
  return { calls, sender: async (m: EmailMessage) => { calls.push(m); return { providerMessageId: 'e1' }; } };
}
function recordingSms() {
  const calls: SmsMessage[] = [];
  return { calls, sender: async (m: SmsMessage) => { calls.push(m); return { providerMessageId: 's1' }; } };
}

const EMAIL_REQ = (kind: 'marketing' | 'transactional'): EmailSendRequest => ({
  kind, to: 'parent@example.com', from: 'LVLUP <noreply@mail.lvlupma.com>',
  subject: 'Hi', text: 'body', marketingOptIn: true,
});
const SMS_REQ = (kind: 'marketing' | 'transactional'): SmsSendRequest => ({
  kind, to: '+16085551234', body: 'hi', marketingOptIn: true,
});

test('a store suppression refuses BOTH a marketing and a transactional email', async () => {
  const db = new MockDb();
  await suppress(db, 'email', 'parent@example.com', 'email_unsubscribe');
  const check = suppressionCheckFor(db, 'email');
  for (const kind of ['marketing', 'transactional'] as const) {
    const { sender, calls } = recordingEmail();
    await assert.rejects(
      sendEmail(ENV, EMAIL_REQ(kind), { sender, checkSuppressed: check }),
      (e: unknown) => e instanceof CrmError && e.code === 'recipient_suppressed',
    );
    assert.equal(calls.length, 0); // never reached the provider
  }
});

test('a store suppression refuses BOTH a marketing and a transactional SMS', async () => {
  const db = new MockDb();
  await suppress(db, 'sms', '+16085551234', 'sms_stop');
  const check = suppressionCheckFor(db, 'sms');
  for (const kind of ['marketing', 'transactional'] as const) {
    const { sender, calls } = recordingSms();
    await assert.rejects(
      sendSms(ENV, SMS_REQ(kind), { sender, checkSuppressed: check }),
      (e: unknown) => e instanceof CrmError && e.code === 'recipient_suppressed',
    );
    assert.equal(calls.length, 0);
  }
});

test('an un-suppressed recipient sends, and a marketing email carries List-Unsubscribe', async () => {
  const db = new MockDb();
  const check = suppressionCheckFor(db, 'email');
  const { sender, calls } = recordingEmail();
  const res = await sendEmail(
    { ...ENV, CRM_TOKEN_SECRET: SECRET, CRM_PUBLIC_BASE_URL: 'https://api.example.com', UNSUBSCRIBE_MAILTO: 'u@example.com' },
    EMAIL_REQ('marketing'),
    { sender, checkSuppressed: check },
  );
  assert.equal(res.sent, true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].headers?.['List-Unsubscribe'], 'marketing email has List-Unsubscribe');
  assert.equal(calls[0].headers?.['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
});

test('a transactional email does NOT carry List-Unsubscribe headers', async () => {
  const db = new MockDb();
  const { sender, calls } = recordingEmail();
  await sendEmail(
    { ...ENV, CRM_TOKEN_SECRET: SECRET, CRM_PUBLIC_BASE_URL: 'https://api.example.com', UNSUBSCRIBE_MAILTO: 'u@example.com' },
    EMAIL_REQ('transactional'),
    { sender, checkSuppressed: suppressionCheckFor(db, 'email') },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers, undefined);
});
