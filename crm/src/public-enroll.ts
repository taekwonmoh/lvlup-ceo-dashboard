/**
 * Public enrollment reads for the join pages.
 *
 * The join page (preview/join.html) lists a school's membership options so a post-trial
 * prospect can pick one and enroll. No auth, one school, and only the plans an owner marked
 * for the website in Settings (PUBLIC_PLAN).
 *
 *   GET /v1/public/enroll/plans?school=waunakee → { plans, terms, paymentMethods, ... }
 *
 * Read-only: it reflects whatever plans the admin has activated in the catalog — it does NOT
 * define or hardcode prices. The signup below only saves a request for the front desk.
 */
import { assertThreeXAge } from './three-x-age.ts';
import { codeToKeep } from './family-referrals.ts';
import { CrmError } from './errors.ts';
import type { Sql, SqlPool } from './query.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { hasTwelveMonthTerm, listPlans, PREPAID_12MO_DISCOUNT_BPS, PUBLIC_PLAN } from './conversion-enroll.ts';
import { nameParts, saveEnrollmentRequest } from './enroll-household.ts';
import { normalizeDeliveryAddress } from './parked-access.ts';
import { introMaybe, introPlan, introSetting } from './intro-credit.ts';
import { yearlyPublicPlans } from './public-enroll-checkout.ts';
import type { Queryable } from './payment-link.ts';
import { payWords } from './plan-offers.ts';
import { assertRateLimit, assertCaptcha, assertPublicWriteLimits, WEBSITE_PROXY_IP, type PublicGuardEnv } from './public-guard.ts';

export type PublicEnrollEnv = PublicGuardEnv & { PUBLIC_ENROLL_ENABLED?: string };

export function publicEnrollEnabled(env: PublicEnrollEnv | undefined): boolean {
  return env?.PUBLIC_ENROLL_ENABLED === '1';
}

export function isPublicEnrollPlansPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'enroll' && parts[3] === 'plans' && parts.length === 4;
}

// POST /v1/public/enroll/member — the join-page MEMBER enrollment. Note the plain
// POST /v1/public/enroll (length 3) is a DIFFERENT, pre-existing endpoint (lead capture +
// referral in platform-api), so this one is namespaced under /member to avoid shadowing it.
export function isPublicEnrollPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'enroll' && parts[3] === 'member' && parts.length === 4;
}

export async function handlePublicEnrollPlans(input: {
  search: URLSearchParams;
  pool: SqlPool;
}): Promise<{ status: number; body: unknown }> {
  const school = String(input.search.get('school') || input.search.get('locationId') || input.search.get('location') || '').trim();
  if (!isLocationId(school)) throw new CrmError(400, 'bad_location', 'Please choose a school.');
  // The signed-in catalog read, for this one school and only the plans an owner put on the website.
  const result = await listPlans(input.pool, { locationId: school, publicOnly: true });
  const body = (result.body && typeof result.body === 'object') ? result.body as Record<string, unknown> : {};
  const intro = await introSetting(input.pool as unknown as Queryable, school);
  const yearly = await yearlyPublicPlans(input.pool, school);
  const plans = Array.isArray(body.plans) ? [...body.plans as unknown[], ...yearly] : yearly;
  return { status: result.status, body: { ...body, plans, school, ...(intro.on ? { introCredit: { amountCents: intro.amountCents } } : {}), charged: false as const } };
}

function str(v: unknown, max: number): string {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

type PlanRow = { id: string; name: string; program: string; amount_cents: number; interval: string; offered?: boolean };

/** Price a chosen plan + term for display. Pure. monthly/every_4_weeks → the recurring rate;
 *  prepaid_12mo → 12 months up front at −15%. What it says is
 *  what staff will see: no credit is shown, because nothing here takes one off. */
export function enrollQuote(plan: PlanRow, term: string) {
  const monthlyCents = Math.max(0, Number(plan.amount_cents) || 0);
  const isPrepaid = term === 'prepaid_12mo' && hasTwelveMonthTerm(plan);
  const prepaid12moCents = Math.round(monthlyCents * 12 * (1 - PREPAID_12MO_DISCOUNT_BPS / 10000));
  const dueCents = isPrepaid ? prepaid12moCents : monthlyCents;
  return {
    planId: String(plan.id),
    planName: String(plan.name),
    program: String(plan.program),
    term: isPrepaid ? 'prepaid_12mo' : 'monthly',
    termLabel: isPrepaid ? '12-month prepaid' : 'Monthly',
    pays: isPrepaid ? 'for 12 months, paid up front' : payWords(plan.interval),
    monthlyCents,
    dueTodayCents: dueCents,
    prepaid12moCents,
    prepaid12moSavingsCents: isPrepaid ? monthlyCents * 12 - prepaid12moCents : 0,
    discountPct: isPrepaid ? PREPAID_12MO_DISCOUNT_BPS / 100 : 0,
  };
}

async function loadActivePlan(pool: Sql, school: string, planId: string): Promise<PlanRow> {
  const row = (await pool.query(
    `select p.id, p.name, p.program, p.amount_cents, p.interval, p.offered from plans p where p.id::text = $1 and p.location_id = $2 and ${PUBLIC_PLAN}`,
    [planId, school],
  )).rows[0] as PlanRow | undefined;
  if (!row) throw new CrmError(404, 'plan_not_found', 'That membership is not available at this school.');
  return row;
}

/**
 * A signup from the join pages (POST /v1/public/enroll/member).
 *
 * It never makes anyone a member and never takes a card: the request waits for the front desk,
 * who finish it in the enrollment form (enroll-household.ts). With PUBLIC_ENROLL_ENABLED off it
 * only returns the price and saves nothing. The answer is the same whether or not this email is
 * already on file, so the form cannot be used to look people up.
 */
export async function handlePublicEnroll(input: {
  body: Record<string, unknown>;
  pool: SqlPool;
  env: PublicEnrollEnv;
  clientIp?: string;
}): Promise<{ status: number; body: unknown }> {
  if (findCardPayload(input.body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted here.');
  const db = input.pool as unknown as Sql;
  const ip = String(input.clientIp || '');
  // The website sends every family's form from one address, so that one is counted by email and school further down.
  if (ip !== WEBSITE_PROXY_IP) await assertRateLimit(db, input.env, { ip, endpoint: 'enroll' });
  await assertCaptcha(input.env, str(input.body.turnstileToken ?? input.body.captchaToken, 4000), ip);
  const school = str(input.body.school ?? input.body.locationId ?? input.body.location, 40);
  if (!isLocationId(school)) throw new CrmError(400, 'bad_location', 'Please choose a school.');
  const planId = str(input.body.planId ?? input.body.plan_id, 64);
  if (!planId) throw new CrmError(400, 'no_plan', 'Please choose a membership.');
  const email = str(input.body.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new CrmError(400, 'bad_email', 'Please enter a valid email.');

  const plan = await loadActivePlan(db, school, planId);
  // This saves a request that staff finish, and that enrollment needs the birthday. A birthday or an age typed here is used now.
  await assertThreeXAge(db, { planId, students: [{ name: '', birthDate: birthDay(input.body.birthDate) || null, age: str(input.body.childAge, 3) || null }], audience: 'family', noBirth: 'allow' });
  const term = input.body.term === 'prepaid_12mo' && hasTwelveMonthTerm(plan) ? 'prepaid_12mo' : 'monthly';
  const quote = enrollQuote(plan, term);
  if (!publicEnrollEnabled(input.env)) {
    return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, quote, charged: false as const } };
  }

  const guardian = nameParts(str(input.body.guardianName ?? input.body.name, 160));
  const child = nameParts(str(input.body.childName, 160));
  if (!guardian.first) throw new CrmError(400, 'bad_guardian', 'Please enter your name.');
  if (!child.first) throw new CrmError(400, 'bad_student', 'Please enter the student’s name.');
  await assertPublicWriteLimits(input.pool, input.env, { endpoint: 'enroll_request', ip, email, target: school, perTarget: 60 });
  await saveEnrollmentRequest(db, {
    locationId: school, planId, term, leadId: null,
    guardian: { ...guardian, email, phone: normalizeDeliveryAddress(input.body.phone) },
    child: { firstName: child.first, lastName: child.last || guardian.last, birthDate: birthDay(input.body.birthDate), age: str(input.body.childAge, 3), ...await codeToKeep(db, input.body.referralCode) },
  });
  // The same sentence for everybody. Saying that a class is on file would tell anyone who trains here.
  const intro = await introSetting(input.pool as unknown as Queryable, school);
  return {
    status: 201,
    body: { enabled: true as const, persisted: true as const, pending: true as const, quote, ...(intro.on && introPlan(plan.name, quote.dueTodayCents, String(plan.program || '')) ? { introWords: introMaybe(intro.amountCents) } : {}), charged: false as const },
  };
}

/** A birthday the family typed, or blank. Staff check it before anyone is enrolled. */
export function birthDay(value: unknown): string {
  const day = str(value, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(day)) ? day : '';
}
