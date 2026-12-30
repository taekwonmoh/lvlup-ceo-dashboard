/**
 * Public membership quote and Accept.js checkout for the website join pages.
 *
 * The browser never sets the price. The quote reads the school's website catalog
 * and one coupon. It does not look up a family, so it cannot say whether an email
 * already trains here or had an intro class. Family discount and the same-day
 * intro credit are applied only after the server can verify them, and an
 * unauthenticated form never changes an existing family.
 *
 * Everything here stays dark until crm_feature_flags.public_enroll_checkout is true:
 * the card form settings, the quote, the waiver, and the checkout all give the same
 * plain "not open yet" answer, and read nothing but that switch. Charging still needs
 * the existing BILLING_CHARGES_ENABLED and gateway switches. A card number is rejected.
 *
 * When it is on:
 *   - only the four LVLUP schools enroll here, and only a school whose tuition billing is on,
 *     not paused, and under its "most to charge in one day" limit;
 *   - attempts are counted in the database per visitor, per email, and per school, and a
 *     school that reaches its count for the day closes itself and tells staff;
 *   - the one-time token is charged first, and the card is stored only after approval;
 *   - a payment with no clear answer, or one that was taken but not saved, is a note on
 *     Payments to look at for that school, and staff finish it there without a second charge.
 */
import { assertThreeXAge } from './three-x-age.ts';
import { CrmError } from './errors.ts';
import type { Sql, SqlPool } from './query.ts';
import { findCardPayload } from './card-guard.ts';
import { PUBLIC_PLAN } from './conversion-enroll.ts';
import { applyDiscounts, loadDiscounts, recordRedemption } from './discounts.ts';
import { chicagoToday } from './dates.ts';
import { cleanCode, linkReferral } from './family-referrals.ts';
import { decideIntro, giveIntroCredit, introCredit, introPlan, introSetting, type IntroAsk } from './intro-credit.ts';
import { storeVaultedProfile, type Queryable } from './payment-link.ts';
import { payWords } from './plan-offers.ts';
import { loadAcceptPublicConfig, readOpaqueData, type VaultEnv } from './staff-payment-vault.ts';
import { assertRateLimit, assertCaptcha, WEBSITE_PROXY_IP, type PublicGuardEnv } from './public-guard.ts';
import { chargeUnconfirmed } from './billing-collect.ts';
import { attemptCharge, attemptCreateProfile, type ChargeEnv } from './charge-gate.ts';
import { resolveChargeGateway } from './authorize.ts';
import { addDays, merchantAccountFor, stepCadence, type Cadence } from './billing.ts';
import { cadenceOf } from './billing-plan.ts';
import { ensureBillingSchedule } from './billing-schedule.ts';
import { profileFromTransaction } from './enroll-card.ts';
import { saveStudent } from './enroll-household.ts';
import { splitName } from './names.ts';
import { loadWaiverText, isExampleText, type WaiverTemplate } from './waiver-text.ts';
import { withTx } from './query.ts';
import { saveLedger } from './daily-recurring-billing.ts';
import { randomUUID } from 'node:crypto';
import { storeSignedRecords } from './waiver-routes.ts';
import { sha256Hex } from './waiver-record.ts';
import { parentFamilies, PARENT_ONLY } from './member-payment-methods.ts';
import { lookupParentByEmail } from './parent-identity.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import type { FollowUpDeps } from './payment-followup.ts';
import { addPaymentTask, closePaymentTask } from './payment-tasks.ts';
import { recordGatewayPayment } from './payments-ledger.ts';
import { assertUuid } from './query.ts';
import { emailSaleReceipt, type ReceiptStatus } from './sale-receipt.ts';
import { platformRoleOf } from './scope.ts';
import { assertSwitch } from './staff-access.ts';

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

/** Memberships are sold online at the four LVLUP schools. Go Ninja is session-based and never enrolls here. */
const ONLINE_SCHOOLS = new Set(['waunakee', 'eastmad', 'verona', 'deforest']);

/**
 * How many tries are let through. All of them are counted in the database (public_rate_events),
 * so no Worker setting is needed. A school's own counts are checked last, so one visitor who is
 * already refused cannot use them up for everybody else.
 */
export const ENROLL_LIMITS = {
  /** Checkout tries from one visitor: an hour, a day. */
  visitorHour: 6, visitorDay: 12,
  /** Checkout tries for one email: an hour, a day. */
  emailHour: 5, emailDay: 8,
  /** Checkout tries at one school in an hour. Over it, the school waits out the hour. */
  schoolHour: 10,
  /** Checkout tries at one school in a day. At this count online enrollment closes there for the rest of the day and staff are told. */
  schoolDay: 30,
  /** Cards that were declined or refused at one school in an hour. At this count paying online pauses there and staff are told. */
  declinesHour: 5,
  /** Price checks from one visitor in ten minutes, and the ones that try a coupon code in an hour. */
  quoteVisitorTen: 40, couponVisitorHour: 8,
  /** Price checks at one school in an hour, and the ones that try a coupon code. */
  quoteSchoolHour: 600, couponSchoolHour: 40,
  /** Page loads (card form settings, waiver wording) from one visitor in ten minutes, and at one school in an hour. */
  pageVisitorTen: 40, pageSchoolHour: 900,
  /** Times in an hour Authorize.net is asked for a school's card form key. */
  cardFormHour: 4,
} as const;
const HOUR = 3600;
const DAY = 86400;
/** How long a card form key read from Authorize.net is used before it is read again. */
const CARD_FORM_MINUTES = 60;
/** A payment that has had no answer for this long is no longer "being taken right now". */
const STUCK_MINUTES = 10;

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

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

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

const NOT_OPEN = 'Online enrollment is not open yet. Nothing was charged.';

/** The one answer every route here gives while the switch is off. It says nothing about any school, price, or family. */
function closedAnswer(): { status: number; body: unknown } {
  return { status: 200, body: { enabled: false, checkoutEnabled: false, disabled: true, persisted: false, charged: false, message: NOT_OPEN } };
}

function onlineSchool(value: unknown): string {
  const school = str(value, 40);
  if (!ONLINE_SCHOOLS.has(school)) throw new CrmError(400, 'bad_location', 'Please choose a school.');
  return school;
}

/**
 * One answer for everything that depends on who the family is: the email already has a record, the
 * sign-in belongs to another family, the student already trains here, or a payment for this student
 * is still being confirmed. The same status, code, and words, so the form cannot be used to ask
 * whether an email or a child is known to the school.
 */
const notOnline = () => new CrmError(409, 'enroll_not_online',
  'We could not finish this enrollment online, and nothing was charged just now. If you already paid, do not pay again: the school will confirm it. If your family already trains with us, sign in to the member portal first, or email the school.');

type Caller = { clientIp?: string; visitor?: string };

/**
 * Who is asking: the caller's own address, and the one the website passes on. Any Worker can send
 * that header, so it only ever adds a limit. A call through the website's address that does not say
 * who is behind it shares one small limit with every other call like it.
 */
function callers({ clientIp, visitor }: Caller): string[] {
  const direct = String(clientIp || '').trim();
  const passed = String(visitor || '').trim().slice(0, 60);
  const out = [...new Set([direct === WEBSITE_PROXY_IP ? '' : direct, passed])].filter(Boolean);
  return out.length || !direct ? out : ['unknown visitor'];
}

async function limitVisitor(pool: SqlPool, env: PublicGuardEnv, who: Caller, endpoint: string, limit: number, windowSec: number): Promise<void> {
  for (const ip of callers(who)) await assertRateLimit(pool as unknown as Sql, env, { ip, endpoint: `enroll:${endpoint}`, limit, windowSec });
}

const limitSchool = (pool: SqlPool, env: PublicGuardEnv, school: string, endpoint: string, limit: number, windowSec = HOUR) =>
  assertRateLimit(pool as unknown as Sql, env, { ip: school, endpoint: `enroll:${endpoint}`, limit, windowSec });

/** Counted with the visitor limits, in the same table. A count that cannot be read closes the route: this is a money path. */
async function countOf(pool: SqlPool, bucket: string, seconds: number): Promise<number> {
  try {
    const row = (await pool.query(
      `select count(*)::int as n from public_rate_events where bucket_key = $1 and created_at > now() - ($2 || ' seconds')::interval`,
      [bucket, String(seconds)],
    )).rows[0] as { n?: number } | undefined;
    return Number(row?.n) || 0;
  } catch {
    throw new CrmError(503, 'rate_check_failed', 'Please try again in a moment.');
  }
}

async function countOne(pool: SqlPool, bucket: string): Promise<void> {
  try {
    await pool.query(`insert into public_rate_events (bucket_key) values ($1)`, [bucket]);
    await pool.query(`delete from public_rate_events where bucket_key = $1 and created_at < now() - interval '2 days'`, [bucket]);
  } catch {
    throw new CrmError(503, 'rate_check_failed', 'Please try again in a moment.');
  }
}

const dayBucket = (school: string, day: string) => `enroll:school-day|${school}:${day}`;
const declineBucket = (school: string) => `enroll:declines|${school}`;
const CLOSED_TODAY = 'Online enrollment is closed for today at this school. Nothing was charged. Please email the school.';
const PAUSED = 'Paying online is paused for a little while at this school. Nothing was charged. Please email the school.';

/** A note for the people who look after payments at this school. Never stops an enrollment answer: the family already has theirs. */
async function tellStaff(pool: SqlPool, task: { key: string; school: string; memberId?: string | null; invoiceNumber?: string; title: string; body: string }): Promise<void> {
  try {
    await addPaymentTask(pool as unknown as Queryable, { key: task.key, locationId: task.school, memberId: task.memberId ?? null, invoiceNumber: task.invoiceNumber ?? '', title: task.title, body: task.body });
  } catch (err) {
    console.error(JSON.stringify({ event: 'online_enroll_task_failed', key: task.key.split(':')[0], message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  }
}

/** Has this school reached its count for today, or too many refused cards in the last hour? Read only. */
async function schoolShut(pool: SqlPool, school: string): Promise<string | null> {
  if (await countOf(pool, dayBucket(school, chicagoToday()), DAY) >= ENROLL_LIMITS.schoolDay) return CLOSED_TODAY;
  if (await countOf(pool, declineBucket(school), HOUR) >= ENROLL_LIMITS.declinesHour) return PAUSED;
  return null;
}

/** Count this checkout try for the visitor and the email. First of all, so a try that is refused for any reason still counts. */
async function countVisitorTry(pool: SqlPool, env: PublicGuardEnv, who: Caller, email: string): Promise<void> {
  await limitVisitor(pool, env, who, 'pay', ENROLL_LIMITS.visitorHour, HOUR);
  await limitVisitor(pool, env, who, 'pay:day', ENROLL_LIMITS.visitorDay, DAY);
  await assertRateLimit(pool as unknown as Sql, env, { ip: email, endpoint: 'enroll:pay:email', limit: ENROLL_LIMITS.emailHour, windowSec: HOUR });
  await assertRateLimit(pool as unknown as Sql, env, { ip: email, endpoint: 'enroll:pay:email:day', limit: ENROLL_LIMITS.emailDay, windowSec: DAY });
}

/**
 * Count this checkout try for the school, once the form itself is whole. Done before anything is
 * looked up about the family, so a refused try costs the same whoever it names.
 */
async function countSchoolTry(pool: SqlPool, env: PublicGuardEnv, school: string): Promise<void> {
  const today = chicagoToday();
  if (await countOf(pool, declineBucket(school), HOUR) >= ENROLL_LIMITS.declinesHour) {
    await tellStaff(pool, {
      key: `online-enroll-paused:${school}:${today}`, school, title: 'Online enrollment paused itself',
      body: `${ENROLL_LIMITS.declinesHour} cards were declined or refused on the online enrollment page within an hour, so paying there is paused until an hour has passed without that many. Nothing was charged by those tries. Look at the declined transactions in Authorize.net if this was not expected.`,
    });
    throw new CrmError(429, 'enroll_paused', PAUSED);
  }
  if (await countOf(pool, dayBucket(school, today), DAY) >= ENROLL_LIMITS.schoolDay) {
    await tellStaff(pool, {
      key: `online-enroll-closed:${school}:${today}`, school, title: 'Online enrollment closed itself for today',
      body: `${ENROLL_LIMITS.schoolDay} enrollment payments were tried on the website today, which is the most let through in one day. Online enrollment is closed at this school until tomorrow. Families who ask can enroll at the desk. If this was not real families, tell the owner.`,
    });
    throw new CrmError(429, 'enroll_closed_today', CLOSED_TODAY);
  }
  await limitSchool(pool, env, school, 'pay:school', ENROLL_LIMITS.schoolHour);
  await countOne(pool, dayBucket(school, today));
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

/**
 * The price the family was shown has to be the price of the row that would be charged. The
 * checkout always asks for it: a page that does not say what it showed is refused, so a price
 * that changed between the page and the payment is never charged unseen.
 */
function assertDisplayedPrice(body: Record<string, unknown>, listCents: number, required = false): void {
  if (body.displayedListCents == null && body.displayed_list_cents == null) {
    if (required) throw new CrmError(409, 'price_changed', 'The membership price could not be confirmed. Refresh the page and try again. Nothing was charged.');
    return;
  }
  const shown = Number(body.displayedListCents ?? body.displayed_list_cents);
  if (!Number.isInteger(shown) || shown !== listCents) {
    throw new CrmError(409, 'price_changed', 'The membership price changed. Refresh the page and try again.');
  }
}

export async function quotePublicEnrollment(input: {
  body: Record<string, unknown>;
  pool: SqlPool;
  familyId?: string | null;
  /** The checkout: the page has to say which price it showed. */
  priceRequired?: boolean;
}): Promise<Record<string, unknown>> {
  if (findCardPayload(input.body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted here.');
  if (input.body.amountCents != null || input.body.priceCents != null || input.body.dueTodayCents != null) {
    throw new CrmError(400, 'price_not_accepted', 'The price comes from the school catalog.');
  }
  const school = onlineSchool(input.body.school ?? input.body.locationId);
  const planId = str(input.body.planId ?? input.body.plan_id, 64);
  if (!planId) throw new CrmError(400, 'no_plan', 'Please choose a membership.');
  const plan = await loadPublicPlan(input.pool as unknown as Sql, school, planId);
  // A price can be asked for before the birthday is typed. The checkout itself needs it.
  await assertThreeXAge(input.pool as unknown as Sql, { planId, students: [{ name: '', birthDate: birthOf(input.body) }], audience: 'family', noBirth: 'allow' });
  const listCents = Math.max(0, Number(plan.amount_cents) || 0);
  assertDisplayedPrice(input.body, listCents, input.priceRequired === true);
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

/**
 * The family of whoever is signed in. `other` is true when the email typed in belongs to a different
 * family. Nothing is thrown for that: the caller gives the same answer as for any family it cannot use.
 */
async function signedInFamily(pool: SqlPool, verifySession: (() => Promise<Actor>) | undefined, email: string): Promise<{ familyId: string | null; other: boolean; actor?: Actor }> {
  if (!verifySession) return { familyId: null, other: false };
  const actor = await verifySession();
  if (actor.role !== 'guardian' && actor.role !== 'member') return { familyId: null, other: false };
  const match = await lookupParentByEmail(pool as unknown as { query: Sql['query'] }, actor.email || email);
  const familyId = match?.familyIds.find(id => actor.familyIds.includes(id)) || actor.familyIds[0] || '';
  if (!familyId) return { familyId: null, other: false };
  const found = await familyForEmail(pool as unknown as Sql, email);
  if (found && found.familyId !== familyId) return { familyId: null, other: true };
  return { familyId, other: false, actor };
}

/**
 * Enrolling here keeps a card and starts tuition, and that is for a parent. Somebody who was only given a
 * sign-in, or a student whose parent is on the account, does not. An adult who trains on an account with
 * no parent on it pays for themself.
 */
async function mayStartTuition(pool: SqlPool, actor: Actor, familyId: string): Promise<boolean> {
  return (await parentFamilies(pool, actor)).includes(familyId)
    || !(await pool.query(`select 1 from guardian_families where family_id = $1 limit 1`, [familyId])).rows[0];
}
/** Published membership waiver for this school. */
export async function loadMembershipWaiver(db: Sql, school: string): Promise<WaiverTemplate> {
  const templates = await loadWaiverText(db, school);
  const wanted = templates.find(row => row.code === 'lvlup_membership') || templates[0];
  if (!wanted || !wanted.versions.length) throw new CrmError(404, 'waiver_missing', 'The membership waiver is not ready yet.');
  return wanted;
}

type SchoolAccount = { tuitionOn: boolean; paused: boolean; capCents: number | null; environment: string; hasOwnKey: boolean };

/** The school's card account as billing settings left it. Null when the school has none, and then nothing is charged for it. */
async function schoolAccount(pool: SqlPool, school: string): Promise<SchoolAccount | null> {
  const merchant = merchantAccountFor(school).merchantLocationId;
  const row = (await pool.query(
    `select tuition_billing_on, billing_paused, billing_day_cap_cents, environment, (coalesce(client_key, '') <> '') as has_key
       from merchant_accounts where location_id = $1`,
    [merchant],
  )).rows[0] as { tuition_billing_on?: boolean; billing_paused?: boolean; billing_day_cap_cents?: number | null; environment?: string | null; has_key?: boolean } | undefined;
  if (!row) return null;
  return {
    tuitionOn: row.tuition_billing_on === true, paused: row.billing_paused === true,
    capCents: row.billing_day_cap_cents == null ? null : Number(row.billing_day_cap_cents),
    environment: String(row.environment || '').toLowerCase(), hasOwnKey: row.has_key === true,
  };
}

/**
 * A school takes an online enrollment only when the CRM already bills its tuition: the card account
 * exists, tuition billing is on, payments are not paused, and the account's sandbox or live setting
 * matches where this Worker sends charges. Otherwise nothing is charged.
 */
async function assertSchoolReady(pool: SqlPool, env: PublicCheckoutEnv, school: string): Promise<SchoolAccount> {
  const account = await schoolAccount(pool, school);
  if (!account) throw new CrmError(409, 'school_not_ready', 'Online enrollment is not set up for this school. Nothing was charged.');
  if (account.paused) throw new CrmError(409, 'school_paused', 'Payments are paused for this school. Nothing was charged.');
  if (!account.tuitionOn) throw new CrmError(409, 'tuition_billing_off', 'Tuition billing is off for this school. Nothing was charged.');
  if (account.environment && account.environment !== resolveChargeGateway(env).mode) {
    throw new CrmError(409, 'school_not_ready', 'Online enrollment is not set up for this school. Nothing was charged.');
  }
  return account;
}

/**
 * The school's "most to charge in one day" limit, as billing settings store it. What the morning
 * run took today and the other online enrollments of today count against it, and so does a payment
 * that has no answer yet. A payment that would go over is not tried, and staff are told.
 */
async function assertUnderDayCap(pool: SqlPool, school: string, account: SchoolAccount, dueCents: number, key: string): Promise<void> {
  if (account.capCents == null || dueCents <= 0) return;
  const merchant = merchantAccountFor(school).merchantLocationId;
  const today = chicagoToday();
  const account_of = (alias: string) => `coalesce((select mr.merchant_location_id from merchant_routes mr where mr.location_id = ${alias}.location_id), ${alias}.location_id)`;
  const used = Number((await pool.query(
    `select coalesce((select sum(i.total_cents) from recurring_billing_items i
                       where i.live_claim and i.status in ('planned', 'charged', 'unconfirmed')
                         and (i.attempted_at at time zone 'America/Chicago')::date = $2::date and ${account_of('i')} = $1), 0)
          + coalesce((select sum(x.total_cents) from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id
                       where x.status in ('planned', 'paid', 'unconfirmed')
                         and (x.attempted_at at time zone 'America/Chicago')::date = $2::date and ${account_of('i')} = $1), 0)
          + coalesce((select sum(c.amount_cents) from public_enroll_checkouts c
                       where c.idempotency_key <> $3 and c.status in ('pending', 'charged', 'unclear', 'reconcile')
                         and (c.created_at at time zone 'America/Chicago')::date = $2::date and ${account_of('c')} = $1), 0) as used`,
    [merchant, today, key],
  )).rows[0]?.used || 0);
  if (used + dueCents <= account.capCents) return;
  await tellStaff(pool, {
    key: `online-enroll-over-limit:${school}:${today}`, school, title: 'Online enrollment stopped at the daily limit',
    body: `A family tried to enroll online and pay ${dollars(dueCents)}. That would go over this school's limit for one day (${dollars(account.capCents)}, with ${dollars(used)} already taken or being taken today), so the card was not tried and nothing was charged. Raise the limit in billing settings, or enroll the family at the desk.`,
  });
  throw new CrmError(409, 'over_day_limit', 'Online enrollment cannot take this payment today. Nothing was charged. Please email the school.');
}

type CardForm = { apiLoginId: string; clientKey: string; environment: 'sandbox' | 'live'; ok: boolean };

/**
 * What the browser needs to turn a card into a one-time token. A key saved with the school's card
 * account is used as it is. Otherwise Authorize.net is asked for it, and the answer is kept for an
 * hour, so a visitor loading the page does not make this Worker call Authorize.net each time. That
 * call is also counted: a few times an hour for one school, however many visitors there are.
 * The login id and this key are public values. The transaction key is never read here.
 */
async function cardForm(pool: SqlPool, env: PublicCheckoutEnv, school: string, account: SchoolAccount, load: typeof loadAcceptPublicConfig): Promise<CardForm> {
  const merchant = merchantAccountFor(school).merchantLocationId;
  const fresh = (config: { apiLoginId: string; clientKey: string; environment: string; clientKeyConfigured: boolean }): CardForm =>
    ({ apiLoginId: config.apiLoginId, clientKey: config.clientKey, environment: config.environment === 'live' ? 'live' : 'sandbox', ok: config.clientKeyConfigured });
  if (account.hasOwnKey) return fresh(await load(pool as unknown as Sql, env, school));
  const wanted = account.environment === 'live' || account.environment === 'sandbox' ? account.environment : null;
  let kept: (CardForm & { old: boolean }) | null = null;
  try {
    const row = (await pool.query(
      `select api_login_id, client_key, environment, fetched_at < now() - ($2 || ' minutes')::interval as old
         from public_enroll_card_forms where merchant_location_id = $1`,
      [merchant, String(CARD_FORM_MINUTES)],
    )).rows[0] as { api_login_id?: string; client_key?: string; environment?: string; old?: boolean } | undefined;
    if (row?.client_key && row.api_login_id && (!wanted || row.environment === wanted)) {
      kept = { apiLoginId: String(row.api_login_id), clientKey: String(row.client_key), environment: row.environment === 'live' ? 'live' : 'sandbox', ok: true, old: row.old === true };
    }
  } catch { /* No kept answer. Authorize.net is asked, within its own count. */ }
  if (kept && !kept.old) return kept;
  const none: CardForm = kept || { apiLoginId: '', clientKey: '', environment: wanted === 'live' ? 'live' : 'sandbox', ok: false };
  const bucket = `enroll:card-form|${merchant}`;
  if (await countOf(pool, bucket, HOUR) >= ENROLL_LIMITS.cardFormHour) return none;
  await countOne(pool, bucket);
  const asked = fresh(await load(pool as unknown as Sql, env, school));
  if (!asked.ok) return none;
  try {
    await pool.query(
      `insert into public_enroll_card_forms (merchant_location_id, api_login_id, client_key, environment, fetched_at)
       values ($1, $2, $3, $4, now())
       on conflict (merchant_location_id) do update
         set api_login_id = excluded.api_login_id, client_key = excluded.client_key, environment = excluded.environment, fetched_at = now()`,
      [merchant, asked.apiLoginId, asked.clientKey, asked.environment],
    );
  } catch { /* Not kept. The next page load asks again, within the count. */ }
  return asked;
}

export async function handlePublicEnrollAccept(input: {
  search: URLSearchParams;
  pool: SqlPool;
  env: PublicCheckoutEnv;
  clientIp?: string;
  visitor?: string;
  /** Injected in tests. */
  loadCardForm?: typeof loadAcceptPublicConfig;
}): Promise<{ status: number; body: unknown }> {
  if (!(await publicEnrollCheckoutEnabled(input.pool))) return closedAnswer();
  const school = onlineSchool(input.search.get('school') || input.search.get('locationId'));
  await limitVisitor(input.pool, input.env, input, 'page', ENROLL_LIMITS.pageVisitorTen, 600);
  await limitSchool(input.pool, input.env, school, 'page:school', ENROLL_LIMITS.pageSchoolHour);
  const notTaking = (message: string) => ({
    status: 200,
    body: { school, environment: 'sandbox', apiLoginId: '', clientKey: '', clientKeyConfigured: false, checkoutEnabled: false, message, charged: false },
  });
  const account = await schoolAccount(input.pool, school);
  if (!account || !account.tuitionOn || account.paused) return notTaking('Online enrollment is not open at this school right now. Nothing was charged.');
  const shut = await schoolShut(input.pool, school);
  if (shut) return notTaking(shut);
  const form = await cardForm(input.pool, input.env, school, account, input.loadCardForm || loadAcceptPublicConfig);
  return {
    status: 200,
    body: {
      school,
      environment: form.environment,
      apiLoginId: form.ok ? form.apiLoginId : '',
      clientKey: form.ok ? form.clientKey : '',
      clientKeyConfigured: form.ok,
      checkoutEnabled: true,
      message: form.ok ? null : 'Card entry is not set up for this school yet.',
      charged: false,
    },
  };
}

export async function handlePublicEnrollQuote(input: {
  body: Record<string, unknown>;
  pool: SqlPool;
  env: PublicCheckoutEnv;
  clientIp?: string;
  visitor?: string;
  authorization?: string;
  verifySession?: () => Promise<Actor>;
}): Promise<{ status: number; body: unknown }> {
  if (findCardPayload(input.body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted here.');
  if (!(await publicEnrollCheckoutEnabled(input.pool))) return closedAnswer();
  const school = onlineSchool(input.body.school ?? input.body.locationId);
  // A coupon code is a guess that can be repeated, so it has a much smaller count of its own.
  const coupon = str(input.body.coupon ?? input.body.promoCode ?? input.body.code, 40);
  await limitVisitor(input.pool, input.env, input, 'quote', ENROLL_LIMITS.quoteVisitorTen, 600);
  if (coupon) await limitVisitor(input.pool, input.env, input, 'coupon', ENROLL_LIMITS.couponVisitorHour, HOUR);
  await limitSchool(input.pool, input.env, school, 'quote:school', ENROLL_LIMITS.quoteSchoolHour);
  if (coupon) await limitSchool(input.pool, input.env, school, 'coupon:school', ENROLL_LIMITS.couponSchoolHour);
  const email = str(input.body.email, 200).toLowerCase();
  // A sign-in for another family changes nothing here: the price is the public one, as for anybody.
  const familyId = email.includes('@') ? (await signedInFamily(input.pool, input.verifySession, email)).familyId : null;
  const quote = await quotePublicEnrollment({ body: input.body, pool: input.pool, familyId });
  return { status: 200, body: { ...quote, signedIn: Boolean(familyId), checkoutEnabled: true, charged: false } };
}

type Signed = { signer: string; guardian: string; relationship: string; minor: boolean; versionId: string; versionNumber: number; text: string; title: string; drawn: string };

/** What the family typed, kept with the checkout until it is settled, so staff can finish it without asking again. Never the card token. */
type SavedRequest = {
  guardianName: string;
  childName: string;
  birthDate: string | null;
  makeDefault: boolean;
  familyId: string | null;
  quote: Record<string, unknown>;
  waiver: Signed;
  ip: string;
  userAgent: string;
  /** The code of the family that sent them. */
  referral?: string;
};

const checkTask = (key: string) => `online-enroll-check:${key}`;
const invoiceOf = (key: string) => ('en' + key).slice(0, 20);

export async function handlePublicEnrollCheckout(input: {
  body: Record<string, unknown>;
  pool: SqlPool;
  env: PublicCheckoutEnv;
  clientIp?: string;
  visitor?: string;
  userAgent?: string;
  authorization?: string;
  verifySession?: () => Promise<Actor>;
  vault?: typeof attemptCreateProfile;
  charge?: typeof attemptCharge;
  cardFromPayment?: typeof profileFromTransaction;
  followUp?: FollowUpDeps;
}): Promise<{ status: number; body: unknown }> {
  if (findCardPayload(input.body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. Use Accept.js.');
  if (!(await publicEnrollCheckoutEnabled(input.pool))) return closedAnswer();
  const { body, pool, env } = input;
  const school = onlineSchool(body.school ?? body.locationId);
  const ip = String(input.clientIp || '');
  await assertCaptcha(env, str(body.turnstileToken ?? body.captchaToken, 4000), ip);
  const email = str(body.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new CrmError(400, 'bad_email', 'Please enter a valid email.');
  const guardianName = str(body.guardianName ?? body.name, 160);
  if (!guardianName) throw new CrmError(400, 'bad_guardian', 'Please enter your name.');
  const childName = str(body.childName, 160);
  if (!childName) throw new CrmError(400, 'bad_student', 'Please enter the student’s name.');
  const key = str(body.idempotencyKey, 80);
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(key)) throw new CrmError(400, 'idempotency_required', 'Please try that enrollment again.');
  // The same press again, such as a double click. Its key is a secret of that browser, and it has to be for the same form.
  const prior = await readCheckout(pool, key);
  if (prior && (prior.email !== email || prior.location_id !== school)) throw new CrmError(409, 'key_in_use', 'Refresh the page and start again. Nothing was charged.');
  if (prior && prior.status !== 'declined') return replayCheckout(prior);

  await countVisitorTry(pool, env, input, email);
  // Everything about the form itself and the school is checked next. None of it depends on who the family is.
  // Before a card is touched: Standard 3x needs a birth date that says 8 or older.
  await assertThreeXAge(pool as unknown as Sql, { planId: str(body.planId ?? body.plan_id, 64), students: [{ name: childName, birthDate: birthOf(body) }], audience: 'family', noBirth: 'refuse' });
  const publicQuote = await quotePublicEnrollment({ body, pool, familyId: null, priceRequired: true });
  const waiver = await assertWaiver(pool, school, body, Number(str(body.childAge, 3)));
  const opaque = readOpaqueData(body);
  const account = await assertSchoolReady(pool, env, school);
  await assertUnderDayCap(pool, school, account, Number(publicQuote.dueTodayCents) || 0, key);
  await countSchoolTry(pool, env, school);

  // From here the answer depends on the family, and there is one answer for all of it.
  const signed = await signedInFamily(pool, input.verifySession, email);
  if (signed.other) throw notOnline();
  const familyId = signed.familyId;
  if (familyId && signed.actor && !await mayStartTuition(pool, signed.actor, familyId)) {
    throw new CrmError(403, 'parent_only', `${PARENT_ONLY} Ask them to enroll online, or call the front desk. Nothing was charged.`);
  }
  const existing = await familyForEmail(pool as unknown as Sql, email);
  if (existing && existing.familyId !== familyId) throw notOnline();
  await assertStudentCanEnroll(pool, school, email, childName, familyId);
  const quote = familyId ? await quotePublicEnrollment({ body, pool, familyId, priceRequired: true }) : publicQuote;
  let chargedQuote: Record<string, unknown> = { ...quote, dueTodayCents: Number(quote.dueTodayCents) || 0 };
  if (!familyId) {
    const plan = await loadPublicPlan(pool as unknown as Sql, school, String(quote.planId));
    const after = Math.max(0, Number(quote.listCents) - Number(quote.couponCents || 0));
    const answer = await introAnswer(pool, school, plan, after, body, null);
    const credit = answer?.code === 'given' ? Math.min(answer.creditCents, after) : 0;
    const follow = Boolean(answer && answer.code !== 'given' && answer.code !== 'off' && answer.code !== 'not_first' && answer.code !== 'already_given' && answer.code !== 'other_day' && answer.code !== 'free' && Number(quote.introOfferCents) > 0);
    chargedQuote = { ...chargedQuote, introCreditCents: credit, introCreditFullCents: answer?.code === 'given' ? answer.creditCents : 0, introFollowUp: follow, dueTodayCents: Math.max(0, after - credit) };
  }
  const due = Number(chargedQuote.dueTodayCents) || 0;
  const request: SavedRequest = {
    guardianName, childName, birthDate: birthOf(body), makeDefault: body.makeDefault === true, familyId,
    quote: chargedQuote, waiver, ip: ip || '192.0.2.1', userAgent: String(input.userAgent || 'unknown').slice(0, 300),
    ...(cleanCode(body.referralCode) ? { referral: cleanCode(body.referralCode)! } : {}),
  };
  try {
    await claimCheckout(pool, key, school, email, childName, due, prior?.status === 'declined', request);
  } catch (err) {
    // Another payment for this student is still open. That is the family's own state, so it gets the one answer.
    if (err instanceof CrmError && err.code === 'checkout_open') throw notOnline();
    throw err;
  }
  const facts = { key, school, email, childName, due, paidOn: chicagoToday() };
  if (due > 0) {
    // Written down before the card is touched. If this Worker stops half way, the note is what is left, and it stays until a person closes it.
    try {
      await addPaymentTask(pool as unknown as Queryable, {
        key: checkTask(key), locationId: school, memberId: null, invoiceNumber: invoiceOf(key), title: 'Online enrollment payment being taken',
        body: `${childName} is enrolling online and ${dollars(due)} is being charged (invoice ${invoiceOf(key)}). This note closes by itself when the answer arrives. If it is still here after ${STUCK_MINUTES} minutes, look up that invoice in Authorize.net, then say below whether it was paid. Do not enroll this student at the desk before that: the desk would bill them again.`,
      });
    } catch {
      await finishCheckout(pool, key, 'failed', { message: 'The payment was not started.' }, '').catch(() => undefined);
      throw new CrmError(503, 'try_again', 'Please try again in a moment. Nothing was charged.');
    }
  }

  let transactionId = '';
  let tried = false;
  try {
    if (Number(quote.couponCents) > 0 && quote.couponId) {
      await reserveCoupon(pool, String(quote.couponId), key, Number(quote.couponCents), familyId);
    }
    const paid = await takePayment({
      env, school, key, email, opaque, due, vault: input.vault, charge: input.charge, cardFromPayment: input.cardFromPayment,
      onTry: () => { tried = true; },
      onCharged: async (id) => {
        transactionId = id;
        await markCharged(pool, key, id);
      },
      onCard: card => markCard(pool, key, card),
    });
    const saved = await saveEnrollment(pool, { ...facts, request, transactionId, card: paid.card, at: new Date() });
    const responseBody = {
      enabled: true,
      persisted: true,
      charged: due > 0,
      transactionId: transactionId || null,
      quote: chargedQuote,
      message: due > 0 ? 'Enrollment is complete.' : 'Enrollment is saved. The first payment was $0.',
    };
    // The enrollment is saved. Nothing after this may make it look unsaved.
    await finishCheckout(pool, key, 'charged', responseBody, transactionId).catch(err => logAfter('finish', err));
    if (chargedQuote.introFollowUp) await markIntroFollowUp(pool, key).catch(err => logAfter('intro', err));
    await afterSaved(pool, input.followUp, { ...facts, transactionId, card: paid.card, brand: paid.brand, last4: paid.last4 }, saved).catch(err => logAfter('after', err));
    return { status: 201, body: responseBody };
  } catch (err) {
    if (transactionId) {
      const responseBody = {
        enabled: true,
        persisted: false,
        charged: true,
        reconcile: true,
        transactionId,
        quote: chargedQuote,
        message: 'The payment went through, but enrollment was not saved. Do not pay again. The school will finish this enrollment.',
      };
      if (chargedQuote.introFollowUp) await markIntroFollowUp(pool, key).catch(() => undefined);
      await finishCheckout(pool, key, 'reconcile', responseBody, transactionId);
      await rewordCheckTask(pool, facts, 'Online enrollment paid but not saved',
        `${childName} paid ${dollars(due)} online (Authorize.net transaction ${transactionId}, invoice ${invoiceOf(key)}). The payment went through, but the membership was not saved. Press "It was paid: finish enrollment" below. Do not enroll this student at the desk: the desk would bill them again.`);
      return { status: 202, body: responseBody };
    }
    if (tried && chargeUnconfirmed(err)) {
      const heldId = err instanceof CrmError ? String(err.details?.transactionId || '') : '';
      const responseBody = { enabled: true, persisted: false, charged: false, unclear: true, transactionId: heldId || null, quote: chargedQuote, message: 'The payment answer did not come back. Do not pay again. The school will confirm whether it went through.' };
      await finishCheckout(pool, key, 'unclear', responseBody, heldId);
      await rewordCheckTask(pool, facts, 'Online enrollment payment with no clear answer',
        `${childName} tried to enroll online and pay ${dollars(due)} (invoice ${invoiceOf(key)}${heldId ? `, Authorize.net transaction ${heldId}` : ''}). No clear answer came back, so the card may or may not have been charged. Look up that invoice in Authorize.net. If it was paid, press "It was paid: finish enrollment" below${heldId ? '' : ' and give the transaction ID'}. If it was not, press "Not paid, or given back". Do not enroll this student at the desk before that: the desk would bill them again.`);
      return { status: 202, body: responseBody };
    }
    if (Number(quote.couponCents) > 0) await releaseCoupon(pool, key).catch(() => undefined);
    if (tried) {
      // Authorize.net answered, and the answer was no. Counted, so many refused cards in a row pause this school.
      await countOne(pool, declineBucket(school)).catch(() => undefined);
      const responseBody = { enabled: true, persisted: false, charged: false, declined: true, quote: chargedQuote, message: 'The card was declined. Nothing was enrolled. You can try a different card.' };
      await finishCheckout(pool, key, 'declined', responseBody, '');
      await closePaymentTask(pool as unknown as Queryable, checkTask(key)).catch(() => undefined);
      return { status: 402, body: responseBody };
    }
    await finishCheckout(pool, key, 'failed', { message: err instanceof Error ? err.message : 'Enrollment failed.' }, '');
    await closePaymentTask(pool as unknown as Queryable, checkTask(key)).catch(() => undefined);
    throw err;
  }
}

const logAfter = (step: string, err: unknown) =>
  console.error(JSON.stringify({ event: 'online_enroll_after_save_failed', step, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));

/** The note written before the charge now says what happened. If a person already closed it, a second note says it. */
async function rewordCheckTask(pool: SqlPool, facts: { key: string; school: string }, title: string, body: string): Promise<void> {
  try {
    const changed = await pool.query(
      `update billing_staff_tasks set title = $2, body = $3 where idempotency_key = $1 and status = 'open'`,
      [checkTask(facts.key), title, body],
    );
    if (changed.rowCount) return;
  } catch (err) {
    logAfter('reword', err);
  }
  await tellStaff(pool, { key: `${checkTask(facts.key)}:again`, school: facts.school, invoiceNumber: invoiceOf(facts.key), title, body });
}

/** The type and last 4 come with the answer to the payment. Authorize.net does not say when the card expires. */
type CardOnFile = { customerProfileId: string; paymentProfileId: string; mode: 'sandbox' | 'live'; brand?: string | null; last4?: string | null };

/**
 * Take the first payment with the one-time token, and only then keep the card. A card that was
 * declined or refused is never stored. When nothing is due today there is no payment to keep the
 * card from, so the token itself is stored, which charges nothing.
 */
async function takePayment(input: {
  env: PublicCheckoutEnv;
  school: string;
  key: string;
  email: string;
  opaque: { dataDescriptor: string; dataValue: string };
  due: number;
  vault?: typeof attemptCreateProfile;
  charge?: typeof attemptCharge;
  cardFromPayment?: typeof profileFromTransaction;
  onTry: () => void;
  onCharged: (transactionId: string) => Promise<void>;
  onCard: (card: CardOnFile) => Promise<void>;
}): Promise<{ card: CardOnFile | null; brand: string | null; last4: string | null }> {
  const merchant = merchantAccountFor(input.school).merchantLocationId;
  const merchantCustomerId = ('en' + input.key.replace(/[^a-zA-Z0-9]/g, '')).slice(0, 20);
  const description = `enroll ${input.key}`.slice(0, 40);
  if (input.due <= 0) {
    const profile = await (input.vault || attemptCreateProfile)(input.env, {
      opaqueData: input.opaque, locationId: input.school, merchantLocationId: merchant, email: input.email, description, merchantCustomerId,
    });
    if (!profile.customerPaymentProfileId) throw new CrmError(502, 'vault_failed', 'The card could not be saved.');
    return { card: { customerProfileId: profile.customerProfileId, paymentProfileId: profile.customerPaymentProfileId, mode: profile.mode }, brand: null, last4: null };
  }
  input.onTry();
  const paid = await (input.charge || attemptCharge)(input.env, {
    opaqueData: input.opaque,
    amountCents: input.due,
    invoiceNumber: invoiceOf(input.key),
    locationId: input.school,
    merchantLocationId: merchant,
  });
  if (!paid.approved) throw new CrmError(402, 'charge_declined', 'The card was declined. Nothing was enrolled.', { responseCode: '2' });
  const transactionId = String(paid.transactionId || '');
  if (!transactionId) throw new CrmError(502, 'gateway_bad_response', 'The payment answer did not come back.');
  await input.onCharged(transactionId);
  let card: CardOnFile | null = null;
  try {
    const stored = await (input.cardFromPayment || profileFromTransaction)(input.env, { transactionId, merchantLocationId: merchant, email: input.email, description, merchantCustomerId });
    card = { ...stored, brand: paid.brand || null, last4: paid.last4 || null };
    await input.onCard(card).catch(() => undefined);
  } catch (err) {
    // The payment stands. Staff are told to ask the family for a card before the next bill.
    console.warn(JSON.stringify({ event: 'online_enroll_card_not_stored', code: err instanceof CrmError ? String(err.details?.gatewayCode || err.code) : 'unknown' }));
  }
  return { card, brand: paid.brand || null, last4: paid.last4 || null };
}

async function assertWaiver(pool: SqlPool, school: string, body: Record<string, unknown>, age: number): Promise<Signed> {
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

type Saved = { familyId: string; memberId: string; membershipId: string; planName: string; nextBillOn: string; scheduleCents: number };

/**
 * Write the enrollment down: family, student, membership, the schedule whose first bill is one
 * period after the payment, the paid first period, the waiver. One transaction, and no call to
 * Authorize.net. The checkout uses it right after the payment, and staff use it later for a payment
 * that was taken but not saved, so finishing never charges a second time.
 */
async function saveEnrollment(pool: SqlPool, input: {
  key: string;
  school: string;
  email: string;
  due: number;
  /** The day the money moved, America/Chicago. The first period starts here. */
  paidOn: string;
  request: SavedRequest;
  transactionId: string;
  card: CardOnFile | null;
  /** When the family pressed pay. The same-day intro credit is judged at this moment. */
  at: Date;
}): Promise<Saved> {
  const { school, request, paidOn: today, due, transactionId } = input;
  const quote = request.quote;
  const guardian = splitName(request.guardianName);
  const child = splitName(request.childName);
  const birthDate = request.birthDate;
  const merchant = merchantAccountFor(school).merchantLocationId;
  return withTx(pool, async client => {
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, ['public-enroll:' + input.email]);
    const again = await familyForEmail(client, input.email);
    if (again && again.familyId !== request.familyId) {
      throw new CrmError(409, 'sign_in_required', 'This family already has a record.');
    }
    const familyId = request.familyId || await createPublicFamily(client, { first: guardian.firstName, last: guardian.lastName, email: input.email });
    const student = await saveStudent(client, familyId, school, { first: child.firstName, last: child.lastName || guardian.lastName, birthDate });
    if (student.enrolledAt) throw new CrmError(409, 'already_member', 'That student already has a membership.');
    if (input.card) {
      await storeVaultedProfile(client, {
        familyId,
        merchantLocationId: merchant,
        customerProfileId: input.card.customerProfileId,
        paymentProfileId: input.card.paymentProfileId,
        methodType: 'card',
        brand: input.card.brand,
        last4: input.card.last4,
        environment: input.card.mode,
        isDefault: request.familyId ? request.makeDefault : true,
      });
    }
    const plan = await loadPublicPlan(client, school, String(quote.planId));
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
    const scheduleCents = Math.max(0, Number(quote.listCents) - Number(quote.familyDiscountCents || 0));
    await ensureBillingSchedule(client, { membershipId, amountCents: scheduleCents, cadence: String(plan.interval), firstBillOn: dates.nextBillOn });
    if (due > 0) {
      await saveLedger(client, {
        membershipId,
        locationId: school,
        dueOn: today,
        invoiceNumber: invoiceOf(input.key),
      }, { status: 'charged', amountCents: due, transactionId });
    }
    if (Number(quote.couponCents) > 0 && quote.couponId) {
      await redeemCoupon(client, String(quote.couponId), familyId, student.memberId, school, input.key, Number(quote.couponCents));
    }
    if (Number(quote.introCreditCents) > 0) {
      const ask: IntroAsk = {
        locationId: school, planName: plan.name, program: plan.program, amountCents: scheduleCents,
        memberId: student.memberId, familyId, guardianEmail: input.email,
        child: { first: child.firstName, last: child.lastName, birthDate },
        leadId: null, requestId: null, answer: null, who: 'parent', now: input.at, onlyStudent: true,
      };
      const fullCredit = Number(quote.introCreditFullCents || quote.introCreditCents);
      const answer = await decideIntro(client, ask, fullCredit);
      const applied = { ...answer, creditCents: Number(quote.introCreditCents) };
      await giveIntroCredit(client, applied, ask, { memberId: student.memberId, familyId, membershipId, firstPaymentOn: today, hasSchedule: true, by: 'website' });
      await client.query(
        `update tuition_credits set remaining_cents = greatest(0, remaining_cents - $2)
          where id = (select credit_id from intro_credits where membership_id = $1)`,
        [membershipId, Number(quote.introCreditCents)],
      );
    }
    await linkReferral(client, { familyId, memberId: student.memberId, locationId: school, email: input.email, code: request.referral, by: 'website' });
    const guardianId = String((await client.query(
      `select guardian_id from guardian_families where family_id = $1 limit 1`,
      [familyId],
    )).rows[0]?.guardian_id || '');
    const waiver = request.waiver;
    await client.query(
      `insert into waivers (family_id, member_id, location_id, signer_guardian_id, waiver_version, signed_on, minor)
       values ($1, $2, $3, $4, $5, $6::date, $7)`,
      [familyId, student.memberId, school, guardianId || null, waiver.versionId, today, waiver.minor],
    );
    await client.query(
      `insert into member_documents (family_id, member_id, kind, title, signed_on, signer_guardian_id, minor)
       values ($1, $2, 'waiver', $3, $4::date, $5, $6)`,
      [familyId, student.memberId, `${waiver.title}: ${waiver.signer}${waiver.minor ? ` / ${waiver.guardian} (${waiver.relationship})` : ''}`, today, guardianId || null, waiver.minor],
    );
    await storeSignedRecords(client, [{
      id: randomUUID(),
      templateCode: 'lvlup_membership',
      versionId: waiver.versionId,
      versionNumber: waiver.versionNumber,
      signedText: waiver.text,
      typedName: waiver.signer,
      drawnSignature: waiver.drawn,
      relationship: waiver.minor ? waiver.relationship : '',
      guardianName: waiver.minor ? waiver.guardian : '',
      participantId: student.memberId,
      participantName: [child.firstName, child.lastName || guardian.lastName].filter(Boolean).join(' '),
      minor: waiver.minor,
      signedAt: input.at.toISOString(),
      documentHash: sha256Hex(waiver.text),
      consentText: 'I agree',
      consentAccepted: true,
      subjectKind: 'membership',
      subjectId: student.memberId,
    }], { ip: request.ip, userAgent: request.userAgent });
    return { familyId, memberId: student.memberId, membershipId, planName: String(plan.name), nextBillOn: dates.nextBillOn, scheduleCents };
  });
}

const RECEIPT_WORDS: Partial<Record<ReceiptStatus, string>> = {
  sent: 'The receipt was emailed to the family.',
  off: 'No receipt was emailed: receipt emails are off.',
  no_email: 'No receipt was emailed: there is no address.',
  bounced: 'No receipt was emailed: the address does not accept email.',
};

/**
 * After the enrollment is saved: put the payment in the payments ledger, email the same receipt a
 * one-time purchase gets, and tell the school. The payment is tied to this membership and to the
 * day it paid for, so the morning run never takes it for the next bill.
 * Nothing here can undo the enrollment, and nothing here charges.
 */
async function afterSaved(pool: SqlPool, followUp: FollowUpDeps | undefined, paid: {
  key: string; school: string; email: string; childName: string; due: number; paidOn: string; transactionId: string;
  card: CardOnFile | null; brand?: string | null; last4?: string | null;
}, saved: Saved, by = 'Online'): Promise<void> {
  const db = pool as unknown as Queryable;
  let receipt: ReceiptStatus | null = null;
  if (paid.due > 0) {
    const { paymentRef } = await recordGatewayPayment(db, {
      claimKey: `online-enroll:${paid.key}`, locationId: paid.school, merchantLocationId: merchantAccountFor(paid.school).merchantLocationId,
      memberId: saved.memberId, familyId: saved.familyId, membershipId: saved.membershipId, paidOn: paid.paidOn, periodOn: paid.paidOn,
      method: 'card', transactionId: paid.transactionId, invoiceNumber: invoiceOf(paid.key),
      customerProfileId: paid.card?.customerProfileId ?? null, paymentProfileId: paid.card?.paymentProfileId ?? null,
      brand: paid.brand ?? null, last4: paid.last4 ?? null, source: 'one_off', recordedBy: by, note: 'Online enrollment, first payment',
      lines: [{ category: 'tuition', description: saved.planName, amountCents: paid.due }],
    });
    // The receipt every one-time purchase gets, through the same switches, to the address the family typed.
    receipt = await emailSaleReceipt(db, followUp, paymentRef, { sendKey: 'online-enroll', email: paid.email }, true);
  }
  await closePaymentTask(db, checkTask(paid.key));
  await closePaymentTask(db, `${checkTask(paid.key)}:again`);
  const receiptWords = paid.due > 0 ? ` ${RECEIPT_WORDS[receipt || 'not_sent'] || 'The receipt was not emailed. Email it from the payment.'}` : '';
  await tellStaff(pool, {
    key: `online-enroll-new:${paid.key}`, school: paid.school, memberId: saved.memberId, invoiceNumber: invoiceOf(paid.key), title: 'New online enrollment',
    body: `${paid.childName} enrolled online in ${saved.planName} and paid ${dollars(paid.due)} by card.${receiptWords} The next payment is ${dollars(saved.scheduleCents)} on ${saved.nextBillOn}. Nothing to fix: press Done when the family has been welcomed.`,
  });
  if (!paid.card) {
    await tellStaff(pool, {
      key: `online-enroll-no-card:${paid.key}`, school: paid.school, memberId: saved.memberId, invoiceNumber: invoiceOf(paid.key), title: 'Online enrollment has no saved card',
      body: `${paid.childName} enrolled online and the first payment went through, but the card was not saved for later. Ask the family to add a payment method before the next payment on ${saved.nextBillOn}.`,
    });
  }
}

/** Every answer that depends on the family is the one answer. See notOnline. */
async function assertStudentCanEnroll(pool: SqlPool, school: string, email: string, childName: string, familyId: string | null): Promise<void> {
  const open = (await pool.query(
    `select status from public_enroll_checkouts
      where location_id = $1 and lower(child_name) = lower($3)
        and (lower(email) = $2 or ($4::text is not null and request->>'familyId' = $4))
        and status in ('pending', 'unclear', 'reconcile')
      limit 1`,
    [school, email, childName, familyId],
  )).rows[0];
  if (open) throw notOnline();
  const first = childName.trim().split(/\s+/)[0] || '';
  // Somebody signed in is asked about by their family, whatever email they typed: it may be nobody's yet. In that
  // family a membership at any of our schools counts, because saveStudent would refuse it after the payment.
  const member = (await pool.query(
    `select 1 from members m
      join membership_members mm on mm.member_id = m.id
      join memberships ms on ms.id = mm.membership_id
     where lower(m.first_name) = lower($1)
       and ms.status::text in ('active', 'hold', 'pending_cancel', 'past_due')
       and case when $4::text is not null then m.family_id::text = $4 and (ms.location_id = $2 or m.location_id = any($5::text[]))
         else ms.location_id = $2 and exists (select 1 from guardian_families gf join guardians g on g.id = gf.guardian_id
                where gf.family_id = m.family_id and $3 in (lower(g.email), lower(g.email_2), lower(g.secondary_email))) end
     limit 1`,
    [first, school, email, familyId, [...ONLINE_SCHOOLS]],
  )).rows[0];
  if (member) throw notOnline();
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

export async function handlePublicEnrollWaiver(input: { search: URLSearchParams; pool: SqlPool; env?: PublicCheckoutEnv; clientIp?: string; visitor?: string }): Promise<{ status: number; body: unknown }> {
  if (!(await publicEnrollCheckoutEnabled(input.pool))) return closedAnswer();
  const school = onlineSchool(input.search.get('school'));
  await limitVisitor(input.pool, input.env || {}, input, 'page', ENROLL_LIMITS.pageVisitorTen, 600);
  await limitSchool(input.pool, input.env || {}, school, 'page:school', ENROLL_LIMITS.pageSchoolHour);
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

type CheckoutRow = { status: string; response: Record<string, unknown> | null; transaction_id?: string | null; email?: string; location_id?: string };

async function readCheckout(pool: SqlPool, key: string): Promise<CheckoutRow | null> {
  const row = (await pool.query(`select status, response, transaction_id, email, location_id from public_enroll_checkouts where idempotency_key = $1`, [key])).rows[0] as CheckoutRow | undefined;
  return row || null;
}

function replayCheckout(row: CheckoutRow): { status: number; body: unknown } {
  if (row.status === 'charged' && row.response) return { status: 200, body: { ...row.response, replayed: true } };
  if (row.status === 'reconcile') return { status: 202, body: { ...(row.response || {}), reconcile: true, replayed: true, message: 'The payment went through, but enrollment was not saved. Do not pay again. The school will finish this enrollment.' } };
  if (row.status === 'unclear') return { status: 202, body: { ...(row.response || {}), unclear: true, replayed: true, message: 'The payment answer did not come back. Do not pay again. The school will confirm whether it went through.' } };
  if (row.status === 'pending') return { status: 409, body: { charged: false, message: 'This enrollment is already being processed.' } };
  return { status: 409, body: { charged: false, message: 'This enrollment was already tried. Start again if the school asks you to.' } };
}

async function claimCheckout(pool: SqlPool, key: string, school: string, email: string, childName: string, amountCents: number, retryDecline: boolean, request: SavedRequest): Promise<void> {
  try {
    if (retryDecline) {
      const again = await pool.query(
        `update public_enroll_checkouts
            set status = 'pending', amount_cents = $2, child_name = $3, response = null, transaction_id = null, request = $4::jsonb, updated_at = now()
          where idempotency_key = $1 and status = 'declined'
          returning idempotency_key`,
        [key, amountCents, childName, JSON.stringify(request)],
      );
      if (again.rowCount) return;
    }
    const inserted = await pool.query(
      `insert into public_enroll_checkouts (idempotency_key, location_id, email, child_name, status, amount_cents, request)
       values ($1, $2, $3, $4, 'pending', $5, $6::jsonb)
       on conflict (idempotency_key) do nothing
       returning idempotency_key`,
      [key, school, email, childName, amountCents, JSON.stringify(request)],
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

/** The card kept from the approved payment, so staff who finish a payment that was not saved keep it too. Only the two profile ids. */
async function markCard(pool: SqlPool, key: string, card: CardOnFile): Promise<void> {
  await pool.query(
    `update public_enroll_checkouts set request = jsonb_set(coalesce(request, '{}'::jsonb), '{card}', $2::jsonb), updated_at = now() where idempotency_key = $1`,
    [key, JSON.stringify(card)],
  );
}

/** What the family typed is kept only while somebody may still have to finish the enrollment. */
async function finishCheckout(pool: SqlPool, key: string, status: string, response: Record<string, unknown>, transactionId: string): Promise<void> {
  await pool.query(
    `update public_enroll_checkouts
        set status = $2, response = $3::jsonb, transaction_id = coalesce(nullif($4, ''), transaction_id), updated_at = now(),
            request = case when $2 in ('unclear', 'reconcile') then request else null end
      where idempotency_key = $1`,
    [key, status, JSON.stringify(response), transactionId],
  );
}

// ---------------------------------------------------------------------------
// Staff: finish, or clear, an online enrollment whose payment had no clear answer or was not saved.
// POST /v1/billing/online-enrollments/:taskId/finish   { outcome: 'paid' | 'not_paid', transactionId? }
// The task is the note on Payments to look at. Neither outcome calls Authorize.net or charges.
// ---------------------------------------------------------------------------

export function isOnlineEnrollFinishPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'billing' && parts[2] === 'online-enrollments' && parts[4] === 'finish' && parts.length === 5;
}

type OpenCheckout = {
  idempotency_key: string; location_id: string; email: string; child_name: string; status: string; amount_cents: number;
  transaction_id: string | null; request: (SavedRequest & { card?: CardOnFile }) | null; paid_on: string; created_at: string; stuck: boolean;
};

export async function handleOnlineEnrollFinish(input: {
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  followUp?: FollowUpDeps;
}): Promise<{ status: number; body: unknown }> {
  const { actor, pool } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (actor.access) assertSwitch(actor, 'billing');
  else if (platformRoleOf(actor) === 'coach') throw new CrmError(403, 'forbidden', 'An instructor login cannot open billing.');
  const taskId = assertUuid(input.parts[3]);
  const gone = () => new CrmError(404, 'not_found', 'That note is not on the list.');
  const task = (await pool.query(`select location_id, idempotency_key from billing_staff_tasks where id = $1`, [taskId])).rows[0] as { location_id?: string; idempotency_key?: string } | undefined;
  const found = String(task?.idempotency_key || '').match(/^online-enroll-check:([A-Za-z0-9_-]{8,80})(:again)?$/);
  if (!task || !found || !canSeeLocation(actor, String(task.location_id))) throw gone();
  const key = found[1];
  const outcome = str(input.body.outcome, 20);
  if (outcome !== 'paid' && outcome !== 'not_paid') throw new CrmError(400, 'bad_outcome', 'Say whether the payment went through.');
  const row = (await pool.query(
    `select idempotency_key, location_id, email, child_name, status, amount_cents, transaction_id, request,
            (created_at at time zone 'America/Chicago')::date::text as paid_on, created_at,
            updated_at < now() - ($2 || ' minutes')::interval as stuck
       from public_enroll_checkouts where idempotency_key = $1`,
    [key, String(STUCK_MINUTES)],
  )).rows[0] as OpenCheckout | undefined;
  if (!row || row.location_id !== task.location_id) throw gone();
  const closeNotes = async () => {
    await closePaymentTask(pool as unknown as Queryable, checkTask(key));
    await closePaymentTask(pool as unknown as Queryable, `${checkTask(key)}:again`);
  };
  const audit = (detail: Record<string, unknown>) => pool.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
     values ($1, 'online_enroll_finished', 'billing_staff_task', $2, $3, $4::jsonb)`,
    [String(actor.email || ''), taskId, row.location_id, JSON.stringify({ outcome, ...detail })],
  );
  if (row.status === 'charged') {
    await closeNotes();
    return { status: 200, body: { done: true, enrolled: true, charged: false, message: 'This enrollment is already saved. Nothing was charged now.' } };
  }
  if (row.status === 'declined' || row.status === 'failed') {
    await closeNotes();
    return { status: 200, body: { done: true, enrolled: false, charged: false, message: 'This payment was already cleared. Nothing was charged now.' } };
  }
  if (row.status === 'pending' && !row.stuck) {
    throw new CrmError(409, 'still_paying', `This payment is still being taken. Look again in ${STUCK_MINUTES} minutes.`);
  }
  const due = Number(row.amount_cents) || 0;
  if (outcome === 'not_paid') {
    // Only this row moves, and only while it is still open, so two people pressing at once cannot undo a finished enrollment.
    const cleared = await pool.query(
      `update public_enroll_checkouts set status = 'failed', request = null, updated_at = now(),
              response = jsonb_build_object('message', 'The school cleared this payment.')
        where idempotency_key = $1 and status in ('pending', 'unclear', 'reconcile') returning idempotency_key`,
      [key],
    );
    if (!cleared.rowCount) throw new CrmError(409, 'changed', 'This payment changed while you were looking. Open the list again.');
    await releaseCoupon(pool, key).catch(() => undefined);
    await audit({ key, transactionId: row.transaction_id });
    await closeNotes();
    return { status: 200, body: { done: true, enrolled: false, charged: false, message: 'Cleared. Nothing was charged now, and the family can enroll again.' } };
  }
  const transactionId = String(row.transaction_id || '') || str(input.body.transactionId, 40);
  if (due > 0 && !/^\d{4,20}$/.test(transactionId)) {
    throw new CrmError(400, 'transaction_id_needed', 'Type the transaction ID of this payment from Authorize.net.');
  }
  if (!row.request || !row.request.quote || !row.request.waiver) {
    throw new CrmError(409, 'cannot_finish', 'What the family typed is not stored for this payment, so it cannot be finished here. Tell the owner before enrolling this student any other way.');
  }
  if (due > 0) {
    const used = (await pool.query(
      `select 1 from manual_payments where gateway_trans_id = $1
       union all select 1 from public_enroll_checkouts where transaction_id = $1 and idempotency_key <> $2 limit 1`,
      [transactionId, key],
    )).rows[0];
    if (used) throw new CrmError(409, 'transaction_in_use', 'That transaction ID is already on another payment. Check the number.');
  }
  // Taken for this press alone. A second press, or a second person, finds it is no longer open.
  const mine = await pool.query(
    `update public_enroll_checkouts set status = 'pending', transaction_id = $2, updated_at = now()
      where idempotency_key = $1 and (status in ('unclear', 'reconcile') or (status = 'pending' and updated_at < now() - ($3 || ' minutes')::interval))
      returning idempotency_key`,
    [key, due > 0 ? transactionId : null, String(STUCK_MINUTES)],
  );
  if (!mine.rowCount) throw new CrmError(409, 'changed', 'This payment changed while you were looking. Open the list again.');
  const { card, ...request } = row.request;
  const facts = { key, school: row.location_id, email: row.email, childName: row.child_name, due, paidOn: row.paid_on };
  let saved: Saved;
  try {
    saved = await saveEnrollment(pool, { ...facts, request, transactionId: due > 0 ? transactionId : '', card: card || null, at: new Date(row.created_at) });
  } catch (err) {
    await pool.query(`update public_enroll_checkouts set status = $2, updated_at = now() where idempotency_key = $1 and status = 'pending'`, [key, row.status === 'pending' ? 'unclear' : row.status]);
    const why = err instanceof CrmError ? err.message : 'It could not be saved.';
    throw new CrmError(409, 'cannot_finish', `This enrollment could not be saved, and nothing was charged now. ${why} The payment is still not on a membership. Tell the owner before enrolling this student any other way.`);
  }
  const responseBody = { enabled: true, persisted: true, charged: due > 0, transactionId: due > 0 ? transactionId : null, quote: request.quote, message: 'Enrollment is complete.' };
  await finishCheckout(pool, key, 'charged', responseBody, due > 0 ? transactionId : '').catch(err => logAfter('finish', err));
  await audit({ key, transactionId: due > 0 ? transactionId : null, membershipId: saved.membershipId }).catch(err => logAfter('audit', err));
  await afterSaved(pool, input.followUp, { ...facts, transactionId, card: card || null, brand: card?.brand, last4: card?.last4 }, saved, String(actor.email || 'staff')).catch(err => logAfter('after', err));
  return {
    status: 200,
    body: {
      done: true, enrolled: true, charged: false, memberId: saved.memberId, nextBillOn: saved.nextBillOn,
      message: `Enrollment is saved with the payment that was already taken. Nothing was charged now. The next payment is ${dollars(saved.scheduleCents)} on ${saved.nextBillOn}.`,
    },
  };
}
