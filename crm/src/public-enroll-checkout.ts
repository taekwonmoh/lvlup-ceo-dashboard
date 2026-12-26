/**
 * Public membership quote and Accept.js checkout for the website join pages.
 *
 * The browser never sends a price. The quote reads the school's website catalog,
 * applies one coupon code, and shows the same-day intro credit when that school
 * has it on. Checkout stays off until PUBLIC_ENROLL_CHECKOUT_ENABLED is "1".
 * Even then it refuses the live Authorize.net gateway and never charges.
 * A card number is rejected. Only an Accept.js token is accepted.
 */
import { CrmError } from './errors.ts';
import type { Sql, SqlPool } from './query.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { PUBLIC_PLAN } from './conversion-enroll.ts';
import { applyDiscounts, loadDiscounts } from './discounts.ts';
import { chicagoToday } from './dates.ts';
import { introPlan, introSetting } from './intro-credit.ts';
import type { Queryable } from './payment-link.ts';
import { payWords } from './plan-offers.ts';
import { readOpaqueData, acceptEnvironment, type VaultEnv } from './staff-payment-vault.ts';
import { assertRateLimit, assertCaptcha, WEBSITE_PROXY_IP, type PublicGuardEnv } from './public-guard.ts';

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
  const intro = await introSetting(input.pool as unknown as Queryable, school);
  const introEligible = intro.on && introPlan(String(plan.name), afterCoupon, String(plan.program || ''));
  const introCents = introEligible ? Math.min(intro.amountCents, afterCoupon) : 0;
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
    introCreditCents: introCents,
    introCreditApplies: introEligible ? 'same_day' : 'none',
    dueTodayCents: afterCoupon,
    dueIfIntroTodayCents: Math.max(0, afterCoupon - introCents),
    charged: false,
  };
}

export async function handlePublicEnrollAccept(input: {
  search: URLSearchParams;
  pool: SqlPool;
  env: PublicCheckoutEnv;
}): Promise<{ status: number; body: unknown }> {
  const school = str(input.search.get('school') || input.search.get('locationId'), 40);
  if (!isLocationId(school)) throw new CrmError(400, 'bad_location', 'Please choose a school.');
  const environment = acceptEnvironment(input.env);
  if (environment === 'live' || input.env.AUTHORIZENET_LIVE === '1') {
    return {
      status: 200,
      body: {
        school,
        environment: 'sandbox',
        apiLoginId: '',
        clientKey: '',
        clientKeyConfigured: false,
        checkoutEnabled: false,
        message: 'Membership checkout stays on the Authorize.net sandbox.',
        charged: false,
      },
    };
  }
  // Public Accept.js keys only. The transaction key never leaves the Worker.
  const { loadAcceptPublicConfig } = await import('./staff-payment-vault.ts');
  const config = await loadAcceptPublicConfig(input.pool as unknown as Sql, input.env, school);
  return {
    status: 200,
    body: {
      school,
      environment: 'sandbox',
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
  if (acceptEnvironment(input.env) === 'live' || input.env.AUTHORIZENET_LIVE === '1') {
    throw new CrmError(403, 'live_disabled', 'Membership checkout stays on the Authorize.net sandbox.');
  }
  // Token is required so a later sandbox release can vault the card. This build does not charge.
  readOpaqueData(input.body);
  return {
    status: 200,
    body: {
      enabled: true,
      persisted: false,
      charged: false,
      sandbox: true,
      quote,
      message: 'The sandbox checkout checked the catalog price and did not charge a card.',
    },
  };
}
