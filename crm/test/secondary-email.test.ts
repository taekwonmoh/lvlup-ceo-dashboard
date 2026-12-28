/**
 * Secondary email — a household/contact's optional extra email that also receives
 * email communications, on top of the primary (migration 034).
 *
 * DB-free and network-free. Covers the whole fan-out contract:
 *   - the resolver returns primary + secondary (primary first, de-duplicated);
 *   - a missing/empty secondary behaves like today (single recipient);
 *   - the automation engine sends an email step to BOTH addresses;
 *   - one suppressed address is dropped while the other still sends (per-address
 *     consent), on the sequence path AND the transactional path;
 *   - the transactional path (receipt) also fans out.
 *
 * Email fans out; SMS never does (one number per contact).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveEmailRecipients,
  resolveRecipient,
  fireAutomation,
  type AutomationInput,
  type AutomationDeliveryDeps,
} from '../src/automation-run.ts';
import { sendReceipt, type TransactionalDeps, type Recipient } from '../src/transactional.ts';
import type { EmailMessage } from '../src/email-send.ts';
import type { SmsMessage } from '../src/sms-send.ts';

// ---------------------------------------------------------------------------
// A tiny fragment-matching DB stand-in for the contact lookups.
// ---------------------------------------------------------------------------

type GuardianRow = { email: string | null; phone: string | null; secondary_email?: string | null };

/** Answers the guardian/member/lead/suppression queries the resolver issues. */
function contactDb(opts: {
  guardian?: GuardianRow | null;
  lead?: GuardianRow | null;
  familyId?: string | null;
} = {}) {
  const query = async (text: string, params: unknown[] = []) => {
    const t = text.replace(/\s+/g, ' ').trim();
    if (t.includes('select family_id from members')) {
      return { rows: [{ family_id: opts.familyId ?? 'fam-1' }], rowCount: 1 };
    }
    if (t.includes('from guardians g')) {
      const g = opts.guardian === undefined ? null : opts.guardian;
      return { rows: g ? [g] : [], rowCount: g ? 1 : 0 };
    }
    if (t.includes('from leads where id')) {
      const l = opts.lead ?? null;
      return { rows: l ? [l] : [], rowCount: l ? 1 : 0 };
    }
    if (/payment_splits|payer_payment_methods/.test(t)) return { rows: [], rowCount: 0 }; // no split payments here
    throw new Error('unexpected query: ' + t.slice(0, 80));
  };
  return { query } as const;
}

const FAMILY_INPUT: AutomationInput = { trigger: 't', locationId: 'waunakee', familyId: 'fam-1' };

// ---------------------------------------------------------------------------
// resolveEmailRecipients
// ---------------------------------------------------------------------------

test('resolver returns the primary AND the secondary, primary first', async () => {
  const db = contactDb({ guardian: { email: 'primary@example.test', phone: '+16085551234', secondary_email: 'second@example.test' } });
  const emails = await resolveEmailRecipients(db, FAMILY_INPUT, 'fam-1');
  assert.deepEqual(emails, ['primary@example.test', 'second@example.test']);
});

test('no secondary on file ⇒ the single primary, exactly like today', async () => {
  const db = contactDb({ guardian: { email: 'primary@example.test', phone: null, secondary_email: null } });
  const emails = await resolveEmailRecipients(db, FAMILY_INPUT, 'fam-1');
  assert.deepEqual(emails, ['primary@example.test']);
  // ...and the single-address resolver is unchanged: it still returns just the primary.
  assert.equal(await resolveRecipient(db, 'email', FAMILY_INPUT, 'fam-1'), 'primary@example.test');
});

test('a missing secondary column (older row) behaves like no secondary', async () => {
  const db = contactDb({ guardian: { email: 'primary@example.test', phone: null } }); // no secondary_email key
  assert.deepEqual(await resolveEmailRecipients(db, FAMILY_INPUT, 'fam-1'), ['primary@example.test']);
});

test('a secondary equal to the primary is de-duplicated (no double-send)', async () => {
  const db = contactDb({ guardian: { email: 'Parent@Example.test', phone: null, secondary_email: 'parent@example.test' } });
  const emails = await resolveEmailRecipients(db, FAMILY_INPUT, 'fam-1');
  assert.equal(emails.length, 1);
  assert.equal(emails[0], 'Parent@Example.test');
});

test('an invalid primary but valid secondary still yields the secondary', async () => {
  const db = contactDb({ guardian: { email: 'not-an-email', phone: null, secondary_email: 'second@example.test' } });
  assert.deepEqual(await resolveEmailRecipients(db, FAMILY_INPUT, 'fam-1'), ['second@example.test']);
});

test('no deliverable email anywhere ⇒ empty list', async () => {
  const db = contactDb({ guardian: { email: null, phone: '+16085551234', secondary_email: null } });
  assert.deepEqual(await resolveEmailRecipients(db, FAMILY_INPUT, 'fam-1'), []);
});

test('the payer family wins over a lead (sources are not mixed)', async () => {
  const db = contactDb({
    guardian: { email: 'payer@example.test', phone: null, secondary_email: 'payer2@example.test' },
    lead: { email: 'lead@example.test', phone: null, secondary_email: 'lead2@example.test' },
  });
  const input: AutomationInput = { ...FAMILY_INPUT, leadId: 'lead-1' };
  const emails = await resolveEmailRecipients(db, input, 'fam-1');
  assert.deepEqual(emails, ['payer@example.test', 'payer2@example.test']);
});

// ---------------------------------------------------------------------------
// The automation engine fans an email STEP out to both addresses.
// ---------------------------------------------------------------------------

const WORKFLOW = {
  id: 'wf', code: 'onb', category: 'ONBOARD', brand: 'lvlup', name: 'Onb',
  trigger_type: 'membership_start', trigger_rules: {}, exit_conditions: [], marketing: false,
};
const STEP_DEFS = [
  { code: 'onb', step_key: 'e1', step_type: 'email', sort_order: 1, config: { subject: 'Hi', body: 'Welcome' }, next_step_key: null, branch_yes_key: null, branch_no_key: null },
];
const STEP_IDS = [{ id: 'step-e1', step_key: 'e1' }];
const SETTINGS_ROW = { location_id: 'waunakee', review_url: '', programs: {}, toggles: {}, brand: 'lvlup', name: 'Waunakee' };
const ON_ENV = {
  AUTOMATION_DELIVERY_ENABLED: '1',
  EMAIL_DELIVERY_ENABLED: '1',
  OUTBOUND_MODE: 'live',
  RESEND_FROM_LVLUP: 'LVLUP <hi@lvlup.test>',
};

type Inserted = { table: 'enrollment' | 'step_run'; status?: string; stepId?: string; rendered?: Record<string, unknown> };

/** The full enrollment mock, with a guardian that has a secondary email + a
 *  per-address suppression set. */
function engineDb(opts: { guardian: GuardianRow; suppressed?: Set<string> }) {
  const inserts: Inserted[] = [];
  const query = async (text: string, params: unknown[] = []) => {
    const t = text.replace(/\s+/g, ' ').trim();
    if (t.includes('from location_automation_settings')) return { rows: [SETTINGS_ROW], rowCount: 1 };
    if (t.includes('from automation_workflows order by category')) return { rows: [WORKFLOW], rowCount: 1 };
    if (t.includes('from automation_steps s join automation_workflows')) return { rows: STEP_DEFS, rowCount: STEP_DEFS.length };
    if (t.startsWith('insert into automation_enrollments')) { inserts.push({ table: 'enrollment' }); return { rows: [{ id: 'enr-1' }], rowCount: 1 }; }
    if (t.includes('select id, step_key from automation_steps where workflow_id')) return { rows: STEP_IDS, rowCount: STEP_IDS.length };
    if (t.includes('from automation_step_runs') && t.includes("status in ('sent'")) return { rows: [], rowCount: 0 };
    if (t.includes('from guardians g')) return { rows: [opts.guardian], rowCount: 1 };
    if (t.includes('from message_suppressions')) {
      const addr = String(params[1] ?? '');
      const hit = opts.suppressed?.has(addr) ? [{ x: 1 }] : [];
      return { rows: hit, rowCount: hit.length };
    }
    if (t.includes('select family_id from members')) return { rows: [{ family_id: 'fam-1' }], rowCount: 1 };
    if (t.startsWith('insert into automation_step_runs')) {
      const literal = t.includes("'dry_run', $3");
      inserts.push({ table: 'step_run', status: literal ? 'dry_run' : String(params[2]), stepId: String(params[1]), rendered: JSON.parse(String(literal ? params[2] : params[3])) });
      return { rows: [], rowCount: 0 };
    }
    if (t.startsWith('update automation_enrollments set context')) return { rows: [], rowCount: 0 };
    if (/payment_splits|payer_payment_methods/.test(t)) return { rows: [], rowCount: 0 }; // no split payments here
    throw new Error('unexpected query: ' + t.slice(0, 80));
  };
  return { db: { query }, inserts };
}

function recordingEmail() {
  const calls: EmailMessage[] = [];
  let n = 0;
  const sender = async (msg: EmailMessage) => { calls.push(msg); return { providerMessageId: 'em_' + (++n) }; };
  return { sender, calls };
}

const ENGINE_INPUT: AutomationInput = { trigger: 'membership_start', locationId: 'waunakee', familyId: 'fam-1', memberId: 'mem-1' };

test('an email step fans out to BOTH the primary and the secondary address', async () => {
  const email = recordingEmail();
  const a = engineDb({ guardian: { email: 'primary@example.test', phone: null, secondary_email: 'second@example.test' } });
  const deps: AutomationDeliveryDeps = { env: ON_ENV, emailSender: email.sender };
  const res = await fireAutomation(a.db, ENGINE_INPUT, deps);

  assert.equal(res.sent, true);
  assert.equal(email.calls.length, 2);
  assert.deepEqual(email.calls.map(c => c.to).sort(), ['primary@example.test', 'second@example.test']);

  const run = a.inserts.find(i => i.table === 'step_run' && i.stepId === 'step-e1');
  assert.equal(run?.status, 'sent');
  assert.equal(run?.rendered?.recipientCount, 2);
  assert.deepEqual(run?.rendered?.providerMessageIds, ['em_1', 'em_2']);
  // Still leak-safe: no address lands on the persisted row.
  assert.equal(JSON.stringify(a.inserts).includes('primary@example.test'), false);
  assert.equal(JSON.stringify(a.inserts).includes('second@example.test'), false);
});

test('one suppressed address is dropped while the OTHER still sends', async () => {
  const email = recordingEmail();
  const logs: unknown[] = [];
  // The primary opted out (prior STOP/unsubscribe); the secondary has not.
  const a = engineDb({
    guardian: { email: 'primary@example.test', phone: null, secondary_email: 'second@example.test' },
    suppressed: new Set(['primary@example.test']),
  });
  const res = await fireAutomation(a.db, ENGINE_INPUT, { env: ON_ENV, emailSender: email.sender, log: (e: unknown) => logs.push(e) });

  assert.equal(res.sent, true);
  // Only the un-suppressed secondary reached a provider.
  assert.equal(email.calls.length, 1);
  assert.equal(email.calls[0].to, 'second@example.test');
  const run = a.inserts.find(i => i.table === 'step_run' && i.stepId === 'step-e1');
  assert.equal(run?.status, 'sent');
  assert.equal(run?.rendered?.recipientCount, 1);
  assert.equal(run?.rendered?.suppressedCount, 1);
  // A suppression is expected policy — no alert raised.
  assert.equal(logs.length, 0);
});

test('every address suppressed ⇒ a quiet skip, nothing sent, no alert', async () => {
  const email = recordingEmail();
  const logs: unknown[] = [];
  const a = engineDb({
    guardian: { email: 'primary@example.test', phone: null, secondary_email: 'second@example.test' },
    suppressed: new Set(['primary@example.test', 'second@example.test']),
  });
  const res = await fireAutomation(a.db, ENGINE_INPUT, { env: ON_ENV, emailSender: email.sender, log: (e: unknown) => logs.push(e) });

  assert.equal(res.sent, false);
  assert.equal(email.calls.length, 0);
  const run = a.inserts.find(i => i.table === 'step_run' && i.stepId === 'step-e1');
  assert.equal(run?.status, 'skipped');
  assert.equal(run?.rendered?.reason, 'recipient_suppressed');
  assert.equal(logs.length, 0);
});

// ---------------------------------------------------------------------------
// The transactional path (receipt) also fans out.
// ---------------------------------------------------------------------------

function txSenders() {
  const emails: EmailMessage[] = [];
  const sms: SmsMessage[] = [];
  let n = 0;
  const emailSender = async (msg: EmailMessage) => { emails.push(msg); return { providerMessageId: 'em_' + (++n) }; };
  const smsSender = async (msg: SmsMessage) => { sms.push(msg); return { providerMessageId: 'sm_1' }; };
  return { emailSender, smsSender, emails, sms };
}

const TX_ON = {
  AUTOMATION_DELIVERY_ENABLED: '1',
  EMAIL_DELIVERY_ENABLED: '1',
  SMS_DELIVERY_ENABLED: '1',
  OUTBOUND_MODE: 'live',
  QUIET_HOURS_START: '00:00',
  QUIET_HOURS_END: '00:00',
  RESEND_FROM_LVLUP: 'LVLUP <noreply@mail.lvlupma.com>',
};
const RECEIPT = {
  brand: 'lvlup' as const, locationId: 'waunakee', locationName: 'Waunakee', amountCents: 6000,
  on: '2026-12-02', invoiceNumber: 'inv-1', transactionId: 'txn_1', last4: 'XXXX4242',
};

/** A suppression-aware checkSuppressed dep over an in-memory set. */
function checkSuppressed(suppressed: Set<string>) {
  return (_channel: 'email' | 'sms', address: string) => suppressed.has(address.trim().toLowerCase());
}

test('a receipt fans out to both the primary and the secondary email', async () => {
  const s = txSenders();
  const deps: TransactionalDeps = { env: TX_ON, emailSender: s.emailSender, smsSender: s.smsSender };
  const payer: Recipient = { emails: ['primary@example.test', 'second@example.test'], phone: '+16085551234' };
  const result = await sendReceipt(deps, { payer, charge: RECEIPT });

  assert.equal(result.status, 'sent');
  assert.equal(result.channel, 'email');
  assert.equal(s.emails.length, 2);
  assert.deepEqual(s.emails.map(e => e.to).sort(), ['primary@example.test', 'second@example.test']);
  assert.equal(s.sms.length, 0); // email deliverable ⇒ no SMS fallback
});

test('a receipt with one suppressed address still reaches the other', async () => {
  const s = txSenders();
  const deps: TransactionalDeps = {
    env: TX_ON, emailSender: s.emailSender, smsSender: s.smsSender,
    checkSuppressed: checkSuppressed(new Set(['primary@example.test'])),
  };
  const payer: Recipient = { emails: ['primary@example.test', 'second@example.test'] };
  const result = await sendReceipt(deps, { payer, charge: RECEIPT });

  assert.equal(result.status, 'sent');
  assert.equal(s.emails.length, 1);
  assert.equal(s.emails[0].to, 'second@example.test');
});

test('a receipt with every address suppressed ⇒ suppressed, nothing sent', async () => {
  const s = txSenders();
  const deps: TransactionalDeps = {
    env: TX_ON, emailSender: s.emailSender, smsSender: s.smsSender,
    checkSuppressed: checkSuppressed(new Set(['primary@example.test', 'second@example.test'])),
  };
  const payer: Recipient = { emails: ['primary@example.test', 'second@example.test'] };
  const result = await sendReceipt(deps, { payer, charge: RECEIPT });

  assert.equal(result.status, 'suppressed');
  assert.equal(s.emails.length, 0);
  // Suppression is a hard email opt-out — it does NOT fall back to SMS.
  assert.equal(s.sms.length, 0);
});

test('a receipt with only a single `email` (no fan-out list) behaves exactly as before', async () => {
  const s = txSenders();
  const deps: TransactionalDeps = { env: TX_ON, emailSender: s.emailSender, smsSender: s.smsSender };
  const payer: Recipient = { email: 'parent@example.com', phone: '+16085551234' };
  const result = await sendReceipt(deps, { payer, charge: RECEIPT });

  assert.equal(result.status, 'sent');
  assert.equal(s.emails.length, 1);
  assert.equal(s.emails[0].to, 'parent@example.com');
});
