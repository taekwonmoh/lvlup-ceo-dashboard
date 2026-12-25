/**
 * Transactional messages — receipts, failed-payment notices, waiver requests.
 *
 * DB-free and network-free: injected senders, an in-memory idempotency store, a
 * captured monitoring log. Proves the whole posture:
 *   - gate OFF ⇒ nothing sends (no sender call);
 *   - a `charged` item ⇒ a transactional receipt with the right amount/last4, recorded;
 *   - a `failed` item ⇒ a failed-payment notice;
 *   - a send that throws ⇒ a monitoring event + a `failed` outcome that NEVER throws
 *     into the caller (billing is unaffected);
 *   - a hard-opted-out recipient ⇒ nothing sent, transactional or not;
 *   - idempotency ⇒ no duplicate receipt for the same key;
 *   - the waiver request renders the link.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sendReceipt,
  sendPaymentFailed,
  sendWaiverRequest,
  notifyChargeRun,
  failedPaymentFromDunning,
  formatMoney,
  brandName,
  type TransactionalDeps,
  type TransactionalStore,
  type Recipient,
  type SentRecord,
} from '../src/transactional.ts';
import { CrmError } from '../src/errors.ts';
import type { EmailMessage } from '../src/email-send.ts';
import type { SmsMessage } from '../src/sms-send.ts';
import type { ChargeRunItem } from '../src/recurring-billing.ts';
import type { DunningRecord } from '../src/dunning-run.ts';

const ON = {
  AUTOMATION_DELIVERY_ENABLED: '1',
  EMAIL_DELIVERY_ENABLED: '1',
  SMS_DELIVERY_ENABLED: '1',
  OUTBOUND_MODE: 'live',
  QUIET_HOURS_START: '00:00',
  QUIET_HOURS_END: '00:00',
  RESEND_FROM_LVLUP: 'LVLUP <noreply@mail.lvlupma.com>',
  RESEND_FROM_GONINJA: 'Go Ninja <noreply@mail.goninja.com>',
  TWILIO_FROM_LVLUP: '+16085550000',
  TWILIO_FROM_GONINJA: '+16085559999',
  TWILIO_MESSAGING_SERVICE_LVLUP: 'MG_lvlup_test',
  TWILIO_MESSAGING_SERVICE_GONINJA: 'MG_goninja_test',
};
const OFF = { AUTOMATION_DELIVERY_ENABLED: '0', RESEND_FROM_LVLUP: 'LVLUP <noreply@mail.lvlupma.com>' };

const PAYER: Recipient = { email: 'parent@example.com', phone: '+16085551234' };

const RECEIPT_CHARGE = {
  brand: 'lvlup' as const,
  locationId: 'waunakee',
  locationName: 'Waunakee',
  amountCents: 6000,
  on: '2026-12-02',
  invoiceNumber: 'inv-2026-12',
  transactionId: 'txn_abc123',
  last4: 'XXXX4242',
};

/** Recording email + sms senders; an optional throw. */
function senders(opts: { emailThrows?: boolean; emailError?: Error; smsThrows?: boolean } = {}) {
  const emails: EmailMessage[] = [];
  const sms: SmsMessage[] = [];
  const emailSender = async (msg: EmailMessage) => {
    emails.push(msg);
    if (opts.emailThrows) throw opts.emailError ?? new CrmError(502, 'email_provider_error', 'No.', { providerStatus: 422 });
    return { providerMessageId: 'em_1' };
  };
  const smsSender = async (msg: SmsMessage) => {
    sms.push(msg);
    if (opts.smsThrows) throw new Error('provider down');
    return { providerMessageId: 'sm_1' };
  };
  return { emailSender, smsSender, emails, sms };
}

/** An in-memory idempotency ledger. */
function memStore(): TransactionalStore & { records: SentRecord[] } {
  const sentKeys = new Set<string>();
  const records: SentRecord[] = [];
  return {
    records,
    async wasSent(kind, key) { return sentKeys.has(kind + '\u0000' + key); },
    async record(rec) {
      records.push(rec);
      if (rec.status === 'sent') sentKeys.add(rec.kind + '\u0000' + rec.idempotencyKey);
    },
  };
}

function captureLog() {
  const lines: string[] = [];
  return { log: (line: string) => lines.push(line), lines };
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

test('gate ON: a receipt is sent transactional with the right amount + last4, recorded', async () => {
  const s = senders();
  const store = memStore();
  const deps: TransactionalDeps = { env: ON, emailSender: s.emailSender, smsSender: s.smsSender, store };
  const result = await sendReceipt(deps, { payer: PAYER, charge: RECEIPT_CHARGE });

  assert.equal(result.status, 'sent');
  assert.equal(result.channel, 'email');
  assert.equal(result.providerMessageId, 'em_1');

  // One email, no sms (email is preferred when present).
  assert.equal(s.emails.length, 1);
  assert.equal(s.sms.length, 0);
  const sent = s.emails[0];
  assert.equal(sent.to, 'parent@example.com');
  assert.equal(sent.from, 'LVLUP <noreply@mail.lvlupma.com>');
  assert.match(sent.subject, /receipt/i);
  // Amount + masked last4 (last 4 only, never the full number) are in the copy.
  assert.ok(String(sent.text).includes('$60.00'));
  assert.ok(String(sent.text).includes('4242'));
  assert.equal(String(sent.text).includes('XXXX4242'), false);

  // Recorded as sent, keyed on the transaction id.
  assert.equal(store.records.length, 1);
  assert.equal(store.records[0].status, 'sent');
  assert.equal(store.records[0].idempotencyKey, 'txn_abc123');
});

test('gate OFF: a receipt sends nothing and records nothing', async () => {
  const s = senders();
  const store = memStore();
  const deps: TransactionalDeps = { env: OFF, emailSender: s.emailSender, smsSender: s.smsSender, store };
  const result = await sendReceipt(deps, { payer: PAYER, charge: RECEIPT_CHARGE });
  assert.equal(result.status, 'disabled');
  assert.equal(s.emails.length, 0);
  assert.equal(s.sms.length, 0);
  assert.equal(store.records.length, 0);
});

test('a hard-opted-out recipient is NOT sent a receipt, even transactional', async () => {
  const s = senders();
  const store = memStore();
  const deps: TransactionalDeps = { env: ON, emailSender: s.emailSender, smsSender: s.smsSender, store };
  const result = await sendReceipt(deps, {
    payer: { ...PAYER, hardSuppressed: true },
    charge: RECEIPT_CHARGE,
  });
  assert.equal(result.status, 'suppressed');
  assert.equal(s.emails.length, 0);
  assert.equal(s.sms.length, 0);
  assert.equal(store.records.length, 0);
});

test('idempotency: the same receipt is not sent twice', async () => {
  const s = senders();
  const store = memStore();
  const deps: TransactionalDeps = { env: ON, emailSender: s.emailSender, smsSender: s.smsSender, store };
  const first = await sendReceipt(deps, { payer: PAYER, charge: RECEIPT_CHARGE });
  const second = await sendReceipt(deps, { payer: PAYER, charge: RECEIPT_CHARGE });
  assert.equal(first.status, 'sent');
  assert.equal(second.status, 'duplicate');
  assert.equal(s.emails.length, 1); // only the first actually sent
});

test('a receipt falls back to a short SMS when there is no email on file', async () => {
  const s = senders();
  const deps: TransactionalDeps = { env: ON, emailSender: s.emailSender, smsSender: s.smsSender };
  const result = await sendReceipt(deps, {
    payer: { email: null, phone: '+16085551234' },
    charge: RECEIPT_CHARGE,
  });
  assert.equal(result.status, 'sent');
  assert.equal(result.channel, 'sms');
  assert.equal(s.emails.length, 0);
  assert.equal(s.sms.length, 1);
  assert.equal(s.sms[0].to, '+16085551234');
  assert.ok(String(s.sms[0].body).includes('$60.00'));
});

test('no deliverable contact at all ⇒ skipped, nothing sent', async () => {
  const s = senders();
  const deps: TransactionalDeps = { env: ON, emailSender: s.emailSender, smsSender: s.smsSender };
  const result = await sendReceipt(deps, { payer: { email: null, phone: null }, charge: RECEIPT_CHARGE });
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'no_contact');
  assert.equal(s.emails.length, 0);
  assert.equal(s.sms.length, 0);
});

// ---------------------------------------------------------------------------
// Failure is non-fatal
// ---------------------------------------------------------------------------

test('a receipt send that throws ⇒ failed outcome + one monitoring event, never rethrown', async () => {
  const s = senders({ emailThrows: true });
  const store = memStore();
  const cap = captureLog();
  const deps: TransactionalDeps = { env: ON, emailSender: s.emailSender, smsSender: s.smsSender, store, log: cap.log };

  // The call RESOLVES (does not throw) — a receipt failure must never reach billing.
  const result = await sendReceipt(deps, { payer: PAYER, charge: RECEIPT_CHARGE });
  assert.equal(result.status, 'failed');
  assert.equal(result.channel, 'email');

  // Exactly one leak-safe monitoring event, with a short reason code and no PII.
  assert.equal(cap.lines.length, 1);
  const event = JSON.parse(cap.lines[0]);
  assert.equal(event.event, 'transactional_send_failed');
  assert.equal(event.kind, 'receipt');
  assert.equal(event.channel, 'email');
  assert.equal(event.invoiceNumber, 'inv-2026-12');
  assert.equal(typeof event.reason, 'string');
  // No address, no last4, no card anywhere in the event.
  const blob = cap.lines[0];
  assert.equal(blob.includes('parent@example.com'), false);
  assert.equal(blob.includes('4242'), false);

  // A failed attempt is recorded but does NOT block a later retry.
  assert.equal(store.records.length, 1);
  assert.equal(store.records[0].status, 'failed');
  const retry = await sendReceipt(deps, { payer: PAYER, charge: RECEIPT_CHARGE });
  assert.equal(retry.status, 'failed'); // not 'duplicate'
  assert.equal(s.emails.length, 2, 'a clear no is not asked again in the same send');
});

test('a lost answer or a busy mail service is tried twice more with the same key; a text never is', async () => {
  const busy = new CrmError(502, 'email_provider_error', 'No.', { providerStatus: 429, providerCode: 'rate_limit_exceeded' });
  const full = new CrmError(502, 'email_provider_error', 'No.', { providerStatus: 429, providerCode: 'daily_quota_exceeded' });
  const down = new CrmError(502, 'email_provider_error', 'No.', { providerStatus: 503, providerCode: 'http_error' });
  for (const [emailError, status, tries] of [[new Error('reset'), 'unclear', 3], [down, 'unclear', 3], [busy, 'failed', 3], [full, 'failed', 1]] as const) {
    const s = senders({ emailThrows: true, emailError });
    const cap = captureLog();
    const result = await sendReceipt({ env: ON, ...s, log: cap.log, retryWaits: [1, 1] }, { payer: PAYER, charge: RECEIPT_CHARGE });
    assert.deepEqual([result.status, s.emails.length, new Set(s.emails.map(mail => mail.idempotencyKey)).size, cap.lines.length], [status, tries, 1, 1], emailError.message);
  }
  const s = senders({ smsThrows: true });
  const text = await sendReceipt({ env: ON, ...s, log: () => {} }, { payer: { email: null, phone: '+16085551234' }, charge: RECEIPT_CHARGE });
  assert.deepEqual([text.status, s.sms.length], ['unclear', 1]);
});

// ---------------------------------------------------------------------------
// Failed-payment notice
// ---------------------------------------------------------------------------

test('a failed-payment notice is sent transactional', async () => {
  const s = senders();
  const store = memStore();
  const deps: TransactionalDeps = { env: ON, emailSender: s.emailSender, smsSender: s.smsSender, store };
  const result = await sendPaymentFailed(deps, {
    payer: PAYER,
    payment: {
      brand: 'lvlup',
      locationId: 'waunakee',
      locationName: 'Waunakee',
      invoiceNumber: 'inv-2026-12',
      amountCents: 6000,
      on: '2026-12-02',
      attempt: 2,
      retryOn: '2026-12-09',
      updateCardUrl: 'https://pay.example.test/update/abc',
    },
  });
  assert.equal(result.status, 'sent');
  assert.equal(result.channel, 'email');
  assert.equal(s.emails.length, 1);
  const body = String(s.emails[0].text);
  assert.ok(body.includes('$60.00'));
  assert.ok(body.includes('https://pay.example.test/update/abc'));
  assert.match(body, /We will try again on Wednesday, December 9\./);
  // Keyed on invoice + attempt.
  assert.equal(store.records[0].idempotencyKey, 'inv-2026-12:2');
});

test('failedPaymentFromDunning carries the attempt and the next try from the ladder', async () => {
  const s = senders();
  const deps: TransactionalDeps = { env: ON, emailSender: s.emailSender, smsSender: s.smsSender };
  const record: DunningRecord = {
    membershipId: 'mem-1',
    locationId: 'waunakee',
    invoiceNumber: 'inv-2026-12',
    attempt: 4,
    firstFailedOn: '2026-11-01',
    lastAttemptOn: '2026-11-15',
    nextRetryOn: null,
    status: 'exhausted',
    membershipStatus: 'past_due',
    lastGatewayCode: '2',
    resolvedAt: null,
  };
  const info = failedPaymentFromDunning(record, { brand: 'lvlup', locationName: 'Waunakee', amountCents: 6000 });
  assert.equal(info.attempt, 4);
  assert.equal(info.retryOn, null);
  const result = await sendPaymentFailed(deps, { payer: PAYER, payment: info });
  assert.equal(result.status, 'sent');
  // Nothing is tried again by itself, and the email says so.
  assert.match(String(s.emails[0].text), /We will not try this payment again by ourselves\. Please add a card that works, then call us\./);
});

// ---------------------------------------------------------------------------
// Waiver request
// ---------------------------------------------------------------------------

test('a waiver request renders the signing link', async () => {
  const s = senders();
  const deps: TransactionalDeps = { env: ON, emailSender: s.emailSender, smsSender: s.smsSender };
  const link = 'https://waivers.example.test/sign/tok_xyz';
  const result = await sendWaiverRequest(deps, {
    recipient: PAYER,
    waiver: { brand: 'goninja', locationId: 'goninjaW', waiverLink: link, childName: 'Sam' },
  });
  assert.equal(result.status, 'sent');
  assert.equal(result.channel, 'email');
  const email = s.emails[0];
  assert.match(email.subject, /Go Ninja/);
  assert.ok(String(email.text).includes(link));
  assert.ok(String(email.text).includes('Sam'));
});

test('a waiver request is idempotent on its key', async () => {
  const s = senders();
  const store = memStore();
  const deps: TransactionalDeps = { env: ON, emailSender: s.emailSender, smsSender: s.smsSender, store };
  const waiver = { brand: 'lvlup' as const, locationId: 'waunakee', waiverLink: 'https://w.example.test/t', idempotencyKey: 'party-77' };
  const first = await sendWaiverRequest(deps, { recipient: PAYER, waiver });
  const second = await sendWaiverRequest(deps, { recipient: PAYER, waiver });
  assert.equal(first.status, 'sent');
  assert.equal(second.status, 'duplicate');
  assert.equal(s.emails.length, 1);
});

// ---------------------------------------------------------------------------
// The billing-run seam
// ---------------------------------------------------------------------------

function chargeItem(over: Partial<ChargeRunItem>): ChargeRunItem {
  return {
    id: 'mem-1',
    memberId: 'member-1',
    locationId: 'waunakee',
    on: '2026-12-02',
    invoiceNumber: 'inv-2026-12',
    amountCents: 6000,
    outcome: 'charged',
    paymentProfileType: 'card',
    transactionId: 'txn_1',
    gatewayCode: null,
    reason: null,
    ...over,
  };
}

test('notifyChargeRun sends a receipt per charged item and a notice per failed item', async () => {
  const s = senders();
  const store = memStore();
  const deps: TransactionalDeps = { env: ON, emailSender: s.emailSender, smsSender: s.smsSender, store };
  const items: ChargeRunItem[] = [
    chargeItem({ id: 'm1', invoiceNumber: 'inv-a', transactionId: 'txn_a', outcome: 'charged' }),
    chargeItem({ id: 'm2', invoiceNumber: 'inv-b', outcome: 'failed', gatewayCode: '2', transactionId: null }),
    chargeItem({ id: 'm3', invoiceNumber: 'inv-c', outcome: 'dry_run', transactionId: null }), // ignored
    chargeItem({ id: 'm4', invoiceNumber: 'inv-d', outcome: 'payment_method_missing', transactionId: null }), // ignored
  ];
  const outcomes = await notifyChargeRun(deps, { items }, async () => ({
    recipient: PAYER,
    brand: 'lvlup',
    locationName: 'Waunakee',
    last4: '4242',
    updateCardUrl: 'https://pay.example.test/u',
  }));
  // Only the charged + failed items produced a message.
  assert.equal(outcomes.length, 2);
  assert.equal(outcomes[0].kind, 'receipt');
  assert.equal(outcomes[0].status, 'sent');
  assert.equal(outcomes[1].kind, 'payment_failed');
  assert.equal(outcomes[1].status, 'sent');
  assert.equal(s.emails.length, 2);
});

test('notifyChargeRun skips an item whose payer cannot be resolved', async () => {
  const s = senders();
  const deps: TransactionalDeps = { env: ON, emailSender: s.emailSender, smsSender: s.smsSender };
  const items = [chargeItem({ outcome: 'charged' })];
  const outcomes = await notifyChargeRun(deps, { items }, async () => null);
  assert.equal(outcomes.length, 0);
  assert.equal(s.emails.length, 0);
});

test('notifyChargeRun with the gate OFF sends nothing', async () => {
  const s = senders();
  const deps: TransactionalDeps = { env: OFF, emailSender: s.emailSender, smsSender: s.smsSender };
  const items = [chargeItem({ outcome: 'charged' }), chargeItem({ id: 'm2', invoiceNumber: 'inv-b', outcome: 'failed', transactionId: null })];
  const outcomes = await notifyChargeRun(deps, { items }, async () => ({ recipient: PAYER, brand: 'lvlup' }));
  assert.ok(outcomes.every(o => o.status === 'disabled'));
  assert.equal(s.emails.length, 0);
  assert.equal(s.sms.length, 0);
});

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

test('formatMoney formats cents as dollars', () => {
  assert.equal(formatMoney(6000), '$60.00');
  assert.equal(formatMoney(123456), '$1,234.56');
  assert.equal(formatMoney(5), '$0.05');
  assert.equal(formatMoney(0), '$0.00');
});

test('brandName maps the two brands', () => {
  assert.equal(brandName('lvlup'), 'LVLUP');
  assert.equal(brandName('goninja'), 'Go Ninja');
});

test('a mail service that hangs is not asked again and again, and the answer is unclear', async () => {
  let asked = 0;
  const real = Date.now;
  let ahead = 0;
  Date.now = () => real() + ahead;
  try {
    const hangs = async () => { asked += 1; ahead += 10_000; throw new CrmError(502, 'email_provider_unreachable', 'No answer.'); };
    const result = await sendReceipt({ env: ON, emailSender: hangs as any, log: () => undefined, retryWaits: [1, 1] }, { payer: PAYER, charge: RECEIPT_CHARGE });
    assert.deepEqual([result.status, asked], ['unclear', 1]);
  } finally { Date.now = real; }
});

test('an expired card notice: the owner\'s words, the card fee, Go Ninja, and a text that promises the same', async () => {
  const notice = async (over: Record<string, unknown> = {}) => {
    const mails: EmailMessage[] = [];
    const texts: SmsMessage[] = [];
    const deps = { env: { ...ON, RESEND_FROM_GONINJA: 'Go Ninja <desk@example.test>' }, emailSender: async (mail: EmailMessage) => { mails.push(mail); return { providerMessageId: 'e' }; }, smsSender: async (text: SmsMessage) => { texts.push(text); return { providerMessageId: 's' }; } };
    for (const channel of ['email', 'sms'] as const) {
      await sendPaymentFailed(deps as TransactionalDeps, {
        payer: PAYER, channels: [channel], payment: {
          brand: 'lvlup', locationId: 'waunakee', locationName: 'LVLUP Waunakee', invoiceNumber: 'r1', amountCents: 10000, on: '2027-01-01', expired: true, schoolPhone: '(608) 850-7094',
          updateCardUrl: 'https://lvlupma.com/members', tuition: { students: 'Riley', parentName: 'Pat', paidWith: 'your Visa ending in 1234' }, ...over,
        } as any,
      });
    }
    return [`Subject: ${mails[0].subject}\n\n${mails[0].text}`, String((texts[0] as any).body)];
  };
  const [email, text] = await notice();
  assert.equal(email, `Subject: Riley's tuition: new card needed

Hi Pat,

We couldn't collect Riley's $100.00 tuition due January 1 because your Visa ending in 1234 has expired.

Please add a new card here: https://lvlupma.com/members

Once it's added, we'll collect the payment. You don't need to call.

Questions? Call (608) 850-7094.

Thanks for your continued support of LVLUP Waunakee!

- Team LVLUP`);
  assert.match(text, /has expired\. Please add a new card here: https:\/\/lvlupma\.com\/members Once it's added, we'll collect the payment\./);
  assert.match((await notice({ beforeCardFee: true }))[0], /collect Riley's \$100\.00 tuition, plus the card fee, due January 1 because your Visa/);
  const [ninja] = await notice({ brand: 'goninja', locationId: 'goninjaW', locationName: 'Go Ninja Waunakee', schoolPhone: null });
  assert.match(ninja, /Questions\? Reply to this email\.\n\nThanks for your continued support of Go Ninja Waunakee!\n\n- Team Go Ninja$/);
});
