/**
 * Who the daily billing run would charge, skip, settle, or leave for a person.
 *
 * planBillingRun only reads. The preview, the morning run, and a staff retry all use it,
 * so what staff are shown is what the run does. daily-recurring-billing.ts carries the
 * plan out. Nothing here charges a card, writes, or calls the network.
 *
 * A member is charged only when every rule says so. Anything unclear becomes a decision
 * for a person, because a wrong charge is worse than a late one.
 */
import { addDays, merchantAccountKey, parseBillingFrequency, stepCadence, type Cadence, type RecurringCadence } from './billing.ts';
import type { FeeConfig, PayMethod } from './billing-rules.ts';
import { processingFeeCents } from './billing-wave2.ts';
import { schoolBlockReason, schoolChargeAllowed, type SchoolGate } from './charge-ledger.ts';
import { asDay } from './dates.ts';
import { parseRetryDays } from './dunning-config.ts';
import { inclusiveDays } from './hold-proration.ts';
import { classifyPaymentMethod } from './import-job.ts';
import { pickPaymentWithFallback, type Queryable } from './payment-link.ts';
import { importedInLedgerSql, splitCents } from './payments-ledger.ts';
import { loadMerchantFee, savedMethodLabel } from './pos-method.ts';
import { netTuitionCents } from './shadow-billing.ts';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function int(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

const text = (value: unknown): string | null => (value == null ? null : String(value));

// ---------------------------------------------------------------------------
// Price, dates, and ids for one schedule.
// ---------------------------------------------------------------------------

export type RateChoice = {
  amountCents: number;
  rateSource: 'rate_2027' | 'amount_cents';
};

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
  const value = String(raw || '').trim();
  if (!value) return null;
  try {
    return parseBillingFrequency(value);
  } catch {
    return null;
  }
}

/** The next bill date. Monthly steps keep the original billing day. */
export function advanceBillDate(billDate: string, cadence: Cadence, anchorDay?: number | null): string {
  return stepCadence(billDate, cadence, anchorDay);
}

const WEEKS: Partial<Record<Cadence, number>> = { weekly: 1, every_2_weeks: 2, every_4_weeks: 4 };
const MONTHS: Partial<Record<Cadence, number>> = { monthly: 1, every_6_months: 6, yearly: 12 };

export function previousBillDate(billDate: string, cadence: Cadence, anchorDay?: number | null): string {
  const weeks = WEEKS[cadence];
  if (weeks) return addDays(billDate, -7 * weeks);
  const back = new Date(Date.UTC(Number(billDate.slice(0, 4)), Number(billDate.slice(5, 7)) - 1 - (MONTHS[cadence] || 1), 1));
  const last = new Date(Date.UTC(back.getUTCFullYear(), back.getUTCMonth() + 1, 0)).getUTCDate();
  back.setUTCDate(Math.min(anchorDay || Number(billDate.slice(8, 10)), last));
  return back.toISOString().slice(0, 10);
}

export function dueDateOf(row: { crm_next_bill_on?: string | null; gymdesk_next_bill_on?: string | null }): string | null {
  const crm = row.crm_next_bill_on && DAY.test(row.crm_next_bill_on) ? row.crm_next_bill_on : null;
  const gymdesk = row.gymdesk_next_bill_on && DAY.test(row.gymdesk_next_bill_on) ? row.gymdesk_next_bill_on : null;
  return crm || gymdesk;
}

/** 19 characters. The rescue case, notices, and ledger use it for the life of the bill. */
export function recurringInvoiceNumber(scheduleId: string, billDate: string): string {
  const hex = scheduleId.replace(/-/g, '').slice(-12);
  const ymd = billDate.replace(/-/g, '').slice(2);
  return `r${hex}${ymd}`.slice(0, 20);
}

/** What Authorize.net sees. A later try gets its own number, so it is not refused as a duplicate. */
export function gatewayInvoiceNumber(invoiceNumber: string, attempt: number): string {
  return attempt > 1 ? `${invoiceNumber}${attempt}` : invoiceNumber;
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

// ---------------------------------------------------------------------------
// Settings.
// ---------------------------------------------------------------------------

export type RecurringConfig = {
  enabled: boolean;
  dryRun: boolean;
  maxDaysLate: number;
  retryDays: number[];
  declineNotices: boolean;
};

const CONFIG_OFF: RecurringConfig = { enabled: false, dryRun: true, maxDaysLate: 5, retryDays: [3, 7], declineNotices: false };

/** Settings that cannot be read mean billing is off. */
export async function loadBillingConfig(db: Queryable): Promise<RecurringConfig> {
  try {
    const row = (await db.query(
      `select enabled, dry_run, max_days_late, retry_days, decline_notices from recurring_billing_config where id = 1`,
    )).rows[0];
    if (!row) return { ...CONFIG_OFF };
    return {
      enabled: row.enabled === true,
      dryRun: row.dry_run !== false,
      maxDaysLate: int(row.max_days_late, 5),
      retryDays: parseRetryDays(text(row.retry_days)),
      declineNotices: row.decline_notices === true,
    };
  } catch {
    return { ...CONFIG_OFF };
  }
}

export type SchoolBilling = {
  gate: SchoolGate;
  /** First bill date the CRM may charge. Null: never. */
  startOn: string | null;
  dayCapCents: number | null;
  /** Charged, or possibly charged, so far on the run date. */
  usedTodayCents: number;
};

/** Keyed by merchant account. */
export async function loadSchoolBilling(db: Queryable, on: string): Promise<Map<string, SchoolBilling>> {
  const rows = (await db.query(
    `select a.location_id, a.billing_paused, a.live_billing_enabled, a.environment, a.billing_start_on::text as start_on, a.billing_day_cap_cents,
            coalesce((select sum(i.total_cents) from recurring_billing_items i
                       where i.live_claim and i.status in ('planned', 'charged', 'unconfirmed')
                         and (i.attempted_at at time zone 'America/Chicago')::date = $1::date
                         and a.location_id = coalesce((select mr.merchant_location_id from merchant_routes mr where mr.location_id = i.location_id), i.location_id)), 0)::int as used_cents
       from merchant_accounts a`,
    [on],
  )).rows;
  return new Map(rows.map(row => [String(row.location_id), {
    gate: { paused: row.billing_paused === true, liveEnabled: row.live_billing_enabled === true, environment: String(row.environment || '').toLowerCase() },
    startOn: asDay(row.start_on),
    dayCapCents: row.billing_day_cap_cents == null ? null : int(row.billing_day_cap_cents),
    usedTodayCents: int(row.used_cents),
  }]));
}

// ---------------------------------------------------------------------------
// The plan.
// ---------------------------------------------------------------------------

/**
 * charge: bill the saved method. settle: another payment already covered it.
 * skip: nothing is owed now. decide: a person has to look. no_method: nothing to charge.
 */
export type PlanAction = 'charge' | 'settle' | 'skip' | 'decide' | 'no_method';

export type PlanReason =
  // skip
  | 'no_membership' | 'paused' | 'on_hold' | 'trial' | 'replaced' | 'cancelled' | 'no_active_student'
  | 'change_waiting' | 'skipped_by_staff' | 'moved_by_staff' | 'no_charge' | 'already_paid' | 'already_handled' | 'pays_in_person'
  | 'retry_later' | 'over_day_cap'
  // decide
  | 'two_schedules' | 'unknown_cadence' | 'before_start' | 'older_period' | 'late' | 'unpaid_in_person'
  | 'partial_payment' | 'payment_month_unclear' | 'paid_ahead' | 'declined' | 'charge_error' | 'answered_not_charged' | 'payment_returned'
  // no_method
  | 'no_saved_method' | 'card_expired'
  // settle
  | 'gymdesk_payment' | 'crm_payment';

/** Why a school cannot be charged at all right now. The preview still shows its lines. */
export type SchoolBlock = 'school_billing_off' | 'school_paused' | 'school_environment_mismatch' | 'school_environment_live' | 'no_start_date' | 'fee_unavailable';

export type PlanMethod = {
  profileId: string;
  customerProfileId: string;
  paymentProfileId: string;
  type: PayMethod;
  label: string;
  brand: string | null;
  last4: string | null;
  expires: string | null;
  isDefault: boolean;
};

export type SettledPart = { source: 'gymdesk' | 'ledger'; ref: string; cents: number };

export type PlanLine = {
  kind: 'due' | 'retry';
  /** The stored bill behind a retry. */
  itemId: string | null;
  attempt: number;
  retryOn: string | null;
  scheduleId: string;
  membershipId: string | null;
  familyId: string | null;
  memberId: string | null;
  memberNames: string;
  planName: string;
  locationId: string;
  merchantLocationId: string;
  dueOn: string;
  tuitionCents: number;
  feeCents: number;
  totalCents: number;
  rateSource: string | null;
  method: PlanMethod | null;
  action: PlanAction;
  reason: PlanReason | null;
  blockedBy: SchoolBlock | null;
  /** Where the bill date goes when this line is carried out. Null: it stays. */
  moveTo: string | null;
  /** The bill date after this one. */
  nextOn: string | null;
  settledWith: SettledPart[];
  /** Skipped for a hold: its last day, when it has one. */
  until: string | null;
  invoiceNumber: string;
};

export type BillingPlan = {
  on: string;
  config: RecurringConfig;
  schools: Map<string, SchoolBilling>;
  lines: PlanLine[];
};

type ScheduleRow = {
  id: string; locationId: string; merchantId: string; gymdeskMemberId: string; source: string;
  membershipId: string | null; planName: string; amountCents: number; cadence: RecurringCadence | null; discountBps: number;
  methodType: string | null; status: string; dueOn: string | null; anchorDay: number; paidThroughOn: string | null; billedThroughOn: string | null;
  rate2027Cents: number | null; rateEffectiveOn: string | null;
  membershipStatus: string; familyId: string | null; startedOn: string | null; endsOn: string | null; cancelOn: string | null; changeOn: string | null;
  manualPayment: boolean; autopayMethod: string | null;
  names: string; memberId: string | null; students: number; liveStudents: number; heldStudents: number; twins: number;
};

const SCHEDULE_SQL = `
  select s.id::text as id, s.location_id, s.gymdesk_member_id, s.source, s.membership_id::text as membership_id, s.plan_name,
         s.amount_cents, s.billing_cadence, s.discount_bps, s.payment_method_type, s.schedule_status, s.merchant_location_id,
         s.gymdesk_next_bill_on::text as gymdesk_next_bill_on, s.crm_next_bill_on::text as crm_next_bill_on,
         greatest(s.paid_through_on, ms.paid_through_on)::text as paid_through_on, s.crm_billed_through_on::text as billed_through_on,
         s.rate_2027_cents, s.rate_effective_on::text as rate_effective_on,
         ms.status::text as membership_status, ms.family_id::text as family_id, ms.started_on::text as started_on, ms.ends_on::text as ends_on,
         ms.manual_payment, ms.autopay_method, ms.anchor_day,
         (select min(sc.effective_on)::text from scheduled_cancellations sc where sc.membership_id = ms.id and sc.status = 'scheduled') as cancel_on,
         (select min(t.effective_on)::text from membership_transfers t where t.membership_id = ms.id and t.applied_at is null) as change_on,
         kid.names, kid.member_id, kid.students, kid.live_students, kid.held_students,
         (select count(*)::int from imported_billing_schedules o
           where o.membership_id = s.membership_id and o.id <> s.id and o.schedule_status = 'active') as twins
    from imported_billing_schedules s
    left join memberships ms on ms.id = s.membership_id
    left join lateral (
      select string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id) as names,
             (array_agg(m.id::text order by m.status::text in ('cancelled', 'inactive'), m.id))[1] as member_id,
             count(*)::int as students,
             count(*) filter (where m.status::text not in ('cancelled', 'inactive'))::int as live_students,
             count(*) filter (where m.status::text = 'hold' and (m.hold_resume_on is null or m.hold_resume_on > $1::date))::int as held_students
        from membership_members mm join members m on m.id = mm.member_id
       where mm.membership_id = ms.id) kid on true`;

function scheduleRow(row: Record<string, unknown>): ScheduleRow {
  const dueOn = dueDateOf({ crm_next_bill_on: asDay(row.crm_next_bill_on), gymdesk_next_bill_on: asDay(row.gymdesk_next_bill_on) });
  const saved = int(row.anchor_day);
  const seen = asDay(row.gymdesk_next_bill_on) || dueOn;
  return {
    id: String(row.id),
    locationId: String(row.location_id),
    merchantId: merchantAccountId(String(row.location_id), text(row.merchant_location_id)),
    gymdeskMemberId: String(row.gymdesk_member_id || ''),
    source: String(row.source || 'gymdesk'),
    membershipId: text(row.membership_id),
    planName: String(row.plan_name || ''),
    amountCents: int(row.amount_cents),
    cadence: cadenceOf(text(row.billing_cadence)),
    discountBps: int(row.discount_bps),
    methodType: text(row.payment_method_type),
    status: String(row.schedule_status || ''),
    dueOn,
    anchorDay: saved >= 1 && saved <= 31 ? saved : seen ? Number(seen.slice(8, 10)) : 0,
    paidThroughOn: asDay(row.paid_through_on),
    billedThroughOn: asDay(row.billed_through_on),
    rate2027Cents: row.rate_2027_cents == null ? null : int(row.rate_2027_cents),
    rateEffectiveOn: asDay(row.rate_effective_on),
    membershipStatus: String(row.membership_status || ''),
    familyId: text(row.family_id),
    startedOn: asDay(row.started_on),
    endsOn: asDay(row.ends_on),
    cancelOn: asDay(row.cancel_on),
    changeOn: asDay(row.change_on),
    manualPayment: row.manual_payment === true,
    autopayMethod: text(row.autopay_method),
    names: String(row.names || ''),
    memberId: text(row.member_id),
    students: int(row.students),
    liveStudents: int(row.live_students),
    heldStudents: int(row.held_students),
    twins: int(row.twins),
  };
}

/** Cash and check families. A method chosen in the CRM outranks what GymDesk had. */
function paysInPerson(row: ScheduleRow): boolean {
  if (row.manualPayment) return true;
  if (row.autopayMethod === 'card' || row.autopayMethod === 'bank') return false;
  return classifyPaymentMethod(row.methodType || '') === 'manual';
}

function autopayOf(row: ScheduleRow): PayMethod | null {
  if (row.autopayMethod === 'card' || row.autopayMethod === 'bank') return row.autopayMethod;
  const kind = classifyPaymentMethod(row.methodType || '');
  return kind === 'card' || kind === 'bank' ? kind : null;
}

/** endOn is the last day on hold. skippedFrom is the bill date the hold already moved. */
export type Hold = { id: string | null; startOn: string; endOn: string | null; shift: boolean; skippedFrom: string | null };

export async function loadHolds(db: Queryable, membershipIds: string[]): Promise<Map<string, Hold[]>> {
  const rows = (await db.query(
    `select h.id::text as id, h.membership_id::text as membership_id, h.start_on::text as start_on, h.skipped_from::text as skipped_from,
            case when f.status = 'active' and not f.auto_resume then null else h.end_on::text end as end_on, f.billing_mode
       from holds h left join membership_freezes f on f.hold_id = h.id
      where h.membership_id = any($1::uuid[]) and h.status::text in ('approved', 'active', 'ended')
        and not (h.status::text = 'ended' and h.end_on is null)
     union all
     select null, f.membership_id::text, f.start_on::text, null,
            case when f.status = 'active' and not f.auto_resume then null else f.end_on::text end, f.billing_mode
       from membership_freezes f
      where f.membership_id = any($1::uuid[]) and f.hold_id is null and f.status in ('active', 'ended')
        and not (f.status = 'ended' and f.end_on is null)`,
    [membershipIds],
  )).rows;
  const out = new Map<string, Hold[]>();
  for (const row of rows) {
    const id = String(row.membership_id);
    out.set(id, [...(out.get(id) || []), {
      id: text(row.id), startOn: String(row.start_on), endOn: asDay(row.end_on), shift: row.billing_mode === 'shift', skippedFrom: asDay(row.skipped_from),
    }]);
  }
  return out;
}

/** The hold that stops a bill on this day. A shift hold moves the first bill after it starts, even one due after it ends. */
export function holdOn(holds: Hold[] | undefined, day: string): Hold | null {
  const hits = (holds || []).filter(hold => hold.startOn <= day
    && (!hold.endOn || hold.endOn >= day || (hold.shift && !hold.skippedFrom && hold.id !== null)));
  return hits.find(hold => !hold.endOn) || hits.sort((a, b) => String(b.endOn).localeCompare(String(a.endOn)))[0] || null;
}

/** Where a hold with an end date moves this bill. */
export function dateAfterHold(dueOn: string, hold: Hold & { endOn: string }, cadence: Cadence, anchorDay: number | null): string {
  if (hold.shift) return hold.skippedFrom ? addDays(hold.endOn, 1) : addDays(dueOn, inclusiveDays(hold.startOn, hold.endOn));
  let day = dueOn;
  while (day <= hold.endOn) day = advanceBillDate(day, cadence, anchorDay);
  return day;
}

type Payment = {
  source: 'gymdesk' | 'ledger'; ref: string; familyId: string | null; locationId: string; gymdeskMemberId: string | null;
  on: string; periodOn: string | null; cents: number; left: number;
};

const PAID = `('paid', 'settled', 'approved', 'captured', 'success', 'succeeded', 'charged')`;
/** The ledger categories that pay a monthly bill. */
export const TUITION_KINDS = ['tuition', 'gn_classes', 'gn_after_school'];

async function loadPayments(db: Queryable, input: { families: string[]; gymdeskIds: string[]; from: string; on: string }): Promise<{ gymdesk: Payment[]; ledger: Payment[] }> {
  const used = new Map((await db.query(
    `select x->>'source' as source, x->>'ref' as ref, sum((x->>'cents')::int)::int as cents
       from recurring_billing_items i, jsonb_array_elements(i.settled_with) x
      where i.settled_with <> '[]'::jsonb and i.bill_date >= $1::date - 400
      group by 1, 2`,
    [input.from],
  )).rows.map(row => [`${row.source}:${row.ref}`, int(row.cents)]));
  const gymdesk = (await db.query(
    `select p.gymdesk_ref as ref, p.location_id, p.gymdesk_member_id, m.family_id::text as family_id,
            coalesce(p.scheduled_on, p.paid_on)::text as on_day, p.amount_cents - coalesce(p.refunded_cents, 0) as cents
       from imported_payments p left join members m on m.id = p.member_id
      where lower(p.status) in ${PAID} and p.amount_cents > coalesce(p.refunded_cents, 0)
        and coalesce(p.payment_class, p.kind) !~* '(retail|merch|product|shop|point of sale|event|camp|party|testing|tournament)'
        and p.paid_on between $1::date - 45 and $2::date
        and (p.gymdesk_member_id = any($3::text[]) or m.family_id = any($4::uuid[]))
        and not ${importedInLedgerSql('p')}
      order by 5, 1`,
    [input.from, input.on, input.gymdeskIds, input.families],
  )).rows.map((row): Payment => {
    const cents = int(row.cents);
    return {
      source: 'gymdesk', ref: String(row.ref), familyId: text(row.family_id), locationId: String(row.location_id),
      gymdeskMemberId: text(row.gymdesk_member_id), on: String(row.on_day), periodOn: null, cents,
      left: used.has(`gymdesk:${row.ref}`) ? 0 : cents,
    };
  });
  const ledger = (await db.query(
    `select p.payment_ref::text as ref, max(p.location_id) as location_id, p.family_id::text as family_id, min(p.paid_on)::text as on_day, max(p.period_on)::text as period_on,
            (sum(p.amount_cents) + coalesce((select sum(r.amount_cents) from manual_payments r
              where r.refund_of = p.payment_ref and r.kind = any($3::text[])), 0))::int as cents
       from manual_payments p
      where p.entry_type = 'payment' and p.status = 'paid' and p.kind = any($3::text[]) and p.source is distinct from 'recurring'
        and p.family_id = any($4::uuid[]) and p.paid_on between $1::date - 190 and $2::date
      group by p.payment_ref, p.family_id
      order by 4, 1`,
    [input.from, input.on, TUITION_KINDS, input.families],
  )).rows.map((row): Payment => {
    const cents = Math.max(0, int(row.cents));
    return {
      source: 'ledger', ref: String(row.ref), familyId: text(row.family_id), locationId: String(row.location_id), gymdeskMemberId: null,
      on: String(row.on_day), periodOn: asDay(row.period_on), cents, left: Math.max(0, cents - (used.get(`ledger:${row.ref}`) || 0)),
    };
  });
  return { gymdesk, ledger };
}

type SavedProfile = {
  id: string; locationId: string; customerProfileId: string; paymentProfileId: string; methodType: PayMethod | null;
  brand: string | null; last4: string | null; expMonth: number | null; expYear: number | null; isDefault: boolean; shared: boolean;
};

/**
 * Only what the family's own payment methods list shows. A card known only from the
 * GymDesk import is never charged: nobody could see it or remove it here.
 */
async function loadProfiles(db: Queryable, families: string[]): Promise<Map<string, SavedProfile[]>> {
  const rows = (await db.query(
    `select f.id::text as for_family, pp.id::text as id, pp.location_id, pp.customer_profile_id, pp.payment_profile_id, pp.method_type,
            pp.brand, pp.last4, pp.exp_month, pp.exp_year, pp.is_default, pp.family_id is distinct from f.id as shared
       from unnest($1::uuid[]) as f(id)
       join payment_profiles pp on pp.link_status = 'confirmed' and pp.payment_profile_id is not null
        and (pp.family_id = f.id or exists (select 1 from payment_profile_links ppl
              where ppl.profile_id = pp.id and ppl.family_id = f.id and ppl.merchant_location_id = pp.location_id))
      order by pp.created_at desc, pp.id`,
    [families],
  )).rows;
  const out = new Map<string, SavedProfile[]>();
  for (const row of rows) {
    const family = String(row.for_family);
    out.set(family, [...(out.get(family) || []), {
      id: String(row.id),
      locationId: String(row.location_id),
      customerProfileId: String(row.customer_profile_id || ''),
      paymentProfileId: String(row.payment_profile_id || ''),
      methodType: row.method_type === 'bank' || row.method_type === 'card' ? row.method_type : null,
      brand: text(row.brand),
      last4: /^\d{4}$/.test(String(row.last4 ?? '')) ? String(row.last4) : null,
      expMonth: row.exp_month == null ? null : int(row.exp_month),
      expYear: row.exp_year == null ? null : int(row.exp_year),
      isDefault: row.is_default === true,
      shared: row.shared === true,
    }]);
  }
  return out;
}

function pickMethod(profiles: SavedProfile[], row: ScheduleRow, on: string): { method: PlanMethod | null; reason: 'no_saved_method' | 'card_expired' } {
  const here = profiles.filter(profile => profile.locationId === row.merchantId);
  const picked = pickPaymentWithFallback(here, { merchantLocationId: row.merchantId, autopayMethod: autopayOf(row), on });
  const profile = picked.profile;
  if (!profile || !profile.customerProfileId) return { method: null, reason: here.length ? 'card_expired' : 'no_saved_method' };
  const type: PayMethod = picked.method === 'bank' ? 'bank' : 'card';
  return {
    reason: 'no_saved_method',
    method: {
      profileId: profile.id,
      customerProfileId: profile.customerProfileId,
      paymentProfileId: profile.paymentProfileId,
      type,
      label: savedMethodLabel(profile.brand, profile.last4, type),
      brand: profile.brand,
      last4: profile.last4,
      expires: profile.expMonth && profile.expYear ? `${String(profile.expMonth).padStart(2, '0')}/${profile.expYear}` : null,
      isDefault: profile.isDefault,
    },
  };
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

/** How far from a bill date a payment can be and still clearly be for it. */
function matchDays(cadence: Cadence | null): number {
  return cadence === 'weekly' ? 3 : cadence === 'every_2_weeks' ? 6 : 10;
}

function daysApart(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

type Draft = { line: PlanLine; row: ScheduleRow; open: boolean; item: OpenItem | null };

type OpenItem = {
  id: string; scheduleId: string; dueOn: string; status: string; reason: string | null; amountCents: number;
  attempts: number; retryOn: string | null; needsStaff: boolean; profileId: string | null;
};

function lineFor(row: ScheduleRow, dueOn: string, extra: Partial<PlanLine> = {}): PlanLine {
  const chosen = chooseTuitionCents({ amountCents: row.amountCents, rate2027Cents: row.rate2027Cents, rateEffectiveOn: row.rateEffectiveOn, billDate: dueOn });
  const tuitionCents = applyImportedDiscount(chosen.amountCents, row.discountBps);
  return {
    kind: 'due', itemId: null, attempt: 1, retryOn: null,
    scheduleId: row.id, membershipId: row.membershipId, familyId: row.familyId, memberId: row.memberId, memberNames: row.names, planName: row.planName,
    locationId: row.locationId, merchantLocationId: row.merchantId, dueOn,
    tuitionCents, feeCents: 0, totalCents: tuitionCents, rateSource: chosen.rateSource,
    method: null, action: 'skip', reason: null, blockedBy: null, moveTo: null, settledWith: [], until: null,
    nextOn: row.cadence ? advanceBillDate(dueOn, row.cadence, row.anchorDay) : null,
    invoiceNumber: recurringInvoiceNumber(row.id, dueOn),
    ...extra,
  };
}

/** Why this member is not billed at all, whatever the date. */
function notBillable(row: ScheduleRow, dueOn: string, on: string, holds: Hold[] | undefined): { reason: PlanReason; until?: string | null; moveTo?: string | null } | null {
  if (!row.membershipId || !row.membershipStatus) return { reason: 'no_membership' };
  if (row.status !== 'active') return { reason: row.status === 'paused' ? 'paused' : 'cancelled' };
  if (row.membershipStatus === 'superseded') return { reason: 'replaced' };
  if (row.membershipStatus === 'trial') return { reason: 'trial' };
  if (row.membershipStatus !== 'cancelled') {
    const hold = holdOn(holds, dueOn);
    if (hold) {
      if (!hold.endOn) return { reason: 'on_hold' };
      if (!row.cadence) return { reason: 'on_hold', until: hold.endOn };
      const moveTo = dateAfterHold(dueOn, { ...hold, endOn: hold.endOn }, row.cadence, row.anchorDay);
      return { reason: 'on_hold', until: hold.endOn, moveTo };
    }
    if (row.membershipStatus === 'hold') return { reason: 'on_hold' };
  }
  if (!['active', 'past_due', 'pending_cancel'].includes(row.membershipStatus)) return { reason: 'cancelled' };
  if ((row.cancelOn && dueOn >= row.cancelOn) || (row.endsOn && dueOn > row.endsOn)) return { reason: 'cancelled' };
  if (!row.liveStudents) return { reason: 'no_active_student' };
  // Marked on hold on the Members list with no hold dates behind it.
  if (row.heldStudents === row.liveStudents) return { reason: 'on_hold' };
  if (row.changeOn && row.changeOn <= (dueOn > on ? on : dueOn)) return { reason: 'change_waiting' };
  return null;
}

/**
 * Every bill due on or before `on` at these schools, and what should happen to it.
 * `scheduleIds` limits it to some members. Reads only.
 */
export async function planBillingRun(db: Queryable, input: {
  on: string;
  locationIds: string[];
  scheduleIds?: string[];
  config?: RecurringConfig;
  mode?: 'sandbox' | 'live';
}): Promise<BillingPlan> {
  const { on } = input;
  const config = input.config || await loadBillingConfig(db);
  const schools = await loadSchoolBilling(db, on);
  const items = (await db.query(
    `select i.id::text as id, i.schedule_id::text as schedule_id, i.bill_date::text as due_on, i.status, i.reason, i.amount_cents,
            i.attempt_count, i.retry_on::text as retry_on, i.needs_staff, i.payment_profile_id::text as profile_id
       from recurring_billing_items i
      where i.location_id = any($1::text[]) and ($2::uuid[] is null or i.schedule_id = any($2::uuid[]))
        and (i.status in ('declined', 'error') or (i.status = 'skipped' and i.needs_staff)) and i.live_claim is not null
        and i.bill_date >= $3::date - 90
      order by i.bill_date, i.id`,
    [input.locationIds, input.scheduleIds ?? null, on],
  )).rows.map((row): OpenItem => ({
    id: String(row.id), scheduleId: String(row.schedule_id), dueOn: String(row.due_on), status: String(row.status), reason: text(row.reason),
    amountCents: int(row.amount_cents), attempts: int(row.attempt_count), retryOn: asDay(row.retry_on), needsStaff: row.needs_staff === true, profileId: text(row.profile_id),
  }));
  const rows = (await db.query(
    `${SCHEDULE_SQL}
      where s.location_id = any($2::text[]) and ($3::uuid[] is null or s.id = any($3::uuid[]))
        and ((s.schedule_status in ('active', 'paused') and coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on) <= $1::date)
             or s.id = any($4::uuid[]))
      order by s.location_id, ms.family_id, s.id`,
    [on, input.locationIds, input.scheduleIds ?? null, items.map(item => item.scheduleId)],
  )).rows.map(scheduleRow);
  if (!rows.length) return { on, config, schools, lines: [] };

  const byId = new Map(rows.map(row => [row.id, row]));
  const memberships = [...new Set(rows.flatMap(row => row.membershipId || []))];
  const families = [...new Set(rows.flatMap(row => row.familyId || []))];
  const firstDue = [...rows.flatMap(row => (row.dueOn && row.dueOn <= on ? [row.dueOn] : [])), ...items.map(item => item.dueOn)].sort()[0] || on;
  const holds = await loadHolds(db, memberships);
  const overrides = new Map((await db.query(
    `select membership_id::text as membership_id, due_on::text as due_on, new_due_on::text as new_due_on, new_amount_cents, skip
       from scheduled_payment_overrides where membership_id = any($1::uuid[]) and undone_at is null`,
    [memberships],
  )).rows.map(row => [`${row.membership_id}:${row.due_on}`, row]));
  // A period the CRM already has an answer for is never billed again, even if its date comes back.
  const handled = new Set((await db.query(
    `select schedule_id::text || ':' || bill_date::text as key from recurring_billing_items
      where schedule_id = any($1::uuid[]) and bill_date >= $3::date and (live_claim or needs_staff or status in ('settled', 'waived'))
     union
     select s.id::text || ':' || l.period_on::text from billing_charge_ledger l join imported_billing_schedules s on s.membership_id = l.membership_id
      where l.membership_id = any($2::uuid[]) and l.period_on >= $3::date`,
    [rows.map(row => row.id), memberships, firstDue],
  )).rows.map(row => String(row.key)));
  const payments = await loadPayments(db, { families, gymdeskIds: [...new Set(rows.map(row => row.gymdeskMemberId).filter(Boolean))], from: firstDue, on });
  const profiles = await loadProfiles(db, families);
  const fees = new Map<string, FeeConfig | null>();
  for (const merchant of new Set(rows.map(row => row.merchantId))) {
    fees.set(merchant, await loadMerchantFee(db, merchant).catch(() => null));
  }
  const blockOf = (merchant: string): SchoolBlock | null => {
    const school = schools.get(merchant);
    const mode = input.mode || 'live';
    if (!schoolChargeAllowed(school?.gate, mode)) return schoolBlockReason(school?.gate, mode) as SchoolBlock;
    if (!school?.startOn) return 'no_start_date';
    return fees.get(merchant) ? null : 'fee_unavailable';
  };

  // 1. One line per bill, oldest first. An open line still needs the payment and lateness checks.
  const drafts: Draft[] = [];
  for (const item of items) {
    const row = byId.get(item.scheduleId);
    if (!row) continue;
    const stop = notBillable(row, item.dueOn, on, holds.get(row.membershipId || ''))
      || (holds.get(row.membershipId || '')?.some(hold => hold.startOn <= on && (!hold.endOn || hold.endOn >= on)) ? { reason: 'on_hold' as const } : null);
    const line = lineFor(row, item.dueOn, {
      kind: 'retry', itemId: item.id, attempt: item.attempts + 1, retryOn: item.retryOn,
      tuitionCents: item.amountCents, totalCents: item.amountCents,
    });
    // The bill is still owed after a cancel or a hold. It only stops being tried by itself.
    drafts.push({ line: stop ? { ...line, action: 'decide', reason: stop.reason, until: null } : line, row, open: true, item });
  }
  for (const row of rows) {
    let dueOn = row.status === 'active' || row.status === 'paused' ? row.dueOn : null;
    for (let period = 0; dueOn && dueOn <= on && period < 60; period += 1) {
      const line = lineFor(row, dueOn);
      const next = line.nextOn;
      const add = (patch: Partial<PlanLine>, open = false) => { drafts.push({ line: { ...line, ...patch }, row, open, item: null }); };
      const stop = notBillable(row, dueOn, on, holds.get(row.membershipId || ''));
      const change = overrides.get(`${row.membershipId}:${dueOn}`);
      let moveTo: string | null = null;
      if (stop) {
        moveTo = stop.moveTo ?? null;
        add({ reason: stop.reason, until: stop.until ?? null, moveTo });
      } else if (row.twins) {
        add({ action: 'decide', reason: 'two_schedules' });
      } else if (!next) {
        add({ action: 'decide', reason: 'unknown_cadence' });
      } else if (handled.has(`${row.id}:${dueOn}`)) {
        moveTo = next;
        add({ reason: 'already_handled', moveTo });
      } else if (change?.skip === true) {
        moveTo = next;
        add({ reason: 'skipped_by_staff', moveTo });
      } else if (change && asDay(change.new_due_on) && String(change.new_due_on) > on) {
        add({ reason: 'moved_by_staff', until: String(change.new_due_on) });
      } else {
        const tuitionCents: number = change?.new_amount_cents == null ? line.tuitionCents : int(change.new_amount_cents);
        moveTo = next;
        if (!(tuitionCents > 0)) add({ reason: 'no_charge', moveTo, tuitionCents: 0, totalCents: 0 });
        else if (row.paidThroughOn && dueOn <= row.paidThroughOn) add({ reason: 'already_paid', moveTo });
        else add({ moveTo, tuitionCents, totalCents: tuitionCents, until: asDay(change?.new_due_on) }, true);
      }
      dueOn = moveTo;
    }
  }

  // 2. Payments that already came in. Each cent is used once.
  matchGymdesk(drafts, payments.gymdesk);
  const held = matchLedger(drafts, payments);

  // 3. What is left is charged, or needs a person.
  const lastDue = new Map<string, string>();
  for (const draft of drafts) if (draft.line.kind === 'due') lastDue.set(draft.row.id, draft.line.dueOn);
  for (const draft of drafts) {
    const { line, row, item } = draft;
    if (!draft.open) continue;
    const school = schools.get(row.merchantId);
    const picked = pickMethod(profiles.get(row.familyId || '') || [], row, on);
    const fee = fees.get(row.merchantId);
    line.method = picked.method;
    if (picked.method && fee) {
      line.feeCents = feeCentsFor(line.tuitionCents, picked.method.type, fee);
      line.totalCents = line.tuitionCents + line.feeCents;
    }
    const decide = (reason: PlanReason, move = false) => { line.action = 'decide'; line.reason = reason; if (!move) line.moveTo = null; };
    if (item) {
      if (line.reason) continue; // cancelled or on hold: a person closes it
      const newMethod = !!picked.method && !!item.profileId && picked.method.profileId !== item.profileId && item.status !== 'skipped';
      if (held.has(row.familyId || '')) decide(held.get(row.familyId || '')!);
      else if (item.reason === 'payment_returned') decide('payment_returned');
      else if (item.attempts >= 9) decide('declined');
      else if (item.status === 'skipped') decide((item.reason || 'late') as PlanReason);
      else if (newMethod || (!item.needsStaff && item.retryOn && item.retryOn <= on)) {
        if (picked.method) { line.action = 'charge'; line.reason = null; } else { line.action = 'no_method'; line.reason = picked.reason; }
      } else if (!item.needsStaff) { line.action = 'skip'; line.reason = 'retry_later'; }
      else decide(item.status === 'error' ? 'charge_error' : item.reason === 'answered_not_charged' ? 'answered_not_charged' : 'declined');
      continue;
    }
    const cash = paysInPerson(row);
    const lateFrom = line.until || line.dueOn;
    if (school?.startOn && line.dueOn < school.startOn) decide('before_start', true);
    else if (lastDue.get(row.id)! > line.dueOn) decide(cash ? 'unpaid_in_person' : 'older_period', true);
    else if (daysApart(lateFrom, on) > config.maxDaysLate) decide(cash ? 'unpaid_in_person' : 'late', true);
    else if (held.has(row.familyId || '')) decide(held.get(row.familyId || '')!);
    else if (cash) { line.action = 'skip'; line.reason = 'pays_in_person'; line.moveTo = null; }
    else if (!picked.method) { line.action = 'no_method'; line.reason = picked.reason; line.moveTo = null; }
    else { line.action = 'charge'; line.reason = null; }
    line.until = null;
  }

  // 4. The school's daily limit, in the order the run charges.
  const room = new Map([...schools].map(([id, school]) => [id, school.dayCapCents == null ? Infinity : school.dayCapCents - school.usedTodayCents]));
  const lines = drafts.map(draft => draft.line);
  for (const line of lines) {
    line.blockedBy = blockOf(line.merchantLocationId);
    if (line.action !== 'charge') continue;
    const left = room.get(line.merchantLocationId) ?? 0;
    if (line.totalCents > left && !line.blockedBy) { line.action = 'skip'; line.reason = 'over_day_cap'; line.moveTo = null; }
    else room.set(line.merchantLocationId, left - line.totalCents);
  }
  return { on, config, schools, lines };
}

function settle(line: PlanLine, reason: 'gymdesk_payment' | 'crm_payment', parts: SettledPart[]): void {
  line.action = 'settle';
  line.reason = reason;
  line.settledWith = parts;
}

const near = (value: number, amount: number) => value * 10 >= amount * 9 && value * 10 <= amount * 11;

/** Both the old and the 2027 price, because GymDesk may have drafted either one. */
function nearPrice(cents: number, draft: Draft): boolean {
  const old = applyImportedDiscount(draft.row.amountCents, draft.row.discountBps);
  return near(cents, draft.line.tuitionCents) || (!draft.item && near(cents, old));
}

/** A payment GymDesk took for this member, close to the amount and the date. */
function matchGymdesk(drafts: Draft[], payments: Payment[]): void {
  const open = drafts.filter(draft => draft.open).sort((a, b) => a.line.dueOn.localeCompare(b.line.dueOn));
  const take = (draft: Draft, payment: Payment, cents: number) => {
    settle(draft.line, 'gymdesk_payment', [{ source: 'gymdesk', ref: payment.ref, cents }]);
    draft.open = false;
    payment.left = 0;
  };
  for (const draft of open) {
    if (!draft.row.gymdeskMemberId || draft.row.source === 'crm') continue;
    const best = payments
      .filter(payment => payment.left > 0 && payment.gymdeskMemberId === draft.row.gymdeskMemberId && payment.locationId === draft.row.locationId
        && Math.abs(daysApart(payment.on, draft.line.dueOn)) <= matchDays(draft.row.cadence) && nearPrice(payment.cents, draft))
      .sort((a, b) => Math.abs(a.cents - draft.line.tuitionCents) - Math.abs(b.cents - draft.line.tuitionCents)
        || Math.abs(daysApart(a.on, draft.line.dueOn)) - Math.abs(daysApart(b.on, draft.line.dueOn)))[0];
    if (best) take(draft, best, best.cents);
  }
  // One GymDesk payment for the whole family.
  for (const payment of payments) {
    if (!(payment.left > 0) || !payment.familyId) continue;
    const family = open.filter(draft => draft.open && draft.row.familyId === payment.familyId && draft.row.locationId === payment.locationId
      && Math.abs(daysApart(payment.on, draft.line.dueOn)) <= matchDays(draft.row.cadence));
    const need = family.reduce((sum, draft) => sum + draft.line.tuitionCents, 0);
    if (family.length < 2 || !near(payment.cents, need)) continue;
    const shares = splitCents(payment.cents, family.map(draft => draft.line.tuitionCents));
    family.forEach((draft, index) => take(draft, payment, shares[index]));
  }
}

/**
 * Cash, checks, and card tuition taken at the register. A payment has to cover everything
 * the family has due. Anything less, or a payment that could be for another month, holds
 * the whole family for a person. Returns those families and why.
 */
function matchLedger(drafts: Draft[], payments: { gymdesk: Payment[]; ledger: Payment[] }): Map<string, PlanReason> {
  const held = new Map<string, PlanReason>();
  const byFamily = new Map<string, Draft[]>();
  for (const draft of drafts) {
    if (draft.open && draft.row.familyId) byFamily.set(draft.row.familyId, [...(byFamily.get(draft.row.familyId) || []), draft]);
  }
  for (const [familyId, family] of byFamily) {
    const pool = payments.ledger.filter(payment => payment.familyId === familyId && payment.left > 0);
    if (!pool.length) continue;
    const need = family.reduce((sum, draft) => sum + draft.line.tuitionCents, 0);
    const clear: Payment[] = [];
    let unclear: PlanReason | null = null;
    for (const payment of pool) {
      if (family.every(draft => isFor(payment, draft, payments.gymdesk) === 'yes')) clear.push(payment);
      else if (family.some(draft => isFor(payment, draft, payments.gymdesk) !== 'no')) unclear = 'payment_month_unclear';
      // Part of it paid an earlier bill, or it was too big for one: they may have paid ahead.
      // A few dollars left over from a rounded payment is not a payment ahead.
      else if (!payment.periodOn && payment.left * 10 >= need && (payment.left < payment.cents || payment.left * 2 >= need * 3)) unclear = unclear || 'paid_ahead';
    }
    const have = clear.reduce((sum, payment) => sum + payment.left, 0);
    if (have >= need) {
      spend(family, clear);
      continue;
    }
    // One child pays cash and another is on autopay: exactly the cash child's amount came in.
    const inPerson = family.filter(draft => !draft.item && paysInPerson(draft.row));
    const cashNeed = inPerson.reduce((sum, draft) => sum + draft.line.tuitionCents, 0);
    if (!unclear && have > 0 && inPerson.length && have === cashNeed) {
      spend(inPerson, clear);
      continue;
    }
    if (have > 0) held.set(familyId, 'partial_payment');
    else if (unclear) held.set(familyId, unclear);
  }
  return held;
}

/** Is this register payment for this bill? 'maybe' when it could be for the month before. */
function isFor(payment: Payment, draft: Draft, gymdesk: Payment[]): 'yes' | 'maybe' | 'no' {
  const { row, line } = draft;
  const days = matchDays(row.cadence);
  if (payment.periodOn) return Math.abs(daysApart(payment.periodOn, line.dueOn)) <= days ? 'yes' : 'no';
  const early = daysApart(payment.on, line.dueOn);
  if (early <= 0) return 'yes';
  if (early > (days === 10 ? 21 : days)) return 'no';
  if (early > days || !row.cadence) return 'maybe';
  const previous = previousBillDate(line.dueOn, row.cadence, row.anchorDay);
  const covered = (row.billedThroughOn && row.billedThroughOn >= previous) || (row.startedOn && row.startedOn > previous)
    || (row.paidThroughOn && row.paidThroughOn >= previous)
    || gymdesk.some(paid => paid.gymdeskMemberId === row.gymdeskMemberId && paid.locationId === row.locationId
      && Math.abs(daysApart(paid.on, previous)) <= days && nearPrice(paid.cents, draft));
  return covered ? 'yes' : 'maybe';
}

function spend(family: Draft[], payments: Payment[]): void {
  for (const draft of [...family].sort((a, b) => a.line.dueOn.localeCompare(b.line.dueOn))) {
    let need = draft.line.tuitionCents;
    const parts: SettledPart[] = [];
    for (const payment of payments) {
      const cents = Math.min(need, payment.left);
      if (cents <= 0) continue;
      parts.push({ source: 'ledger', ref: payment.ref, cents });
      payment.left -= cents;
      need -= cents;
    }
    settle(draft.line, 'crm_payment', parts);
    draft.open = false;
  }
}
