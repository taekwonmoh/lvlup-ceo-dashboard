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
 *   - PATCH  /v1/payment-methods/:id                  → expiry date and billing address; GATED
 *   - GET    /v1/payment-methods/:id/removal?memberId= → what removing it would do (read)
 *   - POST   /v1/payment-methods/:id/remove           → take it off file; GATED
 *            The rules for all of these live in payment-method-service.ts.
 *   DELETE /v1/payment-methods/:id used to erase the card at once. It is refused, and
 *   removal has its own paths, so this page and an older Worker can never do that.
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
import { chooseWho, cardOwners, ownsCards } from './payer-scope.ts';
import { assertUuid, rethrowDb, type Sql, type SqlPool } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { findCardPayload } from './card-guard.ts';
import { chicagoToday } from './dates.ts';
import { borrowedMethod, savedAtLabel } from './goninja-card.ts';
import { canTakePlanPayments, matchPlanPayments } from './plan-payments.ts';
import { isLocationId } from './automations.ts';
import { gymdeskStillCharges } from './billing-price.ts';
import { attemptCreateProfile } from './charge-gate.ts';
import { fetchCustomerProfile, type SubmitChargeDeps } from './authorize.ts';
import {
  crmDraftsTuition, defaultForNew, editMethod, familyMethods, merchantOf, methodsFor, ownedMethods, recordAdded, removeMethod, setDefaultMethod, usedAtNinja,
  type FamilyMethod, type WalletActor, type WalletDeps, type WalletEnv,
} from './payment-method-service.ts';
import { savedMethodLabel } from './pos-method.ts';
import { fillMissingCardDetails, loadAcceptPublicConfig, onFileNote, vaultMemberPaymentMethod } from './staff-payment-vault.ts';

export type FlexiblePaymentsEnv = WalletEnv & {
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
  if (parts.length === 3) return method === 'DELETE' || method === 'PATCH';
  if (parts.length === 4 && parts[3] === 'removal') return method === 'GET';
  if (parts.length === 4) return method === 'POST' && (parts[3] === 'default' || parts[3] === 'remove');
  return false;
}

function cleanLabel(v: unknown, max: number): string | null {
  const s = String(v == null ? '' : v).trim().slice(0, max);
  return s || null;
}

function publicMethod(method: FamilyMethod & { owner?: { guardianId: string; name: string } }, memberId: string) {
  return {
    id: method.id,
    memberId,
    brand: method.brand,
    last4: method.last4,
    expMonth: method.expMonth,
    expYear: method.expYear,
    methodType: method.methodType,
    label: method.label,
    isDefault: method.isDefault,
    expired: method.expired,
    shared: method.shared,
    otherFamilies: method.otherFamilies,
    editable: !method.shared && method.methodType === 'card',
    createdAt: method.createdAt,
    ...(method.owner ? { owner: method.owner } : {}),
  };
}

/** Whose card staff are adding. Where two payers share the family, staff have to say. */
async function ownerFor(db: Sql, familyId: string, asked: unknown, by: string) {
  if (!await ownsCards(db, familyId)) return null;
  const guardianId = String(asked || '').trim();
  if (!guardianId) throw chooseWho();
  const row = (await db.query(
    `select g.id::text as payer_id, g.email from guardians g join payment_splits s on s.whole_bill_guardian_id = g.id or exists (select 1 from payment_split_payers p where p.split_id = s.id and p.guardian_id = g.id)
      where s.family_id = $1 and g.id = $2 limit 1`, [familyId, assertUuid(guardianId)])).rows[0];
  if (!row?.payer_id) throw new CrmError(400, 'not_a_payer', 'That person is not one of the two payers.');
  const email = String(row.email || '');
  return { guardianId, email: email.includes('@') && !email.endsWith('@placeholder.invalid') ? email : null, assignedBy: by };
}

export async function handlePaymentMethods(input: {
  method: string; parts: string[]; search?: URLSearchParams;
  actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env: FlexiblePaymentsEnv;
  vault?: typeof attemptCreateProfile;
  fetchProfile?: typeof fetchCustomerProfile;
  gatewayDeps?: SubmitChargeDeps;
  outbound?: WalletDeps['outbound'];
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = cardOnFileEnabled(input.env);
  const { method, parts, pool } = input;
  const actorEmail = input.actor.email;
  const deps: WalletDeps = { gateway: input.gatewayDeps, outbound: input.outbound };
  const viewing = (member: MemberRow): WalletActor =>
    ({ familyId: String(member.family_id), schoolId: member.location_id, email: actorEmail, by: 'staff' });
  const off = { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };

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
    const school = asked || member.location_id;
    let rows = await familyMethods(pool, member.family_id, school);
    // Methods imported from GymDesk arrive without a last four. Look it up once and keep it.
    const unnamed = rows.filter(row => !row.last4).map(row => row.id);
    if (await fillMissingCardDetails({ pool, env: input.env, profileIds: unnamed, fetchProfile: input.fetchProfile, gatewayDeps: input.gatewayDeps })) {
      rows = await familyMethods(pool, member.family_id, school);
    }
    // Two payers: each one's own methods, with the name.
    const owned = await ownedMethods(pool, member.family_id, school);
    const ids = new Set(owned.map(row => row.id));
    const methods: Array<ReturnType<typeof publicMethod> & { borrowed?: true; usedAt?: string[] }> = [];
    for (const row of [...owned, ...rows.filter(row => !ids.has(row.id))]) {
      const usedAt = await usedAtNinja(pool, String(member.family_id), row.id);
      methods.push({ ...publicMethod(row, memberId), ...(usedAt.length ? { usedAt: usedAt.map(use => use.name) } : {}) });
    }
    // Only what it is called. This login may not see anything else of that school.
    const other = await borrowedMethod(pool, member.family_id == null ? null : String(member.family_id), merchantOf(school), chicagoToday());
    if (other && other !== 'choose' && other.profile) {
      methods.push({
        id: other.profile.id, memberId, brand: null, last4: null, expMonth: null, expYear: null, methodType: other.type,
        label: savedAtLabel(savedMethodLabel(other.profile.brand, other.profile.last4, other.type), other.account),
        isDefault: !methods.some(row => row.isDefault), expired: false, shared: false, otherFamilies: 0, editable: false, createdAt: null, borrowed: true,
      });
    }
    const payers = await cardOwners(pool, member.family_id);
    return { status: 200, body: { methods, ...(payers.length ? { payers } : {}), ...(asked ? { locationId: asked } : {}),
      gymdeskDrafts: await gymdeskStillCharges(pool, { familyId: String(member.family_id), schoolId: school }), tuitionDrafted: await crmDraftsTuition(pool, input.env, school), enabled, charged: false as const } };
  }

  // POST add (gated) — Accept.js opaqueData only. Never a raw card or a placeholder ref.
  if (method === 'POST' && parts.length === 2) {
    if (findCardPayload(input.body as unknown)) throw new CrmError(400, 'card_not_allowed', 'Send the processor token, never a card number.');
    const memberId = assertUuid(String(input.body.memberId || '').trim());
    const member = await requireMemberInScope(pool, input.actor, memberId);
    const methodType = input.body.methodType === 'bank' || input.body.methodType === 'ach' ? 'bank' : 'card';
    const makeDefault = input.body.setAsDefault !== false && input.body.setAsDefault !== 'false'
      && input.body.isDefault !== false && input.body.isDefault !== 'false';

    if (!enabled) return off;

    const owner = await ownerFor(pool, String(member.family_id), input.body.guardianId, actorEmail);
    const who: WalletActor = { ...viewing(member), ...(owner ? { payerId: owner.guardianId } : {}) };
    const before = await methodsFor(pool, who);
    const { setAsDefault, message } = defaultForNew(before, makeDefault);
    const saved = await vaultMemberPaymentMethod({
      pool,
      env: input.env,
      member,
      body: input.body,
      methodType,
      setAsDefault,
      description: 'staff-add-payment-method',
      ...(owner ? { owner } : {}),
      vault: input.vault,
      fetchProfile: input.fetchProfile,
      gatewayDeps: input.gatewayDeps,
    });
    const label = savedMethodLabel(saved.brand, saved.last4, saved.methodType);
    await recordAdded(pool, input.env, who, { id: saved.profileId, label }, deps, saved.dateSaved);
    const wasDefault = before.some(m => m.id === saved.profileId && m.isDefault);
    return {
      status: 201,
      body: {
        method: {
          id: saved.profileId, memberId, label,
          brand: saved.brand, last4: saved.last4, expMonth: saved.expMonth, expYear: saved.expYear,
          methodType: saved.methodType, isDefault: saved.isDefault,
        },
        alreadySaved: saved.alreadySaved,
        // The page opens Edit on this card, so staff can enter the new date.
        needsDate: saved.stillExpired ? saved.profileId : null,
        message: [onFileNote(saved), saved.stillExpired || wasDefault ? null : message].filter(Boolean).join(' ') || null,
        enabled: true as const,
        persisted: true as const,
        charged: false as const,
      },
    };
  }

  // One saved method. The member on screen decides whose family this is about, because a
  // card shared by two families means something different on each profile.
  const id = assertUuid(parts[2]);
  const asked = String((method === 'GET' ? input.search?.get('memberId') : input.body.memberId) || '').trim();
  if (method === 'DELETE' || !asked) throw new CrmError(400, 'refresh_needed', 'This page is out of date. Refresh it, then try again.');
  const member = await requireMemberInScope(pool, input.actor, assertUuid(asked));
  const ownedBy = (await pool.query(`select guardian_id::text as owner_id from payer_payment_methods where payment_profile_id = $1 and family_id = $2`, [id, member.family_id])).rows[0]?.owner_id;
  const who: WalletActor = { ...viewing(member), ...(ownedBy ? { payerId: String(ownedBy) } : {}) };
  if (!enabled) return off;

  // GET :id/removal (read) — the question staff answer first. Nothing changes.
  if (method === 'GET') {
    const result = await removeMethod(pool, input.env, who, { profileId: id, confirm: false });
    return { status: 200, body: { ...result, charged: false as const } };
  }

  // POST :id/default (gated)
  if (method === 'POST' && parts[3] === 'default') {
    await setDefaultMethod(pool, who, id);
    return { status: 200, body: { updated: true as const, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  // PATCH :id (gated)
  if (method === 'PATCH' && parts.length === 3) {
    if (findCardPayload(input.body as unknown)) throw new CrmError(400, 'card_not_allowed', 'Send the expiry date only, never a card number.');
    await editMethod(pool, input.env, who, id, input.body, deps);
    return { status: 200, body: { updated: true as const, charged: false as const } };
  }

  // POST :id/remove (gated). Staff have read the warnings.
  if (method === 'POST' && parts[3] === 'remove') {
    const result = await removeMethod(pool, input.env, who, {
      profileId: id,
      replacementId: input.body.replacementId ? assertUuid(String(input.body.replacementId)) : null,
      confirm: true,
    }, deps);
    return {
      status: 200,
      body: result.removed
        ? { removed: true as const, next: result.next?.label ?? null, enabled: true as const, charged: false as const }
        : { ...result, charged: false as const },
    };
  }

  throw new CrmError(404, 'not_found', 'Unknown payment-methods route.');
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
