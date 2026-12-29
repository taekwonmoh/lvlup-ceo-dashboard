/**
 * Enrollment runner for form, cancel, and invite triggers.
 *
 * `fireAutomation` plans matching workflows, writes the enrollment and its
 * `automation_step_runs`, and — ONLY when live delivery is both gated on
 * (`AUTOMATION_DELIVERY_ENABLED === '1'`) and given concrete senders — puts the
 * email/SMS steps on the wire through the outbound queue (`deliverOutbound`),
 * which calls the shared `sendEmail` / `sendSms` choke points. It never talks
 * to a provider directly. The channel flags EMAIL_DELIVERY_ENABLED and
 * SMS_DELIVERY_ENABLED must also be on; otherwise the step stays a dry run.
 *
 * `fireDryRun` is the historical entry point. It delegates to `fireAutomation`
 * with NO delivery deps, so its output is byte-for-byte the old dry-run: every
 * step row is `status:'dry_run'`, nothing touches the network, and the shape is
 * `{ sent:false, delivered:false, enrollments }`. The real-delivery path is purely
 * additive — with the gate off (the default) or no senders injected, this file
 * behaves exactly as it did before.
 *
 * Delivery posture:
 *   - Gate is defence-in-depth. The senders self-gate on the SAME flag, so even a
 *     mis-wired caller cannot send while `AUTOMATION_DELIVERY_ENABLED !== '1'`.
 *   - A marketing-suppressed enrollment already exits before any step, so consent
 *     for a marketing journey is honoured before a send is ever considered. The
 *     correct marketing flag is still passed into the sender so the choke point's
 *     own consent check stays consistent.
 *   - A step with no deliverable contact for its channel is recorded `skipped`
 *     (never sent). A send that throws is caught, recorded `failed` with a short
 *     reason code, and an alertable monitoring event is emitted; one failed step
 *     never aborts the rest of the enrollment or the batch.
 *   - A step already `sent`/`delivered` for the same enrollment is never re-sent.
 */
import { CrmError } from './errors.ts';
import { ownsCards } from './payer-scope.ts';
import type { Sql } from './query.ts';
import { suppressionCheckFor } from './message-suppressions.ts';
import { newslettersStopped } from './newsletter-optouts.ts';
import { REVIEW_URL } from './review-link.ts';
import { recordAutomationTag } from './tag-effects.ts';
import { reportAutomationSendFailure, type AlertLog } from './monitoring.ts';
import {
  emailDeliveryEnabled,
  fromAddressFor,
  isValidEmail,
  type EmailSender,
  type SendEmailEnv,
  type FromAddressEnv,
} from './email-send.ts';
import {
  isValidE164,
  type SmsSender,
  type SendSmsEnv,
  type SmsFromEnv,
} from './sms-send.ts';
import { sendMemberNotice, type NoticeResult } from './member-notices.ts';
import { recipientKey } from './outbound.ts';
import { featureOn } from './feature-flags.ts';
import {
  matchingWorkflows,
  planEnrollment,
  marketingSuppressed,
  type AutomationStep,
  type AutomationWorkflow,
  type LocationAutomationSettings,
  type MergeContext,
  type PlannedEnrollment,
  type PlannedStep,
  type StepType,
  type TriggerType,
} from './automations.ts';

type StoredWorkflow = AutomationWorkflow & { id: string };

async function loadWorkflows(db: Sql): Promise<StoredWorkflow[]> {
  const workflows = await db.query(
    `select id, code, category, brand, name, trigger_type, trigger_rules, exit_conditions, marketing
     from automation_workflows order by category, code`,
  );
  const steps = await db.query(
    `select w.code, s.step_key, s.step_type, s.sort_order, s.config, s.next_step_key, s.branch_yes_key, s.branch_no_key
     from automation_steps s join automation_workflows w on w.id = s.workflow_id
     order by s.sort_order`,
  );
  const grouped = new Map<string, AutomationStep[]>();
  for (const row of steps.rows) {
    const list = grouped.get(String(row.code)) || [];
    list.push({
      stepKey: String(row.step_key),
      stepType: String(row.step_type) as StepType,
      sortOrder: Number(row.sort_order),
      config: (row.config || {}) as Record<string, unknown>,
      nextStepKey: row.next_step_key ? String(row.next_step_key) : null,
      branchYesKey: row.branch_yes_key ? String(row.branch_yes_key) : null,
      branchNoKey: row.branch_no_key ? String(row.branch_no_key) : null,
    });
    grouped.set(String(row.code), list);
  }
  return workflows.rows.map(row => ({
    id: String(row.id),
    code: String(row.code),
    category: String(row.category),
    brand: row.brand as 'lvlup' | 'goninja' | 'shared',
    name: String(row.name),
    trigger: String(row.trigger_type) as TriggerType,
    rules: (row.trigger_rules || {}) as Record<string, unknown>,
    exits: Array.isArray(row.exit_conditions) ? row.exit_conditions.map(String) : [],
    steps: grouped.get(String(row.code)) || [],
    marketing: row.marketing === true,
  }));
}

async function loadSettings(db: Sql, locationId: string): Promise<LocationAutomationSettings> {
  const row = await db.query(
    `select s.location_id, ${REVIEW_URL}, s.programs, s.toggles, l.brand::text as brand, l.name
     from location_automation_settings s
     join locations l on l.id = s.location_id
     where s.location_id = $1`,
    [locationId],
  );
  if (!row.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const found = row.rows[0];
  return {
    locationId: String(found.location_id),
    brand: found.brand === 'goninja' ? 'goninja' : 'lvlup',
    locationName: String(found.name),
    reviewUrl: String(found.review_url || ''),
    programs: (found.programs || {}) as Record<string, boolean>,
    toggles: (found.toggles || {}) as Record<string, boolean>,
  };
}

export async function familyMarketingOptIn(db: Sql, familyId: string | null): Promise<boolean> {
  if (!familyId) return false;
  const row = await db.query(
    `select exists (
       select 1
       from notification_preferences np
       join guardian_families gf on gf.guardian_id = np.guardian_id
       where gf.family_id = $1
         and np.marketing = true
         and np.marketing_revoked_at is null
     ) as opted_in`,
    [familyId],
  );
  return row.rows[0]?.opted_in === true;
}

/**
 * The environment the delivery path reads: the shared delivery gate plus the
 * non-secret from identities. Secrets (API key / auth token) never appear here —
 * they live captured inside the injected senders.
 */
export type AutomationDeliveryEnv = SendEmailEnv & SendSmsEnv & FromAddressEnv & SmsFromEnv & {
  EMAIL_DELIVERY_ENABLED?: string;
  SMS_DELIVERY_ENABLED?: string;
  QUIET_HOURS_START?: string;
  QUIET_HOURS_END?: string;
};

/**
 * What `fireAutomation` needs to actually deliver. All optional: with none of it,
 * or with the gate off, every email/sms step stays a dry-run row and nothing sends.
 */
export type AutomationDeliveryDeps = {
  env?: AutomationDeliveryEnv;
  /** Concrete email transport (e.g. `resendSender({ apiKey })`). */
  emailSender?: EmailSender;
  /** Concrete SMS transport (e.g. `twilioSender({ ... })`). */
  smsSender?: SmsSender;
  /** Monitoring sink for send-failure events. Defaults to `console.error`. */
  log?: AlertLog;
};

export type AutomationInput = {
  trigger: string;
  locationId: string;
  leadId?: string | null;
  memberId?: string | null;
  familyId?: string | null;
  /** Matches automation trigger_rules.source (meta_ad, google_ad, …). */
  source?: string | null;
  marketingOptIn?: boolean;
  context?: MergeContext;
};

export type EnrollmentResult = { code: string; status: string; exitReason: string | null; tags: string[] };

/**
 * Normalise a stored phone to E.164, or `null` when it cannot be made valid. A
 * conservative US-centric pass: keep an already-valid `+…`, add `+1` to a bare
 * 10-digit number, and `+` to an `1`-led 11-digit number. Anything else is treated
 * as "no deliverable number" rather than guessed at.
 */
export function toE164(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isValidE164(trimmed)) return trimmed;
  const digits = trimmed.replace(/[^\d]/g, '');
  let candidate: string | null = null;
  if (digits.length === 10) candidate = '+1' + digits;
  else if (digits.length === 11 && digits.startsWith('1')) candidate = '+' + digits;
  return candidate && isValidE164(candidate) ? candidate : null;
}

/**
 * Resolve the family a contact lookup should use (direct, or via the member).
 *
 * Exported so the transactional-message module (`transactional.ts`) resolves a
 * payer from a charge's `memberId` through the SAME path the automation engine
 * uses — one definition of "who is the payer for this member".
 */
export async function resolveFamilyId(db: Sql, input: AutomationInput): Promise<string | null> {
  if (input.familyId) return input.familyId;
  if (input.memberId) {
    const row = await db.query(`select family_id from members where id = $1`, [input.memberId]);
    const familyId = row.rows[0]?.family_id;
    return familyId ? String(familyId) : null;
  }
  return null;
}

/** A resolved contact: the channels on file. `secondaryEmail` is the optional extra
 *  email that also receives email comms (migration 034); the phone stays single. */
type Contact = {
  email: string | null; phone: string | null; secondaryEmail: string | null;
  /** The other payer, where two payers share the family. They get school messages too. */
  others?: Array<{ email: string | null; phone: string | null }>;
};

/**
 * A family's first contact: the payer, or else the guardian who was added first. `familyEmailsFor`
 * asks this very question again for a family where two of them were added at the same moment, so
 * the two never name different people.
 */
const FIRST_GUARDIAN = `select g.email, g.phone, g.secondary_email
       from guardians g
       join guardian_families gf on gf.guardian_id = g.id
      where gf.family_id = $1
      order by case gf.role when 'payer' then 0 else 1 end, g.created_at
      limit 1`;

/** The payer guardian's email/phone for a family, falling back to any guardian. */
async function familyContact(db: Sql, familyId: string): Promise<Contact> {
  const row = await db.query(FIRST_GUARDIAN, [familyId]);
  const found = row.rows[0];
  const others = (await db.query(
    `select distinct true as other_payer, g.email, g.phone from payment_splits s join payment_split_payers p on p.split_id = s.id
       join guardian_families gf on gf.family_id = s.family_id and gf.guardian_id = p.guardian_id join guardians g on g.id = p.guardian_id
      where s.family_id = $1 and (s.ends_on is null or s.after_end is null)`, [familyId],
  )).rows.filter(other => other.other_payer === true && other.email !== found?.email);
  return {
    ...(others.length ? { others: others.map(other => ({ email: other.email ? String(other.email) : null, phone: other.phone ? String(other.phone) : null })) } : {}),
    email: found?.email ? String(found.email) : null,
    phone: found?.phone ? String(found.phone) : null,
    secondaryEmail: found?.secondary_email ? String(found.secondary_email) : null,
  };
}

/** A lead's own email/phone. */
async function leadContact(db: Sql, leadId: string): Promise<Contact> {
  const row = await db.query(`select email, phone, secondary_email from leads where id = $1`, [leadId]);
  const found = row.rows[0];
  return {
    email: found?.email ? String(found.email) : null,
    phone: found?.phone ? String(found.phone) : null,
    secondaryEmail: found?.secondary_email ? String(found.secondary_email) : null,
  };
}

/**
 * Resolve a deliverable recipient for one channel. Prefers the family payer, then
 * the lead. Returns a validated address (`isValidEmail`) or an E.164 number, or
 * `null` when there is no deliverable contact for that channel (→ the step is
 * skipped, never sent).
 *
 * Exported so the transactional-message module (`transactional.ts`) reuses the
 * exact same payer-first lookup and E.164 normalisation — a receipt and a
 * sequence email land on the same resolved address.
 */
export async function resolveRecipient(
  db: Sql,
  channel: 'email' | 'sms',
  input: AutomationInput,
  familyId: string | null,
): Promise<string | null> {
  const sources: Contact[] = [];
  if (familyId) sources.push(await familyContact(db, familyId));
  if (input.leadId) sources.push(await leadContact(db, input.leadId));
  for (const source of sources) {
    if (channel === 'email') {
      if (source.email && isValidEmail(source.email)) return source.email.trim();
    } else {
      const e164 = toE164(source.phone);
      if (e164) return e164;
    }
  }
  return null;
}

/**
 * Resolve EVERY deliverable email address for a recipient — the primary plus any
 * secondary on file — primary first and de-duplicated (case-insensitively). This
 * is the fan-out counterpart of `resolveRecipient('email', …)`: where that returns
 * the first address, this returns all of them so an email is sent to a household's
 * primary AND secondary address.
 *
 * Same payer→lead precedence: the FIRST source that has any valid email wins, and
 * its primary+secondary are returned (a family payer is never mixed with a lead).
 * Returns `[]` when there is no deliverable email anywhere (→ the step is skipped).
 *
 * Per-address consent is NOT applied here — each returned address is checked
 * independently against the hard-suppression store by the choke point at send time,
 * so a suppressed secondary is dropped without suppressing the primary. Exported so
 * the transactional module fans out over the exact same set.
 */
export async function resolveEmailRecipients(
  db: Sql,
  input: AutomationInput,
  familyId: string | null,
): Promise<string[]> {
  const sources: Contact[] = [];
  if (familyId) sources.push(await familyContact(db, familyId));
  if (input.leadId) sources.push(await leadContact(db, input.leadId));
  for (const source of sources) {
    const out = emailsOf(source);
    // First source with at least one deliverable email wins (payer before lead).
    if (out.length) return out;
  }
  return [];
}

/** One contact's deliverable addresses: main, second, then the other payers. Each once, as typed. */
function emailsOf(source: { email: string | null; secondaryEmail: string | null; others?: Array<{ email: string | null }> }): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [source.email, source.secondaryEmail, ...(source.others || []).map(other => other.email)]) {
    if (raw && isValidEmail(raw)) {
      const addr = raw.trim();
      const key = addr.toLowerCase();
      if (!seen.has(key)) { seen.add(key); out.push(addr); }
    }
  }
  return out;
}

/**
 * `resolveEmailRecipients` for many families at once: for each family the same addresses in the
 * same order, asked in two queries however many families there are. A newsletter to a few hundred
 * families asked one family at a time took longer than a Worker waits.
 *
 * It reads what `familyContact` reads: the payer first, then the oldest guardian, and the other
 * payers of a split. Keep the two the same.
 *
 * One more query for each family where the first place is shared: two payers (or, with no payer,
 * two guardians) saved at the same moment, as an import saves them. Nothing says which of the two
 * is first, so the database answers with whichever it reads first, and that can differ between
 * this query and the one-family one. Such a family is asked the one-family question itself.
 */
export async function familyEmailsFor(db: Sql, familyIds: string[]): Promise<Map<string, string[]>> {
  const ids = [...new Set(familyIds)];
  const out = new Map<string, string[]>();
  if (!ids.length) return out;
  const firsts = (await db.query(
    `select f.id::text as family_id, g.email, g.secondary_email, coalesce(g.shared, false) as shared
       from unnest($1::uuid[]) as f(id)
       left join lateral (
         select gu.email, gu.secondary_email,
                count(*) over (partition by case gf.role when 'payer' then 0 else 1 end, gu.created_at) > 1 as shared
           from guardians gu
           join guardian_families gf on gf.guardian_id = gu.id
          where gf.family_id = f.id
          order by case gf.role when 'payer' then 0 else 1 end, gu.created_at
          limit 1
       ) g on true`,
    [ids],
  )).rows;
  for (const row of firsts) {
    if (row.shared !== true) continue;
    const first = (await db.query(FIRST_GUARDIAN, [String(row.family_id)])).rows[0];
    row.email = first?.email ?? null;
    row.secondary_email = first?.secondary_email ?? null;
  }
  const others = (await db.query(
    `select distinct s.family_id::text as family_id, g.email, g.phone from payment_splits s join payment_split_payers p on p.split_id = s.id
       join guardian_families gf on gf.family_id = s.family_id and gf.guardian_id = p.guardian_id join guardians g on g.id = p.guardian_id
      where s.family_id = any($1::uuid[]) and (s.ends_on is null or s.after_end is null)
      order by 1, 2, 3`,
    [ids],
  )).rows;
  const otherPayers = new Map<string, Record<string, any>[]>();
  for (const other of others) {
    const family = String(other.family_id);
    otherPayers.set(family, [...(otherPayers.get(family) || []), other]);
  }
  for (const row of firsts) {
    const family = String(row.family_id);
    out.set(family, emailsOf({
      email: row.email ? String(row.email) : null,
      secondaryEmail: row.secondary_email ? String(row.secondary_email) : null,
      others: (otherPayers.get(family) || []).filter(other => other.email !== row.email)
        .map(other => ({ email: other.email ? String(other.email) : null })),
    }));
  }
  return out;
}

/** Has this step already been put on the wire for this enrollment? */
async function stepAlreadyDelivered(db: Sql, enrollmentId: string, stepId: string): Promise<boolean> {
  const row = await db.query(
    `select 1 from automation_step_runs
      where enrollment_id = $1 and step_id = $2 and status in ('sent', 'delivered')
      limit 1`,
    [enrollmentId, stepId],
  );
  return (row.rowCount || 0) > 0;
}

function occurrenceOf(input: AutomationInput): string {
  const ctx = input.context || {};
  const raw = ctx.occurrence || ctx.sessionId || ctx.session_id || ctx.startsAt || ctx.starts_at || ctx.invoiceNumber || ctx.on;
  return raw ? String(raw) : input.trigger;
}

function entityOf(input: AutomationInput, enrollmentId: string): string {
  return String(input.memberId || input.leadId || input.familyId || enrollmentId);
}

function noticeFields(ctx: DeliveryContext) {
  const context = ctx.input.context || {};
  return {
    schoolName: ctx.settings.locationName,
    memberName: String(context.full_name || context.first_name || context.name || ''),
    guardianName: String(context.guardian_name || context.parent_first_name || ''),
    planName: String(context.plan_name || ''),
    className: String(context.class_name || ''),
  };
}

function stepFromNotice(notice: NoticeResult, base: Record<string, unknown>, extra: Record<string, unknown> = {}): StepOutcome {
  if (notice.status === 'dry_run' || notice.status === 'disabled') {
    return { row: { status: 'dry_run', rendered: { ...base, delivered: false, reason: notice.reason, ...extra } }, sent: false };
  }
  if (notice.sent) {
    return {
      row: { status: 'sent', rendered: { ...base, delivered: true, destination: null, providerMessageId: notice.providerMessageId, reason: null, ...extra } },
      sent: true,
    };
  }
  if (notice.status === 'suppressed') {
    return { row: { status: 'skipped', rendered: { ...base, delivered: false, destination: null, reason: 'recipient_suppressed', ...extra } }, sent: false };
  }
  if (notice.status === 'duplicate') {
    return { row: { status: 'skipped', rendered: { ...base, delivered: false, reason: 'duplicate', ...extra } }, sent: false };
  }
  return { row: { status: notice.status === 'failed' ? 'failed' : 'skipped', rendered: { ...base, delivered: false, destination: null, reason: notice.reason, ...extra } }, sent: false };
}

type DeliveryContext = {
  workflow: StoredWorkflow;
  settings: LocationAutomationSettings;
  input: AutomationInput;
  familyId: string | null;
  marketingOptIn: boolean;
  deps: AutomationDeliveryDeps;
};

type StepOutcome = {
  /** The row to persist, or `null` to persist nothing (idempotent skip). */
  row: { status: string; rendered: Record<string, unknown> } | null;
  sent: boolean;
  /** The addresses or the number this step was for. Kept on the row only while message_recipient_log is on. */
  to?: string[];
};

/**
 * Deliver a single email/SMS step. Enforces idempotency, resolves the recipient,
 * calls the shared choke point, and returns the `automation_step_runs` row to
 * persist. Never throws for a provider failure — a failure is caught, reported, and
 * returned as a `failed` row so the loop keeps going.
 */
async function deliverMessageStep(
  db: Sql,
  enrollmentId: string,
  stepId: string,
  step: PlannedStep,
  ctx: DeliveryContext,
): Promise<StepOutcome> {
  const channel: 'email' | 'sms' = step.stepType === 'email' ? 'email' : 'sms';
  const base = { ...step.rendered, dryRun: false };

  // Idempotency — a step already on the wire for this enrollment is never re-sent.
  if (await stepAlreadyDelivered(db, enrollmentId, stepId)) {
    return { row: null, sent: false };
  }

  // Money is between the school and each payer, so no automatic message about it goes to the wrong one. Also after a split has ended.
  if (ctx.workflow.trigger === 'payment_failed' && ctx.familyId && await ownsCards(db, ctx.familyId)) {
    return { row: { status: 'skipped', rendered: { ...base, delivered: false, reason: 'two_payers' } }, sent: false };
  }

  const kind: 'marketing' | 'transactional' = ctx.workflow.marketing ? 'marketing' : 'transactional';

  if (channel === 'email') {
    const went: string[] = [];
    return { ...await deliverEmailStep(db, enrollmentId, step, ctx, base, kind, went), to: went };
  }

  // SMS stays single-recipient — one number per contact, no fan-out.
  const recipient = await resolveRecipient(db, 'sms', ctx.input, ctx.familyId);
  if (!recipient) {
    return {
      row: { status: 'skipped', rendered: { ...base, delivered: false, reason: 'no_sms_contact' } },
      sent: false,
    };
  }
  const body = String(step.rendered.body || '');
  const notice = await sendMemberNotice(ctx.deps.env, {
    template: 'automation',
    channel: 'sms',
    locationId: ctx.input.locationId,
    to: recipient,
    entityId: `${ctx.workflow.code}:${step.stepKey}:${entityOf(ctx.input, enrollmentId)}`,
    occurrence: occurrenceOf(ctx.input),
    memberId: ctx.input.memberId || null,
    marketing: kind === 'marketing',
    marketingOptIn: ctx.marketingOptIn,
    requiresAutomation: true,
    fields: { ...noticeFields(ctx), detail: body },
    renderedOverride: { subject: body.slice(0, 80), text: body, textBody: body },
  }, {
    smsSender: ctx.deps.smsSender,
    checkSuppressed: (ch, address) => suppressionCheckFor(db, ch)(address),
  });
  const others = ctx.familyId ? (await familyContact(db, ctx.familyId)).others || [] : [];
  for (const to of others.map(other => toE164(other.phone)).filter((phone): phone is string => !!phone && phone !== recipient)) {
    await sendMemberNotice(ctx.deps.env, {
      template: 'automation', channel: 'sms', locationId: ctx.input.locationId, to,
      entityId: `${ctx.workflow.code}:${step.stepKey}:${entityOf(ctx.input, enrollmentId)}:${recipientKey(to)}`,
      occurrence: occurrenceOf(ctx.input), memberId: ctx.input.memberId || null, marketing: kind === 'marketing', marketingOptIn: ctx.marketingOptIn, requiresAutomation: true,
      fields: { ...noticeFields(ctx), detail: body }, renderedOverride: { subject: body.slice(0, 80), text: body, textBody: body },
    }, { smsSender: ctx.deps.smsSender, checkSuppressed: (ch, address) => suppressionCheckFor(db, ch)(address) });
  }
  if (notice.status === 'failed') {
    reportAutomationSendFailure(
      { event: 'automation_send_failed', channel, workflowCode: ctx.workflow.code, stepKey: step.stepKey, locationId: ctx.settings.locationId, reason: notice.reason || 'send_error' },
      { log: ctx.deps.log },
    );
  }
  return { ...stepFromNotice(notice, base), to: [recipient] };
}

/**
 * Deliver one email step, fanning out to the recipient's primary AND any secondary
 * address. Each address is sent through the shared choke point on its own, so the
 * unified suppression store is consulted PER ADDRESS: a suppressed secondary is
 * dropped quietly while the primary still sends (and vice-versa). The step is
 * `sent` when at least one address was delivered; `skipped` when none was
 * deliverable or every address was suppressed; `failed` only when every address hit
 * a real (non-suppression) send failure — one failure among several never blocks
 * the others.
 */
async function deliverEmailStep(
  db: Sql,
  enrollmentId: string,
  step: PlannedStep,
  ctx: DeliveryContext,
  base: Record<string, unknown>,
  kind: 'marketing' | 'transactional',
  went: string[] = [],
): Promise<StepOutcome> {
  const recipients = await resolveEmailRecipients(db, ctx.input, ctx.familyId);
  if (!recipients.length) {
    return {
      row: { status: 'skipped', rendered: { ...base, delivered: false, reason: 'no_email_contact' } },
      sent: false,
    };
  }
  const from = fromAddressFor(ctx.deps.env, ctx.settings.brand);
  if (!from) {
    return {
      row: { status: 'skipped', rendered: { ...base, delivered: false, reason: 'no_from_address' } },
      sent: false,
    };
  }
  const subject = String(step.rendered.subject || '');
  const body = String(step.rendered.body || '');

  const providerMessageIds: string[] = [];
  let suppressedCount = 0;
  let dryCount = 0;
  let failReason: string | null = null;
  for (const to of recipients) {
    const notice = await sendMemberNotice(ctx.deps.env, {
      template: 'automation',
      channel: 'email',
      locationId: ctx.input.locationId,
      to,
      entityId: `${ctx.workflow.code}:${step.stepKey}:${entityOf(ctx.input, enrollmentId)}:${recipientKey(to)}`,
      occurrence: occurrenceOf(ctx.input),
      memberId: ctx.input.memberId || null,
      marketing: kind === 'marketing',
      marketingOptIn: ctx.marketingOptIn,
      requiresAutomation: true,
      fields: { ...noticeFields(ctx), detail: subject || body },
      renderedOverride: { subject, text: body, textBody: body },
    }, {
      emailSender: ctx.deps.emailSender,
      // "No newsletters" is about one address. Marketing here does not go to it either.
      checkSuppressed: async (ch, address) => await suppressionCheckFor(db, ch)(address) || (kind === 'marketing' && await newslettersStopped(db, address) !== null),
    });
    if (notice.sent && notice.providerMessageId) {
      providerMessageIds.push(notice.providerMessageId);
      went.push(to);
      continue;
    }
    if (notice.status === 'suppressed') { suppressedCount++; continue; }
    if (notice.status === 'dry_run' || notice.status === 'disabled') { dryCount++; continue; }
    if (notice.status === 'dropped' || notice.status === 'skipped' || notice.status === 'duplicate') continue;
    failReason = notice.reason || 'send_error';
    reportAutomationSendFailure(
      { event: 'automation_send_failed', channel: 'email', workflowCode: ctx.workflow.code, stepKey: step.stepKey, locationId: ctx.settings.locationId, reason: failReason },
      { log: ctx.deps.log },
    );
  }

  // Nothing went out: the row then says who it was for.
  if (!went.length) went.push(...recipients);
  if (providerMessageIds.length) {
    return {
      row: {
        status: 'sent',
        rendered: {
          ...base,
          delivered: true,
          providerMessageId: providerMessageIds[0],
          providerMessageIds,
          recipientCount: providerMessageIds.length,
          ...(suppressedCount ? { suppressedCount } : {}),
          reason: null,
        },
      },
      sent: true,
    };
  }
  // Nothing landed. A real send failure is a `failed` row; otherwise every address
  // was suppressed (or there were none) → a quiet `skipped`, no alert.
  if (dryCount && !failReason) {
    return { row: { status: 'dry_run', rendered: { ...base, delivered: false, reason: 'delivery_off' } }, sent: false };
  }
  if (failReason) {
    return {
      row: { status: 'failed', rendered: { ...base, delivered: false, reason: failReason } },
      sent: false,
    };
  }
  return {
    row: { status: 'skipped', rendered: { ...base, delivered: false, reason: suppressedCount ? 'recipient_suppressed' : 'no_email_contact' } },
    sent: false,
  };
}

/**
 * Run the matching workflows for a trigger. Additive over the old dry-run: with no
 * delivery deps or the gate off, every step is a `dry_run` row and nothing sends —
 * byte-for-byte the historical behaviour. With the gate on AND concrete senders,
 * the email/SMS steps of a non-suppressed enrollment are delivered through the
 * shared choke points.
 */
export async function fireAutomation(
  db: Sql,
  input: AutomationInput,
  deps: AutomationDeliveryDeps = {},
): Promise<{
  sent: boolean;
  delivered: boolean;
  enrollments: EnrollmentResult[];
}> {
  const settings = await loadSettings(db, input.locationId);
  const workflows = await loadWorkflows(db);
  const event = { trigger: input.trigger, locationId: input.locationId, source: input.source ?? null };
  const matched = matchingWorkflows(workflows, event, settings) as StoredWorkflow[];
  const marketingOptIn = input.marketingOptIn === true;
  const preference = { marketing: marketingOptIn };

  // Live mode requires BOTH the shared gate and at least one concrete sender. With
  // no sender injected we behave exactly like the dry-run, even if the flag is on.
  const gateOn = emailDeliveryEnabled(deps.env);
  const canEmail = gateOn && typeof deps.emailSender === 'function';
  const canSms = gateOn && typeof deps.smsSender === 'function';
  const liveMode = canEmail || canSms;

  // Resolve the family once (it drives contact lookup) — only when we might deliver.
  const familyId = liveMode ? await resolveFamilyId(db, input) : (input.familyId || null);

  const enrollments: EnrollmentResult[] = [];
  let anySent = false;

  for (const workflow of matched) {
    const suppressed = marketingSuppressed(workflow, preference);
    const plan: PlannedEnrollment = suppressed
      ? { code: workflow.code, status: 'exited', exitReason: 'marketing_opt_out', steps: [], tags: [] }
      : planEnrollment(workflow, event, settings, input.context || {}, {});
    const willDeliver = liveMode && !suppressed;

    const saved = await db.query(
      `insert into automation_enrollments
         (workflow_id, location_id, family_id, member_id, lead_id, status, exit_reason, context, exited_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, case when $6 = 'exited' then now() else null end)
       returning id`,
      [
        workflow.id,
        input.locationId,
        input.familyId || null,
        input.memberId || null,
        input.leadId || null,
        plan.status,
        plan.exitReason,
        JSON.stringify({ tags: plan.tags, trigger: input.trigger, sent: false, dryRun: !willDeliver }),
      ],
    );
    const enrollmentId = String(saved.rows[0].id);
    const stepRows = await db.query(
      `select id, step_key from automation_steps where workflow_id = $1`,
      [workflow.id],
    );
    const stepIds = new Map(stepRows.rows.map(row => [String(row.step_key), String(row.id)]));
    let enrollmentSent = false;
    // Nothing runs a step days later yet, so a message behind a wait stays unsent instead of going out now.
    let waiting = false;

    for (const step of plan.steps) {
      const stepId = stepIds.get(step.stepKey);

      if (step.stepType === 'add_tag' || step.stepType === 'remove_tag') {
        const intent = await recordAutomationTag(db, {
          dryRun: true,
          op: step.stepType === 'add_tag' ? 'add' : 'remove',
          tagName: String(step.rendered.tag || ''),
          locationId: input.locationId,
          memberId: input.memberId,
          leadId: input.leadId,
          familyId: input.familyId,
        });
        const rendered = { ...step.rendered, applied: intent.applied, tagId: intent.tagId, reason: intent.reason };
        await db.query(
          `insert into automation_step_runs (enrollment_id, step_id, status, rendered)
           values ($1, $2, 'dry_run', $3::jsonb)`,
          [enrollmentId, stepId, JSON.stringify(rendered)],
        );
        continue;
      }

      if (step.stepType === 'absence_wait' || (step.stepType === 'delay' && Number(step.rendered.days) > 0)) waiting = true;
      const isMessage = step.stepType === 'email' || step.stepType === 'sms';
      const channelLive = step.stepType === 'email' ? canEmail : step.stepType === 'sms' ? canSms : false;
      if (willDeliver && !waiting && isMessage && channelLive && stepId) {
        const outcome = await deliverMessageStep(db, enrollmentId, stepId, step, {
          workflow,
          settings,
          input,
          familyId,
          marketingOptIn,
          deps,
        });
        if (outcome.sent) { enrollmentSent = true; anySent = true; }
        if (outcome.row) {
          // Who the step was for, so the message log can show it. Only while the switch is on.
          const rendered = outcome.to?.length && await featureOn(db, 'message_recipient_log') ? { ...outcome.row.rendered, to: outcome.to.join(', ') } : outcome.row.rendered;
          await db.query(
            `insert into automation_step_runs (enrollment_id, step_id, status, rendered)
             values ($1, $2, $3, $4::jsonb)`,
            [enrollmentId, stepId, outcome.row.status, JSON.stringify(rendered)],
          );
        }
        continue;
      }

      // Every other step (and every step when not delivering) stays a dry-run row,
      // exactly as before.
      await db.query(
        `insert into automation_step_runs (enrollment_id, step_id, status, rendered)
         values ($1, $2, 'dry_run', $3::jsonb)`,
        [enrollmentId, stepId, JSON.stringify(step.rendered)],
      );
    }

    if (willDeliver && enrollmentSent) {
      await db.query(
        `update automation_enrollments set context = jsonb_set(context, '{sent}', 'true') where id = $1`,
        [enrollmentId],
      );
    }

    enrollments.push({
      code: plan.code,
      status: plan.status,
      exitReason: plan.exitReason,
      tags: plan.tags,
    });
  }

  return { sent: anySent, delivered: anySent, enrollments };
}

/**
 * Historical dry-run entry point. Delegates to `fireAutomation` with NO delivery
 * deps, so it is provably identical to the old behaviour: gate-off, no senders,
 * every step a `dry_run` row, `{ sent:false, delivered:false, enrollments }`.
 */
export async function fireDryRun(db: Sql, input: AutomationInput): Promise<{
  sent: false;
  delivered: false;
  enrollments: EnrollmentResult[];
}> {
  const result = await fireAutomation(db, input);
  return { sent: false, delivered: false, enrollments: result.enrollments };
}
