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
import { AUTOMATION_CATALOG } from './automation-catalog.ts';
import { assertStaff, canSeeLocation, canSeeMoney, moneyReaches, type Actor } from './auth.ts';
import {
  deliverySnapshot,
  isLocationId,
  matchingWorkflows,
  planEnrollment,
  type LocationAutomationSettings,
} from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { chicagoToday } from './dates.ts';
import { applyImportedDiscount, cadenceOf, longPriceSql } from './billing-plan.ts';
import { upcomingBill } from './billing-price.ts';
import { beforeFamilyHoldChange, changeBillingPlan, ensureBillingSchedule, refreshHoldDate, refuseOverFamilyHold, regularDateFrom, skipUndatedHold } from './billing-schedule.ts';
import { CrmError, priceMoved } from './errors.ts';
import { referralsAfterChange } from './family-referrals.ts';
import {
  addDays,
  extendedThrough,
  normalizeBillingMode,
  previewEarlyResume,
  previewHold,
  type BillingMode,
  type HoldPreview,
} from './hold-proration.ts';
import { goNinjaVisitSql, isGoNinja } from './go-ninja.ts';
import { dropIntroCredit } from './intro-credit.ts';
import { assertMaySell, ON_THE_LIST, payWords } from './plan-offers.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { assertHoldLimits } from './school-settings-read.ts';
import { canDiscount, canEnroll, platformRoleOf } from './scope.ts';

// ===========================================================================
// Flag — WRITES gated OFF by default. READS need no flag.
// ===========================================================================

export type MembershipLifecycleEnv = {
  MEMBERSHIP_LIFECYCLE_ENABLED?: string;
  AUTOMATION_DELIVERY_ENABLED?: string;
};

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
  billing_cadence?: string | null;
  plan_interval?: string | null;
  amount_cents?: number | string | null;
  discount_bps?: number | string | null;
  next_bill_on?: string | null;
  paid_through_on?: string | null;
  ends_on?: string | null;
  family_id?: string | null;
};

/** Load a membership (with its current plan's program) and enforce location scope. */
async function loadMembership(pool: SqlPool, actor: Actor, membershipId: string): Promise<MembershipRow> {
  const id = assertUuid(membershipId);
  const r = await pool.query(
    `select ms.id, ms.location_id, ms.plan_id, ms.status::text as status, p.program::text as program,
            ms.family_id::text as family_id, p.interval::text as plan_interval,
            coalesce((select max(s.billing_cadence) from imported_billing_schedules s
                       where s.membership_id = ms.id and s.schedule_status = 'active'), ms.billing_cadence) as billing_cadence,
            p.amount_cents, ms.discount_bps,
            to_char(coalesce((select min(coalesce(h.skipped_from, s.crm_next_bill_on, s.gymdesk_next_bill_on))
                                from imported_billing_schedules s
                                left join holds h on h.membership_id = s.membership_id and h.status in ('active', 'approved')
                                 and h.skipped_from >= h.start_on
                               where s.membership_id = ms.id and s.schedule_status = 'active'), ms.next_bill_on), 'YYYY-MM-DD') as next_bill_on,
            to_char(ms.paid_through_on, 'YYYY-MM-DD') as paid_through_on,
            to_char(ms.ends_on, 'YYYY-MM-DD') as ends_on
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
  interval?: string;
  membership_frequency: string | null;
  tier: string | null;
  listed?: boolean;
};

/**
 * Load the plan someone moves to and confirm it belongs to the target school. Their own plan is
 * always allowed, so a new agreed price can be set on an old plan the school no longer sells.
 */
async function loadTargetPlan(pool: SqlPool, actor: Actor, planId: string, locationId: string, fromPlanId: string): Promise<PlanRow> {
  const id = assertUuid(planId);
  const r = await pool.query(
    `select id, location_id, name, program::text as program, amount_cents, interval::text as interval,
            membership_frequency, tier, ${ON_THE_LIST} as listed
     from plans p where id = $1 and (active = true or id::text = $2)`,
    [id, fromPlanId],
  );
  if (!r.rowCount) throw new CrmError(404, 'bad_plan', 'That plan is not available.');
  const plan = r.rows[0] as PlanRow;
  if (String(plan.location_id) !== locationId) {
    throw new CrmError(400, 'bad_plan', 'That plan is for a different school.');
  }
  if (String(plan.id) !== fromPlanId) assertMaySell(actor, plan, locationId);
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
  end_on: string | Date | null;
  reason: string | null;
  auto_resume: boolean;
  status: string;
  created_by: string | null;
  created_at: string | Date | null;
  updated_at: string | Date | null;
  hold_fee_cents?: number | null;
  indefinite?: boolean | null;
  billing_mode?: string | null;
  apply_credit?: boolean | null;
  extend_membership?: boolean | null;
  remove_bookings_in_window?: boolean | null;
  next_bill_before?: string | Date | null;
  next_bill_after?: string | Date | null;
  prepaid_extension_days?: number | null;
  proration_credit_cents?: number | null;
  resume_proration_cents?: number | null;
  checkin_override?: boolean | null;
  updated_by?: string | null;
};

function freezeView(row: FreezeRow) {
  const indefinite = row.indefinite === true || row.end_on == null;
  return {
    freezeId: String(row.id),
    membershipId: String(row.membership_id),
    holdId: row.hold_id ? String(row.hold_id) : null,
    startOn: dateText(row.start_on),
    endOn: indefinite ? null : dateText(row.end_on),
    indefinite,
    reason: row.reason ? String(row.reason) : null,
    autoResume: row.auto_resume !== false && !indefinite,
    status: String(row.status),
    holdFeeCents: Number(row.hold_fee_cents || 0),
    billingMode: normalizeBillingMode(row.billing_mode),
    applyCredit: row.apply_credit !== false,
    extendMembership: row.extend_membership !== false,
    removeBookingsInWindow: row.remove_bookings_in_window !== false,
    nextBillBefore: dateText(row.next_bill_before),
    nextBillAfter: dateText(row.next_bill_after),
    prepaidExtensionDays: Number(row.prepaid_extension_days || 0),
    prorationCreditCents: Number(row.proration_credit_cents || 0),
    resumeProrationCents: Number(row.resume_proration_cents || 0),
    checkinOverride: row.checkin_override === true,
    createdBy: row.created_by ? String(row.created_by) : null,
    updatedBy: row.updated_by ? String(row.updated_by) : null,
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
  applied_at?: string | Date | null;
  amount_cents?: number | null;
};

const TRANSFER_COLS = `id, membership_id, from_program, to_program, from_location_id, to_location_id,
  from_plan_id, to_plan_id, effective_on, reason, created_by, created_at, applied_at, amount_cents`;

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
    waiting: row.applied_at === null,
    amountCents: row.amount_cents ?? null,
    reason: row.reason ? String(row.reason) : null,
    createdBy: row.created_by ? String(row.created_by) : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

async function listFreezeRows(pool: SqlPool, membershipId: string): Promise<FreezeRow[]> {
  const r = await pool.query(
    `select id, membership_id, hold_id, start_on, end_on, reason, auto_resume,
            status, created_by, created_at, updated_at,
            hold_fee_cents, indefinite, billing_mode, apply_credit, extend_membership,
            remove_bookings_in_window, next_bill_before, next_bill_after,
            prepaid_extension_days, proration_credit_cents, resume_proration_cents,
            checkin_override, updated_by
     from membership_freezes
     where membership_id = $1
     order by start_on desc, created_at desc`,
    [membershipId],
  );
  return r.rows as FreezeRow[];
}

async function listTransferRows(pool: SqlPool, membershipId: string): Promise<TransferRow[]> {
  const r = await pool.query(
    `select ${TRANSFER_COLS}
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

const FREEZE_COLS = `id, membership_id, hold_id, start_on, end_on, reason, auto_resume,
  status, created_by, created_at, updated_at,
  hold_fee_cents, indefinite, billing_mode, apply_credit, extend_membership,
  remove_bookings_in_window, next_bill_before, next_bill_after,
  prepaid_extension_days, proration_credit_cents, resume_proration_cents,
  checkin_override, updated_by`;

function flag(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === true || value === 'true' || value === 1 || value === '1') return true;
  if (value === false || value === 'false' || value === 0 || value === '0') return false;
  return fallback;
}

function holdFeeCentsOf(value: unknown): number {
  if (value === undefined || value === null || value === '') return 0;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 0 || n > 100000) {
    throw new CrmError(400, 'bad_fee', 'Hold fee must be zero or a positive amount in cents, at most $1000.');
  }
  return n;
}

function rangesOverlap(aStart: string, aEnd: string | null, bStart: string, bEnd: string | null): boolean {
  const aStop = aEnd || '9999-12-31';
  const bStop = bEnd || '9999-12-31';
  return aStart <= bStop && bStart <= aStop;
}

function moneyOf(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function previewForMembership(row: MembershipRow, input: {
  startOn: string;
  endOn: string | null;
  indefinite: boolean;
  billingMode: BillingMode;
  holdFeeCents: number;
  applyCredit: boolean;
  extendMembership: boolean;
  bookingsInWindow: number;
  resumeOn?: string | null;
  siblings?: Array<{ membershipId: string; amountCents: number; frozen?: boolean }>;
  familyRule?: { percentOff: number; startsAtMember: number } | null;
}): HoldPreview {
  return previewHold({
    startOn: input.startOn,
    endOn: input.indefinite ? null : input.endOn,
    indefinite: input.indefinite,
    billingMode: input.billingMode,
    cycle: row.billing_cadence || row.plan_interval || 'monthly',
    amountCents: moneyOf(row.amount_cents),
    discountBps: moneyOf(row.discount_bps),
    nextBillOn: dateText(row.next_bill_on),
    paidThroughOn: dateText(row.paid_through_on),
    endsOn: dateText(row.ends_on),
    holdFeeCents: input.holdFeeCents,
    applyCredit: input.applyCredit,
    extendMembership: input.extendMembership,
    bookingsInWindow: input.bookingsInWindow,
    membershipId: row.id,
    siblings: input.siblings,
    familyRule: input.familyRule,
    resumeOn: input.resumeOn,
  });
}

async function countBookings(client: Sql, membershipId: string, startOn: string, endOn: string | null): Promise<number> {
  const found = await client.query(
    `/* hold-billing */
     select count(*)::int as n
       from bookings b
       join class_sessions s on s.id = b.session_id
      where b.status in ('booked', 'waitlist')
        and b.member_id in (select member_id from membership_members where membership_id = $1)
        and (s.starts_at at time zone 'America/Chicago')::date >= $2::date
        and ($3::date is null or (s.starts_at at time zone 'America/Chicago')::date <= $3::date)`,
    [membershipId, startOn, endOn],
  );
  return Number(found.rows[0]?.n || 0);
}

async function familyContext(client: Sql, row: MembershipRow): Promise<{
  siblings: Array<{ membershipId: string; amountCents: number; frozen?: boolean }>;
  familyRule: { percentOff: number; startsAtMember: number } | null;
}> {
  if (!row.family_id) return { siblings: [], familyRule: null };
  const siblings = await client.query(
    `/* hold-billing */
     select ms.id::text as membership_id, p.amount_cents
       from memberships ms
       join plans p on p.id = ms.plan_id
      where ms.family_id = $1
        and ms.location_id = $2
        and ms.status::text = 'active'`,
    [row.family_id, row.location_id],
  );
  const rule = await client.query(
    `/* hold-billing */
     select percent_off, starts_at_member
       from family_discount_rules
      where location_id = $1`,
    [row.location_id],
  );
  const found = rule.rows[0];
  return {
    siblings: siblings.rows.map(item => ({
      membershipId: String(item.membership_id),
      amountCents: moneyOf(item.amount_cents),
    })),
    familyRule: found
      ? { percentOff: moneyOf(found.percent_off), startsAtMember: moneyOf(found.starts_at_member) || 2 }
      : null,
  };
}

async function applySchedule(client: Sql, membershipId: string, preview: HoldPreview, endsOn: string | null, paidThrough: string | null, holdId?: string | null): Promise<void> {
  // A hold a family placed keeps these dates by itself (moveFamilyHoldDates). Adding the days again would move them twice.
  if (holdId && (await client.query(`/* hold-billing */ select true as from_family from holds where id = $1 and family_hold_id is not null`, [holdId])).rows[0]?.from_family) return;
  const nextEnds = preview.prepaidExtensionDays > 0 ? extendedThrough(endsOn, preview.prepaidExtensionDays) : null;
  const nextPaid = preview.prepaidExtensionDays > 0 ? extendedThrough(paidThrough, preview.prepaidExtensionDays) : null;
  if (!preview.nextBillAfter && !nextEnds && !nextPaid) return;
  await client.query(
    `/* hold-billing */
     update memberships
        set next_bill_on = coalesce($2::date, next_bill_on),
            ends_on = coalesce($3::date, ends_on),
            paid_through_on = coalesce($4::date, paid_through_on)
      where id = $1`,
    [membershipId, preview.nextBillAfter, nextEnds, nextPaid],
  );
}

/**
 * SQL: hold `h`, over on day $2, is why student `m` is on hold. Either the student's own return
 * date has come, or staff here put the student on hold before this hold ran out. A student GymDesk
 * froze, or one frozen again later, is on hold for some other reason and stays there.
 */
export const HOLD_EXPLAINS = `(m.hold_resume_on <= $2::date or (m.hold_resume_on is null
  and (m.status_changed_at at time zone 'America/Chicago')::date <= h.end_on
  and exists (select 1 from membership_freezes hf where hf.hold_id = h.id)))`;

/**
 * A hold just ended. The membership and its students are active again, unless another hold
 * covers today. The morning job passes the hold that ended, and only wakes the students it explains.
 */
export async function backFromHold(client: Sql, membershipId: string, today: string, how: { early: true } | { early: false; holdId: string }): Promise<void> {
  const more = (await client.query(
    `select 1 from holds where membership_id = $1 and status::text in ('approved', 'active') and start_on <= $2::date and (end_on is null or end_on >= $2::date) limit 1`,
    [membershipId, today],
  )).rows.length;
  if (more) return;
  await client.query(
    `update members m set status = 'active', hold_reason = null, hold_resume_on = null, status_changed_at = now()
       from membership_members mm
      where mm.membership_id = $1 and m.id = mm.member_id and m.status = 'hold'
        and ($3::uuid is null or exists (select 1 from holds h where h.id = $3::uuid and ${HOLD_EXPLAINS}))`,
    [membershipId, today, how.early ? null : how.holdId],
  );
  // With every student still on hold for another reason, the membership is too.
  await client.query(
    `update memberships ms set status = 'active'
      where ms.id = $1 and ms.status = 'hold'
        and ($2::boolean
          or not exists (select 1 from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = ms.id and m.status = 'hold' and m.hold_resume_on is null)
          or exists (select 1 from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = ms.id and m.status = 'active'))`,
    [membershipId, how.early],
  );
}

/** After a hold changes: the bill date the daily run uses, then the one shown on the membership. */
export async function syncBillDate(client: Sql, membershipId: string): Promise<void> {
  await refreshHoldDate(client, membershipId);
  await client.query(
    `update memberships ms set next_bill_on = s.due
       from (select min(coalesce(crm_next_bill_on, gymdesk_next_bill_on)) as due from imported_billing_schedules
              where membership_id = $1 and schedule_status = 'active') s
      where ms.id = $1 and s.due is not null and (ms.paid_through_on is null or ms.paid_through_on <= s.due)`,
    [membershipId],
  );
}

export async function removeWindowBookings(client: Sql, membershipId: string, startOn: string, endOn: string | null, keepGoNinja = false): Promise<void> {
  await client.query(
    `/* hold-billing */
     update bookings b
        set status = 'cancelled'
       from class_sessions s
      where b.session_id = s.id
        and b.status in ('booked', 'waitlist')
        and b.member_id in (select member_id from membership_members where membership_id = $1)
        and (s.starts_at at time zone 'America/Chicago')::date >= $2::date
        and ($3::date is null or (s.starts_at at time zone 'America/Chicago')::date <= $3::date)${keepGoNinja ? ` and not ${goNinjaVisitSql('b.member_id', 's.location_id')}` : ''}`,
    [membershipId, startOn, endOn],
  );
}

async function auditFreeze(client: Sql, email: string | null, action: string, freezeId: string, locationId: string, detail: Record<string, unknown>): Promise<void> {
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
     values ($1, $2, 'membership_freeze', $3, $4, $5::jsonb)`,
    [email, action, freezeId, locationId, JSON.stringify({ ...detail, charged: false, sent: false })],
  );
}

function holdNotices(phase: 'started' | 'ending', locationId: string, env: MembershipLifecycleEnv) {
  const settings: LocationAutomationSettings = {
    locationId,
    brand: locationId.startsWith('goninja') ? 'goninja' : 'lvlup',
    locationName: locationId,
    reviewUrl: '',
    programs: {},
    toggles: {},
  };
  const event = { trigger: 'member_frozen', locationId, phase, facts: {} };
  const deliveryOn = env.AUTOMATION_DELIVERY_ENABLED === '1';
  const flows = matchingWorkflows(AUTOMATION_CATALOG, event, settings);
  return {
    trigger: 'member_frozen',
    phase,
    codes: flows.map(flow => flow.code),
    sent: false as const,
    previewOnly: !deliveryOn,
    delivery: deliverySnapshot(env),
    workflows: flows.map(flow => planEnrollment(flow, event, settings, {
      first_name: 'Member',
      location_name: locationId,
    }, {})),
  };
}

export type FreezeInput = {
  actor: Actor | null;
  membershipId?: unknown;
  startOn?: unknown;
  endOn?: unknown;
  indefinite?: unknown;
  reason?: unknown;
  autoResume?: unknown;
  holdFeeCents?: unknown;
  billingMode?: unknown;
  applyCredit?: unknown;
  extendMembership?: unknown;
  removeBookingsInWindow?: unknown;
  checkinOverride?: unknown;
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

  const indefinite = flag(input.indefinite, false);
  const startOn = assertDate(input.startOn, 'startOn');
  const endOn = indefinite ? null : assertDate(input.endOn, 'endOn');
  if (endOn && endOn < startOn) throw new CrmError(400, 'bad_range', 'endOn must be on or after startOn.');
  const reason = cleanReason(input.reason, false);
  const autoResume = indefinite ? false : (input.autoResume === undefined ? true : input.autoResume !== false);
  const billingMode = normalizeBillingMode(input.billingMode == null ? undefined : String(input.billingMode));
  const holdFeeCents = holdFeeCentsOf(input.holdFeeCents);
  const applyCredit = flag(input.applyCredit, true);
  const extendMembership = flag(input.extendMembership, true);
  const removeBookings = flag(input.removeBookingsInWindow, true);
  const checkinOverride = flag(input.checkinOverride, false);
  const createdBy = String(actor.email || '').trim().toLowerCase() || null;
  const today = chicagoToday();
  const holdStatus = startOn > today ? 'approved' : 'active';

  const existing = await listFreezeRows(pool, membership.id);
  const dup = existing.find(f => f.status === 'active'
    && dateText(f.start_on) === startOn
    && (indefinite ? (f.indefinite === true || f.end_on == null) : dateText(f.end_on) === endOn));
  if (dup) {
    return { status: 200, body: { freeze: freezeView(dup), idempotent: true, charged: false, live: false, billingSuspended: true, sent: false } };
  }
  const clash = existing.find(f => f.status === 'active'
    && rangesOverlap(startOn, endOn, dateText(f.start_on) || startOn, f.indefinite || f.end_on == null ? null : dateText(f.end_on)));
  if (clash) throw new CrmError(409, 'hold_overlap', 'That membership already has a hold in this window.');
  await assertHoldLimits(pool, { membershipId: membership.id, locationId: membership.location_id, startOn, endOn });

  const holdReason = holdReasonFor(reason || 'other');
  let freeze: FreezeRow;
  let preview: HoldPreview;
  let bookingsRemoved = 0;
  try {
    const saved = await withTx(pool, async (client: Sql) => {
      await refuseOverFamilyHold(client, membership.id, startOn, endOn);
      const family = await familyContext(client, membership);
      const bookingsInWindow = removeBookings ? await countBookings(client, membership.id, startOn, endOn) : 0;
      preview = previewForMembership(membership, {
        startOn,
        endOn,
        indefinite,
        billingMode,
        holdFeeCents,
        applyCredit,
        extendMembership,
        bookingsInWindow,
        siblings: family.siblings,
        familyRule: family.familyRule,
      });
      if (membership.status === 'hold') await skipUndatedHold(client, membership.id, today);
      const hold = await client.query(
        `insert into holds (membership_id, start_on, end_on, reason, status, note)
         values ($1, $2::date, $3::date, $4::hold_reason, $5, $6)
         returning id`,
        [membership.id, startOn, endOn, holdReason, holdStatus, reason || null],
      );
      const holdId = String(hold.rows[0].id);
      const r = await client.query(
        `insert into membership_freezes
           (membership_id, hold_id, start_on, end_on, reason, auto_resume, status, created_by,
            hold_fee_cents, indefinite, billing_mode, apply_credit, extend_membership,
            remove_bookings_in_window, next_bill_before, next_bill_after, prepaid_extension_days,
            proration_credit_cents, resume_proration_cents, checkin_override, updated_by)
         values ($1, $2, $3::date, $4::date, $5, $6, 'active', $7,
                 $8, $9, $10, $11, $12, $13, $14::date, $15::date, $16, $17, $18, $19, $20)
         returning ${FREEZE_COLS}`,
        [
          membership.id, holdId, startOn, endOn, reason || null, autoResume, createdBy,
          holdFeeCents, indefinite, preview.billingMode, applyCredit, extendMembership, removeBookings,
          preview.nextBillBefore, preview.nextBillAfter, preview.prepaidExtensionDays,
          preview.prorationCreditCents, preview.resumeProrationCents, checkinOverride, createdBy,
        ],
      );
      await applySchedule(client, membership.id, preview, dateText(membership.ends_on), dateText(membership.paid_through_on));
      await syncBillDate(client, membership.id);
      if (removeBookings && bookingsInWindow > 0) {
        await removeWindowBookings(client, membership.id, startOn, endOn);
        bookingsRemoved = bookingsInWindow;
      }
      const row = r.rows[0] as FreezeRow;
      await auditFreeze(client, createdBy, 'membership_frozen', String(row.id), membership.location_id, {
        startOn,
        endOn,
        indefinite,
        billingMode: preview.billingMode,
        holdFeeCents,
      });
      return row;
    });
    freeze = saved;
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: 201,
    body: {
      freeze: freezeView(freeze!),
      preview: preview!,
      bookingsRemoved,
      notices: holdNotices('started', membership.location_id, env),
      idempotent: false,
      billingSuspended: true,
      charged: false,
      sent: false,
      live: false,
    },
  };
}

// ===========================================================================
// End a freeze early — resumeMembership (resume) / cancelFreeze (void).
// ===========================================================================

type EndMode = 'ended' | 'cancelled';

/**
 * The hold meant when no id is given: the one that covers today, then one whose days have passed.
 * One that has not started is only picked to void it or give it another return date, and a hold
 * the family placed for later is never ended by a plain "resume".
 */
async function freezeToEnd(pool: SqlPool, rows: FreezeRow[], today: string, dated: boolean): Promise<FreezeRow | undefined> {
  const active = rows.filter(row => row.status === 'active');
  const lastOf = (row: FreezeRow) => (row.indefinite === true || row.auto_resume === false ? null : dateText(row.end_on));
  const begun = active.filter(row => (dateText(row.start_on) || today) <= today);
  const now = begun.find(row => { const last = lastOf(row); return !last || last >= today; }) || begun[0];
  if (now) return now;
  const next = active.at(-1);
  if (!next || dated || !next.hold_id) return next;
  const family = (await pool.query(`select true as from_family from holds where id = $1 and family_hold_id is not null`, [String(next.hold_id)])).rows[0]?.from_family === true;
  return family ? undefined : next;
}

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
  const today = chicagoToday();
  const target = freezeId
    ? rows.find(f => String(f.id) === freezeId)
    : await freezeToEnd(pool, rows, today, mode === 'cancelled' || !(input.endOn == null || input.endOn === ''));

  if (freezeId && !target) throw new CrmError(404, 'not_found', 'Freeze not found.');
  if (!target && membership.status === 'hold') {
    throw new CrmError(409, 'undated_hold', 'This hold came from GymDesk and has no dates here. Use Resume on the Members list.');
  }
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

  const askedOn = input.endOn == null || input.endOn === '' ? today : assertDate(input.endOn, 'endOn');
  const plannedEnd = target.indefinite === true || target.auto_resume === false ? null : dateText(target.end_on);
  // Its last day has passed, and only the row is still open. It is closed as it was, never made longer.
  const over = !!plannedEnd && plannedEnd < today;
  if (over && mode === 'ended' && askedOn > today) throw new CrmError(409, 'hold_over', `This hold already ended on ${plannedEnd}. Add a new hold instead.`);
  const resumeOn = plannedEnd && askedOn <= today && addDays(plannedEnd, 1) < askedOn ? addDays(plannedEnd, 1) : askedOn;
  const freezeStart = dateText(target.start_on) || resumeOn;
  // A future resume date only moves the scheduled end. The hold stays active
  // until that date, so billing does not restart early.
  if (mode === 'ended' && resumeOn > today) {
    // resumeOn is the first day back.
    const scheduledEnd = resumeOn <= freezeStart ? freezeStart : addDays(resumeOn, -1);
    const oldEnd = dateText(target.end_on);
    if (oldEnd && scheduledEnd > oldEnd) {
      await assertHoldLimits(pool, {
        membershipId: membership.id,
        locationId: membership.location_id,
        startOn: freezeStart,
        endOn: scheduledEnd,
        exceptHoldId: target.hold_id ? String(target.hold_id) : null,
      });
    }
    let updated: FreezeRow;
    try {
      updated = await withTx(pool, async (client: Sql) => {
        await beforeFamilyHoldChange(client, target.hold_id ? String(target.hold_id) : null, { endOn: scheduledEnd });
        const family = await familyContext(client, membership);
        const preview = previewForMembership(membership, {
          startOn: freezeStart,
          endOn: scheduledEnd,
          indefinite: false,
          billingMode: normalizeBillingMode(target.billing_mode),
          holdFeeCents: moneyOf(target.hold_fee_cents),
          applyCredit: target.apply_credit !== false,
          extendMembership: target.extend_membership !== false,
          bookingsInWindow: 0,
          siblings: family.siblings,
          familyRule: family.familyRule,
        });
        if (target.hold_id) {
          await client.query(
            `update holds set end_on = $2::date where id = $1 and status in ('active', 'approved')`,
            [String(target.hold_id), scheduledEnd],
          );
        }
        const r = await client.query(
          `update membership_freezes
           set status = $2, end_on = $3::date, indefinite = false, updated_at = now(),
               proration_credit_cents = $4, resume_proration_cents = $5,
               next_bill_after = $6::date, updated_by = $7
           where id = $1
           returning ${FREEZE_COLS}`,
          [String(target.id), 'active', scheduledEnd, preview.prorationCreditCents, preview.resumeProrationCents, preview.nextBillAfter, String(actor.email || '').trim().toLowerCase() || null],
        );
        await applySchedule(client, membership.id, preview, dateText(membership.ends_on), dateText(membership.paid_through_on), target.hold_id);
        await syncBillDate(client, membership.id);
        await auditFreeze(client, String(actor.email || ''), 'membership_hold_scheduled', String(target.id), membership.location_id, {
          endOn: scheduledEnd,
        });
        return r.rows[0] as FreezeRow;
      });
    } catch (err) {
      rethrowDb(err);
    }
    return {
      status: 200,
      body: {
        freeze: freezeView(updated!),
        resumed: false,
        scheduled: true,
        cancelled: false,
        idempotent: false,
        billingSuspended: true,
        charged: false,
        sent: false,
        live: false,
        notices: holdNotices('ending', membership.location_id, env),
      },
    };
  }

  const lastFrozen = addDays(resumeOn, -1);
  const holdEnd = lastFrozen < freezeStart ? freezeStart : lastFrozen;
  const math = mode === 'ended'
    ? previewEarlyResume({
      startOn: freezeStart,
      endOn: dateText(target.end_on),
      indefinite: target.indefinite === true,
      billingMode: normalizeBillingMode(target.billing_mode),
      cycle: membership.billing_cadence || membership.plan_interval,
      amountCents: moneyOf(membership.amount_cents),
      discountBps: moneyOf(membership.discount_bps),
      nextBillOn: dateText(membership.next_bill_on),
      paidThroughOn: dateText(membership.paid_through_on),
      endsOn: dateText(membership.ends_on),
      holdFeeCents: moneyOf(target.hold_fee_cents),
      applyCredit: target.apply_credit !== false,
      extendMembership: target.extend_membership !== false,
      resumeOn,
      membershipId: membership.id,
    })
    : null;

  let updated: FreezeRow;
  try {
    updated = await withTx(pool, async (client: Sql) => {
      await beforeFamilyHoldChange(client, target.hold_id ? String(target.hold_id) : null, resumeOn <= freezeStart ? 'void' : { endOn: holdEnd });
      if (target.hold_id) {
        await client.query(
          `update holds set status = $3, end_on = $2::date where id = $1`,
          // Ended on or before its first day: nobody was ever on hold.
          [String(target.hold_id), holdEnd, resumeOn <= freezeStart ? 'denied' : 'ended'],
        );
      }
      const r = await client.query(
        `update membership_freezes
         set status = $2, end_on = $3::date, indefinite = false, updated_at = now(),
             proration_credit_cents = $4, resume_proration_cents = $5, updated_by = $6
         where id = $1
         returning ${FREEZE_COLS}`,
        [
          String(target.id),
          mode,
          holdEnd,
          math ? math.prorationCreditCents : 0,
          math ? math.resumeProrationCents : 0,
          String(actor.email || '').trim().toLowerCase() || null,
        ],
      );
      if (freezeStart <= today) await backFromHold(client, membership.id, today, { early: true });
      if (math) await applySchedule(client, membership.id, math, dateText(membership.ends_on), dateText(membership.paid_through_on), target.hold_id);
      await syncBillDate(client, membership.id);
      await auditFreeze(client, String(actor.email || ''), mode === 'ended' ? 'membership_resumed' : 'membership_freeze_cancelled', String(target.id), membership.location_id, {
        endOn: holdEnd,
        resumeOn,
      });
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
      billingSuspended: false,
      charged: false,
      sent: false,
      live: false,
      preview: math,
      notices: holdNotices(mode === 'ended' ? 'ending' : 'started', membership.location_id, env),
    },
  };
}

export async function previewFreeze(
  pool: SqlPool,
  actor: Actor | null,
  membershipId: string,
  body: Record<string, unknown>,
): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  assertCleanPayload(body);
  const membership = await loadMembership(pool, staff, membershipId);
  const indefinite = flag(body.indefinite, false);
  const startOn = assertDate(body.startOn ?? body.start_on, 'startOn');
  const endOn = indefinite ? null : assertDate(body.endOn ?? body.end_on, 'endOn');
  if (endOn && endOn < startOn) throw new CrmError(400, 'bad_range', 'endOn must be on or after startOn.');
  const family = await familyContext(pool, membership);
  const bookingsInWindow = flag(body.removeBookingsInWindow ?? body.remove_bookings_in_window, true)
    ? await countBookings(pool, membership.id, startOn, endOn)
    : 0;
  const preview = previewForMembership(membership, {
    startOn,
    endOn,
    indefinite,
    billingMode: normalizeBillingMode(body.billingMode == null ? undefined : String(body.billingMode)),
    holdFeeCents: holdFeeCentsOf(body.holdFeeCents ?? body.hold_fee_cents),
    applyCredit: flag(body.applyCredit ?? body.apply_credit, true),
    extendMembership: flag(body.extendMembership ?? body.extend_membership, true),
    bookingsInWindow,
    siblings: family.siblings,
    familyRule: family.familyRule,
    resumeOn: body.resumeOn == null ? null : assertDate(body.resumeOn, 'resumeOn'),
  });
  return { status: 200, body: { preview, charged: false, sent: false, readOnly: true, live: false } };
}

export async function patchFreeze(
  pool: SqlPool,
  env: MembershipLifecycleEnv,
  input: FreezeInput & { freezeId?: unknown },
): Promise<DispatchResult> {
  const actor = requireStaff(input.actor);
  assertCleanPayload({ reason: input.reason });
  if (!membershipLifecycleEnabled(env)) return disabledResult();
  const membership = await loadMembership(pool, actor, String(input.membershipId ?? ''));
  const freezeId = assertUuid(String(input.freezeId ?? ''));
  const rows = await listFreezeRows(pool, membership.id);
  const target = rows.find(row => String(row.id) === freezeId);
  if (!target) throw new CrmError(404, 'not_found', 'Freeze not found.');
  if (target.status !== 'active') throw new CrmError(409, 'bad_transition', 'Only an active or scheduled hold can be edited.');
  const indefinite = input.indefinite === undefined ? (target.indefinite === true || target.end_on == null) : flag(input.indefinite, false);
  const startOn = dateText(target.start_on) || chicagoToday();
  const endOn = indefinite ? null : assertDate(input.endOn === undefined ? target.end_on : input.endOn, 'endOn');
  if (endOn && endOn < startOn) throw new CrmError(400, 'bad_range', 'endOn must be on or after startOn.');
  const clash = rows.find(row => row.status === 'active' && String(row.id) !== freezeId
    && rangesOverlap(startOn, endOn, dateText(row.start_on) || startOn, row.indefinite || row.end_on == null ? null : dateText(row.end_on)));
  if (clash) throw new CrmError(409, 'hold_overlap', 'That membership already has a hold in this window.');
  if (endOn !== dateText(target.end_on)) {
    await assertHoldLimits(pool, {
      membershipId: membership.id,
      locationId: membership.location_id,
      startOn,
      endOn,
      exceptHoldId: target.hold_id ? String(target.hold_id) : null,
    });
  }
  const reason = input.reason === undefined ? (target.reason || '') : cleanReason(input.reason, false);
  const billingMode = input.billingMode === undefined ? normalizeBillingMode(target.billing_mode) : normalizeBillingMode(String(input.billingMode));
  const holdFeeCents = input.holdFeeCents === undefined ? moneyOf(target.hold_fee_cents) : holdFeeCentsOf(input.holdFeeCents);
  const editor = String(actor.email || '').trim().toLowerCase() || null;
  let updated: FreezeRow;
  try {
    updated = await withTx(pool, async (client: Sql) => {
      await beforeFamilyHoldChange(client, target.hold_id ? String(target.hold_id) : null, { endOn });
      const family = await familyContext(client, membership);
      const preview = previewForMembership(membership, {
        startOn,
        endOn,
        indefinite,
        billingMode,
        holdFeeCents,
        applyCredit: target.apply_credit !== false,
        extendMembership: target.extend_membership !== false,
        bookingsInWindow: 0,
        siblings: family.siblings,
        familyRule: family.familyRule,
      });
      if (target.hold_id) {
        await client.query(
          `update holds set end_on = $2::date, note = $3 where id = $1 and status in ('active', 'approved')`,
          [String(target.hold_id), endOn, reason || null],
        );
      }
      const r = await client.query(
        `update membership_freezes
         set end_on = $2::date, indefinite = $3, hold_fee_cents = $4, billing_mode = $5,
             reason = $6, next_bill_before = $7::date, next_bill_after = $8::date,
             proration_credit_cents = $9, resume_proration_cents = $10,
             prepaid_extension_days = $11, updated_by = $12, updated_at = now()
         where id = $1
         returning ${FREEZE_COLS}`,
        [
          freezeId, endOn, indefinite, holdFeeCents, preview.billingMode, reason || null,
          preview.nextBillBefore, preview.nextBillAfter, preview.prorationCreditCents,
          preview.resumeProrationCents, preview.prepaidExtensionDays, editor,
        ],
      );
      await applySchedule(client, membership.id, preview, dateText(membership.ends_on), dateText(membership.paid_through_on), target.hold_id);
      await syncBillDate(client, membership.id);
      await auditFreeze(client, editor, 'membership_hold_edited', freezeId, membership.location_id, { endOn, indefinite, billingMode: preview.billingMode, holdFeeCents });
      return r.rows[0] as FreezeRow;
    });
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 200, body: { freeze: freezeView(updated!), charged: false, sent: false, live: false } };
}

/** SQL: how a hold on this membership moves its bill, when nobody picked a way. The same rule as holdModeFor. */
export const holdModeSql = (membership: string) => `case when ${longPriceSql(membership)} then 'shift' else 'keep_day_prorate' end`;

/**
 * Keep the Members list and the hold/cancel approval queue on the same freeze row. Covers
 * every membership the student is on. A sibling's own membership is left alone, except that
 * ending a hold always opens a membership that is itself marked on hold: left there, everyone
 * on it is refused at the door and skipped by billing.
 */
export async function syncPipelineHold(client: Sql, input: {
  memberId: string;
  actorEmail: string | null;
  action: 'hold' | 'resume';
  reason?: string | null;
  /** First day back. */
  resumeOn?: string | null;
  /** The student was already on hold before this change. */
  wasOnHold?: boolean;
  today: string;
}): Promise<{ freezeId: string | null }> {
  const found = await client.query(
    `/* hold-billing */
     select ms.id::text as id, ms.location_id
       from memberships ms
       join membership_members mm on mm.membership_id = ms.id
      where mm.member_id = $1
        and ms.status::text in ('active', 'hold', 'past_due', 'pending_cancel')
        and (($2 = 'resume' and ms.status::text = 'hold')
          or not exists (select 1 from membership_members o join members m on m.id = o.member_id
                         where o.membership_id = ms.id and o.member_id <> $1 and m.status::text in ('active', 'trial')))
      order by ms.started_on desc, ms.id`,
    [input.memberId, input.action],
  );
  const lastDay = addDays(input.today, -1);
  let first: string | null = null;
  for (const row of found.rows) {
    const membershipId = String(row.id);
    if (input.wasOnHold) await skipUndatedHold(client, membershipId, input.today);
    if (input.action === 'hold') {
      // A changed reason or return date replaces the open hold instead of adding a second one.
      const freezeId = await savePipelineHold(client, membershipId, String(row.location_id), input);
      first ||= freezeId;
    } else {
      // Only holds that have started. One that is still to come, like the family's for next month, stays.
      const running = (await client.query(
        `/* hold-billing */ select id::text as id, start_on::text as start_on, end_on::text as end_on from holds
          where membership_id = $1 and status in ('active', 'approved') and start_on <= $2::date and family_hold_id is not null`, [membershipId, input.today],
      )).rows;
      for (const hold of running) await beforeFamilyHoldChange(client, String(hold.id), String(hold.start_on) > lastDay ? 'void' : { endOn: hold.end_on && String(hold.end_on) <= lastDay ? String(hold.end_on) : lastDay });
      await client.query(
        `/* hold-billing */
         update membership_freezes
            set status = 'ended', indefinite = false, end_on = greatest(start_on, least(coalesce(end_on, $3::date), $3::date)),
                updated_at = now(), updated_by = $2
          where membership_id = $1 and status = 'active' and start_on <= $3::date + 1`,
        [membershipId, input.actorEmail, lastDay],
      );
      await client.query(
        `/* hold-billing */
         update holds
            set status = (case when start_on > $2::date then 'denied' else 'ended' end)::hold_status,
                end_on = greatest(start_on, least(coalesce(end_on, $2::date), $2::date))
          where membership_id = $1 and status in ('active', 'approved') and start_on <= $2::date + 1`,
        [membershipId, lastDay],
      );
      await client.query(`update memberships set status = 'active' where id = $1 and status = 'hold'`, [membershipId]);
    }
    await syncBillDate(client, membershipId);
  }
  return { freezeId: first };
}

async function savePipelineHold(client: Sql, membershipId: string, locationId: string, input: {
  actorEmail: string | null; reason?: string | null; resumeOn?: string | null; today: string;
}): Promise<string> {
  const reason = input.reason || null;
  // Rows whose last day has passed are finished holds, not the one being changed. Neither is a hold
  // the family placed for later: they were told those days are not charged.
  const rows = (await client.query(
    `select f.id::text as id, f.hold_id::text as hold_id, f.start_on::text as start_on
       from membership_freezes f
      where f.membership_id = $1 and f.status = 'active' and (f.end_on is null or f.end_on >= $2::date or not f.auto_resume)
        and not (f.start_on > $2::date and exists (select 1 from holds h where h.id = f.hold_id and h.family_hold_id is not null))
      order by f.start_on, f.created_at`,
    [membershipId, input.today],
  )).rows;
  const open = rows[0];
  // Older edits left extra rows beside the hold they are on. They are the same hold, so they are voided.
  const extra = rows.slice(1).filter(row => String(row.start_on) <= input.today);
  if (extra.length) {
    await client.query(`update holds set status = 'denied', end_on = start_on where id = any($1::uuid[])`, [extra.map(row => row.hold_id).filter(Boolean)]);
    await client.query(
      `update membership_freezes set status = 'cancelled', updated_at = now(), updated_by = $2 where id = any($1::uuid[])`,
      [extra.map(row => row.id), input.actorEmail],
    );
  }
  const startOn = open && String(open.start_on) < input.today ? String(open.start_on) : input.today;
  const last = input.resumeOn ? addDays(input.resumeOn, -1) : null;
  const endOn = last && last < startOn ? startOn : last;
  await refuseOverFamilyHold(client, membershipId, startOn, endOn, open?.hold_id ? String(open.hold_id) : null);
  if (open?.hold_id) await beforeFamilyHoldChange(client, String(open.hold_id), { endOn });
  // The longest hold is counted from the day it began, and the hold being changed is not counted against itself.
  await assertHoldLimits(client, { membershipId, locationId, startOn, endOn, exceptHoldId: open?.hold_id ? String(open.hold_id) : null });
  const values = [startOn, endOn, holdReasonFor(input.reason || 'other'), reason];
  let holdId = open?.hold_id ? String(open.hold_id) : '';
  if (holdId) {
    await client.query(`update holds set start_on = $2::date, end_on = $3::date, reason = $4::hold_reason, status = 'active', note = $5 where id = $1`, [holdId, ...values]);
  } else {
    holdId = String((await client.query(
      `insert into holds (membership_id, start_on, end_on, reason, status, note)
       values ($1, $2::date, $3::date, $4::hold_reason, 'active', $5)
       returning id`,
      [membershipId, ...values],
    )).rows[0].id);
  }
  const saved = open
    ? await client.query(
      `update membership_freezes
          set hold_id = $2, start_on = $3::date, end_on = $4::date, reason = $5, auto_resume = $6, indefinite = $7, updated_by = $8, updated_at = now(),
              billing_mode = case when ${longPriceSql('membership_freezes.membership_id')} then 'shift' else billing_mode end
        where id = $1 returning id`,
      [open.id, holdId, startOn, endOn, reason, endOn != null, endOn == null, input.actorEmail],
    )
    : await client.query(
      `insert into membership_freezes
         (membership_id, hold_id, start_on, end_on, reason, auto_resume, status, created_by,
          indefinite, billing_mode, updated_by)
       values ($1, $2, $3::date, $4::date, $5, $6, 'active', $7, $8, ${holdModeSql('$1')}, $7)
       returning id`,
      [membershipId, holdId, startOn, endOn, reason, endOn != null, input.actorEmail, endOn == null],
    );
  const freezeId = String(saved.rows[0].id);
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
     values ($1, 'membership_frozen', 'membership_freeze', $2, $3, $4::jsonb)`,
    [input.actorEmail, freezeId, locationId, JSON.stringify({ source: 'members_pipeline', charged: false, sent: false })],
  );
  return freezeId;
}

export async function recordApprovedHoldFreeze(client: Sql, input: {
  membershipId: string;
  holdId: string;
  locationId: string;
  startOn: string;
  endOn: string;
  reason: string | null;
  actorEmail: string | null;
}): Promise<string> {
  const inserted = await client.query(
    `insert into membership_freezes
       (membership_id, hold_id, start_on, end_on, reason, auto_resume, status, created_by,
        billing_mode, indefinite, updated_by)
     values ($1, $2, $3::date, $4::date, $5, true, 'active', $6, ${holdModeSql('$1')}, false, $6)
     returning id`,
    [input.membershipId, input.holdId, input.startOn, input.endOn, input.reason, input.actorEmail],
  );
  const freezeId = String(inserted.rows[0].id);
  await syncBillDate(client, input.membershipId);
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
     values ($1, 'membership_frozen', 'membership_freeze', $2, $3, $4::jsonb)`,
    [input.actorEmail, freezeId, input.locationId, JSON.stringify({ source: 'hold_cancel_request', charged: false, sent: false })],
  );
  return freezeId;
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
  /**
   * The agreed price in cents. Left out: the new plan's price less the member's saved
   * discount. Refused when that would quietly end a lower price this member has now.
   */
  amountCents?: unknown;
  /** The new price the screen showed. A different answer now changes nothing. */
  expectedCents?: unknown;
  /** Only work out the new price and dates. */
  preview?: unknown;
  reason?: unknown;
};

/** An agreed price is a discount by another name, so it takes the same right. */
export function maySetPrice(actor: Actor, locationId?: string): boolean {
  if (locationId !== undefined && !moneyReaches(actor, locationId)) return false;
  return canSeeMoney(actor) || canDiscount(platformRoleOf(actor));
}

const dollars = (cents: number) => '$' + (cents / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * Switch the membership, its students, and its billing to the new plan and school. The bill
 * date stays. Says whether a billing schedule changed, and the next bill date if there is one.
 */
async function applyTransfer(client: Sql, transfer: {
  id: string; membershipId: string; planId: string; locationId: string; amountCents: number; today: string;
}): Promise<{ updated: boolean; nextBillOn: string | null }> {
  const before = (await client.query(
    `select ms.location_id, ms.next_bill_on::text as next_bill_on, old.interval::text as old_interval, p.interval::text as new_interval, p.name as plan_name, p.offered and p.id <> ms.plan_id as sold_now,
            ms.status::text as status, ms.anchor_day, ms.paid_through_on::text as paid_through_on
       from memberships ms left join plans old on old.id = ms.plan_id join plans p on p.id = $2
      where ms.id = $1 for update of ms`,
    [transfer.membershipId, transfer.planId],
  )).rows[0];
  await client.query(
    `update memberships set plan_id = $2, location_id = $3 where id = $1`,
    [transfer.membershipId, transfer.planId, transfer.locationId],
  );
  if (transfer.locationId !== String(before.location_id)) {
    await client.query(
      `update members m set location_id = $3
         from membership_members mm where mm.membership_id = $1 and m.id = mm.member_id and m.location_id = $2`,
      [transfer.membershipId, before.location_id, transfer.locationId],
    );
  }
  await client.query(`update membership_transfers set applied_at = now() where id = $1`, [transfer.id]);
  // The same-day intro credit is for LVLUP tuition only.
  if (isGoNinja(transfer.locationId) && !isGoNinja(String(before.location_id))) await dropIntroCredit(client, { membershipId: transfer.membershipId, by: 'plan change' });
  // An imported plan can name the wrong rhythm, so two of them that agree prove nothing. A plan for sale is right.
  const cadence = before.new_interval === before.old_interval && !before.sold_now ? null : String(before.new_interval);
  const changed = await changeBillingPlan(client, {
    membershipId: transfer.membershipId, locationId: transfer.locationId, planName: String(before.plan_name), amountCents: transfer.amountCents, cadence,
  });
  const newCadence = cadenceOf(before.new_interval);
  if (!changed && newCadence && before.status !== 'trial') {
    // Back from a prepaid plan, or never billed here. Nobody is billed for days already paid or already past.
    const paidThrough = dateText(before.paid_through_on);
    const from = paidThrough && paidThrough >= transfer.today ? addDays(paidThrough, 1) : transfer.today;
    const firstBillOn = regularDateFrom(dateText(before.next_bill_on) || from, newCadence, before.anchor_day ?? null, from);
    const scheduleId = await ensureBillingSchedule(client, {
      membershipId: transfer.membershipId, amountCents: transfer.amountCents, cadence: newCadence, firstBillOn,
    });
    if (!scheduleId && transfer.amountCents > 0) throw new CrmError(409, 'no_billing_schedule', 'Billing could not be set up for the new plan. Nothing was changed.');
    if (scheduleId) await client.query(`update memberships set next_bill_on = $2::date where id = $1`, [transfer.membershipId, firstBillOn]);
    return { updated: !!scheduleId, nextBillOn: scheduleId ? firstBillOn : null };
  }
  const next = (await client.query(
    `select min(coalesce(crm_next_bill_on, gymdesk_next_bill_on))::text as on from imported_billing_schedules where membership_id = $1 and schedule_status = 'active'`,
    [transfer.membershipId],
  )).rows[0];
  return { updated: changed > 0, nextBillOn: dateText(next?.on) };
}

/** Plan and school changes whose day has come. One that fails is reported and does not stop the rest. */
export async function applyDueTransfers(pool: SqlPool, today: string): Promise<{ applied: number; failed: string[] }> {
  const due = (await pool.query(
    `select t.id::text as id, t.membership_id::text as membership_id, t.to_plan_id::text as plan_id, t.to_location_id, t.amount_cents
       from membership_transfers t join memberships ms on ms.id = t.membership_id
      where t.applied_at is null and t.effective_on <= $1::date and ms.status::text not in ('cancelled', 'superseded')
      order by t.effective_on, t.id`,
    [today],
  )).rows;
  const failed: string[] = [];
  for (const row of due) {
    try {
      await withTx(pool, client => applyTransfer(client, {
        id: row.id, membershipId: row.membership_id, planId: row.plan_id, locationId: row.to_location_id, amountCents: Number(row.amount_cents), today,
      }));
    } catch {
      failed.push(String(row.id));
    }
  }
  return { applied: due.length - failed.length, failed };
}

/**
 * POST /v1/memberships/:id/transfer — move the student to a new program / location
 * / plan. Moves the membership, the student's school, and the daily billing schedule
 * together, so the next bill is the new price at the new school. A later effective
 * date waits in membership_transfers and the daily job applies it that morning. The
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
  if (!canEnroll(platformRoleOf(actor))) throw new CrmError(403, 'forbidden', 'The front desk or a school lead changes a membership.');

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

  const plan = await loadTargetPlan(pool, actor, toPlanRaw, toLocationId, String(membership.plan_id));
  if (toProgramRaw && toProgramRaw !== String(plan.program)) {
    throw new CrmError(400, 'bad_program', 'toProgram does not match the target plan.');
  }
  assertPlanModel(plan);

  const fromPlanId = membership.plan_id;
  const fromLocationId = membership.location_id;
  const fromProgram = membership.program ? String(membership.program) : null;
  const toProgram = String(plan.program);

  const agreed = input.amountCents == null || input.amountCents === '' ? null : Number(input.amountCents);
  if (agreed != null && (!Number.isInteger(agreed) || agreed < 0 || agreed > 10000000)) {
    throw new CrmError(400, 'bad_amount', 'Enter the agreed price as dollars and cents.');
  }
  const listCents = applyImportedDiscount(Number(plan.amount_cents), Number(membership.discount_bps || 0));
  if (agreed != null && agreed !== listCents && !maySetPrice(actor)) {
    throw new CrmError(403, 'price_right', 'Ask a manager to set a special price.');
  }
  const amountCents = agreed ?? listCents;

  const samePlace = String(plan.id) === String(fromPlanId) && toLocationId === fromLocationId;
  if (agreed == null && !samePlace) {
    // GymDesk prices came in with the discount already taken off, so no discount is saved to carry over.
    const now = (await pool.query(
      `/* agreed-price */ select s.amount_cents, s.discount_bps, p.amount_cents as plan_cents, p.name as plan_name, s.billing_cadence
         from imported_billing_schedules s join memberships ms on ms.id = s.membership_id join plans p on p.id = ms.plan_id
        where s.membership_id = $1 and s.schedule_status = 'active' order by s.amount_cents limit 1`,
      [membership.id],
    )).rows[0];
    const pays = now ? applyImportedDiscount(Number(now.amount_cents), Number(now.discount_bps || 0)) : 0;
    const samePlan = !!now && String(now.plan_name).trim().toLowerCase() === String(plan.name).trim().toLowerCase();
    const lower = !!now && pays < applyImportedDiscount(Number(now.plan_cents), Number(membership.discount_bps || 0));
    // $200 every 4 weeks is less than $660 every 6 months and still costs them more, so a special
    // price is never carried to another way of paying without somebody saying what it becomes.
    const from = cadenceOf(now?.billing_cadence);
    const to = cadenceOf(plan.interval);
    const otherWay = !!from && !!to && from !== to;
    if (now && ((amountCents > pays && (lower || samePlan)) || (lower && otherWay))) {
      const every = (interval: string | null | undefined) => otherWay ? ' ' + payWords(String(interval)).split(',')[0] : '';
      return {
        status: 409,
        body: {
          error: { code: 'price_required', message: `${maySetPrice(actor) ? 'Enter the agreed price.' : 'Ask a manager to set the agreed price.'} They pay ${dollars(pays)}${every(from)} now, and the new plan is ${dollars(amountCents)}${every(to)}.` },
          currentAmountCents: pays,
          planAmountCents: amountCents,
          charged: false,
        },
      };
    }
  }

  const waits = effectiveOn > chicagoToday();
  if (input.preview === true) {
    const bill = await upcomingBill(pool, actor, String(membership.id));
    const later = 'later' in bill ? bill.later : null;
    return {
      status: 200,
      body: {
        /** A price already set to start on a later day. The new membership takes its place. */
        cancelsLater: later && later.on >= effectiveOn ? later : null,
        preview: true, same: samePlace && agreed == null, planName: plan.name, amountCents, pays: payWords(String(plan.interval || '')), effectiveOn, waiting: waits,
        nextBillOn: 'nextBillOn' in bill ? bill.nextBillOn : null, nowCents: 'amountCents' in bill ? bill.amountCents : null,
        gymdeskCollects: 'gymdeskCollects' in bill && bill.gymdeskCollects === true, charged: false,
      },
    };
  }

  // Idempotent no-op: already on this plan at this school. Any change still waiting is dropped.
  if (samePlace && agreed == null) {
    await pool.query(`delete from membership_transfers where membership_id = $1 and applied_at is null`, [membership.id]);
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

  if (input.expectedCents != null && Number(input.expectedCents) !== amountCents) throw priceMoved(dollars(amountCents));
  let transfer: TransferRow;
  let billing = { updated: false, nextBillOn: null as string | null };
  try {
    transfer = await withTx(pool, async (client: Sql) => {
      // Nobody can edit this price until the change is saved, and an edit since it was read stops it.
      const same = await client.query(`/* price-held */ select 1 from plans where id = $1 and amount_cents = $2 for share`, [String(plan.id), Number(plan.amount_cents)]);
      if (!same.rowCount) throw priceMoved();
      // One change can wait at a time. A new one takes its place.
      await client.query(`delete from membership_transfers where membership_id = $1 and applied_at is null`, [membership.id]);
      const r = await client.query(
        `insert into membership_transfers
           (membership_id, from_program, to_program, from_location_id, to_location_id,
            from_plan_id, to_plan_id, effective_on, reason, created_by, applied_at, amount_cents)
         values ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, $10, null, $11)
         returning ${TRANSFER_COLS}`,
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
          amountCents,
        ],
      );
      const row = r.rows[0] as TransferRow;
      await client.query(
        `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
         values ($1, 'membership_changed', 'membership', $2, $3, $4::jsonb)`,
        [actor.email, String(membership.id), toLocationId, JSON.stringify({
          fromPlanId, toPlanId: String(plan.id), effectiveOn, amountCents, listCents, specialPrice: amountCents !== listCents, charged: false,
        })],
      );
      if (waits) return row;
      billing = await applyTransfer(client, {
        id: String(row.id), membershipId: String(membership.id), planId: String(plan.id), locationId: toLocationId, amountCents, today: chicagoToday(),
      });
      return { ...row, applied_at: new Date() };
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
      amountCents,
      effectiveOn,
      waiting: waits,
      idempotent: false,
      // Whether the daily billing schedule now has the new price. Nothing was charged.
      billingFollowThrough: billing.updated,
      nextBillOn: billing.nextBillOn,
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
  if (parts[0] !== 'v1' || parts[1] !== 'memberships') return false;
  if (parts.length === 4) {
    const action = parts[3];
    if (action === 'lifecycle') return method === 'GET';
    if (action === 'freeze' || action === 'resume' || action === 'transfer') return method === 'POST';
    return false;
  }
  if (parts.length === 5 && parts[3] === 'freeze' && parts[4] === 'preview') return method === 'POST';
  if (parts.length === 5 && parts[3] === 'freeze') return method === 'PATCH';
  if (parts.length === 6 && parts[3] === 'freeze' && parts[5] === 'cancel') return method === 'POST';
  return false;
}

type LifecycleCall = {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: MembershipLifecycleEnv;
};

export async function handleMembershipLifecycle(ctx: LifecycleCall): Promise<DispatchResult> {
  const out = await lifecycleRoute(ctx);
  // Another plan, price, or bill date. A free payment from a referral follows it now, not tomorrow morning.
  const looked = ctx.method === 'GET' || ctx.parts[4] === 'preview' || ctx.body?.preview === true;
  if (!looked && out.status < 300 && membershipLifecycleEnabled(ctx.env)) await referralsAfterChange(ctx.pool, { membershipId: String(ctx.parts[2]) });
  return out;
}

async function lifecycleRoute(ctx: LifecycleCall): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const membershipId = ctx.parts[2];
  const action = ctx.parts[3];
  const body = ctx.body || {};
  // Scan the whole body for a card / phone payload, gate or no gate — the path
  // membershipId always wins over any body value.
  assertCleanPayload(body);

  if (action === 'lifecycle') return lifecycleFor(ctx.pool, ctx.actor, String(membershipId));
  if (action === 'freeze' && ctx.parts[4] === 'preview') {
    return previewFreeze(ctx.pool, ctx.actor, String(membershipId), body);
  }
  if (action === 'freeze' && ctx.parts[5] === 'cancel') {
    return cancelFreeze(ctx.pool, ctx.env, { ...body, actor: ctx.actor, membershipId, freezeId: ctx.parts[4] });
  }
  if (action === 'freeze' && ctx.method === 'PATCH') {
    return patchFreeze(ctx.pool, ctx.env, { ...body, actor: ctx.actor, membershipId, freezeId: ctx.parts[4] });
  }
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
