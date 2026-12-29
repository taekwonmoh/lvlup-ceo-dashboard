/**
 * Automations and family messaging routes. Delivery stays off.
 */
import { canSeeLocation, textShown, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { familyReach, threadsFor } from './family-reach.ts';
import type { SqlPool } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { AUTOMATION_CATALOG } from './automation-catalog.ts';
import { readSide, SIDE_LOCATIONS, type Side } from './brand-side.ts';
import { sideView, unfiledOnSide } from './conversations.ts';
import { shownAddresses } from './lesson-alert-admin.ts';
import { familyMarketingOptIn, toE164 } from './automation-run.ts';
import { isMadeUpEmail, isValidEmail } from './email-send.ts';
import { REVIEW_URL, saveReviewLink } from './review-link.ts';
import { HELD_BY_MAIL_SERVICE } from './outbound-log.ts';
import { featureOn } from './feature-flags.ts';
import { LEAD_NAME } from './lead-messages.ts';
import { isSeparate, mayShowBought, payerOf, payersOf } from './payer-scope.ts';
import { threadDestinations } from './staff-messages.ts';
import { recordAutomationTag } from './tag-effects.ts';
import {
  assertLocationId,
  deliverySnapshot,
  isLocationId,
  listsEverySchool,
  matchingWorkflows,
  marketingSuppressed,
  planEnrollment,
  sanitizePublicTemplate,
  type AutomationStep,
  type AutomationWorkflow,
  type LocationAutomationSettings,
  type MergeContext,
  type PlannedEnrollment,
  type StepType,
  type TriggerEvent,
  type TriggerType,
} from './automations.ts';

type Db = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
  release?: () => void;
};

type Pool = Db & { connect: () => Promise<Db> };

const PHONE_TEST = /\{phone[^}]*\}|\b(?:tel|sms):|(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/i;

export function containsDisallowedContact(text: string): boolean {
  return PHONE_TEST.test(text);
}

function staffRole(actor: Actor) {
  const role = platformRoleOf(actor);
  if (role === 'family') throw new CrmError(404, 'not_found', 'Not found.');
  return role;
}

/** Reads messages like an owner, with the ones that have no school yet, when every school is theirs. */
function messageScope(actor: Actor) {
  const role = staffRole(actor);
  return listsEverySchool(actor.locationIds) ? 'owner' : role;
}

function canSchool(actor: Actor, locationId: string) {
  const role = staffRole(actor);
  if (role !== 'owner' && !actor.locationIds.includes(locationId)) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  return role;
}

async function withTx<T>(pool: Pool, fn: (client: Db) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release?.();
  }
}

async function loadWorkflows(pool: Db): Promise<AutomationWorkflow[]> {
  const workflows = await pool.query(
    `select id, code, category, brand, name, trigger_type, trigger_rules, exit_conditions, enabled, dry_run, staff_note, marketing
     from automation_workflows order by category, code`,
  );
  const steps = await pool.query(
    `select w.code, s.step_key, s.step_type, s.sort_order, s.config, s.next_step_key, s.branch_yes_key, s.branch_no_key
     from automation_steps s join automation_workflows w on w.id = s.workflow_id
     order by s.sort_order`,
  );
  const grouped = new Map<string, AutomationStep[]>();
  for (const row of steps.rows) {
    const list = grouped.get(row.code) || [];
    list.push({
      stepKey: row.step_key,
      stepType: row.step_type as StepType,
      sortOrder: row.sort_order,
      config: row.config || {},
      nextStepKey: row.next_step_key,
      branchYesKey: row.branch_yes_key,
      branchNoKey: row.branch_no_key,
    });
    grouped.set(row.code, list);
  }
  return workflows.rows.map(row => ({
    code: row.code,
    category: row.category,
    brand: row.brand,
    name: row.name,
    trigger: row.trigger_type as TriggerType,
    rules: row.trigger_rules || {},
    exits: row.exit_conditions || [],
    steps: grouped.get(row.code) || [],
    marketing: row.marketing === true,
    id: row.id,
    enabled: row.enabled,
    dryRun: row.dry_run,
    staffNote: row.staff_note || '',
  }));
}

async function loadSettings(pool: Db, locationId: string): Promise<LocationAutomationSettings> {
  const row = await pool.query(
    `select s.location_id, ${REVIEW_URL}, s.programs, s.toggles, l.brand::text as brand, l.name
     from location_automation_settings s
     join locations l on l.id = s.location_id
     where s.location_id = $1`,
    [locationId],
  );
  if (!row.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const found = row.rows[0];
  return {
    locationId: found.location_id,
    brand: found.brand === 'goninja' ? 'goninja' : 'lvlup',
    locationName: found.name,
    reviewUrl: found.review_url,
    programs: found.programs || {},
    toggles: found.toggles || {},
  };
}

function summary(workflow: AutomationWorkflow & { id?: string; enabled?: boolean; dryRun?: boolean; staffNote?: string }) {
  return {
    id: workflow.id,
    code: workflow.code,
    category: workflow.category,
    brand: workflow.brand,
    name: workflow.name,
    trigger: workflow.trigger,
    rules: workflow.rules,
    exits: workflow.exits,
    stepCount: workflow.steps.length,
    enabled: false,
    dryRun: true,
    sent: false,
    staffNote: workflow.staffNote || '',
  };
}

async function memberContext(pool: Db, memberId: string) {
  const row = await pool.query(
    `select m.id, m.family_id, m.location_id, m.first_name, m.last_name,
            g.first_name as parent_first_name, g.last_name as guardian_last_name, g.email
     from members m
     left join lateral (
       select gu.first_name, gu.last_name, gu.email
       from guardian_families gf
       join guardians gu on gu.id = gf.guardian_id
       where gf.family_id = m.family_id
       order by gu.created_at
       limit 1
     ) g on true
     where m.id = $1`,
    [memberId],
  );
  if (!row.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  return row.rows[0];
}

function eventFrom(body: Record<string, any>, locationId: string): TriggerEvent {
  if (body.sessionId || body.session_id || body.rules?.session_id || body.rules?.sessionId) {
    throw new CrmError(400, 'session_id_not_accepted', 'Automations bind to a program and class kind, not a session id.');
  }
  const facts = body.facts && typeof body.facts === 'object' ? body.facts : {};
  const cleanFacts: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(facts)) {
    if (PHONE_TEST.test(key)) throw new CrmError(400, 'phone_not_accepted', 'This form does not collect phone numbers.');
    cleanFacts[key] = value === true;
  }
  return {
    trigger: String(body.trigger || ''),
    locationId,
    programSlug: body.programSlug || body.program_slug || null,
    classKind: body.classKind || body.class_kind || null,
    source: body.source || null,
    reason: body.reason || null,
    rankSlug: body.rankSlug || body.rank_slug || null,
    absenceDays: body.absenceDays == null && body.absence_days == null ? null : Number(body.absenceDays ?? body.absence_days),
    streak: body.streak == null ? null : Number(body.streak),
    phase: body.phase || null,
    sequence: body.sequence || null,
    facts: cleanFacts,
  };
}

function mergeFrom(body: Record<string, any>, member: any, settings: LocationAutomationSettings): MergeContext {
  const given = body.context && typeof body.context === 'object' ? body.context : {};
  const first = String(given.first_name || given.first || member?.preferred_name || member?.first_name || '');
  const last = String(given.last_name || given.last || member?.last_name || '');
  const familyLast = String(given.family_last_name || given.family_last || member?.guardian_last_name || member?.family_last_name || '');
  const parent = String(given.parent_first_name || member?.parent_first_name || '');
  const guardian = String(given.guardian_name || [member?.parent_first_name, member?.guardian_last_name].filter(Boolean).join(' '));
  return {
    first_name: sanitizePublicTemplate(first),
    last_name: sanitizePublicTemplate(last),
    family_last_name: sanitizePublicTemplate(familyLast),
    first: sanitizePublicTemplate(first),
    last: sanitizePublicTemplate(last),
    family_last: sanitizePublicTemplate(familyLast),
    parent_first_name: sanitizePublicTemplate(parent),
    name: sanitizePublicTemplate(String(given.name || first)),
    email: sanitizePublicTemplate(String(given.email || member?.email || '')),
    member_id: String(member?.id || given.member_id || ''),
    full_name: sanitizePublicTemplate(String(given.full_name || [first, last].filter(Boolean).join(' '))),
    guardian_name: sanitizePublicTemplate(guardian),
    location_name: settings.locationName,
    review_url: settings.reviewUrl,
  };
}

async function persistPlan(
  client: Db,
  workflow: AutomationWorkflow & { id?: string },
  plan: PlannedEnrollment,
  event: TriggerEvent,
  ids: { familyId?: string | null; memberId?: string | null; leadId?: string | null },
) {
  const stored = await client.query(
    `select id from automation_workflows where code = $1`,
    [workflow.code],
  );
  const workflowId = stored.rows[0]?.id || workflow.id;
  const enrollment = await client.query(
    `insert into automation_enrollments
       (workflow_id, location_id, family_id, member_id, lead_id, status, exit_reason, context, exited_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, case when $6 = 'exited' then now() else null end)
     returning id`,
    [
      workflowId,
      event.locationId,
      ids.familyId || null,
      ids.memberId || null,
      ids.leadId || null,
      plan.status,
      plan.exitReason,
      JSON.stringify({ tags: plan.tags, trigger: event.trigger }),
    ],
  );
  const enrollmentId = enrollment.rows[0].id;
  const stepRows = await client.query(
    `select id, step_key from automation_steps where workflow_id = $1`,
    [workflowId],
  );
  const stepIds = new Map(stepRows.rows.map(row => [row.step_key, row.id]));
  for (const step of plan.steps) {
    let rendered = step.rendered;
    if (step.stepType === 'add_tag' || step.stepType === 'remove_tag') {
      const intent = await recordAutomationTag(client, {
        dryRun: true,
        op: step.stepType === 'add_tag' ? 'add' : 'remove',
        tagName: String(rendered.tag || ''),
        locationId: event.locationId,
        memberId: ids.memberId,
        leadId: ids.leadId,
        familyId: ids.familyId,
      });
      rendered = { ...rendered, applied: intent.applied, tagId: intent.tagId, reason: intent.reason };
    }
    await client.query(
      `insert into automation_step_runs (enrollment_id, step_id, status, rendered)
       values ($1, $2, 'dry_run', $3::jsonb)`,
      [enrollmentId, stepIds.get(step.stepKey), JSON.stringify(rendered)],
    );
    if (step.stepType === 'add_document') {
      await client.query(
        `insert into automation_document_grants (enrollment_id, location_id, document_code, title, audience, dry_run)
         values ($1, $2, $3, $4, $5, true)`,
        [
          enrollmentId,
          event.locationId,
          step.rendered.documentCode,
          step.rendered.title,
          step.rendered.audience || 'member',
        ],
      );
      if (ids.familyId && ids.memberId) {
        await client.query(
          `insert into member_documents (family_id, member_id, kind, title, minor)
           values ($1, $2, 'waiver', $3, true)`,
          [ids.familyId, ids.memberId, step.rendered.title],
        );
      }
    }
  }
  return enrollmentId;
}

function publicPlan(plan: PlannedEnrollment, enrollmentId: string) {
  return {
    enrollmentId,
    code: plan.code,
    status: plan.status,
    exitReason: plan.exitReason,
    sent: false,
    steps: plan.steps.map(step => ({
      stepKey: step.stepKey,
      stepType: step.stepType,
      status: 'dry_run',
      rendered: step.rendered,
    })),
  };
}

async function evaluate(pool: Pool, actor: Actor, body: Record<string, any>, env: NodeJS.ProcessEnv) {
  const role = staffRole(actor);
  if (role === 'coach' || role === 'front_desk') throw new CrmError(403, 'forbidden', 'Not allowed.');
  let member: any = null;
  if (body.memberId) member = await memberContext(pool, String(body.memberId));
  const requested = String(body.locationId || body.location_id || member?.location_id || '');
  const locationId = assertLocationId(member ? member.location_id : requested);
  canSchool(actor, locationId);
  const settings = await loadSettings(pool, locationId);
  const event = eventFrom(body, locationId);
  if (!event.trigger) throw new CrmError(400, 'bad_trigger', 'Trigger is required.');
  const known = new Set(AUTOMATION_CATALOG.map(item => item.trigger));
  if (!known.has(event.trigger as TriggerType)) throw new CrmError(400, 'bad_trigger', 'Unknown trigger.');
  const workflows = await loadWorkflows(pool);
  const matched = matchingWorkflows(workflows, event, settings);
  const context = mergeFrom(body, member, settings);
  const familyId = member?.family_id || body.familyId || null;
  const optedIn = await familyMarketingOptIn(pool, familyId);
  const plans = await withTx(pool, async client => {
    const saved = [];
    const seen = new Set(matched.map(item => item.code));
    const queue = matched.map(workflow => ({ workflow, depth: 0 }));
    for (let i = 0; i < queue.length; i += 1) {
      const current = queue[i];
      const plan = marketingSuppressed(current.workflow, { marketing: optedIn })
        ? { code: current.workflow.code, status: 'exited' as const, exitReason: 'marketing_opt_out', steps: [], tags: [] as string[] }
        : planEnrollment(current.workflow, event, settings, context, env);
      const enrollmentId = await persistPlan(client, current.workflow, plan, event, {
        familyId,
        memberId: member?.id || body.memberId || null,
        leadId: body.leadId || null,
      });
      saved.push(publicPlan(plan, enrollmentId));
      if (current.depth >= 1) continue;
      for (const step of plan.steps) {
        if (step.stepType !== 'start_automation') continue;
        const childCode = String(step.rendered.workflowCode || '');
        if (!childCode || seen.has(childCode)) continue;
        const child = workflows.find(item => item.code === childCode);
        if (!child) continue;
        seen.add(childCode);
        queue.push({ workflow: child, depth: 1 });
      }
    }
    return saved;
  });
  return {
    status: 200,
    body: {
      ...deliverySnapshot(env),
      locationId,
      reviewUrl: settings.reviewUrl,
      enrollments: plans,
    },
  };
}

function assertMessageBody(body: string) {
  const text = String(body || '').trim();
  if (!text || text.length > 4000) throw new CrmError(400, 'bad_message', 'Write a message under 4000 characters.');
  if (containsDisallowedContact(text)) {
    throw new CrmError(400, 'phone_not_accepted', 'Messages cannot include phone numbers.');
  }
  return text;
}

/** Where two payers share a family, a thread belongs to one parent. One from before the split is shown to neither. */
async function ownThreads(pool: Db, actor: Actor): Promise<(thread: Record<string, any>) => boolean> {
  const scopes = await payersOf(pool, actor, actor.familyIds);
  return thread => {
    const scope = scopes.get(String(thread.family_id));
    return !scope || mayShowBought(scope, thread.guardian_id);
  };
}

/** What a family is sent of a thread. */
const threadForFamily = ({ guardian_id: _whose, ...thread }: Record<string, any>) => thread;

async function visibleThread(pool: Db, actor: Actor, threadId: string) {
  const row = await pool.query(`select * from message_threads where id = $1`, [threadId]);
  if (!row.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const thread = row.rows[0];
  const role = platformRoleOf(actor);
  if (role === 'family') {
    if (!(await threadsFor(pool as unknown as SqlPool, actor, [thread])).filter(await ownThreads(pool, actor)).length) throw new CrmError(404, 'not_found', 'Not found.');
    return thread;
  }
  canSchool(actor, thread.location_id);
  return thread;
}

async function queuePush(client: Db, thread: any, message: { id: string; body: string }, audience: 'family' | 'staff') {
  const tokens = audience === 'family'
    ? thread.guardian_id || await isSeparate(client, thread.family_id)
      ? await client.query(`select dt.id from device_tokens dt where dt.guardian_id = $1::uuid`, [thread.guardian_id ?? null])
      : await client.query(
      `select dt.id from device_tokens dt
       left join guardian_families gf on gf.guardian_id = dt.guardian_id
       left join members m on m.id = dt.member_id
       where gf.family_id = $1 or m.family_id = $1`,
      [thread.family_id],
    )
    : await client.query(
      `select dt.id from device_tokens dt
       join staff_location_grants g on g.staff_id = dt.staff_id
       where g.location_id = $1`,
      [thread.location_id],
    );
  const payload = {
    audience,
    locationId: thread.location_id,
    familyId: thread.family_id,
    threadId: thread.id,
    messageId: message.id,
    title: audience === 'family' ? 'New message from your school' : 'New family message',
    bodyPreview: sanitizePublicTemplate(message.body).slice(0, 80),
    deviceTokenIds: tokens.rows.map(row => row.id),
    delivered: false,
    dryRun: true,
  };
  await client.query(
    `insert into push_notification_outbox (thread_id, message_id, audience, location_id, family_id, payload, delivered, dry_run)
     values ($1, $2, $3, $4, $5, $6::jsonb, false, true)`,
    [thread.id, message.id, audience, thread.location_id, thread.family_id, JSON.stringify(payload)],
  );
  return payload;
}

/** Human label for a transactional message's `kind`, used as its history preview. */
const SYSTEM_LABEL: Record<string, string> = {
  receipt: 'Payment receipt',
  event_signup: 'Event sign-up',
  payment_failed: 'Payment failed notice',
  waiver_request: 'Waiver request',
  camp_confirmation: 'Camp booking confirmation',
  referral_reward: 'Free tuition payment earned',
  after_school: 'After School email',
};

/** The text parts of a saved message, with amounts taken out where this login has no money side. */
function renderedShown(actor: Actor, locationId: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return textShown(actor, locationId, value);
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, textShown(actor, locationId, field)]));
}

/** A short, single-line preview of a message body. */
function previewOf(value: unknown, max = 140): string {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/**
 * Unified, read-only messaging history across the records the CRM already logs:
 *   - OUTBOUND transactional email/SMS (`transactional_messages`);
 *   - OUTBOUND automation email/SMS message steps (`automation_step_runs`);
 *   - INBOUND SMS replies (`inbound_messages`);
 *   - OUTBOUND messages from the shared sender (`outbound_message_log`). Staff-written
 *     ones show their text. Others show only what kind they were, because the text can
 *     carry a private link, such as a card-update link. Sign-in codes are left out.
 * Normalized to { direction, channel, party, to, subjectOrPreview, body, status, at } and
 * returned newest-first. Filterable by channel and direction; paginated with a `before`
 * timestamp cursor. Staff-only; an owner sees every school, other staff see their own
 * locations. A row with no location is for an owner, or staff who have every school. A
 * student at a school the reader does not have is not named: the phone or email shows. The phone
 * or email of a private lesson instructor shows only to a login that may see it.
 * With `side`, only that brand's schools, and the texts with no school sent to its number.
 * While the `message_leads` switch is on, a message to or from a lead is named after the lead and
 * carries `leadId` and `partyKind: 'lead'`. `unmatched=1` lists only incoming messages with nobody on file
 * or with no school yet, and each of those carries `unmatched: true`. A row that never kept where it went shows the contact on the
 * family record when one can be worked out, with `recipientFrom: 'family_record'`. A message to a typed number or address carries `typed`,
 * the words as staff typed them, and `sentBy`, the login that sent it.
 * Reading only — no send path here.
 */
async function messageHistory(pool: Pool, actor: Actor, search: URLSearchParams) {
  const side = readSide(search);
  const on = side ? sideView(actor, side, search.get('locationId')) : null;
  const role = on ? 'side' : messageScope(actor);
  const channel = search.get('channel') || '';
  if (channel && channel !== 'email' && channel !== 'sms') {
    throw new CrmError(400, 'bad_channel', 'Channel must be email or sms.');
  }
  const direction = search.get('direction') || '';
  if (direction && direction !== 'sent' && direction !== 'received') {
    throw new CrmError(400, 'bad_direction', 'Direction must be sent or received.');
  }
  const locationId = on ? on.one : search.get('locationId') || '';
  if (locationId) canSchool(actor, assertLocationId(locationId));
  const before = search.get('before') || '';
  if (before && Number.isNaN(Date.parse(before))) {
    throw new CrmError(400, 'bad_before', 'Cursor must be a timestamp.');
  }
  const limitRaw = Number(search.get('limit') || '50');
  const limit = Math.min(200, Math.max(1, Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 50));
  // The lead columns are there once migration 286 has run. The switch says so.
  const leadsOn = await featureOn(pool as never, 'message_leads');
  const leadOf = (row: string) => leadsOn ? `${row}.lead_id` : 'null::uuid';
  // The column of addresses on receipts and notices is there once migration 287 has run. The switch says so.
  const recipientsOn = await featureOn(pool as never, 'message_recipient_log');

  const rows = await pool.query(
    `select h.* from (
       select
         'tx:' || t.id::text as id,
         'tx' as source,
         'sent' as direction,
         t.channel as channel,
         null::text as party,
         case when starts_with(t.idempotency_key, 'event-signup:') then 'event_signup' else t.kind end as label,
         null::text as subject,
         null::text as body,
         t.status as status,
         t.created_at as at,
         ${recipientsOn ? `array_to_string(t.sent_to, ', ')` : 'null::text'} as destination,
         t.location_id as location_id,
         null::text as sender,
         null::text as pictured,
         null::uuid as lead_id,
         null::text as typed,
         null::text as sent_by,
         null::uuid as link_member,
         null::uuid as link_family,
         null::uuid as link_lead,
         t.idempotency_key as link_key,
         false as unmatched
       from transactional_messages t
       where t.status <> 'sending' and t.reason is distinct from 'desk_copy' and ($1 = 'owner' or t.location_id = any($2::text[]))
       union all
       select
         'auto:' || r.id::text,
         'auto',
         'sent',
         r.rendered->>'channel',
         nullif(btrim(coalesce(m.first_name, '') || ' ' || coalesce(m.last_name, '')), ''),
         null,
         r.rendered->>'subject',
         r.rendered->>'body',
         r.status,
         r.created_at,
         r.rendered->>'to',
         e.location_id,
         null,
         null,
         null::uuid,
         null,
         null,
         e.member_id,
         e.family_id,
         e.lead_id,
         null,
         false
       from automation_step_runs r
       join automation_enrollments e on e.id = r.enrollment_id
       left join members m on m.id = e.member_id
       where r.rendered->>'channel' in ('email', 'sms')
         and ($1 = 'owner' or e.location_id = any($2::text[]))
       union all
       select
         'in:' || i.id::text,
         'in',
         'received',
         i.channel,
         coalesce(i.contact_name, i.from_address),
         null,
         i.subject,
         i.body,
         'received',
         i.received_at,
         null,
         i.location_id,
         i.from_address,
         null,
         ${leadOf('i')},
         null,
         null,
         null,
         null,
         null,
         null,
         -- Nobody we know wrote it, or no school has it yet.
         (i.member_id is null and i.contact_name is null) or i.location_id is null
       from inbound_messages i
       where ($1 = 'owner' or i.location_id = any($2::text[]) or ${unfiledOnSide('i', '$8')})
       union all
       select
         'out:' || o.id::text,
         'out',
         'sent',
         o.channel,
         ${leadsOn ? 'coalesce(' : ''}case when $1 = 'owner' or om.location_id = any($2::text[])
              then nullif(btrim(coalesce(om.first_name, '') || ' ' || coalesce(om.last_name, '')), '') end${leadsOn ? `,
              case when $1 = 'owner' or ol.location_id = any($2::text[]) then ${LEAD_NAME('ol')} end)` : ''},
         case when o.idempotency_key like 'staff-message:%' then null else o.kind end,
         o.payload->>'subject',
         case when o.idempotency_key like 'staff-message:%' then coalesce(o.payload->>'text', o.preview) end,
         case when o.status = 'sent' and o.reason = '${HELD_BY_MAIL_SERVICE}' then 'held' else o.status end,
         o.created_at,
         o.payload->>'to',
         o.location_id,
         null,
         case when o.idempotency_key like 'staff-message:%' then o.payload->>'pictured' end,
         ${leadOf('o')},
         o.payload->>'typed',
         o.payload->>'by',
         o.member_id,
         null,
         ${leadOf('o')},
         null,
         false
       from outbound_message_log o
       left join members om on om.id = o.member_id${leadsOn ? `
       left join leads ol on ol.id = o.lead_id` : ''}
       where o.kind not in ('staff_2fa', 'lesson_alert')
         and ($1 = 'owner' or o.location_id = any($2::text[]))
     ) h
     where ($3 = '' or h.channel = $3)
       and ($4 = '' or h.direction = $4)
       and ($5 = '' or h.at < $5::timestamptz)
       and ($7 = '' or h.location_id = $7)
       and (not $9::boolean or h.unmatched)
     order by h.at desc
     limit $6`,
    [role, on ? on.allowed : actor.locationIds, channel, direction, before, limit + 1, locationId, on ? on.mark : '', search.get('unmatched') === '1'],
  );

  const hasMore = rows.rows.length > limit;
  const page = hasMore ? rows.rows.slice(0, limit) : rows.rows;
  const shown = await shownAddresses(pool, actor, page.flatMap(row => [row.sender, row.destination].filter(Boolean).map(address => ({ channel: String(row.channel), address: String(address) }))));
  const address = (row: Record<string, any>, value: unknown) => value ? shown(row.channel, String(value)) : null;
  // An older row that never kept where it went: the contact on the family record, said to be from there.
  const onFile = await recipientsOnFile(pool, page.filter(row => row.direction === 'sent' && (!row.destination || !row.party)), role === 'owner' ? null : on ? on.allowed : actor.locationIds);
  const items = page.map(row => {
    const file = onFile.get(String(row.id));
    const fileAddress = !row.destination && file?.address ? file.address : null;
    const fileName = !row.party && file?.name ? file.name : null;
    const subjectOrPreview = row.label
      ? (SYSTEM_LABEL[row.label] || String(row.label).replace(/_/g, ' ').replace(/^./, first => first.toUpperCase()))
      : (row.subject && String(row.subject).trim() ? String(row.subject).trim() : previewOf(row.body));
    return {
      id: row.id,
      direction: row.direction as 'sent' | 'received',
      channel: row.channel as 'email' | 'sms',
      party: address(row, row.party) ?? fileName,
      to: address(row, row.destination) ?? fileAddress,
      // Worked out when the page was read, not kept when the message went. The page says so.
      ...(fileAddress || fileName ? { recipientFrom: 'family_record' as const } : {}),
      from: address(row, row.sender),
      locationId: row.location_id || null,
      // Opens the conversation with that phone or email.
      conversationId: row.source === 'in' || (row.source === 'out' && row.destination) ? String(row.id).replace(':', '_') : null,
      subjectOrPreview: textShown(actor, row.location_id, subjectOrPreview),
      body: row.body == null ? null : textShown(actor, row.location_id, previewOf(row.body, 600)),
      ...(row.pictured ? { pictured: textShown(actor, row.location_id, row.pictured) } : {}),
      ...(row.lead_id ? { leadId: String(row.lead_id), partyKind: 'lead' as const } : {}),
      // An incoming message with nobody on file, or with no school yet. The Not matched filter lists these.
      ...(row.unmatched ? { unmatched: true } : {}),
      // A number or address staff typed: the words as typed, and the login that sent them. Not when this login may not read that address.
      ...(row.typed && address(row, row.destination) === String(row.destination) ? { typed: String(row.typed), sentBy: row.sent_by ? String(row.sent_by) : null } : {}),
      status: row.status,
      at: row.at,
    };
  });
  const nextBefore = hasMore ? page[page.length - 1].at : null;
  return { status: 200, body: { sent: false, items, nextBefore } };
}

/**
 * Who a sent message was most likely for, from the family record, for rows that did not keep it. Read only.
 * A receipt or a payment notice is linked through the family's activity line with the same key. An automation
 * step is linked through who it was started for. Any other message is linked through its student or lead.
 * `allowed` is the schools this login may read, or null for every school: a person at another school is not named.
 */
async function recipientsOnFile(pool: Pool, rows: Record<string, any>[], allowed: string[] | null): Promise<Map<string, { address: string | null; name: string | null }>> {
  const out = new Map<string, { address: string | null; name: string | null }>();
  const want = rows
    .filter(row => row.link_member || row.link_family || row.link_lead || row.link_key)
    .map(row => ({ id: String(row.id), channel: String(row.channel), member: row.link_member || null, family: row.link_family || null, lead: row.link_lead || null, key: row.link_key || null }));
  if (!want.length) return out;
  const found = await pool.query(
    `with want as (
       select x.id, x.channel, x.lead, coalesce(x.member, a.member_id) as member_id, coalesce(x.family, a.family_id) as family_id
         from jsonb_to_recordset($1::jsonb) as x(id text, channel text, member uuid, family uuid, lead uuid, key text)
         left join member_activity a on x.key is not null and a.idempotency_key = x.key
     )
     select w.id, w.channel,
            coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), nullif(btrim(f.display_name), ''), ${LEAD_NAME('l')}) as name,
            case when w.channel = 'sms' then coalesce(g.phone, l.phone) else coalesce(g.email, l.email) end as address,
            coalesce(m.location_id, fm.location_id, l.location_id) as location_id
       from want w
       left join members m on m.id = w.member_id
       left join families f on f.id = coalesce(m.family_id, w.family_id)
       left join lateral (
         select gu.email, gu.phone from guardian_families gf join guardians gu on gu.id = gf.guardian_id
          where gf.family_id = f.id order by case gf.role when 'payer' then 0 else 1 end, gu.created_at limit 1
       ) g on true
       left join lateral (select one.location_id from members one where one.family_id = f.id order by one.created_at limit 1) fm on m.id is null
       left join leads l on l.id = w.lead and m.id is null and f.id is null`,
    [JSON.stringify(want)],
  ).catch(() => ({ rows: [] as Record<string, any>[] }));
  for (const row of found.rows) {
    if (!row.location_id || (allowed && !allowed.includes(String(row.location_id)))) continue;
    const raw = String(row.address || '').trim();
    const address = row.channel === 'sms' ? toE164(raw) : isValidEmail(raw) && !isMadeUpEmail(raw) ? raw : null;
    const name = String(row.name || '').trim() || null;
    if (address || name) out.set(String(row.id), { address, name });
  }
  return out;
}

/**
 * Unread messages, one number for each side. `count` is for the side that was asked, at one
 * school when the page names one. `both` is what a page with no side shows. It can be more than
 * the two together, because an email with no school does not say which brand it was for.
 */
async function unreadBySide(pool: Pool, actor: Actor, search: URLSearchParams) {
  const side = readSide(search)!;
  const asked = sideView(actor, side, search.get('locationId'));
  // A login with nothing on a side has no messages there.
  const of = (which: Side) => SIDE_LOCATIONS[which].some(id => canSeeLocation(actor, id)) ? sideView(actor, which) : { allowed: [], mark: '' };
  const [lvlup, goninja] = [of('lvlup'), of('goninja')];
  const on = (schools: string, mark: string) => `(w.location_id = any(${schools}::text[]) or ${unfiledOnSide('w', mark)})`;
  const row = (await pool.query(
    `select coalesce(sum(n) filter (where ${on('$3', '$4')}), 0)::int as count,
            coalesce(sum(n) filter (where ${on('$5', '$6')}), 0)::int as lvlup,
            coalesce(sum(n) filter (where ${on('$7', '$8')}), 0)::int as goninja,
            coalesce(sum(n) filter (where $1 = 'owner' or w.location_id = any($2::text[])), 0)::int as "both"
       from (
         select location_id, 'thread' as channel, '' as body, staff_unread_count as n from message_threads where status = 'open'
         union all
         select location_id, channel, body, 1 from inbound_messages where read_at is null
       ) w`,
    [messageScope(actor), actor.locationIds, asked.one ? [asked.one] : asked.allowed, asked.mark, lvlup.allowed, lvlup.mark, goninja.allowed, goninja.mark],
  )).rows[0];
  return { status: 200, body: { count: row.count, side: 'staff', sides: { lvlup: row.lvlup, goninja: row.goninja, both: row.both } } };
}

export async function handleComms(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor;
  body: Record<string, any>;
  pool: Pool;
  env: NodeJS.ProcessEnv;
}): Promise<{ status: number; body: unknown } | null> {
  const { method, parts, search, actor, pool, env } = input;
  const body = input.body || {};
  if (parts[1] !== 'automations' && parts[1] !== 'messages' && parts[1] !== 'locations') return null;

  if (parts[1] === 'locations' && parts[3] === 'automation-settings') {
    const locationId = assertLocationId(parts[2] || '');
    if (method === 'GET') {
      canSchool(actor, locationId);
      const settings = await loadSettings(pool, locationId);
      return { status: 200, body: { ...settings, sent: false } };
    }
    if (method === 'PATCH') {
      const role = canSchool(actor, locationId);
      if (role !== 'owner' && role !== 'school_lead') throw new CrmError(403, 'forbidden', 'Not allowed.');
      if (body.reviewUrl != null || body.review_url != null) {
        const reviewUrl = String(body.reviewUrl ?? body.review_url);
        if (!/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]*$/.test(reviewUrl) || containsDisallowedContact(reviewUrl)) {
          throw new CrmError(400, 'bad_review_url', 'Review links must be https addresses without phone numbers.');
        }
        await saveReviewLink(pool, locationId, reviewUrl, actor.email);
      }
      if (body.programs && typeof body.programs === 'object') {
        for (const [key, value] of Object.entries(body.programs)) {
          if (!/^[a-z0-9_]+$/.test(key) || typeof value !== 'boolean') {
            throw new CrmError(400, 'bad_programs', 'Program flags must be true or false.');
          }
        }
        await pool.query(
          `update location_automation_settings set programs = programs || $2::jsonb, updated_at = now() where location_id = $1`,
          [locationId, JSON.stringify(body.programs)],
        );
      }
      if (body.toggles && typeof body.toggles === 'object') {
        for (const [key, value] of Object.entries(body.toggles)) {
          if (!/^[a-z0-9_]+$/.test(key) || typeof value !== 'boolean') {
            throw new CrmError(400, 'bad_toggles', 'Toggles must be true or false.');
          }
        }
        await pool.query(
          `update location_automation_settings set toggles = toggles || $2::jsonb, updated_at = now() where location_id = $1`,
          [locationId, JSON.stringify(body.toggles)],
        );
      }
      const settings = await loadSettings(pool, locationId);
      return { status: 200, body: { ...settings, sent: false } };
    }
  }

  if (parts[1] === 'automations' && method === 'GET' && !parts[2]) {
    staffRole(actor);
    const workflows = await loadWorkflows(pool);
    const category = search.get('category') || '';
    const visible = workflows.filter(item => !category || item.category === category);
    return { status: 200, body: { sent: false, dryRun: true, statusLabel: 'Not sending yet', automations: visible.map(summary) } };
  }

  if (parts[1] === 'automations' && method === 'PATCH' && parts[2] && isUuid(parts[2])) {
    if (staffRole(actor) !== 'owner') throw new CrmError(403, 'forbidden', 'Owner only.');
    if (body.enabled === true || body.dryRun === false || body.dry_run === false) {
      throw new CrmError(409, 'delivery_disabled', 'Automations stay in dry-run in this build.');
    }
    const note = body.staffNote == null && body.staff_note == null ? null : String(body.staffNote ?? body.staff_note).slice(0, 500);
    if (note != null && containsDisallowedContact(note)) {
      throw new CrmError(400, 'phone_not_accepted', 'Notes cannot include phone numbers.');
    }
    const updated = await pool.query(
      `update automation_workflows set staff_note = coalesce($2, staff_note) where id = $1
       returning id, code, enabled, dry_run, staff_note`,
      [parts[2], note],
    );
    if (!updated.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    return {
      status: 200,
      body: { ...updated.rows[0], enabled: false, dryRun: true, sent: false },
    };
  }

  if (parts[1] === 'automations' && method === 'POST' && parts[2] === 'evaluate') {
    return evaluate(pool, actor, body, env);
  }

  if (parts[1] === 'automations' && method === 'GET' && parts[2] === 'runs') {
    const role = staffRole(actor);
    const locationId = search.get('locationId') || '';
    if (locationId) canSchool(actor, locationId);
    const rows = await pool.query(
      `select r.id, r.status, r.rendered, r.created_at, w.code, w.category, e.location_id, e.status as enrollment_status, e.exit_reason
       from automation_step_runs r
       join automation_enrollments e on e.id = r.enrollment_id
       join automation_workflows w on w.id = e.workflow_id
       where ($1 = '' or e.location_id = $1)
         and ($2 = 'owner' or e.location_id = any($3::text[]))
       order by r.created_at desc
       limit 100`,
      [locationId, role, actor.locationIds],
    );
    return { status: 200, body: { sent: false, runs: rows.rows.map(row => ({ ...row, rendered: renderedShown(actor, row.location_id, row.rendered) })) } };
  }

  if (parts[1] === 'messages' && parts[2] === 'unread' && method === 'GET') {
    const role = platformRoleOf(actor);
    if (role === 'family') {
      const rows = await pool.query(
        `select id, family_id, member_id, guardian_id::text as guardian_id, family_unread_count
         from message_threads where family_id::text = any($1::text[]) and status = 'open' and family_unread_count > 0`,
        [actor.familyIds],
      );
      const mine = (await threadsFor(pool as unknown as SqlPool, actor, rows.rows)).filter(await ownThreads(pool, actor));
      return { status: 200, body: { count: mine.reduce((sum, row) => sum + Number(row.family_unread_count), 0), side: 'family' } };
    }
    const scope = messageScope(actor);
    if (readSide(search)) return unreadBySide(pool, actor, search);
    const rows = await pool.query(
      `select (select coalesce(sum(staff_unread_count), 0) from message_threads
                where status = 'open' and ($1 = 'owner' or location_id = any($2::text[])))::int
            + (select count(*) from inbound_messages
                where read_at is null and ($1 = 'owner' or location_id = any($2::text[])))::int as count`,
      [scope, actor.locationIds],
    );
    return { status: 200, body: { count: rows.rows[0].count, side: 'staff' } };
  }

  if (parts[1] === 'messages' && parts[2] === 'push-outbox' && method === 'GET') {
    const role = staffRole(actor);
    const rows = await pool.query(
      `select id, thread_id, message_id, audience, location_id, family_id, payload, delivered, dry_run, created_at
       from push_notification_outbox
       where ($1 = 'owner' or location_id = any($2::text[]))
       order by created_at desc
       limit 100`,
      [role, actor.locationIds],
    );
    return { status: 200, body: { sent: false, delivered: false, dryRun: true, items: rows.rows.map(row => ({ ...row, payload: renderedShown(actor, row.location_id, row.payload) })) } };
  }

  if (parts[1] === 'messages' && parts[2] === 'history' && method === 'GET') {
    return messageHistory(pool, actor, search);
  }

  if (parts[1] === 'messages' && parts[2] === 'threads' && method === 'GET' && !parts[3]) {
    const role = platformRoleOf(actor);
    const status = search.get('status') || '';
    if (role === 'family') {
      const rows = await pool.query(
        `select * from message_threads
         where family_id::text = any($1::text[]) and ($2 = '' or status = $2)
         order by coalesce(last_message_at, created_at) desc`,
        [actor.familyIds, status],
      );
      const mine = (await threadsFor(pool as unknown as SqlPool, actor, rows.rows)).filter(await ownThreads(pool, actor));
      return { status: 200, body: { threads: mine.map(threadForFamily) } };
    }
    const side = readSide(search);
    const on = side ? sideView(actor, side, search.get('locationId')) : null;
    const scope = on ? 'side' : staffRole(actor);
    const locationId = on ? on.one : search.get('locationId') || '';
    if (locationId) canSchool(actor, locationId);
    const rows = await pool.query(
      `select t.*, f.display_name as family_name, (select btrim(concat_ws(' ', g.first_name, g.last_name)) from guardians g where g.id = t.guardian_id) as guardian_name
         from message_threads t
         left join families f on f.id = t.family_id
       where ($1 = 'owner' or t.location_id = any($2::text[]))
         and ($3 = '' or t.location_id = $3)
         and ($4 = '' or t.status = $4)
       order by coalesce(t.last_message_at, t.created_at) desc`,
      [scope, on ? on.allowed : actor.locationIds, locationId, status],
    );
    return { status: 200, body: { threads: rows.rows.map(row => ({ ...row, subject: textShown(actor, row.location_id, row.subject) })) } };
  }

  if (parts[1] === 'messages' && parts[2] === 'threads' && method === 'POST' && !parts[3]) {
    const locationId = assertLocationId(String(body.locationId || ''));
    const familyId = String(body.familyId || '');
    const text = assertMessageBody(body.body);
    const subject = sanitizePublicTemplate(String(body.subject || 'Message')).slice(0, 200) || 'Message';
    const category = String(body.category || 'general');
    if (!/^[a-z0-9_]{1,40}$/.test(category)) throw new CrmError(400, 'bad_category', 'Unknown category.');
    const role = platformRoleOf(actor);
    if (role === 'family') {
      if (!actor.familyIds.includes(familyId)) throw new CrmError(404, 'not_found', 'Not found.');
    } else {
      canSchool(actor, locationId);
    }
    let memberId = body.memberId || null;
    if (role === 'family') {
      // A student's own sign-in writes about that student, so it can also read the answer.
      const reach = await familyReach(pool as unknown as SqlPool, actor, familyId);
      if (reach.as === 'student') {
        if (!reach.memberIds.length || (memberId && !reach.memberIds.includes(String(memberId)))) throw new CrmError(404, 'not_found', 'Not found.');
        memberId ||= reach.memberIds[0];
      }
    }
    const memberOk = await pool.query(
      `select id from members where family_id = $1::uuid and ($2::text is null or id::text = $2::text) and location_id = $3 limit 1`,
      [familyId, memberId, locationId],
    );
    if (!memberOk.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    const guardianId = await threadOwner(pool, actor, familyId, role === 'family', body.guardianId);
    const sender = await senderFor(pool, actor, role === 'family' ? 'family' : 'staff', familyId);
    const created = await withTx(pool, async client => {
      const thread = await client.query(
        `insert into message_threads
           (family_id, member_id, location_id, subject, category, status, last_message_at, staff_unread_count, family_unread_count, guardian_id)
         values ($1, $2, $3, $4, $5, 'open', now(), $6, $7, $8)
         returning *`,
        [familyId, memberId, locationId, subject, category, role === 'family' ? 1 : 0, role === 'family' ? 0 : 1, guardianId],
      );
      const message = await client.query(
        `insert into messages (thread_id, sender_type, sender_id, body) values ($1, $2, $3, $4) returning id, body`,
        [thread.rows[0].id, sender.type, sender.id, text],
      );
      const push = await queuePush(client, thread.rows[0], message.rows[0], role === 'family' ? 'staff' : 'family');
      return { thread: role === 'family' ? threadForFamily(thread.rows[0]) : thread.rows[0], messageId: message.rows[0].id, push };
    });
    return { status: 201, body: { ...created, sent: false, delivered: false, dryRun: true } };
  }

  if (parts[1] === 'messages' && parts[2] === 'threads' && parts[3] && method === 'GET' && !parts[4]) {
    const thread = await visibleThread(pool, actor, parts[3]);
    const messages = await pool.query(
      `select id, thread_id, sender_type, sender_id, body, created_at, to_jsonb(messages)->>'pictured' as pictured from messages where thread_id = $1 order by created_at`,
      [thread.id],
    );
    const family = platformRoleOf(actor) === 'family';
    return {
      status: 200,
      body: {
        thread: { ...(family ? threadForFamily(thread) : thread), subject: textShown(actor, thread.location_id, thread.subject) },
        // A family has the picture in their email. Only staff can open it here.
        messages: messages.rows.map(({ pictured, ...row }) => ({
          ...row, body: textShown(actor, thread.location_id, row.body), ...(pictured && !family ? { pictured: textShown(actor, thread.location_id, pictured) } : {}),
        })),
        ...(family ? {} : { destinations: await threadDestinations(pool, thread) }),
      },
    };
  }

  if (parts[1] === 'messages' && parts[2] === 'threads' && parts[3] && parts[4] === 'messages' && method === 'POST') {
    const thread = await visibleThread(pool, actor, parts[3]);
    if (thread.status !== 'open') throw new CrmError(409, 'thread_closed', 'This thread is archived.');
    const text = assertMessageBody(body.body);
    const role = platformRoleOf(actor);
    const senderType = role === 'family' ? 'family' : 'staff';
    const sender = await senderFor(pool, actor, senderType, thread.family_id);
    const saved = await withTx(pool, async client => {
      const message = await client.query(
        `insert into messages (thread_id, sender_type, sender_id, body) values ($1, $2, $3, $4) returning id, body, created_at`,
        [thread.id, sender.type, sender.id, text],
      );
      await client.query(
        `update message_threads
         set last_message_at = now(),
             staff_unread_count = staff_unread_count + $2,
             family_unread_count = family_unread_count + $3
         where id = $1`,
        [thread.id, senderType === 'family' ? 1 : 0, senderType === 'staff' ? 1 : 0],
      );
      const push = await queuePush(client, thread, message.rows[0], senderType === 'family' ? 'staff' : 'family');
      return { message: message.rows[0], push };
    });
    return { status: 201, body: { ...saved, sent: false, delivered: false, dryRun: true } };
  }

  if (parts[1] === 'messages' && parts[2] === 'threads' && parts[3] && parts[4] === 'read' && method === 'POST') {
    const thread = await visibleThread(pool, actor, parts[3]);
    const role = platformRoleOf(actor);
    const readerType = role === 'family' ? 'family' : 'staff';
    const sender = await senderFor(pool, actor, readerType, thread.family_id);
    const readerId = sender.id || actor.email;
    await pool.query(
      `insert into message_read_receipts (thread_id, reader_type, reader_id, last_read_message_id, read_at)
       values ($1, $2, $3, $4, now())
       on conflict (thread_id, reader_type, reader_id)
       do update set last_read_message_id = excluded.last_read_message_id, read_at = now()`,
      [thread.id, readerType, readerId, body.lastReadMessageId || body.last_read_message_id || null],
    );
    await pool.query(
      `update message_threads
       set family_unread_count = case when $2 = 'family' then 0 else family_unread_count end,
           staff_unread_count = case when $2 = 'staff' then 0 else staff_unread_count end
       where id = $1`,
      [thread.id, readerType],
    );
    return { status: 200, body: { read: true, readerType } };
  }

  if (parts[1] === 'automations' || parts[1] === 'messages' || (parts[1] === 'locations' && parts[3] === 'automation-settings')) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  return null;
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** Whose thread a new one is. Null in a family with one purse. */
async function threadOwner(pool: Db, actor: Actor, familyId: string, byFamily: boolean, asked: unknown): Promise<string | null> {
  if (byFamily) {
    const scope = await payerOf(pool, actor, familyId);
    if (scope.separate && !scope.selfId) throw new CrmError(409, 'ask_front_desk', 'Please call the front desk, or ask a parent to write from their own account.');
    return scope.separate ? scope.selfId : null;
  }
  if (!await isSeparate(pool, familyId)) return null;
  const id = String(asked || '');
  if (!isUuid(id) || !(await pool.query(`select 1 from guardian_families where family_id = $1 and guardian_id = $2`, [familyId, id])).rowCount) {
    throw new CrmError(409, 'choose_payer', 'This family has two payers. Choose which parent this message is for.');
  }
  return id;
}

async function senderFor(pool: Db, actor: Actor, type: 'family' | 'staff', familyId: string) {
  if (type === 'family') {
    // Somebody who was given a sign-in is no parent here. Their messages carry the contact they are.
    const { contactId } = await familyReach(pool as unknown as SqlPool, actor, familyId);
    if (contactId) return { type, id: contactId };
    const row = await pool.query(`select id from guardians where email = $1`, [actor.email]);
    return { type, id: row.rows[0]?.id || null };
  }
  const row = await pool.query(`select id from staff_users where email = $1`, [actor.email]);
  return { type, id: row.rows[0]?.id || null };
}

export function catalogCodes() {
  return AUTOMATION_CATALOG.map(item => item.code);
}

export function knownLocation(value: string) {
  return isLocationId(value);
}
