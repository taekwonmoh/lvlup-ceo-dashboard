/**
 * Public membership quote and Accept.js checkout for the website join pages.
 *
 * The browser never sets the price. The quote reads the school's website catalog
 * and one coupon. It does not look up a family, so it cannot say whether an email
 * already trains here or had an intro class. Family discount and the same-day
 * intro credit are applied only after the server can verify them, and an
 * unauthenticated form never changes an existing family.
 *
 * Checkout stays off until crm_feature_flags.public_enroll_checkout is true.
 * Charging still needs the existing BILLING_CHARGES_ENABLED and gateway switches.
 * A card number is rejected.
 */
import { CrmError } from './errors.ts';
import type { Sql, SqlPool } from './query.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { PUBLIC_PLAN } from './conversion-enroll.ts';
import { applyDiscounts, loadDiscounts, recordRedemption } from './discounts.ts';
import { chicagoToday } from './dates.ts';
import { decideIntro, giveIntroCredit, introCredit, introPlan, introSetting, type IntroAsk } from './intro-credit.ts';
import { storeVaultedProfile, type Queryable } from './payment-link.ts';
import { payWords } from './plan-offers.ts';
import { readOpaqueData, type VaultEnv } from './staff-payment-vault.ts';
import { assertRateLimit, assertCaptcha, WEBSITE_PROXY_IP, type PublicGuardEnv } from './public-guard.ts';
import { attemptCharge, attemptCreateProfile, type ChargeEnv } from './charge-gate.ts';
import { addDays, merchantAccountFor, stepCadence, type Cadence } from './billing.ts';
import { cadenceOf } from './billing-plan.ts';
import { ensureBillingSchedule } from './billing-schedule.ts';
import { saveStudent } from './enroll-household.ts';
import { splitName } from './names.ts';
import { loadWaiverText, isExampleText, type WaiverTemplate } from './waiver-text.ts';
import { withTx } from './query.ts';
import { saveLedger } from './daily-recurring-billing.ts';
import { randomUUID } from 'node:crypto';
import { storeSignedRecords } from './waiver-routes.ts';
import { sha256Hex } from './waiver-record.ts';
import { lookupParentByEmail } from './parent-identity.ts';
import { canSeeLocation, type Actor } from './auth.ts';

export type PublicCheckoutEnv = PublicGuardEnv & VaultEnv & ChargeEnv & {
  AUTHORIZENET_LIVE?: string;
};

export function isPublicEnrollAcceptPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'enroll' && parts[3] === 'accept-config' && parts.length === 4;
}

export function isPublicEnrollQuotePath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'enroll' && parts[3] === 'quote' && parts.length === 4;
}

export function isPublicEnrollCheckoutPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'enroll' && parts[3] === 'checkout' && parts.length === 4;
}

export function isPublicEnrollWaiverPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'enroll' && parts[3] === 'waiver' && parts.length === 4;
}

const WEBSITE_INTERVALS = new Set(['every_4_weeks', 'monthly', 'every_6_months', 'yearly']);
const CHECKOUT_FLAG = 'public_enroll_checkout';

type PlanRow = {
  id: string;
  name: string;
  program: string;
  amount_cents: number;
  interval: string;
};

function str(v: unknown, max: number): string {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

/** Database switch. Missing table or row means off. */
export async function publicEnrollCheckoutEnabled(pool: Sql | SqlPool): Promise<boolean> {
  try {
    const row = (await pool.query(
      `select enabled from crm_feature_flags where key = $1`,
      [CHECKOUT_FLAG],
    )).rows[0] as { enabled?: boolean } | undefined;
    return row?.enabled === true;
  } catch {
    return false;
  }
}

async function loadPublicPlan(pool: Sql, school: string, planId: string): Promise<PlanRow> {
  const row = (await pool.query(
    `select p.id, p.name, p.program::text as program, p.amount_cents, p.interval::text as interval
       from plans p
      where p.id::text = $1 and p.location_id = $2 and ${PUBLIC_PLAN}`,
    [planId, school],
  )).rows[0] as PlanRow | undefined;
  if (!row || !WEBSITE_INTERVALS.has(String(row.interval))) {
    throw new CrmError(404, 'plan_not_found', 'That membership is not available at this school.');
  }
  return row;
}

/** Yearly website plans are left out of the staff tuition list, so the public catalog adds them. */
export async function yearlyPublicPlans(pool: SqlPool, school: string): Promise<Array<Record<string, unknown>>> {
  const rows = (await pool.query(
    `select p.id, p.name, p.program::text as program, p.amount_cents, p.interval::text as interval
       from plans p
      where p.location_id = $1 and p.interval::text = 'yearly' and ${PUBLIC_PLAN}
      order by p.amount_cents, p.name`,
    [school],
  )).rows as PlanRow[];
  return rows.map(row => ({
    planId: String(row.id),
    locationId: school,
    name: String(row.name),
    program: String(row.program),
    monthlyCents: Number(row.amount_cents),
    amountCents: Number(row.amount_cents),
    interval: 'yearly',
    pays: payWords('yearly'),
    offered: true,
    prepaid12moCents: null,
    prepaid12moSavingsCents: null,
  }));
}

function assertDisplayedPrice(body: Record<string, unknown>, listCents: number): void {
  if (body.displayedListCents == null && body.displayed_list_cents == null) return;
  const shown = Number(body.displayedListCents ?? body.displayed_list_cents);
  if (!Number.isInteger(shown) || shown !== listCents) {
    throw new CrmError(409, 'price_changed', 'The membership price changed. Refresh the page and try again.');
  }
}

export async function quotePublicEnrollment(input: {
  body: Record<string, unknown>;
  pool: SqlPool;
  familyId?: string | null;
}): Promise<Record<string, unknown>> {
  if (findCardPayload(input.body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted here.');
  if (input.body.amountCents != null || input.body.priceCents != null || input.body.dueTodayCents != null) {
    throw new CrmError(400, 'price_not_accepted', 'The price comes from the school catalog.');
  }
  const school = str(input.body.school ?? input.body.locationId, 40);
  if (!isLocationId(school)) throw new CrmError(400, 'bad_location', 'Please choose a school.');
  const planId = str(input.body.planId ?? input.body.plan_id, 64);
  if (!planId) throw new CrmError(400, 'no_plan', 'Please choose a membership.');
  const plan = await loadPublicPlan(input.pool as unknown as Sql, school, planId);
  const listCents = Math.max(0, Number(plan.amount_cents) || 0);
  assertDisplayedPrice(input.body, listCents);
  const coupon = await couponOff(input.pool, school, plan, listCents, str(input.body.coupon ?? input.body.promoCode ?? input.body.code, 40));
  const afterCoupon = Math.max(0, listCents - coupon.cents);
  const family = input.familyId
    ? await familyDiscount(input.pool as unknown as Sql, school, input.familyId, afterCoupon)
    : { cents: 0, percent: 0 };
  const afterFamily = Math.max(0, afterCoupon - family.cents);
  const intro = await introSetting(input.pool as unknown as Queryable, school);
  const introEligible = intro.on && introPlan(String(plan.name), afterFamily, String(plan.program || ''));
  const introOffer = introEligible ? Math.min(intro.amountCents, afterFamily) : 0;
  const verified = introEligible && input.familyId ? await introAnswer(input.pool, school, plan, afterFamily, input.body, input.familyId) : null;
  const introCreditCents = verified?.code === 'given' ? Math.min(verified.creditCents, afterFamily) : 0;
  const introFollowUp = Boolean(introEligible && verified && verified.code !== 'given' && verified.code !== 'off' && verified.code !== 'not_first' && verified.code !== 'already_given' && verified.code !== 'other_day' && verified.code !== 'free');
  return {
    school,
    planId: String(plan.id),
    planName: String(plan.name),
    program: String(plan.program),
    interval: String(plan.interval),
    pays: payWords(String(plan.interval)),
    listCents,
    couponCode: coupon.code || null,
    couponCents: coupon.cents,
    couponLabel: coupon.label || null,
    couponId: coupon.id || null,
    familyDiscountCents: family.cents,
    familyDiscountPercent: family.percent,
    introCreditCents,
    introCreditFullCents: verified?.code === 'given' ? verified.creditCents : 0,
    introOfferCents: introOffer,
    introFollowUp,
    introCreditApplies: introCreditCents > 0 ? 'verified' : introFollowUp ? 'staff' : introEligible ? 'same_day' : 'none',
    dueTodayCents: Math.max(0, afterFamily - introCreditCents),
    dueIfIntroTodayCents: Math.max(0, afterFamily - introOffer),
    charged: false,
  };
}

async function familyDiscount(db: Sql, school: string, familyId: string, amountCents: number): Promise<{ cents: number; percent: number }> {
  if (!familyId || amountCents <= 0) return { cents: 0, percent: 0 };
  const rule = (await db.query(
    `select percent_off, starts_at_member from family_discount_rules where location_id = $1`,
    [school],
  )).rows[0] as { percent_off?: number; starts_at_member?: number } | undefined;
  if (!rule) return { cents: 0, percent: 0 };
  const count = Number((await db.query(
    `select count(*)::int as n from memberships
      where family_id = $1 and location_id = $2 and status::text in ('active', 'hold', 'pending_cancel', 'past_due')`,
    [familyId, school],
  )).rows[0]?.n || 0);
  const rank = count + 1;
  const starts = Number(rule.starts_at_member) || 3;
  const percent = Number(rule.percent_off) || 0;
  if (rank < starts || percent <= 0) return { cents: 0, percent: 0 };
  return { cents: Math.min(amountCents, Math.round(amountCents * percent / 100)), percent };
}

async function couponOff(pool: SqlPool, school: string, plan: PlanRow, listCents: number, code: string): Promise<{ id: string; code: string; cents: number; label: string }> {
  if (!code) return { id: '', code: '', cents: 0, label: '' };
  const catalog = (await loadDiscounts(pool as unknown as Queryable, { locationId: school, code }))
    .filter(row => row.trigger === 'code');
  const priced = applyDiscounts({
    lines: [{ lineId: 'tuition', kind: 'membership', program: String(plan.program), planId: String(plan.id), amountCents: listCents }],
    locationId: school,
    code,
  }, { on: chicagoToday(), customerStatus: 'new' }, catalog);
  const applied = priced.applied.find(row => row.code && row.code.toUpperCase() === code.toUpperCase());
  if (!applied) throw new CrmError(422, 'bad_coupon', 'That coupon code is not available for this membership.');
  return { id: applied.discountId, code, cents: priced.discountCents, label: applied.label };
}

async function introAnswer(pool: SqlPool, school: string, plan: PlanRow, amountCents: number, body: Record<string, unknown>, familyId: string | null) {
  const email = str(body.email, 200).toLowerCase();
  const child = splitName(str(body.childName, 160));
  if (!email.includes('@') || !child.firstName) return null;
  const ask: IntroAsk = {
    locationId: school,
    planName: String(plan.name),
    program: String(plan.program || ''),
    amountCents,
    memberId: null,
    familyId,
    guardianEmail: email,
    child: { first: child.firstName, last: child.lastName, birthDate: birthOf(body) },
    leadId: null,
    requestId: null,
    answer: null,
    who: 'parent',
    now: new Date(),
    onlyStudent: true,
  };
  try {
    return await introCredit(pool as unknown as Queryable, ask);
  } catch {
    return { code: 'ask', creditCents: 0, offerCents: 0, words: '', hint: '', question: '', introOn: null, days: [], knownFrom: null, bookingId: null, leadId: null };
  }
}

function birthOf(body: Record<string, unknown>): string | null {
  const day = str(body.birthDate, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
  const age = Number(str(body.childAge, 3));
  if (!Number.isFinite(age) || age < 1 || age > 99) return null;
  const year = Number(chicagoToday().slice(0, 4)) - Math.round(age);
  return `${year}-01-01`;
}

/** Next bill is one full period after today. Paid through is the day before that bill. */
export function firstPeriodDates(today: string, interval: string): { nextBillOn: string; paidThroughOn: string } {
  const cadence = (cadenceOf(interval) || interval) as Cadence;
  const nextBillOn = stepCadence(today, cadence);
  return { nextBillOn, paidThroughOn: addDays(nextBillOn, -1) };
}

async function familyForEmail(db: Sql, email: string): Promise<{ familyId: string; paying: number; trials: number } | null> {
  const row = (await db.query(
    `select gf.family_id,
            (select count(*)::int from memberships m where m.family_id = gf.family_id and m.status::text in ('active', 'hold', 'pending_cancel', 'past_due')) as paying,
            (select count(*)::int from memberships m where m.family_id = gf.family_id and m.status::text = 'trial') as trials
       from guardians g join guardian_families gf on gf.guardian_id = g.id
      where lower(g.email) = $1 or lower(g.email_2) = $1 or lower(g.secondary_email) = $1
      limit 1`,
    [email],
  )).rows[0] as { family_id?: string; paying?: number; trials?: number; memberships?: number } | undefined;
  if (!row?.family_id) return null;
  const paying = Number(row.paying ?? row.memberships) || 0;
  return { familyId: String(row.family_id), paying, trials: Number(row.trials) || 0 };
}

async function signedInFamily(pool: SqlPool, verifySession: (() => Promise<Actor>) | undefined, email: string): Promise<string | null> {
  if (!verifySession) return null;
  const actor = await verifySession();
  if (actor.role !== 'guardian' && actor.role !== 'member') return null;
  const match = await lookupParentByEmail(pool as unknown as { query: Sql['query'] }, actor.email || email);
  const familyId = match?.familyIds.find(id => actor.familyIds.includes(id)) || actor.familyIds[0] || '';
  if (!familyId) return null;
  const found = await familyForEmail(pool as unknown as Sql, email);
  if (found && found.familyId !== familyId) throw new CrmError(403, 'family_mismatch', 'Sign in with the family account for this email.');
  return familyId;
}

/** Published membership waiver for this school. */
export async function loadMembershipWaiver(db: Sql, school: string): Promise<WaiverTemplate> {
  const templates = await loadWaiverText(db, school);
  const wanted = templates.find(row => row.code === 'lvlup_membership') || templates[0];
  if (!wanted || !wanted.versions.length) throw new CrmError(404, 'waiver_missing', 'The membership waiver is not ready yet.');
  return wanted;
}

export async function handlePublicEnrollAccept(input: {
  search: URLSearchParams;
  pool: SqlPool;
  env: PublicCheckoutEnv;
}): Promise<{ status: number; body: unknown }> {
  const school = str(input.search.get('school') || input.search.get('locationId'), 40);
  if (!isLocationId(school)) throw new CrmError(400, 'bad_location', 'Please choose a school.');
  const { loadAcceptPublicConfig } = await import('./staff-payment-vault.ts');
  const config = await loadAcceptPublicConfig(input.pool as unknown as Sql, input.env, school);
  const environment = config.environment === 'live' ? 'live' : 'sandbox';
  const checkoutEnabled = await publicEnrollCheckoutEnabled(input.pool);
  return {
    status: 200,
    body: {
      school,
      environment,
      apiLoginId: config.clientKeyConfigured ? config.apiLoginId : '',
      clientKey: config.clientKeyConfigured ? config.clientKey : '',
      clientKeyConfigured: config.clientKeyConfigured,
      checkoutEnabled,
      message: config.clientKeyConfigured ? null : 'Card entry is not set up for this school yet.',
      charged: false,
    },
  };
}

export async function handlePublicEnrollQuote(input: {
  body: Record<string, unknown>;
  pool: SqlPool;
  env: PublicCheckoutEnv;
  clientIp?: string;
  authorization?: string;
  verifySession?: () => Promise<Actor>;
}): Promise<{ status: number; body: unknown }> {
  const ip = String(input.clientIp || '');
  if (ip && ip !== WEBSITE_PROXY_IP) await assertRateLimit(input.pool as unknown as Sql, input.env, { ip, endpoint: 'enroll' });
  const email = str(input.body.email, 200).toLowerCase();
  const familyId = email.includes('@') ? await signedInFamily(input.pool, input.verifySession, email) : null;
  const quote = await quotePublicEnrollment({ body: input.body, pool: input.pool, familyId });
  return { status: 200, body: { ...quote, signedIn: Boolean(familyId), checkoutEnabled: await publicEnrollCheckoutEnabled(input.pool), charged: false } };
}

export async function handlePublicEnrollCheckout(input: {
  body: Record<string, unknown>;
  pool: SqlPool;
  env: PublicCheckoutEnv;
  clientIp?: string;
  userAgent?: string;
  authorization?: string;
  verifySession?: () => Promise<Actor>;
  vault?: typeof attemptCreateProfile;
  charge?: typeof attemptCharge;
}): Promise<{ status: number; body: unknown }> {
  if (findCardPayload(input.body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Use Accept.js.');
  const ip = String(input.clientIp || '');
  if (ip && ip !== WEBSITE_PROXY_IP) await assertRateLimit(input.pool as unknown as Sql, input.env, { ip, endpoint: 'enroll' });
  await assertCaptcha(input.env, str(input.body.turnstileToken ?? input.body.captchaToken, 4000), ip);
  const email = str(input.body.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new CrmError(400, 'bad_email', 'Please enter a valid email.');
  if (!str(input.body.guardianName ?? input.body.name, 160)) throw new CrmError(400, 'bad_guardian', 'Please enter your name.');
  if (!str(input.body.childName, 160)) throw new CrmError(400, 'bad_student', 'Please enter the student’s name.');
  const familyId = await signedInFamily(input.pool, input.verifySession, email);
  const quote = await quotePublicEnrollment({ body: input.body, pool: input.pool, familyId });

  if (!(await publicEnrollCheckoutEnabled(input.pool))) {
    return {
      status: 200,
      body: {
        enabled: false,
        disabled: true,
        persisted: false,
        charged: false,
        quote,
        message: 'Online checkout is not open yet. Nothing was charged.',
      },
    };
  }
  const key = str(input.body.idempotencyKey, 80);
  if (key.length < 8) throw new CrmError(400, 'idempotency_required', 'Please try that enrollment again.');
  const prior = await readCheckout(input.pool, key);
  if (prior && prior.status !== 'declined') return replayCheckout(prior);

  const waiver = await assertWaiver(input.pool, String(quote.school), input.body, Number(str(input.body.childAge, 3)));
  const existing = await familyForEmail(input.pool as unknown as Sql, email);
  if (existing && existing.familyId !== familyId) {
    throw new CrmError(409, 'sign_in_required', 'This family already has a record. Sign in to the member portal to continue enrollment.');
  }
  await assertSchoolCanCharge(input.pool, String(quote.school));
  const childName = str(input.body.childName, 160);
  await assertStudentCanEnroll(input.pool, String(quote.school), email, childName, familyId);
  const opaque = readOpaqueData(input.body);
  let chargedQuote: Record<string, unknown> = { ...quote, dueTodayCents: Number(quote.dueTodayCents) || 0 };
  if (!familyId) {
    const plan = await loadPublicPlan(input.pool as unknown as Sql, String(quote.school), String(quote.planId));
    const after = Math.max(0, Number(quote.listCents) - Number(quote.couponCents || 0));
    const answer = await introAnswer(input.pool, String(quote.school), plan, after, input.body, null);
    const credit = answer?.code === 'given' ? Math.min(answer.creditCents, after) : 0;
    const follow = Boolean(answer && answer.code !== 'given' && answer.code !== 'off' && answer.code !== 'not_first' && answer.code !== 'already_given' && answer.code !== 'other_day' && answer.code !== 'free' && Number(quote.introOfferCents) > 0);
    chargedQuote = { ...chargedQuote, introCreditCents: credit, introCreditFullCents: answer?.code === 'given' ? answer.creditCents : 0, introFollowUp: follow, dueTodayCents: Math.max(0, after - credit) };
  }
  const due = Number(chargedQuote.dueTodayCents) || 0;
  await claimCheckout(input.pool, key, String(quote.school), email, childName, due, prior?.status === 'declined');

  let transactionId = '';
  let charged = false;
  try {
    if (Number(quote.couponCents) > 0 && quote.couponId) {
      await reserveCoupon(input.pool, String(quote.couponId), key, Number(quote.couponCents), familyId);
    }
    const saved = await completeEnrollment({
      pool: input.pool,
      body: input.body,
      quote: chargedQuote,
      email,
      opaque,
      waiver,
      env: input.env,
      vault: input.vault,
      charge: input.charge,
      key,
      familyId,
      clientIp: ip || '192.0.2.1',
      userAgent: String(input.userAgent || 'unknown'),
      onCharged: async (id) => {
        transactionId = id;
        charged = true;
        await markCharged(input.pool, key, id);
      },
    });
    charged = saved.charged;
    transactionId = saved.transactionId;
    const body = {
      enabled: true,
      persisted: true,
      charged,
      transactionId: transactionId || null,
      quote: chargedQuote,
      message: charged ? 'Enrollment is complete.' : 'Enrollment is saved. The first payment was $0.',
    };
    if (chargedQuote.introFollowUp) await markIntroFollowUp(input.pool, key);
    await finishCheckout(input.pool, key, 'charged', body, transactionId);
    return { status: 201, body };
  } catch (err) {
    const code = err instanceof CrmError ? err.code : '';
    if (transactionId) {
      const body = {
        enabled: true,
        persisted: false,
        charged: true,
        reconcile: true,
        transactionId,
        quote: chargedQuote,
        message: 'The payment went through, but enrollment was not saved. Do not pay again. The school will finish this enrollment.',
      };
      if (chargedQuote.introFollowUp) await markIntroFollowUp(input.pool, key);
      await finishCheckout(input.pool, key, 'reconcile', body, transactionId);
      return { status: 202, body };
    }
    const heldId = err instanceof CrmError ? String(err.details?.transactionId || '') : '';
    if (code === 'gateway_unreachable' || code === 'gateway_http_error' || code === 'gateway_bad_response' || code === 'charge_error') {
      const body = { enabled: true, persisted: false, charged: false, unclear: true, transactionId: heldId || null, quote: chargedQuote, message: 'The payment answer did not come back. Do not pay again. The school will confirm whether it went through.' };
      await finishCheckout(input.pool, key, 'unclear', body, heldId);
      return { status: 202, body };
    }
    if (code === 'charge_declined') {
      if (Number(quote.couponCents) > 0) await releaseCoupon(input.pool, key);
      const body = { enabled: true, persisted: false, charged: false, declined: true, quote: chargedQuote, message: 'The card was declined. Nothing was enrolled. You can try a different card.' };
      await finishCheckout(input.pool, key, 'declined', body, '');
      return { status: 402, body };
    }
    if (Number(quote.couponCents) > 0) await releaseCoupon(input.pool, key);
    await finishCheckout(input.pool, key, 'failed', { message: err instanceof Error ? err.message : 'Enrollment failed.' }, '');
    throw err;
  }
}

async function assertWaiver(pool: SqlPool, school: string, body: Record<string, unknown>, age: number): Promise<{ signer: string; guardian: string; relationship: string; minor: boolean; versionId: string; versionNumber: number; text: string; title: string; drawn: string }> {
  const template = await loadMembershipWaiver(pool as unknown as Sql, school);
  if (isExampleText(template)) throw new CrmError(409, 'example_waiver', 'The membership waiver is not ready to sign yet.');
  const version = template.versions.at(-1)!;
  const waiver = body.waiver && typeof body.waiver === 'object' ? body.waiver as Record<string, unknown> : {};
  const sent = str(waiver.versionId, 80);
  if (!sent || sent !== version.id) throw new CrmError(409, 'waiver_changed', 'The waiver wording changed. Open it again before signing.');
  if (waiver.agreed !== true && waiver.consentAccepted !== true) throw new CrmError(400, 'waiver_required', 'Please sign the membership waiver.');
  const signer = str(waiver.signature ?? waiver.typedName ?? waiver.signerName, 120);
  if (signer.split(/\s+/).length < 2) throw new CrmError(400, 'waiver_required', 'Please type the signer’s first and last name.');
  const minor = !Number.isFinite(age) || age < 18;
  const guardian = str(waiver.guardianName ?? body.guardianName, 120);
  const relationship = str(waiver.relationship, 40);
  if (minor) {
    if (guardian.split(/\s+/).length < 2) throw new CrmError(400, 'guardian_required', 'A parent or guardian must sign for a minor.');
    if (!['Parent', 'Guardian', 'Grandparent'].includes(relationship)) throw new CrmError(400, 'guardian_required', 'Choose how the signer is related.');
  }
  const drawn = str(waiver.drawnSignature ?? waiver.drawn, 20000);
  if (!/^drawn:[0-9 ,]+$/.test(drawn)) throw new CrmError(400, 'drawn_signature_required', 'Please draw a signature.');
  return { signer, guardian, relationship, minor, versionId: version.id, versionNumber: version.number, text: version.body, title: template.title, drawn };
}

async function completeEnrollment(input: {
  pool: SqlPool;
  body: Record<string, unknown>;
  quote: Record<string, unknown>;
  email: string;
  opaque: { dataDescriptor: string; dataValue: string };
  waiver: { signer: string; guardian: string; relationship: string; minor: boolean; versionId: string; versionNumber: number; text: string; title: string; drawn: string };
  env: PublicCheckoutEnv;
  vault?: typeof attemptCreateProfile;
  charge?: typeof attemptCharge;
  key: string;
  familyId: string | null;
  clientIp: string;
  userAgent: string;
  onCharged: (transactionId: string) => Promise<void>;
}): Promise<{ charged: boolean; transactionId: string }> {
  const school = String(input.quote.school);
  const guardian = splitName(str(input.body.guardianName ?? input.body.name, 160));
  const child = splitName(str(input.body.childName, 160));
  const birthDate = birthOf(input.body);
  const today = chicagoToday();
  const due = Number(input.quote.dueTodayCents) || 0;
  const merchant = merchantAccountFor(school).merchantLocationId;
  const merchantCustomerId = ('en' + input.key.replace(/[^a-zA-Z0-9]/g, '')).slice(0, 20);

  const vault = input.vault || attemptCreateProfile;
  const profile = await vault(input.env, {
    opaqueData: input.opaque,
    locationId: school,
    merchantLocationId: merchant,
    email: input.email,
    description: `enroll ${input.key}`.slice(0, 40),
    merchantCustomerId,
  });
  const paymentProfileId = profile.customerPaymentProfileId;
  if (!paymentProfileId) throw new CrmError(502, 'vault_failed', 'The card could not be saved.');

  let transactionId = '';
  if (due > 0) {
    const charge = input.charge || attemptCharge;
    let paid;
    try {
      paid = await charge(input.env, {
        customerProfileId: profile.customerProfileId,
        paymentProfileId,
        amountCents: due,
        invoiceNumber: ('en' + input.key).slice(0, 20),
        locationId: school,
        merchantLocationId: merchant,
      });
    } catch (err) {
      if (err instanceof CrmError && err.code === 'charge_declined') throw err;
      throw err;
    }
    if (!paid.approved) throw new CrmError(402, 'charge_declined', 'The card was declined. Nothing was enrolled.');
    transactionId = String(paid.transactionId || '');
    if (!transactionId) throw new CrmError(502, 'gateway_bad_response', 'The payment answer did not come back.');
    await input.onCharged(transactionId);
  }

  await withTx(input.pool, async client => {
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, ['public-enroll:' + input.email]);
    const again = await familyForEmail(client, input.email);
    if (again && again.familyId !== input.familyId) {
      throw new CrmError(409, 'sign_in_required', 'This family already has a record. Sign in to the member portal to continue enrollment.');
    }
    const familyId = input.familyId || await createPublicFamily(client, { first: guardian.firstName, last: guardian.lastName, email: input.email });
    const student = await saveStudent(client, familyId, school, { first: child.firstName, last: child.lastName || guardian.lastName, birthDate });
    if (student.enrolledAt) throw new CrmError(409, 'already_member', 'That student already has a membership. Please contact the school.');
    const existingFamily = Boolean(input.familyId);
    await storeVaultedProfile(client, {
      familyId,
      merchantLocationId: merchant,
      customerProfileId: profile.customerProfileId,
      paymentProfileId,
      methodType: 'card',
      environment: profile.mode,
      isDefault: existingFamily ? input.body.makeDefault === true : true,
    });
    const plan = await loadPublicPlan(client, school, String(input.quote.planId));
    const dates = firstPeriodDates(today, String(plan.interval));
    const trial = (await client.query(
      `select ms.id from memberships ms join membership_members mm on mm.membership_id = ms.id
        where mm.member_id = $1 and ms.family_id = $2 and ms.status::text = 'trial' limit 1`,
      [student.memberId, familyId],
    )).rows[0] as { id?: string } | undefined;
    const membershipId = trial?.id
      ? String((await client.query(
        `update memberships set plan_id = $2, status = 'active', biller = 'lvlup', started_on = $3::date, anchor_on = $3::date,
                next_bill_on = $4::date, paid_through_on = $5::date
          where id = $1 returning id`,
        [trial.id, plan.id, today, dates.nextBillOn, dates.paidThroughOn],
      )).rows[0].id)
      : String((await client.query(
        `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, paid_through_on, discount_bps)
         values ($1, $2, $3, 'active', 'lvlup', $4::date, $4::date, $5::date, $6::date, 0) returning id`,
        [familyId, school, plan.id, today, dates.nextBillOn, dates.paidThroughOn],
      )).rows[0].id);
    if (!trial?.id) await client.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membershipId, student.memberId]);
    const scheduleCents = Math.max(0, Number(input.quote.listCents) - Number(input.quote.familyDiscountCents || 0));
    await ensureBillingSchedule(client, { membershipId, amountCents: scheduleCents, cadence: String(plan.interval), firstBillOn: dates.nextBillOn });
    if (due > 0) {
      await saveLedger(client, {
        membershipId,
        locationId: school,
        dueOn: today,
        invoiceNumber: ('en' + input.key).slice(0, 20),
      }, { status: 'charged', amountCents: due, transactionId });
    }
    if (Number(input.quote.couponCents) > 0 && input.quote.couponId) {
      await redeemCoupon(client, String(input.quote.couponId), familyId, student.memberId, school, input.key, Number(input.quote.couponCents));
    }
    if (Number(input.quote.introCreditCents) > 0) {
      const ask: IntroAsk = {
        locationId: school, planName: plan.name, program: plan.program, amountCents: scheduleCents,
        memberId: student.memberId, familyId, guardianEmail: input.email,
        child: { first: child.firstName, last: child.lastName, birthDate },
        leadId: null, requestId: null, answer: null, who: 'parent', now: new Date(), onlyStudent: true,
      };
      const fullCredit = Number(input.quote.introCreditFullCents || input.quote.introCreditCents);
      const answer = await decideIntro(client, ask, fullCredit);
      const applied = { ...answer, creditCents: Number(input.quote.introCreditCents) };
      await giveIntroCredit(client, applied, ask, { memberId: student.memberId, familyId, membershipId, firstPaymentOn: today, hasSchedule: true, by: 'website' });
      await client.query(
        `update tuition_credits set remaining_cents = greatest(0, remaining_cents - $2)
          where id = (select credit_id from intro_credits where membership_id = $1)`,
        [membershipId, Number(input.quote.introCreditCents)],
      );
    }
    const guardianId = String((await client.query(
      `select guardian_id from guardian_families where family_id = $1 limit 1`,
      [familyId],
    )).rows[0]?.guardian_id || '');
    await client.query(
      `insert into waivers (family_id, member_id, location_id, signer_guardian_id, waiver_version, signed_on, minor)
       values ($1, $2, $3, $4, $5, $6::date, $7)`,
      [familyId, student.memberId, school, guardianId || null, input.waiver.versionId, today, input.waiver.minor],
    );
    await client.query(
      `insert into member_documents (family_id, member_id, kind, title, signed_on, signer_guardian_id, minor)
       values ($1, $2, 'waiver', $3, $4::date, $5, $6)`,
      [familyId, student.memberId, `${input.waiver.title}: ${input.waiver.signer}${input.waiver.minor ? ` / ${input.waiver.guardian} (${input.waiver.relationship})` : ''}`, today, guardianId || null, input.waiver.minor],
    );
    const signedAt = new Date().toISOString();
    await storeSignedRecords(client, [{
      id: randomUUID(),
      templateCode: 'lvlup_membership',
      versionId: input.waiver.versionId,
      versionNumber: input.waiver.versionNumber,
      signedText: input.waiver.text,
      typedName: input.waiver.signer,
      drawnSignature: input.waiver.drawn,
      relationship: input.waiver.minor ? input.waiver.relationship : '',
      guardianName: input.waiver.minor ? input.waiver.guardian : '',
      participantId: student.memberId,
      participantName: [child.firstName, child.lastName || guardian.lastName].filter(Boolean).join(' '),
      minor: input.waiver.minor,
      signedAt,
      documentHash: sha256Hex(input.waiver.text),
      consentText: 'I agree',
      consentAccepted: true,
      subjectKind: 'membership',
      subjectId: student.memberId,
    }], { ip: input.clientIp, userAgent: input.userAgent });
  });
  return { charged: due > 0, transactionId };
}

async function familyHasDefaultCard(db: Sql, familyId: string): Promise<boolean> {
  const row = (await db.query(
    `select 1 from payment_profiles where family_id = $1 and is_default = true limit 1`,
    [familyId],
  )).rows[0];
  return Boolean(row);
}

async function assertSchoolCanCharge(pool: SqlPool, school: string): Promise<void> {
  const merchant = merchantAccountFor(school).merchantLocationId;
  const row = (await pool.query(
    `select tuition_billing_on, billing_paused from merchant_accounts where location_id = $1`,
    [merchant],
  )).rows[0] as { tuition_billing_on?: boolean; billing_paused?: boolean } | undefined;
  if (row?.billing_paused === true) throw new CrmError(409, 'school_paused', 'Payments are paused for this school. Nothing was charged.');
  if (row && row.tuition_billing_on !== true) throw new CrmError(409, 'tuition_billing_off', 'Tuition billing is off for this school. Nothing was charged.');
}

async function assertStudentCanEnroll(pool: SqlPool, school: string, email: string, childName: string, familyId: string | null): Promise<void> {
  const open = (await pool.query(
    `select status from public_enroll_checkouts
      where location_id = $1 and lower(email) = $2 and lower(child_name) = lower($3)
        and status in ('pending', 'unclear', 'reconcile')
      limit 1`,
    [school, email, childName],
  )).rows[0];
  if (open) throw new CrmError(409, 'checkout_open', 'A payment for this student is already being confirmed. Do not pay again.');
  const first = childName.trim().split(/\s+/)[0] || '';
  const member = (await pool.query(
    `select 1 from members m
      join membership_members mm on mm.member_id = m.id
      join memberships ms on ms.id = mm.membership_id
      join guardian_families gf on gf.family_id = m.family_id
      join guardians g on g.id = gf.guardian_id
     where lower(m.first_name) = lower($1)
       and ms.location_id = $2
       and ms.status::text in ('active', 'hold', 'pending_cancel', 'past_due')
       and (lower(g.email) = $3 or lower(g.email_2) = $3 or lower(g.secondary_email) = $3)
       and ($4::text is null or m.family_id::text = $4)
     limit 1`,
    [first, school, email, familyId],
  )).rows[0];
  if (member) throw new CrmError(409, 'already_member', 'That student already has a membership. Nothing was charged.');
}

async function reserveCoupon(pool: SqlPool, discountId: string, cartRef: string, appliedCents: number, familyId: string | null): Promise<void> {
  await withTx(pool, async client => {
    const locked = (await client.query(
      `select id, usage_limit_total, usage_limit_per_customer from discount_definitions where id = $1 for update`,
      [discountId],
    )).rows[0] as { usage_limit_total?: number | null; usage_limit_per_customer?: number | null } | undefined;
    if (!locked) throw new CrmError(422, 'bad_coupon', 'That coupon code is not available for this membership.');
    if (locked.usage_limit_total != null) {
      const used = Number((await client.query(
        `select count(*)::int as n from discount_redemptions where discount_id = $1 and status in ('applied', 'scheduled') and cart_ref is distinct from $2`,
        [discountId, cartRef],
      )).rows[0]?.n || 0);
      if (used >= Number(locked.usage_limit_total)) throw new CrmError(422, 'coupon_used', 'That coupon code is not available for this membership.');
    }
    if (familyId && locked.usage_limit_per_customer != null) {
      const used = Number((await client.query(
        `select count(*)::int as n from discount_redemptions where discount_id = $1 and family_id = $2 and status in ('applied', 'scheduled') and cart_ref is distinct from $3`,
        [discountId, familyId, cartRef],
      )).rows[0]?.n || 0);
      if (used >= Number(locked.usage_limit_per_customer)) throw new CrmError(422, 'coupon_used', 'That coupon code is not available for this membership.');
    }
    await client.query(
      `insert into discount_redemptions (discount_id, cart_ref, applied_cents, status)
       values ($1, $2, $3, 'scheduled')`,
      [discountId, cartRef, appliedCents],
    );
  });
}

async function markIntroFollowUp(pool: SqlPool, key: string): Promise<void> {
  await pool.query(`update public_enroll_checkouts set intro_follow_up = true, updated_at = now() where idempotency_key = $1`, [key]);
}

export async function listIntroFollowUps(pool: SqlPool, actor: Actor | null, locationId: string): Promise<Array<{ school: string; childName: string; status: string; reconcile: boolean }>> {
  if (!actor || (actor.role !== 'admin' && actor.role !== 'staff')) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const schools = locationId && locationId !== 'all'
    ? (canSeeLocation(actor, locationId) ? [locationId] : null)
    : (actor.role === 'admin' && !actor.locationIds.length ? null : actor.locationIds);
  if (locationId && locationId !== 'all' && !schools) throw new CrmError(404, 'not_found', 'Not found.');
  const rows = (await pool.query(
    `select location_id, child_name, status from public_enroll_checkouts
      where intro_follow_up = true and status in ('charged', 'reconcile')
        and ($1::text[] is null or location_id = any($1))
      order by updated_at desc limit 50`,
    [schools],
  )).rows as Array<{ location_id: string; child_name: string; status: string }>;
  return rows.map(row => ({ school: String(row.location_id), childName: String(row.child_name), status: String(row.status), reconcile: row.status === 'reconcile' }));
}

async function releaseCoupon(pool: SqlPool, cartRef: string): Promise<void> {
  await pool.query(
    `update discount_redemptions set status = 'reversed' where cart_ref = $1 and status = 'scheduled'`,
    [cartRef],
  );
}

async function redeemCoupon(client: Sql, discountId: string, familyId: string, memberId: string, school: string, cartRef: string, appliedCents: number): Promise<void> {
  const locked = (await client.query(
    `select id, usage_limit_total, usage_limit_per_customer from discount_definitions where id = $1 for update`,
    [discountId],
  )).rows[0] as { usage_limit_total?: number | null; usage_limit_per_customer?: number | null } | undefined;
  if (!locked) throw new CrmError(422, 'bad_coupon', 'That coupon code is not available for this membership.');
  if (locked.usage_limit_total != null) {
    const used = Number((await client.query(
      `select count(*)::int as n from discount_redemptions where discount_id = $1 and status in ('applied', 'scheduled') and cart_ref is distinct from $2`,
      [discountId, cartRef],
    )).rows[0]?.n || 0);
    if (used >= Number(locked.usage_limit_total)) throw new CrmError(422, 'coupon_used', 'That coupon code is not available for this membership.');
  }
  if (locked.usage_limit_per_customer != null) {
    const used = Number((await client.query(
      `select count(*)::int as n from discount_redemptions where discount_id = $1 and family_id = $2 and status in ('applied', 'scheduled') and cart_ref is distinct from $3`,
      [discountId, familyId, cartRef],
    )).rows[0]?.n || 0);
    if (used >= Number(locked.usage_limit_per_customer)) throw new CrmError(422, 'coupon_used', 'That coupon code is not available for this membership.');
  }
  const reserved = await client.query(
    `update discount_redemptions
        set status = 'applied', family_id = $2, member_id = $3, location_id = $4, applied_cents = $5
      where cart_ref = $1 and discount_id = $6 and status = 'scheduled'`,
    [cartRef, familyId, memberId, school, appliedCents, discountId],
  );
  if (!reserved.rowCount) {
    await recordRedemption(client, {
      discountId, familyId, memberId, locationId: school, cartRef, appliedCents, status: 'applied',
    });
  }
}

async function createPublicFamily(client: Sql, guardian: { first: string; last: string; email: string }): Promise<string> {
  const guardianId = String((await client.query(
    `insert into guardians (email, first_name, last_name) values ($1, $2, $3) returning id`,
    [guardian.email, guardian.first || null, guardian.last || null],
  )).rows[0].id);
  const familyId = String((await client.query(
    `insert into families (display_name) values ($1) returning id`,
    [[guardian.first, guardian.last].filter(Boolean).join(' ') || 'Family'],
  )).rows[0].id);
  await client.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [familyId, guardianId]);
  return familyId;
}

export async function handlePublicEnrollWaiver(input: { search: URLSearchParams; pool: SqlPool }): Promise<{ status: number; body: unknown }> {
  const school = str(input.search.get('school'), 40);
  if (!isLocationId(school)) throw new CrmError(400, 'bad_location', 'Please choose a school.');
  const wanted = await loadMembershipWaiver(input.pool as unknown as Sql, school);
  const version = wanted.versions.at(-1)!;
  return {
    status: 200,
    body: {
      school,
      code: wanted.code,
      title: wanted.title,
      versionId: version.id,
      body: version.body,
      sections: version.sections,
      example: isExampleText(wanted),
      charged: false,
    },
  };
}

type CheckoutRow = { status: string; response: Record<string, unknown> | null; transaction_id?: string | null };

async function readCheckout(pool: SqlPool, key: string): Promise<CheckoutRow | null> {
  try {
    const row = (await pool.query(`select status, response, transaction_id from public_enroll_checkouts where idempotency_key = $1`, [key])).rows[0] as CheckoutRow | undefined;
    return row || null;
  } catch {
    return null;
  }
}

function replayCheckout(row: CheckoutRow): { status: number; body: unknown } {
  if (row.status === 'charged' && row.response) return { status: 200, body: { ...row.response, replayed: true } };
  if (row.status === 'reconcile') return { status: 202, body: { ...(row.response || {}), reconcile: true, replayed: true, message: 'The payment went through, but enrollment was not saved. Do not pay again. The school will finish this enrollment.' } };
  if (row.status === 'unclear') return { status: 202, body: { ...(row.response || {}), unclear: true, replayed: true, message: 'The payment answer did not come back. Do not pay again. The school will confirm whether it went through.' } };
  if (row.status === 'pending') return { status: 409, body: { charged: false, message: 'This enrollment is already being processed.' } };
  return { status: 409, body: { charged: false, message: 'This enrollment was already tried. Start again if the school asks you to.' } };
}

async function claimCheckout(pool: SqlPool, key: string, school: string, email: string, childName: string, amountCents: number, retryDecline: boolean): Promise<void> {
  if (retryDecline) {
    const again = await pool.query(
      `update public_enroll_checkouts
          set status = 'pending', amount_cents = $2, child_name = $3, response = null, transaction_id = null, updated_at = now()
        where idempotency_key = $1 and status = 'declined'
        returning idempotency_key`,
      [key, amountCents, childName],
    );
    if (again.rowCount) return;
  }
  try {
    const inserted = await pool.query(
      `insert into public_enroll_checkouts (idempotency_key, location_id, email, child_name, status, amount_cents)
       values ($1, $2, $3, $4, 'pending', $5)
       on conflict (idempotency_key) do nothing
       returning idempotency_key`,
      [key, school, email, childName, amountCents],
    );
    if (!inserted.rowCount) throw new CrmError(409, 'checkout_replay', 'This enrollment is already being processed.');
  } catch (err) {
    const code = err && typeof err === 'object' ? String((err as { code?: string }).code || '') : '';
    if (code === '23505') throw new CrmError(409, 'checkout_open', 'A payment for this student is already being confirmed. Do not pay again.');
    throw err;
  }
}

async function markCharged(pool: SqlPool, key: string, transactionId: string): Promise<void> {
  await pool.query(
    `update public_enroll_checkouts set transaction_id = $2, updated_at = now() where idempotency_key = $1`,
    [key, transactionId],
  );
}

async function finishCheckout(pool: SqlPool, key: string, status: string, response: Record<string, unknown>, transactionId: string): Promise<void> {
  await pool.query(
    `update public_enroll_checkouts
        set status = $2, response = $3::jsonb, transaction_id = coalesce(nullif($4, ''), transaction_id), updated_at = now()
      where idempotency_key = $1`,
    [key, status, JSON.stringify(response), transactionId],
  );
}
