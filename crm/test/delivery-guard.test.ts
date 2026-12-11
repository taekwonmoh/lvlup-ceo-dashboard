/**
 * Delivery guard, redirect, wired notices, and view-as-family.
 * No network and no real contact.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CrmError } from '../src/errors.ts';
import { sendEmail } from '../src/email-send.ts';
import { sendSms } from '../src/sms-send.ts';
import { deliverOutbound, outboundIdempotencyKey, type OutboundEnv } from '../src/outbound.ts';
import { memoryOutboundLog } from '../src/outbound-log.ts';
import { sendMemberNotice } from '../src/member-notices.ts';
import { emailFromForSchool, emailReplyToForSchool } from '../src/school-senders.ts';
import { renderOutbound } from '../src/outbound-templates.ts';
import {
  actorViewingAsFamily,
  deliveryAllowed,
  maskRecipient,
  viewAsFamilyDecision,
} from '../src/parked-access.ts';
import type { Actor } from '../src/auth.ts';
import type { EmailMessage } from '../src/email-send.ts';
import type { SmsMessage } from '../src/sms-send.ts';

const FAMILY = '11111111-1111-4111-8111-111111111111';
const INBOX = 'owner@example.test';
const OTHER = 'cam@example.test';
const PHONE = '+15555550100';
const OTHER_PHONE = '+15555550199';

function senders() {
  const emails: EmailMessage[] = [];
  const texts: SmsMessage[] = [];
  return {
    emails,
    texts,
    emailSender: async (msg: EmailMessage) => {
      emails.push(msg);
      return { providerMessageId: 're_guard' };
    },
    smsSender: async (msg: SmsMessage) => {
      texts.push(msg);
      return { providerMessageId: 'SM_guard' };
    },
  };
}

function admin(email = INBOX): Actor {
  return {
    role: 'admin',
    email,
    locationIds: ['waunakee'],
    familyIds: [],
    memberId: null,
    canFinance: true,
    exp: 4_000_000_000,
  };
}

test('deliveryAllowed denies by default when the list is empty', () => {
  assert.equal(deliveryAllowed({ OUTBOUND_MODE: 'test' }, INBOX), false);
  assert.equal(deliveryAllowed({ OUTBOUND_MODE: 'test', OUTBOUND_ALLOWED_RECIPIENTS: ' , ' }, PHONE), false);
  assert.equal(deliveryAllowed(undefined, INBOX), false);
});

test('parked and unparked non-live both require the outbound list, not the admin list', () => {
  const list = `${INBOX}, (555) 555-0100`;
  const parked = { CRM_PARKED: '1', OUTBOUND_MODE: 'live', CRM_PARKED_ALLOWLIST: OTHER, OUTBOUND_ALLOWED_RECIPIENTS: list };
  assert.equal(deliveryAllowed(parked, 'Owner@Example.Test'), true);
  assert.equal(deliveryAllowed(parked, PHONE), true);
  assert.equal(deliveryAllowed(parked, OTHER), false);
  const unparked = { CRM_PARKED: '0', OUTBOUND_MODE: 'test', CRM_PARKED_ALLOWLIST: OTHER, OUTBOUND_ALLOWED_RECIPIENTS: list };
  assert.equal(deliveryAllowed(unparked, INBOX), true);
  assert.equal(deliveryAllowed(unparked, OTHER), false);
  assert.equal(deliveryAllowed({ OUTBOUND_MODE: 'live', CRM_PARKED: '0' }, OTHER), true);
});

test('sendEmail and sendSms refuse a non-live recipient that is not on the outbound list', async () => {
  const s = senders();
  const env = { AUTOMATION_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'test', OUTBOUND_ALLOWED_RECIPIENTS: '' };
  await assert.rejects(
    () => sendEmail(env, { to: OTHER, from: 'desk@example.test', subject: 'Hi', text: 'Body', kind: 'transactional' }, { sender: s.emailSender }),
    (err: unknown) => err instanceof CrmError && err.code === 'parked_recipient',
  );
  await assert.rejects(
    () => sendSms(env, { to: OTHER_PHONE, body: 'Hi', kind: 'transactional' }, { sender: s.smsSender }),
    (err: unknown) => err instanceof CrmError && err.code === 'parked_recipient',
  );
  assert.equal(s.emails.length, 0);
  assert.equal(s.texts.length, 0);
});

test('redirect rewrites the recipient, prefixes the body, and logs the masked original', async () => {
  const s = senders();
  const log = memoryOutboundLog();
  const env: OutboundEnv = {
    EMAIL_DELIVERY_ENABLED: '1',
    SMS_DELIVERY_ENABLED: '1',
    OUTBOUND_MODE: 'redirect',
    OUTBOUND_ALLOWED_RECIPIENTS: `${INBOX}, ${PHONE}`,
    OUTBOUND_REDIRECT_EMAIL: INBOX,
    OUTBOUND_REDIRECT_PHONE: PHONE,
    TWILIO_MESSAGING_SERVICE_LVLUP: 'MG_lvlup_test',
    QUIET_HOURS_START: '00:00',
    QUIET_HOURS_END: '00:00',
  };
  const email = await deliverOutbound(env, {
    kind: 'booking_confirmation',
    channel: 'email',
    locationId: 'waunakee',
    to: 'jordan@gmail.com',
    idempotencyKey: 'redir-mail',
    fields: { className: 'Kids', whenLabel: 'Tue 4:30 PM', memberName: 'Ada', guardianName: 'Jordan', planName: 'Monthly' },
  }, { ...s, log });
  assert.equal(email.status, 'sent');
  assert.equal(s.emails[0].to, INBOX);
  assert.match(s.emails[0].subject, /^\[TEST for j\*\*\*@g\*\*\*\.com\] /);
  assert.match(String(s.emails[0].text), /Member: Ada/);
  assert.match(String(s.emails[0].text), /Guardian: Jordan/);
  assert.match(String(s.emails[0].text), /Plan: Monthly/);
  assert.equal(log.rows.find(row => row.idempotencyKey === 'redir-mail')?.originalMasked, 'j***@g***.com');

  const text = await deliverOutbound(env, {
    kind: 'class_reminder',
    channel: 'sms',
    locationId: 'waunakee',
    to: OTHER_PHONE,
    idempotencyKey: 'redir-sms',
    fields: { className: 'Kids', whenLabel: 'Tue 4:30 PM', memberName: 'Ada' },
    now: new Date('2026-06-15T18:00:00Z'),
  }, { ...s, log });
  assert.equal(text.status, 'sent');
  assert.equal(s.texts[0].to, PHONE);
  assert.match(s.texts[0].body, /^\[TEST for \*\*\*-0199\] /);
  assert.equal(maskRecipient(OTHER_PHONE), '***-0199');
});

test('a missing redirect target drops and does not block a later send of the same key', async () => {
  const s = senders();
  const log = memoryOutboundLog();
  const env: OutboundEnv = {
    EMAIL_DELIVERY_ENABLED: '1',
    OUTBOUND_MODE: 'redirect',
    OUTBOUND_ALLOWED_RECIPIENTS: INBOX,
  };
  const key = outboundIdempotencyKey('receipt', 'inv-1', '1');
  const dropped = await deliverOutbound(env, {
    kind: 'receipt',
    channel: 'email',
    locationId: 'verona',
    to: OTHER,
    idempotencyKey: key,
    fields: { amountCents: 1000, on: '2026-12-09', invoiceNumber: 'inv-1' },
  }, { ...s, log });
  assert.equal(dropped.status, 'dropped');
  assert.equal(dropped.reason, 'redirect_missing');
  assert.equal(s.emails.length, 0);
  const sent = await deliverOutbound({ ...env, OUTBOUND_MODE: 'live', CRM_PARKED: '0' }, {
    kind: 'receipt',
    channel: 'email',
    locationId: 'verona',
    to: OTHER,
    idempotencyKey: key,
    fields: { amountCents: 1000, on: '2026-12-09', invoiceNumber: 'inv-1' },
  }, { ...s, log });
  assert.equal(sent.status, 'sent');
  assert.equal(s.emails.length, 1);
  assert.doesNotMatch(String(s.emails[0].subject), /^\[TEST/);
});

test('non-live mode prefixes [TEST] even when the recipient is allowlisted', async () => {
  const s = senders();
  const sent = await sendEmail({
    AUTOMATION_DELIVERY_ENABLED: '1',
    OUTBOUND_MODE: 'test',
    OUTBOUND_ALLOWED_RECIPIENTS: INBOX,
  }, {
    to: INBOX,
    from: 'desk@example.test',
    subject: 'Hello',
    text: 'Body',
    kind: 'transactional',
  }, { sender: s.emailSender });
  assert.equal(sent.sent, true);
  assert.equal(s.emails[0].subject, '[TEST] Hello');
  assert.equal(s.emails[0].text, '[TEST] Body');
});

test('each wired notice is a dry run while its flag is off and sends when the flag is on', async () => {
  const s = senders();
  const cases = [
    { template: 'automation' as const, requiresAutomation: true },
    { template: 'receipt' as const, requiresAutomation: false },
    { template: 'payment_failed' as const, requiresAutomation: false },
    { template: 'dunning_notice' as const, requiresAutomation: false },
    { template: 'booking_confirmation' as const, requiresAutomation: false },
    { template: 'class_reminder' as const, requiresAutomation: true },
    { template: 'trial_confirmation' as const, requiresAutomation: false },
    { template: 'camp_confirmation' as const, requiresAutomation: false },
    { template: 'party_confirmation' as const, requiresAutomation: false },
    { template: 'broadcast' as const, requiresAutomation: true },
  ];
  for (const item of cases) {
    const off = await sendMemberNotice({ OUTBOUND_MODE: 'live' }, {
      template: item.template,
      channel: 'email',
      locationId: 'waunakee',
      to: OTHER,
      entityId: item.template,
      occurrence: '1',
      requiresAutomation: item.requiresAutomation,
      fields: { memberName: 'Ada', guardianName: 'Jordan', planName: 'Monthly', className: 'Kids', whenLabel: 'Tue' },
    }, s);
    assert.equal(off.status, 'dry_run', item.template);
    assert.equal(off.sent, false);
  }
  assert.equal(s.emails.length, 0);

  for (const item of cases) {
    const on = await sendMemberNotice({
      OUTBOUND_MODE: 'live',
      EMAIL_DELIVERY_ENABLED: '1',
      AUTOMATION_DELIVERY_ENABLED: '1',
    }, {
      template: item.template,
      channel: 'email',
      locationId: 'eastmad',
      to: OTHER,
      entityId: item.template,
      occurrence: '1',
      requiresAutomation: item.requiresAutomation,
      fields: { memberName: 'Ada', guardianName: 'Jordan', planName: 'Monthly', className: 'Kids', whenLabel: 'Tue 4pm', detail: 'Hello families' },
    }, s);
    assert.equal(on.status, 'sent', item.template);
  }
  assert.equal(s.emails.length, cases.length);
  const rendered = renderOutbound('class_reminder', { schoolName: 'LVLUP East Madison', memberName: 'Ada', className: 'Kids', whenLabel: 'Tue 4pm' });
  assert.match(rendered.text, /Member: Ada/);
  assert.match(rendered.text, /Kids/);
});

test('wired senders use the school From and reply-to for that location', async () => {
  const s = senders();
  const schools: Array<[string, string]> = [
    ['waunakee', 'WAUNAKEE'],
    ['eastmad', 'EASTMAD'],
    ['verona', 'VERONA'],
    ['deforest', 'DEFOREST'],
    ['goninjaW', 'GONINJAW'],
    ['goninjaV', 'GONINJAV'],
  ];
  const env: Record<string, string> = {
    OUTBOUND_MODE: 'live',
    EMAIL_DELIVERY_ENABLED: '1',
    AUTOMATION_DELIVERY_ENABLED: '1',
  };
  for (const [id, key] of schools) {
    env[`RESEND_FROM_${key}`] = `${key} <${id}@example.test>`;
  }
  env.RESEND_REPLY_TO_VERONA = 'desk-verona@example.test';
  const cases: Array<[string, string, boolean]> = [
    ['automation', 'waunakee', true],
    ['receipt', 'eastmad', false],
    ['payment_failed', 'verona', false],
    ['dunning_notice', 'deforest', false],
    ['booking_confirmation', 'goninjaW', false],
    ['class_reminder', 'goninjaV', true],
    ['trial_confirmation', 'verona', false],
    ['camp_confirmation', 'goninjaW', false],
    ['party_confirmation', 'goninjaV', false],
    ['broadcast', 'eastmad', true],
  ];
  for (const [template, locationId, requiresAutomation] of cases) {
    const notice = await sendMemberNotice(env, {
      template: template as 'receipt',
      channel: 'email',
      locationId,
      to: OTHER,
      entityId: `${template}-${locationId}`,
      occurrence: 'school',
      requiresAutomation,
      fields: { memberName: 'Ada', className: 'Kids', detail: 'Hello' },
    }, { emailSender: s.emailSender });
    assert.equal(notice.status, 'sent', template);
  }
  assert.equal(s.emails.length, cases.length);
  for (let i = 0; i < cases.length; i++) {
    const locationId = cases[i][1];
    assert.equal(s.emails[i].from, emailFromForSchool(env, locationId), cases[i][0]);
    assert.equal(s.emails[i].replyTo, emailReplyToForSchool(env, locationId), cases[i][0]);
  }
  const verona = s.emails.find(msg => msg.from.includes('VERONA'));
  assert.equal(verona?.replyTo, 'desk-verona@example.test');
  const east = s.emails.find(msg => msg.from.includes('EASTMAD'));
  assert.equal(east?.replyTo, east?.from);
});

test('view-as-family applies only for an allowlisted admin while parked', () => {
  const parked = { CRM_PARKED: '1', CRM_PARKED_ALLOWLIST: INBOX };
  assert.equal(viewAsFamilyDecision(parked, admin(), FAMILY).apply, true);
  assert.equal(viewAsFamilyDecision(parked, { ...admin(), role: 'staff' }, FAMILY).apply, true);
  assert.equal(viewAsFamilyDecision({ CRM_PARKED: '0', CRM_PARKED_ALLOWLIST: INBOX }, admin(), FAMILY).apply, false);
  assert.equal(viewAsFamilyDecision(parked, admin('other@example.test'), FAMILY).apply, false);
  assert.equal(viewAsFamilyDecision(parked, { ...admin(), role: 'guardian' }, FAMILY).apply, false);
  assert.equal(viewAsFamilyDecision(parked, admin(), '').apply, false);
  const bad = viewAsFamilyDecision(parked, admin(), 'not-a-uuid');
  assert.equal('error' in bad && bad.error, 'bad_family');
  const viewing = actorViewingAsFamily(admin(), FAMILY);
  assert.equal(viewing.role, 'guardian');
  assert.deepEqual(viewing.familyIds, [FAMILY]);
  assert.equal(viewing.canFinance, false);
});
