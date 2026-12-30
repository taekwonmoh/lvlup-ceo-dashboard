/**
 * Family multi-member enrollment + link-to-existing-household (family-enroll).
 *
 * THE OWNER'S PAIN POINT (from GymDesk): linked family members have to SWITCH
 * PROFILES to enroll/book each one. The CRM already LINKS families (families +
 * guardian_families + members.family_id, migration 001). What was missing is a
 * smooth MULTI-MEMBER enrollment: one parent enrolls SEVERAL kids in one pass,
 * each with their own plan, with sibling rates applied across the set and ONE
 * payer for the family — no profile switching. And the ability to ADD A NEW KID
 * to an EXISTING family/household (shared payer/card, sibling rate automatic).
 *
 * This builds ON the existing pieces; it does NOT fork them:
 *   - the FAMILY / GUARDIAN model (household.ts / parent-identity.ts / forms.ts),
 *   - the per-member PLAN -> membership -> billing-intent path (conversion-enroll.ts),
 *   - the shared charge gate (charge-gate.ts) and the no-card guard (card-guard.ts).
 * Member + family creation MIRRORS forms.ts's signup path (create a guardian,
 * create a family, create each member). The plan model is the SAME `plans` table
 * the conversion picker reads: one row = a program at one monthly rate; exactly
 * one tuition charge per student.
 *
 * GATING — identical to conversion-enroll, so it is IMPOSSIBLE to charge a card:
 *   - `CONVERSION_BILLING_ENABLED` (reused; default '0') gates whether the billing
 *     INTENT is scheduled. OFF ⇒ the family + members + chosen plans + a billing
 *     intent are RECORDED and the members are created/activated, but each
 *     membership carries NO scheduled draft (next_bill_on stays null) and the
 *     intent stays 'recorded'. ON ⇒ the intent is 'active' and each monthly
 *     membership gets a first draft date — which the gated billing engine would
 *     draft ONLY while BILLING_CHARGES_ENABLED is separately on. Two gates sit
 *     between an enrollment and a charge. There is NO new charge flag.
 *   - This file NEVER imports or calls submitCharge / attemptCharge /
 *     createCimProfile. It sets up the family's recurring billing the way the rest
 *     of the system does — by writing the membership + a payment-profile REFERENCE
 *     — and it refuses outright to run against a LIVE gateway. The shared
 *     Authorize.net charge gate (charge-gate.ts) stays the only money path and is
 *     closed by default (`chargeGateBlocked`, reused from conversion-enroll).
 *   - `paymentProfileRef` references an EXISTING vaulted CIM payment profile row by
 *     id (uuid) — ONE payer for the whole family. No card number is ever accepted
 *     here (defensive `findCardPayload` guard on the whole payload).
 *
 * SCOPE: a guardian/member may only enroll into THEIR OWN family (an existing
 * familyId must be one of the actor's; a new family is created under the signed-in
 * guardian). Staff/admin may enroll for any family (staff-assisted), location
 * scoped by each chosen plan's school.
 *
 * SIBLING RATES: children are ranked within the household — members already in the
 * family occupy the earliest ranks, then the new cart order. The 1st child pays
 * the list monthly rate; the 2nd child and later carry a sibling discount off that
 * rate. The default percentages mirror the household-discounts defaults (2nd child
 * 10%, 3rd+ 20%); the Go Ninja per-program rules in lib/household-discounts.js
 * stay the richer per-program/location variant and are not forked here. Still one
 * tuition charge per student; the sibling discount changes the single rate.
 */
import { assertThreeXAge } from './three-x-age.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { ensureBillingSchedule } from './billing-schedule.ts';
import { findCardPayload } from './card-guard.ts';
import {
  assertFamilyProfile,
  assertStaffEnrollsLive,
  chargeGateBlocked,
  conversionBillingEnabled,
  hasTwelveMonthTerm,
  prepaidTwelveMonthCents,
  PREPAID_12MO_DISCOUNT_BPS,
  type BillingTerm,
  type ConversionEnrollEnv,
  type EnrollPaymentMethod,
} from './conversion-enroll.ts';
import { chicagoToday } from './dates.ts';
import { matchHousehold, saveStudent } from './enroll-household.ts';
import { CrmError } from './errors.ts';
import { isReferralSchool, linkReferral } from './family-referrals.ts';
import { decideIntro, giveIntroCredit, type IntroAsk, type IntroResult } from './intro-credit.ts';
import { assertNoPhoneText, joinName } from './names.ts';
import { assertMaySell, ON_THE_LIST, TUITION_INTERVALS } from './plan-offers.ts';
import { assertNotUpgradeOnly, UPGRADE_ONLY_SQL } from './upgrade-only.ts';
import { askTheSchool, isSeparate } from './payer-scope.ts';
import { assertUuid, isUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { isOwnerActor } from './staff-access.ts';

// ===========================================================================
// Env + gating. Reuses conversion-enroll's env (CONVERSION_BILLING_ENABLED +
// the charge-gate env). NO new charge flag.
// ===========================================================================

export type FamilyEnrollEnv = ConversionEnrollEnv;

type DispatchResult = { status: number; body: unknown };

/** A recurring tuition interval (a plan a student is billed on). */
const RECURRING_INTERVALS = new Set(TUITION_INTERVALS);
/** A one-time / per-season interval (a team add-on, not recurring tuition). */
const ONE_TIME_INTERVALS = new Set(['prepaid_term']);

const BILLING_TERMS = new Set<BillingTerm>(['monthly', 'prepaid_12mo']);
const PAYMENT_METHODS = new Set<EnrollPaymentMethod>(['authnet', 'klarna']);

/** Sibling discount in basis points: 2nd child 10%, 3rd+ 20% (household defaults). */
export const SIBLING_SECOND_BPS = 1000;
export const SIBLING_THIRD_PLUS_BPS = 2000;

/** Up to 10 children in one enrollment pass — a sane cap, not a business rule. */
const MAX_MEMBERS = 10;

/**
 * The sibling discount (cents) off a child's monthly tuition for its household
 * rank. Rank 1 pays list; rank 2 gets the 2nd-child rate; rank 3 and later get the
 * 3rd+ rate. Capped at the tuition so it can never go negative.
 */
export function siblingDiscountCents(rank: number, monthlyCents: number): number {
  if (monthlyCents <= 0) return 0;
  return Math.min(monthlyCents, Math.round((monthlyCents * siblingDiscountBps(rank)) / 10000));
}

function siblingDiscountBps(rank: number): number {
  return rank <= 1 ? 0 : rank === 2 ? SIBLING_SECOND_BPS : SIBLING_THIRD_PLUS_BPS;
}

// ===========================================================================
// Defensive guards (mirror conversion-enroll / forms).
// ===========================================================================

/** Reject a card number or a phone field anywhere in the payload. */
function assertCleanPayload(body: unknown): void {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    for (const key of Object.keys(body as Record<string, unknown>)) {
      if (/phone|sms|^tel$/i.test(key)) {
        throw new CrmError(400, 'phone_not_accepted', 'This endpoint does not collect phone numbers.');
      }
    }
  }
}

// ===========================================================================
// Inputs.
// ===========================================================================

export type PersonInput = {
  firstName: string;
  lastName?: string | null;
  birthDate?: string | null;
};

export type FamilyMemberInput = {
  person: PersonInput;
  planId: string;
  teamAddons?: unknown;
  /** Payment term for this child: 'monthly' (default) or 'prepaid_12mo'. */
  term?: string;
  paymentMethod?: string;
  /** Staff only: was the intro class today? 'no', or the day. A family's answer is not read. */
  introOn?: string | null;
};

export type NewFamilyInput = {
  displayName?: string | null;
  guardianFirstName?: string | null;
  guardianLastName?: string | null;
  /** Payer email. Defaults to the signed-in guardian's email for self-serve. */
  email?: string | null;
};

export type FamilyPaymentInput = {
  /** An EXISTING vaulted CIM payment profile row id (uuid) — one payer, reference only. */
  paymentProfileRef?: string | null;
  /** Family-wide default term / method; a member may override `term`. */
  term?: string;
  paymentMethod?: string;
};

export type EnrollFamilyInput = {
  actor: Actor | null;
  /** Link to an EXISTING household. Self-serve: must be one of the actor's families. */
  familyId?: string | null;
  /** Create a NEW household (ignored when familyId is given). */
  newFamily?: NewFamilyInput | null;
  members: FamilyMemberInput[];
  payment?: FamilyPaymentInput | null;
};

type ActorKind = 'staff' | 'self_serve';

type PlanRow = {
  id: string;
  location_id: string;
  name: string;
  program: string;
  amount_cents: number | string;
  interval: string;
  offered?: boolean;
  listed?: boolean;
};

// ===========================================================================
// Authorization.
// ===========================================================================

/** Staff/admin -> 'staff'; guardian/member -> 'self_serve'; anyone else refused. */
function actorKind(actor: Actor | null): ActorKind {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (actor.role === 'admin' || actor.role === 'staff') {
    assertStaff(actor);
    return 'staff';
  }
  if (actor.role === 'guardian' || actor.role === 'member') return 'self_serve';
  throw new CrmError(403, 'forbidden', 'Enrollment is for staff or the family.');
}

/**
 * Enforce that THIS actor may enroll into THIS existing family. Staff/admin may
 * enroll into any family (plan-location scoped per member elsewhere); a
 * guardian/member may only enroll into one of their own families. A not-owned
 * family reads as not found, never as forbidden.
 */
function assertCanUseFamily(actor: Actor, kind: ActorKind, familyId: string): void {
  if (kind === 'staff') return;
  if (!actor.familyIds.includes(familyId)) throw new CrmError(404, 'not_found', 'Not found.');
}

// ===========================================================================
// Validation / loaders.
// ===========================================================================

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function cleanPerson(raw: unknown): { first: string; last: string; birthDate: string | null } {
  if (!raw || typeof raw !== 'object') throw new CrmError(400, 'bad_member', 'Each member needs a person.');
  const p = raw as Record<string, unknown>;
  const first = String(p.firstName ?? p.first_name ?? '').trim();
  const last = String(p.lastName ?? p.last_name ?? '').trim();
  if (!first) throw new CrmError(400, 'bad_member', 'Each member needs a first name.');
  assertNoPhoneText([first, last].join(' '));
  const birthRaw = p.birthDate ?? p.birth_date;
  const birthDate = birthRaw == null || birthRaw === '' ? null : String(birthRaw);
  if (birthDate && !DATE_RE.test(birthDate)) throw new CrmError(400, 'bad_member', 'Use a YYYY-MM-DD birth date.');
  return { first, last: last || first, birthDate };
}

async function loadPlan(pool: SqlPool, planId: string, actor: Actor): Promise<PlanRow> {
  const id = assertUuid(planId);
  const r = await pool.query(
    `select p.id, p.location_id, p.name, p.program, p.amount_cents, p.interval, p.offered, ${ON_THE_LIST} as listed,
            ${UPGRADE_ONLY_SQL} as upgrade_only
     from plans p where p.id = $1 and p.active = true`,
    [id],
  );
  if (!r.rowCount) throw new CrmError(404, 'bad_plan', 'That plan is not available.');
  const plan = r.rows[0] as PlanRow;
  if (!RECURRING_INTERVALS.has(String(plan.interval))) {
    throw new CrmError(400, 'bad_plan', 'Choose a recurring tuition plan — a team add-on is not a plan.');
  }
  // An upgraded program is never where somebody starts.
  assertNotUpgradeOnly(plan, actor);
  assertMaySell(actor, plan, String(plan.location_id));
  return plan;
}

/** Validate team add-on ids: each an active one-time plan at the member's school. */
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

function cleanTerm(raw: unknown, fallback: BillingTerm): BillingTerm {
  if (raw == null || raw === '') return fallback;
  const term = String(raw).trim() as BillingTerm;
  if (!BILLING_TERMS.has(term)) throw new CrmError(400, 'bad_term', 'term must be monthly or prepaid_12mo.');
  return term;
}

function cleanPaymentMethod(raw: unknown): EnrollPaymentMethod {
  const method = (raw == null || raw === '' ? 'authnet' : String(raw).trim()) as EnrollPaymentMethod;
  if (!PAYMENT_METHODS.has(method)) throw new CrmError(400, 'bad_payment_method', 'paymentMethod must be authnet or klarna.');
  if (method === 'klarna') {
    throw new CrmError(400, 'payment_method_unavailable', 'Klarna is not enabled yet; use card/ACH (authnet).');
  }
  return method;
}

// ===========================================================================
// enrollFamily — the shared orchestrator.
// ===========================================================================

type PreparedMember = {
  person: { first: string; last: string; birthDate: string | null };
  plan: PlanRow;
  teamAddonIds: string[];
  term: BillingTerm;
  rank: number;
  monthlyCents: number;
  siblingDiscountCents: number;
  billingAmountCents: number;
  prepaidDiscountBps: number | null;
  introOn: string | null;
};

export async function enrollFamily(
  pool: SqlPool,
  env: FamilyEnrollEnv,
  input: EnrollFamilyInput,
): Promise<DispatchResult> {
  const kind = actorKind(input.actor);
  assertStaffEnrollsLive(env, kind === 'staff');
  const actor = input.actor as Actor;

  // Scan the whole caller payload (never the actor internals) for a card / phone.
  assertCleanPayload({ familyId: input.familyId, newFamily: input.newFamily, members: input.members, payment: input.payment });

  const members = Array.isArray(input.members) ? input.members : [];
  if (!members.length) throw new CrmError(400, 'bad_members', 'Enroll at least one member.');
  if (members.length > MAX_MEMBERS) throw new CrmError(400, 'bad_members', 'Too many members in one pass.');

  const payment = input.payment || {};
  const familyDefaultTerm = cleanTerm(payment.term, 'monthly');
  // A family-level method applies to the whole pass (one payer); klarna is refused.
  const paymentMethod = cleanPaymentMethod(payment.paymentMethod);
  const paymentProfileRef = payment.paymentProfileRef == null || payment.paymentProfileRef === ''
    ? null
    : assertUuid(String(payment.paymentProfileRef));

  // --- Resolve the family: link to an existing one, or create a new household. ---
  const linkFamilyId = input.familyId == null || input.familyId === '' ? null : assertUuid(String(input.familyId));
  const familyMode: 'new' | 'existing' = linkFamilyId ? 'existing' : 'new';
  let startRank = 1;

  if (linkFamilyId) {
    assertCanUseFamily(actor, kind, linkFamilyId);
    // Two payers: nobody online can say who pays for one more membership.
    if (kind !== 'staff' && await isSeparate(pool, linkFamilyId)) throw askTheSchool();
    const famCheck = await pool.query(`select id from families where id = $1`, [linkFamilyId]);
    if (!famCheck.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    if (kind === 'staff') {
      // A family with students only at other schools reads as not found.
      const schools = (await pool.query(`select distinct location_id from members where family_id = $1`, [linkFamilyId])).rows;
      if (schools.length && !schools.some(row => canSeeLocation(actor, String(row.location_id)))) throw new CrmError(404, 'not_found', 'Not found.');
    }
    // Existing members occupy the earliest sibling ranks.
    const countRes = await pool.query(`select count(*)::int as n from members where family_id = $1`, [linkFamilyId]);
    startRank = Number(countRes.rows[0]?.n || 0) + 1;
  }

  // --- Guardian email for a new household (one payer for the family). ---
  const newFamily = input.newFamily || {};
  let payerEmail = '';
  if (familyMode === 'new') {
    if (kind === 'self_serve') {
      payerEmail = String(actor.email || '').trim().toLowerCase();
      if (!payerEmail.includes('@')) throw new CrmError(403, 'forbidden', 'A verified account is required to enroll.');
    } else {
      payerEmail = String(newFamily.email || '').trim().toLowerCase();
      if (!payerEmail.includes('@')) throw new CrmError(400, 'bad_family', 'A payer email is required for a new family.');
    }
    assertNoPhoneText(payerEmail);
  }

  // --- Prepare every member: clean the person, load the plan, scope staff, rate. ---
  const prepared: PreparedMember[] = [];
  for (let i = 0; i < members.length; i++) {
    const item = members[i] || ({} as FamilyMemberInput);
    const person = cleanPerson(item.person);
    const plan = await loadPlan(pool, String(item.planId ?? ''), actor);
    await assertThreeXAge(pool, { planId: String(plan.id), students: [{ name: person.first, birthDate: person.birthDate }], audience: kind === 'staff' ? 'staff' : 'family', noBirth: 'refuse' });
    if (kind === 'staff' && !canSeeLocation(actor, String(plan.location_id))) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    const teamAddonIds = await loadTeamAddons(pool, item.teamAddons, String(plan.location_id));
    const term = cleanTerm(item.term, familyDefaultTerm);
    if (term === 'prepaid_12mo' && !hasTwelveMonthTerm(plan)) {
      throw new CrmError(400, 'bad_term', 'This membership has no 12-month price. Pick one of the ways to pay on the list.');
    }
    cleanPaymentMethod(item.paymentMethod ?? paymentMethod);

    const rank = startRank + i;
    const monthlyCents = Number(plan.amount_cents);
    const discount = siblingDiscountCents(rank, monthlyCents);
    const effectiveMonthly = monthlyCents - discount;
    const isPrepaid = term === 'prepaid_12mo';
    const billingAmountCents = isPrepaid ? prepaidTwelveMonthCents(effectiveMonthly) : effectiveMonthly;
    prepared.push({
      person,
      plan,
      teamAddonIds,
      term,
      rank,
      monthlyCents,
      siblingDiscountCents: discount,
      billingAmountCents,
      prepaidDiscountBps: isPrepaid ? PREPAID_12MO_DISCOUNT_BPS : null,
      introOn: kind === 'staff' && item.introOn ? String(item.introOn) : null,
    });
  }

  // --- Gate: schedule the intent only when CONVERSION_BILLING_ENABLED is on. ---
  const engaged = conversionBillingEnabled(env);
  const billingIntentStatus = engaged ? 'active' : 'recorded';
  const today = chicagoToday();

  const subtotalCents = prepared.reduce((sum, m) => sum + m.monthlyCents, 0);
  const siblingTotalCents = prepared.reduce((sum, m) => sum + m.siblingDiscountCents, 0);
  const totalCents = prepared.reduce((sum, m) => sum + m.billingAmountCents, 0);

  let result: {
    familyId: string;
    enrollmentId: string;
    members: Array<{
      memberId: string;
      membershipId: string;
      planId: string;
      locationId: string;
      rank: number;
      tuitionAmountCents: number;
      siblingDiscountCents: number;
      billingAmountCents: number;
      term: BillingTerm;
      prepaidDiscountBps: number | null;
      teamAddonPlanIds: string[];
    } & IntroResult>;
  };

  try {
    result = await withTx(pool, async (client: Sql) => {
      // Family: link to the existing one, or create a new household + payer guardian.
      let familyId = linkFamilyId as string | null;
      if (familyMode === 'new') {
        const first = String(newFamily.guardianFirstName || prepared[0].person.first).trim();
        const last = String(newFamily.guardianLastName || prepared[0].person.last).trim();
        const household = await matchHousehold(client, { first, last, email: payerEmail, phone: '' }, joinName(prepared[0].person.first, prepared[0].person.last));
        // The sibling prices above were worked out for a new family, so stop rather than price it wrong.
        if (household.existing) throw new CrmError(409, 'family_exists', 'This parent already has a family on file. Add the student to that family.');
        familyId = household.familyId;
      }
      if (paymentProfileRef) {
        for (const school of new Set(prepared.map(m => String(m.plan.location_id)))) await assertFamilyProfile(client, paymentProfileRef, familyId as string, school);
      }

      const outMembers: typeof result.members = [];
      for (const m of prepared) {
        const { memberId, enrolledAt } = await saveStudent(client, familyId as string, String(m.plan.location_id), m.person);
        if (enrolledAt) throw new CrmError(409, 'already_member', `${m.person.first} already has a membership at ${enrolledAt}.`);
        const ask: IntroAsk = {
          locationId: String(m.plan.location_id), planName: String(m.plan.name), program: String(m.plan.program || ''), amountCents: m.billingAmountCents, memberId, familyId: familyId as string, guardianEmail: payerEmail,
          child: m.person, leadId: null, requestId: null, answer: m.introOn, who: kind === 'staff' ? 'staff' : 'parent', now: new Date(),
        };
        const intro = await decideIntro(client, ask);

        // Attach the plan: one membership, one plan, one (sibling-adjusted) rate.
        // payment_method_on_file is true only when the family has a vaulted profile.
        // A monthly term gets a first draft only when engaged; prepaid never recurs.
        const nextBillOn = engaged && m.term !== 'prepaid_12mo' ? today : null;
        const membership = await client.query(
          `insert into memberships
             (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on,
              payment_method_on_file, discount_bps)
           values ($1, $2, $3, 'active', 'lvlup', $4::date, $4::date, $5::date, $6, $7)
           returning id`,
          [familyId, String(m.plan.location_id), String(m.plan.id), today, nextBillOn, paymentProfileRef != null, siblingDiscountBps(m.rank)],
        );
        const membershipId = String(membership.rows[0].id);
        await client.query(
          `insert into membership_members (membership_id, member_id) values ($1, $2) on conflict do nothing`,
          [membershipId, memberId],
        );
        // The agreed price, with the sibling discount. The first month is due today.
        if (m.term !== 'prepaid_12mo') {
          await ensureBillingSchedule(client, { membershipId, amountCents: m.billingAmountCents, cadence: String(m.plan.interval), firstBillOn: today });
        }
        const given = await giveIntroCredit(client, intro, ask, {
          memberId, familyId: familyId as string, membershipId, firstPaymentOn: today, hasSchedule: m.term !== 'prepaid_12mo', by: String(actor.email || ''),
        });

        outMembers.push({
          memberId,
          membershipId,
          planId: String(m.plan.id),
          locationId: String(m.plan.location_id),
          rank: m.rank,
          tuitionAmountCents: m.monthlyCents,
          siblingDiscountCents: m.siblingDiscountCents,
          billingAmountCents: m.billingAmountCents,
          term: m.term,
          prepaidDiscountBps: m.prepaidDiscountBps,
          teamAddonPlanIds: m.teamAddonIds,
          ...given,
        });
      }

      const first = outMembers.find(row => isReferralSchool(row.locationId));
      if (first) await linkReferral(client, { familyId: familyId as string, memberId: first.memberId, locationId: first.locationId, email: payerEmail, by: String(actor.email || ''), byOwner: isOwnerActor(actor) });

      // Batch record: one payer, one intent for the whole pass.
      const batch = await client.query(
        `insert into family_enrollments
           (family_id, family_mode, payment_profile_id, actor_kind, actor_email, billing_intent_status,
            payment_method, member_count, subtotal_cents, sibling_discount_cents, total_cents)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         returning id`,
        [
          familyId,
          familyMode,
          paymentProfileRef,
          kind,
          String(actor.email || '').trim().toLowerCase() || null,
          billingIntentStatus,
          paymentMethod,
          outMembers.length,
          subtotalCents,
          siblingTotalCents,
          totalCents,
        ],
      );
      const enrollmentId = String(batch.rows[0].id);

      for (let i = 0; i < outMembers.length; i++) {
        const m = outMembers[i];
        await client.query(
          `insert into family_enrollment_members
             (family_enrollment_id, member_id, plan_id, membership_id, location_id, sibling_rank,
              team_addon_plan_ids, tuition_amount_cents, sibling_discount_cents, billing_term,
              billing_amount_cents, prepaid_discount_bps)
           values ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9, $10, $11, $12)`,
          [
            enrollmentId,
            m.memberId,
            m.planId,
            m.membershipId,
            m.locationId,
            m.rank,
            m.teamAddonPlanIds,
            m.tuitionAmountCents,
            m.siblingDiscountCents,
            m.term,
            m.billingAmountCents,
            m.prepaidDiscountBps,
          ],
        );
      }

      return { familyId: familyId as string, enrollmentId, members: outMembers };
    });
  } catch (err) {
    rethrowDb(err);
  }

  return {
    status: 201,
    body: {
      familyId: result!.familyId,
      familyMode,
      enrollmentId: result!.enrollmentId,
      members: result!.members,
      // The single family total, and what the sibling rate saved across the set.
      subtotalCents,
      siblingDiscountCents: siblingTotalCents,
      familyTotalCents: totalCents,
      // One payer for the whole family — a reference to a vaulted profile, no card.
      payer: { paymentProfileRef, onFile: paymentProfileRef != null, paymentMethod },
      mode: kind,
      billingIntent: billingIntentStatus,
      billingEngaged: engaged,
      // The money path never ran. All three are always true/false as shown.
      charged: false,
      liveGateway: false,
      chargeGateBlocked: chargeGateBlocked(env),
    },
  };
}

// ===========================================================================
// addMemberToFamily — attach ONE new child to an EXISTING family (sibling rate).
// ===========================================================================

export type AddMemberInput = {
  actor: Actor | null;
  familyId: string;
  person: PersonInput;
  planId: string;
  teamAddons?: unknown;
  term?: string;
  paymentMethod?: string;
  payment?: FamilyPaymentInput | null;
  introOn?: string | null;
};

/**
 * Add a NEW member to an EXISTING family and enroll them at the sibling rate (the
 * new member ranks after the family's current members). Same gated / no-charge
 * posture as enrollFamily — it is a single-member pass with a required familyId,
 * so the scope check (a guardian may only add to their own family) runs there.
 */
export async function addMemberToFamily(
  pool: SqlPool,
  env: FamilyEnrollEnv,
  input: AddMemberInput,
): Promise<DispatchResult> {
  const familyId = String(input.familyId ?? '').trim();
  if (!familyId) throw new CrmError(400, 'bad_family', 'A family is required.');
  const res = await enrollFamily(pool, env, {
    actor: input.actor,
    familyId,
    members: [{
      person: input.person,
      planId: input.planId,
      teamAddons: input.teamAddons,
      term: input.term,
      paymentMethod: input.paymentMethod,
      introOn: input.introOn,
    }],
    payment: input.payment || { term: input.term, paymentMethod: input.paymentMethod },
  });
  // Surface the single linked member at the top level for an "add a sibling" caller.
  const body = res.body as Record<string, unknown>;
  const added = (body.members as Array<Record<string, unknown>>)[0] || null;
  return { status: res.status, body: { ...body, linkedToExisting: true, member: added } };
}

// ===========================================================================
// Routes.
//   POST /v1/enroll/family          — multi-member enrollment (one pass, one payer)
//   POST /v1/families/:id/members   — add a new child to an existing household
// ===========================================================================

export function isFamilyEnrollPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1') return false;
  if (method !== 'POST') return false;
  if (parts[1] === 'enroll' && parts[2] === 'family' && parts.length === 3) return true;
  if (parts[1] === 'families' && parts[2] && parts[3] === 'members' && parts.length === 4) return true;
  return false;
}

export async function handleFamilyEnroll(ctx: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: FamilyEnrollEnv;
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const body = ctx.body || {};
  assertCleanPayload(body);

  // POST /v1/families/:id/members — add one child to an existing household.
  if (ctx.parts[1] === 'families') {
    return addMemberToFamily(ctx.pool, ctx.env, {
      actor: ctx.actor,
      familyId: String(ctx.parts[2] || ''),
      person: (body.person ?? {}) as PersonInput,
      planId: String(body.planId ?? body.plan_id ?? ''),
      teamAddons: body.teamAddons ?? body.team_addons,
      term: body.term == null ? undefined : String(body.term),
      paymentMethod: (body.paymentMethod ?? body.payment_method) == null ? undefined : String(body.paymentMethod ?? body.payment_method),
      payment: (body.payment ?? null) as FamilyPaymentInput | null,
      introOn: body.introOn == null ? null : String(body.introOn),
    });
  }

  // POST /v1/enroll/family — multi-member enrollment.
  const rawMembers = Array.isArray(body.members) ? body.members : [];
  const members: FamilyMemberInput[] = rawMembers.map(raw => {
    const r = (raw ?? {}) as Record<string, unknown>;
    return {
      person: (r.person ?? {}) as PersonInput,
      planId: String(r.planId ?? r.plan_id ?? ''),
      teamAddons: r.teamAddons ?? r.team_addons,
      term: r.term == null ? undefined : String(r.term),
      paymentMethod: (r.paymentMethod ?? r.payment_method) == null ? undefined : String(r.paymentMethod ?? r.payment_method),
      introOn: r.introOn == null ? null : String(r.introOn),
    };
  });
  return enrollFamily(ctx.pool, ctx.env, {
    actor: ctx.actor,
    familyId: (body.familyId ?? body.family_id ?? null) as string | null,
    newFamily: (body.newFamily ?? body.new_family ?? null) as NewFamilyInput | null,
    members,
    payment: (body.payment ?? null) as FamilyPaymentInput | null,
  });
}
