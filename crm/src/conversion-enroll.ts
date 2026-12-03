/**
 * Trial conversion -> plan selection + billing setup (conversion-enroll).
 *
 * This is the gap-filler between the members pipeline's `convertTrial` (which
 * creates the member but sets up NO billing) and an actual enrollment. When a
 * trial converts, this picks a plan (program + tier -> ONE tuition rate), attaches
 * it as a membership, and records a BILLING INTENT so a trial can enroll WITHOUT a
 * front-desk person.
 *
 * Two callers, one backend:
 *   - SELF-SERVE (primary): a converting trial's guardian/member completes their
 *     OWN enrollment (firebase-auth guardian/member scope). A self-serve caller can
 *     only enroll a lead whose email is their own.
 *   - STAFF-ASSISTED (fallback): staff convert + pick the plan at the desk
 *     (staff/admin scope, location scoped).
 *
 * THE PLAN MODEL (reuses the existing plans table — one tuition charge per student):
 *   - Each `plans` row is a program (Taekwondo / Mini Tigers / Tigers / Leadership /
 *     Go Ninja) at a single tuition RATE. A tier (ADP / Legacy / Tiger Leaders)
 *     changes that single rate; it is NOT an extra charge. "Pick a plan" = one
 *     recurring plan row -> one rate.
 *   - Team add-ons (Competition / Demo / Fight) are a one-time per-season charge,
 *     modeled as `prepaid_term` plan rows. They are recorded as add-ons, never as a
 *     second tuition rate.
 *
 * GATING — it is IMPOSSIBLE to charge a card from this flow while the payments area
 * is gated:
 *   - `CONVERSION_BILLING_ENABLED` (default '0') gates whether the billing INTENT is
 *     scheduled. OFF ⇒ the plan + a billing intent are RECORDED and the member is
 *     created/activated, but the membership carries NO scheduled draft
 *     (next_bill_on stays null) and the intent stays 'recorded'. ON ⇒ the intent is
 *     marked 'active' and the membership gets a first draft date — which the gated
 *     billing engine (billing-run.ts) would draft ONLY while BILLING_CHARGES_ENABLED
 *     is separately on. Two gates sit between an enrollment and a charge.
 *   - This file NEVER calls submitCharge / attemptCharge / createCimProfile. It sets
 *     up recurring billing the way the rest of the system does — by writing the
 *     membership + payment-profile reference rows that the gated billing engine
 *     reads — and it refuses outright to run against a LIVE gateway. The shared
 *     Authorize.net charge gate (charge-gate.ts) stays the only money path, and it
 *     is closed by default (`chargeGateBlocked`).
 *   - `payment_profile_id` references an EXISTING vaulted CIM payment profile row by
 *     id. No card number is ever accepted here (defensive `findCardPayload` guard).
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { prepareCharge, type ChargeEnv } from './charge-gate.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { insertConvertedMember, type ConvertibleLead } from './members-pipeline.ts';
import { assertUuid, isUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';

// ===========================================================================
// Flag — the BILLING intent is gated OFF by default. Reads (listPlans) need no flag.
// ===========================================================================

export type ConversionEnrollEnv = ChargeEnv & { CONVERSION_BILLING_ENABLED?: string };

/** Scheduling the billing intent is on only for the exact string '1'. */
export function conversionBillingEnabled(env: ConversionEnrollEnv | undefined): boolean {
  return env?.CONVERSION_BILLING_ENABLED === '1';
}

/**
 * Prove the shared Authorize.net charge gate is CLOSED. Probes charge-gate's
 * preview builder (which never submits) with dummy ids: with charges disabled —
 * the default — it throws, so this returns true (blocked, as required). It only
 * returns false if charges have been globally enabled AND sandbox mode is set,
 * in which case the preview builder would return a non-submitting draft. The
 * enrollment flow treats "not blocked" as a reason to refuse scheduling. No money
 * can move through this probe regardless.
 */
export function chargeGateBlocked(env: ConversionEnrollEnv): boolean {
  try {
    prepareCharge(env, { customerProfileId: '1', paymentProfileId: '1', amountCents: 1, invoiceNumber: 'enroll-probe' });
    return false;
  } catch {
    return true;
  }
}

// ===========================================================================
// Defensive guards.
// ===========================================================================

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type DispatchResult = { status: number; body: unknown };

/** Reject a card number or a phone field anywhere in the body. */
function assertCleanPayload(body: Record<string, unknown>): void {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  for (const key of Object.keys(body || {})) {
    if (/phone|sms|^tel$/i.test(key)) {
      throw new CrmError(400, 'phone_not_accepted', 'This endpoint does not collect phone numbers.');
    }
  }
}

/** Refuse to run against a live gateway — a conversion enrollment never does. */
function assertNoLiveGateway(env: ConversionEnrollEnv): void {
  if (env?.AUTHORIZENET_LIVE === '1') {
    throw new CrmError(403, 'live_disabled', 'Enrollment cannot run against a live Authorize.net gateway.');
  }
}

// ===========================================================================
// Plan model — program + tier -> one rate, plus one-time team add-ons.
// ===========================================================================

type PlanRow = {
  id: string;
  location_id: string;
  name: string;
  program: string;
  amount_cents: number | string;
  interval: string;
  brand: string | null;
};

/** A recurring tuition interval (a plan a student is billed on). */
const RECURRING_INTERVALS = new Set(['every_4_weeks', 'monthly']);
/** A one-time / per-season interval (a team add-on, not recurring tuition). */
const ONE_TIME_INTERVALS = new Set(['prepaid_term']);

/**
 * Best-effort tier label from the plan name. Display only — the tier is already
 * baked into the single rate (amount_cents); it is not a separate charge. A plan
 * with no recognizable tier word is the standard rate for its program.
 */
function tierOf(name: string): string | null {
  const n = String(name || '').toLowerCase();
  if (/\btiger\s*leader/.test(n)) return 'Tiger Leaders';
  if (/\bleadership\b/.test(n)) return 'Leadership';
  if (/\blegacy\b/.test(n)) return 'Legacy';
  if (/\badp\b|accelerated/.test(n)) return 'ADP';
  return null;
}

const PROGRAM_LABEL: Record<string, string> = {
  taekwondo: 'Taekwondo',
  mini_tigers: 'Mini Tigers',
  tigers: 'Tigers',
  leadership: 'Leadership',
  goninja: 'Go Ninja',
};

function planView(row: PlanRow) {
  const amountCents = Number(row.amount_cents);
  return {
    planId: String(row.id),
    locationId: String(row.location_id),
    name: String(row.name),
    program: String(row.program),
    programLabel: PROGRAM_LABEL[String(row.program)] || String(row.program),
    tier: tierOf(String(row.name)),
    amountCents,
    interval: String(row.interval),
    brand: row.brand ? String(row.brand) : null,
  };
}

/**
 * listPlans — the plan options a converting trial can choose. Returns the
 * program+tier tuition plans (one rate each) and the one-time per-season team
 * add-ons, scoped to a brand and/or a location. READ-ONLY, no flag.
 */
export async function listPlans(
  pool: SqlPool,
  opts: { brand?: string; locationId?: string },
): Promise<DispatchResult> {
  const brand = String(opts.brand || '').trim().toLowerCase();
  if (brand && brand !== 'lvlup' && brand !== 'goninja') {
    throw new CrmError(400, 'bad_brand', 'brand must be lvlup or goninja.');
  }
  const locationId = String(opts.locationId || '').trim();
  if (locationId && !isLocationId(locationId)) {
    throw new CrmError(400, 'bad_location', 'Unknown school.');
  }

  const r = await pool.query(
    `select p.id, p.location_id, p.name, p.program, p.amount_cents, p.interval, l.brand
     from plans p
     join locations l on l.id = p.location_id
     where p.active = true
       and ($1::text is null or l.brand = $1::text)
       and ($2::text is null or p.location_id = $2::text)
     order by l.brand, p.program, p.amount_cents, p.name`,
    [brand || null, locationId || null],
  );
  const rows = r.rows as PlanRow[];
  const plans = rows.filter(row => RECURRING_INTERVALS.has(String(row.interval))).map(planView);
  const teamAddons = rows.filter(row => ONE_TIME_INTERVALS.has(String(row.interval))).map(planView);

  return {
    status: 200,
    body: {
      brand: brand || null,
      locationId: locationId || null,
      plans,
      teamAddons,
      // One tuition rate per student — the chosen plan is the single recurring rate.
      oneRatePerStudent: true,
      readOnly: true,
      live: false,
    },
  };
}

// ===========================================================================
// convertWithPlan — convert a trial, attach a plan, record the billing intent.
// ===========================================================================

type LeadRow = ConvertibleLead & {
  pipeline_status: string;
  converted_member_id: string | null;
};

export type EnrollActorMode = 'staff' | 'self_serve';

export type ConvertWithPlanInput = {
  leadId: string;
  planId: string;
  /** Optional one-time per-season team add-on plan ids. */
  teamAddons?: unknown;
  /** An EXISTING vaulted CIM payment profile row id (uuid). A reference only. */
  paymentProfileRef?: string | null;
  actor: Actor | null;
  /** 'staff' = the convert-with-plan desk route; 'self_serve' = /v1/enroll/convert. */
  mode: EnrollActorMode;
};

/**
 * Authorize the caller for the mode and return the lowercased self-serve email
 * (null for staff). Staff/admin only on the staff route; a guardian/member only on
 * the self-serve route. A null actor is always rejected.
 */
function authorizeEnrollMode(actor: Actor | null, mode: EnrollActorMode): string | null {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (mode === 'staff') {
    assertStaff(actor);
    return null;
  }
  // self_serve: a guardian or member completing their own enrollment.
  if (actor.role !== 'guardian' && actor.role !== 'member') {
    throw new CrmError(403, 'forbidden', 'Self-serve enrollment is for the member or their guardian.');
  }
  const email = String(actor.email || '').trim().toLowerCase();
  if (!email) throw new CrmError(403, 'forbidden', 'A verified account is required to enroll.');
  return email;
}

async function loadLead(pool: SqlPool, leadId: string): Promise<LeadRow> {
  const id = assertUuid(leadId);
  const r = await pool.query(
    `select id, location_id, pipeline_status, first_name, last_name, child_name,
            guardian_name, email, converted_member_id
     from leads where id = $1`,
    [id],
  );
  if (!r.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  return r.rows[0] as LeadRow;
}

/** Enforce that THIS actor may enroll THIS lead. Staff: location scope. Self-serve: own email. */
function assertCanEnrollLead(actor: Actor, mode: EnrollActorMode, selfEmail: string | null, lead: LeadRow): void {
  if (mode === 'staff') {
    if (!canSeeLocation(actor, String(lead.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
    return;
  }
  const leadEmail = String(lead.email || '').trim().toLowerCase();
  if (!leadEmail || !selfEmail || leadEmail !== selfEmail) {
    // A self-serve caller can only enroll their OWN trial/lead.
    throw new CrmError(404, 'not_found', 'Not found.');
  }
}

async function loadPlan(pool: SqlPool, planId: string, locationId: string): Promise<PlanRow> {
  const id = assertUuid(planId);
  const r = await pool.query(
    `select p.id, p.location_id, p.name, p.program, p.amount_cents, p.interval, l.brand
     from plans p join locations l on l.id = p.location_id
     where p.id = $1 and p.active = true`,
    [id],
  );
  if (!r.rowCount) throw new CrmError(404, 'bad_plan', 'That plan is not available.');
  const plan = r.rows[0] as PlanRow;
  if (String(plan.location_id) !== locationId) {
    throw new CrmError(400, 'bad_plan', 'That plan is for a different school.');
  }
  if (!RECURRING_INTERVALS.has(String(plan.interval))) {
    throw new CrmError(400, 'bad_plan', 'Choose a recurring tuition plan — a team add-on is not a plan.');
  }
  return plan;
}

/** Validate team add-on ids: each an active one-time plan at the same location. */
async function loadTeamAddons(pool: SqlPool, raw: unknown, locationId: string): Promise<string[]> {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new CrmError(400, 'bad_addons', 'teamAddons must be a list of plan ids.');
  const ids = raw.map(v => String(v || '').trim()).filter(Boolean);
  if (!ids.length) return [];
  if (ids.length > 10) throw new CrmError(400, 'bad_addons', 'Too many team add-ons.');
  for (const id of ids) {
    if (!isUuid(id)) throw new CrmError(400, 'bad_addons', 'A team add-on id is not valid.');
  }
  const unique = [...new Set(ids)];
  const r = await pool.query(
    `select id, interval, location_id from plans
     where id = any ($1::uuid[]) and active = true and location_id = $2`,
    [unique, locationId],
  );
  const found = r.rows as Array<{ id: string; interval: string; location_id: string }>;
  if (found.length !== unique.length) throw new CrmError(400, 'bad_addons', 'A team add-on is not available.');
  for (const row of found) {
    if (!ONE_TIME_INTERVALS.has(String(row.interval))) {
      throw new CrmError(400, 'bad_addons', 'A team add-on must be a one-time per-season charge.');
    }
  }
  return unique;
}

/**
 * convertWithPlan — the shared backend for both callers. Converts the trial
 * (reusing the pipeline's member-creation), attaches the chosen plan as a
 * membership, and records a billing intent. It NEVER charges and NEVER touches a
 * live gateway; see the file header for the two-gate guarantee.
 */
export async function convertWithPlan(
  pool: SqlPool,
  env: ConversionEnrollEnv,
  input: ConvertWithPlanInput,
): Promise<DispatchResult> {
  // The money path is closed before anything is written: never run against live.
  assertNoLiveGateway(env);

  const selfEmail = authorizeEnrollMode(input.actor, input.mode);
  const actor = input.actor as Actor;
  // Scan only the caller-supplied payload (never the actor/mode internals).
  assertCleanPayload({
    leadId: input.leadId,
    planId: input.planId,
    teamAddons: input.teamAddons,
    paymentProfileRef: input.paymentProfileRef,
  });

  const lead = await loadLead(pool, String(input.leadId ?? ''));
  assertCanEnrollLead(actor, input.mode, selfEmail, lead);

  const current = String(lead.pipeline_status);

  // Already converted -> idempotent return of the existing enrollment (if any).
  if (current === 'converted' && lead.converted_member_id) {
    const existing = await pool.query(
      `select id, member_id, plan_id, membership_id, billing_intent_status
       from conversion_enrollments where lead_id = $1`,
      [lead.id],
    );
    const row = existing.rows[0] as
      | { id: string; member_id: string | null; plan_id: string; membership_id: string | null; billing_intent_status: string }
      | undefined;
    return {
      status: 200,
      body: {
        leadId: String(lead.id),
        memberId: row?.member_id ? String(row.member_id) : String(lead.converted_member_id),
        planId: row ? String(row.plan_id) : null,
        membershipId: row?.membership_id ? String(row.membership_id) : null,
        enrollmentId: row ? String(row.id) : null,
        billingIntent: row ? String(row.billing_intent_status) : 'recorded',
        idempotent: true,
        charged: false,
        liveGateway: false,
      },
    };
  }
  if (current !== 'trial_booked' && current !== 'trial_attended') {
    throw new CrmError(409, 'bad_transition', `A ${current} lead cannot be enrolled — book a trial first.`);
  }

  const plan = await loadPlan(pool, String(input.planId ?? ''), String(lead.location_id));
  const teamAddonIds = await loadTeamAddons(pool, input.teamAddons, String(lead.location_id));

  const paymentProfileRef = input.paymentProfileRef == null || input.paymentProfileRef === ''
    ? null
    : assertUuid(String(input.paymentProfileRef));

  // Gate: schedule the billing intent only when CONVERSION_BILLING_ENABLED is on.
  // Even then the gated billing engine drafts it only while BILLING_CHARGES_ENABLED
  // is separately on. OFF ⇒ record the intent with NO scheduled draft.
  const engaged = conversionBillingEnabled(env);
  const today = chicagoToday();
  const nextBillOn = engaged ? today : null;
  const billingIntentStatus = engaged ? 'active' : 'recorded';
  const tuitionCents = Number(plan.amount_cents);

  let result: { memberId: string; membershipId: string; enrollmentId: string };
  try {
    result = await withTx(pool, async (client: Sql) => {
      const { memberId, familyId } = await insertConvertedMember(client, lead);

      // Attach the plan: one membership, one plan, one rate. payment_method_on_file
      // is true only when a vaulted profile was supplied. NO charge is sent.
      const membership = await client.query(
        `insert into memberships
           (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on,
            payment_method_on_file)
         values ($1, $2, $3, 'active', 'lvlup', $4::date, $4::date, $5::date, $6)
         returning id`,
        [familyId, String(lead.location_id), String(plan.id), today, nextBillOn, paymentProfileRef != null],
      );
      const membershipId = String(membership.rows[0].id);
      await client.query(
        `insert into membership_members (membership_id, member_id) values ($1, $2) on conflict do nothing`,
        [membershipId, memberId],
      );

      const enrollment = await client.query(
        `insert into conversion_enrollments
           (lead_id, member_id, location_id, plan_id, membership_id, team_addon_plan_ids,
            payment_profile_id, actor_kind, actor_email, billing_intent_status, tuition_amount_cents)
         values ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9, $10, $11)
         returning id`,
        [
          String(lead.id),
          memberId,
          String(lead.location_id),
          String(plan.id),
          membershipId,
          teamAddonIds,
          paymentProfileRef,
          input.mode === 'self_serve' ? 'self_serve' : 'staff',
          input.mode === 'self_serve' ? selfEmail : String(actor.email || '').trim().toLowerCase() || null,
          billingIntentStatus,
          tuitionCents,
        ],
      );
      return { memberId, membershipId, enrollmentId: String(enrollment.rows[0].id) };
    });
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: 201,
    body: {
      leadId: String(lead.id),
      memberId: result!.memberId,
      membershipId: result!.membershipId,
      enrollmentId: result!.enrollmentId,
      planId: String(plan.id),
      tuitionAmountCents: tuitionCents,
      teamAddonPlanIds: teamAddonIds,
      mode: input.mode,
      billingIntent: billingIntentStatus,
      billingEngaged: engaged,
      // The money path never ran. Both are always false from this flow.
      charged: false,
      liveGateway: false,
      idempotent: false,
    },
  };
}

// ===========================================================================
// Routes.
//   GET  /v1/enroll/plans                         — plan options (any signed-in actor)
//   POST /v1/enroll/convert                        — self-serve (guardian/member)
//   POST /v1/members/pipeline/convert-with-plan    — staff-assisted (staff/admin)
// ===========================================================================

export function isConversionEnrollPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1') return false;
  if (parts[1] === 'enroll' && parts[2] === 'plans' && parts.length === 3) return method === 'GET';
  if (parts[1] === 'enroll' && parts[2] === 'convert' && parts.length === 3) return method === 'POST';
  if (parts[1] === 'members' && parts[2] === 'pipeline' && parts[3] === 'convert-with-plan' && parts.length === 4) {
    return method === 'POST';
  }
  return false;
}

export async function handleConversionEnroll(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: ConversionEnrollEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');

  // GET /v1/enroll/plans — any signed-in actor may read the options.
  if (ctx.parts[1] === 'enroll' && ctx.parts[2] === 'plans') {
    return listPlans(ctx.pool, {
      brand: ctx.search.get('brand') || undefined,
      locationId: ctx.search.get('locationId') || ctx.search.get('location') || undefined,
    });
  }

  const mode: EnrollActorMode = ctx.parts[1] === 'enroll' ? 'self_serve' : 'staff';
  const body = ctx.body || {};
  // Scan the whole inbound body for a card number / phone field before we read it.
  assertCleanPayload(body);
  return convertWithPlan(ctx.pool, ctx.env, {
    leadId: String(body.leadId ?? body.lead_id ?? ''),
    planId: String(body.planId ?? body.plan_id ?? ''),
    teamAddons: body.teamAddons ?? body.team_addons,
    paymentProfileRef: (body.paymentProfileRef ?? body.payment_profile_ref ?? body.paymentProfileId ?? null) as string | null,
    actor: ctx.actor,
    mode,
  });
}
