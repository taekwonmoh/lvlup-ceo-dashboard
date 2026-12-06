/**
 * Flexible payments — card-on-file (stored payment methods) + installment plans.
 *
 * Card-on-file lets staff keep an OPAQUE processor token per member so a card is not
 * re-keyed each purchase; this module never sees or stores a card number. Installment
 * plans split a total into scheduled future payments on a custom cadence. BOTH are
 * scheduling/reference only — nothing here charges a card. Every response is charged:false.
 *
 *   Card-on-file (staff, school-scoped):
 *   - GET    /v1/payment-methods?memberId=uuid        → list (read)
 *   - POST   /v1/payment-methods                      → add (OPAQUE token); GATED
 *   - POST   /v1/payment-methods/:id/default          → set default; GATED
 *   - DELETE /v1/payment-methods/:id                  → remove; GATED
 *
 *   Installments (staff, school-scoped):
 *   - POST /v1/installment-plans/preview              → compute a schedule (read, no write)
 *   - POST /v1/installment-plans                      → persist a plan + payments; GATED
 *   - GET  /v1/installment-plans?memberId=uuid        → list a member's plans (read)
 *
 * While CARD_ON_FILE_ENABLED / INSTALLMENTS_ENABLED are off (the shipped state) every write
 * returns { disabled, persisted:false } and nothing is stored. Reads work ungated.
 */
import { CrmError } from './errors.ts';
import { assertUuid, rethrowDb, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { findCardPayload } from './card-guard.ts';

export type FlexiblePaymentsEnv = { CARD_ON_FILE_ENABLED?: string; INSTALLMENTS_ENABLED?: string };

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
  startDate?: string;        // ISO yyyy-mm-dd; default today (UTC date)
  customDates?: string[];    // explicit due dates; overrides cadence; length must equal count
};
export type ScheduleRow = { seq: number; dueDate: string; amountCents: number };

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function parseDate(s: string | undefined): Date {
  if (!s) return new Date(ymd(new Date()) + 'T00:00:00Z');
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

type MemberRow = { id: string; location_id: string };
async function loadMember(pool: Sql, memberId: string): Promise<MemberRow | null> {
  try {
    return ((await pool.query(`select id, location_id from members where id = $1`, [memberId])).rows[0] as MemberRow) || null;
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
  if (parts.length === 3) return method === 'DELETE';
  if (parts.length === 4 && parts[3] === 'default') return method === 'POST';
  return false;
}

function cleanLabel(v: unknown, max: number): string | null {
  const s = String(v == null ? '' : v).trim().slice(0, max);
  return s || null;
}

function publicMethod(row: Record<string, any>) {
  return {
    id: String(row.id),
    memberId: String(row.member_id),
    brand: row.brand || null,
    label: row.label || null,
    isDefault: row.is_default === true,
    createdAt: row.created_at,
  };
}

export async function handlePaymentMethods(input: {
  method: string; parts: string[]; search?: URLSearchParams;
  actor: Actor | null; body: Record<string, unknown>; pool: Sql; env: FlexiblePaymentsEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = cardOnFileEnabled(input.env);
  const { method, parts, pool } = input;

  // GET list (read)
  if (method === 'GET' && parts.length === 2) {
    const memberId = assertUuid(String(input.search?.get('memberId') || '').trim());
    await requireMemberInScope(pool, input.actor, memberId);
    let rows: Record<string, any>[] = [];
    try {
      rows = (await pool.query(
        `select id, member_id, brand, label, is_default, created_at from payment_methods where member_id = $1 order by is_default desc, created_at desc`,
        [memberId],
      )).rows;
    } catch (err) { rethrowDb(err); }
    return { status: 200, body: { methods: rows.map(publicMethod), enabled, charged: false as const } };
  }

  // POST add (gated)
  if (method === 'POST' && parts.length === 2) {
    if (findCardPayload(input.body as unknown)) throw new CrmError(400, 'card_not_allowed', 'Send the processor token, never a card number.');
    const memberId = assertUuid(String(input.body.memberId || '').trim());
    await requireMemberInScope(pool, input.actor, memberId);
    const processorRef = String(input.body.processorRef == null ? '' : input.body.processorRef).trim().slice(0, 128);
    if (!processorRef) throw new CrmError(400, 'no_ref', 'A processor reference is required.');
    const brand = cleanLabel(input.body.brand, 40);
    const label = cleanLabel(input.body.label, 60);
    const makeDefault = input.body.isDefault === true || input.body.isDefault === 'true';

    if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };

    let row: Record<string, any> | null = null;
    try {
      if (makeDefault) await pool.query(`update payment_methods set is_default = false where member_id = $1`, [memberId]);
      row = (await pool.query(
        `insert into payment_methods (member_id, processor_ref, brand, label, is_default, created_by)
         values ($1,$2,$3,$4,$5,$6)
         returning id, member_id, brand, label, is_default, created_at`,
        [memberId, processorRef, brand, label, makeDefault, input.actor.email || null],
      )).rows[0];
    } catch (err) { rethrowDb(err); }
    return { status: 201, body: { method: row ? publicMethod(row) : null, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  // POST :id/default (gated)
  if (method === 'POST' && parts.length === 4 && parts[3] === 'default') {
    const id = assertUuid(parts[2]);
    const owner = await loadMethodMember(pool, id);
    if (!owner) throw new CrmError(404, 'not_found', 'No such payment method.');
    await requireMemberInScope(pool, input.actor, owner);
    if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };
    try {
      await pool.query(`update payment_methods set is_default = false where member_id = $1`, [owner]);
      await pool.query(`update payment_methods set is_default = true where id = $1`, [id]);
    } catch (err) { rethrowDb(err); }
    return { status: 200, body: { updated: true as const, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  // DELETE :id (gated)
  if (method === 'DELETE' && parts.length === 3) {
    const id = assertUuid(parts[2]);
    const owner = await loadMethodMember(pool, id);
    if (!owner) throw new CrmError(404, 'not_found', 'No such payment method.');
    await requireMemberInScope(pool, input.actor, owner);
    if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };
    try { await pool.query(`delete from payment_methods where id = $1`, [id]); } catch (err) { rethrowDb(err); }
    return { status: 200, body: { removed: true as const, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  throw new CrmError(404, 'not_found', 'Unknown payment-methods route.');
}

async function loadMethodMember(pool: Sql, id: string): Promise<string | null> {
  try {
    const row = (await pool.query(`select member_id from payment_methods where id = $1`, [id])).rows[0];
    return row ? String(row.member_id) : null;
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
      plans = (await pool.query(
        `select p.id, p.total_cents, p.note, p.status, p.created_at,
                coalesce(json_agg(json_build_object('seq', i.seq, 'dueDate', i.due_date, 'amountCents', i.amount_cents, 'status', i.status) order by i.seq)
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
        enabled, charged: false as const,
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
