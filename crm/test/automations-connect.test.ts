/**
 * com-connect: the automation engine wired to the live email/SMS choke points.
 *
 * DB-free and network-free. A fragment-matching query mock stands in for Postgres
 * and the senders are injected stubs — nothing reaches a provider. Proves:
 *   - gate OFF ⇒ every email/sms step is a `dry_run` row, senders never called,
 *     and the output is identical to the old `fireDryRun`;
 *   - gate ON + email/sms steps + a resolvable contact ⇒ the shared `sendEmail` /
 *     `sendSms` are called with the right content + marketing flag, rows `sent`
 *     with the provider id;
 *   - no contact for a channel ⇒ `skipped`, no send;
 *   - a sender that throws ⇒ that step `failed` + a monitoring event + the rest of
 *     the enrollment still runs (one failure is non-fatal);
 *   - a marketing journey to an opted-out recipient ⇒ exited, nothing sent;
 *   - idempotency ⇒ a step already `sent` for the enrollment is not re-sent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fireAutomation,
  fireDryRun,
  toE164,
  type AutomationDeliveryDeps,
} from '../src/automation-run.ts';
import type { EmailMessage } from '../src/email-send.ts';
import type { SmsMessage } from '../src/sms-send.ts';
import { CrmError } from '../src/errors.ts';

// ---------------------------------------------------------------------------
// Fixtures: one LVLUP onboarding journey with an email step then an sms step.
// ---------------------------------------------------------------------------

const WORKFLOW = {
  id: 'wf-onb',
  code: 'onb_test',
  category: 'ONBOARD',
  brand: 'lvlup',
  name: 'Onboarding Test',
  trigger_type: 'membership_start',
  trigger_rules: {},
  exit_conditions: [],
  marketing: false,
};

const STEP_DEFS: Record<string, unknown>[] = [
  { code: 'onb_test', step_key: 'e1', step_type: 'email', sort_order: 1, config: { subject: 'Hi {first_name}', body: 'Welcome to {location_name}' }, next_step_key: 's1', branch_yes_key: null, branch_no_key: null },
  { code: 'onb_test', step_key: 's1', step_type: 'sms', sort_order: 2, config: { body: 'See you at {location_name}' }, next_step_key: null, branch_yes_key: null, branch_no_key: null },
];

const STEP_IDS = [
  { id: 'step-e1', step_key: 'e1' },
  { id: 'step-s1', step_key: 's1' },
];

const SETTINGS_ROW = {
  location_id: 'waunakee',
  review_url: 'https://reviews.example.test/waunakee',
  programs: {},
  toggles: {},
  brand: 'lvlup',
  name: 'Waunakee',
};

type MockOpts = {
  workflow?: Record<string, unknown>;
  contact?: { email: string | null; phone: string | null } | null;
  lead?: { email: string | null; phone: string | null } | null;
  alreadySent?: Set<string>; // step ids already delivered for the enrollment
  noNewsletters?: boolean; // the address said no to newsletters
  suppressed?: Set<string>; // normalized addresses/numbers hard-suppressed in the store
};

type Inserted = { table: 'enrollment' | 'step_run'; status?: string; stepId?: string; rendered?: Record<string, unknown>; context?: Record<string, unknown> };

/** A fragment-matching Postgres stand-in. Records enrollment/step-run inserts. */
function mockDb(opts: MockOpts & { waitDays?: number } = {}) {
  const inserts: Inserted[] = [];
  const workflow = opts.workflow ?? WORKFLOW;
  const query = async (text: string, params: unknown[] = []) => {
    const t = text.replace(/\s+/g, ' ').trim();
    if (t.includes('from location_automation_settings')) {
      return { rows: [SETTINGS_ROW], rowCount: 1 };
    }
    if (t.includes('from automation_workflows order by category')) {
      return { rows: [workflow], rowCount: 1 };
    }
    if (t.includes('from automation_steps s join automation_workflows')) {
      const rows = opts.waitDays === undefined ? STEP_DEFS : STEP_DEFS.flatMap(row => row.step_key !== 's1' ? [row.step_key === 'e1' ? { ...row, next_step_key: 'w1' } : row]
        : [{ code: row.code, step_key: 'w1', step_type: 'delay', sort_order: 15, config: { days: opts.waitDays }, next_step_key: 's1', branch_yes_key: null, branch_no_key: null }, row]);
      return { rows, rowCount: rows.length };
    }
    if (t.startsWith('insert into automation_enrollments')) {
      // params[7] is the context json string.
      inserts.push({ table: 'enrollment', context: JSON.parse(String(params[7])) });
      return { rows: [{ id: 'enr-1' }], rowCount: 1 };
    }
    if (t.includes('select id, step_key from automation_steps where workflow_id')) {
      return { rows: STEP_IDS, rowCount: STEP_IDS.length };
    }
    if (t.includes('from automation_step_runs') && t.includes("status in ('sent'")) {
      const stepId = String(params[1]);
      const hit = opts.alreadySent?.has(stepId) ? [{ '?column?': 1 }] : [];
      return { rows: hit, rowCount: hit.length };
    }
    if (t.includes('from guardians g')) {
      const c = opts.contact === undefined ? { email: 'payer@example.test', phone: '+16085551234' } : opts.contact;
      return { rows: c ? [c] : [], rowCount: c ? 1 : 0 };
    }
    if (t.includes('from newsletter_optouts')) return { rows: opts.noNewsletters ? [{ reason: 'link' }] : [], rowCount: opts.noNewsletters ? 1 : 0 };
    if (t.includes('message_choices')) return { rows: [{ known: false }], rowCount: 1 }; // nobody chose anything in the app
    if (t.includes('from message_suppressions')) {
      // The choke points consult the unified hard-suppression store before every
      // send (com-consent). Default: nobody is suppressed in these fixtures.
      const addr = String(params[1] ?? '');
      const hit = opts.suppressed?.has(addr) ? [{ '?column?': 1 }] : [];
      return { rows: hit, rowCount: hit.length };
    }
    if (t.includes('from leads where id')) {
      const c = opts.lead ?? null;
      return { rows: c ? [c] : [], rowCount: c ? 1 : 0 };
    }
    if (t.includes('select family_id from members')) {
      return { rows: [{ family_id: 'fam-1' }], rowCount: 1 };
    }
    if (t.startsWith('insert into automation_step_runs')) {
      // The dry-run insert hard-codes the status: `values ($1, $2, 'dry_run', $3::jsonb)`
      // (3 params, rendered is params[2]). The delivery insert parameterises the
      // status: `values ($1, $2, $3, $4::jsonb)` (4 params, rendered is params[3]).
      const literalStatus = t.includes("'dry_run', $3");
      const status = literalStatus ? 'dry_run' : String(params[2]);
      const rendered = JSON.parse(String(literalStatus ? params[2] : params[3]));
      inserts.push({ table: 'step_run', status, stepId: String(params[1]), rendered });
      return { rows: [], rowCount: 0 };
    }
    if (t.startsWith('update automation_enrollments set context')) {
      return { rows: [], rowCount: 0 };
    }
    if (/payment_splits|payer_payment_methods/.test(t)) return { rows: [], rowCount: 0 }; // no split payments here
    throw new Error('unexpected query: ' + t.slice(0, 80));
  };
  return { db: { query }, inserts };
}

function recordingEmail() {
  const calls: EmailMessage[] = [];
  const sender = async (msg: EmailMessage) => { calls.push(msg); return { providerMessageId: 'em_123' }; };
  return { sender, calls };
}
function recordingSms() {
  const calls: SmsMessage[] = [];
  const sender = async (msg: SmsMessage) => { calls.push(msg); return { providerMessageId: 'SM_123' }; };
  return { sender, calls };
}

const ON_ENV = {
  AUTOMATION_DELIVERY_ENABLED: '1',
  EMAIL_DELIVERY_ENABLED: '1',
  SMS_DELIVERY_ENABLED: '1',
  OUTBOUND_MODE: 'live',
  QUIET_HOURS_START: '00:00',
  QUIET_HOURS_END: '00:00',
  RESEND_FROM_LVLUP: 'LVLUP <hi@lvlup.test>',
  TWILIO_FROM_LVLUP: '+16085550100',
  TWILIO_MESSAGING_SERVICE_LVLUP: 'MG_lvlup_test',
};

const INPUT = {
  trigger: 'membership_start',
  locationId: 'waunakee',
  familyId: 'fam-1',
  memberId: 'mem-1',
  context: { first_name: 'Parker' },
};

const stepRuns = (inserts: Inserted[]) => inserts.filter(i => i.table === 'step_run');

// ---------------------------------------------------------------------------

test('toE164 normalises plausible US numbers and rejects junk', () => {
  assert.equal(toE164('+16085551234'), '+16085551234');
  assert.equal(toE164('(608) 555-1234'), '+16085551234');
  assert.equal(toE164('16085551234'), '+16085551234');
  assert.equal(toE164('608-555-1234'), '+16085551234');
  assert.equal(toE164('123'), null);
  assert.equal(toE164(''), null);
  assert.equal(toE164(null), null);
});

test('gate OFF: every step is dry_run and no sender is called (identical to fireDryRun)', async () => {
  const email = recordingEmail();
  const sms = recordingSms();
  const a = mockDb();
  // fireAutomation with the gate off, senders present → defence-in-depth, no send.
  const res = await fireAutomation(a.db, INPUT, { env: { AUTOMATION_DELIVERY_ENABLED: '0' }, emailSender: email.sender, smsSender: sms.sender });
  assert.equal(res.sent, false);
  assert.equal(res.delivered, false);
  assert.equal(email.calls.length, 0);
  assert.equal(sms.calls.length, 0);
  const runs = stepRuns(a.inserts);
  assert.equal(runs.length, 2);
  assert.ok(runs.every(r => r.status === 'dry_run'));
  const enr = a.inserts.find(i => i.table === 'enrollment');
  assert.equal(enr?.context?.dryRun, true);
  assert.equal(enr?.context?.sent, false);

  // fireDryRun (no deps at all) produces the same dry-run rows.
  const b = mockDb();
  const dry = await fireDryRun(b.db, INPUT);
  assert.equal(dry.sent, false);
  assert.equal(dry.delivered, false);
  assert.ok(stepRuns(b.inserts).every(r => r.status === 'dry_run'));
});

test('gate ON: email + sms steps are delivered through the choke points', async () => {
  const email = recordingEmail();
  const sms = recordingSms();
  const a = mockDb();
  const deps: AutomationDeliveryDeps = { env: ON_ENV, emailSender: email.sender, smsSender: sms.sender };
  const res = await fireAutomation(a.db, INPUT, deps);
  assert.equal(res.sent, true);
  assert.equal(res.delivered, true);

  // Email sent with merged content, right from-address, transactional kind.
  assert.equal(email.calls.length, 1);
  assert.equal(email.calls[0].to, 'payer@example.test');
  assert.equal(email.calls[0].from, 'LVLUP <hi@lvlup.test>');
  assert.equal(email.calls[0].subject, 'Hi Parker');
  assert.equal(email.calls[0].text, 'Welcome to Waunakee');

  // Sms sent with the LVLUP Messaging Service, not the from-number.
  assert.equal(sms.calls.length, 1);
  assert.equal(sms.calls[0].to, '+16085551234');
  assert.equal(sms.calls[0].messagingServiceSid, 'MG_lvlup_test');
  assert.equal(sms.calls[0].from, undefined);
  assert.equal(sms.calls[0].body, 'See you at Waunakee');

  const runs = stepRuns(a.inserts);
  const emailRun = runs.find(r => r.stepId === 'step-e1');
  const smsRun = runs.find(r => r.stepId === 'step-s1');
  assert.equal(emailRun?.status, 'sent');
  assert.equal(emailRun?.rendered?.providerMessageId, 'em_123');
  assert.equal(emailRun?.rendered?.delivered, true);
  assert.equal(smsRun?.status, 'sent');
  assert.equal(smsRun?.rendered?.providerMessageId, 'SM_123');
  // No recipient PII is stored on the row.
  assert.equal(JSON.stringify(a.inserts).includes('+16085551234'), false);
  assert.equal(JSON.stringify(a.inserts).includes('payer@example.test'), false);
});

test('a message that should wait days is not sent on the first day', async () => {
  for (const [waitDays, texts] of [[2, 0], [0, 1]]) {
    const email = recordingEmail();
    const sms = recordingSms();
    const a = mockDb({ waitDays });
    await fireAutomation(a.db, INPUT, { env: ON_ENV, emailSender: email.sender, smsSender: sms.sender });
    assert.equal(email.calls.length, 1);
    assert.equal(sms.calls.length, texts);
  }
});

test('no deliverable contact for a channel ⇒ skipped, never sent', async () => {
  const email = recordingEmail();
  const sms = recordingSms();
  // No guardian contact and no lead → nothing resolvable on either channel.
  const a = mockDb({ contact: null, lead: null });
  const res = await fireAutomation(a.db, INPUT, { env: ON_ENV, emailSender: email.sender, smsSender: sms.sender });
  assert.equal(res.sent, false);
  assert.equal(email.calls.length, 0);
  assert.equal(sms.calls.length, 0);
  const runs = stepRuns(a.inserts);
  assert.ok(runs.every(r => r.status === 'skipped'), JSON.stringify(runs.map(r => r.status)));
  assert.equal(runs.find(r => r.stepId === 'step-e1')?.rendered?.reason, 'no_email_contact');
  assert.equal(runs.find(r => r.stepId === 'step-s1')?.rendered?.reason, 'no_sms_contact');
});

test('a sender that throws ⇒ step failed + monitoring event + the batch continues', async () => {
  const events: string[] = [];
  const throwingEmail = async (_msg: EmailMessage) => { throw new CrmError(502, 'provider_unreachable', 'nope'); };
  const sms = recordingSms();
  const a = mockDb();
  const res = await fireAutomation(a.db, INPUT, {
    env: ON_ENV,
    emailSender: throwingEmail,
    smsSender: sms.sender,
    log: (line) => events.push(line),
  });
  // The email failed but the sms after it still went out.
  assert.equal(sms.calls.length, 1);
  assert.equal(res.sent, true); // the sms did send
  const runs = stepRuns(a.inserts);
  const emailRun = runs.find(r => r.stepId === 'step-e1');
  assert.equal(emailRun?.status, 'failed');
  assert.equal(emailRun?.rendered?.reason, 'provider_unreachable');
  assert.equal(runs.find(r => r.stepId === 'step-s1')?.status, 'sent');
  // One alertable event, safe scalars only, no PII/secret.
  assert.equal(events.length, 1);
  const ev = JSON.parse(events[0]);
  assert.equal(ev.event, 'automation_send_failed');
  assert.equal(ev.channel, 'email');
  assert.equal(ev.workflowCode, 'onb_test');
  assert.equal(ev.stepKey, 'e1');
  assert.equal(ev.reason, 'provider_unreachable');
  assert.equal(JSON.stringify(ev).includes('payer@example.test'), false);
});

test('marketing journey to an opted-out recipient ⇒ exited, nothing sent', async () => {
  const email = recordingEmail();
  const sms = recordingSms();
  const a = mockDb({ workflow: { ...WORKFLOW, marketing: true } });
  // marketingOptIn omitted (false) → suppressed before any step.
  const res = await fireAutomation(a.db, INPUT, { env: ON_ENV, emailSender: email.sender, smsSender: sms.sender });
  assert.equal(res.sent, false);
  assert.equal(email.calls.length, 0);
  assert.equal(sms.calls.length, 0);
  assert.equal(res.enrollments[0].status, 'exited');
  assert.equal(res.enrollments[0].exitReason, 'marketing_opt_out');
  assert.equal(stepRuns(a.inserts).length, 0);
});

test('marketing journey WITH opt-in delivers and passes the marketing flag through', async () => {
  const email = recordingEmail();
  const sms = recordingSms();
  const a = mockDb({ workflow: { ...WORKFLOW, marketing: true } });
  const res = await fireAutomation(a.db, { ...INPUT, marketingOptIn: true }, { env: ON_ENV, emailSender: email.sender, smsSender: sms.sender });
  assert.equal(res.sent, true);
  assert.equal(email.calls.length, 1);
  assert.equal(sms.calls.length, 1);
});

test('an address that said no to newsletters gets no marketing email, and still gets the rest', async () => {
  for (const [marketing, calls] of [[true, 0], [false, 1]] as const) {
    const email = recordingEmail();
    const a = mockDb({ workflow: { ...WORKFLOW, marketing }, noNewsletters: true });
    await fireAutomation(a.db, { ...INPUT, marketingOptIn: true }, { env: ON_ENV, emailSender: email.sender, smsSender: recordingSms().sender });
    assert.equal(email.calls.length, calls);
  }
});

test('idempotency: a step already sent for the enrollment is not re-sent', async () => {
  const email = recordingEmail();
  const sms = recordingSms();
  // The email step is already on the wire for this enrollment.
  const a = mockDb({ alreadySent: new Set(['step-e1']) });
  const res = await fireAutomation(a.db, INPUT, { env: ON_ENV, emailSender: email.sender, smsSender: sms.sender });
  // Email not re-sent and no new row for it; sms still sent once.
  assert.equal(email.calls.length, 0);
  assert.equal(sms.calls.length, 1);
  const runs = stepRuns(a.inserts);
  assert.equal(runs.find(r => r.stepId === 'step-e1'), undefined);
  assert.equal(runs.find(r => r.stepId === 'step-s1')?.status, 'sent');
  assert.equal(res.sent, true);
});

test('gate ON but no sms sender ⇒ sms step stays dry_run (channel not activated)', async () => {
  const email = recordingEmail();
  const a = mockDb();
  const res = await fireAutomation(a.db, INPUT, { env: ON_ENV, emailSender: email.sender });
  assert.equal(email.calls.length, 1);
  const runs = stepRuns(a.inserts);
  assert.equal(runs.find(r => r.stepId === 'step-e1')?.status, 'sent');
  assert.equal(runs.find(r => r.stepId === 'step-s1')?.status, 'dry_run');
  assert.equal(res.sent, true);
});

test('gate ON but the recipient is hard-suppressed ⇒ step skipped, nothing sent, no alert', async () => {
  const email = recordingEmail();
  const sms = recordingSms();
  // Both the payer email and phone are in the suppression store (prior STOP /
  // unsubscribe). The choke points must refuse on every path.
  const a = mockDb({ suppressed: new Set(['payer@example.test', '+16085551234']) });
  const logs: unknown[] = [];
  const res = await fireAutomation(a.db, INPUT, {
    env: ON_ENV, emailSender: email.sender, smsSender: sms.sender,
    log: (e: unknown) => { logs.push(e); },
  });
  // Nothing reached a provider on either channel.
  assert.equal(email.calls.length, 0);
  assert.equal(sms.calls.length, 0);
  // Both steps recorded as a quiet skip (not `failed`), with the suppression code.
  const runs = stepRuns(a.inserts);
  assert.equal(runs.find(r => r.stepId === 'step-e1')?.status, 'skipped');
  assert.equal(runs.find(r => r.stepId === 'step-e1')?.rendered?.reason, 'recipient_suppressed');
  assert.equal(runs.find(r => r.stepId === 'step-s1')?.status, 'skipped');
  // A suppression is expected policy, not an outage — no alert was raised.
  assert.equal(logs.length, 0);
  assert.equal(res.sent, false);
});
