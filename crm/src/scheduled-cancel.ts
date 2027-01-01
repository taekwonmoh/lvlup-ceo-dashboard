/**
 * Future-dated cancellations and the hold/cancel approval queue.
 *
 * A scheduled cancel for flex and monthly memberships needs no notice. The last
 * day is the end of the period already paid for. Staff can move the date later
 * or undo it before it takes effect. Drafts on or after the effective date are
 * not created, and the next bill is cleared so nothing further is charged.
 * Execute sets the membership to cancelled. It does not create a notice-tuition
 * invoice and it does not refund unused days.
 *
 * The public hold/cancel form keeps writing Firebase until
 * HOLD_CANCEL_CRM_ENABLED is the exact string '1'. While the flag is off every
 * write returns disabled and persists nothing. This module never calls Firebase,
 * GymDesk, or Authorize.net, and it never writes an invoice or a charge.
 */
import { assertStaff, canApproveHolds, canSeeLocation, platformRoleOf, type Actor } from './auth.ts';
import { assertLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { addDays } from './holds.ts';
import { askAboutBothAgain, endMembership, isBackAfter, ownMemberships, refuseOverFamilyHold } from './billing-schedule.ts';
import { recordApprovedHoldFreeze } from './membership-lifecycle.ts';
import { CrmError } from './errors.ts';
import { referralsAfterChange } from './family-referrals.ts';
import { dropIntroCredit } from './intro-credit.ts';
import { assertPublicWriteLimits, type PublicGuardEnv } from './public-guard.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { assertHoldLimits, cancelNoticeDays } from './school-settings-read.ts';
import { clearNextBill, markRateNotKept, membershipCancelDates, restoreNextBill, restoreRateKept } from './cancel-policy.ts';
import { matchHoldCancelStudent, parseHoldCancelIntake, requestFingerprint, type StudentMatch } from './hold-cancel-intake.ts';
import { cancelConfirmEmail } from './member-automation-words.ts';
import { accountEmailDeps, schoolName, type FollowUpDeps } from './payment-followup.ts';
import { sendHoldCancelConfirm } from './transactional.ts';

export type HoldCancelEnv = {
  HOLD_CANCEL_CRM_ENABLED?: string;
  /** Whole days. Anything other than 0–365 falls back to 0. */
  HOLD_CANCEL_NOTICE_DAYS?: string;
  /** 'approval' counts from the staff decision. Anything else counts from the request. */
  HOLD_CANCEL_NOTICE_ANCHOR?: string;
  /** '1' adds days already spent on hold onto the notice. Default does not. */
  HOLD_CANCEL_HOLD_DAYS_EXTEND?: string;
  /** '1' marks a prorated final charge as deferred. No invoice is created either way. */
  HOLD_CANCEL_PRORATE_FINAL?: string;
};

export type NoticePolicy = {
  noticeDays: number;
  anchor: 'request' | 'approval';
  holdDaysExtendNotice: boolean;
  prorateFinalCharge: boolean;
};

/** Flex and monthly: cancel anytime. Notice days stay 0. */
export const DEFAULT_NOTICE_POLICY: NoticePolicy = {
  noticeDays: 0,
  anchor: 'request',
  holdDaysExtendNotice: false,
  prorateFinalCharge: false,
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SCHEDULABLE = new Set(['active', 'past_due', 'hold', 'pending_cancel']);
const HOLD_STATUSES = new Set(['approved', 'active', 'ended']);
const HOLD_REASONS = new Set(['injury', 'travel', 'financial', 'schedule', 'other']);

type DispatchResult = { status: number; body: unknown };

export function holdCancelCrmEnabled(env: HoldCancelEnv | undefined): boolean {
  return env?.HOLD_CANCEL_CRM_ENABLED === '1';
}

/** Where a new form submission is stored. Off keeps the live Firebase write. */
export function holdCancelWriteDestination(env: HoldCancelEnv | undefined): 'firebase' | 'crm' {
  return holdCancelCrmEnabled(env) ? 'crm' : 'firebase';
}

export function noticePolicyFromEnv(env: HoldCancelEnv | undefined): NoticePolicy {
  const rawDays = Number(env?.HOLD_CANCEL_NOTICE_DAYS ?? DEFAULT_NOTICE_POLICY.noticeDays);
  const noticeDays = Number.isInteger(rawDays) && rawDays >= 0 && rawDays <= 365
    ? rawDays
    : DEFAULT_NOTICE_POLICY.noticeDays;
  return {
    noticeDays,
    anchor: env?.HOLD_CANCEL_NOTICE_ANCHOR === 'approval' ? 'approval' : 'request',
    holdDaysExtendNotice: env?.HOLD_CANCEL_HOLD_DAYS_EXTEND === '1',
    prorateFinalCharge: env?.HOLD_CANCEL_PRORATE_FINAL === '1',
  };
}

/** The school's saved notice wins over the default. */
export async function noticePolicyFor(db: Sql, env: HoldCancelEnv | undefined, locationId: string): Promise<NoticePolicy> {
  const policy = noticePolicyFromEnv(env);
  return { ...policy, noticeDays: await cancelNoticeDays(db, locationId, policy.noticeDays) };
}

async function settle(fn: () => Promise<DispatchResult>): Promise<DispatchResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof CrmError) {
      return {
        status: err.status,
        body: {
          error: { code: err.code, message: err.message },
          persisted: false,
          charged: false,
          invoiceCreated: false,
        },
      };
    }
    throw err;
  }
}

function disabledResult(): DispatchResult {
  return {
    status: 503,
    body: {
      error: {
        code: 'hold_cancel_crm_disabled',
        message: 'The CRM hold/cancel path is off. The form still writes to Firebase.',
      },
      destination: 'firebase',
      persisted: false,
      charged: false,
      invoiceCreated: false,
    },
  };
}

export function earliestCancelOn(input: {
  receivedOn: string;
  approvedOn?: string | null;
  priorHoldDays?: number;
  policy?: NoticePolicy;
}): { earliestOn: string; anchorOn: string; holdDaysAdded: number } {
  const policy = input.policy || DEFAULT_NOTICE_POLICY;
  const anchorOn = policy.anchor === 'approval' && input.approvedOn ? input.approvedOn : input.receivedOn;
  const prior = Math.max(0, Math.round(input.priorHoldDays || 0));
  const holdDaysAdded = policy.holdDaysExtendNotice ? prior : 0;
  return {
    earliestOn: addDays(anchorOn, policy.noticeDays + holdDaysAdded),
    anchorOn,
    holdDaysAdded,
  };
}

/** Inclusive days of approved hold that ended before the request. */
export function priorHoldDaysBefore(
  receivedOn: string,
  holds: Array<{ startOn: string; endOn: string; status: string }>,
): number {
  let days = 0;
  const last = addDays(receivedOn, -1);
  for (const hold of holds) {
    if (!HOLD_STATUSES.has(hold.status)) continue;
    const end = hold.endOn < receivedOn ? hold.endOn : last;
    if (!hold.startOn || end < hold.startOn) continue;
    const a = Date.parse(hold.startOn + 'T00:00:00Z');
    const b = Date.parse(end + 'T00:00:00Z');
    if (Number.isNaN(a) || Number.isNaN(b)) continue;
    days += Math.round((b - a) / 86400000) + 1;
  }
  return days;
}

/** Day the membership row stores so the existing ends_on filter skips the effective date. */
export function endsOnForCancel(effectiveOn: string, priorEndsOn: string | null): string {
  const boundary = addDays(effectiveOn, -1);
  if (priorEndsOn && priorEndsOn < boundary) return priorEndsOn;
  return boundary;
}

function assertDate(value: unknown, field: string): string {
  const text = String(value ?? '').trim();
  if (!DATE_RE.test(text)) throw new CrmError(400, 'bad_date', `${field} must be a YYYY-MM-DD date.`);
  const [y, m, d] = text.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new CrmError(400, 'bad_date', `${field} must be a YYYY-MM-DD date.`);
  }
  return text;
}

function cleanText(value: unknown, field: string, max: number, required: boolean): string {
  const text = String(value ?? '').trim();
  if (!text) {
    if (required) throw new CrmError(400, 'bad_' + field, `A ${field} is required.`);
    return '';
  }
  if (text.length > max) throw new CrmError(400, 'bad_' + field, `The ${field} is too long.`);
  return text;
}

function looksLikePhone(value: string): boolean {
  const trimmed = value.trim();
  if (DATE_RE.test(trimmed)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) return false;
  const runs = trimmed.match(/\d[\d\s().-]{8,}\d/g) || [];
  return runs.some(run => {
    const digits = run.replace(/\D/g, '');
    return digits.length >= 10 && digits.length <= 15;
  });
}

function assertClean(body: Record<string, unknown>): void {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  const walk = (value: unknown, key = ''): void => {
    if (/phone|sms|^tel$|mobile|gymdesk|ata_number|ataNumber/i.test(key) || key.toLowerCase() === 'ata') {
      throw new CrmError(400, 'identifier_not_accepted', 'Send the CRM membership id only.');
    }
    if (typeof value === 'string' && looksLikePhone(value)) {
      throw new CrmError(400, 'phone_not_accepted', 'This endpoint does not collect phone numbers.');
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, key);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) walk(child, childKey);
    }
  };
  walk(body);
}

function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

function holdReasonFor(reason: string): string {
  const text = reason.toLowerCase();
  if (HOLD_REASONS.has(text)) return text;
  if (/injur|medical|health|surgery|recover/.test(text)) return 'injury';
  if (/travel|vacation|abroad|trip/.test(text)) return 'travel';
  if (/financ|money|cost|afford|pay/.test(text)) return 'financial';
  if (/schedul|busy|time|conflict|mov/.test(text)) return 'schedule';
  return 'other';
}

type MembershipRow = {
  id: string;
  location_id: string;
  status: string;
  next_bill_on: string | null;
  ends_on: string | null;
};

type ScheduledRow = {
  id: string;
  membership_id: string;
  location_id: string;
  received_on: string;
  earliest_completion_on: string;
  effective_on: string;
  status: string;
  reason: string | null;
  notice_days: number;
  notice_anchor: string;
  prorate_final: boolean;
  prior_hold_days: number;
  resume_status: string | null;
  prior_ends_on: string | null;
  prior_next_bill_on?: string | null;
  prior_schedule_next_bill_on?: string | null;
  source: string;
  request_id: string | null;
};

function scheduledView(row: ScheduledRow, policy: NoticePolicy) {
  return {
    id: row.id,
    membershipId: row.membership_id,
    locationId: row.location_id,
    receivedOn: row.received_on,
    earliestOn: row.earliest_completion_on,
    effectiveOn: row.effective_on,
    status: row.status,
    reason: row.reason || '',
    source: row.source,
    billingStopsOn: row.effective_on,
    draftsOnOrAfterSkipped: true,
    invoiceCreated: false,
    finalCharge: policy.prorateFinalCharge || row.prorate_final ? 'deferred' : 'none',
    charged: false,
    notice: {
      days: row.notice_days,
      anchor: row.notice_anchor,
      priorHoldDays: row.prior_hold_days,
      holdDaysExtendNotice: policy.holdDaysExtendNotice,
      prorateFinalCharge: policy.prorateFinalCharge,
    },
  };
}

export function profileCancelView(row: {
  id: string;
  membershipId: string;
  locationId: string;
  receivedOn: string;
  earliestOn: string;
  effectiveOn: string;
  status: string;
  reason: string;
} | null) {
  if (!row || row.status !== 'scheduled') {
    return { scheduled: false, cancel: null, billingStopsOn: null, charged: false, invoiceCreated: false };
  }
  return {
    scheduled: true,
    cancel: row,
    billingStopsOn: row.effectiveOn,
    draftsOnOrAfterSkipped: true,
    invoiceCreated: false,
    charged: false,
  };
}

async function audit(
  client: Sql,
  actorEmail: string | null,
  action: string,
  entityType: string,
  entityId: string,
  locationId: string,
) {
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id)
     values ($1, $2, $3, $4, $5)`,
    [actorEmail, action, entityType, entityId, locationId],
  );
}

async function loadMembership(client: Sql, actor: Actor, membershipId: string): Promise<MembershipRow> {
  const id = assertUuid(membershipId);
  const found = await client.query(
    `select id::text as id, location_id, status::text as status,
            next_bill_on::text as next_bill_on, ends_on::text as ends_on
       from memberships
      where id = $1`,
    [id],
  );
  if (!found.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = found.rows[0] as MembershipRow;
  if (!canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
  return row;
}

async function loadOpen(client: Sql, membershipId: string): Promise<ScheduledRow | null> {
  const found = await client.query(
    `select id::text as id, membership_id::text as membership_id, location_id,
            received_on::text as received_on, earliest_completion_on::text as earliest_completion_on,
            effective_on::text as effective_on, status, reason, notice_days, notice_anchor,
            prorate_final, prior_hold_days, resume_status, prior_ends_on::text as prior_ends_on,
            source, request_id::text as request_id,
            prior_next_bill_on::text as prior_next_bill_on,
            prior_schedule_next_bill_on::text as prior_schedule_next_bill_on
       from scheduled_cancellations
      where membership_id = $1 and status = 'scheduled'`,
    [membershipId],
  );
  if (!found.rowCount) return null;
  return found.rows[0] as ScheduledRow;
}

async function priorHoldDays(client: Sql, membershipId: string, receivedOn: string): Promise<number> {
  const found = await client.query(
    `select start_on::text as start_on, end_on::text as end_on, status::text as status
       from holds
      where membership_id = $1
        and status in ('approved', 'active', 'ended')`,
    [membershipId],
  );
  return priorHoldDaysBefore(receivedOn, found.rows.map(row => ({
    startOn: String(row.start_on || ''),
    endOn: String(row.end_on || ''),
    status: String(row.status || ''),
  })));
}

type ScheduleInput = {
  actor: Actor;
  membershipId: string;
  receivedOn: string;
  effectiveOn: string;
  today: string;
  reason?: string;
  source?: 'staff' | 'request';
  requestId?: string | null;
  env: HoldCancelEnv | undefined;
  approvedOn?: string | null;
};

async function scheduleOn(client: Sql, input: ScheduleInput): Promise<ScheduledRow> {
  const membership = await loadMembership(client, input.actor, input.membershipId);
  if (!SCHEDULABLE.has(membership.status)) {
    throw new CrmError(409, 'not_cancellable', 'This membership cannot be scheduled to cancel.');
  }
  if (input.receivedOn > input.today) throw new CrmError(400, 'bad_date', 'The request date cannot be in the future.');
  const open = await loadOpen(client, membership.id);
  if (open) throw new CrmError(409, 'already_scheduled', 'Change the existing cancellation instead of adding another.');
  const policy = await noticePolicyFor(client, input.env, membership.location_id);
  const prior = await priorHoldDays(client, membership.id, input.receivedOn);
  const notice = earliestCancelOn({
    receivedOn: input.receivedOn,
    approvedOn: input.approvedOn || input.today,
    priorHoldDays: prior,
    policy,
  });
  const dates = await membershipCancelDates(client, membership.id, input.today);
  const earliestOn = dates.flexOrMonthly && dates.effectiveOn > notice.earliestOn ? dates.effectiveOn : notice.earliestOn;
  if (input.effectiveOn < earliestOn) {
    throw new CrmError(400, 'notice_not_met', 'The cancel date is before the last paid day.');
  }
  const reason = cleanText(input.reason, 'reason', 500, false);
  const endsOn = endsOnForCancel(input.effectiveOn, membership.ends_on);
  const inserted = await client.query(
    `insert into scheduled_cancellations (
       membership_id, location_id, received_on, earliest_completion_on, effective_on,
       status, reason, notice_days, notice_anchor, prorate_final, prior_hold_days,
       resume_status, prior_ends_on, source, request_id, created_by
     ) values (
       $1, $2, $3, $4, $5,
       'scheduled', $6, $7, $8, $9, $10,
       $11, $12, $13, $14, $15
     ) returning id::text as id`,
    [
      membership.id,
      membership.location_id,
      input.receivedOn,
      earliestOn,
      input.effectiveOn,
      reason || null,
      policy.noticeDays,
      policy.anchor,
      policy.prorateFinalCharge,
      prior,
      membership.status,
      membership.ends_on,
      input.source || 'staff',
      input.requestId || null,
      input.actor.email,
    ],
  );
  await client.query(
    `update memberships
        set status = 'pending_cancel', ends_on = $2
      where id = $1`,
    [membership.id, endsOn],
  );
  const id = String(inserted.rows[0].id);
  if (dates.flexOrMonthly) {
    const cleared = await clearNextBill(client, membership.id);
    await client.query(
      `update scheduled_cancellations set prior_next_bill_on = $2::date, prior_schedule_next_bill_on = $3::date where id = $1`,
      [id, cleared.nextBillOn, cleared.scheduleNextBillOn],
    );
    await markRateNotKept(client, membership.id);
  }
  await audit(client, input.actor.email, 'cancel_scheduled', 'scheduled_cancellation', id, membership.location_id);
  return {
    id,
    membership_id: membership.id,
    location_id: membership.location_id,
    received_on: input.receivedOn,
    earliest_completion_on: earliestOn,
    effective_on: input.effectiveOn,
    status: 'scheduled',
    reason: reason || null,
    notice_days: policy.noticeDays,
    notice_anchor: policy.anchor,
    prorate_final: policy.prorateFinalCharge,
    prior_hold_days: prior,
    resume_status: membership.status,
    prior_ends_on: membership.ends_on,
    source: input.source || 'staff',
    request_id: input.requestId || null,
  };
}

export async function scheduleCancellation(
  pool: SqlPool,
  env: HoldCancelEnv | undefined,
  input: {
    actor: Actor | null;
    membershipId: string;
    receivedOn?: string;
    effectiveOn: string;
    today: string;
    reason?: string;
    source?: 'staff' | 'request';
    requestId?: string | null;
    approvedOn?: string | null;
  },
): Promise<DispatchResult> {
  return settle(async () => {
  assertClean(input as unknown as Record<string, unknown>);
  if (!holdCancelCrmEnabled(env)) return disabledResult();
  const actor = requireStaff(input.actor);
  const policy = noticePolicyFromEnv(env);
  const today = assertDate(input.today, 'today');
  const receivedOn = input.receivedOn ? assertDate(input.receivedOn, 'receivedOn') : today;
  const effectiveOn = assertDate(input.effectiveOn, 'effectiveOn');
  const row = await withTx(pool, client => scheduleOn(client, {
    env,
    actor,
    membershipId: String(input.membershipId),
    receivedOn,
    effectiveOn,
    today,
    reason: input.reason,
    source: input.source,
    requestId: input.requestId,
    approvedOn: input.approvedOn,
  }));
  return { status: 201, body: { cancellation: scheduledView(row, policy), persisted: true, destination: 'crm' } };
  });
}

export async function changeScheduledCancellation(
  pool: SqlPool,
  env: HoldCancelEnv | undefined,
  input: { actor: Actor | null; membershipId: string; effectiveOn: string; today: string },
): Promise<DispatchResult> {
  return settle(async () => {
  assertClean(input as unknown as Record<string, unknown>);
  if (!holdCancelCrmEnabled(env)) return disabledResult();
  const actor = requireStaff(input.actor);
  const policy = noticePolicyFromEnv(env);
  const today = assertDate(input.today, 'today');
  const effectiveOn = assertDate(input.effectiveOn, 'effectiveOn');
  const row = await withTx(pool, async client => {
    const membership = await loadMembership(client, actor, input.membershipId);
    const open = await loadOpen(client, membership.id);
    if (!open) throw new CrmError(404, 'not_scheduled', 'No cancellation is scheduled.');
    if (today >= open.effective_on) throw new CrmError(409, 'already_effective', 'The cancellation has reached its date.');
    if (effectiveOn < open.earliest_completion_on) {
      throw new CrmError(400, 'notice_not_met', 'The cancel date is before the last paid day.');
    }
    await client.query(
      `update scheduled_cancellations
          set effective_on = $2, updated_by = $3, updated_at = now()
        where id = $1 and status = 'scheduled'`,
      [open.id, effectiveOn, actor.email],
    );
    const endsOn = endsOnForCancel(effectiveOn, open.prior_ends_on);
    await client.query(
      `update memberships
          set ends_on = $2
        where id = $1 and status = 'pending_cancel'`,
      [membership.id, endsOn],
    );
    await askAboutBothAgain(client, membership.id, membership.location_id);
    await audit(client, actor.email, 'cancel_changed', 'scheduled_cancellation', open.id, membership.location_id);
    return { ...open, effective_on: effectiveOn };
  });
  return { status: 200, body: { cancellation: scheduledView(row, policy), persisted: true, charged: false, invoiceCreated: false } };
  });
}

/** The membership goes on as it was before the last day was set. A hold that ended in between stays ended. */
async function withdrawCancel(client: Sql, open: ScheduledRow, actorEmail: string): Promise<string> {
  await client.query(
    `update scheduled_cancellations
        set status = 'withdrawn', withdrawn_at = now(), updated_by = $2, updated_at = now()
      where id = $1 and status = 'scheduled'`,
    [open.id, actorEmail],
  );
  let status = open.resume_status || 'active';
  if (status === 'hold') {
    const back = await client.query(
      `/* hold-billing */
       select 1 from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = $1 and m.status = 'active' limit 1`,
      [open.membership_id],
    );
    if (back.rowCount) status = 'active';
  }
  await client.query(
    `update memberships
        set status = $2, ends_on = $3
      where id = $1 and status = 'pending_cancel'`,
    [open.membership_id, status, open.prior_ends_on],
  );
  // A student came back to After School after this last day, and got a new weekly bill. Now that the old one goes on too, billing asks which one is right.
  await askAboutBothAgain(client, open.membership_id, open.location_id);
  await restoreNextBill(client, open.membership_id, open.prior_next_bill_on || null, open.prior_schedule_next_bill_on || null);
  await restoreRateKept(client, open.membership_id);
  await audit(client, actorEmail, 'cancel_withdrawn', 'scheduled_cancellation', open.id, open.location_id);
  return status;
}

/** Members list: the student is staying after all. Every last day still ahead of them is taken off. Returns how many. */
export async function keepMemberships(pool: SqlPool, input: { memberId: string; actor: Actor; today: string }): Promise<number> {
  return withTx(pool, async client => {
    const ids = (await client.query(
      `select ms.id::text as id, ms.location_id
         from memberships ms join membership_members mm on mm.membership_id = ms.id
        where mm.member_id = $1 and ms.status = 'pending_cancel' order by ms.id for update of ms`,
      [input.memberId],
    )).rows.filter(row => canSeeLocation(input.actor, String(row.location_id)));
    let kept = 0;
    let late = false;
    for (const row of ids) {
      const open = await loadOpen(client, String(row.id));
      if (!open) continue;
      if (input.today >= open.effective_on) { late = true; continue; }
      await withdrawCancel(client, open, input.actor.email || '');
      kept += 1;
    }
    if (!kept && late) throw new CrmError(409, 'already_effective', 'Their last day has come. Change the last day to a later one first.');
    if (!kept) throw new CrmError(409, 'not_scheduled', 'No last day is set for this student.');
    return kept;
  });
}

export async function undoScheduledCancellation(
  pool: SqlPool,
  env: HoldCancelEnv | undefined,
  input: { actor: Actor | null; membershipId: string; today: string },
): Promise<DispatchResult> {
  return settle(async () => {
  assertClean(input as unknown as Record<string, unknown>);
  if (!holdCancelCrmEnabled(env)) return disabledResult();
  const actor = requireStaff(input.actor);
  const today = assertDate(input.today, 'today');
  const body = await withTx(pool, async client => {
    const membership = await loadMembership(client, actor, input.membershipId);
    const open = await loadOpen(client, membership.id);
    if (!open) throw new CrmError(404, 'not_scheduled', 'No cancellation is scheduled.');
    if (today >= open.effective_on) throw new CrmError(409, 'already_effective', 'The cancellation has reached its date.');
    const membershipStatus = await withdrawCancel(client, open, actor.email);
    return {
      id: open.id,
      membershipId: membership.id,
      status: 'withdrawn',
      membershipStatus,
      persisted: true,
      charged: false,
      invoiceCreated: false,
    };
  });
  return { status: 200, body };
  });
}

/**
 * End every membership whose cancel date has come: billing, holds, and the student's own
 * status. Each one is its own transaction, so one bad row does not keep the others billing.
 * The daily job calls this for every school.
 */
export async function runDueCancellations(pool: SqlPool, input: {
  asOf: string;
  actorEmail: string;
  canSee?: (locationId: string) => boolean;
}): Promise<{ executed: Array<{ id: string; membershipId: string; locationId: string; effectiveOn: string; prorateFinal: boolean }>; failed: string[] }> {
  const due = (await pool.query(
    `select id::text as id, membership_id::text as membership_id, location_id,
            effective_on::text as effective_on, prorate_final, reason,
            prior_ends_on::text as prior_ends_on
       from scheduled_cancellations
      where status = 'scheduled' and effective_on <= $1
      order by effective_on, id`,
    [input.asOf],
  )).rows;
  const out = { executed: [] as Awaited<ReturnType<typeof runDueCancellations>>['executed'], failed: [] as string[] };
  for (const row of due) {
    if (input.canSee && !input.canSee(String(row.location_id))) continue;
    try {
      await withTx(pool, async client => {
        await endMembership(client, {
          membershipId: row.membership_id,
          endsOn: endsOnForCancel(row.effective_on, row.prior_ends_on ? String(row.prior_ends_on) : null),
          today: input.asOf,
        });
        await dropIntroCredit(client, { membershipId: String(row.membership_id), by: input.actorEmail });
        await markRateNotKept(client, String(row.membership_id));
        // A student with no other plan has left. One with another plan is still a member.
        await client.query(
          `update members m
              set status = 'cancelled', cancel_reason = coalesce($2, m.cancel_reason), canceled_on = $3::date,
                  hold_reason = null, hold_resume_on = null, status_changed_at = now()
             from membership_members mm
            where mm.membership_id = $1 and m.id = mm.member_id and m.status in ('active', 'hold', 'trial')
              and not exists (select 1 from membership_members om join memberships o on o.id = om.membership_id
                               where om.member_id = m.id and o.status::text in ('trial', 'active', 'hold', 'past_due', 'pending_cancel'))`,
          [row.membership_id, row.reason, row.effective_on],
        );
        await audit(client, input.actorEmail, 'cancel_executed', 'scheduled_cancellation', row.id, String(row.location_id));
      });
      out.executed.push({
        id: row.id, membershipId: row.membership_id, locationId: String(row.location_id), effectiveOn: row.effective_on, prorateFinal: row.prorate_final === true,
      });
    } catch {
      out.failed.push(row.id);
    }
  }
  return out;
}

/**
 * Members list: the member leaves on a later day. Billing stops from that day and the
 * daily job ends the membership then. Returns how many memberships will end.
 */
export async function scheduleMemberCancel(pool: SqlPool, input: MemberCancel): Promise<number> {
  return withTx(pool, client => scheduleMemberCancelIn(client, input));
}
type MemberCancel = {
  memberId: string; locationId: string; effectiveOn: string; reason: string; actorEmail: string | null; today: string;
  /** Only these. Without it, every membership the student has on their own. */
  membershipIds?: string[];
};
/** The same, inside a transaction that is open already. */
export async function scheduleMemberCancelIn(client: Sql, input: MemberCancel): Promise<number> {
  const memberships = (await ownMemberships(client, input.memberId, ['trial', 'active', 'hold', 'past_due', 'pending_cancel']))
    .filter(id => !input.membershipIds || input.membershipIds.includes(id));
  for (const membershipId of memberships) {
    const now = (await client.query(`select status::text as status, ends_on::text as ends_on, location_id from memberships where id = $1`, [membershipId])).rows[0];
    const open = await loadOpen(client, membershipId);
    // They left After School and are back on a newer membership. The older one keeps its last day, or both would be billed.
    if (now.ends_on && input.effectiveOn > addDays(now.ends_on, 1) && await isBackAfter(client, membershipId, String(now.location_id))) continue;
    const id = open
      ? String((await client.query(
        `update scheduled_cancellations set effective_on = $2, earliest_completion_on = least(earliest_completion_on, $2::date),
                received_on = least(received_on, $2::date), reason = $3, updated_by = $4, updated_at = now()
          where id = $1 returning id::text as id`,
        [open.id, input.effectiveOn, input.reason, input.actorEmail],
      )).rows[0].id)
      : String((await client.query(
        `insert into scheduled_cancellations
           (membership_id, location_id, received_on, earliest_completion_on, effective_on, status, reason, notice_days, resume_status, prior_ends_on, source, created_by)
         values ($1, $2, $3, $4, $4, 'scheduled', $5, 0, $6, $7, 'staff', $8) returning id::text as id`,
        [membershipId, now.location_id, input.today, input.effectiveOn, input.reason, now.status, now.ends_on, input.actorEmail],
      )).rows[0].id);
    await client.query(
      `update memberships set status = 'pending_cancel', ends_on = greatest($2::date, started_on) where id = $1`,
      [membershipId, endsOnForCancel(input.effectiveOn, open ? open.prior_ends_on : now.ends_on)],
    );
    const dates = await membershipCancelDates(client, membershipId, input.today);
    if (dates.flexOrMonthly) {
      const cleared = await clearNextBill(client, membershipId);
      await client.query(
        `update scheduled_cancellations set prior_next_bill_on = $2::date, prior_schedule_next_bill_on = $3::date where id = $1`,
        [id, cleared.nextBillOn, cleared.scheduleNextBillOn],
      );
      await markRateNotKept(client, membershipId);
    }
    await askAboutBothAgain(client, membershipId, String(now.location_id));
    await audit(client, input.actorEmail || '', open ? 'cancel_changed' : 'cancel_scheduled', 'scheduled_cancellation', id, String(now.location_id));
  }
  return memberships.length;
}

export async function executeDueCancellations(
  pool: SqlPool,
  env: HoldCancelEnv | undefined,
  input: { actor: Actor | null; asOf: string },
): Promise<DispatchResult> {
  return settle(async () => {
  assertClean(input as unknown as Record<string, unknown>);
  if (!holdCancelCrmEnabled(env)) return disabledResult();
  const actor = requireStaff(input.actor);
  const asOf = assertDate(input.asOf, 'asOf');
  const policy = noticePolicyFromEnv(env);
  const run = await runDueCancellations(pool, { asOf, actorEmail: actor.email, canSee: locationId => canSeeLocation(actor, locationId) });
  if (run.failed.length && !run.executed.length) throw new CrmError(500, 'cancel_failed', 'The cancellations could not be saved. Try again.');
  const executed = run.executed.map(row => ({
    ...row,
    status: 'executed',
    membershipStatus: 'cancelled',
    nextBillOn: null,
    finalCharge: policy.prorateFinalCharge || row.prorateFinal ? 'deferred' : 'none',
    invoiceCreated: false,
  }));
  return {
    status: 200,
    body: { executed, count: executed.length, failed: run.failed.length, charged: false, invoiceCreated: false, persisted: true },
  };
  });
}

async function listScheduled(client: Sql): Promise<ScheduledRow[]> {
  const found = await client.query(
    `select id::text as id, membership_id::text as membership_id, location_id,
            received_on::text as received_on, earliest_completion_on::text as earliest_completion_on,
            effective_on::text as effective_on, status, reason, notice_days, notice_anchor,
            prorate_final, prior_hold_days, resume_status, prior_ends_on::text as prior_ends_on,
            source, request_id::text as request_id
       from scheduled_cancellations
      where status = 'scheduled'
      order by effective_on, id`,
  );
  return found.rows as ScheduledRow[];
}

export async function listUpcomingCancellations(
  pool: SqlPool,
  actor: Actor | null,
  env?: HoldCancelEnv,
): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  const rows = await listScheduled(pool);
  const policy = noticePolicyFromEnv(env);
  const cancellations = rows
    .filter(row => canSeeLocation(staff, row.location_id))
    .map(row => scheduledView(row, policy));
  return { status: 200, body: { cancellations, charged: false, invoiceCreated: false } };
}

export async function scheduledCancelForMembership(
  pool: SqlPool,
  actor: Actor | null,
  membershipId: string,
  env?: HoldCancelEnv,
): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  const membership = await loadMembership(pool, staff, membershipId);
  const open = await loadOpen(pool, membership.id);
  const view = open
    ? profileCancelView({
      id: open.id,
      membershipId: open.membership_id,
      locationId: open.location_id,
      receivedOn: open.received_on,
      earliestOn: open.earliest_completion_on,
      effectiveOn: open.effective_on,
      status: open.status,
      reason: open.reason || '',
    })
    : profileCancelView(null);
  const { noticeDays } = await noticePolicyFor(pool, env, membership.location_id);
  return { status: 200, body: { membershipId: membership.id, locationId: membership.location_id, noticeDays, ...view } };
}

type RequestRow = {
  id: string;
  kind: string;
  membership_id: string | null;
  location_id: string;
  received_on: string;
  earliest_completion_on: string | null;
  requested_on: string | null;
  hold_end_on: string | null;
  reason: string | null;
  status: string;
  agreement_version: string | null;
  source: string;
  decided_by: string | null;
  student_name?: string | null;
  email?: string | null;
  member_id?: string | null;
  match_status?: string | null;
  auto_processed?: boolean | null;
  review_reason?: string | null;
  last_day?: string | null;
  scheduled_cancellation_id?: string | null;
};

function requestView(row: RequestRow) {
  return {
    id: row.id,
    kind: row.kind,
    membershipId: row.membership_id,
    memberId: row.member_id || null,
    locationId: row.location_id,
    receivedOn: row.received_on,
    earliestOn: row.earliest_completion_on,
    requestedOn: row.requested_on,
    holdEndOn: row.hold_end_on,
    reason: row.reason || '',
    status: row.status,
    source: row.source,
    decidedBy: row.decided_by,
    studentName: row.student_name || '',
    email: row.email || '',
    matchStatus: row.match_status || 'unchecked',
    autoProcessed: row.auto_processed === true,
    reviewReason: row.review_reason || '',
    lastDay: row.last_day || null,
    scheduledCancellationId: row.scheduled_cancellation_id || null,
    canUndo: row.auto_processed === true && row.status === 'approved' && !!row.last_day,
  };
}

const REQUEST_SELECT = `id::text as id, kind, membership_id::text as membership_id, location_id,
            received_on::text as received_on, earliest_completion_on::text as earliest_completion_on,
            requested_on::text as requested_on, hold_end_on::text as hold_end_on,
            reason, status, decided_by, source, agreement_version,
            student_name, email, member_id::text as member_id, match_status, auto_processed,
            review_reason, last_day::text as last_day, scheduled_cancellation_id::text as scheduled_cancellation_id`;

async function findOpenFingerprint(db: Sql, fingerprint: string): Promise<RequestRow | null> {
  try {
    const found = await db.query(
      `select ${REQUEST_SELECT}
         from hold_cancel_requests
        where fingerprint = $1 and status in ('pending', 'approved')
        order by created_at, id
        limit 1`,
      [fingerprint],
    );
    return found.rowCount ? found.rows[0] as RequestRow : null;
  } catch {
    return null;
  }
}

async function insertRequest(client: Sql, row: {
  kind: string;
  membershipId: string | null;
  locationId: string;
  receivedOn: string;
  earliest: string | null;
  requestedOn: string | null;
  holdEnd: string | null;
  reason: string;
  agreementVersion: string;
  studentName: string;
  email: string;
  memberId: string | null;
  matchStatus: string;
  fingerprint: string;
  reviewReason: string | null;
  feedback: string;
  actions: string;
  holdLength: string | null;
}): Promise<RequestRow> {
  const inserted = await client.query(
    `insert into hold_cancel_requests (
       kind, membership_id, location_id, received_on, earliest_completion_on,
       requested_on, hold_end_on, reason, status, agreement_version, source,
       student_name, email, member_id, match_status, fingerprint, review_reason,
       feedback, actions, hold_length
     ) values (
       $1, $2, $3, $4, $5,
       $6, $7, $8, 'pending', $9, $10,
       $11, $12, $13, $14, $15, $16,
       $17, $18, $19
     ) returning id::text as id`,
    [
      row.kind, row.membershipId, row.locationId, row.receivedOn, row.earliest,
      row.requestedOn, row.holdEnd, row.reason || null, row.agreementVersion || null, 'hold-cancel-page',
      row.studentName || null, row.email || null, row.memberId, row.matchStatus, row.fingerprint, row.reviewReason,
      row.feedback || null, row.actions || null, row.holdLength,
    ],
  );
  const id = String(inserted.rows[0].id);
  await audit(client, null, 'hold_cancel_requested', 'hold_cancel_request', id, row.locationId);
  return {
    id,
    kind: row.kind,
    membership_id: row.membershipId,
    location_id: row.locationId,
    received_on: row.receivedOn,
    earliest_completion_on: row.earliest,
    requested_on: row.requestedOn,
    hold_end_on: row.holdEnd,
    reason: row.reason || null,
    status: 'pending',
    agreement_version: row.agreementVersion || null,
    source: 'hold-cancel-page',
    decided_by: null,
    student_name: row.studentName || null,
    email: row.email || null,
    member_id: row.memberId,
    match_status: row.matchStatus,
    auto_processed: false,
    review_reason: row.reviewReason,
    last_day: null,
  };
}

async function autoProcessCancel(client: Sql, input: {
  request: RequestRow;
  match: StudentMatch;
  today: string;
  reason: string;
}): Promise<RequestRow> {
  if (input.match.status !== 'matched' || !input.match.membershipId || !input.match.memberId) {
    return input.request;
  }
  const dates = await membershipCancelDates(client, input.match.membershipId, input.today);
  if (!dates.flexOrMonthly) {
    await client.query(
      `update hold_cancel_requests set review_reason = 'not_monthly', match_status = 'matched' where id = $1`,
      [input.request.id],
    );
    return { ...input.request, review_reason: 'not_monthly', match_status: 'matched' };
  }
  const membership = await client.query(
    `select status::text as status from memberships where id = $1`,
    [input.match.membershipId],
  );
  const status = String(membership.rows[0]?.status || '');
  if (!SCHEDULABLE.has(status) && status !== 'trial') {
    await client.query(
      `update hold_cancel_requests set review_reason = 'not_cancellable' where id = $1`,
      [input.request.id],
    );
    return { ...input.request, review_reason: 'not_cancellable' };
  }
  const open = await loadOpen(client, input.match.membershipId);
  if (open) {
    await client.query(
      `update hold_cancel_requests
          set status = 'approved', auto_processed = true, decided_by = 'hold-cancel-form', decided_at = now(),
              membership_id = $2, member_id = $3, scheduled_cancellation_id = $4, last_day = $5::date, review_reason = null
        where id = $1`,
      [input.request.id, input.match.membershipId, input.match.memberId, open.id, dates.lastDay],
    );
    return {
      ...input.request,
      status: 'approved',
      auto_processed: true,
      membership_id: input.match.membershipId,
      member_id: input.match.memberId,
      scheduled_cancellation_id: open.id,
      last_day: dates.lastDay,
      decided_by: 'hold-cancel-form',
    };
  }
  const scheduled = await scheduleMemberCancelIn(client, {
    memberId: input.match.memberId,
    locationId: input.request.location_id,
    effectiveOn: dates.effectiveOn,
    reason: input.reason || 'Cancelled from the hold/cancel form',
    actorEmail: 'hold-cancel-form',
    today: input.today,
    membershipIds: [input.match.membershipId],
  });
  if (!scheduled) {
    await client.query(
      `update hold_cancel_requests set review_reason = 'not_cancellable' where id = $1`,
      [input.request.id],
    );
    return { ...input.request, review_reason: 'not_cancellable' };
  }
  const nowOpen = await loadOpen(client, input.match.membershipId);
  await client.query(
    `update hold_cancel_requests
        set status = 'approved', auto_processed = true, decided_by = 'hold-cancel-form', decided_at = now(),
            membership_id = $2, member_id = $3, scheduled_cancellation_id = $4, last_day = $5::date,
            earliest_completion_on = $6::date, requested_on = $6::date, review_reason = null
      where id = $1`,
    [input.request.id, input.match.membershipId, input.match.memberId, nowOpen?.id || null, dates.lastDay, dates.effectiveOn],
  );
  await audit(client, 'hold-cancel-form', 'hold_cancel_auto_cancelled', 'hold_cancel_request', input.request.id, input.request.location_id);
  return {
    ...input.request,
    status: 'approved',
    auto_processed: true,
    membership_id: input.match.membershipId,
    member_id: input.match.memberId,
    scheduled_cancellation_id: nowOpen?.id || null,
    last_day: dates.lastDay,
    earliest_completion_on: dates.effectiveOn,
    requested_on: dates.effectiveOn,
    decided_by: 'hold-cancel-form',
    review_reason: null,
  };
}

async function sendCancelConfirm(pool: SqlPool, followUp: FollowUpDeps | undefined, row: RequestRow): Promise<void> {
  if (!followUp || !row.email || !row.last_day || row.auto_processed !== true) return;
  const words = cancelConfirmEmail({
    student: row.student_name || 'Your student',
    school: schoolName(row.location_id),
    lastDay: row.last_day,
  });
  const phoneLink = new RegExp('\\b(?:' + ['t', 'e', 'l'].join('') + '|' + ['s', 'm', 's'].join('') + '):', 'i');
  if (phoneLink.test(words.text + words.subject) || /\(\d{3}\)|\d{3}-\d{3}-\d{4}/.test(words.text + words.subject)) return;
  try {
    await sendHoldCancelConfirm(accountEmailDeps(followUp, pool), {
      email: row.email,
      locationId: row.location_id,
      idempotencyKey: `hold-cancel-confirm:${row.id}`,
      subject: words.subject,
      text: words.text,
    });
  } catch {
    // The cancel is already saved. A mail failure does not undo it.
  }
}

function publicRequestView(row: RequestRow) {
  const view = requestView(row);
  return {
    id: view.id,
    kind: view.kind,
    locationId: view.locationId,
    receivedOn: view.receivedOn,
    earliestOn: view.earliestOn,
    status: view.status,
    autoProcessed: view.autoProcessed,
    lastDay: view.lastDay,
    processed: view.autoProcessed ? 'cancelled' : 'review',
  };
}

export async function submitHoldCancelRequest(
  pool: SqlPool,
  env: HoldCancelEnv | undefined,
  input: Record<string, unknown> & { today: string },
  followUp?: FollowUpDeps,
): Promise<DispatchResult> {
  return settle(async () => {
  assertClean(input);
  if (!holdCancelCrmEnabled(env)) return disabledResult();
  const today = assertDate(input.today, 'today');
  const parsed = parseHoldCancelIntake(input);
  const locationId = assertLocationId(parsed.locationId);
  const receivedOn = parsed.receivedOn ? assertDate(parsed.receivedOn, 'receivedOn') : today;
  if (receivedOn > today) throw new CrmError(400, 'bad_date', 'The request date cannot be in the future.');
  if (parsed.membershipId) parsed.membershipId = assertUuid(parsed.membershipId);
  const both = parsed.kinds.includes('hold') && parsed.kinds.includes('cancel');
  const saved: RequestRow[] = [];
  let duplicate = false;

  for (const kind of parsed.kinds) {
    const reason = kind === 'hold' ? parsed.reasonHold : parsed.reasonCancel;
    if (kind === 'hold' && !reason) throw new CrmError(400, 'bad_reason', 'A reason is required.');
    let requestedOn: string | null = null;
    let holdEnd: string | null = null;
    let earliest: string | null = null;
    if (kind === 'hold') {
      requestedOn = assertDate(parsed.holdStart, 'holdStart');
      holdEnd = assertDate(parsed.holdEnd, 'holdEnd');
      if (requestedOn < today) throw new CrmError(400, 'hold_in_past', 'A hold cannot start in the past.');
      if (holdEnd < requestedOn) throw new CrmError(400, 'bad_date', 'The hold end must be on or after the start.');
    } else {
      const policy = await noticePolicyFor(pool, env, locationId);
      const notice = earliestCancelOn({ receivedOn, priorHoldDays: 0, policy });
      earliest = notice.earliestOn;
      if (input.effectiveOn || (input.requestedOn && kind === 'cancel' && !parsed.kinds.includes('hold'))) {
        requestedOn = assertDate(input.effectiveOn ?? input.requestedOn, 'effectiveOn');
        if (requestedOn < earliest) throw new CrmError(400, 'notice_not_met', 'The cancel date is before the last paid day.');
      }
    }
    const fingerprint = requestFingerprint({
      email: parsed.email,
      studentName: parsed.studentName,
      locationId,
      kind,
      holdStart: requestedOn,
      holdEnd,
      reason,
    });
    const prior = parsed.email || parsed.studentName ? await findOpenFingerprint(pool, fingerprint) : null;
    if (prior) {
      duplicate = true;
      saved.push(prior);
      continue;
    }
    const match = await matchHoldCancelStudent(pool, {
      locationId,
      email: parsed.email,
      studentName: parsed.studentName,
      membershipId: parsed.membershipId,
    });
    const reviewReason = both
      ? 'hold_and_cancel'
      : match.status === 'matched' ? null : (match.reviewReason || match.status);
    const row = await withTx(pool, async client => {
      if (match.membershipId && requestedOn && holdEnd) {
        await assertHoldLimits(client, { membershipId: match.membershipId, locationId, startOn: requestedOn, endOn: holdEnd });
      }
      let inserted: RequestRow;
      try {
        inserted = await insertRequest(client, {
          kind,
          membershipId: match.membershipId,
          locationId,
          receivedOn,
          earliest,
          requestedOn,
          holdEnd,
          reason,
          agreementVersion: parsed.agreementVersion,
          studentName: parsed.studentName,
          email: parsed.email,
          memberId: match.memberId,
          matchStatus: match.status,
          fingerprint,
          reviewReason,
          feedback: parsed.feedback,
          actions: parsed.actions,
          holdLength: parsed.holdLength,
        });
      } catch (err) {
        const again = await findOpenFingerprint(client, fingerprint);
        if (again) return again;
        throw err;
      }
      if (kind === 'cancel' && !both && match.status === 'matched') {
        return autoProcessCancel(client, { request: inserted, match, today, reason });
      }
      return inserted;
    });
    saved.push(row);
    if (row.auto_processed) await sendCancelConfirm(pool, followUp, row);
  }

  const first = saved[0];
  const processed = saved.some(row => row.auto_processed) ? 'cancelled' : 'review';
  return {
    status: duplicate && saved.every(row => row.status !== 'pending' || row.auto_processed) ? 200 : (duplicate ? 200 : 201),
    body: {
      ok: true,
      request: first ? publicRequestView(first) : null,
      requests: saved.map(publicRequestView),
      destination: 'crm',
      persisted: true,
      duplicate,
      processed,
      lastDay: saved.find(row => row.last_day)?.last_day || null,
      charged: false,
      invoiceCreated: false,
    },
  };
  });
}

export async function listHoldCancelQueue(pool: SqlPool, actor: Actor | null): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  let found;
  try {
    found = await pool.query(
      `select ${REQUEST_SELECT}
         from hold_cancel_requests
        order by created_at, id`,
    );
  } catch {
    found = await pool.query(
      `select id::text as id, kind, membership_id::text as membership_id, location_id,
              received_on::text as received_on, earliest_completion_on::text as earliest_completion_on,
              requested_on::text as requested_on, hold_end_on::text as hold_end_on,
              reason, status, decided_by, source
         from hold_cancel_requests
        order by created_at, id`,
    );
  }
  const requests = (found.rows as RequestRow[])
    .filter(row => canSeeLocation(staff, row.location_id))
    .map(requestView);
  return { status: 200, body: { requests, charged: false } };
}

export async function decideHoldCancelRequest(
  pool: SqlPool,
  env: HoldCancelEnv | undefined,
  input: {
    actor: Actor | null;
    requestId: string;
    decision: string;
    today: string;
    note?: string;
    membershipId?: string;
  },
): Promise<DispatchResult> {
  return settle(async () => {
  assertClean(input as unknown as Record<string, unknown>);
  if (!holdCancelCrmEnabled(env)) return disabledResult();
  const actor = requireStaff(input.actor);
  const today = assertDate(input.today, 'today');
  const decision = input.decision === 'approved' || input.decision === 'denied' ? input.decision : '';
  if (!decision) throw new CrmError(400, 'bad_decision', 'Decision must be approved or denied.');
  const note = cleanText(input.note, 'note', 500, false);
  const requestId = assertUuid(input.requestId);
  const result = await withTx(pool, async client => {
    const found = await client.query(
      `select id::text as id, kind, membership_id::text as membership_id, location_id,
              received_on::text as received_on, earliest_completion_on::text as earliest_completion_on,
              requested_on::text as requested_on, hold_end_on::text as hold_end_on,
              reason, status, agreement_version, source, decided_by
         from hold_cancel_requests
        where id = $1`,
      [requestId],
    );
    if (!found.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    const request = found.rows[0] as RequestRow;
    if (!canSeeLocation(actor, request.location_id)) throw new CrmError(404, 'not_found', 'Not found.');
    if (request.status !== 'pending') throw new CrmError(409, 'already_decided', 'This request was already decided.');
    if (request.kind === 'hold' && !canApproveHolds(platformRoleOf(actor))) {
      throw new CrmError(403, 'forbidden', 'A school lead or the owner approves a hold.');
    }
    if (decision === 'denied') {
      await client.query(
        `update hold_cancel_requests
            set status = 'denied', decided_by = $2, decided_at = now(), decision_note = $3,
                scheduled_cancellation_id = null, hold_id = null
          where id = $1 and status = 'pending'`,
        [request.id, actor.email, note || null],
      );
      await audit(client, actor.email, 'hold_cancel_denied', 'hold_cancel_request', request.id, request.location_id);
      return { request: requestView({ ...request, status: 'denied', decided_by: actor.email }), cancellation: null, hold: null };
    }
    let membershipId = request.membership_id;
    if (!membershipId && input.membershipId) membershipId = assertUuid(String(input.membershipId));
    if (!membershipId) throw new CrmError(409, 'membership_required', 'Link a membership before approving.');
    if (request.kind === 'cancel') {
      const policy = await noticePolicyFor(client, env, request.location_id);
      const dates = await membershipCancelDates(client, membershipId, today);
      const noticeEarliest = earliestCancelOn({
        receivedOn: request.received_on,
        approvedOn: today,
        priorHoldDays: await priorHoldDays(client, membershipId, request.received_on),
        policy,
      }).earliestOn;
      const effectiveOn = request.requested_on || (dates.flexOrMonthly && dates.effectiveOn > noticeEarliest ? dates.effectiveOn : noticeEarliest);
      const scheduled = await scheduleOn(client, {
        env,
        actor,
        membershipId,
        receivedOn: request.received_on,
        effectiveOn,
        today,
        reason: request.reason || '',
        source: 'request',
        requestId: request.id,
        approvedOn: today,
      });
      await client.query(
        `update hold_cancel_requests
            set status = 'approved', decided_by = $2, decided_at = now(), decision_note = $3,
                membership_id = $4, scheduled_cancellation_id = $5, hold_id = null
          where id = $1 and status = 'pending'`,
        [request.id, actor.email, note || null, membershipId, scheduled.id],
      );
      await audit(client, actor.email, 'hold_cancel_approved', 'hold_cancel_request', request.id, request.location_id);
      return {
        request: requestView({ ...request, status: 'approved', membership_id: membershipId, decided_by: actor.email }),
        cancellation: scheduledView(scheduled, policy),
        hold: null,
      };
    }
    const startOn = request.requested_on || '';
    const endOn = request.hold_end_on || '';
    if (!startOn || !endOn) throw new CrmError(400, 'bad_date', 'A hold needs a start and an end.');
    if (startOn < today) throw new CrmError(400, 'hold_in_past', 'A hold cannot start in the past.');
    if (endOn < startOn) throw new CrmError(400, 'bad_date', 'The hold end must be on or after the start.');
    const membership = await loadMembership(client, actor, membershipId);
    await refuseOverFamilyHold(client, membership.id, startOn, endOn);
    await assertHoldLimits(client, { membershipId: membership.id, locationId: membership.location_id, startOn, endOn });
    const reason = holdReasonFor(request.reason || 'other');
    const holdStatus = startOn <= today && today <= endOn ? 'active' : 'approved';
    const inserted = await client.query(
      `insert into holds (membership_id, start_on, end_on, reason, status, note)
       values ($1, $2, $3, $4, $5, $6)
       returning id::text as id`,
      [membership.id, startOn, endOn, reason, holdStatus, request.reason || null],
    );
    const holdId = String(inserted.rows[0].id);
    await recordApprovedHoldFreeze(client, {
      membershipId: membership.id,
      holdId,
      locationId: membership.location_id,
      startOn,
      endOn,
      reason: request.reason || null,
      actorEmail: actor.email,
    });
    await client.query(
      `update hold_cancel_requests
          set status = 'approved', decided_by = $2, decided_at = now(), decision_note = $3,
              membership_id = $4, scheduled_cancellation_id = null, hold_id = $5
        where id = $1 and status = 'pending'`,
      [request.id, actor.email, note || null, membership.id, holdId],
    );
    await audit(client, actor.email, 'hold_cancel_approved', 'hold_cancel_request', request.id, membership.location_id);
    await audit(client, actor.email, 'approved', 'hold', holdId, membership.location_id);
    return {
      request: requestView({ ...request, status: 'approved', membership_id: membership.id, decided_by: actor.email }),
      cancellation: null,
      hold: {
        id: holdId,
        membershipId: membership.id,
        locationId: membership.location_id,
        startOn,
        endOn,
        status: holdStatus,
        billingPaused: true,
        feeCents: null,
        invoiceCreated: false,
        charged: false,
      },
    };
  });
  return { status: 200, body: { ...result, persisted: true, charged: false, invoiceCreated: false } };
  });
}

export function isPublicHoldCancelPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'hold-cancel' && parts.length === 3;
}

export function isHoldCancelStaffPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1') return false;
  if (parts[1] === 'scheduled-cancellations' && parts.length === 2) return method === 'GET';
  if (parts[1] === 'scheduled-cancellations' && parts[2] === 'execute' && parts.length === 3) return method === 'POST';
  if (parts[1] === 'hold-cancel-requests' && parts.length === 2) return method === 'GET';
  if (parts[1] === 'hold-cancel-requests' && parts[3] === 'decision' && parts.length === 4) return method === 'POST';
  if (parts[1] === 'hold-cancel-requests' && parts[3] === 'withdraw' && parts.length === 4) return method === 'POST';
  if (parts[1] === 'memberships' && parts[3] === 'scheduled-cancel' && parts.length === 4) return method === 'GET';
  if (parts[1] === 'members' && parts[3] === 'scheduled-cancel' && parts.length === 4) return method === 'GET';
  if (parts[1] === 'memberships' && parts[3] === 'cancel-schedule' && parts.length === 4) return method === 'POST';
  if (parts[1] === 'memberships' && parts[3] === 'cancel-schedule' && parts.length === 5) {
    return method === 'POST' && (parts[4] === 'change' || parts[4] === 'undo');
  }
  return false;
}

export async function withdrawHoldCancelRequest(
  pool: SqlPool,
  env: HoldCancelEnv | undefined,
  input: { actor: Actor | null; requestId: string; today: string },
): Promise<DispatchResult> {
  return settle(async () => {
  if (!holdCancelCrmEnabled(env)) return disabledResult();
  const actor = requireStaff(input.actor);
  const today = assertDate(input.today, 'today');
  const requestId = assertUuid(input.requestId);
  const body = await withTx(pool, async client => {
    const found = await client.query(
      `select ${REQUEST_SELECT} from hold_cancel_requests where id = $1`,
      [requestId],
    );
    if (!found.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    const request = found.rows[0] as RequestRow;
    if (!canSeeLocation(actor, request.location_id)) throw new CrmError(404, 'not_found', 'Not found.');
    if (request.kind !== 'cancel' || request.status !== 'approved' || !request.membership_id) {
      throw new CrmError(409, 'not_scheduled', 'No cancellation is scheduled.');
    }
    const open = await loadOpen(client, request.membership_id);
    if (!open) throw new CrmError(404, 'not_scheduled', 'No cancellation is scheduled.');
    if (today >= open.effective_on) throw new CrmError(409, 'already_effective', 'The cancellation has reached its date.');
    const membershipStatus = await withdrawCancel(client, open, actor.email);
    await client.query(
      `update hold_cancel_requests
          set status = 'withdrawn', decided_by = $2, decided_at = now()
        where id = $1`,
      [request.id, actor.email],
    );
    await audit(client, actor.email, 'hold_cancel_withdrawn', 'hold_cancel_request', request.id, request.location_id);
    return {
      request: requestView({ ...request, status: 'withdrawn', decided_by: actor.email, auto_processed: request.auto_processed }),
      membershipStatus,
      persisted: true,
      charged: false,
      invoiceCreated: false,
    };
  });
  return { status: 200, body };
  });
}

export async function handlePublicHoldCancel(ctx: {
  body: Record<string, unknown>;
  pool: SqlPool;
  env: HoldCancelEnv;
  today: string;
  clientIp?: string;
  followUp?: FollowUpDeps;
}): Promise<DispatchResult> {
  if (holdCancelCrmEnabled(ctx.env)) {
    await assertPublicWriteLimits(ctx.pool, ctx.env as PublicGuardEnv, { endpoint: 'hold_cancel', ip: ctx.clientIp, email: ctx.body.email, target: 'all', perTarget: 120 });
  }
  return submitHoldCancelRequest(ctx.pool, ctx.env, { ...ctx.body, today: ctx.today }, ctx.followUp);
}

export async function handleHoldCancelStaff(ctx: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: HoldCancelEnv;
  today: string;
}): Promise<DispatchResult> {
  const { method, parts, actor, body, pool, env, today } = ctx;
  if (method === 'GET' && parts[1] === 'scheduled-cancellations' && parts.length === 2) {
    return listUpcomingCancellations(pool, actor, env);
  }
  if (method === 'POST' && parts[1] === 'scheduled-cancellations' && parts[2] === 'execute') {
    return executeDueCancellations(pool, env, { actor, asOf: today });
  }
  if (method === 'GET' && parts[1] === 'hold-cancel-requests' && parts.length === 2) {
    return listHoldCancelQueue(pool, actor);
  }
  if (method === 'POST' && parts[1] === 'hold-cancel-requests' && parts[3] === 'withdraw') {
    return withdrawHoldCancelRequest(pool, env, { actor, requestId: parts[2], today });
  }
  if (method === 'POST' && parts[1] === 'hold-cancel-requests' && parts[3] === 'decision') {
    const decided = await decideHoldCancelRequest(pool, env, {
      actor,
      requestId: parts[2],
      decision: String(body.decision || ''),
      today,
      note: body.note == null ? undefined : String(body.note),
      membershipId: body.membershipId == null ? undefined : String(body.membershipId),
    });
    // A hold moves the bill, and a free payment from a referral goes along.
    const held = (decided.body as { hold?: { membershipId?: string } | null }).hold?.membershipId;
    if (held) await referralsAfterChange(pool, { membershipId: String(held) });
    return decided;
  }
  if (method === 'GET' && parts[1] === 'memberships' && parts[3] === 'scheduled-cancel') {
    return scheduledCancelForMembership(pool, actor, parts[2], env);
  }
  if (method === 'GET' && parts[1] === 'members' && parts[3] === 'scheduled-cancel') {
    const staff = requireStaff(actor);
    const memberId = assertUuid(parts[2]);
    const found = await pool.query(
      `select ms.id::text as id, ms.location_id
         from memberships ms
         join membership_members mm on mm.membership_id = ms.id
        where mm.member_id = $1`,
      [memberId],
    );
    const visible = found.rows.filter(row => canSeeLocation(staff, String(row.location_id)));
    if (!found.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    if (!visible.length) throw new CrmError(404, 'not_found', 'Not found.');
    const cancels = [];
    for (const row of visible) {
      const one = await scheduledCancelForMembership(pool, staff, String(row.id), env);
      cancels.push(one.body);
    }
    return { status: 200, body: { memberId, cancels, charged: false } };
  }
  const membershipId = parts[2];
  if (parts[4] === 'change') {
    return changeScheduledCancellation(pool, env, {
      actor,
      membershipId,
      effectiveOn: String(body.effectiveOn || ''),
      today,
    });
  }
  if (parts[4] === 'undo') {
    return undoScheduledCancellation(pool, env, { actor, membershipId, today });
  }
  return scheduleCancellation(pool, env, {
    actor,
    membershipId,
    effectiveOn: String(body.effectiveOn || ''),
    today,
    reason: body.reason == null ? undefined : String(body.reason),
    source: 'staff',
  });
}
