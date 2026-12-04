/**
 * Membership lifecycle — date-ranged FREEZE / PAUSE (auto-resume) + TRANSFER
 * (program / location / plan). The owner-readiness MUST-HAVE on top of the coarse
 * "On Hold" pipeline status (members-pipeline): a true, date-ranged freeze and a
 * program/location/plan transfer with the billing follow-through.
 *
 * NOTHING here moves money. A FREEZE SUSPENDS the (gated-off) recurring billing
 * engine's scheduled drafts for its window — it does not charge, refund, or move a
 * dime. A TRANSFER repoints the plan so the NEXT draft bills the new rate; no
 * proration is charged. This file never calls the Authorize.net gateway, never
 * touches the charge gate, and never writes an invoice.
 *
 * REUSE, not fork:
 *   - FREEZE reuses the `holds` model (migration 001). The billing draft selection
 *     (scheduled-tuition.ts) already SKIPS a membership that has an 'approved' /
 *     'active' `holds` row covering the draft day (HOLD_SQL + held()). So a freeze
 *     writes ONE 'active' holds row spanning [startOn, endOn]; the engine then
 *     produces no draft in that window, with ZERO change to the billing engine.
 *     AUTO-RESUME is the hold's own boundary (held() requires end_on >= day), so
 *     the first draft on/after endOn bills normally — nothing runs to resume.
 *     Ending a freeze early flips that hold to 'ended' (out of the skip set) so
 *     billing resumes immediately. membership_freezes keeps the freeze-specific
 *     lifecycle (auto_resume, reason text, status, created_by) + the hold_id.
 *   - TRANSFER reuses the plan catalog (plan-catalog.ts / conversion-enroll.ts):
 *     the target plan carries program + frequency + tier at ONE rate, validated the
 *     same way (no ADP / Legacy / Tiger-Leaders tier on an Unlimited plan; a tier
 *     only on the 2x_week martial-arts track). The membership's plan_id (and
 *     location_id) is repointed; the engine joins the CURRENT plan, so the next
 *     draft is the billing follow-through.
 *
 * ACCESS + GATING:
 *   - READS (list a membership's freezes / transfers) are staff + location scoped
 *     and always available — no flag.
 *   - WRITES (freeze / resume / cancel-freeze / transfer) are staff/admin scoped
 *     and gated behind MEMBERSHIP_LIFECYCLE_ENABLED (default '0'). While the flag
 *     is off every write returns a disabled result and persists NOTHING. A card /
 *     phone payload is rejected defensively on every entry point, gate or no gate.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';

// ===========================================================================
// Flag — WRITES gated OFF by default. READS need no flag.
// ===========================================================================

export type MembershipLifecycleEnv = { MEMBERSHIP_LIFECYCLE_ENABLED?: string };

/** Writes are on only for the exact string '1'. Any other value stays off. */
export function membershipLifecycleEnabled(env: MembershipLifecycleEnv | undefined): boolean {
  return env?.MEMBERSHIP_LIFECYCLE_ENABLED === '1';
}

type DispatchResult = { status: number; body: unknown };

/** When writes are gated off, a lifecycle write returns this 503 and touches nothing. */
function disabledResult(): DispatchResult {
  return {
    status: 503,
    body: { error: { code: 'membership_lifecycle_disabled', message: 'Membership freeze / transfer is not enabled.' } },
  };
}

// ===========================================================================
// Taxonomy + validation (mirrors conversion-enroll / plan-catalog; never forks).
// ===========================================================================

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Programs a plan may carry. Same set as plan-catalog. */
const PROGRAMS = new Set(['taekwondo', 'mini_tigers', 'tigers', 'leadership', 'goninja']);
/** The martial-arts track that may carry an ADP / Legacy / Tiger-Leaders tier. */
const TIER_PROGRAMS = new Set(['taekwondo', 'tigers', 'leadership']);
/** The live hold_reason enum (001_core). A freeze's free text maps onto one of these. */
const HOLD_REASONS = new Set(['injury', 'travel', 'financial', 'schedule', 'other']);

/**
 * Map a freeze's free-text reason onto the live hold_reason enum so the backing
 * holds row is valid. The full text is preserved on the freeze row + the hold note.
 */
function holdReasonFor(reason: string): string {
  const r = reason.toLowerCase();
  if (HOLD_REASONS.has(r)) return r;
  if (/injur|medical|health|surgery|recover/.test(r)) return 'injury';
  if (/travel|vacation|abroad|trip|summer|break/.test(r)) return 'schedule';
  if (/financ|money|cost|afford|pay/.test(r)) return 'financial';
  if (/schedul|busy|time|conflict/.test(r)) return 'schedule';
  return 'other';
}

/**
 * Enforce the plan model: a tier only on the 2x_week track, and only on the
 * martial-arts programs — the same rule conversion-enroll.convertWithPlan and
 * plan-catalog.validateFrequencyTier enforce. Reads the plan's stored catalog
 * columns (membership_frequency / tier, migration 069) and falls back to inferring
 * from the plan name for a legacy plan created before the catalog.
 */
function assertPlanModel(plan: { program: string; membership_frequency: string | null; tier: string | null; name: string }): void {
  const name = String(plan.name || '').toLowerCase();
  const frequency = plan.membership_frequency
    ? String(plan.membership_frequency)
    : (/\bunlimited\b/.test(name) ? 'unlimited' : null);
  let tier = plan.tier ? String(plan.tier) : null;
  if (!tier) {
    if (/tiger[-\s]?leader/.test(name)) tier = 'tiger_leaders';
    else if (/\blegacy\b/.test(name)) tier = 'legacy';
    else if (/\badp\b|accelerated/.test(name)) tier = 'adp';
  }
  if (!tier) return;
  if (frequency === 'unlimited') {
    throw new CrmError(400, 'bad_plan', 'Unlimited has no ADP / Legacy access — a tier is only valid on the 2x_week track.');
  }
  if (!TIER_PROGRAMS.has(String(plan.program))) {
    throw new CrmError(400, 'bad_plan', `A ${plan.program} plan cannot carry an ADP / Legacy / Tiger-Leaders tier.`);
  }
}

// ===========================================================================
// Guards + scope.
// ===========================================================================

/** Reject a card number or a phone field anywhere in the body — this is not a payment path. */
function assertCleanPayload(body: Record<string, unknown>): void {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  for (const key of Object.keys(body || {})) {
    if (/phone|sms|^tel$/i.test(key)) {
      throw new CrmError(400, 'phone_not_accepted', 'This endpoint does not collect phone numbers.');
    }
  }
}

function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

function assertDate(value: unknown, field: string): string {
  const text = String(value ?? '').trim();
  if (!DATE_RE.test(text)) throw new CrmError(400, 'bad_date', `${field} must be a YYYY-MM-DD date.`);
  return text;
}

function cleanReason(value: unknown, required: boolean): string {
  const s = String(value ?? '').trim();
  if (!s) {
    if (required) throw new CrmError(400, 'bad_reason', 'A reason is required.');
    return '';
  }
  if (s.length > 500) throw new CrmError(400, 'bad_reason', 'The reason is too long.');
  return s;
}

// ===========================================================================
// Loaders.
// ===========================================================================

type MembershipRow = {
  id: string;
  location_id: string;
  plan_id: string;
  status: string;
  program: string | null;
};

/** Load a membership (with its current plan's program) and enforce location scope. */
async function loadMembership(pool: SqlPool, actor: Actor, membershipId: string): Promise<MembershipRow> {
  const id = assertUuid(membershipId);
  const r = await pool.query(
    `select ms.id, ms.location_id, ms.plan_id, ms.status::text as status, p.program::text as program
     from memberships ms
     left join plans p on p.id = ms.plan_id
     where ms.id = $1`,
    [id],
  );
  if (!r.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = r.rows[0] as MembershipRow;
  if (!canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
  return row;
}

type PlanRow = {
  id: string;
  location_id: string;
  name: string;
  program: string;
  amount_cents: number | string;
  membership_frequency: string | null;
  tier: string | null;
};

/** Load an active plan for a transfer target and confirm it belongs to the target school. */
async function loadTargetPlan(pool: SqlPool, planId: string, locationId: string): Promise<PlanRow> {
  const id = assertUuid(planId);
  const r = await pool.query(
    `select id, location_id, name, program::text as program, amount_cents,
            membership_frequency, tier
     from plans where id = $1 and active = true`,
    [id],
  );
  if (!r.rowCount) throw new CrmError(404, 'bad_plan', 'That plan is not available.');
  const plan = r.rows[0] as PlanRow;
  if (String(plan.location_id) !== locationId) {
    throw new CrmError(400, 'bad_plan', 'That plan is for a different school.');
  }
  return plan;
}

// ===========================================================================
// Views.
// ===========================================================================

function dateText(value: unknown): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

type FreezeRow = {
  id: string;
  membership_id: string;
  hold_id: string | null;
  start_on: string | Date;
  end_on: string | Date;
  reason: string | null;
  auto_resume: boolean;
  status: string;
  created_by: string | null;
  created_at: string | Date | null;
  updated_at: string | Date | null;
};

function freezeView(row: FreezeRow) {
  return {
    freezeId: String(row.id),
    membershipId: String(row.membership_id),
    holdId: row.hold_id ? String(row.hold_id) : null,
    startOn: dateText(row.start_on),
    endOn: dateText(row.end_on),
    reason: row.reason ? String(row.reason) : null,
    autoResume: row.auto_resume !== false,
    status: String(row.status),
    createdBy: row.created_by ? String(row.created_by) : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

type TransferRow = {
  id: string;
  membership_id: string;
  from_program: string | null;
  to_program: string | null;
  from_location_id: string | null;
  to_location_id: string | null;
  from_plan_id: string | null;
  to_plan_id: string | null;
  effective_on: string | Date;
  reason: string | null;
  created_by: string | null;
  created_at: string | Date | null;
};

function transferView(row: TransferRow) {
  return {
    transferId: String(row.id),
    membershipId: String(row.membership_id),
    fromProgram: row.from_program ? String(row.from_program) : null,
    toProgram: row.to_program ? String(row.to_program) : null,
    fromLocationId: row.from_location_id ? String(row.from_location_id) : null,
    toLocationId: row.to_location_id ? String(row.to_location_id) : null,
    fromPlanId: row.from_plan_id ? String(row.from_plan_id) : null,
    toPlanId: row.to_plan_id ? String(row.to_plan_id) : null,
    effectiveOn: dateText(row.effective_on),
    reason: row.reason ? String(row.reason) : null,
    createdBy: row.created_by ? String(row.created_by) : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

async function listFreezeRows(pool: SqlPool, membershipId: string): Promise<FreezeRow[]> {
  const r = await pool.query(
    `select id, membership_id, hold_id, start_on, end_on, reason, auto_resume,
            status, created_by, created_at, updated_at
     from membership_freezes
     where membership_id = $1
     order by start_on desc, created_at desc`,
    [membershipId],
  );
  return r.rows as FreezeRow[];
}

async function listTransferRows(pool: SqlPool, membershipId: string): Promise<TransferRow[]> {
  const r = await pool.query(
    `select id, membership_id, from_program, to_program, from_location_id, to_location_id,
            from_plan_id, to_plan_id, effective_on, reason, created_by, created_at
     from membership_transfers
     where membership_id = $1
     order by effective_on desc, created_at desc`,
    [membershipId],
  );
  return r.rows as TransferRow[];
}

// ===========================================================================
// freezeMembership — record a date-ranged freeze with auto-resume.
// ===========================================================================

export type FreezeInput = {
  actor: Actor | null;
  membershipId?: unknown;
  startOn?: unknown;
  endOn?: unknown;
  reason?: unknown;
  autoResume?: unknown;
};

/**
 * POST /v1/memberships/:id/freeze — suspend recurring billing for [startOn, endOn]
 * with auto-resume. Writes an 'active' holds row (the billing engine's existing
 * draft selection skips the membership for that window) + a membership_freezes
 * lifecycle row. Gated OFF ⇒ disabled, nothing written. NEVER charges.
 */
export async function freezeMembership(
  pool: SqlPool,
  env: MembershipLifecycleEnv,
  input: FreezeInput,
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  assertCleanPayload({ reason: input.reason });
  if (!membershipLifecycleEnabled(env)) return disabledResult();

  const membership = await loadMembership(pool, actor, String(input.membershipId ?? ''));
  if (membership.status === 'cancelled') {
    throw new CrmError(409, 'bad_transition', 'A cancelled membership cannot be frozen.');
  }

  const startOn = assertDate(input.startOn, 'startOn');
  const endOn = assertDate(input.endOn, 'endOn');
  if (endOn < startOn) throw new CrmError(400, 'bad_range', 'endOn must be on or after startOn.');
  const reason = cleanReason(input.reason, false);
  const autoResume = input.autoResume === undefined ? true : input.autoResume !== false;
  const createdBy = String(actor.email || '').trim().toLowerCase() || null;

  // Idempotent: an active freeze already covering this exact window is returned as-is.
  const existing = await listFreezeRows(pool, membership.id);
  const dup = existing.find(f => f.status === 'active'
    && dateText(f.start_on) === startOn && dateText(f.end_on) === endOn);
  if (dup) {
    return { status: 200, body: { freeze: freezeView(dup), idempotent: true, charged: false, live: false, billingSuspended: true } };
  }

  const holdReason = holdReasonFor(reason || 'other');
  let freeze: FreezeRow;
  try {
    freeze = await withTx(pool, async (client: Sql) => {
      // The hold the billing engine honors: 'active' + the freeze window. This is
      // what suspends scheduled drafts — not a status change on the membership.
      const hold = await client.query(
        `insert into holds (membership_id, start_on, end_on, reason, status, note)
         values ($1, $2::date, $3::date, $4::hold_reason, 'active', $5)
         returning id`,
        [membership.id, startOn, endOn, holdReason, reason || null],
      );
      const holdId = String(hold.rows[0].id);
      const r = await client.query(
        `insert into membership_freezes
           (membership_id, hold_id, start_on, end_on, reason, auto_resume, status, created_by)
         values ($1, $2, $3::date, $4::date, $5, $6, 'active', $7)
         returning id, membership_id, hold_id, start_on, end_on, reason, auto_resume,
                   status, created_by, created_at, updated_at`,
        [membership.id, holdId, startOn, endOn, reason || null, autoResume, createdBy],
      );
      return r.rows[0] as FreezeRow;
    });
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: 201,
    body: {
      freeze: freezeView(freeze!),
      idempotent: false,
      // The freeze SUSPENDS the gated billing engine's drafts for the window and
      // resumes after endOn. No money moved.
      billingSuspended: true,
      charged: false,
      live: false,
    },
  };
}

// ===========================================================================
// End a freeze early — resumeMembership (resume) / cancelFreeze (void).
// ===========================================================================

type EndMode = 'ended' | 'cancelled';

/**
 * Shared core: end an active freeze on `endOn` (default today). Flips the freeze
 * lifecycle to `mode` and its backing hold to 'ended' (end_on clamped to the
 * resume date) so the billing engine resumes drafts immediately. NEVER charges.
 */
async function endActiveFreeze(
  pool: SqlPool,
  env: MembershipLifecycleEnv,
  input: { actor: Actor | null; membershipId?: unknown; freezeId?: unknown; endOn?: unknown },
  mode: EndMode,
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  if (!membershipLifecycleEnabled(env)) return disabledResult();

  const membership = await loadMembership(pool, actor, String(input.membershipId ?? ''));
  const rows = await listFreezeRows(pool, membership.id);
  const freezeId = input.freezeId == null || input.freezeId === '' ? null : assertUuid(String(input.freezeId));
  const target = freezeId
    ? rows.find(f => String(f.id) === freezeId)
    : rows.find(f => f.status === 'active');

  if (freezeId && !target) throw new CrmError(404, 'not_found', 'Freeze not found.');
  if (!target || target.status !== 'active') {
    // Idempotent: nothing active to end.
    return {
      status: 200,
      body: {
        freeze: target ? freezeView(target) : null,
        resumed: mode === 'ended',
        cancelled: mode === 'cancelled',
        idempotent: true,
        billingSuspended: false,
        charged: false,
        live: false,
      },
    };
  }

  const resumeOn = input.endOn == null || input.endOn === '' ? chicagoToday() : assertDate(input.endOn, 'endOn');
  // Clamp the hold's end_on so it never extends past the resume date; the hold is
  // flipped to 'ended', which drops it from the billing skip set immediately.
  const freezeStart = dateText(target.start_on) || resumeOn;
  const holdEnd = resumeOn < freezeStart ? freezeStart : resumeOn;

  let updated: FreezeRow;
  try {
    updated = await withTx(pool, async (client: Sql) => {
      if (target.hold_id) {
        await client.query(
          `update holds set status = 'ended', end_on = $2::date where id = $1`,
          [String(target.hold_id), holdEnd],
        );
      }
      const r = await client.query(
        `update membership_freezes
         set status = $2, end_on = $3::date, updated_at = now()
         where id = $1
         returning id, membership_id, hold_id, start_on, end_on, reason, auto_resume,
                   status, created_by, created_at, updated_at`,
        [String(target.id), mode, holdEnd],
      );
      return r.rows[0] as FreezeRow;
    });
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: 200,
    body: {
      freeze: freezeView(updated!),
      resumed: mode === 'ended',
      cancelled: mode === 'cancelled',
      idempotent: false,
      // Billing resumes from the resume date on; nothing was charged for the gap.
      billingSuspended: false,
      charged: false,
      live: false,
    },
  };
}

/**
 * POST /v1/memberships/:id/resume — end a freeze early and resume billing now.
 * Marks the freeze 'ended'. NEVER charges.
 */
export function resumeMembership(
  pool: SqlPool,
  env: MembershipLifecycleEnv,
  input: { actor: Actor | null; membershipId?: unknown; freezeId?: unknown; endOn?: unknown },
): Promise<DispatchResult> {
  return endActiveFreeze(pool, env, input, 'ended');
}

/**
 * Void a freeze before/while it is in force. Marks it 'cancelled' and resumes
 * billing. Same mechanism as resume; distinct lifecycle status for the audit.
 * NEVER charges.
 */
export function cancelFreeze(
  pool: SqlPool,
  env: MembershipLifecycleEnv,
  input: { actor: Actor | null; membershipId?: unknown; freezeId?: unknown; endOn?: unknown },
): Promise<DispatchResult> {
  return endActiveFreeze(pool, env, input, 'cancelled');
}

// ===========================================================================
// transferMembership — move program / location / plan, effective-dated.
// ===========================================================================

export type TransferInput = {
  actor: Actor | null;
  membershipId?: unknown;
  toProgram?: unknown;
  toLocationId?: unknown;
  toPlanId?: unknown;
  effectiveOn?: unknown;
  reason?: unknown;
};

/**
 * POST /v1/memberships/:id/transfer — move the student to a new program / location
 * / plan. Repoints the membership's plan_id (and location_id) so the NEXT scheduled
 * draft bills the new plan's rate (the billing engine joins the current plan). The
 * target is validated: canonical location, an active plan at that school, the
 * program matches the plan, and the program/tier combo is legal (no tier on an
 * Unlimited plan; a tier only on the 2x_week martial-arts track). Gated OFF ⇒
 * disabled, nothing written. NEVER charges — no proration is billed here.
 */
export async function transferMembership(
  pool: SqlPool,
  env: MembershipLifecycleEnv,
  input: TransferInput,
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  assertCleanPayload({ reason: input.reason });
  if (!membershipLifecycleEnabled(env)) return disabledResult();

  const membership = await loadMembership(pool, actor, String(input.membershipId ?? ''));
  if (membership.status === 'cancelled') {
    throw new CrmError(409, 'bad_transition', 'A cancelled membership cannot be transferred.');
  }

  const effectiveOn = input.effectiveOn == null || input.effectiveOn === ''
    ? chicagoToday()
    : assertDate(input.effectiveOn, 'effectiveOn');
  const reason = cleanReason(input.reason, false);

  // Target location: a named one must be canonical and visible; else keep current.
  const toLocationRaw = String(input.toLocationId ?? '').trim();
  let toLocationId = membership.location_id;
  if (toLocationRaw) {
    if (!isLocationId(toLocationRaw)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, toLocationRaw)) throw new CrmError(404, 'not_found', 'Not found.');
    toLocationId = toLocationRaw;
  }

  const toProgramRaw = String(input.toProgram ?? '').trim().toLowerCase();
  if (toProgramRaw && !PROGRAMS.has(toProgramRaw)) throw new CrmError(400, 'bad_program', 'Unknown program.');

  const toPlanRaw = String(input.toPlanId ?? '').trim();
  // A move that changes the school or program needs an explicit target plan at the
  // new school (plans are location-scoped and carry the program/rate).
  if (!toPlanRaw) {
    if (toLocationId !== membership.location_id) {
      throw new CrmError(400, 'bad_plan', 'A location transfer needs a target plan at the new school.');
    }
    if (toProgramRaw && toProgramRaw !== String(membership.program || '')) {
      throw new CrmError(400, 'bad_plan', 'A program transfer needs a target plan for the new program.');
    }
    throw new CrmError(400, 'bad_plan', 'A transfer needs a target plan (toPlanId).');
  }

  const plan = await loadTargetPlan(pool, toPlanRaw, toLocationId);
  if (toProgramRaw && toProgramRaw !== String(plan.program)) {
    throw new CrmError(400, 'bad_program', 'toProgram does not match the target plan.');
  }
  assertPlanModel(plan);

  const fromPlanId = membership.plan_id;
  const fromLocationId = membership.location_id;
  const fromProgram = membership.program ? String(membership.program) : null;
  const toProgram = String(plan.program);

  // Idempotent no-op: already on this plan at this school.
  if (String(plan.id) === String(fromPlanId) && toLocationId === fromLocationId) {
    return {
      status: 200,
      body: {
        membershipId: String(membership.id),
        planId: String(plan.id),
        locationId: toLocationId,
        program: toProgram,
        effectiveOn,
        idempotent: true,
        charged: false,
        live: false,
      },
    };
  }

  let transfer: TransferRow;
  try {
    transfer = await withTx(pool, async (client: Sql) => {
      // Repoint the membership: plan (rate) + school. The billing engine reads the
      // CURRENT plan, so the next draft bills the new rate — the follow-through.
      await client.query(
        `update memberships set plan_id = $2, location_id = $3 where id = $1`,
        [String(membership.id), String(plan.id), toLocationId],
      );
      const r = await client.query(
        `insert into membership_transfers
           (membership_id, from_program, to_program, from_location_id, to_location_id,
            from_plan_id, to_plan_id, effective_on, reason, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, $10)
         returning id, membership_id, from_program, to_program, from_location_id, to_location_id,
                   from_plan_id, to_plan_id, effective_on, reason, created_by, created_at`,
        [
          String(membership.id),
          fromProgram,
          toProgram,
          fromLocationId,
          toLocationId,
          fromPlanId,
          String(plan.id),
          effectiveOn,
          reason || null,
          String(actor.email || '').trim().toLowerCase() || null,
        ],
      );
      return r.rows[0] as TransferRow;
    });
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: 200,
    body: {
      transfer: transferView(transfer!),
      membershipId: String(membership.id),
      planId: String(plan.id),
      locationId: toLocationId,
      program: toProgram,
      monthlyRateCents: Number(plan.amount_cents),
      effectiveOn,
      idempotent: false,
      // The next draft bills the new rate. Nothing was charged by the transfer.
      billingFollowThrough: true,
      charged: false,
      live: false,
    },
  };
}

// ===========================================================================
// GET /v1/memberships/:id/lifecycle — a membership's freezes + transfers. READ-ONLY.
// ===========================================================================

export async function lifecycleFor(
  pool: SqlPool,
  actor: Actor | null,
  membershipId: string,
): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  const membership = await loadMembership(pool, staff, membershipId);
  const [freezes, transfers] = await Promise.all([
    listFreezeRows(pool, membership.id),
    listTransferRows(pool, membership.id),
  ]);
  return {
    status: 200,
    body: {
      membershipId: String(membership.id),
      locationId: String(membership.location_id),
      planId: String(membership.plan_id),
      program: membership.program ? String(membership.program) : null,
      freezes: freezes.map(freezeView),
      transfers: transfers.map(transferView),
      activeFreeze: freezes.map(freezeView).find(f => f.status === 'active') || null,
      readOnly: true,
      live: false,
    },
  };
}

// ===========================================================================
// Route — GET /v1/memberships/:id/lifecycle,
//         POST /v1/memberships/:id/{freeze|resume|transfer}.
// ===========================================================================

export function isMembershipLifecyclePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'memberships' || parts.length !== 4) return false;
  const action = parts[3];
  if (action === 'lifecycle') return method === 'GET';
  if (action === 'freeze' || action === 'resume' || action === 'transfer') return method === 'POST';
  return false;
}

export async function handleMembershipLifecycle(ctx: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: MembershipLifecycleEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const membershipId = ctx.parts[2];
  const action = ctx.parts[3];
  const body = ctx.body || {};
  // Scan the whole body for a card / phone payload, gate or no gate — the path
  // membershipId always wins over any body value.
  assertCleanPayload(body);

  if (action === 'lifecycle') return lifecycleFor(ctx.pool, ctx.actor, String(membershipId));
  if (action === 'freeze') {
    return freezeMembership(ctx.pool, ctx.env, { ...body, actor: ctx.actor, membershipId });
  }
  if (action === 'resume') {
    return resumeMembership(ctx.pool, ctx.env, { ...body, actor: ctx.actor, membershipId });
  }
  if (action === 'transfer') {
    return transferMembership(ctx.pool, ctx.env, { ...body, actor: ctx.actor, membershipId });
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}
