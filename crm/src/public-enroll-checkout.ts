/**
 * Public membership quote and Accept.js checkout for the website join pages.
 *
 * The browser never sends a price. The quote reads the school's website catalog,
 * applies one coupon code, the school's family discount, and the same-day intro
 * credit when the server can verify it. Checkout stays off until
 * PUBLIC_ENROLL_CHECKOUT_ENABLED is "1". When that switch is on, the school's
 * configured Authorize.net gateway is used. A card number is rejected.
 */
import { CrmError } from './errors.ts';
import type { Sql, SqlPool } from './query.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { PUBLIC_PLAN } from './conversion-enroll.ts';
import { applyDiscounts, loadDiscounts } from './discounts.ts';
import { chicagoToday } from './dates.ts';
import { decideIntro, giveIntroCredit, introCredit, introPlan, introSetting, type IntroAsk } from './intro-credit.ts';
import { storeVaultedProfile, type Queryable } from './payment-link.ts';
import { payWords } from './plan-offers.ts';
import { readOpaqueData, type VaultEnv } from './staff-payment-vault.ts';
import { assertRateLimit, assertCaptcha, WEBSITE_PROXY_IP, type PublicGuardEnv } from './public-guard.ts';
import { attemptCharge, attemptCreateProfile, type ChargeEnv } from './charge-gate.ts';
import { merchantAccountFor } from './billing.ts';
import { ensureBillingSchedule } from './billing-schedule.ts';
import { saveStudent } from './enroll-household.ts';
import { splitName } from './names.ts';
import { loadWaiverText, isExampleText } from './waiver-text.ts';
import { withTx } from './query.ts';

export type PublicCheckoutEnv = PublicGuardEnv & VaultEnv & {
  PUBLIC_ENROLL_CHECKOUT_ENABLED?: string;
  AUTHORIZENET_LIVE?: string;
};

export function publicEnrollCheckoutEnabled(env: PublicCheckoutEnv | undefined): boolean {
  return env?.PUBLIC_ENROLL_CHECKOUT_ENABLED === '1';
}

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

export async function quotePublicEnrollment(input: {
  body: Record<string, unknown>;
  pool: SqlPool;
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
  const code = str(input.body.coupon ?? input.body.promoCode ?? input.body.code, 40);
  let couponCents = 0;
  let couponLabel = '';
  if (code) {
    const catalog = (await loadDiscounts(input.pool as unknown as Queryable, { locationId: school, code }))
      .filter(row => row.trigger === 'code');
    const priced = applyDiscounts({
      lines: [{ lineId: 'tuition', kind: 'membership', program: String(plan.program), planId: String(plan.id), amountCents: listCents }],
      locationId: school,
      code,
    }, { on: chicagoToday(), customerStatus: 'new' }, catalog);
    const applied = priced.applied.find(row => row.code && row.code.toUpperCase() === code.toUpperCase());
    if (!applied) throw new CrmError(422, 'bad_coupon', 'That coupon code is not available for this membership.');
    couponCents = priced.discountCents;
    couponLabel = applied.label;
  }
  const afterCoupon = Math.max(0, listCents - couponCents);
  const family = await familyDiscount(input.pool as unknown as Sql, school, str(input.body.email, 200).toLowerCase(), afterCoupon);
  const afterFamily = Math.max(0, afterCoupon - family.cents);
  const intro = await introSetting(input.pool as unknown as Queryable, school);
  const introEligible = intro.on && introPlan(String(plan.name), afterFamily, String(plan.program || ''));
  const verified = introEligible ? await verifiedIntro(input.pool, school, plan, afterFamily, input.body) : 0;
  const introOffer = introEligible ? Math.min(intro.amountCents, afterFamily) : 0;
  return {
    school,
    planId: String(plan.id),
    planName: String(plan.name),
    program: String(plan.program),
    interval: String(plan.interval),
    pays: payWords(String(plan.interval)),
    listCents,
    couponCode: code || null,
    couponCents,
    couponLabel: couponLabel || null,
    familyDiscountCents: family.cents,
    familyDiscountPercent: family.percent,
    introCreditCents: verified,
    introOfferCents: introOffer,
    introCreditApplies: verified > 0 ? 'verified' : introEligible ? 'same_day' : 'none',
    dueTodayCents: Math.max(0, afterFamily - verified),
    dueIfIntroTodayCents: Math.max(0, afterFamily - introOffer),
    charged: false,
  };
}

async function familyDiscount(db: Sql, school: string, email: string, amountCents: number): Promise<{ cents: number; percent: number }> {
  if (!email.includes('@') || amountCents <= 0) return { cents: 0, percent: 0 };
  const rule = (await db.query(
    `select percent_off, starts_at_member from family_discount_rules where location_id = $1`,
    [school],
  )).rows[0] as { percent_off?: number; starts_at_member?: number } | undefined;
  if (!rule) return { cents: 0, percent: 0 };
  const family = (await db.query(
    `select gf.family_id
       from guardians g join guardian_families gf on gf.guardian_id = g.id
      where lower(g.email) = $1 or lower(g.email_2) = $1 or lower(g.secondary_email) = $1
      limit 1`,
    [email],
  )).rows[0] as { family_id?: string } | undefined;
  if (!family?.family_id) return { cents: 0, percent: 0 };
  const count = Number((await db.query(
    `select count(*)::int as n from memberships
      where family_id = $1 and location_id = $2 and status::text in ('active', 'hold', 'pending_cancel', 'past_due')`,
    [family.family_id, school],
  )).rows[0]?.n || 0);
  const rank = count + 1;
  const starts = Number(rule.starts_at_member) || 3;
  const percent = Number(rule.percent_off) || 0;
  if (rank < starts || percent <= 0) return { cents: 0, percent: 0 };
  return { cents: Math.min(amountCents, Math.round(amountCents * percent / 100)), percent };
}

async function verifiedIntro(pool: SqlPool, school: string, plan: PlanRow, amountCents: number, body: Record<string, unknown>): Promise<number> {
  const email = str(body.email, 200).toLowerCase();
  const child = splitName(str(body.childName, 160));
  if (!email.includes('@') || !child.firstName) return 0;
  const ask: IntroAsk = {
    locationId: school,
    planName: String(plan.name),
    program: String(plan.program || ''),
    amountCents,
    memberId: null,
    familyId: null,
    guardianEmail: email,
    child: { first: child.firstName, last: child.lastName, birthDate: birthOf(body) },
    leadId: null,
    requestId: null,
    answer: null,
    who: 'parent',
    now: new Date(),
    onlyStudent: true,
  };
  const answer = await introCredit(pool as unknown as Queryable, ask);
  return answer.code === 'given' ? Math.min(answer.creditCents, amountCents) : 0;
}

function birthOf(body: Record<string, unknown>): string | null {
  const day = str(body.birthDate, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
  const age = Number(str(body.childAge, 3));
  if (!Number.isFinite(age) || age < 1 || age > 99) return null;
  const year = Number(chicagoToday().slice(0, 4)) - Math.round(age);
  return `${year}-01-01`;
}

export async function handlePublicEnrollAccept(input: {
  search: URLSearchParams;
  pool: SqlPool;
  env: PublicCheckoutEnv;
}): Promise<{ status: number; body: unknown }> {
  const school = str(input.search.get('school') || input.search.get('locationId'), 40);
  if (!isLocationId(school)) throw new CrmError(400, 'bad_location', 'Please choose a school.');
  // Public Accept.js keys only. The transaction key never leaves the Worker.
  const { loadAcceptPublicConfig } = await import('./staff-payment-vault.ts');
  const config = await loadAcceptPublicConfig(input.pool as unknown as Sql, input.env, school);
  const environment = config.environment === 'live' ? 'live' : 'sandbox';
  return {
    status: 200,
    body: {
      school,
      environment,
      apiLoginId: config.clientKeyConfigured ? config.apiLoginId : '',
      clientKey: config.clientKeyConfigured ? config.clientKey : '',
      clientKeyConfigured: config.clientKeyConfigured,
      checkoutEnabled: publicEnrollCheckoutEnabled(input.env),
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
}): Promise<{ status: number; body: unknown }> {
  const ip = String(input.clientIp || '');
  if (ip && ip !== WEBSITE_PROXY_IP) await assertRateLimit(input.pool as unknown as Sql, input.env, { ip, endpoint: 'enroll' });
  const quote = await quotePublicEnrollment({ body: input.body, pool: input.pool });
  return { status: 200, body: { ...quote, checkoutEnabled: publicEnrollCheckoutEnabled(input.env), charged: false } };
}

export async function handlePublicEnrollCheckout(input: {
  body: Record<string, unknown>;
  pool: SqlPool;
  env: PublicCheckoutEnv;
  clientIp?: string;
  vault?: typeof attemptCreateProfile;
  charge?: typeof attemptCharge;
}): Promise<{ status: number; body: unknown }> {
  if (findCardPayload(input.body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Use Accept.js.');
  const ip = String(input.clientIp || '');
  if (ip && ip !== WEBSITE_PROXY_IP) await assertRateLimit(input.pool as unknown as Sql, input.env, { ip, endpoint: 'enroll' });
  await assertCaptcha(input.env, str(input.body.turnstileToken ?? input.body.captchaToken, 4000), ip);
  const quote = await quotePublicEnrollment({ body: input.body, pool: input.pool });
  const email = str(input.body.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new CrmError(400, 'bad_email', 'Please enter a valid email.');
  if (!str(input.body.guardianName ?? input.body.name, 160)) throw new CrmError(400, 'bad_guardian', 'Please enter your name.');
  if (!str(input.body.childName, 160)) throw new CrmError(400, 'bad_student', 'Please enter the student’s name.');

  if (!publicEnrollCheckoutEnabled(input.env)) {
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
  if (prior) return replayCheckout(prior);

  const waiver = assertWaiver(input.body, Number(str(input.body.childAge, 3)));
  const opaque = readOpaqueData(input.body);
  const due = Number(quote.dueTodayCents) || 0;
  await claimCheckout(input.pool, key, String(quote.school), email, due);

  const gateway = checkoutGateway(input.env);
  let charged = false;
  let transactionId = '';
  try {
    const saved = await completeEnrollment({
      pool: input.pool,
      body: input.body,
      quote,
      email,
      opaque,
      waiver,
      gateway,
      vault: input.vault,
      charge: input.charge,
      key,
    });
    charged = saved.charged;
    transactionId = saved.transactionId;
    const body = {
      enabled: true,
      persisted: true,
      charged,
      transactionId: transactionId || null,
      quote,
      message: charged ? 'Enrollment is complete.' : 'Enrollment is saved. The first payment was $0.',
    };
    await finishCheckout(input.pool, key, 'charged', body, transactionId);
    return { status: 201, body };
  } catch (err) {
    const code = err instanceof CrmError ? err.code : '';
    if (code === 'gateway_unreachable' || code === 'gateway_http_error' || code === 'gateway_bad_response') {
      const body = { enabled: true, persisted: false, charged: false, unclear: true, quote, message: 'The payment answer did not come back. Do not pay again. The school will confirm whether it went through.' };
      await finishCheckout(input.pool, key, 'unclear', body, '');
      return { status: 202, body };
    }
    if (code === 'charge_declined') {
      const body = { enabled: true, persisted: false, charged: false, declined: true, quote, message: 'The card was declined. Nothing was enrolled.' };
      await finishCheckout(input.pool, key, 'declined', body, '');
      return { status: 402, body };
    }
    await finishCheckout(input.pool, key, 'failed', { message: err instanceof Error ? err.message : 'Enrollment failed.' }, '');
    throw err;
  }
}

export type CheckoutGateway = {
  vault?: typeof attemptCreateProfile;
  charge?: typeof attemptCharge;
};

function checkoutGateway(env: PublicCheckoutEnv): ChargeEnv {
  // The checkout switch is the only new gate. The school's existing gateway mode decides sandbox or live.
  return { ...env, BILLING_CHARGES_ENABLED: '1' };
}

function assertWaiver(body: Record<string, unknown>, age: number): { signer: string; guardian: string; relationship: string; minor: boolean } {
  const waiver = body.waiver && typeof body.waiver === 'object' ? body.waiver as Record<string, unknown> : {};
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
  return { signer, guardian, relationship, minor };
}

async function completeEnrollment(input: {
  pool: SqlPool;
  body: Record<string, unknown>;
  quote: Record<string, unknown>;
  email: string;
  opaque: { dataDescriptor: string; dataValue: string };
  waiver: { signer: string; guardian: string; relationship: string; minor: boolean };
  gateway: ChargeEnv;
  vault?: typeof attemptCreateProfile;
  charge?: typeof attemptCharge;
  key: string;
}): Promise<{ charged: boolean; transactionId: string }> {
  const school = String(input.quote.school);
  const guardian = splitName(str(input.body.guardianName ?? input.body.name, 160));
  const child = splitName(str(input.body.childName, 160));
  const birthDate = birthOf(input.body);
  const today = chicagoToday();
  const due = Number(input.quote.dueTodayCents) || 0;
  const merchant = merchantAccountFor(school).merchantLocationId;

  const linked = await withTx(input.pool, async client => {
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, ['public-enroll:' + input.email]);
    const familyId = await linkPublicFamily(client, { first: guardian.firstName, last: guardian.lastName, email: input.email });
    const student = await saveStudent(client, familyId, school, { first: child.firstName, last: child.lastName || guardian.lastName, birthDate });
    if (student.enrolledAt) throw new CrmError(409, 'already_member', 'That student already has a membership. Please contact the school.');
    return { familyId, memberId: student.memberId };
  });

  const vault = input.vault || attemptCreateProfile;
  const profile = await vault(input.gateway, {
    opaqueData: input.opaque,
    locationId: school,
    merchantLocationId: merchant,
    email: input.email,
    description: `enroll ${linked.familyId}`,
    merchantCustomerId: linked.familyId.replace(/-/g, '').slice(0, 20),
  });
  if (!profile.customerPaymentProfileId) throw new CrmError(502, 'vault_failed', 'The card could not be saved.');
  await withTx(input.pool, tx => storeVaultedProfile(tx, {
    familyId: linked.familyId,
    merchantLocationId: merchant,
    customerProfileId: profile.customerProfileId,
    paymentProfileId: profile.customerPaymentProfileId,
    methodType: 'card',
    environment: profile.mode,
    isDefault: true,
  }));

  let transactionId = '';
  if (due > 0) {
    const charge = input.charge || attemptCharge;
    const paid = await charge(input.gateway, {
      customerProfileId: profile.customerProfileId,
      paymentProfileId: profile.customerPaymentProfileId,
      amountCents: due,
      invoiceNumber: ('en' + input.key).slice(0, 20),
      locationId: school,
      merchantLocationId: merchant,
    });
    if (!paid.approved) throw new CrmError(402, 'charge_declined', 'The card was declined. Nothing was enrolled.');
    transactionId = String(paid.transactionId || '');
  }

  await withTx(input.pool, async client => {
    const plan = await loadPublicPlan(client, school, String(input.quote.planId));
    const membershipId = String((await client.query(
      `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, discount_bps)
       values ($1, $2, $3, 'active', 'lvlup', $4::date, $4::date, $4::date, 0) returning id`,
      [linked.familyId, school, plan.id, today],
    )).rows[0].id);
    await client.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membershipId, linked.memberId]);
    const scheduleCents = Math.max(0, Number(input.quote.listCents) - Number(input.quote.familyDiscountCents || 0));
    await ensureBillingSchedule(client, { membershipId, amountCents: scheduleCents, cadence: String(plan.interval), firstBillOn: today });
    if (Number(input.quote.introCreditCents) > 0) {
      const ask: IntroAsk = {
        locationId: school, planName: plan.name, program: plan.program, amountCents: scheduleCents,
        memberId: linked.memberId, familyId: linked.familyId, guardianEmail: input.email,
        child: { first: child.firstName, last: child.lastName, birthDate },
        leadId: null, requestId: null, answer: null, who: 'parent', now: new Date(), onlyStudent: true,
      };
      const answer = await decideIntro(client, ask, Number(input.quote.introCreditCents));
      await giveIntroCredit(client, answer, ask, { memberId: linked.memberId, familyId: linked.familyId, membershipId, firstPaymentOn: today, hasSchedule: true, by: 'website' });
      await client.query(
        `update tuition_credits set remaining_cents = greatest(0, remaining_cents - $2)
          where id = (select credit_id from intro_credits where membership_id = $1)`,
        [membershipId, Number(input.quote.introCreditCents)],
      );
    }
    await client.query(
      `insert into waivers (family_id, member_id, location_id, waiver_version, signed_on, minor)
       values ($1, $2, $3, $4, $5::date, $6)`,
      [linked.familyId, linked.memberId, school, str((input.body.waiver as Record<string, unknown> | undefined)?.versionId, 80) || 'lvlup_membership', today, input.waiver.minor],
    );
    if (transactionId) {
      await client.query(`update memberships set paid_through_on = $2::date where id = $1`, [membershipId, today]);
    }
  });
  return { charged: due > 0, transactionId };
}

async function linkPublicFamily(client: Sql, guardian: { first: string; last: string; email: string }): Promise<string> {
  const found = (await client.query(
    `select gf.family_id from guardians g
       join guardian_families gf on gf.guardian_id = g.id
      where lower(g.email) = $1 or lower(g.email_2) = $1 or lower(g.secondary_email) = $1
      limit 1`,
    [guardian.email],
  )).rows[0] as { family_id?: string } | undefined;
  if (found?.family_id) return String(found.family_id);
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
  const templates = await loadWaiverText(input.pool as unknown as Sql);
  const wanted = templates.find(row => row.code === 'lvlup_membership') || templates[0];
  if (!wanted) throw new CrmError(404, 'waiver_missing', 'The membership waiver is not ready yet.');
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

type CheckoutRow = { status: string; response: Record<string, unknown> | null };

async function readCheckout(pool: SqlPool, key: string): Promise<CheckoutRow | null> {
  try {
    const row = (await pool.query(`select status, response from public_enroll_checkouts where idempotency_key = $1`, [key])).rows[0] as CheckoutRow | undefined;
    return row || null;
  } catch {
    return null;
  }
}

function replayCheckout(row: CheckoutRow): { status: number; body: unknown } {
  if (row.status === 'charged' && row.response) return { status: 200, body: { ...row.response, replayed: true } };
  if (row.status === 'unclear') return { status: 202, body: { ...(row.response || {}), unclear: true, replayed: true, message: 'The payment answer did not come back. Do not pay again. The school will confirm whether it went through.' } };
  if (row.status === 'pending') return { status: 409, body: { charged: false, message: 'This enrollment is already being processed.' } };
  if (row.status === 'declined' && row.response) return { status: 402, body: { ...row.response, replayed: true } };
  return { status: 409, body: { charged: false, message: 'This enrollment was already tried. Start again if the school asks you to.' } };
}

async function claimCheckout(pool: SqlPool, key: string, school: string, email: string, amountCents: number): Promise<void> {
  const inserted = await pool.query(
    `insert into public_enroll_checkouts (idempotency_key, location_id, email, status, amount_cents)
     values ($1, $2, $3, 'pending', $4)
     on conflict (idempotency_key) do nothing
     returning idempotency_key`,
    [key, school, email, amountCents],
  );
  if (!inserted.rowCount) throw new CrmError(409, 'checkout_replay', 'This enrollment is already being processed.');
}

async function finishCheckout(pool: SqlPool, key: string, status: string, response: Record<string, unknown>, transactionId: string): Promise<void> {
  await pool.query(
    `update public_enroll_checkouts set status = $2, response = $3::jsonb, transaction_id = nullif($4, ''), updated_at = now() where idempotency_key = $1`,
    [key, status, JSON.stringify(response), transactionId],
  );
}
