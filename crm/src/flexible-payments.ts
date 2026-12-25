/**
 * Flexible payments — card-on-file (stored payment methods) + installment plans.
 *
 * Card-on-file lets staff keep an OPAQUE processor token per member so a card is not
 * re-keyed each purchase; this module never sees or stores a card number. Installment
 * plans split a total into scheduled future payments on a custom cadence. BOTH are
 * scheduling/reference only — nothing here charges a card. Every response is charged:false.
 *
 *   Card-on-file (staff, school-scoped):
 *   - GET    /v1/payment-methods?memberId=uuid        → list CIM profiles (read). With
 *            locationId: the methods and fee of the school taking the payment
 *   - GET    /v1/payment-methods/accept-config        → public Accept.js keys (read)
 *   - POST   /v1/payment-methods                      → add (Accept.js opaqueData); GATED
 *   - POST   /v1/payment-methods/:id/default          → set default; GATED
 *   - DELETE /v1/payment-methods/:id                  → remove; GATED
 *
 *   Installments (staff, school-scoped):
 *   - POST /v1/installment-plans/preview              → compute a schedule (read, no write)
 *   - POST /v1/installment-plans                      → persist a plan + payments; GATED
 *   - GET  /v1/installment-plans?memberId=uuid        → list a member's plans (read)
 *   Nothing collects a plan by itself. Staff take each payment through plan-payments.ts.
 *
 * While CARD_ON_FILE_ENABLED / INSTALLMENTS_ENABLED are off (the shipped state) every write
 * returns { disabled, persisted:false } and nothing is stored. Reads work ungated.
 */
import { CrmError } from './errors.ts';
import { assertUuid, rethrowDb, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { findCardPayload } from './card-guard.ts';
import { chicagoToday } from './dates.ts';
import { canTakePlanPayments, matchPlanPayments } from './plan-payments.ts';
import { isLocationId } from './automations.ts';
import { merchantAccountFor } from './billing.ts';
import { savedMethodLabel } from './pos-method.ts';
import { attemptCreateProfile, type ChargeEnv } from './charge-gate.ts';
import { fetchCustomerProfile, type SubmitChargeDeps } from './authorize.ts';
import { fillMissingCardDetails, loadAcceptPublicConfig, vaultMemberPaymentMethod } from './staff-payment-vault.ts';

export type FlexiblePaymentsEnv = ChargeEnv & {
  CARD_ON_FILE_ENABLED?: string;
  INSTALLMENTS_ENABLED?: string;
};

export function cardOnFileEnabled(env: FlexiblePaymentsEnv | undefined): boolean {
  return env?.CARD_ON_FILE_ENABLED === '1';
}
export function installmentsEnabled(env: FlexiblePaymentsEnv | undefined): boolean {
  return env?.INSTALLMENTS_ENABLED === '1';
}

// ---------------------------------------------------------------------------
// Pure installment-schedule builder (unit-testable, no DB).
// ---------------------------------------------------------------------------

export type ScheduleInput = {
  totalCents: number;
  count?: number;
  cadence?: 'weekly' | 'biweekly' | 'monthly';
  startDate?: string;        // ISO yyyy-mm-dd; default today in Chicago
  customDates?: string[];    // explicit due dates; overrides cadence; length must equal count
};
export type ScheduleRow = { seq: number; dueDate: string; amountCents: number };

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function parseDate(s: string | undefined): Date {
  if (!s) return new Date(chicagoToday() + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new CrmError(400, 'bad_date', 'Dates must be yyyy-mm-dd.');
  const d = new Date(s + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) throw new CrmError(400, 'bad_date', 'Not a valid date.');
  return d;
}
function addDays(d: Date, n: number): Date {
  const x = new Date(d.getTime()); x.setUTCDate(x.getUTCDate() + n); return x;
}
function addMonths(d: Date, n: number): Date {
  const x = new Date(d.getTime());
  const day = x.getUTCDate();
  x.setUTCDate(1);
  x.setUTCMonth(x.getUTCMonth() + n);
  // Clamp to the month's last day (e.g. Jan 31 + 1 month → Feb 28).
  const last = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)).getUTCDate();
  x.setUTCDate(Math.min(day, last));
  return x;
}

/**
 * Split `totalCents` into `count` payments. Amounts are as even as possible; the remainder
 * cents are added to the FIRST payment so the schedule sums EXACTLY to the total. Due dates
 * come from `customDates` when given, else from `startDate` + cadence.
 */
export function buildInstallmentSchedule(input: ScheduleInput): ScheduleRow[] {
  const total = Math.round(Number(input.totalCents));
  if (!Number.isFinite(total) || total < 0) throw new CrmError(400, 'bad_total', 'Total must be a non-negative amount in cents.');

  let dates: string[];
  if (input.customDates && input.customDates.length) {
    dates = input.customDates.map(s => ymd(parseDate(s)));
  } else {
    const count = Math.round(Number(input.count));
    if (!Number.isInteger(count) || count < 2 || count > 24) throw new CrmError(400, 'bad_count', 'Choose 2 to 24 installments.');
    const cadence = input.cadence || 'monthly';
    const start = parseDate(input.startDate);
    dates = [];
    for (let i = 0; i < count; i++) {
      const due = cadence === 'weekly' ? addDays(start, 7 * i)
        : cadence === 'biweekly' ? addDays(start, 14 * i)
          : addMonths(start, i);
      dates.push(ymd(due));
    }
  }
  const n = dates.length;
  if (n < 2) throw new CrmError(400, 'bad_count', 'A plan needs at least 2 installments.');
  if (n > 24) throw new CrmError(400, 'bad_count', 'A plan allows at most 24 installments.');

  const base = Math.floor(total / n);
  const remainder = total - base * n;
  return dates.map((dueDate, i) => ({ seq: i + 1, dueDate, amountCents: base + (i === 0 ? remainder : 0) }));
}

// ---------------------------------------------------------------------------
// Shared member scope
// ---------------------------------------------------------------------------

type MemberRow = { id: string; location_id: string; family_id: string; email: string | null };
async function loadMember(pool: Sql, memberId: string): Promise<MemberRow | null> {
  try {
    return ((await pool.query(`select id, location_id, family_id, email from members where id = $1`, [memberId])).rows[0] as MemberRow) || null;
  } catch (err) { rethrowDb(err); return null; }
}
async function requireMemberInScope(pool: Sql, actor: Actor, memberId: string): Promise<MemberRow> {
  const member = await loadMember(pool, memberId);
  if (!member) throw new CrmError(404, 'not_found', 'No such member.');
  if (!canSeeLocation(actor, member.location_id)) throw new CrmError(404, 'not_found', 'Not found.');
  return member;
}

// ---------------------------------------------------------------------------
// Card-on-file
// ---------------------------------------------------------------------------

export function isPaymentMethodsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'payment-methods') return false;
  if (parts.length === 2) return method === 'GET' || method === 'POST';
  if (parts.length === 3 && parts[2] === 'accept-config') return method === 'GET';
  if (parts.length === 3) return method === 'DELETE';
  if (parts.length === 4 && parts[3] === 'default') return method === 'POST';
  return false;
}

function cleanLabel(v: unknown, max: number): string | null {
  const s = String(v == null ? '' : v).trim().slice(0, max);
  return s || null;
}

function methodLabel(row: Record<string, any>): string {
  const last4 = /^[0-9]{4}$/.test(String(row.last4 ?? '')) ? String(row.last4) : null;
  return savedMethodLabel(row.brand ? String(row.brand) : null, last4, row.method_type === 'bank' ? 'bank' : 'card');
}

function publicMethod(row: Record<string, any>, memberId: string) {
  const last4 = row.last4 && /^[0-9]{4}$/.test(String(row.last4)) ? String(row.last4) : null;
  return {
    id: String(row.id),
    memberId,
    brand: row.brand || null,
    last4,
    expMonth: row.exp_month == null ? null : Number(row.exp_month),
    expYear: row.exp_year == null ? null : Number(row.exp_year),
    methodType: row.method_type === 'bank' ? 'bank' : 'card',
    label: row.label || methodLabel(row),
    isDefault: row.is_default === true,
    createdAt: row.created_at,
  };
}

/** `locationId` is the school taking the payment. Each school has its own merchant account. */
async function listMemberProfiles(pool: Sql, member: MemberRow, locationId = member.location_id): Promise<Record<string, any>[]> {
  let merchantLocationId = '';
  try { merchantLocationId = merchantAccountFor(locationId).merchantLocationId; }
  catch { return []; }
  try {
    return (await pool.query(
      `select pp.id, pp.brand, pp.last4, pp.exp_month, pp.exp_year, pp.method_type, pp.created_at,
              -- A card shared from another family is this family's default only when it has none of its own.
              pp.is_default and (pp.family_id = $1 or not exists (
                select 1 from payment_profiles own
                 where own.family_id = $1 and own.location_id = $2
                   and own.link_status = 'confirmed' and own.is_default
              )) as is_default
         from payment_profiles pp
        where pp.location_id = $2
          and pp.link_status = 'confirmed'
          and (
            pp.family_id = $1
            or exists (
              select 1 from payment_profile_links ppl
               where ppl.profile_id = pp.id
                 and ppl.family_id = $1
                 and ppl.merchant_location_id = pp.location_id
            )
          )
        order by is_default desc, pp.created_at desc`,
      [member.family_id, merchantLocationId],
    )).rows;
  } catch (err) { rethrowDb(err); return []; }
}

export async function handlePaymentMethods(input: {
  method: string; parts: string[]; search?: URLSearchParams;
  actor: Actor | null; body: Record<string, unknown>; pool: Sql; env: FlexiblePaymentsEnv;
  vault?: typeof attemptCreateProfile;
  fetchProfile?: typeof fetchCustomerProfile;
  gatewayDeps?: SubmitChargeDeps;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = cardOnFileEnabled(input.env);
  const { method, parts, pool } = input;

  // GET /v1/payment-methods/accept-config?memberId= — public Accept.js keys only.
  if (method === 'GET' && parts.length === 3 && parts[2] === 'accept-config') {
    const memberId = assertUuid(String(input.search?.get('memberId') || '').trim());
    const member = await requireMemberInScope(pool, input.actor, memberId);
    const config = await loadAcceptPublicConfig(pool, input.env, member.location_id, input.gatewayDeps);
    return {
      status: 200,
      body: {
        school: config.school,
        apiLoginId: config.apiLoginId,
        clientKey: config.clientKeyConfigured ? config.clientKey : '',
        environment: config.environment,
        clientKeyConfigured: config.clientKeyConfigured,
        message: config.message,
        enabled,
        charged: false as const,
      },
    };
  }

  // GET list (read)
  if (method === 'GET' && parts.length === 2) {
    const memberId = assertUuid(String(input.search?.get('memberId') || '').trim());
    const member = await requireMemberInScope(pool, input.actor, memberId);
    const asked = String(input.search?.get('locationId') || '').trim();
    if (asked && !isLocationId(asked)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (asked && !canSeeLocation(input.actor, asked)) throw new CrmError(403, 'forbidden', 'That school is outside your schools.');
    let rows = await listMemberProfiles(pool, member, asked || member.location_id);
    // Methods imported from GymDesk arrive without a last four. Look it up once and keep it.
    const unnamed = rows.filter(row => !row.last4).map(row => String(row.id));
    if (await fillMissingCardDetails({ pool, env: input.env, profileIds: unnamed, fetchProfile: input.fetchProfile, gatewayDeps: input.gatewayDeps })) {
      rows = await listMemberProfiles(pool, member, asked || member.location_id);
    }
    const methods = rows.map(row => publicMethod(row, memberId));
    return { status: 200, body: { methods, ...(asked ? { locationId: asked } : {}), enabled, charged: false as const } };
  }

  // POST add (gated) — Accept.js opaqueData only. Never a raw card or a placeholder ref.
  if (method === 'POST' && parts.length === 2) {
    if (findCardPayload(input.body as unknown)) throw new CrmError(400, 'card_not_allowed', 'Send the processor token, never a card number.');
    const memberId = assertUuid(String(input.body.memberId || '').trim());
    const member = await requireMemberInScope(pool, input.actor, memberId);
    const methodType = input.body.methodType === 'bank' || input.body.methodType === 'ach' ? 'bank' : 'card';
    const makeDefault = input.body.setAsDefault !== false && input.body.setAsDefault !== 'false'
      && input.body.isDefault !== false && input.body.isDefault !== 'false';

    if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };

    const saved = await vaultMemberPaymentMethod({
      pool,
      env: input.env,
      member,
      body: input.body,
      methodType,
      setAsDefault: makeDefault,
      description: 'staff-add-payment-method',
      vault: input.vault,
      fetchProfile: input.fetchProfile,
      gatewayDeps: input.gatewayDeps,
    });
    return {
      status: 201,
      body: {
        method: publicMethod({
          id: saved.profileId,
          brand: saved.brand,
          last4: saved.last4,
          exp_month: saved.expMonth,
          exp_year: saved.expYear,
          method_type: saved.methodType,
          is_default: saved.isDefault,
          created_at: new Date().toISOString(),
        }, memberId),
        enabled: true as const,
        persisted: true as const,
        charged: false as const,
      },
    };
  }

  // POST :id/default (gated)
  if (method === 'POST' && parts.length === 4 && parts[3] === 'default') {
    const id = assertUuid(parts[2]);
    const owner = await loadProfileOwner(pool, id);
    if (!owner) throw new CrmError(404, 'not_found', 'No such payment method.');
    await requireMemberInScope(pool, input.actor, owner.memberId);
    if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };
    try {
      await pool.query(
        `update payment_profiles set is_default = false where family_id = $1 and location_id = $2`,
        [owner.familyId, owner.merchantLocationId],
      );
      await pool.query(`update payment_profiles set is_default = true where id = $1`, [id]);
    } catch (err) { rethrowDb(err); }
    return { status: 200, body: { updated: true as const, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  // DELETE :id (gated)
  if (method === 'DELETE' && parts.length === 3) {
    const id = assertUuid(parts[2]);
    const owner = await loadProfileOwner(pool, id);
    if (!owner) throw new CrmError(404, 'not_found', 'No such payment method.');
    await requireMemberInScope(pool, input.actor, owner.memberId);
    if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };
    try {
      await pool.query(`delete from payment_profile_links where profile_id = $1`, [id]);
      await pool.query(`delete from payment_profiles where id = $1`, [id]);
    } catch (err) { rethrowDb(err); }
    return { status: 200, body: { removed: true as const, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  throw new CrmError(404, 'not_found', 'Unknown payment-methods route.');
}

async function loadProfileOwner(pool: Sql, id: string): Promise<{ memberId: string; familyId: string; merchantLocationId: string } | null> {
  try {
    const row = (await pool.query(
      `select pp.family_id, pp.location_id, m.id as member_id
         from payment_profiles pp
         join members m on m.family_id = pp.family_id
        where pp.id = $1
        order by m.created_at asc
        limit 1`,
      [id],
    )).rows[0] as { family_id: string; location_id: string; member_id: string } | undefined;
    if (!row) return null;
    return { memberId: String(row.member_id), familyId: String(row.family_id), merchantLocationId: String(row.location_id) };
  } catch (err) { rethrowDb(err); return null; }
}

// ---------------------------------------------------------------------------
// Installment plans
// ---------------------------------------------------------------------------

export function isInstallmentPlansPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'installment-plans') return false;
  if (parts.length === 2) return method === 'GET' || method === 'POST';
  if (parts.length === 3 && parts[2] === 'preview') return method === 'POST';
  return false;
}

function scheduleInputFromBody(body: Record<string, unknown>): ScheduleInput {
  const customDates = Array.isArray(body.customDates) ? body.customDates.map(d => String(d)) : undefined;
  return {
    totalCents: Math.round(Number(body.totalCents)),
    count: body.count == null ? undefined : Math.round(Number(body.count)),
    cadence: body.cadence === 'weekly' || body.cadence === 'biweekly' || body.cadence === 'monthly' ? body.cadence : undefined,
    startDate: body.startDate == null ? undefined : String(body.startDate),
    customDates,
  };
}

export async function handleInstallmentPlans(input: {
  method: string; parts: string[]; search?: URLSearchParams;
  actor: Actor | null; body: Record<string, unknown>; pool: Sql; env: FlexiblePaymentsEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = installmentsEnabled(input.env);
  const { method, parts, pool } = input;

  // POST preview — compute only (read)
  if (method === 'POST' && parts.length === 3 && parts[2] === 'preview') {
    const schedule = buildInstallmentSchedule(scheduleInputFromBody(input.body));
    return { status: 200, body: { schedule, totalCents: schedule.reduce((s, r) => s + r.amountCents, 0), charged: false as const } };
  }

  // GET list (read)
  if (method === 'GET' && parts.length === 2) {
    const memberId = assertUuid(String(input.search?.get('memberId') || '').trim());
    await requireMemberInScope(pool, input.actor, memberId);
    let plans: Record<string, any>[] = [];
    try {
      await matchPlanPayments(pool, memberId);
      plans = (await pool.query(
        `select p.id, p.total_cents, p.note, p.status, p.created_at,
                coalesce(json_agg(json_build_object('id', i.id, 'seq', i.seq, 'dueDate', i.due_date, 'amountCents', i.amount_cents, 'status', i.status,
                         'paidOn', i.paid_on, 'closedByHand', i.status <> 'scheduled' and i.payment_ref is null, 'returned', exists (select 1 from manual_payments b where b.refund_of = i.payment_ref)) order by i.seq)
                         filter (where i.id is not null), '[]') as payments
           from installment_plans p left join installment_payments i on i.plan_id = p.id
          where p.member_id = $1 group by p.id order by p.created_at desc limit 50`,
        [memberId],
      )).rows;
    } catch (err) { rethrowDb(err); }
    return {
      status: 200,
      body: {
        plans: plans.map(p => ({ id: String(p.id), totalCents: Number(p.total_cents), note: p.note || null, status: p.status, createdAt: p.created_at, payments: p.payments || [] })),
        canTake: canTakePlanPayments(input.actor), enabled, charged: false as const,
      },
    };
  }

  // POST create (gated)
  if (method === 'POST' && parts.length === 2) {
    if (findCardPayload(input.body as unknown)) throw new CrmError(400, 'card_not_allowed', 'A plan carries no card data.');
    const memberId = assertUuid(String(input.body.memberId || '').trim());
    await requireMemberInScope(pool, input.actor, memberId);
    const schedule = buildInstallmentSchedule(scheduleInputFromBody(input.body));
    const total = schedule.reduce((s, r) => s + r.amountCents, 0);
    const note = cleanLabel(input.body.note, 200);

    if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, schedule, charged: false as const } };

    let planId = '';
    const client = await (pool as any).connect?.() ?? null;
    const q = client || pool;
    try {
      if (client) await client.query('begin');
      planId = String((await q.query(
        `insert into installment_plans (member_id, total_cents, note, status, created_by) values ($1,$2,$3,'scheduled',$4) returning id`,
        [memberId, total, note, input.actor.email || null],
      )).rows[0].id);
      for (const row of schedule) {
        await q.query(
          `insert into installment_payments (plan_id, seq, due_date, amount_cents, status) values ($1,$2,$3::date,$4,'scheduled')`,
          [planId, row.seq, row.dueDate, row.amountCents],
        );
      }
      if (client) await client.query('commit');
    } catch (err) {
      if (client) { try { await client.query('rollback'); } catch { /* keep original */ } }
      rethrowDb(err);
    } finally {
      if (client) client.release?.();
    }
    return { status: 201, body: { planId, schedule, totalCents: total, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  throw new CrmError(404, 'not_found', 'Unknown installment-plans route.');
}
