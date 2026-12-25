/**
 * Daily recurring billing runner for imported GymDesk schedules.
 *
 * Reads `imported_billing_schedules`, prices each due line, and — only when
 * every live gate is open — charges the stored CIM profile. Dry-run is the
 * default: `recurring_billing_config.enabled` is false and `dry_run` is true,
 * so a deploy and the Worker cron log planned charges and do not call
 * Authorize.net, advance `crm_next_bill_on`, or send a message.
 *
 * Live charging also needs BILLING_CHARGES_ENABLED=1, AUTHORIZENET_MODE=live,
 * AUTHORIZENET_LIVE=1, and a merchant_accounts row with environment=live,
 * live_billing_enabled=true, and billing_paused=false. No new Worker text
 * binding is used.
 *
 * Idempotency: UNIQUE (schedule_id, bill_date) on recurring_billing_items.
 * bill_date is the due date being billed, not the run date. A live run claims
 * that row (live_claim=true) BEFORE the gateway call. A dry-run writes
 * live_claim=false so a later live run can still charge the same period.
 *
 * The existing `runScheduledCharges` in recurring-billing.ts is the membership
 * charge engine. This module is the imported-schedule daily runner.
 */
import { loadMerchantFee } from './pos-method.ts';
import { attemptCharge, type ChargeEnv } from './charge-gate.ts';
import { resolveChargeGateway } from './authorize.ts';
import {
  merchantAccountKey,
  parseBillingFrequency,
  stepCadence,
  type Cadence,
  type RecurringCadence,
} from './billing.ts';
import { DEFAULT_PROCESSING_FEE, type FeeConfig, type PayMethod } from './billing-rules.ts';
import { processingFeeCents } from './billing-wave2.ts';
import { netTuitionCents } from './shadow-billing.ts';
import {
  loadSchoolChargeGates,
  schoolBlockReason,
  schoolChargeAllowed,
  type SchoolGate,
} from './charge-ledger.ts';
import { linkDefaultSql, pickPaymentWithFallback, type Queryable } from './payment-link.ts';
import { classifyPaymentMethod } from './import-job.ts';
import { asDay, chicagoToday } from './dates.ts';
import { assertFinance, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { CrmError } from './errors.ts';
import { findCardPayload } from './card-guard.ts';
import { assertUuid, rethrowDb, type SqlPool } from './query.ts';
import {
  applyChargeRunFollowUp,
  followUpDepsFromEnv,
  type FollowUpDeps,
  type FollowUpEnv,
} from './payment-followup.ts';
import { openRescuesFromChargeRun, type CardRescueEnv } from './card-rescue.ts';
import type { Sql } from './query.ts';

export type RecurringBillingEnv = ChargeEnv & FollowUpEnv & CardRescueEnv & {
  AUTHORIZENET_LIVE?: string;
  RESEND_API_KEY?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
};

export type RecurringConfig = {
  enabled: boolean;
  dryRun: boolean;
};

export type RateChoice = {
  amountCents: number;
  rateSource: 'rate_2027' | 'amount_cents';
};

export type DailyItemStatus =
  | 'planned'
  | 'charged'
  | 'declined'
  | 'skipped'
  | 'missing_profile'
  | 'error';

export type DailyRunItem = {
  scheduleId: string;
  billDate: string;
  locationId: string;
  membershipId: string | null;
  memberId: string | null;
  amountCents: number;
  feeCents: number;
  totalCents: number;
  rateSource: string | null;
  status: DailyItemStatus;
  gatewayTransactionId: string | null;
  reason: string | null;
  notificationStatus: string | null;
  invoiceNumber: string;
};

export type DailyRunResult = {
  id: string;
  runDate: string;
  mode: 'dry_run' | 'live';
  triggeredBy: 'cron' | 'manual';
  plannedCount: number;
  chargedCount: number;
  declinedCount: number;
  skippedCount: number;
  missingProfileCount: number;
  errorCount: number;
  plannedCents: number;
  chargedCents: number;
  items: DailyRunItem[];
  config: RecurringConfig;
};

export type DailyRunInput = {
  billDate?: string;
  triggeredBy: 'cron' | 'manual';
  dryRun?: boolean;
  confirm?: boolean;
  actorEmail?: string | null;
  locationId?: string | null;
};

export type DailyRunDeps = {
  attemptCharge?: typeof attemptCharge;
  fetch?: typeof fetch;
  followUp?: FollowUpDeps;
  now?: Date;
};

type ScheduleRow = {
  id: string;
  location_id: string;
  gymdesk_member_id: string;
  membership_id: string | null;
  plan_name: string;
  amount_cents: number;
  billing_cadence: string | null;
  discount_bps: number;
  payment_method_type: string | null;
  schedule_status: string;
  merchant_location_id: string | null;
  gymdesk_next_bill_on: string | null;
  crm_next_bill_on: string | null;
  paid_through_on: string | null;
  rate_2027_cents: number | null;
  rate_source: string | null;
  rate_effective_on: string | null;
  membership_status: string | null;
  family_id: string | null;
  member_id: string | null;
  manual_payment: boolean;
  autopay_method: string | null;
  anchor_day: number | null;
};

type SavedProfile = {
  locationId: string;
  customerProfileId: string;
  paymentProfileId: string;
  methodType: 'card' | 'bank' | null;
  expMonth: number | null;
  expYear: number | null;
  isDefault?: boolean;
  shared?: boolean;
  linkDefault?: boolean;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function int(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function dayOf(iso: string): number {
  return Number(iso.slice(8, 10));
}

function asBool(value: unknown): boolean {
  return value === true;
}

/** 2027 rate when both the amount and the effective date are set and the bill date has arrived. */
export function chooseTuitionCents(input: {
  amountCents: number;
  rate2027Cents: number | null;
  rateEffectiveOn: string | null;
  billDate: string;
}): RateChoice {
  const rate = input.rate2027Cents;
  const effective = input.rateEffectiveOn;
  if (rate != null && Number.isFinite(rate) && effective && DAY.test(effective) && input.billDate >= effective) {
    return { amountCents: Math.max(0, Math.round(rate)), rateSource: 'rate_2027' };
  }
  return { amountCents: Math.max(0, Math.round(input.amountCents || 0)), rateSource: 'amount_cents' };
}

/**
 * Imported GymDesk amounts are already net, and the loader stores discount_bps = 0.
 * Apply discount_bps only when it is actually set, so a net amount is not discounted twice.
 */
export function applyImportedDiscount(amountCents: number, discountBps: number): number {
  if (!(discountBps > 0)) return amountCents;
  return netTuitionCents(amountCents, discountBps);
}

export function cadenceOf(raw: string | null | undefined): RecurringCadence | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    return parseBillingFrequency(text);
  } catch {
    return null;
  }
}

/** Next draft after a successful charge. Monthly steps keep the original billing day. */
export function advanceBillDate(billDate: string, cadence: Cadence, anchorDay?: number | null): string {
  return stepCadence(billDate, cadence, anchorDay);
}

export function dueDateOf(row: { crm_next_bill_on?: string | null; gymdesk_next_bill_on?: string | null }): string | null {
  const crm = row.crm_next_bill_on && DAY.test(row.crm_next_bill_on) ? row.crm_next_bill_on : null;
  const gymdesk = row.gymdesk_next_bill_on && DAY.test(row.gymdesk_next_bill_on) ? row.gymdesk_next_bill_on : null;
  return crm || gymdesk;
}

export function recurringInvoiceNumber(scheduleId: string, billDate: string): string {
  const hex = scheduleId.replace(/-/g, '').slice(-12);
  const ymd = billDate.replace(/-/g, '').slice(2);
  return `r${hex}${ymd}`.slice(0, 20);
}

export function liveGatesOpen(env: RecurringBillingEnv, config: RecurringConfig): boolean {
  if (!config.enabled || config.dryRun) return false;
  if (env.BILLING_CHARGES_ENABLED !== '1') return false;
  try {
    return resolveChargeGateway(env).mode === 'live';
  } catch {
    return false;
  }
}

export function merchantAccountId(locationId: string, merchantLocationId: string | null): string {
  const raw = (merchantLocationId || '').trim() || locationId;
  try {
    return merchantAccountKey(raw);
  } catch {
    try {
      return merchantAccountKey(locationId);
    } catch {
      return raw;
    }
  }
}

function feeCentsFor(tuitionCents: number, method: PayMethod, fee: FeeConfig): number {
  return processingFeeCents({
    amountCents: tuitionCents,
    method: method === 'bank' ? 'ach' : 'card',
    cardFeeBps: fee.cardFeeBps,
    cardFeeFixedCents: fee.cardFeeFixedCents,
    achFeeBps: fee.achFeeBps,
    achFeeCents: fee.achFeeCents,
    passThrough: fee.passThrough,
  });
}

function autopayOf(row: ScheduleRow): 'card' | 'bank' | null {
  if (row.autopay_method === 'card' || row.autopay_method === 'bank') return row.autopay_method;
  const kind = classifyPaymentMethod(row.payment_method_type || '');
  if (kind === 'card' || kind === 'bank') return kind;
  return null;
}

function isManual(row: ScheduleRow): boolean {
  if (row.manual_payment) return true;
  return classifyPaymentMethod(row.payment_method_type || '') === 'manual';
}

async function loadConfig(db: Queryable): Promise<RecurringConfig> {
  try {
    const res = await db.query(
      `select enabled, dry_run from recurring_billing_config where id = 1`,
    );
    const row = res.rows[0];
    if (!row) return { enabled: false, dryRun: true };
    return { enabled: asBool(row.enabled), dryRun: row.dry_run !== false };
  } catch {
    return { enabled: false, dryRun: true };
  }
}

async function loadFee(db: Queryable, merchantLocationId: string): Promise<FeeConfig> {
  try {
    return await loadMerchantFee(db, merchantLocationId);
  } catch {
    return { ...DEFAULT_PROCESSING_FEE };
  }
}

async function loadDueSchedules(db: Queryable, billDate: string, locationId: string | null): Promise<ScheduleRow[]> {
  const params: unknown[] = [billDate];
  let locSql = '';
  if (locationId) {
    params.push(locationId);
    locSql = ' and s.location_id = $2';
  }
  const res = await db.query(
    `select s.id::text as id,
            s.location_id,
            s.gymdesk_member_id,
            s.membership_id::text as membership_id,
            s.plan_name,
            s.amount_cents,
            s.billing_cadence,
            s.discount_bps,
            s.payment_method_type,
            s.schedule_status,
            s.merchant_location_id,
            to_char(s.gymdesk_next_bill_on, 'YYYY-MM-DD') as gymdesk_next_bill_on,
            to_char(s.crm_next_bill_on, 'YYYY-MM-DD') as crm_next_bill_on,
            to_char(s.paid_through_on, 'YYYY-MM-DD') as paid_through_on,
            s.rate_2027_cents,
            s.rate_source,
            to_char(s.rate_effective_on, 'YYYY-MM-DD') as rate_effective_on,
            ms.status::text as membership_status,
            ms.family_id::text as family_id,
            ms.manual_payment,
            ms.autopay_method,
            ms.anchor_day,
            (
              select mm.member_id::text
                from membership_members mm
               where mm.membership_id = ms.id
               order by mm.member_id
               limit 1
            ) as member_id
       from imported_billing_schedules s
       left join memberships ms on ms.id = s.membership_id
      where s.schedule_status in ('active', 'paused')
        and coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on) is not null
        and coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on) <= $1::date
        ${locSql}
      order by s.location_id, s.gymdesk_member_id, s.id`,
    params,
  );
  return res.rows.map(row => ({
    id: String(row.id),
    location_id: String(row.location_id),
    gymdesk_member_id: String(row.gymdesk_member_id || ''),
    membership_id: row.membership_id == null ? null : String(row.membership_id),
    plan_name: String(row.plan_name || ''),
    amount_cents: int(row.amount_cents),
    billing_cadence: row.billing_cadence == null ? null : String(row.billing_cadence),
    discount_bps: int(row.discount_bps),
    payment_method_type: row.payment_method_type == null ? null : String(row.payment_method_type),
    schedule_status: String(row.schedule_status || ''),
    merchant_location_id: row.merchant_location_id == null ? null : String(row.merchant_location_id),
    gymdesk_next_bill_on: asDay(row.gymdesk_next_bill_on),
    crm_next_bill_on: asDay(row.crm_next_bill_on),
    paid_through_on: asDay(row.paid_through_on),
    rate_2027_cents: row.rate_2027_cents == null ? null : int(row.rate_2027_cents),
    rate_source: row.rate_source == null ? null : String(row.rate_source),
    rate_effective_on: asDay(row.rate_effective_on),
    membership_status: row.membership_status == null ? null : String(row.membership_status),
    family_id: row.family_id == null ? null : String(row.family_id),
    member_id: row.member_id == null ? null : String(row.member_id),
    manual_payment: asBool(row.manual_payment),
    autopay_method: row.autopay_method == null ? null : String(row.autopay_method),
    anchor_day: row.anchor_day == null ? null : int(row.anchor_day),
  }));
}

async function membershipOnHold(db: Queryable, membershipId: string, on: string): Promise<boolean> {
  const holds = await db.query(
    `select 1
       from holds
      where membership_id = $1
        and status in ('approved', 'active')
        and start_on <= $2::date
        and (end_on is null or end_on >= $2::date)
      limit 1`,
    [membershipId, on],
  );
  if (holds.rowCount) return true;
  try {
    const freezes = await db.query(
      `select 1
         from membership_freezes
        where membership_id = $1
          and status = 'active'
          and start_on <= $2::date
          and (end_on is null or end_on >= $2::date)
        limit 1`,
      [membershipId, on],
    );
    return !!freezes.rowCount;
  } catch {
    return false;
  }
}

async function loadProfiles(
  db: Queryable,
  input: { familyId: string | null; locationId: string; merchantLocationId: string; gymdeskMemberId: string; on: string },
): Promise<SavedProfile[]> {
  const out: SavedProfile[] = [];
  const seen = new Set<string>();
  if (input.familyId) {
    const result = await db.query(
      `select pp.location_id as merchant_location_id,
              pp.customer_profile_id,
              pp.payment_profile_id,
              pp.method_type,
              pp.exp_month,
              pp.exp_year,
              pp.is_default,
              pp.family_id <> $2::uuid as shared,
              ${linkDefaultSql('$2::uuid')} as link_default
         from payment_profiles pp
         left join payment_profile_links ppl
           on ppl.profile_id = pp.id
          and ppl.merchant_location_id = pp.location_id
        where pp.link_status = 'confirmed'
          and pp.location_id = $1
          and (
            pp.family_id = $2::uuid
            or (ppl.family_id = $2::uuid and ppl.location_id = $3)
          )`,
      [input.merchantLocationId, input.familyId, input.locationId],
    );
    for (const row of result.rows) {
      const paymentProfileId = String(row.payment_profile_id || '');
      if (!paymentProfileId || seen.has(paymentProfileId)) continue;
      seen.add(paymentProfileId);
      out.push({
        locationId: String(row.merchant_location_id || input.merchantLocationId),
        customerProfileId: String(row.customer_profile_id || ''),
        paymentProfileId,
        methodType: row.method_type === 'bank' || row.method_type === 'card' ? row.method_type : null,
        expMonth: row.exp_month == null ? null : int(row.exp_month),
        expYear: row.exp_year == null ? null : int(row.exp_year),
        isDefault: row.is_default === true,
        shared: row.shared === true,
        linkDefault: row.link_default === true,
      });
    }
  }
  if (!out.length && input.gymdeskMemberId) {
    try {
      // A family that has, or had, a method in the CRM chose what is on file. The import
      // row may name a card they removed, so it is only for families with neither.
      const cim = await db.query(
        `select cim.customer_profile_id, cim.payment_profile_id, cim.method_type, cim.exp_month, cim.exp_year
           from imported_cim_links cim
          where cim.location_id = $1
            and cim.gymdesk_member_id = $2
            and cim.link_state = 'linked'
            and not exists (
              select 1 from payment_profiles pp
               where pp.location_id = $3 and pp.family_id in (cim.family_id, $4::uuid)
            )
            and not exists (
              select 1 from payment_profile_links ppl
               where ppl.merchant_location_id = $3 and ppl.family_id in (cim.family_id, $4::uuid)
            )
            and not exists (
              select 1 from payment_method_removals pmr
               where pmr.merchant_location_id = $3 and pmr.family_id in (cim.family_id, $4::uuid)
            )`,
        [input.locationId, input.gymdeskMemberId, input.merchantLocationId, input.familyId],
      );
      for (const row of cim.rows) {
        const paymentProfileId = String(row.payment_profile_id || '');
        const customerProfileId = String(row.customer_profile_id || '');
        if (!paymentProfileId || !customerProfileId || seen.has(paymentProfileId)) continue;
        seen.add(paymentProfileId);
        out.push({
          locationId: input.merchantLocationId,
          customerProfileId,
          paymentProfileId,
          methodType: row.method_type === 'bank' || row.method_type === 'card' ? row.method_type : null,
          expMonth: row.exp_month == null ? null : int(row.exp_month),
          expYear: row.exp_year == null ? null : int(row.exp_year),
        });
      }
    } catch {
      // imported_cim_links is a fallback. A missing table is a missing profile.
    }
  }
  return out;
}

async function loadPayer(db: Queryable, familyId: string | null): Promise<{ email: string | null; phone: string | null }> {
  if (!familyId) return { email: null, phone: null };
  try {
    const res = await db.query(
      `select g.email, g.phone
         from guardian_families gf
         join guardians g on g.id = gf.guardian_id
        where gf.family_id = $1
        order by case when gf.role = 'payer' then 0 else 1 end, g.email
        limit 1`,
      [familyId],
    );
    const row = res.rows[0];
    return {
      email: row?.email == null ? null : String(row.email),
      phone: row?.phone == null ? null : String(row.phone),
    };
  } catch {
    return { email: null, phone: null };
  }
}

async function existingItem(db: Queryable, scheduleId: string, billDate: string): Promise<{
  liveClaim: boolean;
  status: string;
} | null> {
  const res = await db.query(
    `select live_claim, status from recurring_billing_items
      where schedule_id = $1 and bill_date = $2::date`,
    [scheduleId, billDate],
  );
  const row = res.rows[0];
  if (!row) return null;
  return { liveClaim: asBool(row.live_claim), status: String(row.status || '') };
}

async function writeItem(
  db: Queryable,
  runId: string,
  item: DailyRunItem,
  liveClaim: boolean,
): Promise<'inserted' | 'updated' | 'conflict'> {
  const inserted = await db.query(
    `insert into recurring_billing_items
       (run_id, schedule_id, bill_date, location_id, membership_id,
        amount_cents, fee_cents, total_cents, rate_source, status,
        live_claim, gateway_transaction_id, reason, notification_status)
     values ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     on conflict (schedule_id, bill_date) do nothing
     returning id`,
    [
      runId, item.scheduleId, item.billDate, item.locationId, item.membershipId,
      item.amountCents, item.feeCents, item.totalCents, item.rateSource, item.status,
      liveClaim, item.gatewayTransactionId, item.reason, item.notificationStatus,
    ],
  );
  if (inserted.rowCount) return 'inserted';
  if (!liveClaim) {
    const updated = await db.query(
      `update recurring_billing_items
          set run_id = $1,
              amount_cents = $4,
              fee_cents = $5,
              total_cents = $6,
              rate_source = $7,
              status = $8,
              reason = $9,
              notification_status = $10,
              updated_at = now()
        where schedule_id = $2
          and bill_date = $3::date
          and live_claim = false
        returning id`,
      [
        runId, item.scheduleId, item.billDate,
        item.amountCents, item.feeCents, item.totalCents, item.rateSource,
        item.status, item.reason, item.notificationStatus,
      ],
    );
    return updated.rowCount ? 'updated' : 'conflict';
  }
  const claimed = await db.query(
    `update recurring_billing_items
        set run_id = $1,
            amount_cents = $4,
            fee_cents = $5,
            total_cents = $6,
            rate_source = $7,
            status = 'planned',
            live_claim = true,
            reason = null,
            updated_at = now()
      where schedule_id = $2
        and bill_date = $3::date
        and live_claim = false
      returning id`,
    [
      runId, item.scheduleId, item.billDate,
      item.amountCents, item.feeCents, item.totalCents, item.rateSource,
    ],
  );
  return claimed.rowCount ? 'updated' : 'conflict';
}

async function finishItem(
  db: Queryable,
  scheduleId: string,
  billDate: string,
  patch: {
    status: DailyItemStatus;
    gatewayTransactionId?: string | null;
    reason?: string | null;
    notificationStatus?: string | null;
  },
): Promise<void> {
  await db.query(
    `update recurring_billing_items
        set status = $3,
            gateway_transaction_id = coalesce($4, gateway_transaction_id),
            reason = $5,
            notification_status = coalesce($6, notification_status),
            updated_at = now()
      where schedule_id = $1 and bill_date = $2::date`,
    [
      scheduleId, billDate, patch.status,
      patch.gatewayTransactionId ?? null,
      patch.reason ?? null,
      patch.notificationStatus ?? null,
    ],
  );
}

async function advanceSchedule(db: Queryable, scheduleId: string, nextBillOn: string): Promise<void> {
  await db.query(
    `update imported_billing_schedules
        set crm_next_bill_on = $2::date
      where id = $1`,
    [scheduleId, nextBillOn],
  );
}

function skipItem(base: Omit<DailyRunItem, 'status' | 'reason' | 'gatewayTransactionId' | 'notificationStatus'>, reason: string, status: DailyItemStatus = 'skipped'): DailyRunItem {
  return {
    ...base,
    status,
    reason,
    gatewayTransactionId: null,
    notificationStatus: null,
  };
}

function isDecline(err: unknown): boolean {
  if (!(err instanceof CrmError)) return false;
  if (err.code === 'charge_declined' || err.code === 'declined') return true;
  return String(err.details?.responseCode ?? '') === '2' || String(err.details?.gatewayCode ?? '') === '2';
}

function summarize(items: DailyRunItem[]) {
  const planned = items.filter(i => i.status === 'planned' || i.status === 'charged');
  return {
    plannedCount: planned.length,
    chargedCount: items.filter(i => i.status === 'charged').length,
    declinedCount: items.filter(i => i.status === 'declined').length,
    skippedCount: items.filter(i => i.status === 'skipped').length,
    missingProfileCount: items.filter(i => i.status === 'missing_profile').length,
    errorCount: items.filter(i => i.status === 'error').length,
    plannedCents: planned.reduce((sum, i) => sum + i.totalCents, 0),
    chargedCents: items.filter(i => i.status === 'charged').reduce((sum, i) => sum + i.totalCents, 0),
  };
}

/**
 * Run the daily imported-schedule billing pass.
 * Dry-run never calls the gateway, never advances crm_next_bill_on, and never sends.
 */
export async function runDailyRecurringBilling(
  pool: SqlPool,
  env: RecurringBillingEnv,
  input: DailyRunInput,
  deps: DailyRunDeps = {},
): Promise<DailyRunResult> {
  const billDate = input.billDate && DAY.test(input.billDate) ? input.billDate : chicagoToday(deps.now);
  if (!DAY.test(billDate)) throw new CrmError(400, 'bad_date', 'billDate must be YYYY-MM-DD.');
  const locationId = input.locationId ? String(input.locationId).trim() : null;
  if (locationId && !isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');

  const config = await loadConfig(pool);
  const wantsLive = input.triggeredBy === 'manual'
    ? input.dryRun === false && input.confirm === true
    : config.enabled && !config.dryRun;

  if (input.triggeredBy === 'manual' && input.dryRun === false) {
    if (input.confirm !== true) {
      throw new CrmError(400, 'confirm_required', 'A live manual run needs confirm: true.');
    }
    if (!config.enabled) {
      throw new CrmError(403, 'runner_disabled', 'recurring_billing_config.enabled is false.');
    }
    if (config.dryRun) {
      throw new CrmError(403, 'dry_run_locked', 'recurring_billing_config.dry_run is true.');
    }
    if (!liveGatesOpen(env, config)) {
      throw new CrmError(403, 'live_gates_closed', 'Live charging needs BILLING_CHARGES_ENABLED, AUTHORIZENET_MODE=live, and AUTHORIZENET_LIVE=1.');
    }
  }

  const live = wantsLive && liveGatesOpen(env, config);
  const mode: 'dry_run' | 'live' = live ? 'live' : 'dry_run';

  const started = await pool.query(
    `insert into recurring_billing_runs (run_date, mode, triggered_by, actor_email)
     values ($1::date, $2, $3, $4)
     returning id`,
    [billDate, mode, input.triggeredBy, input.actorEmail || null],
  );
  const runId = String(started.rows[0]?.id || '');
  if (!runId) throw new CrmError(500, 'run_failed', 'Could not start the billing run.');

  const items: DailyRunItem[] = [];
  const errors: string[] = [];
  const charge = deps.attemptCharge || attemptCharge;
  let gates: Map<string, SchoolGate> = new Map();
  try {
    gates = await loadSchoolChargeGates(pool);
  } catch (err) {
    errors.push('school_gates_unavailable');
    void err;
  }

  let schedules: ScheduleRow[] = [];
  try {
    schedules = await loadDueSchedules(pool, billDate, locationId);
  } catch (err) {
    errors.push('schedules_unavailable');
    await pool.query(
      `update recurring_billing_runs
          set finished_at = now(), error_summary = $2, error_count = 1
        where id = $1`,
      [runId, 'schedules_unavailable'],
    );
    throw err instanceof CrmError ? err : new CrmError(500, 'run_failed', 'Could not load billing schedules.');
  }

  const feeCache = new Map<string, FeeConfig>();

  for (const row of schedules) {
    const dueOn = dueDateOf(row);
    const invoiceNumber = dueOn ? recurringInvoiceNumber(row.id, dueOn) : recurringInvoiceNumber(row.id, billDate);
    const chosen = chooseTuitionCents({
      amountCents: row.amount_cents,
      rate2027Cents: row.rate_2027_cents,
      rateEffectiveOn: row.rate_effective_on,
      billDate: dueOn || billDate,
    });
    const tuitionCents = applyImportedDiscount(chosen.amountCents, row.discount_bps);
    const merchantId = merchantAccountId(row.location_id, row.merchant_location_id);
    const base = {
      scheduleId: row.id,
      billDate: dueOn || billDate,
      locationId: row.location_id,
      membershipId: row.membership_id,
      memberId: row.member_id,
      amountCents: tuitionCents,
      feeCents: 0,
      totalCents: tuitionCents,
      rateSource: chosen.rateSource,
      invoiceNumber,
    };

    try {
      if (!dueOn) {
        const item = skipItem(base, 'no_due_date');
        await writeItem(pool, runId, item, false);
        items.push(item);
        continue;
      }
      if (row.schedule_status !== 'active') {
        const item = skipItem(base, 'paused');
        await writeItem(pool, runId, item, false);
        items.push(item);
        continue;
      }
      if (!row.membership_id) {
        const item = skipItem(base, 'no_membership');
        await writeItem(pool, runId, item, false);
        items.push(item);
        continue;
      }
      const status = row.membership_status || '';
      if (status === 'cancelled' || status === 'hold') {
        const item = skipItem(base, status === 'hold' ? 'on_hold' : 'cancelled');
        await writeItem(pool, runId, item, false);
        items.push(item);
        continue;
      }
      if (await membershipOnHold(pool, row.membership_id, dueOn)) {
        const item = skipItem(base, 'on_hold');
        await writeItem(pool, runId, item, false);
        items.push(item);
        continue;
      }
      if (isManual(row)) {
        const item = skipItem(base, 'manual_payment');
        await writeItem(pool, runId, item, false);
        items.push(item);
        continue;
      }
      if (row.paid_through_on && dueOn <= row.paid_through_on) {
        const item = skipItem(base, 'already_paid');
        await writeItem(pool, runId, item, false);
        items.push(item);
        continue;
      }
      if (!(tuitionCents > 0)) {
        const item = skipItem(base, 'zero_amount');
        await writeItem(pool, runId, item, false);
        items.push(item);
        continue;
      }
      const cadence = cadenceOf(row.billing_cadence);
      if (!cadence) {
        const item = skipItem(base, 'unknown_cadence', 'error');
        await writeItem(pool, runId, item, false);
        items.push(item);
        continue;
      }

      const gate = gates.get(merchantId);
      if (!schoolChargeAllowed(gate, 'live')) {
        const item = skipItem(base, schoolBlockReason(gate, 'live'));
        await writeItem(pool, runId, item, false);
        items.push(item);
        continue;
      }

      const prior = await existingItem(pool, row.id, dueOn);
      if (prior?.liveClaim) {
        const item = skipItem(base, 'already_claimed');
        items.push(item);
        continue;
      }

      if (!feeCache.has(merchantId)) feeCache.set(merchantId, await loadFee(pool, merchantId));
      const fee = feeCache.get(merchantId)!;
      const profiles = await loadProfiles(pool, {
        familyId: row.family_id,
        locationId: row.location_id,
        merchantLocationId: merchantId,
        gymdeskMemberId: row.gymdesk_member_id,
        on: dueOn,
      });
      const picked = pickPaymentWithFallback(profiles, {
        merchantLocationId: merchantId,
        autopayMethod: autopayOf(row),
        on: dueOn,
      });
      if (!picked.profile || !picked.profile.paymentProfileId || !picked.profile.customerProfileId) {
        const item = skipItem(base, 'missing_profile', 'missing_profile');
        await writeItem(pool, runId, item, false);
        items.push(item);
        continue;
      }
      const method: PayMethod = picked.method === 'bank' ? 'bank' : 'card';
      const feeCents = feeCentsFor(tuitionCents, method, fee);
      const priced = {
        ...base,
        feeCents,
        totalCents: tuitionCents + feeCents,
      };

      if (!live) {
        const item: DailyRunItem = {
          ...priced,
          status: 'planned',
          gatewayTransactionId: null,
          reason: null,
          notificationStatus: 'skipped_dry_run',
        };
        await writeItem(pool, runId, item, false);
        items.push(item);
        continue;
      }

      const claimItem: DailyRunItem = {
        ...priced,
        status: 'planned',
        gatewayTransactionId: null,
        reason: null,
        notificationStatus: null,
      };
      const claimed = await writeItem(pool, runId, claimItem, true);
      if (claimed === 'conflict') {
        items.push(skipItem(priced, 'already_claimed'));
        continue;
      }

      let approved: { transactionId?: string | null } | null = null;
      let failure: unknown = null;
      try {
        approved = await charge(env, {
          customerProfileId: picked.profile.customerProfileId,
          paymentProfileId: picked.profile.paymentProfileId,
          amountCents: priced.totalCents,
          invoiceNumber,
          locationId: row.location_id,
          merchantLocationId: merchantId,
          paymentProfileType: method,
        }, { fetch: deps.fetch });
      } catch (err) {
        failure = err;
      }

      if (approved) {
        const anchorDay = row.anchor_day && row.anchor_day >= 1 && row.anchor_day <= 31
          ? row.anchor_day
          : dayOf(row.gymdesk_next_bill_on || dueOn);
        const nextBill = advanceBillDate(dueOn, cadence, anchorDay);
        try {
          await advanceSchedule(pool, row.id, nextBill);
        } catch {
          errors.push(`advance_failed:${row.id}`);
        }
        await finishItem(pool, row.id, dueOn, {
          status: 'charged',
          gatewayTransactionId: approved.transactionId ?? null,
        });
        items.push({
          ...priced,
          status: 'charged',
          gatewayTransactionId: approved.transactionId ?? null,
          reason: null,
          notificationStatus: null,
        });
        continue;
      }

      const decline = isDecline(failure);
      const reason = failure instanceof Error ? failure.message : String(failure || 'charge_error');
      await finishItem(pool, row.id, dueOn, {
        status: decline ? 'declined' : 'error',
        reason: reason.slice(0, 500),
      });
      items.push({
        ...priced,
        status: decline ? 'declined' : 'error',
        gatewayTransactionId: null,
        reason: reason.slice(0, 500),
        notificationStatus: null,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'schedule_error';
      const item = skipItem(base, reason.slice(0, 500), 'error');
      try {
        await writeItem(pool, runId, item, false);
      } catch {
        // Keep going. One bad schedule must not stop the batch.
      }
      items.push(item);
      errors.push(reason.slice(0, 120));
    }
  }

  if (live) {
    const followItems = items
      .filter(item => item.status === 'charged' || item.status === 'declined')
      .map(item => ({
        id: item.membershipId || item.scheduleId,
        memberId: item.memberId,
        locationId: item.locationId,
        on: item.billDate,
        invoiceNumber: item.invoiceNumber,
        amountCents: item.totalCents,
        outcome: item.status === 'charged' ? 'charged' as const : 'failed' as const,
        transactionId: item.gatewayTransactionId,
        needsStaff: item.status === 'declined',
        reason: item.reason,
      }));
    const followUp = deps.followUp || followUpDepsFromEnv(env, pool);
    try {
      const familyBySchedule = new Map(schedules.map(row => [row.id, row.family_id]));
      await applyChargeRunFollowUp(followUp, { items: followItems }, async (followItem) => {
        const match = items.find(item => item.invoiceNumber === followItem.invoiceNumber);
        const familyId = match ? familyBySchedule.get(match.scheduleId) || null : null;
        const payer = await loadPayer(pool, familyId);
        return {
          email: payer.email,
          phone: payer.phone,
          familyId,
          memberId: followItem.memberId,
        };
      });
      for (const item of items) {
        if (item.status === 'charged' || item.status === 'declined') {
          item.notificationStatus = 'attempted';
          try {
            await finishItem(pool, item.scheduleId, item.billDate, {
              status: item.status,
              notificationStatus: 'attempted',
            });
          } catch {
            // Notification bookkeeping must not change the charge result.
          }
        }
      }
    } catch {
      // A receipt or a notice must not change the charge result.
    }
    try {
      await openRescuesFromChargeRun(pool as unknown as Sql, env, followItems);
    } catch {
      // A rescue case must not change the charge result.
    }
  }

  const totals = summarize(items);
  const errorSummary = errors.length ? errors.slice(0, 20).join('; ').slice(0, 1000) : null;
  await pool.query(
    `update recurring_billing_runs
        set planned_count = $2,
            charged_count = $3,
            declined_count = $4,
            skipped_count = $5,
            missing_profile_count = $6,
            error_count = $7,
            planned_cents = $8,
            charged_cents = $9,
            finished_at = now(),
            error_summary = $10
      where id = $1`,
    [
      runId,
      totals.plannedCount,
      totals.chargedCount,
      totals.declinedCount,
      totals.skippedCount,
      totals.missingProfileCount,
      totals.errorCount,
      totals.plannedCents,
      totals.chargedCents,
      errorSummary,
    ],
  );

  return {
    id: runId,
    runDate: billDate,
    mode,
    triggeredBy: input.triggeredBy,
    ...totals,
    items,
    config,
  };
}

function runView(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    runDate: asDay(row.run_date),
    mode: String(row.mode),
    triggeredBy: String(row.triggered_by),
    plannedCount: int(row.planned_count),
    chargedCount: int(row.charged_count),
    declinedCount: int(row.declined_count),
    skippedCount: int(row.skipped_count),
    missingProfileCount: int(row.missing_profile_count),
    errorCount: int(row.error_count),
    plannedCents: int(row.planned_cents),
    chargedCents: int(row.charged_cents),
    startedAt: row.started_at ? String(row.started_at) : null,
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    errorSummary: row.error_summary == null ? null : String(row.error_summary),
    actorEmail: row.actor_email == null ? null : String(row.actor_email),
  };
}

function itemView(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    scheduleId: String(row.schedule_id),
    billDate: asDay(row.bill_date),
    locationId: String(row.location_id),
    membershipId: row.membership_id == null ? null : String(row.membership_id),
    amountCents: int(row.amount_cents),
    feeCents: int(row.fee_cents),
    totalCents: int(row.total_cents),
    rateSource: row.rate_source == null ? null : String(row.rate_source),
    status: String(row.status),
    liveClaim: asBool(row.live_claim),
    gatewayTransactionId: row.gateway_transaction_id == null ? null : String(row.gateway_transaction_id),
    reason: row.reason == null ? null : String(row.reason),
    notificationStatus: row.notification_status == null ? null : String(row.notification_status),
  };
}

export function isDailyRecurringBillingPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'admin' || parts[2] !== 'billing') return false;
  if (parts.length === 4 && parts[3] === 'runs' && method === 'GET') return true;
  if (parts.length === 5 && parts[3] === 'runs' && method === 'GET') return true;
  if (parts.length === 4 && parts[3] === 'run' && method === 'POST') return true;
  return false;
}

async function listRuns(pool: SqlPool, actor: Actor, search: URLSearchParams) {
  assertFinance(actor);
  const limitRaw = Number(search.get('limit'));
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 && limitRaw <= 200 ? limitRaw : 50;
  const config = await loadConfig(pool);
  const runs = await pool.query(
    `select id, run_date, mode, triggered_by, planned_count, charged_count, declined_count,
            skipped_count, missing_profile_count, error_count, planned_cents, charged_cents,
            started_at, finished_at, error_summary, actor_email
       from recurring_billing_runs
      order by run_date desc, started_at desc
      limit ${limit}`,
  );
  return {
    status: 200,
    body: {
      config: { enabled: config.enabled, dryRun: config.dryRun },
      runs: runs.rows.map(runView),
    },
  };
}

async function getRun(pool: SqlPool, actor: Actor, id: string) {
  assertFinance(actor);
  const runId = assertUuid(id);
  const run = await pool.query(
    `select id, run_date, mode, triggered_by, planned_count, charged_count, declined_count,
            skipped_count, missing_profile_count, error_count, planned_cents, charged_cents,
            started_at, finished_at, error_summary, actor_email
       from recurring_billing_runs where id = $1`,
    [runId],
  );
  if (!run.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const items = await pool.query(
    `select id, schedule_id, bill_date, location_id, membership_id, amount_cents, fee_cents,
            total_cents, rate_source, status, live_claim, gateway_transaction_id, reason,
            notification_status
       from recurring_billing_items
      where run_id = $1
      order by location_id, bill_date, schedule_id`,
    [runId],
  );
  const visible = items.rows.filter(row => canSeeLocation(actor, String(row.location_id)));
  return {
    status: 200,
    body: {
      ...runView(run.rows[0]),
      items: visible.map(itemView),
    },
  };
}

async function triggerRun(
  pool: SqlPool,
  actor: Actor,
  body: Record<string, unknown>,
  env: RecurringBillingEnv,
  deps: DailyRunDeps,
) {
  assertFinance(actor);
  if (findCardPayload(body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  }
  const dryRun = body.dryRun !== false && body.dry_run !== false;
  const confirm = body.confirm === true;
  const billDate = body.billDate || body.bill_date || body.runDate || body.run_date;
  const locationRaw = body.locationId ?? body.location_id;
  const locationId = locationRaw == null || String(locationRaw).trim() === ''
    ? null
    : String(locationRaw).trim();
  if (locationId) {
    if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  }
  const result = await runDailyRecurringBilling(pool, env, {
    billDate: billDate == null ? undefined : String(billDate),
    triggeredBy: 'manual',
    dryRun,
    confirm,
    actorEmail: actor.email,
    locationId,
  }, deps);
  return { status: 200, body: result };
}

export async function handleDailyRecurringBilling(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: RecurringBillingEnv;
  deps?: DailyRunDeps;
}): Promise<{ status: number; body: unknown }> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  try {
    if (ctx.parts.length === 5) return await getRun(ctx.pool, ctx.actor, ctx.parts[4]);
    if (ctx.method === 'POST') return await triggerRun(ctx.pool, ctx.actor, ctx.body, ctx.env, ctx.deps || {});
    return await listRuns(ctx.pool, ctx.actor, ctx.search);
  } catch (err) {
    rethrowDb(err);
  }
}

/** Cron entry. Always safe: config defaults keep the run in dry-run. */
export async function runDailyRecurringBillingCron(
  pool: SqlPool,
  env: RecurringBillingEnv,
  deps: DailyRunDeps = {},
): Promise<DailyRunResult> {
  return runDailyRecurringBilling(pool, env, {
    triggeredBy: 'cron',
    actorEmail: null,
  }, deps);
}
