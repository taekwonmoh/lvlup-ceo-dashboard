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
import { GYMDESK_PAID, gymdeskTuitionSql, matchDays, paidTwice } from './billing-gymdesk-check.ts';
import { inclusiveDays } from './hold-proration.ts';
import { classifyPaymentMethod } from './import-job.ts';
import { chosenDefault, linkDefaultSql, pickPaymentWithFallback, type Queryable } from './payment-link.ts';
import { importedCentsSql, importedInLedgerSql, splitCents, TUITION_KINDS } from './payments-ledger.ts';
import { loadMerchantFee, savedMethodLabel } from './pos-method.ts';
import { netTuitionCents } from './shadow-billing.ts';
import { hasPayers, loadSplits, payerReady, shareCents, splitFor, wholePayer, type FamilySplit, type ShareReason, type Slot, type SplitTerms, type WholeReason } from './split-terms.ts';
import { loadLots, unuse, usedCents, useLots, type CreditBill, type CreditUse, type TuitionLot } from './tuition-credits.ts';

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

/** The tuition a schedule bills on a date, before any one-time change. */
export function scheduledCents(schedule: { amountCents: number; discountBps: number; rate2027Cents: number | null; rateEffectiveOn: string | null }, billDate: string): RateChoice {
  const chosen = chooseTuitionCents({ ...schedule, billDate });
  return { ...chosen, amountCents: applyImportedDiscount(chosen.amountCents, schedule.discountBps) };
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

/** The same for one payer's share. The first letter says whose it is, because there is no room for more. */
export function shareInvoiceNumber(scheduleId: string, billDate: string, slot: Slot): string {
  return (slot === 1 ? 's' : 't') + recurringInvoiceNumber(scheduleId, billDate).slice(1);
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
  /** The morning job ends holds and cancellations whose day came. */
  finishMemberships: boolean;
};

const CONFIG_OFF: RecurringConfig = { enabled: false, dryRun: true, maxDaysLate: 5, retryDays: [3, 7], declineNotices: false, finishMemberships: false };

/** Settings that cannot be read mean billing is off. */
export async function loadBillingConfig(db: Queryable): Promise<RecurringConfig> {
  try {
    const row = (await db.query(
      `select enabled, dry_run, max_days_late, retry_days, decline_notices, finish_memberships from recurring_billing_config where id = 1`,
    )).rows[0];
    if (!row) return { ...CONFIG_OFF };
    return {
      enabled: row.enabled === true,
      dryRun: row.dry_run !== false,
      maxDaysLate: int(row.max_days_late, 5),
      retryDays: parseRetryDays(text(row.retry_days)),
      declineNotices: row.decline_notices === true,
      finishMemberships: row.finish_memberships === true,
    };
  } catch {
    return { ...CONFIG_OFF };
  }
}

export type SchoolBilling = {
  /** liveEnabled is the school's tuition switch. paused stops every charge there, the register too. */
  gate: SchoolGate;
  /** First bill date the CRM may charge. Null: never. */
  startOn: string | null;
  dayCapCents: number | null;
  /** Charged, or possibly charged, so far on the run date. */
  usedTodayCents: number;
  /** GymDesk payments are loaded up to the day before the start date, so what GymDesk already collected is known. */
  gymdeskLoaded: boolean;
};

/** Card accounts to treat as already on, to look at the first run before turning one on. */
export type AssumeOn = Map<string, { startOn: string; dayCapCents: number | null }>;

/** Keyed by merchant account. */
export async function loadSchoolBilling(db: Queryable, on: string, assume?: AssumeOn): Promise<Map<string, SchoolBilling>> {
  const rows = (await db.query(
    `select a.location_id, a.billing_paused, a.tuition_billing_on, a.environment, a.billing_start_on::text as start_on, a.billing_day_cap_cents,
            coalesce((select sum(i.total_cents) from recurring_billing_items i
                       where i.live_claim and i.status in ('planned', 'charged', 'unconfirmed')
                         and (i.attempted_at at time zone 'America/Chicago')::date = $1::date
                         and a.location_id = coalesce((select mr.merchant_location_id from merchant_routes mr where mr.location_id = i.location_id), i.location_id)), 0)::int
            + coalesce((select sum(x.total_cents) from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id
                         where x.status in ('planned', 'paid', 'unconfirmed') and (x.attempted_at at time zone 'America/Chicago')::date = $1::date
                           and a.location_id = coalesce((select mr.merchant_location_id from merchant_routes mr where mr.location_id = i.location_id), i.location_id)), 0)::int as used_cents,
            exists (select 1 from merchant_routes mr join imported_payments p on p.location_id = mr.location_id
                     where mr.merchant_location_id = a.location_id and p.paid_on >= a.billing_start_on - 1)
            -- A quiet school may take nothing the day before. A whole load made since the start date counts too, unless its payments are a week old.
            or exists (select 1 from merchant_routes mr join import_runs r on r.summary->>'school' = mr.location_id
                         join imported_payments p on p.location_id = mr.location_id and p.paid_on >= a.billing_start_on - 7
                        where mr.merchant_location_id = a.location_id and r.source = 'gymdesk-full-export' and r.status = 'ok'
                          and r.summary->>'asOf' >= a.billing_start_on::text) as gymdesk_loaded
       from (select location_id, billing_paused, tuition_billing_on, environment, billing_day_cap_cents,
                    coalesce(($2::jsonb->>location_id)::date, billing_start_on) as billing_start_on from merchant_accounts) a`,
    [on, JSON.stringify(Object.fromEntries([...(assume || [])].map(([id, school]) => [id, school.startOn])))],
  )).rows;
  return new Map(rows.map(row => {
    const id = String(row.location_id);
    const asked = assume?.get(id);
    const cap = asked ? asked.dayCapCents : row.billing_day_cap_cents;
    return [id, {
      gate: { paused: row.billing_paused === true, liveEnabled: !!asked || row.tuition_billing_on === true, environment: String(row.environment || '').toLowerCase() },
      startOn: asDay(row.start_on),
      dayCapCents: cap == null ? null : int(cap),
      usedTodayCents: int(row.used_cents),
      gymdeskLoaded: row.gymdesk_loaded === true,
    }];
  }));
}

// ---------------------------------------------------------------------------
// The plan.
// ---------------------------------------------------------------------------

/**
 * charge: bill the saved method. settle: another payment, or a credit, already covered it.
 * skip: nothing is owed now. decide: a person has to look. no_method: nothing to charge.
 * split: open the bill as two payers' shares and charge the ones that can be. share: charge
 * one share of a bill that is already open.
 */
export type PlanAction = 'charge' | 'settle' | 'skip' | 'decide' | 'no_method' | 'split' | 'share';

export type PlanReason =
  // skip
  | 'no_membership' | 'paused' | 'on_hold' | 'trial' | 'replaced' | 'cancelled' | 'no_active_student'
  | 'change_waiting' | 'skipped_by_staff' | 'moved_by_staff' | 'no_charge' | 'already_paid' | 'already_handled' | 'pays_in_person'
  | 'retry_later' | 'over_day_cap'
  // decide
  | 'two_schedules' | 'plan_replaced' | 'second_plan' | 'other_plan_charged' | 'gymdesk_also_paid' | 'unknown_cadence' | 'before_start' | 'older_period' | 'late' | 'unpaid_in_person'
  | 'partial_payment' | 'payment_month_unclear' | 'paid_ahead' | 'gymdesk_unclear' | 'other_school_payment' | 'declined' | 'charge_error' | 'answered_not_charged' | 'payment_returned'
  // no_method, or decide when the bill was tried before
  | 'no_saved_method' | 'card_expired'
  // a bill two payers share
  | 'split_ended' | 'split_payer_left' | 'split_unclear' | 'share_not_due_yet' | ShareReason | WholeReason
  // settle
  | 'gymdesk_payment' | 'crm_payment' | 'account_credit';

/** Why a school cannot be charged at all right now. The preview still shows its lines. */
export type SchoolBlock = 'school_billing_off' | 'school_paused' | 'school_environment_mismatch' | 'school_environment_live'
  | 'no_start_date' | 'not_started' | 'gymdesk_payments_old' | 'fee_unavailable';

/** GymDesk still bills here, so none of its bills is this app's to charge, close, or ask about. */
export const NOT_BILLED_HERE = new Set<SchoolBlock | null>(['no_start_date', 'not_started']);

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

/** A payment that may be for this bill. cents is what no other bill has used. */
export type OpenPayment = SettledPart & { on: string };

/** One payer's part of a bill. */
export type PlanShare = {
  slot: Slot;
  guardianId: string;
  name: string;
  /** hand: this payer's share is never charged by itself. */
  mode: 'auto' | 'hand';
  amountCents: number;
  /** Already in, from payments this payer made for the bill. */
  parts: SettledPart[];
  feeCents: number;
  /** What would be charged now, with the fee. 0 when it is not charged. */
  totalCents: number;
  method: PlanMethod | null;
  /** Why it is not charged now. */
  reason: PlanReason | null;
};

export type PlanLine = {
  /** share: one payer's part of a bill that is already open. */
  kind: 'due' | 'retry' | 'share';
  /** The stored bill behind a retry. */
  itemId: string | null;
  attempt: number;
  retryOn: string | null;
  scheduleId: string;
  membershipId: string | null;
  familyId: string | null;
  memberId: string | null;
  memberIds: string[];
  memberNames: string;
  planName: string;
  locationId: string;
  merchantLocationId: string;
  dueOn: string;
  /** How far from its date a payment for this bill can be. */
  graceDays: number;
  /** The day it is billed. Later than dueOn when staff moved this one payment. */
  billOn: string;
  /** What the schedule costs on that date, before a one-time change. */
  priceCents: number;
  /** Credit taken off this bill. The price after a one-time change is tuitionCents + creditCents. */
  creditCents: number;
  /** The credits that would be used now. An earlier try of this bill already holds the rest. */
  creditUses: CreditUse[];
  /** Every credit this plan knew about, so one added later is noticed. */
  creditsSeen: string[];
  /** What is left to collect, before the card fee. */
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
  /** Why this bill waits: the payments a person has to place. */
  openPayments: OpenPayment[];
  /** The same student's plans on other memberships, when a person has to say whether both are right. */
  otherPlans: OtherPlan[];
  /** A declined bill whose family has saved another payment method since. */
  newMethod: boolean;
  /** Skipped for a hold: its last day, when it has one. */
  until: string | null;
  invoiceNumber: string;
  /** Only on a bill two payers share. */
  split?: { id: string; shares: PlanShare[] };
  /** Only in a family with two payers, on a bill that is not split: who pays it. guardianId null: staff have to say. */
  payer?: { guardianId: string | null; name: string; earlier?: true };
  /** Only on kind share. */
  share?: { id: string; splitId: string; slot: Slot; guardianId: string; name: string };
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
  names: string; memberId: string | null; memberIds: string[]; students: number; liveStudents: number; heldStudents: number; twins: number;
  otherPlans: OtherPlan[];
  /** A new GymDesk line and the line it seems to have replaced are both still billed. */
  replaces: boolean;
  /** Bill dates the replaced line already has an answer for. */
  otherBilled: string[];
  /** Bill dates of this schedule that are paid or closed. */
  closedOn: string[];
};

export type OtherPlan = { scheduleId: string; planName: string };

const ADD_ON = `'add[ _-]?on([^a-z]|s([^a-z]|$)|$)'`;

/**
 * SQL: the plans a student on schedule `s` is also billed for on another membership, which
 * nobody has looked at. An add-on belongs next to another plan, and Go Ninja next to LVLUP,
 * so those are left out, and so is a pair a person already said is right.
 */
export const OTHER_PLANS_SQL = `
  (select jsonb_agg(jsonb_build_object('scheduleId', o.id, 'planName', o.plan_name) order by o.plan_name, o.id)
     from imported_billing_schedules o join memberships om on om.id = o.membership_id
    where o.membership_id in (select b.membership_id from membership_members a
                                join members kid on kid.id = a.member_id and kid.status::text not in ('cancelled', 'inactive', 'hold')
                                join membership_members b on b.member_id = a.member_id
                               where a.membership_id = s.membership_id and b.membership_id <> s.membership_id)
      and o.schedule_status = 'active' and greatest(o.amount_cents, o.rate_2027_cents) > 0
      and om.status::text in ('active', 'past_due', 'pending_cancel')
      and (om.ends_on is null or om.ends_on >= coalesce(o.crm_next_bill_on, o.gymdesk_next_bill_on))
      and not exists (select 1 from scheduled_cancellations c where c.membership_id = om.id and c.status = 'scheduled'
                       and c.effective_on <= coalesce(o.crm_next_bill_on, o.gymdesk_next_bill_on))
      and (o.location_id like 'goninja%') = (s.location_id like 'goninja%')
      and s.plan_name !~* ${ADD_ON} and o.plan_name !~* ${ADD_ON}
      and not exists (select 1 from billing_second_plans_ok k
                       where k.schedule_id = least(s.id, o.id) and k.other_schedule_id = greatest(s.id, o.id)))`;

/**
 * SQL: one of these two lines was first seen after GymDesk stopped listing the other, for the
 * same student. That is what a plan change made in GymDesk looks like, so charging both would
 * bill one month twice. Two plans GymDesk listed side by side never match.
 */
export const replacesSql = (a: string, b: string) => `(${a}.id <> ${b}.id and ${a}.source = 'gymdesk' and ${b}.source = 'gymdesk'
  and ${a}.gymdesk_member_id = ${b}.gymdesk_member_id and ${a}.gymdesk_member_id <> ''
  and ((${a}.gymdesk_missing_at is not null and ${b}.gymdesk_missing_at is null and ${b}.gymdesk_first_seen_at > ${a}.gymdesk_seen_at)
    or (${b}.gymdesk_missing_at is not null and ${a}.gymdesk_missing_at is null and ${a}.gymdesk_first_seen_at > ${b}.gymdesk_seen_at)))`;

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
         kid.names, kid.member_id, kid.member_ids, kid.students, kid.live_students, kid.held_students,
         (select count(*)::int from imported_billing_schedules o
           where o.membership_id = s.membership_id and o.id <> s.id and o.schedule_status = 'active') as twins,
         ${OTHER_PLANS_SQL} as other_plans,
         exists (select 1 from imported_billing_schedules o join memberships oms on oms.id = o.membership_id
                  where o.schedule_status = 'active' and oms.status::text in ('active', 'past_due', 'hold', 'pending_cancel') and ${replacesSql('s', 'o')}) as replaces,
         (select array_agg(i.bill_date::text) from imported_billing_schedules o join recurring_billing_items i on i.schedule_id = o.id
           where ${replacesSql('s', 'o')} and (i.live_claim or i.status in ('charged', 'settled', 'waived')) and i.bill_date > $1::date - 120) as other_billed,
         (select array_agg(i.bill_date::text) from recurring_billing_items i
           where (i.schedule_id = s.id or i.membership_id = s.membership_id) and i.status in ('charged', 'settled', 'waived') and i.bill_date > $1::date - 800) as closed_on
    from imported_billing_schedules s
    left join memberships ms on ms.id = s.membership_id
    left join lateral (
      select string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id) as names,
             (array_agg(m.id::text order by m.status::text in ('cancelled', 'inactive'), m.id))[1] as member_id,
             array_agg(m.id::text) as member_ids,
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
    memberIds: Array.isArray(row.member_ids) ? row.member_ids.map(String) : [],
    students: int(row.students),
    liveStudents: int(row.live_students),
    heldStudents: int(row.held_students),
    twins: int(row.twins),
    otherPlans: Array.isArray(row.other_plans) ? row.other_plans : [],
    replaces: row.replaces === true,
    otherBilled: Array.isArray(row.other_billed) ? row.other_billed.map(String) : [],
    closedOn: Array.isArray(row.closed_on) ? row.closed_on.map(String) : [],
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
  /** Who a register payment was taken for. Both null: the family. */
  membershipId: string | null; memberId: string | null;
  /** The parent who paid, when the family has two payers and the register asked. */
  payerId: string | null;
  /** The prices billed at that school to whoever the payment names. */
  prices: Array<{ scheduleId: string; cents: number }>;
};

const pricesOf = (value: unknown): Payment['prices'] => (Array.isArray(value) ? value : []).map(row => ({ scheduleId: String(row.id), cents: int(row.cents) }));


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
            coalesce(p.scheduled_on, p.paid_on)::text as on_day, ${importedCentsSql('p')} as cents,
            (select jsonb_agg(jsonb_build_object('id', s.id, 'cents', c.cents))
               from imported_billing_schedules s, lateral (values (s.amount_cents), (s.rate_2027_cents)) c(cents)
              where s.location_id = p.location_id and s.gymdesk_member_id = p.gymdesk_member_id and s.schedule_status = 'active' and c.cents is not null) as prices
       from imported_payments p left join members m on m.id = p.member_id
      where lower(p.status) in ${GYMDESK_PAID} and ${importedCentsSql('p')} > 0
        and ${gymdeskTuitionSql('p')}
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
      left: used.has(`gymdesk:${row.ref}`) ? 0 : cents, membershipId: null, memberId: null, payerId: null, prices: pricesOf(row.prices),
    };
  });
  const ledger = (await db.query(
    `select q.*,
            (select jsonb_agg(jsonb_build_object('id', s.id, 'cents', s.amount_cents))
               from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
              where s.location_id = q.location_id and s.schedule_status = 'active' and ms.family_id = q.family_id
                and case when q.membership_id is not null then ms.id = q.membership_id
                         when q.member_id is not null then exists (select 1 from membership_members mm where mm.membership_id = ms.id and mm.member_id = q.member_id)
                         else true end) as prices
       from (
         select p.payment_ref::text as ref, max(p.location_id) as location_id, p.family_id, min(p.paid_on)::text as on_day, max(p.period_on)::text as period_on,
                (max(p.member_id::text))::uuid as member_id, max(p.payer_guardian_id::text) as payer_id,
                (max(p.membership_id::text) filter (where exists (select 1 from imported_billing_schedules s
                   where s.membership_id = p.membership_id and s.schedule_status = 'active')))::uuid as membership_id,
                (sum(p.amount_cents) + coalesce((select sum(r.amount_cents) from manual_payments r
                  where r.refund_of = p.payment_ref and r.kind = any($3::text[])), 0))::int as cents
           from manual_payments p
          where p.entry_type = 'payment' and p.status = 'paid' and p.kind = any($3::text[]) and p.source is distinct from 'recurring'
            and p.family_id = any($4::uuid[]) and p.paid_on between $1::date - 190 and $2::date
          group by p.payment_ref, p.family_id) q
      order by q.on_day, q.ref`,
    [input.from, input.on, TUITION_KINDS, input.families],
  )).rows.map((row): Payment => {
    const cents = Math.max(0, int(row.cents));
    return {
      source: 'ledger', ref: String(row.ref), familyId: text(row.family_id), locationId: String(row.location_id), gymdeskMemberId: null,
      on: String(row.on_day), periodOn: asDay(row.period_on), cents, left: Math.max(0, cents - (used.get(`ledger:${row.ref}`) || 0)),
      membershipId: text(row.membership_id), memberId: text(row.member_id), payerId: text(row.payer_id), prices: pricesOf(row.prices),
    };
  });
  return { gymdesk, ledger };
}

type SavedProfile = {
  id: string; locationId: string; customerProfileId: string; paymentProfileId: string; methodType: PayMethod | null;
  brand: string | null; last4: string | null; expMonth: number | null; expYear: number | null; isDefault: boolean; shared: boolean; linkDefault: boolean;
};

/**
 * Only what the family's own payment methods list shows. A card known only from the
 * GymDesk import is never charged: nobody could see it or remove it here.
 * Not for a family with two payers: wholePayer() says whose method pays there.
 */
async function loadProfiles(db: Queryable, families: string[]): Promise<Map<string, SavedProfile[]>> {
  const rows = (await db.query(
    `select f.id::text as for_family, pp.id::text as id, pp.location_id, pp.customer_profile_id, pp.payment_profile_id, pp.method_type,
            pp.brand, pp.last4, pp.exp_month, pp.exp_year, pp.is_default, pp.family_id is distinct from f.id as shared,
            ${linkDefaultSql('f.id')} as link_default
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
      linkDefault: row.link_default === true,
    }]);
  }
  return out;
}

/**
 * Whether this line's method is still the one to charge. A family can remove it, or choose
 * another, in the minutes between the plan and the charge.
 */
export async function methodStillChosen(db: Queryable, line: PlanLine, on: string): Promise<boolean> {
  if (!line.familyId || !line.method) return false;
  const family = (await loadSplits(db, [line.familyId])).get(line.familyId);
  if (family) {
    const row = (await db.query(
      `select s.billing_cadence, i.payment_profile_id::text as profile_id, i.payer_guardian_id::text as payer_id, i.created_at from imported_billing_schedules s left join recurring_billing_items i on i.id = $2::uuid where s.id = $1`,
      [line.scheduleId, line.itemId])).rows[0];
    const fee = await loadMerchantFee(db, line.merchantLocationId).catch(() => null);
    const whole = wholePayer(family, {
      memberIds: line.memberIds, membershipId: line.membershipId, cadence: cadenceOf(text(row?.billing_cadence)), merchantLocationId: line.merchantLocationId, dueOn: line.dueOn, cents: line.tuitionCents, on,
      feeCents: feeOf(fee), tried: line.itemId && row ? { profileId: text(row.profile_id), payerId: text(row.payer_id), openedAt: new Date(row.created_at as string).toISOString() } : null,
    });
    if (whole) return whole.method?.profileId === line.method.profileId && whole.guardianId === (line.payer?.guardianId ?? null);
    if (line.payer) return false;
  }
  const here = ((await loadProfiles(db, [line.familyId])).get(line.familyId) || []).filter(profile => profile.locationId === line.merchantLocationId);
  const chosen = chosenDefault(here);
  return chosen ? chosen.id === line.method.profileId : here.some(profile => profile.id === line.method!.profileId);
}

const feeOf = (fee: FeeConfig | null | undefined) => (cents: number, type: PayMethod) => (fee ? feeCentsFor(cents, type, fee) : 0);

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
      isDefault: chosenDefault(here) === profile,
    },
  };
}

export function feeCentsFor(tuitionCents: number, method: PayMethod, fee: FeeConfig): number {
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

function daysApart(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

type Draft = { line: PlanLine; row: ScheduleRow; open: boolean; item: OpenItem | null };

/** A share of an open split bill that has not been paid. */
type OpenShare = {
  id: string; itemId: string; splitId: string; slot: Slot; scheduleId: string; locationId: string; dueOn: string; status: string; reason: string | null;
  amountCents: number; paidCents: number; attempts: number; retryOn: string | null; needsStaff: boolean; profileId: string | null;
};

type OpenItem = {
  id: string; scheduleId: string; locationId: string; dueOn: string; status: string; reason: string | null; amountCents: number; creditCents: number;
  attempts: number; retryOn: string | null; needsStaff: boolean; profileId: string | null; payerId: string | null; openedAt: string;
};

function lineFor(row: ScheduleRow, dueOn: string, extra: Partial<PlanLine> = {}): PlanLine {
  const chosen = scheduledCents(row, dueOn);
  const tuitionCents = chosen.amountCents;
  return {
    kind: 'due', itemId: null, attempt: 1, retryOn: null,
    scheduleId: row.id, membershipId: row.membershipId, familyId: row.familyId, memberId: row.memberId, memberIds: row.memberIds, memberNames: row.names, planName: row.planName,
    locationId: row.locationId, merchantLocationId: row.merchantId, dueOn, graceDays: matchDays(row.cadence), billOn: dueOn, priceCents: tuitionCents,
    creditCents: 0, creditUses: [], creditsSeen: [],
    tuitionCents, feeCents: 0, totalCents: tuitionCents, rateSource: chosen.rateSource,
    method: null, action: 'skip', reason: null, blockedBy: null, moveTo: null, settledWith: [], openPayments: [], otherPlans: [], newMethod: false, until: null,
    nextOn: row.cadence ? advanceBillDate(dueOn, row.cadence, row.anchorDay) : null,
    invoiceNumber: recurringInvoiceNumber(row.id, dueOn),
    ...extra,
  };
}

/** Why this member is not billed at all, whatever the date. */
function notBillable(row: ScheduleRow, dueOn: string, on: string, holds: Hold[] | undefined): { reason: PlanReason; until?: string | null; moveTo?: string | null; movedBy?: Hold } | null {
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
      return { reason: 'on_hold', until: hold.endOn, moveTo, movedBy: hold };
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
  assume?: AssumeOn;
  /** Today, when `on` is far ahead to list the payments until then. Each bill is worked out for its own day. */
  since?: string;
  /** A credit somebody is thinking of adding, to show what it would do. */
  tryCredit?: TuitionLot;
  /** For a day ahead: leave out bills an earlier run will have dealt with, so they do not use up the daily limit. */
  only?: (line: PlanLine) => boolean;
  /** A share that is not charged by itself, which staff want to charge now. */
  shareId?: string;
}): Promise<BillingPlan> {
  const { on } = input;
  const config = input.config || await loadBillingConfig(db);
  const dayFor = (line: PlanLine) => (input.since ? [input.since, line.dueOn].sort()[1] : on);
  const schools = await loadSchoolBilling(db, on, input.assume);
  const items = (await db.query(
    `select i.id::text as id, i.schedule_id::text as schedule_id, i.location_id, i.bill_date::text as due_on, i.status, i.reason, i.amount_cents, i.credit_cents,
            i.attempt_count, i.retry_on::text as retry_on, i.needs_staff, i.payment_profile_id::text as profile_id, i.payer_guardian_id::text as payer_id, i.created_at
       from recurring_billing_items i
      where i.location_id = any($1::text[]) and ($2::uuid[] is null or i.schedule_id = any($2::uuid[]))
        and (i.status in ('declined', 'error') or (i.status = 'skipped' and i.needs_staff)) and i.live_claim is not null
        and i.bill_date >= $3::date - 90
      order by i.bill_date, i.id`,
    [input.locationIds, input.scheduleIds ?? null, input.since || on],
  )).rows.map((row): OpenItem => ({
    id: String(row.id), scheduleId: String(row.schedule_id), locationId: String(row.location_id), dueOn: String(row.due_on), status: String(row.status), reason: text(row.reason),
    amountCents: int(row.amount_cents), creditCents: int(row.credit_cents), attempts: int(row.attempt_count), retryOn: asDay(row.retry_on), needsStaff: row.needs_staff === true, profileId: text(row.profile_id),
    payerId: text(row.payer_id), openedAt: new Date(row.created_at as string).toISOString(),
  }));
  // The bill date moved when these bills were opened, so their schedules are not due today.
  const openShares = (await db.query(
    `select x.id::text as id, x.item_id::text as item_id, x.split_id::text as split_id, x.slot, i.schedule_id::text as schedule_id, i.location_id, i.bill_date::text as due_on,
            x.status, x.reason, x.amount_cents, x.paid_cents, x.attempt_count, x.retry_on::text as retry_on, x.needs_staff, x.payment_profile_id::text as profile_id
       from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id
      where i.location_id = any($1::text[]) and ($2::uuid[] is null or i.schedule_id = any($2::uuid[]))
        and i.status = 'split' and (x.mode = 'auto' or x.id = $4::uuid) and x.status in ('due', 'declined', 'error') and i.bill_date >= $3::date - 90
      order by i.bill_date, i.id, x.slot`,
    [input.locationIds, input.scheduleIds ?? null, input.since || on, input.shareId ?? null],
  )).rows.map((row): OpenShare => ({
    id: String(row.id), itemId: String(row.item_id), splitId: String(row.split_id), slot: int(row.slot) as Slot, scheduleId: String(row.schedule_id), locationId: String(row.location_id),
    dueOn: String(row.due_on), status: String(row.status), reason: text(row.reason), amountCents: int(row.amount_cents), paidCents: int(row.paid_cents),
    attempts: int(row.attempt_count), retryOn: asDay(row.retry_on), needsStaff: row.needs_staff === true, profileId: text(row.profile_id),
  }));
  const rows = (await db.query(
    `${SCHEDULE_SQL}
      where ($3::uuid[] is null or s.id = any($3::uuid[]))
        and ((s.location_id = any($2::text[]) and s.schedule_status in ('active', 'paused') and coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on) <= $1::date)
             or s.id = any($4::uuid[]))
      order by s.location_id, ms.family_id, s.id`,
    [on, input.locationIds, input.scheduleIds ?? null, [...items, ...openShares].map(open => open.scheduleId)],
  )).rows.map(scheduleRow);
  if (!rows.length) return { on, config, schools, lines: [] };

  const byId = new Map(rows.map(row => [row.id, row]));
  const memberships = [...new Set(rows.flatMap(row => row.membershipId || []))];
  const families = [...new Set(rows.flatMap(row => row.familyId || []))];
  const firstDue = [...rows.flatMap(row => (row.dueOn && row.dueOn <= on ? [row.dueOn] : [])), ...[...items, ...openShares].map(open => open.dueOn)].sort()[0] || on;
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
  const splits = await loadSplits(db, families);
  if (splits.size) await pricesPerPayer(db, payments.ledger, splits, on);
  const profiles = await loadProfiles(db, families);
  const fees = new Map<string, FeeConfig | null>();
  for (const merchant of new Set([...rows.map(row => row.merchantId), ...[...items, ...openShares].map(open => merchantAccountId(open.locationId, null))])) {
    fees.set(merchant, await loadMerchantFee(db, merchant).catch(() => null));
  }
  const blockOf = (merchant: string): SchoolBlock | null => {
    const school = schools.get(merchant);
    const mode = input.mode || 'live';
    if (!school?.startOn) return 'no_start_date';
    if (on < school.startOn) return 'not_started';
    if (!schoolChargeAllowed(school.gate, mode)) return schoolBlockReason(school.gate, mode) as SchoolBlock;
    // In the first month a bill may be one GymDesk just collected.
    if (!school.gymdeskLoaded && on <= addDays(school.startOn, 31)) return 'gymdesk_payments_old';
    return fees.get(merchant) ? null : 'fee_unavailable';
  };

  // 1. One line per bill, oldest first. An open line still needs the payment and lateness checks.
  const drafts: Draft[] = [];
  // Owed to the school it was billed at, even if the student has moved since.
  const billedAt = (open: { scheduleId: string; locationId: string }): ScheduleRow | undefined => {
    const current = byId.get(open.scheduleId);
    return !current || open.locationId === current.locationId ? current
      : { ...current, locationId: open.locationId, merchantId: merchantAccountId(open.locationId, null) };
  };
  const stopsOpen = (row: ScheduleRow, dueOn: string) => notBillable(row, dueOn, on, holds.get(row.membershipId || ''))
    || (holds.get(row.membershipId || '')?.some(hold => hold.startOn <= on && (!hold.endOn || hold.endOn >= on)) ? { reason: 'on_hold' as const } : null);
  for (const item of items) {
    const row = billedAt(item);
    if (!row) continue;
    const stop = stopsOpen(row, item.dueOn);
    const line = lineFor(row, item.dueOn, {
      kind: 'retry', itemId: item.id, attempt: item.attempts + 1, retryOn: item.retryOn,
      tuitionCents: item.amountCents, totalCents: item.amountCents, creditCents: item.creditCents,
    });
    // The bill is still owed after a cancel or a hold. It only stops being tried by itself.
    drafts.push({ line: stop ? { ...line, action: 'decide', reason: stop.reason, until: null } : line, row, open: true, item });
  }
  for (const row of rows) {
    if (!input.locationIds.includes(row.locationId)) continue;
    let dueOn = row.status === 'active' || row.status === 'paused' ? row.dueOn : null;
    let waitsUntil = '';
    let theirHolds = holds.get(row.membershipId || '');
    for (let period = 0; dueOn && dueOn <= on && period < 60; period += 1) {
      const line = lineFor(row, dueOn);
      const next = line.nextOn;
      const add = (patch: Partial<PlanLine>, open = false) => { drafts.push({ line: { ...line, ...patch }, row, open, item: null }); };
      const stop = notBillable(row, dueOn, on, theirHolds);
      const change = overrides.get(`${row.membershipId}:${dueOn}`);
      let moveTo: string | null = null;
      if (stop) {
        moveTo = stop.moveTo ?? null;
        // A hold moves one bill. The next one is not moved again, just as when each day is run by itself.
        if (stop.movedBy) theirHolds = theirHolds?.map(hold => (hold === stop.movedBy ? { ...hold, skippedFrom: hold.skippedFrom ?? dueOn } : hold));
        add({ reason: stop.reason, until: stop.until ?? null, moveTo });
      } else if (row.twins) {
        add({ action: 'decide', reason: 'two_schedules' });
      } else if (row.replaces) {
        add({ action: 'decide', reason: 'plan_replaced' });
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
        else {
          const movedTo = asDay(change?.new_due_on);
          // A moved payment holds back the ones after it until it is billed.
          waitsUntil = [waitsUntil, movedTo || '', dueOn].sort()[2];
          add({ moveTo, tuitionCents, totalCents: tuitionCents, until: movedTo, billOn: waitsUntil }, true);
        }
      }
      dueOn = moveTo;
    }
  }

  // Shares of bills already opened. The whole bill was worked out then, so only the payer is looked at.
  const sharing: Array<Draft & { share: OpenShare; stop: PlanReason | null }> = [];
  for (const share of openShares) {
    const row = billedAt(share);
    const terms = row && splits.get(row.familyId || '')?.terms.find(found => found.id === share.splitId);
    const payer = terms?.payers.find(found => found.slot === share.slot);
    if (!row || !payer) continue;
    const left = share.amountCents - share.paidCents;
    sharing.push({
      share, row, open: true, item: null, stop: stopsOpen(row, share.dueOn)?.reason ?? null,
      line: lineFor(row, share.dueOn, {
        kind: 'share', itemId: share.itemId, attempt: share.attempts + 1, retryOn: share.retryOn, tuitionCents: left, totalCents: left,
        invoiceNumber: shareInvoiceNumber(row.id, share.dueOn, share.slot),
        share: { id: share.id, splitId: share.splitId, slot: share.slot, guardianId: payer.guardianId, name: payer.name },
      }),
    });
  }

  // 2. Credits, then payments that already came in. Each cent is used once. A payment for the
  // whole price leaves the credit alone, so what it did not need goes to the bills still open.
  const lots = await loadLots(db, { on: input.since || on, families, members: [...new Set(rows.flatMap(row => row.memberIds))], schedules: rows.map(row => row.id) });
  if (input.tryCredit) lots.push({ ...input.tryCredit });
  const creditsSeen = lots.map(lot => lot.id);
  const creditable = drafts.filter(draft => draft.open && !(draft.line.kind === 'due' && beforeStart(schools, draft)));
  takeCredits(creditable, lots, dayFor);
  matchGymdesk(drafts, payments.gymdesk, lots);
  const termsFor = (draft: Draft) => splitFor(splits.get(draft.row.familyId || ''), draft.row.memberIds, draft.line.dueOn, draft.row.membershipId);
  const wholeFor = (draft: Draft) => wholePayer(splits.get(draft.row.familyId || ''), {
    memberIds: draft.row.memberIds, membershipId: draft.row.membershipId, cadence: draft.row.cadence, merchantLocationId: draft.row.merchantId, dueOn: draft.line.dueOn, cents: draft.line.tuitionCents,
    on: dayFor(draft.line), feeCents: feeOf(fees.get(draft.row.merchantId)), tried: draft.item,
  });
  const byPayer: ByPayer | null = splits.size ? {
    named: payment => !!payment.payerId && hasPayers(splits.get(payment.familyId || '')),
    shared: draft => { const answer = termsFor(draft); return answer?.state === 'on' ? answer.terms : null; },
    payer: draft => (paysInPerson(draft.row) ? null : wholeFor(draft)?.guardianId ?? null),
  } : null;
  const own = byPayer ? takeOwnParts(drafts, payments, byPayer, lots) : null;
  const held = matchLedger(drafts, payments, lots, byPayer);
  for (const [draft, found] of own?.holds || []) {
    if (!draft.open || held.has(draft)) continue;
    held.set(draft, found.reason);
    draft.line.openPayments = found.payments.map(openPayment);
  }
  takeCredits(creditable.filter(draft => draft.open), lots, dayFor);
  holdUnclearGymdesk(drafts, payments.gymdesk, held);
  for (const draft of drafts) {
    const { row, line } = draft;
    if (draft.open && !held.has(draft) && row.otherBilled.some(day => Math.abs(daysApart(day, line.dueOn)) <= matchDays(row.cadence))) held.set(draft, 'other_plan_charged');
  }
  // GymDesk drafted a month the CRM charged, so it may still be billing this student.
  const doubled = await paidTwice(db, { locationIds: input.locationIds, on, gymdeskIds: [...new Set(rows.map(row => row.gymdeskMemberId).filter(Boolean))] });
  for (const draft of drafts) {
    if (!draft.open || held.has(draft)) continue;
    const twice = doubled.filter(row => row.gymdeskMemberId === draft.row.gymdeskMemberId && row.locationId === draft.row.locationId);
    if (!twice.length) continue;
    held.set(draft, 'gymdesk_also_paid');
    draft.line.openPayments = twice.map(row => ({ source: 'gymdesk', ref: row.gymdeskRef, cents: row.gymdeskCents, on: row.gymdeskOn }));
  }
  if (sharing.length) holdSharesPaidElsewhere(sharing, payments, held, doubled);

  // 3. What is left is charged, or needs a person.
  const lastDue = new Map<string, string>();
  for (const draft of drafts) if (draft.line.kind === 'due') lastDue.set(draft.row.id, draft.line.dueOn);
  // Memberships with a bill to charge today. A new card does not bring an older one forward as well.
  const trying = new Set(drafts.filter(draft => draft.open && (!draft.item || (!draft.item.needsStaff && draft.item.retryOn && draft.item.retryOn <= on)))
    .map(draft => draft.row.membershipId));
  for (const draft of drafts) {
    const { line, row, item } = draft;
    line.creditsSeen = creditsSeen;
    if (!draft.open) continue;
    const covered = line.creditCents > 0 && line.tuitionCents === 0;
    const terms = termsFor(draft);
    const whole = terms ? undefined : wholeFor(draft);
    const picked = whole ? { method: whole.method, reason: whole.reason || 'no_saved_method' as const } : pickMethod(profiles.get(row.familyId || '') || [], row, dayFor(line));
    if (whole) line.payer = paysInPerson(row) ? { guardianId: null, name: '' } : { guardianId: whole.guardianId, name: whole.name, ...(whole.earlier ? { earlier: true } : {}) };
    const fee = fees.get(row.merchantId);
    line.method = picked.method;
    if (covered) line.totalCents = 0;
    else if (picked.method && fee) {
      line.feeCents = feeCentsFor(line.tuitionCents, picked.method.type, fee);
      line.totalCents = line.tuitionCents + line.feeCents;
    }
    const decide = (reason: PlanReason, move = false) => { line.action = 'decide'; line.reason = reason; if (!move) line.moveTo = null; };
    if (terms) {
      line.method = null;
      line.feeCents = 0;
      line.totalCents = covered ? 0 : line.tuitionCents;
      if (terms.state === 'on' && !covered) line.split = shareOut(line, row, terms.terms, fee ?? null, dayFor(line), own?.parts.get(draft));
    }
    if (item) {
      line.newMethod = !!picked.method && !!item.profileId && picked.method.profileId !== item.profileId;
      if (line.reason) continue; // cancelled or on hold: a person closes it
      if (covered && !held.has(draft)) { settle(line, 'account_credit', []); continue; }
      if (held.has(draft)) decide(held.get(draft)!);
      else if (terms && (item.status !== 'skipped' || terms.state !== 'on')) decide(terms.state === 'choose' ? 'split_ended' : 'split_unclear');
      else if (item.reason === 'payment_returned') decide('payment_returned');
      else if (item.attempts >= 9) decide('declined');
      else if (item.status === 'skipped') decide((item.reason || 'late') as PlanReason);
      // Out of tries, or a person stopped or answered it. A new card does not change that.
      else if (item.needsStaff || !item.retryOn) decide(item.status === 'error' ? 'charge_error' : item.reason === 'answered_not_charged' ? 'answered_not_charged' : 'declined');
      else if (item.retryOn <= on && daysApart(item.retryOn, on) > config.maxDaysLate) decide('late');
      // The next try would go to the other parent, or to nobody. It never does that by itself.
      else if (whole && !whole.method) decide(whole.reason);
      else if (item.retryOn > on && (!line.newMethod || trying.has(row.membershipId))) { line.action = 'skip'; line.reason = 'retry_later'; }
      else if (!picked.method) decide(picked.reason);
      else { line.action = 'charge'; line.reason = null; trying.add(row.membershipId); }
      continue;
    }
    const cash = !terms && (paysInPerson(row) || whole?.reason === 'pays_by_hand');
    const lateFrom = line.until || line.dueOn;
    if (beforeStart(schools, draft)) decide('before_start', true);
    // Not an older bill nobody collected: it was, on the other plan.
    else if (held.get(draft) === 'other_plan_charged') decide('other_plan_charged', lastDue.get(row.id)! > line.dueOn);
    else if (covered && !row.otherPlans.length && !held.has(draft)) settle(line, 'account_credit', []);
    else if (lastDue.get(row.id)! > line.dueOn) decide(cash ? 'unpaid_in_person' : 'older_period', true);
    else if (daysApart(lateFrom, on) > config.maxDaysLate) decide(cash ? 'unpaid_in_person' : 'late', true);
    else if (held.has(draft)) decide(held.get(draft)!);
    else if (row.otherPlans.length) { decide('second_plan'); line.otherPlans = row.otherPlans; }
    else if (terms && terms.state !== 'on') decide(terms.state === 'choose' ? 'split_ended' : 'split_unclear');
    else if (terms && line.split!.shares.some(share => terms.terms.payers.find(payer => payer.slot === share.slot)?.inFamily !== true)) decide('split_payer_left');
    else if (terms) {
      line.action = 'split';
      line.reason = null;
      line.feeCents = line.split!.shares.reduce((sum, share) => sum + share.feeCents, 0);
      line.totalCents = line.split!.shares.reduce((sum, share) => sum + share.totalCents, 0);
    }
    else if (cash) { line.action = 'skip'; line.reason = 'pays_in_person'; line.moveTo = null; }
    else if (whole && !whole.method && whole.reason !== 'no_saved_method' && whole.reason !== 'card_expired') decide(whole.reason);
    else if (!picked.method) { line.action = 'no_method'; line.reason = picked.reason; line.moveTo = null; }
    else { line.action = 'charge'; line.reason = null; }
    line.until = null;
  }

  const tryingShares = new Set(sharing.filter(({ share }) => !share.needsStaff && share.retryOn && share.retryOn <= on).map(({ row, share }) => `${row.membershipId}:${share.slot}`));
  for (const draft of sharing) {
    const { line, row, share, stop } = draft;
    line.creditsSeen = creditsSeen;
    const payer = splits.get(row.familyId || '')!.terms.find(terms => terms.id === share.splitId)!.payers.find(found => found.slot === share.slot)!;
    const ready = payerReady(payer, {
      membershipId: row.membershipId, cadence: row.cadence, merchantLocationId: row.merchantId, dueOn: line.dueOn, cents: share.amountCents, on: dayFor(line), feeCents: feeOf(fees.get(row.merchantId)),
    });
    const fee = fees.get(row.merchantId);
    if (ready.method && fee) {
      line.method = ready.method;
      line.feeCents = feeCentsFor(line.tuitionCents, ready.method.type, fee);
      line.totalCents = line.tuitionCents + line.feeCents;
    }
    line.newMethod = !!ready.method && !!share.profileId && ready.method.profileId !== share.profileId;
    const who = `${row.membershipId}:${share.slot}`;
    const decide = (reason: PlanReason) => { line.action = 'decide'; line.reason = reason; };
    const heldFor = held.get(draft);
    if (stop) decide(stop);
    else if (heldFor) decide(heldFor);
    else if (!payer.inFamily) decide('split_payer_left');
    else if (share.reason === 'payment_returned') decide('payment_returned');
    else if (share.attempts >= 9) decide('declined');
    // Opened early to put a payment on it. Nobody is charged before the bill date.
    else if (line.dueOn > on) { line.action = 'skip'; line.reason = 'share_not_due_yet'; }
    else if (share.status === 'due') {
      // Opened by a run that stopped, or waiting for this payer's new card.
      if (daysApart(line.dueOn, on) > config.maxDaysLate) decide(ready.reason || 'late');
      else if (!ready.method) decide(ready.reason);
      else { line.action = 'share'; line.reason = null; }
    }
    else if (share.needsStaff || !share.retryOn) decide(share.status === 'error' ? 'charge_error' : share.reason === 'answered_not_charged' ? 'answered_not_charged' : 'declined');
    else if (share.retryOn <= on && daysApart(share.retryOn, on) > config.maxDaysLate) decide('late');
    else if (share.retryOn > on && (!line.newMethod || tryingShares.has(who))) { line.action = 'skip'; line.reason = 'retry_later'; }
    else if (!ready.method) decide(ready.reason);
    else { line.action = 'share'; line.reason = null; tryingShares.add(who); }
  }

  // 4. The school's daily limit, in the order the run charges.
  const room = new Map([...schools].map(([id, school]) => [id, school.dayCapCents == null ? Infinity : school.dayCapCents - school.usedTodayCents]));
  const inOrder = sharing.length ? [...drafts.filter(draft => draft.item), ...sharing, ...drafts.filter(draft => !draft.item)] : drafts;
  const lines = inOrder.map(draft => draft.line).filter(line => !input.only || input.only(line));
  for (const line of lines) {
    line.blockedBy = blockOf(line.merchantLocationId);
    if (!TAKES_MONEY.has(line.action)) continue;
    const left = room.get(line.merchantLocationId) ?? 0;
    const runs = !line.blockedBy || (input.assume && line.blockedBy === 'gymdesk_payments_old');
    if (line.totalCents > left && runs) { line.action = 'skip'; line.reason = 'over_day_cap'; line.moveTo = null; }
    else room.set(line.merchantLocationId, left - line.totalCents);
  }
  return { on, config, schools, lines };
}

/** What the run charges, or tries to. */
export const TAKES_MONEY = new Set<PlanAction>(['charge', 'split', 'share']);

/** The shares of one bill, and which of them can be charged. */
function shareOut(line: PlanLine, row: ScheduleRow, terms: SplitTerms, fee: FeeConfig | null, on: string, own: OwnParts | undefined): NonNullable<PlanLine['split']> {
  const amounts = shareCents(terms, line.tuitionCents);
  const shares = terms.payers.flatMap((payer): PlanShare[] => {
    const amountCents = amounts[payer.slot - 1];
    if (!amountCents) return [];
    const mine = own?.get(payer.guardianId);
    // A credit can come off the bill after the payment was put on this share.
    let left = amountCents;
    const parts = (mine?.parts || []).flatMap(part => {
      const cents = Math.min(left, part.cents);
      left -= cents;
      return cents ? [{ ...part, cents }] : [];
    });
    const base = { slot: payer.slot, guardianId: payer.guardianId, name: payer.name, amountCents, parts, feeCents: 0, totalCents: 0, method: null };
    if (left <= 0) return [{ ...base, mode: 'hand', reason: null }];
    const ready = payerReady(payer, {
      membershipId: row.membershipId, cadence: row.cadence, merchantLocationId: row.merchantId, dueOn: line.dueOn, cents: amountCents, on, feeCents: feeOf(fee),
    });
    if (mine?.unclear) return [{ ...base, mode: 'hand', reason: ready.reason === 'pays_by_hand' ? 'pays_by_hand' : mine.unclear }];
    if (!ready.method) return [{ ...base, mode: ready.auto ? 'auto' : 'hand', reason: ready.reason }];
    if (!fee) return [{ ...base, mode: 'auto', method: ready.method, totalCents: left, reason: null }];
    const feeCents = feeCentsFor(left, ready.method.type, fee);
    return [{ ...base, mode: 'auto', method: ready.method, feeCents, totalCents: left + feeCents, reason: null }];
  });
  return { id: terms.id, shares };
}

/** What each payer already paid toward one bill, by guardian. unclear: money of theirs that could be for another month. */
type OwnParts = Map<string, { parts: SettledPart[]; unclear: PlanReason | null }>;

/** What the ledger rules have to know about a family with two payers. */
type ByPayer = {
  /** The payment says which of the payers paid, so it never pays the other one's share. */
  named: (payment: Payment) => boolean;
  /** The terms, when this bill is shared. */
  shared: (draft: Draft) => SplitTerms | null;
  /** Who pays this bill whole. */
  payer: (draft: Draft) => string | null;
};

/** What a payer is billed for a student is their share, so that is what their payment is compared with. */
async function pricesPerPayer(db: Queryable, ledger: Payment[], splits: Map<string, FamilySplit>, on: string): Promise<void> {
  const theirs = ledger.filter(payment => payment.payerId && splits.has(payment.familyId || ''));
  if (!theirs.length) return;
  const kids = new Map((await db.query(
    `select s.id::text as id, s.membership_id::text as membership_id, array_agg(mm.member_id::text) as members
       from imported_billing_schedules s join membership_members mm on mm.membership_id = s.membership_id where s.id = any($1::uuid[]) group by s.id`,
    [[...new Set(theirs.flatMap(payment => payment.prices.map(price => price.scheduleId)))]],
  )).rows.map(row => [String(row.id), { membershipId: String(row.membership_id), members: (row.members as string[]).map(String) }]));
  for (const payment of theirs) {
    payment.prices = payment.prices.map(price => {
      const kid = kids.get(price.scheduleId);
      const answer = kid && splitFor(splits.get(payment.familyId!), kid.members, on, kid.membershipId);
      const slot = answer?.state === 'on' && answer.terms.payers.find(payer => payer.guardianId === payment.payerId)?.slot;
      return { ...price, cents: (slot && shareCents(answer.terms, price.cents)[slot - 1]) || price.cents };
    });
  }
}

/** Some of it paid an earlier bill, or it was too big for one: they may have paid ahead. The same rule as cover(). */
const paidAhead = (payment: Payment, need: number) => !payment.periodOn && payment.left * 10 >= need && (payment.left < payment.cents || payment.left * 2 >= need * 3);

/**
 * Register payments that say which payer paid. One goes on that payer's share and never on the
 * other payer's, however big it is. What it did not need stays that payer's: it holds back
 * their other shares, and the whole bills they pay, until a person looks. A payment for the
 * family pays everything it could be for, or the one bill it is the exact price of.
 */
function takeOwnParts(drafts: Draft[], payments: { gymdesk: Payment[]; ledger: Payment[] }, by: ByPayer, lots: TuitionLot[]): {
  parts: Map<Draft, OwnParts>; holds: Map<Draft, { reason: PlanReason; payments: Payment[] }>;
} {
  const parts = new Map<Draft, OwnParts>();
  const holds = new Map<Draft, { reason: PlanReason; payments: Payment[] }>();
  type Piece = { draft: Draft; slot: Slot | null; answers: ReturnType<typeof isFor> };
  const inOrder = [...drafts].filter(draft => draft.open).sort((a, b) => a.line.dueOn.localeCompare(b.line.dueOn));
  for (const payment of payments.ledger) {
    if (!by.named(payment) || !(payment.left > 0)) continue;
    const payerId = payment.payerId!;
    const mine = (draft: Draft) => {
      const all = parts.get(draft) || new Map() as OwnParts;
      const found = all.get(payerId) || { parts: [], unclear: null };
      parts.set(draft, all.set(payerId, found));
      return found;
    };
    const needOf = ({ draft, slot }: Piece) => {
      if (!slot) return draft.line.tuitionCents;
      const paid = (parts.get(draft)?.get(payerId)?.parts || []).reduce((sum, part) => sum + part.cents, 0);
      return shareCents(by.shared(draft)!, draft.line.tuitionCents)[slot - 1] - paid;
    };
    const take = (piece: Piece) => {
      if (!piece.slot) { spend([piece.draft], [payment], lots); return; }
      const cents = Math.min(needOf(piece), payment.left);
      if (cents <= 0) return;
      mine(piece.draft).parts.push({ source: 'ledger', ref: payment.ref, cents });
      payment.left -= cents;
    };
    const wait = (piece: Piece, reason: PlanReason) => {
      if (piece.slot) { mine(piece.draft).unclear ||= reason; return; }
      const found = holds.get(piece.draft) || { reason, payments: [] };
      holds.set(piece.draft, { ...found, payments: [...found.payments, payment] });
    };
    const pieces = inOrder.flatMap((draft): Piece[] => {
      if (!draft.open || !(draft.line.tuitionCents > 0) || draft.row.familyId !== payment.familyId || merchantAccountId(payment.locationId, null) !== draft.row.merchantId) return [];
      const terms = by.shared(draft);
      const slot = terms?.payers.find(payer => payer.guardianId === payerId)?.slot ?? null;
      const piece = { draft, slot, answers: isFor(payment, draft, payments.gymdesk) };
      return (terms && !slot) || needOf(piece) <= 0 ? [] : [piece];
    });
    const unsure = (rest: Piece[]) => {
      for (const piece of rest) {
        if (!(payment.left > 0)) return;
        if (piece.answers === 'maybe') wait(piece, 'payment_month_unclear');
        else if (piece.answers === 'no' && paidAhead(payment, needOf(piece))) wait(piece, 'paid_ahead');
      }
    };

    if (!forFamily(payment)) {
      const named = pieces.filter(piece => piece.slot && isNamed(payment, piece.draft.row));
      for (const piece of named) if (piece.answers === 'yes') take(piece);
      unsure(named);
      // One check for everybody, rung up under one child. matchLedger asks the same for whole bills.
      for (const piece of pieces) {
        if (piece.slot && !isNamed(payment, piece.draft.row) && piece.answers !== 'no' && coversMore(payment) && payment.left * 10 >= needOf(piece)) wait(piece, 'paid_ahead');
      }
      continue;
    }

    const now = pieces.filter(piece => piece.answers === 'yes');
    const shares = now.filter(piece => piece.slot);
    const wholes = now.filter(piece => !piece.slot);
    const theirs = wholes.filter(piece => [payerId, null].includes(by.payer(piece.draft)));
    const sum = (list: Piece[]) => list.reduce((total, piece) => total + needOf(piece), 0);
    const exact = wholes.filter(piece => payment.left === piece.draft.line.tuitionCents);
    const exactShares = shares.filter(piece => payment.left === needOf(piece));
    if (now.length && payment.left >= sum([...shares, ...theirs]) && shares.length + theirs.length) for (const piece of [...shares, ...theirs]) take(piece);
    else if (exact.length && !exactShares.length) take(exact[0]);
    else if (!exact.length && (!theirs.length || exactShares.length || payment.left === sum(shares))) for (const piece of exactShares.length ? exactShares.slice(0, 1) : shares) take(piece);
    else for (const piece of [...shares, ...theirs]) wait(piece, 'partial_payment');
    unsure(pieces.filter(piece => piece.answers !== 'yes'));
  }
  return { parts, holds };
}

/** A payment nobody has put on a share, or one GymDesk took. It may be this share, so a person looks first. */
function holdSharesPaidElsewhere(
  sharing: Array<Draft & { share: OpenShare }>, payments: { gymdesk: Payment[]; ledger: Payment[] }, held: Map<Draft, PlanReason>, doubled: Awaited<ReturnType<typeof paidTwice>>,
): void {
  holdUnclearGymdesk(sharing, payments.gymdesk, held);
  for (const draft of sharing) {
    const { row, line } = draft;
    if (held.has(draft)) continue;
    const twice = doubled.filter(found => found.gymdeskMemberId === row.gymdeskMemberId && found.locationId === row.locationId);
    if (twice.length) {
      held.set(draft, 'gymdesk_also_paid');
      line.openPayments = twice.map(found => ({ source: 'gymdesk', ref: found.gymdeskRef, cents: found.gymdeskCents, on: found.gymdeskOn }));
      continue;
    }
    const left = payments.ledger.filter(payment => payment.left > 0 && payment.familyId === row.familyId && (!payment.payerId || payment.payerId === line.share!.guardianId)
      && merchantAccountId(payment.locationId, null) === row.merchantId && payment.left * 10 >= line.tuitionCents);
    const theirs = (payment: Payment) => forFamily(payment) || isNamed(payment, row);
    const maybe = left.filter(payment => theirs(payment) && isFor(payment, draft, payments.gymdesk) !== 'no');
    // This payer paid too much for another child, or for an earlier month.
    const ahead = left.filter(payment => payment.payerId && !maybe.includes(payment)
      && (theirs(payment) ? paidAhead(payment, line.tuitionCents) : coversMore(payment) && isFor(payment, draft, payments.gymdesk) !== 'no'));
    if (!maybe.length && !ahead.length) continue;
    held.set(draft, !maybe.length ? 'paid_ahead' : maybe.some(payment => isFor(payment, draft, payments.gymdesk) === 'yes') ? 'partial_payment' : 'payment_month_unclear');
    line.openPayments = [...maybe, ...ahead].map(openPayment);
  }
}

const beforeStart = (schools: Map<string, SchoolBilling>, { row, line }: Draft): boolean => {
  const startOn = schools.get(row.merchantId)?.startOn;
  return !!startOn && line.dueOn < startOn;
};

/**
 * Take credits off the open bills, oldest first. A bill that waits for a person, or that is
 * no longer collected by itself, only gets a credit meant for it or what the others left.
 */
function takeCredits(drafts: Draft[], lots: TuitionLot[], dayFor: (line: PlanLine) => string): void {
  if (!lots.length) return;
  const take = (draft: Draft, from: TuitionLot[]) => {
    const { line } = draft;
    const uses = useLots(from, line, line.tuitionCents, dayFor(line));
    if (!uses.length) return;
    for (const use of uses) {
      const same = line.creditUses.find(row => row.creditId === use.creditId);
      if (same) same.cents += use.cents;
      else line.creditUses.push(use);
    }
    setCredit(line, line.creditCents + usedCents(uses));
  };
  const inOrder = [...drafts].sort((a, b) => a.line.dueOn.localeCompare(b.line.dueOn));
  for (const draft of inOrder) take(draft, lots.filter(lot => lot.scheduleId && lot.dueOn === draft.line.dueOn));
  const waits = ({ line, item }: Draft) => !!line.reason || (!!item && (item.needsStaff || !item.retryOn));
  for (const draft of [...inOrder.filter(row => !waits(row)), ...inOrder.filter(row => waits(row) && !row.line.reason)]) take(draft, lots);
}

/** The price stays the same. What the credit does not cover is collected. */
function setCredit(line: PlanLine, creditCents: number): void {
  line.tuitionCents += line.creditCents - creditCents;
  line.totalCents = line.tuitionCents;
  line.creditCents = creditCents;
}

/** A payment covered part of a bill the credit was going to, so that part of the credit is still there. */
function freeCredit(line: PlanLine, lots: TuitionLot[], cents: number): void {
  line.creditUses = unuse(lots, line.creditUses, cents);
  setCredit(line, line.creditCents - cents);
}

function settle(line: PlanLine, reason: 'gymdesk_payment' | 'crm_payment' | 'account_credit', parts: SettledPart[]): void {
  line.action = 'settle';
  line.reason = reason;
  line.settledWith = parts;
}

const near = (value: number, amount: number) => value * 10 >= amount * 9 && value * 10 <= amount * 11;

/** Both the old and the 2027 price, because GymDesk may have drafted either one. */
function nearPrice(cents: number, draft: Draft): boolean {
  const old = applyImportedDiscount(draft.row.amountCents, draft.row.discountBps);
  return near(cents, draft.line.tuitionCents) || isFullPrice(cents, draft.line) || (!draft.item && near(cents, old));
}

/** GymDesk does not know about credits given here, so it may have taken the whole price. */
const isFullPrice = (cents: number, line: PlanLine) => line.creditCents > 0 && near(cents, line.tuitionCents + line.creditCents)
  && Math.abs(cents - line.tuitionCents - line.creditCents) <= Math.abs(cents - line.tuitionCents);

/** A payment GymDesk took for this member, close to the amount and the date. */
function matchGymdesk(drafts: Draft[], payments: Payment[], lots: TuitionLot[]): void {
  const open = drafts.filter(draft => draft.open).sort((a, b) => a.line.dueOn.localeCompare(b.line.dueOn));
  const take = (draft: Draft, payment: Payment, cents: number) => {
    // Anything clearly more than what the credit left to pay is the price without the credit.
    if (draft.line.creditCents && (isFullPrice(cents, draft.line) || !near(cents, draft.line.tuitionCents))) freeCredit(draft.line, lots, draft.line.creditCents);
    settle(draft.line, 'gymdesk_payment', [{ source: 'gymdesk', ref: payment.ref, cents }]);
    draft.open = false;
    payment.left = 0;
  };
  for (const draft of open) {
    if (!draft.row.gymdeskMemberId || draft.row.source === 'crm') continue;
    const best = payments
      .filter(payment => payment.left > 0 && payment.gymdeskMemberId === draft.row.gymdeskMemberId && payment.locationId === draft.row.locationId
        && nearDate(payment, draft) && nearPrice(payment.cents, draft))
      .sort((a, b) => Math.abs(a.cents - draft.line.tuitionCents) - Math.abs(b.cents - draft.line.tuitionCents)
        || Math.abs(daysApart(a.on, draft.line.dueOn)) - Math.abs(daysApart(b.on, draft.line.dueOn)))[0];
    if (best) take(draft, best, best.cents);
  }
  // One GymDesk payment for the whole family.
  for (const payment of payments) {
    if (!(payment.left > 0) || !payment.familyId) continue;
    const family = open.filter(draft => draft.open && draft.row.familyId === payment.familyId && draft.row.locationId === payment.locationId && nearDate(payment, draft));
    const need = family.reduce((sum, draft) => sum + draft.line.tuitionCents, 0);
    const prices = family.map(draft => draft.line.tuitionCents + draft.line.creditCents);
    const whole = near(payment.cents, prices.reduce((sum, cents) => sum + cents, 0));
    if (family.length < 2 || !(whole || near(payment.cents, need))) continue;
    const shares = splitCents(payment.cents, whole ? prices : family.map(draft => draft.line.tuitionCents));
    if (!whole && shares.some(cents => cents <= 0)) continue;
    family.forEach((draft, index) => take(draft, payment, shares[index]));
  }
}

/** Is the payment inside the time a payment for this bill would come in? */
const nearDate = (payment: Payment, draft: Draft) => Math.abs(daysApart(payment.on, draft.line.dueOn)) <= matchDays(draft.row.cadence);

/** Half again as much as whoever it names is billed: it may cover somebody else, or another month. */
function coversMore(payment: Payment): boolean {
  const own = new Map(payment.prices.map(price => [price.scheduleId, price.cents]));
  return own.size > 0 && payment.cents * 2 >= [...own.values()].reduce((sum, cents) => sum + cents, 0) * 3;
}

/**
 * A GymDesk payment for this student or family near the bill date, for an amount that fits
 * nothing: a part month, a changed discount, or a price changed here first. It may well be
 * for this bill, so a person looks before the card is charged.
 */
function holdUnclearGymdesk(drafts: Draft[], payments: Payment[], held: Map<Draft, PlanReason>): void {
  for (const draft of drafts) {
    const { row, line } = draft;
    if (!draft.open || held.has(draft) || !(line.tuitionCents > 0)) continue;
    const unclear = payments.filter(payment => {
      const mine = payment.gymdeskMemberId === row.gymdeskMemberId;
      if (!(payment.left > 0) || payment.locationId !== row.locationId || !(mine || payment.familyId === row.familyId)) return false;
      if (!nearDate(payment, draft) || payment.cents * 10 < line.tuitionCents) return false;
      // The regular payment for another line or a brother or sister.
      if (payment.prices.some(price => price.scheduleId !== row.id && near(payment.cents, price.cents))) return false;
      return mine || !payment.prices.length || coversMore(payment);
    });
    if (!unclear.length) continue;
    held.set(draft, 'gymdesk_unclear');
    line.openPayments = unclear.map(openPayment);
  }
}

const openPayment = (payment: Payment): OpenPayment => ({ source: payment.source, ref: payment.ref, cents: payment.left, on: payment.on });
const forFamily = (payment: Payment) => !payment.membershipId && !payment.memberId;
const isNamed = (payment: Payment, row: ScheduleRow) => (payment.membershipId
  ? payment.membershipId === row.membershipId
  : !!payment.memberId && row.memberIds.includes(payment.memberId));

/**
 * Cash, checks, and card tuition taken at the register. A payment taken for one student pays
 * only that student's bills. A payment for the family has to cover everything the family has
 * due at that school. Anything less, or a payment that could be for another month, holds
 * those bills for a person. Returns the held bills and why.
 */
function matchLedger(drafts: Draft[], payments: { gymdesk: Payment[]; ledger: Payment[] }, lots: TuitionLot[], by: ByPayer | null): Map<Draft, PlanReason> {
  const held = new Map<Draft, PlanReason>();
  const groups = new Map<string, Draft[]>();
  for (const draft of drafts) {
    const key = `${draft.row.familyId}:${draft.row.merchantId}`;
    if (draft.open && draft.row.familyId) groups.set(key, [...(groups.get(key) || []), draft]);
  }
  /** One payer's money, and a bill or share that is the other payer's. */
  const notTheirs = (payment: Payment, draft: Draft) => !!by?.named(payment) && (!!by.shared(draft) || ![payment.payerId, null].includes(by.payer(draft)));
  for (const family of groups.values()) {
    const { familyId, merchantId } = family[0].row;
    const paid = payments.ledger.filter(payment => payment.familyId === familyId && payment.left > 0);
    const here = paid.filter(payment => merchantAccountId(payment.locationId, null) === merchantId);
    for (const who of new Set(here.filter(payment => !forFamily(payment)).map(payment => payment.membershipId || payment.memberId))) {
      const pool = here.filter(payment => (payment.membershipId || payment.memberId) === who);
      const bills = family.filter(draft => draft.open && isNamed(pool[0], draft.row));
      if (by && pool.some(by.named) && bills.some(by.shared)) {
        // What one payer paid is on their share already. It is not the other payer's.
        cover(bills, pool.filter(payment => !by.named(payment)), payments.gymdesk, held, lots);
        cover(bills.filter(draft => draft.open && !held.has(draft) && !by.shared(draft)), pool, payments.gymdesk, held, lots);
      } else cover(bills, pool, payments.gymdesk, held, lots);
    }
    cover(family.filter(draft => draft.open), here.filter(payment => forFamily(payment) && !by?.named(payment)), payments.gymdesk, held, lots);

    for (const draft of family) {
      if (!draft.open || !(draft.line.tuitionCents > 0)) continue;
      const timely = (payment: Payment) => payment.left > 0 && !notTheirs(payment, draft) && isFor(payment, draft, payments.gymdesk) !== 'no';
      // One check for everybody, rung up under one child.
      const shared = here.filter(payment => !forFamily(payment) && !isNamed(payment, draft.row) && coversMore(payment)
        && payment.left * 10 >= draft.line.tuitionCents && timely(payment));
      // Rung up at a school where nobody it could be for is billed.
      const elsewhere = paid.filter(payment => !here.includes(payment) && !payment.prices.length && (forFamily(payment) || isNamed(payment, draft.row))
        && near(payment.left, draft.line.tuitionCents) && timely(payment));
      if (!held.has(draft) && (shared.length || elsewhere.length)) held.set(draft, shared.length ? 'paid_ahead' : 'other_school_payment');
      if (!held.has(draft)) continue;
      const own = here.filter(payment => payment.left > 0 && !notTheirs(payment, draft) && (forFamily(payment) || isNamed(payment, draft.row))
        && (held.get(draft) === 'paid_ahead' || timely(payment)));
      draft.line.openPayments = [...own, ...shared, ...elsewhere].map(openPayment);
    }
  }
  return held;
}

/** Settle these bills together when the payments cover them all. Otherwise hold them, if the payments could be for them. */
function cover(bills: Draft[], pool: Payment[], gymdesk: Payment[], held: Map<Draft, PlanReason>, lots: TuitionLot[]): void {
  if (!bills.length || !pool.length) return;
  const need = bills.reduce((sum, draft) => sum + draft.line.tuitionCents, 0);
  const clear: Payment[] = [];
  let unclear: PlanReason | null = null;
  for (const payment of pool) {
    const answers = bills.map(draft => isFor(payment, draft, gymdesk));
    if (answers.every(answer => answer === 'yes')) clear.push(payment);
    else if (answers.some(answer => answer !== 'no')) unclear = 'payment_month_unclear';
    // Part of it paid an earlier bill, or it was too big for one: they may have paid ahead.
    // A few dollars left over from a rounded payment is not a payment ahead.
    else if (paidAhead(payment, need)) unclear = unclear || 'paid_ahead';
  }
  const have = clear.reduce((sum, payment) => sum + payment.left, 0);
  if (have > 0 && have >= need) {
    spend(bills, clear, lots);
    return;
  }
  // One child pays cash and another is on autopay: exactly the cash child's amount came in.
  const inPerson = bills.filter(draft => !draft.item && paysInPerson(draft.row));
  const cashNeed = inPerson.reduce((sum, draft) => sum + draft.line.tuitionCents, 0);
  const cashPrice = cashNeed + inPerson.reduce((sum, draft) => sum + draft.line.creditCents, 0);
  if (!unclear && have > 0 && inPerson.length && (have === cashNeed || have === cashPrice)) {
    spend(inPerson, clear, lots);
    return;
  }
  const reason = have > 0 ? 'partial_payment' : unclear;
  if (reason) for (const draft of bills) if (draft.line.tuitionCents > 0) held.set(draft, reason);
}

/** Is this register payment for this bill? 'maybe' when it could be for the month before, or paid well ahead. */
function isFor(payment: Payment, draft: Draft, gymdesk: Payment[]): 'yes' | 'maybe' | 'no' {
  const { row, line } = draft;
  const days = matchDays(row.cadence);
  if (payment.periodOn) return Math.abs(daysApart(payment.periodOn, line.dueOn)) <= days ? 'yes' : 'no';
  const early = daysApart(payment.on, line.dueOn);
  if (early <= 0) return 'yes';
  const far = early > (days === 10 ? 21 : days);
  if (!row.cadence) return far ? 'no' : 'maybe';
  const previous = previousBillDate(line.dueOn, row.cadence, row.anchorDay);
  const gymdeskTook = gymdesk.some(paid => paid.gymdeskMemberId === row.gymdeskMemberId && paid.locationId === row.locationId
    && Math.abs(daysApart(paid.on, previous)) <= days && nearPrice(paid.cents, draft));
  // Long before this bill, it is for the one before, unless that one is already paid and none of this payment went to it.
  if (far) {
    const spare = payment.on >= previous && payment.left === payment.cents && payment.left * 10 >= line.tuitionCents;
    return spare && (row.closedOn.some(day => Math.abs(daysApart(day, previous)) <= days) || gymdeskTook) ? 'maybe' : 'no';
  }
  if (early > days) return 'maybe';
  const covered = (row.billedThroughOn && row.billedThroughOn >= previous) || (row.startedOn && row.startedOn > previous)
    || (row.paidThroughOn && row.paidThroughOn >= previous) || gymdeskTook;
  return covered ? 'yes' : 'maybe';
}

function spend(family: Draft[], payments: Payment[], lots: TuitionLot[]): void {
  const bills = [...family].sort((a, b) => a.line.dueOn.localeCompare(b.line.dueOn)).map(draft => ({ draft, parts: [] as SettledPart[] }));
  const pay = ({ parts }: { parts: SettledPart[] }, cents: number): number => {
    let need = cents;
    for (const payment of payments) {
      const take = Math.min(need, payment.left);
      if (take <= 0) continue;
      const same = parts.find(part => part.ref === payment.ref);
      if (same) same.cents += take;
      else parts.push({ source: 'ledger', ref: payment.ref, cents: take });
      payment.left -= take;
      need -= take;
    }
    return cents - need;
  };
  for (const bill of bills) pay(bill, bill.draft.line.tuitionCents);
  // They paid the price without the credit: the credit stays for another payment.
  for (const bill of bills) if (bill.draft.line.creditCents) freeCredit(bill.draft.line, lots, pay(bill, bill.draft.line.creditCents));
  for (const { draft, parts } of bills) {
    if (!parts.length) continue;
    settle(draft.line, 'crm_payment', parts);
    draft.open = false;
  }
}
