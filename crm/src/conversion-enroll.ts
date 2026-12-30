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
 * THE PLAN MODEL (reuses the existing plans table — one tuition charge per student).
 * The picker is: program -> frequency/access -> payment term -> [tier if 2x/week]
 * -> optional one-time team add-on. Still exactly ONE tuition charge per student.
 *   - Each `plans` row is a program (Taekwondo / Mini Tigers / Tigers / ADP /
 *     Go Ninja) at a single MONTHLY tuition RATE, for one frequency/access level.
 *   - FREQUENCY / ACCESS (parsed from the plan name):
 *       * 2x/week — the STANDARD/main track. This is the ONLY track that can carry an
 *         ADP / Legacy / Tiger-Leaders tier (the tier changes the single rate; it is
 *         not an extra charge).
 *       * Unlimited — a higher-priced upsell anchor that DELIBERATELY has NO access to
 *         the specialty ADP / Legacy classes. An Unlimited plan can never carry a
 *         specialty tier; convertWithPlan refuses that combination.
 *   - PAYMENT TERM (chosen at enrollment, applies to either frequency):
 *       * monthly — the recurring default (the plan's monthly rate).
 *       * prepaid_12mo — the buyer prepays 12 months up front and saves 15%, so the
 *         intent is ONE large lump = round(12 * monthly * 0.85), NOT a recurring
 *         setup. Still a gated INTENT — never an actual charge.
 *   - PAYMENT METHOD for the prepaid lump leaves a clean seam: today only Authorize.net
 *     ('authnet', card/ACH via the gated CIM path) is accepted; 'klarna' (BNPL, where
 *     the studio gets the full prepaid amount up front and the buyer splits it) is a
 *     recorded future option and is refused for now. Nothing here charges either way.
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
import { assertThreeXAge, isStandardThreeX } from './three-x-age.ts';
import { assertStaff, canSeeLocation, canSeeMoney, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { ensureBillingSchedule } from './billing-schedule.ts';
import { findCardPayload } from './card-guard.ts';
import { prepareCharge, type ChargeEnv } from './charge-gate.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { linkReferral } from './family-referrals.ts';
import { decideIntro, giveIntroCredit, type IntroAsk, type IntroResult } from './intro-credit.ts';
import { insertConvertedMember, leadToMemberName, type ConvertibleLead } from './members-pipeline.ts';
import { merchantAccountFor } from './billing.ts';
import { assertMaySell, inGroups, ON_THE_LIST, TUITION_INTERVALS } from './plan-offers.ts';
import { assertNotUpgradeOnly, isUpgradeOnly, LEGACY_PLAN_SQL, UPGRADE_ONLY_SQL } from './upgrade-only.ts';
import { askTheSchool, isSeparate } from './payer-scope.ts';
import { assertUuid, isUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { isOwnerActor } from './staff-access.ts';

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

/**
 * With live payments on, a family cannot make itself an active member: only staff enroll.
 * A website signup becomes a request that staff approve (enroll-household.ts).
 */
export function assertStaffEnrollsLive(env: ConversionEnrollEnv, staff: boolean): void {
  if (env?.AUTHORIZENET_LIVE === '1' && !staff) {
    throw new CrmError(403, 'live_disabled', 'Ask the front desk to finish your sign-up.');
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
  /** Marked for sale (plan-offers.ts). Those sell at the price shown, with no 12-month deal. */
  offered?: boolean;
  /** Staff see it without asking for old prices. */
  listed?: boolean;
  /** ADP, Tiger Leaders or Legacy: an upgrade, never where somebody starts (upgrade-only.ts). */
  upgrade_only?: boolean;
  legacy?: boolean;
};

/** A recurring tuition interval (a plan a student is billed on). */
const RECURRING_INTERVALS = new Set(TUITION_INTERVALS);
/** A one-time / per-season interval (a team add-on, not recurring tuition). */
const ONE_TIME_INTERVALS = new Set(['prepaid_term']);

/** Payment term chosen at enrollment. */
export type BillingTerm = 'monthly' | 'prepaid_12mo';
const BILLING_TERMS = new Set<BillingTerm>(['monthly', 'prepaid_12mo']);

/** How the prepaid lump would be collected. Only authnet is live; klarna is a seam. */
export type EnrollPaymentMethod = 'authnet' | 'klarna';
const PAYMENT_METHODS = new Set<EnrollPaymentMethod>(['authnet', 'klarna']);

/** The 12-month-prepaid discount: the buyer saves 15% by prepaying a year. */
export const PREPAID_12MO_DISCOUNT_BPS = 1500;

/**
 * The one-time lump for a 12-month prepay = 12 months at the monthly rate, less
 * 15%. Integer cents. This is the intent amount for a prepaid term; it is never
 * charged while gated.
 */
export function prepaidTwelveMonthCents(monthlyCents: number): number {
  return Math.round(monthlyCents * 12 * (1 - PREPAID_12MO_DISCOUNT_BPS / 10000));
}

/** Frequency / access level, parsed from the plan name. Display + eligibility. */
export type PlanFrequency = '2x_week' | 'unlimited';
function frequencyOf(name: string): PlanFrequency | null {
  const n = String(name || '').toLowerCase();
  if (/\bunlimited\b/.test(n)) return 'unlimited';
  if (/\b2\s*x\b|\b2x\b|\btwo[\s-]?times\b|\b2\s*(?:days|classes)\b/.test(n)) return '2x_week';
  return null;
}

/** Unlimited deliberately has no ADP/Legacy access; every other track may carry a tier. */
function specialtyAccess(freq: PlanFrequency | null): boolean {
  return freq !== 'unlimited';
}

/**
 * Best-effort tier label from the plan name. Display only — the tier is already
 * baked into the single rate (amount_cents); it is not a separate charge. A plan
 * with no recognizable tier word is the standard rate for its program.
 */
function tierOf(name: string): string | null {
  const n = String(name || '').toLowerCase();
  if (/\btiger\s*leader/.test(n)) return 'Tiger Leaders';
  if (/\bleadership\b/.test(n)) return 'ADP';
  if (/\blegacy\b/.test(n)) return 'Legacy';
  if (/\badp\b|accelerated/.test(n)) return 'ADP';
  return null;
}

const PROGRAM_LABEL: Record<string, string> = {
  taekwondo: 'Taekwondo',
  mini_tigers: 'Mini Tigers',
  tigers: 'Tigers',
  leadership: 'ADP',
  goninja: 'Go Ninja',
};

/** The 12-month deal is only for old prices billed by the month. The owner's price sheet has no such option. */
export function hasTwelveMonthTerm(plan: { interval: string; offered?: boolean }): boolean {
  return plan.offered !== true && plan.interval !== 'every_6_months';
}

function planView(row: PlanRow) {
  const monthlyCents = Number(row.amount_cents);
  const frequency = frequencyOf(String(row.name));
  const tier = tierOf(String(row.name));
  const tierEligible = specialtyAccess(frequency);
  const twelveMonths = hasTwelveMonthTerm(row);
  return {
    planId: String(row.id),
    locationId: String(row.location_id),
    name: String(row.name),
    program: String(row.program),
    programLabel: PROGRAM_LABEL[String(row.program)] || String(row.program),
    frequency,
    // Can this plan carry an ADP/Legacy/Tiger-Leaders tier? Only the 2x/week track.
    tierEligible,
    tier,
    // The single monthly rate (amountCents kept as an alias for existing readers).
    monthlyCents,
    amountCents: monthlyCents,
    // The 12-month-prepaid lump (−15%) and what it saves, so the picker can show both.
    prepaid12moCents: twelveMonths ? prepaidTwelveMonthCents(monthlyCents) : null,
    prepaid12moSavingsCents: twelveMonths ? monthlyCents * 12 - prepaidTwelveMonthCents(monthlyCents) : null,
    offered: row.offered === true,
    interval: String(row.interval),
    brand: row.brand ? String(row.brand) : null,
    // Only the list for Change membership has these. Legacy: only an owner types its price.
    ...(isUpgradeOnly(row) ? { upgradeOnly: true, legacy: row.legacy === true || /\blegacy\b/i.test(String(row.name)) } : {}),
  };
}

/** The plans (alias `p`) a visitor to the website may see and pick. */
export const PUBLIC_PLAN = `p.active and p.public_sale and not p.grandfathered and p.amount_cents > 0 and not ${UPGRADE_ONLY_SQL}`;

/**
 * listPlans — the plan options a converting trial can choose. Returns the
 * program+tier tuition plans (one rate each) and the one-time per-season team
 * add-ons, scoped to a brand and/or a location. READ-ONLY, no flag.
 */
export async function listPlans(
  pool: SqlPool,
  opts: { brand?: string; locationId?: string; publicOnly?: boolean; actor?: Actor; oldPrices?: boolean; /** The list is for Change membership, which is how a student is upgraded. */ forChange?: boolean },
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
    `select p.id, p.location_id, p.name, p.program, p.amount_cents, p.interval, l.brand, p.offered, ${ON_THE_LIST} as listed,
            ${UPGRADE_ONLY_SQL} as upgrade_only, ${LEGACY_PLAN_SQL} as legacy
     from plans p
     join locations l on l.id = p.location_id
     where p.active = true
       and ($1::text is null or l.brand::text = $1::text)
       and ($2::text is null or p.location_id = $2::text)${opts.publicOnly ? ` and ${PUBLIC_PLAN}` : ''}
     order by l.brand, p.program, p.amount_cents, p.name`,
    [brand || null, locationId || null],
  );
  // Nobody signs up for ADP, Tiger Leaders or Legacy. Only the list for Change membership, which staff ask for, has them.
  const withUpgrades = opts.forChange === true && !opts.publicOnly;
  const rows = (r.rows as PlanRow[]).filter(row => withUpgrades || !isUpgradeOnly(row));
  const tuition = rows.filter(row => RECURRING_INTERVALS.has(String(row.interval)));
  const listed = tuition.filter(row => opts.publicOnly || row.listed !== false);
  const plans = inGroups(listed.map(planView));
  // Old prices are for a special case, and only for a login that sees money at that school.
  const { actor } = opts;
  const old = opts.publicOnly || !actor ? [] : inGroups(tuition.filter(row =>
    !listed.includes(row) && canSeeMoney(actor, row.location_id) && canSeeLocation(actor, row.location_id)).map(planView));
  const canSeeOld = old.length > 0;
  const teamAddons = rows.filter(row => ONE_TIME_INTERVALS.has(String(row.interval))).map(planView);

  return {
    status: 200,
    body: {
      brand: brand || null,
      locationId: locationId || null,
      plans,
      canSeeOld,
      ...(canSeeOld && opts.oldPrices ? { oldPlans: old } : {}),
      teamAddons,
      // The payment-term choice. A plan with no prepaid12moCents has only the way it bills.
      terms: [
        { term: 'monthly', label: 'Monthly', discountPct: 0 },
        ...(plans.some(plan => plan.prepaid12moCents != null)
          ? [{ term: 'prepaid_12mo', label: '12-month prepaid', discountPct: PREPAID_12MO_DISCOUNT_BPS / 100 }] : []),
      ],
      // How the (prepaid) lump could be collected. Only authnet is live today.
      paymentMethods: [
        { method: 'authnet', label: 'Card / ACH', available: true },
        { method: 'klarna', label: 'Klarna (pay over time)', available: false, note: 'Planned for 12-month prepaid; not enabled yet.' },
      ],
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
  /** Payment term: 'monthly' (default) or 'prepaid_12mo' (12 months up front, −15%). */
  term?: string;
  /** How a prepaid lump would be collected. 'authnet' (default) is live; 'klarna' is a seam. */
  paymentMethod?: string;
  /** Optional one-time per-season team add-on plan ids. */
  teamAddons?: unknown;
  /** An EXISTING vaulted CIM payment profile row id (uuid). A reference only. */
  paymentProfileRef?: string | null;
  /** Staff only: was the intro class today? 'no', or the day. A family's answer is not read. */
  introOn?: string | null;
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
            guardian_name, guardian_first_name, guardian_last_name, email, phone, converted_member_id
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

async function loadPlan(pool: SqlPool, planId: string, locationId: string, actor: Actor, publicOnly: boolean): Promise<PlanRow> {
  const id = assertUuid(planId);
  const r = await pool.query(
    `select p.id, p.location_id, p.name, p.program, p.amount_cents, p.interval, l.brand, p.offered, ${ON_THE_LIST} as listed,
            ${UPGRADE_ONLY_SQL} as upgrade_only
     from plans p join locations l on l.id = p.location_id
     where p.id = $1 and p.active = true${publicOnly ? ` and ${PUBLIC_PLAN}` : ''}`,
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
  // An upgraded program is never where somebody starts, whoever asks.
  assertNotUpgradeOnly(plan, actor);
  if (!publicOnly) assertMaySell(actor, plan, locationId);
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

/** A saved card may only be attached to its own family, at the school's own card account. */
export async function assertFamilyProfile(db: Sql, profileId: string, familyId: string, locationId: string): Promise<void> {
  const found = await db.query(
    `select 1 from payment_profiles where id = $1 and family_id = $2 and location_id = any ($3::text[]) and link_status is distinct from 'removed'`,
    [profileId, familyId, [locationId, merchantAccountFor(locationId).merchantLocationId]],
  );
  if (!found.rowCount) throw new CrmError(400, 'bad_payment_profile', 'That saved card does not belong to this family.');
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
  const selfEmail = authorizeEnrollMode(input.actor, input.mode);
  assertStaffEnrollsLive(env, input.mode === 'staff');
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

  const plan = await loadPlan(pool, String(input.planId ?? ''), String(lead.location_id), actor, input.mode === 'self_serve');
  // The lead's birth date, or the age on the lead when there is no date. Neither: nobody can say the student is 8.
  if (await isStandardThreeX(pool, String(plan.id))) {
    const born = (await pool.query(`/* three-x-age */ select to_jsonb(l)->>'birth_date' as birth_date, to_jsonb(l)->>'child_age' as child_age from leads l where l.id = $1`, [String(lead.id)])).rows[0] || {};
    await assertThreeXAge(pool, {
      planId: String(plan.id), students: [{ name: leadToMemberName(lead).first, birthDate: born.birth_date || null, age: born.child_age || null }],
      audience: input.mode === 'staff' ? 'staff' : 'family', noBirth: 'refuse',
    });
  }
  const teamAddonIds = await loadTeamAddons(pool, input.teamAddons, String(lead.location_id));

  const paymentProfileRef = input.paymentProfileRef == null || input.paymentProfileRef === ''
    ? null
    : assertUuid(String(input.paymentProfileRef));

  // Frequency / access + tier. Unlimited deliberately has NO specialty (ADP/Legacy/
  // Tiger-Leaders) access, so an Unlimited plan can never carry a tier.
  const frequency = frequencyOf(String(plan.name));
  const tier = tierOf(String(plan.name));
  if (frequency === 'unlimited' && tier) {
    throw new CrmError(400, 'bad_plan', 'Unlimited has no ADP / Legacy access — pick the 2x/week track for a tier.');
  }

  // Payment term + method.
  const term = (String(input.term || 'monthly').trim() as BillingTerm);
  if (!BILLING_TERMS.has(term)) throw new CrmError(400, 'bad_term', 'term must be monthly or prepaid_12mo.');
  if (term === 'prepaid_12mo' && !hasTwelveMonthTerm(plan)) {
    throw new CrmError(400, 'bad_term', 'This membership has no 12-month price. Pick one of the ways to pay on the list.');
  }
  const paymentMethod = (String(input.paymentMethod || 'authnet').trim() as EnrollPaymentMethod);
  if (!PAYMENT_METHODS.has(paymentMethod)) {
    throw new CrmError(400, 'bad_payment_method', 'paymentMethod must be authnet or klarna.');
  }
  // Klarna (BNPL for the 12-month prepaid) is a recorded future option, not live yet.
  // The seam is here; only Authorize.net (card/ACH via the gated CIM path) is accepted.
  if (paymentMethod === 'klarna') {
    throw new CrmError(400, 'payment_method_unavailable', 'Klarna is not enabled yet; use card/ACH (authnet).');
  }

  // Gate: schedule the billing intent only when CONVERSION_BILLING_ENABLED is on.
  // Even then the gated billing engine drafts it only while BILLING_CHARGES_ENABLED
  // is separately on. OFF ⇒ record the intent with NO scheduled draft.
  const engaged = conversionBillingEnabled(env);
  const today = chicagoToday();
  const monthlyCents = Number(plan.amount_cents);
  // Monthly recurs (first draft scheduled when engaged); prepaid is ONE lump, never
  // a recurring draft — so a prepaid membership gets no next_bill_on either way.
  const isPrepaid = term === 'prepaid_12mo';
  const billingAmountCents = isPrepaid ? prepaidTwelveMonthCents(monthlyCents) : monthlyCents;
  const prepaidDiscountBps = isPrepaid ? PREPAID_12MO_DISCOUNT_BPS : null;
  const nextBillOn = engaged && !isPrepaid ? today : null;
  const billingIntentStatus = engaged ? 'active' : 'recorded';
  const tuitionCents = monthlyCents;

  let result: { memberId: string; membershipId: string; enrollmentId: string; intro: IntroResult };
  try {
    result = await withTx(pool, async (client: Sql) => {
      const { memberId, familyId, enrolledAt } = await insertConvertedMember(client, lead);
      if (enrolledAt) throw new CrmError(409, 'already_member', `This student already has a membership at ${enrolledAt}.`);
      if (input.mode === 'self_serve' && await isSeparate(client, familyId)) throw askTheSchool();
      const ask: IntroAsk = {
        locationId: String(lead.location_id), planName: String(plan.name), program: String(plan.program || ''), amountCents: billingAmountCents, memberId, familyId, guardianEmail: String(lead.email || ''),
        child: { ...leadToMemberName(lead), birthDate: null }, leadId: String(lead.id), requestId: null, attended: current === 'trial_attended',
        answer: input.mode === 'staff' ? input.introOn || null : null, who: input.mode === 'staff' ? 'staff' : 'parent', now: new Date(), onlyStudent: true,
      };
      const intro = await decideIntro(client, ask);
      if (paymentProfileRef) await assertFamilyProfile(client, paymentProfileRef, familyId, String(lead.location_id));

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
      // The first month is due today. If the family pays it at the desk, the daily run counts that payment.
      if (!isPrepaid) await ensureBillingSchedule(client, { membershipId, amountCents: billingAmountCents, cadence: String(plan.interval), firstBillOn: today });
      const given = await giveIntroCredit(client, intro, ask, { memberId, familyId, membershipId, firstPaymentOn: today, hasSchedule: !isPrepaid, by: String(actor.email || '') });

      await linkReferral(client, { familyId, memberId, locationId: String(lead.location_id), leadIds: [String(lead.id)], email: String(lead.email || ''), phone: String(lead.phone || ''), by: String(actor.email || ''), byOwner: isOwnerActor(actor) });

      const enrollment = await client.query(
        `insert into conversion_enrollments
           (lead_id, member_id, location_id, plan_id, membership_id, team_addon_plan_ids,
            payment_profile_id, actor_kind, actor_email, billing_intent_status, tuition_amount_cents,
            membership_frequency, tier, billing_term, payment_method, billing_amount_cents, prepaid_discount_bps)
         values ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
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
          frequency,
          tier,
          term,
          paymentMethod,
          billingAmountCents,
          prepaidDiscountBps,
        ],
      );
      return { memberId, membershipId, enrollmentId: String(enrollment.rows[0].id), intro: given };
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
      program: String(plan.program),
      frequency,
      tier,
      term,
      paymentMethod,
      monthlyRateCents: monthlyCents,
      // What the intent would bill: the monthly rate, or the prepaid lump (−15%).
      billingAmountCents,
      ...result!.intro,
      prepaidDiscountBps,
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

  // GET /v1/enroll/plans — staff see what is for sale. A family sees what the website shows.
  if (ctx.parts[1] === 'enroll' && ctx.parts[2] === 'plans') {
    return listPlans(ctx.pool, {
      brand: ctx.search.get('brand') || undefined,
      locationId: ctx.search.get('locationId') || ctx.search.get('location') || undefined,
      publicOnly: ctx.actor.role !== 'staff' && ctx.actor.role !== 'admin',
      actor: ctx.actor,
      oldPrices: ctx.search.get('old') === '1',
      forChange: ctx.search.get('for') === 'change',
    });
  }

  const mode: EnrollActorMode = ctx.parts[1] === 'enroll' ? 'self_serve' : 'staff';
  const body = ctx.body || {};
  // Scan the whole inbound body for a card number / phone field before we read it.
  assertCleanPayload(body);
  return convertWithPlan(ctx.pool, ctx.env, {
    leadId: String(body.leadId ?? body.lead_id ?? ''),
    planId: String(body.planId ?? body.plan_id ?? ''),
    term: body.term == null ? undefined : String(body.term),
    paymentMethod: (body.paymentMethod ?? body.payment_method) == null ? undefined : String(body.paymentMethod ?? body.payment_method),
    teamAddons: body.teamAddons ?? body.team_addons,
    paymentProfileRef: (body.paymentProfileRef ?? body.payment_profile_ref ?? body.paymentProfileId ?? null) as string | null,
    introOn: body.introOn == null ? null : String(body.introOn),
    actor: ctx.actor,
    mode,
  });
}
