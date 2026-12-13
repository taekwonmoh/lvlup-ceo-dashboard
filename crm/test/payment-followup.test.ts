/**
 * Receipts, decline notices, the retry schedule, and staff refunds.
 * No network. No live keys. Senders are mocks.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPaymentFollowUp,
  receiptLogoUrl,
  memberCardUpdateUrl,
  type FollowUpDeps,
  type PaymentEvent,
} from '../src/payment-followup.ts';
import { retryScheduleFromEnv, scheduleAfterDecline } from '../src/dunning-config.ts';
import {
  assertCanRefund,
  handleStaffRefund,
  planRefundBalance,
  staffRefundsEnabled,
  applyRefundBalances,
} from '../src/staff-refund.ts';
import { handleFailedPayments, type FailedPayment, type FailedPaymentStore } from '../src/failed-payments.ts';
import type { Actor } from '../src/auth.ts';
import type { EmailMessage } from '../src/email-send.ts';
import type { SmsMessage } from '../src/sms-send.ts';
import type { TransactionalStore, SentRecord } from '../src/transactional.ts';
import { CrmError } from '../src/errors.ts';
import type { SqlPool } from '../src/query.ts';

const SEND = {
  EMAIL_DELIVERY_ENABLED: '1',
  SMS_DELIVERY_ENABLED: '1',
  OUTBOUND_MODE: 'live',
  QUIET_HOURS_START: '00:00',
  QUIET_HOURS_END: '00:00',
  RESEND_FROM_LVLUP: 'LVLUP <noreply@mail.lvlupma.com>',
  RESEND_FROM_GONINJA: 'Go Ninja <noreply@mail.goninja.com>',
  RESEND_FROM_WAUNAKEE: 'LVLUP Waunakee <waunakee@mail.lvlupma.com>',
  RESEND_FROM_GONINJAW: 'Go Ninja Waunakee <waunakee@mail.goninjama.com>',
  TWILIO_MESSAGING_SERVICE_LVLUP: 'MG_lvlup_test',
  TWILIO_MESSAGING_SERVICE_GONINJA: 'MG_goninja_test',
  PAYMENT_RECEIPTS_ENABLED: '1',
  PAYMENT_DECLINE_NOTICES_ENABLED: '1',
  PAYMENT_DUNNING_ENABLED: '1',
  BILLING_RETRY_DAYS: '3,7',
  BILLING_NOTICE_ON: 'first,final',
  CRM_PUBLIC_BASE_URL: 'https://lvlupma.com',
};

function senders() {
  const emails: EmailMessage[] = [];
  const texts: SmsMessage[] = [];
  return {
    emails,
    texts,
    emailSender: async (msg: EmailMessage) => {
      emails.push(msg);
      return { providerMessageId: 'em_1' };
    },
    smsSender: async (msg: SmsMessage) => {
      texts.push(msg);
      return { providerMessageId: 'sm_1' };
    },
  };
}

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

function deps(extra: Partial<FollowUpDeps> = {}): FollowUpDeps & { emails: EmailMessage[]; texts: SmsMessage[]; activity: string[]; tasks: string[] } {
  const s = senders();
  const activity: string[] = [];
  const tasks: string[] = [];
  return {
    emails: s.emails,
    texts: s.texts,
    activity,
    tasks,
    env: SEND,
    emailSender: s.emailSender,
    smsSender: s.smsSender,
    store: memStore(),
    recordActivity: async (entry) => { activity.push(entry.idempotencyKey + ' ' + entry.summary); },
    createStaffTask: async (entry) => { tasks.push(entry.idempotencyKey); },
    ...extra,
  };
}

const charge: PaymentEvent = {
  outcome: 'charged',
  source: 'recurring',
  locationId: 'waunakee',
  amountCents: 18900,
  on: '2026-12-13',
  invoiceNumber: 'inv-1',
  transactionId: '400111',
  purpose: 'Tuition',
  cardBrand: 'Visa',
  last4: '4242',
  email: 'parent@example.com',
  memberId: '00000000-0000-4000-8000-000000000001',
  marketingOptOut: true,
};

test('a receipt email includes the school, amount, purpose, brand, and last 4', async () => {
  const d = deps();
  const result = await applyPaymentFollowUp(d, charge);
  assert.equal(result.receipt?.status, 'sent');
  assert.equal(d.emails.length, 1);
  assert.equal(d.texts.length, 0);
  const text = String(d.emails[0].text);
  assert.match(text, /\$189\.00/);
  assert.match(text, /Tuition/);
  assert.match(text, /Visa ending 4242/);
  assert.match(text, /Waunakee/);
  assert.match(text, /2026-12-13/);
  assert.equal(/\d{13,}/.test(text), false);
  assert.match(String(d.emails[0].html), /staff\.lvlupma\.com\/images\/lvlup-logo\.png/);
  assert.match(String(d.emails[0].html), /background:transparent/);
  assert.equal(result.activity, true);
  assert.match(d.activity[0], /Receipt for \$189\.00/);
  assert.equal(d.activity[0].includes('parent@example.com'), false);
});

test('a marketing opt-out still gets a receipt, and a hard suppression does not', async () => {
  const optedOut = await applyPaymentFollowUp(deps(), { ...charge, marketingOptOut: true, transactionId: '400222' });
  assert.equal(optedOut.receipt?.status, 'sent');
  const blocked = await applyPaymentFollowUp(deps(), { ...charge, hardSuppressed: true, transactionId: '400333' });
  assert.equal(blocked.receipt?.status, 'suppressed');
});

test('the same charge does not send a second receipt', async () => {
  const d = deps();
  const first = await applyPaymentFollowUp(d, charge);
  const second = await applyPaymentFollowUp(d, charge);
  assert.equal(first.receipt?.status, 'sent');
  assert.equal(second.receipt?.status, 'duplicate');
  assert.equal(d.emails.length, 1);
});

test('flags off send nothing', async () => {
  const d = deps({ env: { ...SEND, PAYMENT_RECEIPTS_ENABLED: '0', PAYMENT_DECLINE_NOTICES_ENABLED: '0', PAYMENT_DUNNING_ENABLED: '0' } });
  const result = await applyPaymentFollowUp(d, charge);
  assert.equal(result.receipt?.status, 'disabled');
  assert.equal(d.emails.length, 0);
  assert.equal(d.activity.length, 0);
});

test('Go Ninja uses the transparent Go Ninja logo', () => {
  assert.match(receiptLogoUrl('goninja'), /goninja-logo\.png/);
  assert.match(receiptLogoUrl('lvlup'), /lvlup-logo\.png/);
  assert.equal(receiptLogoUrl('lvlup').includes('logo-white'), false);
});

test('a refund sends its own receipt', async () => {
  const d = deps();
  const result = await applyPaymentFollowUp(d, {
    ...charge,
    outcome: 'refunded',
    source: 'refund',
    transactionId: '400111',
    amountCents: 5000,
    purpose: 'Tuition refund',
  });
  assert.equal(result.receipt?.status, 'sent');
  assert.match(String(d.emails[0].subject), /refund/i);
  assert.match(String(d.emails[0].text), /\$50\.00/);
});

test('decline notices go out on the first and final failure, with a staff task', async () => {
  const d = deps();
  const first = await applyPaymentFollowUp(d, {
    ...charge,
    outcome: 'failed',
    transactionId: null,
    notice: 'first',
    attempt: 1,
    updateCardToken: 'tok_abc_1234567890abcd',
  });
  assert.equal(first.declineEmail?.status, 'sent');
  assert.equal(first.task, true);
  assert.match(String(d.emails[0].text), /lvlupma\.com\/pay\/card\?t=tok_abc_1234567890abcd/);
  assert.equal(d.texts.length, 0);
  const middle = await applyPaymentFollowUp(d, {
    ...charge,
    outcome: 'failed',
    transactionId: null,
    notice: 'none',
    attempt: 2,
  });
  assert.equal(middle.declineEmail?.status, 'disabled');
  assert.equal(d.emails.length, 1);
  const final = await applyPaymentFollowUp(d, {
    ...charge,
    outcome: 'failed',
    transactionId: null,
    notice: 'final',
    final: true,
    attempt: 3,
    phone: '+16085550100',
  });
  assert.equal(final.declineEmail?.status, 'sent');
  assert.match(String(d.emails[1].text), /stopped retrying/i);
});

test('decline SMS stays off unless its own flag is on', async () => {
  const quiet = deps();
  await applyPaymentFollowUp(quiet, {
    ...charge,
    outcome: 'failed',
    notice: 'first',
    phone: '+16085550100',
    transactionId: null,
  });
  assert.equal(quiet.texts.length, 0);
  const on = deps({ env: { ...SEND, PAYMENT_DECLINE_SMS_ENABLED: '1' } });
  const result = await applyPaymentFollowUp(on, {
    ...charge,
    outcome: 'failed',
    notice: 'first',
    phone: '+16085550100',
    transactionId: null,
    invoiceNumber: 'inv-sms',
  });
  assert.equal(result.declineSms?.status, 'sent');
  assert.equal(on.texts.length, 1);
  assert.equal(String(on.texts[0].body).includes(String(16085550100)), false);
});

test('retry schedule defaults to day 3 and day 7 from config', () => {
  const schedule = retryScheduleFromEnv(undefined);
  assert.deepEqual(schedule.days, [3, 7]);
  assert.equal(schedule.noticeFirst, true);
  assert.equal(schedule.noticeFinal, true);
  const first = scheduleAfterDecline({ retriesDone: 0, declinedOn: '2026-12-15', schedule });
  assert.equal(first.action, 'retry_later');
  assert.equal(first.retryOn, '2026-12-18');
  assert.equal(first.notice, 'first');
  const second = scheduleAfterDecline({ retriesDone: 1, declinedOn: '2026-12-18', firstFailedOn: '2026-12-15', schedule });
  assert.equal(second.retryOn, '2026-12-22');
  assert.equal(second.notice, 'none');
  const done = scheduleAfterDecline({ retriesDone: 2, declinedOn: '2026-12-22', firstFailedOn: '2026-12-15', schedule });
  assert.equal(done.action, 'flag_staff');
  assert.equal(done.notice, 'final');
  assert.equal(memberCardUpdateUrl({ CRM_PUBLIC_BASE_URL: 'https://lvlupma.com' }, null), 'https://lvlupma.com/members');
});

function owner(): Actor {
  return {
    role: 'admin',
    email: 'owner@example.test',
    locationIds: [],
    familyIds: [],
    memberId: null,
    canFinance: true,
    platformRole: 'owner',
    exp: 9999999999,
  };
}

function desk(): Actor {
  return {
    role: 'staff',
    email: 'desk@example.test',
    locationIds: ['waunakee'],
    familyIds: [],
    memberId: null,
    canFinance: false,
    platformRole: 'front_desk',
    access: { revenue: false, billing: true, payroll: false, reports: false, pos: true, events: true, messaging: true, settings: false },
    exp: 9999999999,
  };
}

test('refund balance allows several partials up to the original, and a void is the whole charge', () => {
  const first = planRefundBalance({ originalCents: 10000, alreadyRefundedCents: 0, amountCents: 4000, action: 'refund' });
  assert.equal(first.ok && first.status, 'partial');
  assert.equal(first.ok && first.remainingCents, 6000);
  const second = planRefundBalance({ originalCents: 10000, alreadyRefundedCents: 4000, amountCents: 6000, action: 'refund' });
  assert.equal(second.ok && second.status, 'refunded');
  assert.equal(second.ok && second.remainingCents, 0);
  const over = planRefundBalance({ originalCents: 10000, alreadyRefundedCents: 4000, amountCents: 6001, action: 'refund' });
  assert.equal(over.ok, false);
  const full = planRefundBalance({ originalCents: 10000, alreadyRefundedCents: 0, amountCents: 10000, action: 'void' });
  assert.equal(full.ok && full.status, 'voided');
  const partialVoid = planRefundBalance({ originalCents: 10000, alreadyRefundedCents: 0, amountCents: 1000, action: 'void' });
  assert.equal(partialVoid.ok, false);
});

test('front desk cannot refund, and the flag off writes nothing', async () => {
  assert.throws(() => assertCanRefund(desk()), (err: unknown) => err instanceof CrmError && err.status === 403);
  assertCanRefund(owner());
  assert.equal(staffRefundsEnabled({}), false);
  const off = await handleStaffRefund({
    actor: owner(),
    body: { confirm: true, amountCents: 100, originalAmountCents: 100, locationId: 'waunakee', reason: 'test', originalTransId: '400111' },
    env: { STAFF_REFUNDS_ENABLED: '0' },
    pool: { query: async () => { throw new Error('should not query'); } } as unknown as SqlPool,
  });
  assert.equal((off.body as { enabled: boolean }).enabled, false);
  assert.equal((off.body as { persisted: boolean }).persisted, false);
});

test('a confirmed partial refund writes the ledger and an audit row', async () => {
  const sql: { text: string; params: unknown[] }[] = [];
  const pool = {
    async query(text: string, params: unknown[] = []) {
      sql.push({ text: text.replace(/\s+/g, ' ').trim(), params });
      return { rows: [], rowCount: 1 };
    },
  } as unknown as SqlPool;
  const posted = await handleStaffRefund({
    actor: owner(),
    body: {
      confirm: true,
      action: 'refund',
      amountCents: 2500,
      originalAmountCents: 10000,
      alreadyRefundedCents: 0,
      originalTransId: '400111',
      locationId: 'waunakee',
      reason: 'Class missed',
      note: 'Parent asked at the desk',
      memberId: '00000000-0000-4000-8000-000000000001',
    },
    env: { STAFF_REFUNDS_ENABLED: '1', BILLING_CHARGES_ENABLED: '0' },
    pool,
    postAdjustment: (async () => ({
      status: 201,
      body: {
        id: '00000000-0000-4000-8000-000000000099',
        kind: 'refund',
        amountCents: 2500,
        locationId: 'waunakee',
        familyId: '00000000-0000-4000-8000-0000000000aa',
        memberId: '00000000-0000-4000-8000-000000000001',
        occurredOn: '2026-12-13',
        ledger: 'posted' as const,
        gatewayStatus: 'none',
        gatewayTransId: null,
        idempotent: false,
      },
    })) as unknown as NonNullable<Parameters<typeof handleStaffRefund>[0]['postAdjustment']>,
  });
  const body = posted.body as { balance: { status: string; remainingCents: number }; enabled: boolean };
  assert.equal(body.enabled, true);
  assert.equal(body.balance.status, 'partial');
  assert.equal(body.balance.remainingCents, 7500);
  assert.ok(sql.some(q => q.text.includes('insert into audit_log') && q.params.includes('payment_refunded')));
  assert.ok(sql.some(q => q.text.includes('insert into ledger_entries') && q.params.includes('refund')));
  assert.ok(sql.some(q => q.text.includes('update invoices')));
});

test('a void writes a void audit and does not leave a refundable balance', async () => {
  const sql: { text: string; params: unknown[] }[] = [];
  await applyRefundBalances({
    async query(text: string, params: unknown[] = []) {
      sql.push({ text, params });
      return { rows: [], rowCount: 1 };
    },
  } as unknown as SqlPool, {
    action: 'void',
    amountCents: 10000,
    originalTransId: '400111',
    locationId: 'waunakee',
    adjustmentId: '00000000-0000-4000-8000-000000000099',
    actorEmail: 'owner@example.test',
    reason: 'Duplicate',
    note: null,
    familyId: '00000000-0000-4000-8000-0000000000aa',
    memberId: '00000000-0000-4000-8000-000000000001',
    on: '2026-12-13',
    plan: { ok: true, remainingCents: 0, refundedCents: 10000, status: 'voided' },
  });
  assert.ok(sql.some(q => q.text.includes('insert into audit_log') && q.params.includes('payment_voided')));
  assert.ok(sql.some(q => q.text.includes('ledger_entries') && q.params.includes('void')));
  assert.equal(sql.some(q => q.params.includes(10000) || q.text.includes('void')), true);
});

function memoryFailed(): FailedPaymentStore & { rows: FailedPayment[] } {
  const rows: FailedPayment[] = [{
    id: '00000000-0000-4000-8000-000000000010',
    memberId: '00000000-0000-4000-8000-000000000001',
    memberName: 'Riley Sample',
    locationId: 'waunakee',
    invoiceNumber: 'inv-9',
    amountCents: 18900,
    reason: 'expired',
    attempt: 1,
    nextRetryOn: '2026-12-16',
    lastNoticeAt: '2026-12-13T18:00:00.000Z',
    status: 'open',
    membershipStatus: 'active',
  }];
  return {
    rows,
    async list() { return rows.filter(row => row.status === 'open'); },
    async get(id) { return rows.find(row => row.id === id) || null; },
    async scheduleRetry(id, on) {
      const row = rows.find(item => item.id === id && item.status === 'open');
      if (!row) return null;
      row.nextRetryOn = on;
      return row;
    },
    async resolve(id, on) {
      const row = rows.find(item => item.id === id && item.status === 'open');
      if (!row) return null;
      row.status = 'resolved';
      row.nextRetryOn = null;
      void on;
      return row;
    },
  };
}

test('failed payments list, retry, and resolve use the stored rows and do not charge', async () => {
  const store = memoryFailed();
  const list = await handleFailedPayments({
    method: 'GET',
    parts: ['v1', 'billing', 'failed-payments'],
    actor: owner(),
    store,
    today: '2026-12-13',
  });
  const payments = (list.body as { payments: FailedPayment[]; charged: boolean }).payments;
  assert.equal(payments.length, 1);
  assert.equal(payments[0].reason, 'expired');
  assert.equal(payments[0].attempt, 1);
  assert.equal((list.body as { charged: boolean }).charged, false);
  const retry = await handleFailedPayments({
    method: 'POST',
    parts: ['v1', 'billing', 'failed-payments', payments[0].id, 'retry'],
    actor: owner(),
    store,
    today: '2026-12-13',
  });
  assert.equal((retry.body as { payment: FailedPayment }).payment.nextRetryOn, '2026-12-13');
  assert.equal((retry.body as { charged: boolean }).charged, false);
  const resolved = await handleFailedPayments({
    method: 'POST',
    parts: ['v1', 'billing', 'failed-payments', payments[0].id, 'resolve'],
    actor: owner(),
    store,
    today: '2026-12-13',
  });
  assert.equal((resolved.body as { payment: FailedPayment }).payment.status, 'resolved');
  const after = await handleFailedPayments({
    method: 'GET',
    parts: ['v1', 'billing', 'failed-payments'],
    actor: owner(),
    store,
    today: '2026-12-14',
  });
  assert.equal((after.body as { payments: FailedPayment[] }).payments.length, 0);
});
