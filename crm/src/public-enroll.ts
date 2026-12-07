/**
 * Public enrollment reads for the join pages.
 *
 * The join page (preview/join.html) lists a school's membership options so a post-trial
 * prospect can pick one and enroll. This exposes the SAME plan catalog the signed-in
 * conversion flow reads (conversion-enroll.listPlans), with no auth, scoped to one school.
 *
 *   GET /v1/public/enroll/plans?school=waunakee → { plans, terms, paymentMethods, ... }
 *
 * Read-only: it reflects whatever plans the admin has activated in the catalog — it does NOT
 * define or hardcode prices. Nothing here charges or writes. (The gated public enroll WRITE
 * — vaulting a card + creating a member — is a separate module.)
 */
import { CrmError } from './errors.ts';
import type { Sql, SqlPool } from './query.ts';
import { isLocationId } from './automations.ts';
import type { Actor } from './auth.ts';
import { findCardPayload } from './card-guard.ts';
import { listPlans, convertWithPlan, PREPAID_12MO_DISCOUNT_BPS, type ConversionEnrollEnv } from './conversion-enroll.ts';
import { attemptCreateProfile, type ChargeEnv } from './charge-gate.ts';
import { assertRateLimit, assertCaptcha, issueOtp, verifyOtp, type PublicGuardEnv } from './public-guard.ts';

export type PublicEnrollEnv = ConversionEnrollEnv & ChargeEnv & PublicGuardEnv & {
  PUBLIC_ENROLL_ENABLED?: string;
  /** Delivery gate for the OTP email (shared with the comms layer). */
  AUTOMATION_DELIVERY_ENABLED?: string;
};

export function publicEnrollEnabled(env: PublicEnrollEnv | undefined): boolean {
  return env?.PUBLIC_ENROLL_ENABLED === '1';
}

/** The same-day-as-trial tuition credit the join page advertises ($100). Display only here. */
const TRIAL_CREDIT_CENTS = 10000;

export function isPublicEnrollPlansPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'enroll' && parts[3] === 'plans' && parts.length === 4;
}

// POST /v1/public/enroll/member — the join-page MEMBER enrollment. Note the plain
// POST /v1/public/enroll (length 3) is a DIFFERENT, pre-existing endpoint (lead capture +
// referral in platform-api), so this one is namespaced under /member to avoid shadowing it.
export function isPublicEnrollPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'enroll' && parts[3] === 'member' && parts.length === 4;
}

// POST /v1/public/enroll/otp — request a one-time email code for the enroll flow.
export function isPublicEnrollOtpPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'enroll' && parts[3] === 'otp' && parts.length === 4;
}

export async function handlePublicEnrollPlans(input: {
  search: URLSearchParams;
  pool: SqlPool;
}): Promise<{ status: number; body: unknown }> {
  const school = String(input.search.get('school') || input.search.get('locationId') || input.search.get('location') || '').trim();
  if (!isLocationId(school)) throw new CrmError(400, 'bad_location', 'Please choose a school.');
  // Reuse the signed-in conversion catalog read, scoped to this one school. It already
  // returns only active plans + the term and payment-method options; charged:false below.
  const result = await listPlans(input.pool, { locationId: school });
  const body = (result.body && typeof result.body === 'object') ? result.body as Record<string, unknown> : {};
  return { status: result.status, body: { ...body, school, charged: false as const } };
}

function str(v: unknown, max: number): string {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

type PlanRow = { id: string; name: string; program: string; amount_cents: number; interval: string };

/** Price a chosen plan + term for display. Pure. monthly/every_4_weeks → the recurring rate;
 *  prepaid_12mo → 12 months up front at −15%. The trial credit is shown, never deducted here
 *  (billing is gated). */
export function enrollQuote(plan: PlanRow, term: string) {
  const monthlyCents = Math.max(0, Number(plan.amount_cents) || 0);
  const isPrepaid = term === 'prepaid_12mo';
  const prepaid12moCents = Math.round(monthlyCents * 12 * (1 - PREPAID_12MO_DISCOUNT_BPS / 10000));
  const dueCents = isPrepaid ? prepaid12moCents : monthlyCents;
  return {
    planId: String(plan.id),
    planName: String(plan.name),
    program: String(plan.program),
    term: isPrepaid ? 'prepaid_12mo' : 'monthly',
    termLabel: isPrepaid ? '12-month prepaid' : 'Monthly',
    monthlyCents,
    dueTodayCents: dueCents,
    prepaid12moCents,
    prepaid12moSavingsCents: isPrepaid ? monthlyCents * 12 - prepaid12moCents : 0,
    trialCreditCents: TRIAL_CREDIT_CENTS,
    discountPct: isPrepaid ? PREPAID_12MO_DISCOUNT_BPS / 100 : 0,
  };
}

async function loadActivePlan(pool: Sql, school: string, planId: string): Promise<PlanRow> {
  const row = (await pool.query(
    `select id, name, program, amount_cents, interval from plans where id = $1 and location_id = $2 and active = true`,
    [planId, school],
  )).rows[0] as PlanRow | undefined;
  if (!row) throw new CrmError(404, 'plan_not_found', 'That membership is not available at this school.');
  return row;
}

/**
 * Public enrollment for the join pages: a post-trial prospect picks a plan and enrolls.
 *
 * GATED by PUBLIC_ENROLL_ENABLED (default '0'):
 *   - OFF (shipped): validate the request and return the QUOTE/preview — what they'd pay and
 *     the trial credit — and write NOTHING ({ disabled: true, persisted: false }). No lead
 *     lookup (so a public caller can't probe who has a trial), no member, no card, no charge.
 *   - ON: find THIS person's trial lead by email + school (it must be an attended/booked
 *     trial — proof they came in), convert it to a MEMBER + membership + billing intent via
 *     the self-serve converter (no charge), and, when BILLING_CHARGES_ENABLED is on and the
 *     gateway is sandbox, vault the Accept.js card token. The live gateway is always refused.
 *
 * It never collects a raw card number (only the Accept.js opaque token), and never charges.
 * It is rate-limited and CAPTCHA-protected (public-guard), and the enabled write path requires
 * a verified email OTP. Response is charged:false.
 */
export async function handlePublicEnroll(input: {
  body: Record<string, unknown>;
  pool: SqlPool;
  env: PublicEnrollEnv;
  clientIp?: string;
}): Promise<{ status: number; body: unknown }> {
  if (findCardPayload(input.body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted; the page tokenizes the card with Accept.js.');
  const db = input.pool as unknown as Sql;
  await assertRateLimit(db, input.env, { ip: String(input.clientIp || ''), endpoint: 'enroll' });
  await assertCaptcha(input.env, str(input.body.turnstileToken ?? input.body.captchaToken, 4000), String(input.clientIp || ''));
  const school = str(input.body.school ?? input.body.locationId ?? input.body.location, 40);
  if (!isLocationId(school)) throw new CrmError(400, 'bad_location', 'Please choose a school.');
  const planId = str(input.body.planId ?? input.body.plan_id, 64);
  if (!planId) throw new CrmError(400, 'no_plan', 'Please choose a membership.');
  const term = input.body.term === 'prepaid_12mo' ? 'prepaid_12mo' : 'monthly';
  const email = str(input.body.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new CrmError(400, 'bad_email', 'Please enter a valid email.');

  const plan = await loadActivePlan(db, school, planId);
  const quote = enrollQuote(plan, term);

  if (!publicEnrollEnabled(input.env)) {
    // Preview only: show the offer, write nothing, look nothing up.
    return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, quote, charged: false as const } };
  }

  // Enabled path requires a verified one-time email code (proves the submitter controls the
  // email) before any member is created or a card is vaulted.
  await verifyOtp(db, { email, code: str(input.body.otp ?? input.body.code, 12), purpose: 'enroll' });

  // Enabled path: enroll THIS person's own attended trial.
  const lead = (await input.pool.query(
    `select id, email, pipeline_status from leads
     where location_id = $1 and lower(email) = $2 and pipeline_status in ('trial_attended', 'trial_booked')
     order by created_at desc limit 1`,
    [school, email],
  )).rows[0] as { id: string; email: string; pipeline_status: string } | undefined;
  if (!lead) throw new CrmError(409, 'no_trial', 'We could not find your trial class for that email. Please check with the front desk.');

  // Convert via the self-serve path on behalf of this email (it must match the trial lead).
  const actor: Actor = { role: 'guardian', email, locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: Math.floor(Date.now() / 1000) + 3600 } as unknown as Actor;
  const converted = await convertWithPlan(input.pool, input.env, {
    leadId: String(lead.id), planId, term, mode: 'self_serve', actor, paymentProfileRef: null,
  });
  const cbody = (converted.body && typeof converted.body === 'object') ? converted.body as Record<string, unknown> : {};

  // Best-effort sandbox card vault. It is itself gated (BILLING_CHARGES_ENABLED + sandbox);
  // while off it throws and we simply report the card was not stored. Never charges.
  let cardStored = false;
  const op = input.body.opaqueData as { dataDescriptor?: string; dataValue?: string } | undefined;
  if (op && op.dataDescriptor && op.dataValue) {
    try {
      await attemptCreateProfile(input.env, { opaqueData: op, locationId: school, email });
      cardStored = true;
    } catch { /* gated off or sandbox refusal — the member is still created; card added later */ }
  }

  return {
    status: 201,
    body: {
      enabled: true as const, persisted: true as const,
      memberId: cbody.memberId ?? null, membershipId: cbody.membershipId ?? null,
      quote, cardStored, charged: false as const,
    },
  };
}

/**
 * Request a one-time email code for the enroll flow. Rate-limited + CAPTCHA-protected. Gated by
 * PUBLIC_ENROLL_ENABLED (while off → disabled, no code issued). The code is stored hashed and
 * NEVER returned to the client; it is emailed through the comms layer (gated by
 * AUTOMATION_DELIVERY_ENABLED). Always returns the same shape whether or not the email exists,
 * so it can't be used to probe who has an account. Never charges.
 */
export async function handlePublicEnrollOtp(input: {
  body: Record<string, unknown>;
  pool: SqlPool;
  env: PublicEnrollEnv;
  clientIp?: string;
}): Promise<{ status: number; body: unknown }> {
  const db = input.pool as unknown as Sql;
  await assertRateLimit(db, input.env, { ip: String(input.clientIp || ''), endpoint: 'enroll_otp' });
  await assertCaptcha(input.env, str(input.body.turnstileToken ?? input.body.captchaToken, 4000), String(input.clientIp || ''));
  const email = str(input.body.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new CrmError(400, 'bad_email', 'Please enter a valid email.');

  if (!publicEnrollEnabled(input.env)) {
    return { status: 200, body: { enabled: false as const, disabled: true as const, sent: false as const, charged: false as const } };
  }

  // Issue the code (stored hashed). Delivery routes through the comms layer; it sends only when
  // AUTOMATION_DELIVERY_ENABLED is on (go-live phase 4, which precedes opening enroll publicly).
  await issueOtp(db, input.env, { email, purpose: 'enroll' });
  const deliveryOn = input.env.AUTOMATION_DELIVERY_ENABLED === '1';
  // NOTE: the actual OTP email send wires to the transactional comms layer at go-live; the code
  // is never placed in this response. Returning a constant shape avoids account probing.
  return { status: 200, body: { enabled: true as const, issued: true as const, sent: deliveryOn, charged: false as const } };
}
