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
import { DEFAULT_PROCESSING_FEE, type FeeConfig, type PayMethod } from './billing-rules.ts';
import { processingFeeCents } from './billing-wave2.ts';
import type { SubmitChargeEnv } from './authorize.ts';
import { schoolBlockReason, schoolChargeAllowed, type SchoolGate } from './charge-ledger.ts';
import { chargesOnOwnLogin } from './own-login.ts';
import { asDay } from './dates.ts';
import { agreeByFor, CAN_STILL_AGREE } from './split-time.ts';
import { parseRetryDays } from './dunning-config.ts';
import { CHARGED_BY_STAFF, gymdeskForSql, gymdeskTuitionSql, matchDays, paidTwice } from './billing-gymdesk-check.ts';
import { gymdeskLoadedSql } from './gymdesk-loaded.ts';
import { inclusiveDays, LONG_CYCLES } from './hold-proration.ts';
import { classifyPaymentMethod } from './import-job.ts';
import { loadCardRule, loadProfiles, needsDefault, pickFamilyMethod, ruleIsOn, savedAtLabel, type CardRule, type SavedProfile, type Tried } from './goninja-card.ts';
import { chosenDefault, type Queryable } from './payment-link.ts';
import { countedSalesSql, importedCentsSql, importedCoversSql, importedInLedgerSql, importedPriceSql, PART_COUNTED, splitCents, TUITION_KINDS, WENT_THROUGH } from './payments-ledger.ts';
import { loadMerchantFee, savedMethodLabel } from './pos-method.ts';
import { netTuitionCents } from './shadow-billing.ts';
import { featureOn } from './feature-flags.ts';
import { hasPayers, loadSplits, ownCards, payerReady, shareCents, splitFor, wholePayer, type FamilySplit, type ShareReason, type Slot, type SplitTerms, type WholeReason } from './split-terms.ts';
import { loadLots, planCreditSchools, unuse, usedCents, useLots, type CreditBill, type CreditUse, type TuitionLot } from './tuition-credits.ts';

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

export function dueDateOf(row: { crm_next_bill_on?: string | null; gymdesk_next_bill_on?: string | null; crm_date_owned?: boolean | null }): string | null {
  const crm = row.crm_next_bill_on && DAY.test(row.crm_next_bill_on) ? row.crm_next_bill_on : null;
  // The CRM owns the date and cleared it: no further bill. GymDesk's old date does not come back.
  if (row.crm_date_owned && !crm) return null;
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
  /** A Go Ninja bill may use the family's method at an LVLUP account. See goninja-card.ts. */
  goninjaUsesLvlupCard: boolean;
};

const CONFIG_OFF: RecurringConfig = { enabled: false, dryRun: true, maxDaysLate: 5, retryDays: [3, 7], declineNotices: false, finishMemberships: false, goninjaUsesLvlupCard: false };

/** Settings that cannot be read mean billing is off. */
export async function loadBillingConfig(db: Queryable): Promise<RecurringConfig> {
  try {
    const row = (await db.query(
      `select enabled, dry_run, max_days_late, retry_days, decline_notices, finish_memberships, goninja_uses_lvlup_card from recurring_billing_config where id = 1`,
    )).rows[0];
    if (!row) return { ...CONFIG_OFF };
    return {
      enabled: row.enabled === true,
      dryRun: row.dry_run !== false,
      maxDaysLate: int(row.max_days_late, 5),
      retryDays: parseRetryDays(text(row.retry_days)),
      declineNotices: row.decline_notices === true,
      finishMemberships: row.finish_memberships === true,
      goninjaUsesLvlupCard: row.goninja_uses_lvlup_card === true,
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
  /** Charged, or possibly charged, so far on the run date: the school's own bills, and the Go Ninja bills this account carried. */
  usedTodayCents: number;
  /** It is certain that every GymDesk payment from before the start date is loaded, so what GymDesk already collected is known. See gymdesk-loaded.ts. */
  gymdeskLoaded: boolean;
};

/** Card accounts to treat as already on, to look at the first run before turning one on. */
export type AssumeOn = Map<string, { startOn: string; dayCapCents: number | null }>;

/** SQL: what card account `account` charged, or may have charged, on day `day`: the school's own bills, one parent's share at a time where two pay, and the Go Ninja bills it carried. */
const usedOnDaySql = (account: string, day: string) => `coalesce((select sum(i.total_cents) from recurring_billing_items i
                       where i.live_claim and i.status in ('planned', 'charged', 'unconfirmed')
                         and (i.attempted_at at time zone 'America/Chicago')::date = ${day}
                         and (${account} = i.merchant_location_id
                           or ${account} = coalesce((select mr.merchant_location_id from merchant_routes mr where mr.location_id = i.location_id), i.location_id))), 0)::int
            + coalesce((select sum(x.total_cents) from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id
                         where x.status in ('planned', 'paid', 'unconfirmed') and (x.attempted_at at time zone 'America/Chicago')::date = ${day}
                           and ${account} = coalesce((select mr.merchant_location_id from merchant_routes mr where mr.location_id = i.location_id), i.location_id)), 0)::int`;

/**
 * Keeps the daily limits while a bill is taken. The plan read them a moment ago, and another run can be
 * charging on the same account since. Until this transaction ends nobody else takes a bill on these
 * accounts, always locked in the same order, so what is read here is still so when the bill is saved.
 * False when the bill does not fit any more.
 */
export async function takeRoom(client: Queryable, line: Pick<PlanLine, 'merchantLocationId' | 'method' | 'totalCents'>, on: string): Promise<boolean> {
  const accounts = [...new Set([line.merchantLocationId, line.method?.merchantLocationId || line.merchantLocationId])].sort();
  for (const account of accounts) await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`billing-day-limit:${account}`]);
  return !(await client.query(
    `select 1 from merchant_accounts a where a.location_id = any($1::text[]) and a.billing_day_cap_cents is not null
        and ${usedOnDaySql('a.location_id', '$2::date')} + $3::int > a.billing_day_cap_cents`,
    [accounts, on, line.totalCents],
  )).rows.length;
}

/** Keyed by merchant account. */
export async function loadSchoolBilling(db: Queryable, on: string, assume?: AssumeOn): Promise<Map<string, SchoolBilling>> {
  const rows = (await db.query(
    `select a.location_id, a.billing_paused, a.tuition_billing_on, a.environment, a.billing_start_on::text as start_on, a.billing_day_cap_cents,
            ${usedOnDaySql('a.location_id', '$1::date')} as used_cents,
            (exists (select 1 from merchant_routes mr where mr.merchant_location_id = a.location_id)
             and not exists (select 1 from merchant_routes mr where mr.merchant_location_id = a.location_id and not ${gymdeskLoadedSql('mr.location_id', 'a.billing_start_on', '$1::date')})) as gymdesk_loaded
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
  | 'two_schedules' | 'plan_replaced' | 'second_plan' | 'other_plan_charged' | 'gymdesk_also_paid' | 'gymdesk_during_hold' | 'unknown_cadence' | 'before_start' | 'older_period' | 'late' | 'unpaid_in_person'
  | 'partial_payment' | 'payment_month_unclear' | 'paid_ahead' | 'gymdesk_unclear' | 'gymdesk_pending' | 'gymdesk_let_go' | 'gymdesk_gave_up' | 'gymdesk_hold' | 'other_school_payment' | 'declined' | 'charge_error' | 'record_not_found' | 'answered_not_charged' | 'payment_returned' | 'payment_disputed'
  | 'payment_refunded' | 'charge_unanswered'
  // no_method, or decide when the bill was tried before
  | 'no_saved_method' | 'card_expired' | 'no_default_method' | 'choose_lvlup_card'
  // a bill two payers share
  | 'other_payer_paid_whole' | 'split_ended' | 'split_payer_left' | 'split_unclear' | 'split_off' | 'share_not_due_yet' | 'share_waits_to_agree' | ShareReason | WholeReason
  // settle
  | 'gymdesk_payment' | 'crm_payment' | 'account_credit';

/** Why a school cannot be charged at all right now. The preview still shows its lines. */
export type SchoolBlock = 'school_billing_off' | 'school_paused' | 'school_environment_mismatch' | 'school_environment_live'
  | 'no_start_date' | 'not_started' | 'no_own_login' | 'gymdesk_payments_old' | 'fee_unavailable'
  // The LVLUP account that would carry a Go Ninja bill.
  | 'lvlup_account_paused' | 'lvlup_account_not_ready';

/** GymDesk still bills here, so none of its bills is this app's to charge, close, or ask about. */
export const NOT_BILLED_HERE = new Set<SchoolBlock | null>(['no_start_date', 'not_started']);

export type PlanMethod = {
  profileId: string;
  customerProfileId: string;
  paymentProfileId: string;
  type: PayMethod;
  /** The account it is saved at, and so the one that is charged. Another school's only by the rule in goninja-card.ts. */
  merchantLocationId: string;
  /** Says where it is saved when that is not this school. */
  label: string;
  brand: string | null;
  last4: string | null;
  expires: string | null;
  isDefault: boolean;
};

export type SettledPart = {
  source: 'gymdesk' | 'ledger'; ref: string; cents: number;
  /** What went back of it after a card had paid the rest of the bill. cents is without it. */
  backCents?: number;
  /** What GymDesk called the payment when a person said GymDesk collected it. Left out when GymDesk said paid. */
  status?: string;
};

/**
 * An ordinary tuition sale that pays part of a bill, and how much of it counts there. `whole` is
 * all that is left of a sale nothing else has used. The rest of one that paid an older month is not.
 */
export type CountedSale = { ref: string; cents: number; whole: boolean };

/** A payment that may be for this bill. cents is what no other bill has used. */
export type OpenPayment = SettledPart & { on: string };

/** `otherSchool`: at the school the student was at before. `oldDay`: around the day the bill was moved from. */
export type GymdeskPaid = { ref: string; cents: number; on: string; otherSchool: boolean; oldDay: boolean; /** What GymDesk calls it. */ words?: string };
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
  /** This payer can still agree until this day, and is charged the morning after. Nobody has to do anything yet. */
  agreeBy?: string;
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
  /** The school's own account. What is charged is method.merchantLocationId. */
  merchantLocationId: string;
  /** Where an earlier try of this bill was charged. A new try stays there. */
  tried?: Tried | null;
  /** Over the daily limit of the LVLUP account that would carry it, and not over this school's own. */
  overAt?: string;
  dueOn: string;
  /** The day a register payment for this bill is saved with. Differs from dueOn after a hold that has not moved the stored date yet: the payment keeps the stored day, and moves with it. */
  paidOnDay: string;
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
  /** Made in the CRM and not charged by this app on that date, so only the desk can take it. */
  deskOnly: boolean;
  /** Paid at the register for this very bill so far, when that is not all of it. On a due line tuitionCents is only the rest, and settledWith says which payments. */
  deskPaidCents: number;
  /** Of those, the ordinary sales counted for it. They become this bill's own when the desk takes the rest. */
  countedSales: CountedSale[];
  /** All the register saved for this bill and still has, as far as this plan saw it. The ledger holding more means the plan missed a payment, and nobody takes the bill then. */
  deskSeenCents: number;
  /** An older bill whose money went back. tuitionCents is what it costs now, not what was saved with it. */
  costsAgain: boolean;
  /** Where the bill date goes when this line is carried out. Null: it stays. */
  moveTo: string | null;
  /** The bill date after this one. */
  nextOn: string | null;
  settledWith: SettledPart[];
  /** The GymDesk payment that closes this bill, all of it, so a person can see when it was for something else. */
  gymdeskTook?: { cents: number; on: string; words?: string };
  /** Why this bill waits: the payments a person has to place. */
  openPayments: OpenPayment[];
  /** What GymDesk's payment list shows for this bill, when it has not said paid and has not said it gave up. The first row is the nearest one. Nobody charges the bill without having seen all of them, whatever else it waits for. */
  gymdeskShows: { status: string; cents: number; on: string; rows: Array<{ ref: string; status: string; cents: number; on: string }> } | null;
  /** Payments GymDesk did take that may be for this bill and do not close it by themselves. Always filled in, whatever else the bill waits for. Nobody charges the bill without having seen all of them. */
  gymdeskPaid: GymdeskPaid[];
  /** The days this bill was due before staff moved it inside the same billing period, or a hold moved it by days. GymDesk's payment for it is still near one of those. */
  movedFrom: string[];
  /** What else this bill waits for, when an open GymDesk payment is asked about first. */
  besides: PlanReason | null;
  /** Why no saved method can be charged. Null when there is one. */
  noMethod: PlanReason | null;
  /** The same student's plans on other memberships, when a person has to say whether both are right. */
  otherPlans: OtherPlan[];
  /** A declined bill whose family has saved another payment method since. */
  newMethod: boolean;
  /** The CRM would charge this bill now, and no saved method works. The card that has expired, or null for no saved method at all. Never for a family that pays in person. addsFee: the school adds a card fee, and totalCents is without it. */
  needsCard?: { expired: { profileId: string; type: string; brand: string | null; last4: string | null } | null; addsFee: boolean };
  /** An older bill from before billing started here. No card is charged for it, whatever else it waits for now. */
  beforeStart?: boolean;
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
  /** The last bill date a card was charged for or a person answered for. An older payment is not asked about again. */
  answeredOn: string | null;
};

export type OtherPlan = { scheduleId: string; planName: string };

const ADD_ON = `'add[ _-]?on([^a-z]|s([^a-z]|$)|$)'`;
/** A plan name that already is the upgrade: ADP, Legacy, or Tiger Leaders. The same words as membership-category.ts. */
const UPGRADED = `'(\\y(adp|legacy|leadership)\\y|\\yathletes?[ -]dev|\\yaccelerated|\\ytiger[ -]?leader)'`;
/**
 * SQL: this membership is the upgrade already. The name on its bill says so, which is what Change membership
 * writes, or its plan is one the CRM sells as ADP, Legacy, or Tiger Leaders. The name of a plan row that
 * was loaded from GymDesk is not asked: it is the student's plan there, and may name the add-on.
 */
const upgradedSql = (schedule: string, membership: string) => `(${schedule}.plan_name ~* ${UPGRADED}
        or exists (select 1 from plans up where up.id = ${membership}.plan_id and up.tier is not null))`;

/**
 * SQL: the plans a student on schedule `s` is also billed for on another membership, which
 * nobody has looked at. An add-on belongs next to a standard plan, and Go Ninja next to LVLUP,
 * so those are left out, and so is a pair a person already said is right.
 *
 * An add-on next to a main membership that is ADP, Legacy, or Tiger Leaders already is asked
 * about: the new price has the upgrade in it, so the old add-on bill may be a second charge for
 * it. Only the add-on's own bill waits. The main bill is the one membership, and is charged.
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
      and case when s.plan_name ~* ${ADD_ON} then o.plan_name !~* ${ADD_ON} and s.location_id not like 'goninja%' and ${upgradedSql('o', 'om')}
               else o.plan_name !~* ${ADD_ON} end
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
         s.gymdesk_next_bill_on::text as gymdesk_next_bill_on, s.crm_next_bill_on::text as crm_next_bill_on, s.crm_date_owned,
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
           where (i.schedule_id = s.id or i.membership_id = s.membership_id) and i.status in ('charged', 'settled', 'waived') and i.bill_date > $1::date - 800) as closed_on,
         (select max(i.bill_date)::text from recurring_billing_items i
           where (i.schedule_id = s.id or i.membership_id = s.membership_id) and (i.status = 'waived' or i.attempted_at is not null or i.resolved_by is not null)) as answered_on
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
  const dueOn = row.crm_date_owned && !asDay(row.crm_next_bill_on)
    ? null
    : dueDateOf({ crm_next_bill_on: asDay(row.crm_next_bill_on), gymdesk_next_bill_on: asDay(row.gymdesk_next_bill_on) });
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
    answeredOn: asDay(row.answered_on),
  };
}

/** Cash and check families. A method chosen in the CRM outranks what GymDesk had. */
/** The family pays this bill at the desk, so no saved card is charged for it. */
export function paysInPerson(row: Pick<ScheduleRow, 'manualPayment' | 'autopayMethod' | 'methodType'>): boolean {
  if (row.manualPayment) return true;
  if (row.autopayMethod === 'card' || row.autopayMethod === 'bank') return false;
  return classifyPaymentMethod(row.methodType || '') === 'manual';
}

function autopayOf(row: ScheduleRow): PayMethod | null {
  if (row.autopayMethod === 'card' || row.autopayMethod === 'bank') return row.autopayMethod;
  const kind = classifyPaymentMethod(row.methodType || '');
  return kind === 'card' || kind === 'bank' ? kind : null;
}

/**
 * endOn is the last day on hold. skippedFrom is the bill date the hold already moved. `shift`
 * moves a bill by the days on hold. `anyDay` does it for the first bill after the hold starts,
 * even one due after the hold ends. gymdesk is filled in while the bill date is still GymDesk's:
 * whether staff ticked the freeze there, the first bill the hold should move, and whether
 * GymDesk took a payment since the hold began.
 */
export type Hold = {
  id: string | null; startOn: string; endOn: string | null; shift: boolean; anyDay: boolean; skippedFrom: string | null;
  gymdesk?: { ticked: boolean; firstOn: string | null; paid: boolean } | null;
};

/** SQL: this membership pays 6 or 12 months at a time. */
export const longPriceSql = (membership: string) => `exists (select 1 from imported_billing_schedules ls where ls.membership_id = ${membership}
  and ls.schedule_status = 'active' and ls.billing_cadence in (${LONG_CYCLES.map(name => `'${name}'`).join(', ')}))`;

export async function loadHolds(db: Queryable, membershipIds: string[]): Promise<Map<string, Hold[]>> {
  const rows = (await db.query(
    `select h.id::text as id, h.membership_id::text as membership_id, h.start_on::text as start_on, h.skipped_from::text as skipped_from,
            case when f.status = 'active' and not f.auto_resume then null else h.end_on::text end as end_on, f.billing_mode, ${longPriceSql('h.membership_id')} as long_price, h.bill_move,
            case when h.bill_move = 'gymdesk' and h.skipped_from is null then json_build_object(
              'ticked', exists (select 1 from family_holds fh where fh.id = h.family_hold_id and fh.gymdesk_done_at is not null),
              'firstOn', h.before_family_hold->>'firstOn',
              'billedThrough', (select max(s.crm_billed_through_on)::text from imported_billing_schedules s where s.membership_id = h.membership_id),
              'paid', exists (select 1 from imported_payments p join imported_billing_schedules s on s.location_id = p.location_id and s.gymdesk_member_id = p.gymdesk_member_id
                               where s.membership_id = h.membership_id and coalesce(p.scheduled_on, p.paid_on) >= h.start_on
                                 and ${importedCoversSql('p')} and ${gymdeskTuitionSql('p')})) end as gymdesk
       from holds h left join membership_freezes f on f.hold_id = h.id
      where h.membership_id = any($1::uuid[]) and h.status::text in ('approved', 'active', 'ended')
        and not (h.status::text = 'ended' and h.end_on is null)
     union all
     select null, f.membership_id::text, f.start_on::text, null,
            case when f.status = 'active' and not f.auto_resume then null else f.end_on::text end, f.billing_mode, ${longPriceSql('f.membership_id')}, null, null
       from membership_freezes f
      where f.membership_id = any($1::uuid[]) and f.hold_id is null and f.status in ('active', 'ended')
        and not (f.status = 'ended' and f.end_on is null)`,
    [membershipIds],
  )).rows;
  const out = new Map<string, Hold[]>();
  for (const row of rows) {
    const id = String(row.membership_id);
    const startOn = String(row.start_on);
    const theirs = row.gymdesk as { ticked: boolean; firstOn: string | null; billedThrough: string | null; paid: boolean } | null | undefined;
    // Once this app has billed on or after the first day, the question is answered. Billed up to before it, the date is this app's.
    const settled = row.bill_move === 'done' || (!!theirs?.billedThrough && theirs.billedThrough >= startOn);
    out.set(id, [...(out.get(id) || []), {
      id: text(row.id), startOn, endOn: asDay(row.end_on), shift: row.billing_mode === 'shift' || row.long_price === true, anyDay: row.billing_mode === 'shift',
      skippedFrom: asDay(row.skipped_from) || (settled ? startOn : null),
      gymdesk: theirs && !theirs.billedThrough ? { ticked: theirs.ticked === true, firstOn: theirs.firstOn, paid: theirs.paid === true } : null,
    }]);
  }
  return out;
}

/**
 * Does GymDesk's bill date already have this hold in it? Only asked for a date after the hold.
 * 'no': the bill still has to move. 'unclear': a person has to look, because nobody ticked the
 * freeze and the date is neither the old one nor the one the hold gives.
 */
export function inGymdeskDate(hold: Hold, day: string): 'yes' | 'no' | 'unclear' {
  const { gymdesk, endOn, startOn } = hold;
  // A bill on a day on hold is one GymDesk did not move.
  if (!gymdesk || !endOn || day <= endOn) return 'no';
  const { firstOn, paid, ticked } = gymdesk;
  // The first bill falls after the hold anyway, and it is still there. A weekday rule may put it a few days off.
  if (!paid && firstOn && firstOn > endOn && Math.abs(daysApart(firstOn, day)) <= 6) return 'no';
  if (ticked || (!paid && !!firstOn && day === addDays(firstOn, inclusiveDays(startOn, endOn)))) return 'yes';
  return 'unclear';
}

/** The hold that stops a bill on this day. An `anyDay` hold moves the first bill after it starts, even one due after it ends. */
export function holdOn(holds: Hold[] | undefined, day: string): Hold | null {
  const moves = (hold: Hold) => hold.anyDay && !hold.skippedFrom && hold.id !== null;
  const hits = (holds || []).filter(hold => hold.startOn <= day
    && (!hold.endOn || hold.endOn >= day || (moves(hold) && inGymdeskDate(hold, day) === 'no')));
  const open = hits.find(hold => !hold.endOn);
  if (open) return open;
  const last = hits.sort((a, b) => String(b.endOn).localeCompare(String(a.endOn)))[0];
  // Two rows for the same days are one hold and one move. The kind that counts days gives the right one.
  return hits.find(hold => moves(hold) && hold.startOn <= last.endOn! && hold.endOn! >= last.startOn) || last || null;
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
  /** Of a GymDesk payment a bill has used: what that bill did not need. It may be a brother's or sister's. */
  rest?: number;
  /** What was paid, what the bank took back since, and each of those in the order it was saved. */
  money?: { paidCents: number; backCents: number; disputed: boolean; moves: Array<{ type: string; cents: number; at: number }> };
  /** Of a GymDesk payment: the student here, whatever school the student is at now. */
  studentId?: string | null;
  /** Of a GymDesk payment: what it calls it, and whether that is tuition, plainly something else, or not said. */
  words?: string; what?: 'tuition' | 'other' | 'unsaid';
  /** The membership whose bill the register took it for, on periodOn. */
  tiedTo?: string;
  /** When the desk looked at that bill. A card is charged after that, and saved after that. */
  lookedAt?: number;
  /** Who a register payment was taken for. Both null: the family. */
  membershipId: string | null; memberId: string | null;
  /** The parent who paid, when the family has two payers and the register asked. */
  payerId: string | null;
  /** Staff said it is only for that parent's own shares, this month or later. */
  ownShare?: boolean;
  /** Staff said it is tuition paid once, such as a year or a session, and not one month. It never closes a bill by itself. */
  paidOnce?: boolean;
  /** The prices billed at that school to whoever the payment names. */
  prices: Array<{ scheduleId: string; cents: number }>;
};

const pricesOf = (value: unknown): Payment['prices'] => (Array.isArray(value) ? value : []).map(row => ({ scheduleId: String(row.id), cents: int(row.cents) }));


/**
 * The payments that may be for these schedules. A payment belongs to the household its membership is
 * billed to, whatever household the student was in when it was taken: somebody can move a student, or
 * merge two households, between the payment and the bill. `tied` is what the register saved for each
 * bill and still has, by "membership:day".
 */
async function loadPayments(db: Queryable, input: { rows: ScheduleRow[]; families: string[]; gymdeskIds: string[]; from: string; gymdeskFrom: string; on: string }): Promise<{ gymdesk: Payment[]; ledger: Payment[]; tied: Map<string, number> }> {
  // A household that was merged away, and the one it is part of now.
  const mergedInto = new Map((await db.query(
    `with recursive was as (select f.id, f.merged_into as now from families f where f.merged_into = any($1::uuid[])
        union select f.id, was.now from families f join was on f.merged_into = was.id)
     select id::text as id, now::text as now from was`,
    [input.families],
  )).rows.map(row => [String(row.id), String(row.now)]));
  const households = [...input.families, ...mergedInto.keys()];
  const mine = (p: string) => `(${p}.family_id = any($4::uuid[]) or ${p}.member_id = any($5::uuid[]) or ${p}.membership_id = any($6::uuid[]))`;
  const used = new Map((await db.query(
    `select x->>'source' as source, x->>'ref' as ref, sum((x->>'cents')::int)::int as cents
       from recurring_billing_items i, jsonb_array_elements(i.settled_with) x
      where i.settled_with <> '[]'::jsonb and i.bill_date >= $1::date - 400
      group by 1, 2`,
    [input.from],
  )).rows.map(row => [`${row.source}:${row.ref}`, int(row.cents)]));
  const gymdesk = (await db.query(
    `select p.gymdesk_ref as ref, p.location_id, p.gymdesk_member_id, p.member_id::text as student_id, m.family_id::text as family_id,
            coalesce(p.scheduled_on, p.paid_on)::text as on_day, ${importedCentsSql('p')} as cents,
            (select jsonb_agg(jsonb_build_object('id', s.id, 'cents', c.cents))
               from imported_billing_schedules s, lateral (values (s.amount_cents), (s.rate_2027_cents)) c(cents)
              where s.location_id = p.location_id and s.gymdesk_member_id = p.gymdesk_member_id and s.schedule_status = 'active' and c.cents is not null) as prices,
            ${gymdeskForSql('p')} as what, btrim(coalesce(p.description, '')) as words
       from imported_payments p left join members m on m.id = p.member_id
      where ${importedCoversSql('p')}
        and ${gymdeskTuitionSql('p')}
        and p.paid_on between $1::date - 45 and $2::date
        and (p.gymdesk_member_id = any($3::text[]) or m.family_id = any($4::uuid[]))
        and not ${importedInLedgerSql('p')}
      order by 5, 1`,
    [input.gymdeskFrom, input.on, input.gymdeskIds, input.families],
  )).rows.map((row): Payment => {
    const cents = int(row.cents);
    return {
      source: 'gymdesk', ref: String(row.ref), familyId: text(row.family_id), locationId: String(row.location_id),
      gymdeskMemberId: text(row.gymdesk_member_id), studentId: text(row.student_id), on: String(row.on_day), periodOn: null, cents,
      ...(used.has(`gymdesk:${row.ref}`) ? { left: 0, rest: Math.max(0, cents - used.get(`gymdesk:${row.ref}`)!) } : { left: cents }), membershipId: null, memberId: null, payerId: null, prices: pricesOf(row.prices),
      what: row.what as Payment['what'], ...(row.words ? { words: String(row.words).slice(0, 60) } : {}),
    };
  });
  const ledger: Array<Record<string, any>> = (await db.query(
    `select q.*,
            (select jsonb_agg(jsonb_build_object('id', s.id, 'cents', s.amount_cents))
               from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
              where s.location_id = q.location_id and s.schedule_status = 'active'
                and case when q.membership_id is not null then ms.id = q.membership_id
                         when q.member_id is not null then exists (select 1 from membership_members mm where mm.membership_id = ms.id and mm.member_id = q.member_id)
                         else ms.family_id = q.family_id end) as prices
       from (
         select p.payment_ref::text as ref, ${countedSalesSql('p.payment_ref')} as counted,
                exists (select 1 from recurring_billing_items i left join recurring_billing_runs r on r.id = i.run_id
                         where i.membership_id::text = max(p.membership_id::text) and i.bill_date = max(p.period_on)
                           and greatest(i.created_at, i.resolved_at, r.started_at) > min(p.recorded_at)) as saved,
                max(p.location_id) as location_id, p.family_id, min(p.paid_on)::text as on_day, max(p.period_on)::text as period_on,
                (max(p.member_id::text))::uuid as member_id, case when max(p.split_covers) = 'both' then null else max(p.payer_guardian_id::text) end as payer_id, max(p.split_covers) = 'own' as own_share,
                -- Taken for one bill at the register, it is that bill's, whatever else was ticked.
                bool_or(p.tuition_paid_once) and max(p.period_on) is null as paid_once,
                max(p.membership_id::text) as tied_to, sum(p.amount_cents)::int as paid_cents,
                coalesce((select -sum(r.amount_cents) from manual_payments r
                  where r.refund_of = p.payment_ref and r.entry_type in ('return', 'chargeback') and r.status = 'paid' and r.kind = any($3::text[])), 0)::int as back_cents,
                exists (select 1 from manual_payments r where r.refund_of = p.payment_ref and r.entry_type = 'chargeback' and r.status = 'paid') as disputed,
                (select extract(epoch from c.created_at) from billing_gateway_claims c where c.idempotency_key = max(p.claim_key)) as looked_at,
                (select jsonb_agg(jsonb_build_object('type', r.entry_type, 'cents', abs(r.amount_cents), 'at', extract(epoch from r.recorded_at)))
                   from manual_payments r where (r.payment_ref = p.payment_ref or r.refund_of = p.payment_ref) and r.status = 'paid' and r.kind = any($3::text[])) as moves,
                (max(p.membership_id::text) filter (where exists (select 1 from imported_billing_schedules s
                   where s.membership_id = p.membership_id and s.schedule_status = 'active')))::uuid as membership_id,
                (sum(p.amount_cents) + coalesce((select sum(r.amount_cents) from manual_payments r
                  where r.refund_of = p.payment_ref and r.kind = any($3::text[])), 0))::int as cents
           from manual_payments p
          where p.entry_type = 'payment' and p.status = 'paid' and p.kind = any($3::text[]) and p.source is distinct from 'recurring'
            and ${mine('p')} and p.paid_on <= $2::date
            -- Somebody who paid many months at once paid some of them long before their day.
            and (p.paid_on >= $1::date - 190 or p.period_on >= $1::date - 45
                 or p.payment_ref in (select (a.detail->>'ref')::uuid from audit_log a where a.entity_type = 'payment' and a.action = '${PART_COUNTED}'
                                        and a.entity_id in (select t.payment_ref from manual_payments t where ${mine('t')} and t.period_on >= $1::date - 45)))
          group by p.payment_ref, p.family_id) q
      order by q.on_day, q.ref`,
    [input.from, input.on, TUITION_KINDS, households, [...new Set(input.rows.flatMap(row => row.memberIds))], [...new Set(input.rows.flatMap(row => row.membershipId || []))]],
  )).rows;
  const familyOf = (row: Record<string, any>): string | null => {
    const saved = mergedInto.get(String(row.family_id)) || text(row.family_id);
    const theirs = input.rows.filter(one => (row.tied_to ? one.membershipId === row.tied_to : row.member_id && one.memberIds.includes(row.member_id)));
    return theirs.length && !theirs.some(one => one.familyId === saved) ? theirs[0].familyId : saved;
  };
  const tied = new Map<string, number>();
  for (const row of ledger) if (row.period_on && row.tied_to) {
    const key = `${row.tied_to}:${asDay(row.period_on)}`;
    tied.set(key, (tied.get(key) || 0) + int(row.cents));
  }
  const payments = ledger.map((row): Payment => {
    const cents = Math.max(0, int(row.cents));
    return {
      source: 'ledger', ref: String(row.ref), familyId: familyOf(row), locationId: String(row.location_id), gymdeskMemberId: null,
      on: String(row.on_day), periodOn: asDay(row.period_on), cents, left: Math.max(0, cents - (used.get(`ledger:${row.ref}`) || 0)),
      membershipId: text(row.membership_id), memberId: text(row.member_id), payerId: text(row.payer_id), ...(row.own_share === true ? { ownShare: true } : {}), ...(row.paid_once === true ? { paidOnce: true } : {}), prices: pricesOf(row.prices),
      money: {
        paidCents: int(row.paid_cents), backCents: int(row.back_cents), disputed: row.disputed === true,
        moves: (Array.isArray(row.moves) ? row.moves : []).map((move: any) => ({ type: String(move.type), cents: int(move.cents), at: Number(move.at) })),
      },
      ...(row.period_on && row.tied_to ? { tiedTo: String(row.tied_to), ...(row.looked_at == null ? {} : { lookedAt: Number(row.looked_at) }) } : {}),
    };
  });
  // Once the month is closed, the bill itself says which payments paid it.
  const counted = ledger.flatMap(row => (row.saved || !row.counted ? [] : (row.counted as CountedSale[]).map(sale => ({ by: String(row.ref), ref: sale.ref, cents: int(sale.cents) }))));
  return { gymdesk, ledger: withCounted(payments, counted, used), tied };
}

/** What the school got for a payment, whatever it was used for: what is kept, and what staff gave back of it as a favor. Nothing when staff gave back all of it. */
function countsFor(payment: Payment): { cents: number; givenBack: boolean } {
  let kept = 0;
  let favor = 0;
  for (const { type, cents } of inOrder(payment.money!.moves)) {
    kept += type === 'payment' ? cents : -cents;
    if (type === 'refund' || type === 'void') favor = kept > 0 ? favor + cents : 0;
  }
  const last = inOrder(payment.money!.moves).pop();
  return { cents: Math.max(0, kept) + favor, givenBack: kept <= 0 && (last?.type === 'refund' || last?.type === 'void') };
}

const inOrder = <T extends { type: string; at: number }>(moves: T[]): T[] => [...moves].sort((a, b) => a.at - b.at || Number(b.type === 'payment') - Number(a.type === 'payment'));

/**
 * When the register took the rest of a month, it saved which ordinary sales had paid the first
 * part, and how much of each. That much is set aside here as a payment for that month, so it is
 * not counted for another one. What has gone of it since, whenever and however it went, is missing
 * from that month again. A sale loses the newest month it paid first, as in billing-items.ts.
 */
function withCounted(payments: Payment[], counted: Array<{ by: string; ref: string; cents: number }>, used: Map<string, number>): Payment[] {
  const parts: Payment[] = [];
  const replaced = new Set<Payment>();
  const free = new Map(payments.map(payment => [payment, Math.max(0, countsFor(payment).cents - (used.get(`ledger:${payment.ref}`) || 0))]));
  const byRef = new Map(payments.map(payment => [payment.ref, payment]));
  const oldestFirst = counted.map(row => ({ ...row, rest: byRef.get(row.by), sale: byRef.get(row.ref) }))
    .sort((a, b) => String(a.rest?.periodOn).localeCompare(String(b.rest?.periodOn)));
  for (const { cents, rest, sale } of oldestFirst) {
    if (!sale || !rest?.tiedTo) continue;
    const have = Math.min(cents, free.get(sale)!);
    free.set(sale, free.get(sale)! - have);
    const here = Math.min(have, sale.left);
    sale.left -= here;
    const gone = cents - have;
    const byBank = countsFor(sale).givenBack ? Math.min(gone, sale.money!.backCents) : gone;
    // It was counted when the rest was taken, so what is gone is missing from then on at the earliest.
    const at = paidAt(rest);
    const wentAt = Math.max(at, ...sale.money!.moves.map(move => move.at));
    const moves = [{ type: 'payment', cents, at }];
    if (byBank) moves.push({ type: 'return', cents: byBank, at: wentAt });
    if (gone > byBank) moves.push({ type: 'refund', cents: gone - byBank, at: wentAt });
    parts.push({
      ...sale, periodOn: rest.periodOn, tiedTo: rest.tiedTo, membershipId: rest.membershipId, cents: here, left: here,
      money: { paidCents: cents, backCents: byBank, disputed: sale.money!.disputed && byBank > 0, moves },
    });
    if (sale.tiedTo) replaced.add(sale);
  }
  return [...payments.filter(payment => !replaced.has(payment)), ...parts];
}

/**
 * Bills somebody charged a card for at the register, with no saved answer: "schedule:date".
 * The money may be taken, so nothing collects them again until the charge is answered.
 */
async function unansweredBills(db: Queryable, scheduleIds: string[]): Promise<Set<string>> {
  return new Set((await db.query(
    `select substr(c.detail->'due'->>'key', 6) as key from billing_gateway_claims c
      where c.kind = 'charge' and c.detail->'due'->>'key' like 'bill:%' and split_part(c.detail->'due'->>'key', ':', 2) = any($1::text[])
        and (c.status <> 'declined' or c.staff_reason = 'unconfirmed')
        and not exists (select 1 from manual_payments p where p.claim_key = c.idempotency_key and p.entry_type = 'payment')`,
    [scheduleIds],
  )).rows.map(row => String(row.key)));
}

/**
 * Several months can be paid ahead at the desk. When the first of them moves to another day, the
 * ones after it move along, or two payments would end up on one bill. `paid` are the days that are
 * paid. Answers every day that moves and where it goes. `all`: the billing day itself moves, so the
 * months after this one move with it also when no payment is saved by this day (nobody paid it yet,
 * or it was paid as an ordinary sale). Without it only a paid month pushes the ones after it on.
 */
export function paidDaysAfterMove(paid: string[], from: string, to: string, cadence: Cadence | null, anchorDay: number | null, all: boolean): Map<string, string> {
  const out = new Map([[from, to]]);
  if (!cadence || (!all && !paid.includes(from))) return out;
  let was = from;
  let now = to;
  for (let step = 0; step < 36; step += 1) {
    const next = advanceBillDate(was, cadence, null);
    // The end of a month can be off by a few days, because the billing day may be the 31st.
    const found = paid.find(day => day > was && Math.abs(daysApart(day, next)) <= 3);
    now = advanceBillDate(now, cadence, anchorDay);
    if (found) out.set(found, now);
    was = found || next;
  }
  return out;
}

/**
 * Whether this line's method is still the one to charge. A family can remove it, or choose
 * another, in the minutes between the plan and the charge.
 */
export async function methodStillChosen(db: Queryable, line: PlanLine, on: string): Promise<boolean> {
  const { familyId, method, merchantLocationId } = line;
  if (!familyId || !method) return false;
  const profiles = (await loadProfiles(db, [familyId])).get(familyId) || [];
  const familys = await isFamilyMethod(db, profiles, line, on);
  const family = (await loadSplits(db, [familyId])).get(familyId);
  if (!family) return familys;
  if (!(await featureOn(db, 'split_payments'))) return false;
  const row = (await db.query(
    `select s.billing_cadence, i.payment_profile_id::text as profile_id, i.payer_guardian_id::text as payer_id, i.created_at from imported_billing_schedules s left join recurring_billing_items i on i.id = $2::uuid where s.id = $1`,
    [line.scheduleId, line.itemId])).rows[0];
  const fee = await loadMerchantFee(db, merchantLocationId).catch(() => null);
  const whole = wholePayer(family, {
    memberIds: line.memberIds, membershipId: line.membershipId, cadence: cadenceOf(text(row?.billing_cadence)), merchantLocationId, dueOn: line.dueOn, cents: line.tuitionCents, on,
    feeCents: feeOf(fee), tried: line.itemId && row ? { profileId: text(row.profile_id), payerId: text(row.payer_id), openedAt: new Date(row.created_at as string).toISOString() } : null,
    familyMethod: familys ? method : null,
  });
  if (whole) return whole.method?.profileId === method.profileId && whole.guardianId === (line.payer?.guardianId ?? null);
  return !line.payer && familys;
}

/**
 * Whether a bill of family `from` would be charged to the same saved method after it moved to family
 * `to`. Asked before two households become one (family-money.ts). Anything unclear is a no, and so is
 * a Go Ninja bill on a card saved at LVLUP: which one it takes depends on the whole household.
 */
export async function sameMethodAfterMove(db: Queryable, bill: { from: string; to: string; locationId: string; merchantId: string; autopay: PayMethod | null }, on: string): Promise<boolean> {
  const all = await loadProfiles(db, [bill.from, bill.to]);
  const rule = await loadCardRule(db, [bill.from, bill.to], await ruleIsOn(db));
  const pick = (familyId: string) => pickFamilyMethod(all.get(familyId) || [], { familyId, account: bill.merchantId, on, autopay: bill.autopay, rule });
  const [before, after] = [pick(bill.from), pick(bill.to)];
  if (!before.profile || !after.profile || before.borrowed || after.borrowed || before.profile.id !== after.profile.id) return false;
  // A shared card is shared for each school by itself.
  return !after.profile.shared || (await db.query(`select 1 from payment_profile_links where profile_id = $1 and family_id = $2 and location_id = $3 and merchant_location_id = $4`, [after.profile.id, bill.to, bill.locationId, bill.merchantId])).rows.length > 0;
}

/** The method the bill would go to without a split: the family's own at this school, or one at LVLUP by the rule in goninja-card.ts. */
async function isFamilyMethod(db: Queryable, profiles: SavedProfile[], { familyId, method, merchantLocationId, tried }: PlanLine, on: string): Promise<boolean> {
  if (!familyId || !method) return false;
  if (method.merchantLocationId !== merchantLocationId) {
    // A card of another school's account. The switch, a card of their own saved since, and staff's choice all count.
    const rule = await loadCardRule(db, [familyId], await ruleIsOn(db));
    const picked = pickFamilyMethod(profiles, { familyId, account: merchantLocationId, on, autopay: method.type, rule: { ...rule, own: new Set() }, tried });
    return picked.profile?.id === method.profileId && picked.account === method.merchantLocationId;
  }
  const here = profiles.filter(profile => profile.locationId === merchantLocationId);
  const chosen = chosenDefault(here);
  if (chosen) return chosen.id === method.profileId;
  return here.some(profile => profile.id === method.profileId) && !needsDefault(here, on);
}

const feeOf = (fee: FeeConfig | null | undefined) => (cents: number, type: PayMethod) => (fee ? feeCentsFor(cents, type, fee) : 0);

type NoMethod = 'no_saved_method' | 'card_expired' | 'no_default_method' | 'choose_lvlup_card';

function pickMethod(profiles: SavedProfile[], row: ScheduleRow, on: string, rule: CardRule, tried: Tried | null): { method: PlanMethod | null; reason: NoMethod; expired?: SavedProfile } {
  const picked = pickFamilyMethod(profiles, { familyId: row.familyId, account: row.merchantId, on, autopay: autopayOf(row), rule, tried });
  const { profile, type } = picked;
  if (!profile) return { method: null, reason: picked.reason, expired: picked.expired };
  const label = savedMethodLabel(profile.brand, profile.last4, type);
  return {
    reason: 'no_saved_method',
    method: {
      profileId: profile.id,
      customerProfileId: profile.customerProfileId,
      paymentProfileId: profile.paymentProfileId,
      type,
      merchantLocationId: picked.account,
      label: picked.borrowed ? savedAtLabel(label, picked.account) : label,
      brand: profile.brand,
      last4: profile.last4,
      expires: profile.expMonth && profile.expYear ? `${String(profile.expMonth).padStart(2, '0')}/${profile.expYear}` : null,
      isDefault: picked.isDefault,
    },
  };
}

/**
 * Every plan these families are billed for, with the saved method its next bill would be charged to on
 * this day. Asked before and after accounts are grouped (family-group-join.ts). Reads only.
 */
export async function methodsNow(db: Queryable, families: string[], on: string): Promise<Array<{
  scheduleId: string; familyId: string; memberIds: string[]; planName: string; locationId: string; merchantLocationId: string; dueOn: string | null; inPerson: boolean; method: PlanMethod | null;
}>> {
  const rows = (await db.query(
    `${SCHEDULE_SQL} where ms.family_id = any($2::uuid[]) and s.schedule_status in ('active', 'paused') and ms.status::text not in ('cancelled', 'superseded') order by s.id`, [on, families],
  )).rows.map(scheduleRow);
  const profiles = await loadProfiles(db, families);
  // A Go Ninja bill can go to a card saved at LVLUP, and which one depends on the whole household.
  const rule = await loadCardRule(db, families, await ruleIsOn(db));
  return rows.map(row => ({
    scheduleId: row.id, familyId: row.familyId!, memberIds: row.memberIds, planName: row.planName, locationId: row.locationId, merchantLocationId: row.merchantId, dueOn: row.dueOn,
    inPerson: paysInPerson(row), method: paysInPerson(row) ? null : pickMethod(profiles.get(row.familyId!) || [], row, on, rule, null).method,
  }));
}

/**
 * What would pay a new bill of this family at one account on `on`, by the rules of the daily run. Reads only.
 * At Go Ninja that can be a card saved at LVLUP: `method.merchantLocationId` is then another account.
 * two_payers: each card is one parent's own, and a new bill is charged to neither until the one who pays it agreed.
 */
export async function methodForFamily(db: Queryable, familyId: string, merchantLocationId: string, on: string): Promise<{ method: PlanMethod | null; reason: NoMethod | 'two_payers' }> {
  if (ownCards((await loadSplits(db, [familyId])).get(familyId))) return { method: null, reason: 'two_payers' };
  const profiles = (await loadProfiles(db, [familyId])).get(familyId) || [];
  const rule = await loadCardRule(db, [familyId], await ruleIsOn(db));
  const { method, reason } = pickMethod(profiles, { familyId, merchantId: merchantLocationId, autopayMethod: null, methodType: null } as unknown as ScheduleRow, on, rule, null);
  return { method, reason };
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

/**
 * Register money that stays on one bill and does not cover it: the payments, what is owed on top
 * of them, and why. Everything that matches payments with bills keeps it here, so there is one
 * answer to what is left of a bill.
 */
type Part = { kept: Payment[]; owedCents: number; why: PlanReason };

/** tied: the register has part of this very bill, or a payment for it went back. */
type Draft = { line: PlanLine; row: ScheduleRow; open: boolean; item: OpenItem | null; holdUnclear?: boolean; tied?: boolean; part?: Part };

/** What the family still has to pay for this bill. */
const owedOn = ({ part, line }: Draft) => (part ? part.owedCents : line.tuitionCents);

/** A share of an open split bill that has not been paid. */
type OpenShare = {
  id: string; itemId: string; splitId: string; slot: Slot; scheduleId: string; locationId: string; dueOn: string; status: string; reason: string | null;
  amountCents: number; paidCents: number; attempts: number; retryOn: string | null; needsStaff: boolean; profileId: string | null;
  /** The whole bill, what each payment already put on it, and what the other payer's share has paid so far, also by card. */
  billCents: number; settledWith: Array<SettledPart & { share?: string }>; otherPaidCents: number;
};

type OpenItem = {
  id: string; scheduleId: string; locationId: string; dueOn: string; status: string; reason: string | null; amountCents: number; creditCents: number;
  attempts: number; retryOn: string | null; needsStaff: boolean; profileId: string | null; payerId: string | null; openedAt: string; tried: Tried | null;
  back: MoneyBack | null;
};

/** A closed bill that a payment had covered, and that money went back. What is still kept for it, and what staff gave back of it on purpose. */
type MoneyBack = {
  keptCents: number; favorCents: number;
  /** A person closed it, or the plan was changed since. Then no more is owed than what went back, whatever the price is today. */
  fixed: boolean;
};

/**
 * What a month costs again after money went back. The same rule for a bill that is closed already and
 * for one that is not (see tiedOwed). While some money is kept, what went back is owed, and never more
 * than today's price less what is here. When nothing is kept, it costs what it costs today, less
 * the part staff gave back on purpose.
 */
const owedAgain = (wentBack: number, { keptCents, favorCents, fixed }: MoneyBack, price: number): number => (keptCents > 0 || fixed
  ? Math.min(wentBack, Math.max(0, price - keptCents))
  : Math.min(price, Math.max(wentBack + favorCents, price) - favorCents));

const moneyBack = (value: any): MoneyBack | null => (value ? { keptCents: int(value.kept), favorCents: int(value.favor), fixed: value.fixed === true } : null);
/** Credit still on a bill. It went back to the family with a payment that was refunded whole. */
const creditOn = (row: Record<string, any>): number => (row.back ? Math.min(int(row.credit_cents), Math.max(0, int(row.back.credit))) : int(row.credit_cents));

type PriceRow = Parameters<typeof scheduledCents>[0];
/** What an open bill costs now, before payments that came in since. */
function owedOnItem(item: { dueOn: string; amountCents: number; creditCents: number; back: MoneyBack | null }, schedule: PriceRow, onceCents: unknown): number {
  if (!item.back) return item.amountCents;
  const price = onceCents == null ? scheduledCents(schedule, item.dueOn).amountCents : int(onceCents);
  return owedAgain(item.amountCents, item.back, Math.max(0, price - item.creditCents));
}

/** SQL: MoneyBack of bill `i`, whose card charge, if it had one, is not what went back. Older bills keep their share of a payment for several. */
const moneyBackSql = (kinds: string) => `case when i.reason in ('payment_refunded', 'payment_returned', 'payment_disputed') and i.gateway_transaction_id is null then (select jsonb_build_object('kept', coalesce(sum(k.kept), 0), 'favor', coalesce(sum(k.cents - k.kept), 0),
    'fixed', i.resolved_by is not null or exists (select 1 from membership_transfers t where t.membership_id = i.membership_id and t.applied_at is not null and t.effective_on > i.bill_date),
    'credit', (select coalesce(sum(case e.action when 'applied' then e.amount_cents when 'returned' then -e.amount_cents else 0 end), 0)
                 from tuition_credit_events e where e.schedule_id = i.schedule_id and e.bill_date = i.bill_date))
  from (select (x->>'cents')::int as cents, case when x->>'source' <> 'ledger' then (x->>'cents')::int else greatest(0, least((x->>'cents')::int,
          (select coalesce(sum(p.amount_cents), 0) from manual_payments p where (x->>'ref')::uuid in (p.payment_ref, p.refund_of) and p.status = 'paid' and p.kind = any(${kinds}::text[]))
          - (select coalesce(sum((y->>'cents')::int), 0) from recurring_billing_items o, jsonb_array_elements(o.settled_with) y
              where o.settled_with @> jsonb_build_array(jsonb_build_object('source', 'ledger', 'ref', x->>'ref')) and y->>'ref' = x->>'ref' and (o.bill_date, o.id) < (i.bill_date, i.id)))) end as kept
          from jsonb_array_elements(i.settled_with) x) k) end`;

/** The open bills of these schedules whose money went back, and what each costs at today's price. */
export async function owedAgainNow(db: Queryable, scheduleIds: string[]): Promise<Array<{ itemId: string; membershipId: string | null; dueOn: string; owedCents: number; creditCents: number; onlyFavor: boolean; nothingHere: boolean; nothingKept: boolean }>> {
  const rows = (await db.query(
    `select i.id::text as id, i.membership_id::text as membership_id, i.bill_date::text as due_on, i.amount_cents, i.credit_cents, ${moneyBackSql('$2')} as back,
            s.amount_cents as price_cents, s.discount_bps, s.rate_2027_cents, s.rate_effective_on::text as rate_effective_on,
            (select o.new_amount_cents from scheduled_payment_overrides o where o.membership_id = i.membership_id and o.due_on = i.bill_date and o.undone_at is null limit 1) as once_cents
       from recurring_billing_items i join imported_billing_schedules s on s.id = i.schedule_id
      where i.schedule_id = any($1::uuid[]) and (i.status in ('declined', 'error') or (i.status = 'skipped' and i.needs_staff))`,
    [scheduleIds, TUITION_KINDS],
  )).rows;
  return rows.flatMap(row => {
    const back = moneyBack(row.back);
    if (!back) return [];
    const item = { dueOn: String(row.due_on), amountCents: int(row.amount_cents), creditCents: creditOn(row), back };
    return [{
      itemId: String(row.id), membershipId: text(row.membership_id), dueOn: item.dueOn, creditCents: item.creditCents, onlyFavor: !back.keptCents && back.favorCents > 0 && !back.fixed, nothingHere: !back.keptCents && !back.favorCents && !back.fixed, nothingKept: !back.keptCents,
      owedCents: owedOnItem(item, {
        amountCents: int(row.price_cents), discountBps: int(row.discount_bps), rate2027Cents: row.rate_2027_cents == null ? null : int(row.rate_2027_cents), rateEffectiveOn: asDay(row.rate_effective_on),
      }, row.once_cents),
    }];
  });
}

function lineFor(row: ScheduleRow, dueOn: string, extra: Partial<PlanLine> = {}): PlanLine {
  const chosen = scheduledCents(row, dueOn);
  const tuitionCents = chosen.amountCents;
  return {
    kind: 'due', itemId: null, attempt: 1, retryOn: null,
    scheduleId: row.id, membershipId: row.membershipId, familyId: row.familyId, memberId: row.memberId, memberIds: row.memberIds, memberNames: row.names, planName: row.planName,
    locationId: row.locationId, merchantLocationId: row.merchantId, dueOn, paidOnDay: dueOn, graceDays: matchDays(row.cadence), billOn: dueOn, priceCents: tuitionCents,
    creditCents: 0, creditUses: [], creditsSeen: [],
    tuitionCents, feeCents: 0, totalCents: tuitionCents, rateSource: chosen.rateSource,
    method: null, action: 'skip', reason: null, blockedBy: null, moveTo: null, settledWith: [], openPayments: [], gymdeskShows: null, gymdeskPaid: [], movedFrom: [], besides: null, noMethod: null, otherPlans: [], newMethod: false, until: null,
    nextOn: row.cadence ? advanceBillDate(dueOn, row.cadence, row.anchorDay) : null, deskOnly: false, deskPaidCents: 0, countedSales: [], deskSeenCents: 0, costsAgain: false,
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
  // With two bills that are charged the morning job leaves the change waiting. The two-schedules question is asked for
  // them, so an owner sees it and can stop one. Without that the bills would only be skipped, day after day.
  if (row.changeOn && row.changeOn <= (dueOn > on ? on : dueOn) && !row.twins) return { reason: 'change_waiting' };
  return null;
}

/** What a bill on or after `on` costs, and where, once a waiting change is applied. cadence is null when it stays. */
export type PlannedChange = { on: string; locationId: string; planName: string; amountCents: number; cadence: RecurringCadence | null; /** A prepaid plan: the bills stop. */ stops: boolean };

/** The schedule the way changeBillingPlan will leave it. */
const afterChange = (row: ScheduleRow, change: PlannedChange): ScheduleRow => ({
  ...row, locationId: change.locationId, merchantId: merchantAccountId(change.locationId, null), planName: change.planName, amountCents: change.amountCents,
  cadence: change.cadence || row.cadence, discountBps: 0, rate2027Cents: null, rateEffectiveOn: null, changeOn: null,
});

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
  /** The Worker's secrets, to block a school with no card login of its own. Everything that charges, or shows what would be charged, gives it. */
  env?: SubmitChargeEnv;
  assume?: AssumeOn;
  /** Today, when `on` is far ahead to list the payments until then. Each bill is worked out for its own day. */
  since?: string;
  /** A credit somebody is thinking of adding, to show what it would do. */
  tryCredit?: TuitionLot;
  /** Plan and school changes set for a later day, to look at the bills after them. Keyed by membership. The run itself never gives this: it applies a change on its morning, before it plans. */
  changes?: Map<string, PlannedChange>;
  /** For a day ahead: declined bills a credit pays on an earlier day than `on`, and what each one takes. They are done by then, and that credit is gone. */
  paidBefore?: Map<string, CreditUse[]>;
  /** For a day ahead, for the list of coming payments only: what is over or closed by `on` counts as over. The desk asks about today, so it never gives this: a payment is not taken during a hold because the hold ends later. */
  promise?: boolean;
  /**
   * For the whole time from `since` to `on` in one look: each bill gets the answer of its own day, the way one
   * run after another would. Without it an older month only waits for a person, because a newer one is due by `on`.
   */
  eachDay?: boolean;
  /** For a day ahead: leave out bills an earlier run will have dealt with, so they do not use up the daily limit. */
  only?: (line: PlanLine) => boolean;
  /** A share that is not charged by itself, which staff want to charge now. */
  shareId?: string;
}): Promise<BillingPlan> {
  const { on } = input;
  const config = input.config || await loadBillingConfig(db);
  // The day the money is really taken: the one staff moved the payment to, or the day it is tried again.
  const dayFor = (line: PlanLine) => (input.since ? [input.since, line.kind === 'due' ? line.billOn : line.retryOn && line.retryOn <= on ? line.retryOn : ''].sort()[1] : on);
  // Who comes first for a credit. A bill that waits to be tried again keeps its place, as it does in every run until then.
  const turnOf = (line: PlanLine) => (input.since ? [input.since, line.billOn].sort()[1] : on);
  const schools = await loadSchoolBilling(db, on, input.assume);
  const items = (await db.query(
    `select i.id::text as id, i.schedule_id::text as schedule_id, i.location_id, i.bill_date::text as due_on, i.status, i.reason, i.amount_cents, i.credit_cents,
            i.attempt_count, i.retry_on::text as retry_on, i.needs_staff, i.payment_profile_id::text as profile_id, i.payer_guardian_id::text as payer_id, i.created_at, i.attempted_at,
            coalesce((select pp.location_id from payment_profiles pp where pp.id = i.payment_profile_id), i.merchant_location_id) as tried_account,
            ${moneyBackSql('$4')} as back
       from recurring_billing_items i
      where i.location_id = any($1::text[]) and ($2::uuid[] is null or i.schedule_id = any($2::uuid[]))
        and (i.status in ('declined', 'error') or (i.status = 'skipped' and i.needs_staff)) and i.live_claim is not null
        -- Money that went back is owed until somebody answers, and so is a month only the desk takes. Any other bill this old is on the staff list only.
        and (i.bill_date >= $3::date - 90 or (i.needs_staff and (i.reason in ('payment_returned', 'payment_disputed', 'payment_refunded')
             or exists (select 1 from imported_billing_schedules s where s.id = i.schedule_id and s.source = 'crm'))))
      order by i.bill_date, i.id`,
    [input.locationIds, input.scheduleIds ?? null, input.since || on, TUITION_KINDS],
  )).rows.map((row): OpenItem => ({
    id: String(row.id), scheduleId: String(row.schedule_id), locationId: String(row.location_id), dueOn: String(row.due_on), status: String(row.status), reason: text(row.reason),
    amountCents: int(row.amount_cents), creditCents: creditOn(row), back: moneyBack(row.back), attempts: int(row.attempt_count), retryOn: asDay(row.retry_on), needsStaff: row.needs_staff === true, profileId: text(row.profile_id),
    payerId: text(row.payer_id), openedAt: new Date(row.created_at as string).toISOString(),
    tried: row.tried_account == null ? null : { account: String(row.tried_account), at: row.attempted_at == null ? null : new Date(row.attempted_at as string).toISOString() },
  }));
  // The bill date moved when these bills were opened, so their schedules are not due today.
  const openShares = (await db.query(
    `select x.id::text as id, x.item_id::text as item_id, x.split_id::text as split_id, x.slot, i.schedule_id::text as schedule_id, i.location_id, i.bill_date::text as due_on,
            x.status, x.reason, x.amount_cents, x.paid_cents, x.attempt_count, x.retry_on::text as retry_on, x.needs_staff, x.payment_profile_id::text as profile_id,
            i.settled_with, (select sum(o.amount_cents)::int from recurring_billing_shares o where o.item_id = i.id) as bill_cents,
            (select sum(o.paid_cents)::int from recurring_billing_shares o where o.item_id = i.id and o.id <> x.id) as other_paid_cents
       from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id
      where i.location_id = any($1::text[]) and ($2::uuid[] is null or i.schedule_id = any($2::uuid[]))
        and i.status = 'split' and (x.mode = 'auto' or x.id = $4::uuid) and x.status in ('due', 'declined', 'error') and i.bill_date >= $3::date - 90
      order by i.bill_date, i.id, x.slot`,
    [input.locationIds, input.scheduleIds ?? null, input.since || on, input.shareId ?? null],
  )).rows.map((row): OpenShare => ({
    id: String(row.id), itemId: String(row.item_id), splitId: String(row.split_id), slot: int(row.slot) as Slot, scheduleId: String(row.schedule_id), locationId: String(row.location_id),
    dueOn: String(row.due_on), status: String(row.status), reason: text(row.reason), amountCents: int(row.amount_cents), paidCents: int(row.paid_cents),
    attempts: int(row.attempt_count), retryOn: asDay(row.retry_on), needsStaff: row.needs_staff === true, profileId: text(row.profile_id),
    billCents: int(row.bill_cents), settledWith: Array.isArray(row.settled_with) ? row.settled_with as SettledPart[] : [], otherPaidCents: int(row.other_paid_cents),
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
  const moves = await movedBills(db, rows.map(row => row.id));
  // GymDesk's payment for a bill that was moved is near the old day.
  const gymdeskFrom = [firstDue, ...[...moves.values()].flat()].sort()[0];
  const payments = await loadPayments(db, { rows, families, gymdeskIds: [...new Set(rows.map(row => row.gymdeskMemberId).filter(Boolean))], from: firstDue, gymdeskFrom, on });
  const splits = await loadSplits(db, families);
  if (splits.size) await pricesPerPayer(db, payments.ledger, splits, on);
  // Switched off while a family still has two payers: nobody is charged for them, whole or in part, until a person looks.
  const splitsOff = splits.size > 0 && !(await featureOn(db, 'split_payments'));
  const profiles = await loadProfiles(db, families);
  const cardRule = await loadCardRule(db, families, config.goninjaUsesLvlupCard && rows.some(row => row.locationId.startsWith('goninja')));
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
    if (input.env && !chargesOnOwnLogin(input.env, merchant)) return 'no_own_login';
    // In the first month a bill may be one GymDesk just collected.
    if (!school.gymdeskLoaded && on <= addDays(school.startOn, 31)) return 'gymdesk_payments_old';
    return fees.get(merchant) ? null : 'fee_unavailable';
  };
  // Whether an LVLUP account can carry a Go Ninja bill. Its tuition switch and first day are about its own bills, so they are not asked.
  const carrierBlock = (account: string): SchoolBlock | null => {
    const gate = schools.get(account)?.gate;
    if (gate?.paused) return 'lvlup_account_paused';
    if (gate?.environment !== (input.mode || 'live') || (input.env && !chargesOnOwnLogin(input.env, account))) return 'lvlup_account_not_ready';
    return null;
  };

  // 1. One line per bill, oldest first. An open line still needs the payment and lateness checks.
  const drafts: Draft[] = [];
  // Owed to the school it was billed at, even if the student has moved since.
  const billedAt = (open: { scheduleId: string; locationId: string }): ScheduleRow | undefined => {
    const current = byId.get(open.scheduleId);
    return !current || open.locationId === current.locationId ? current
      : { ...current, locationId: open.locationId, merchantId: merchantAccountId(open.locationId, null) };
  };
  /** Why a bill, or a share, that is open already is not tried. */
  const stopsOpen = (row: ScheduleRow, dueOn: string, retryOn: string | null) => {
    // Looking ahead to a day inside a hold does not put an older bill on hold today. A promise is about the day itself: a hold that is over by then stops nothing, and one that has started by then does.
    const now = input.since || on;
    const at = input.eachDay ? [now, retryOn || ''].sort()[1] : input.promise ? [now, on].sort()[1] : now;
    const running = holds.get(row.membershipId || '')?.filter(hold => hold.startOn <= at && (!hold.endOn || hold.endOn >= at));
    // One only the desk takes is never tried by itself, so a hold after its day does not stop the desk either. One over its day does until it ends.
    return deskTakes(schools, row, dueOn) ? notBillable(row, dueOn, on, running)
      : notBillable(row, dueOn, on, holds.get(row.membershipId || '')) || (running?.length ? { reason: 'on_hold' as const } : null);
  };
  for (const item of items) {
    const row = billedAt(item);
    if (!row || input.paidBefore?.has(item.id)) continue;
    const stop = stopsOpen(row, item.dueOn, item.retryOn);
    const change = overrides.get(`${row.membershipId}:${item.dueOn}`);
    const tuitionCents = owedOnItem(item, row, change?.new_amount_cents);
    const line = lineFor(row, item.dueOn, {
      kind: 'retry', itemId: item.id, attempt: item.attempts + 1, retryOn: item.retryOn,
      tuitionCents, totalCents: tuitionCents, creditCents: item.creditCents, costsAgain: !!item.back, beforeStart: item.reason === 'before_start',
    });
    // The bill is still owed after a cancel or a hold. It only stops being tried by itself.
    drafts.push({ line: stop ? { ...line, action: 'decide', reason: stop.reason, until: null } : line, row, open: true, item });
  }
  for (const saved of rows) {
    if (!input.locationIds.includes(saved.locationId)) continue;
    let row = saved;
    let dueOn = row.status === 'active' || row.status === 'paused' ? row.dueOn : null;
    // The same bill by the dates before any hold below moved it. The desk's payments are saved by these.
    let stored = dueOn || '';
    let waitsUntil = '';
    let theirHolds = holds.get(row.membershipId || '');
    const planned = input.changes?.get(row.membershipId || '');
    for (let period = 0; dueOn && dueOn <= on && period < 60; period += 1) {
      // One moved to a later day is billed after the change, and so are the ones it holds back.
      if (planned && row.changeOn && [waitsUntil, asDay(overrides.get(`${row.membershipId}:${dueOn}`)?.new_due_on) || dueOn].sort()[1] >= planned.on) row = afterChange(row, planned);
      const line = lineFor(row, dueOn, { paidOnDay: stored });
      const next = line.nextOn;
      const day: string = dueOn;
      const stop = notBillable(row, day, on, theirHolds);
      const holdUnclear = !stop && !!theirHolds?.some(hold => !!hold.gymdesk && !hold.skippedFrom && hold.startOn <= day && inGymdeskDate(hold, day) === 'unclear');
      const add = (patch: Partial<PlanLine>, open = false) => { drafts.push({ line: { ...line, ...patch }, row, open, item: null, holdUnclear }); };
      const change = overrides.get(`${row.membershipId}:${dueOn}`);
      let moveTo: string | null = null;
      if (stop) {
        moveTo = stop.moveTo ?? null;
        // A hold moves one bill. The next one is not moved again, just as when each day is run by itself.
        // This kind moves the billing day too, so the months after it are counted from there.
        if (stop.movedBy?.shift && !stop.movedBy.skippedFrom && moveTo) row = { ...row, anchorDay: Number(moveTo.slice(8, 10)) };
        // What goes along to the new day is the same as in moveWithHold: money the desk took and, when it
        // is the same payment on another day, a skip or a one-time price.
        const moved = `${row.membershipId}:${moveTo}`;
        if (stop.movedBy?.shift && moveTo && change && !overrides.has(moved)) overrides.set(moved, { ...change, new_due_on: null });
        if (stop.movedBy?.shift && moveTo) moves.set(`${row.id}:${moveTo}`, [...new Set([...(moves.get(`${row.id}:${moveTo}`) || []), day, ...(moves.get(`${row.id}:${day}`) || [])])]);
        if (stop.movedBy && moveTo) {
          // One that went back since still counts here, or the months after it would stay behind.
          const mine = payments.ledger.filter(paid => (paid.tiedTo || paid.membershipId) === row.membershipId && paid.periodOn && paid.periodOn >= day);
          const days = mine.map(paid => paid.periodOn!);
          const goes = paidDaysAfterMove(days, day, moveTo, row.cadence, row.anchorDay, stop.movedBy.shift);
          for (const paid of mine) paid.periodOn = goes.get(paid.periodOn!) || paid.periodOn;
          // Nobody ever paid for the day this hold passes, so the later ones stay on their own days.
          if (!stop.movedBy.shift && days.length && !days.includes(day)) stored = moveTo;
        }
        if (stop.movedBy) theirHolds = theirHolds?.map(hold => (hold === stop.movedBy ? { ...hold, skippedFrom: hold.skippedFrom ?? day, gymdesk: null } : hold));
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
      // GymDesk's date had the hold in it, so the bills after this one are not moved for it either.
      if (!stop && !holdUnclear) theirHolds = theirHolds?.map(hold => (hold.gymdesk && hold.startOn <= day ? { ...hold, skippedFrom: day, gymdesk: null } : hold));
      if (!stop && row.cadence) stored = stored === day ? next || stored : advanceBillDate(stored, row.cadence, saved.anchorDay);
      dueOn = moveTo;
    }
  }

  for (const { row, line } of drafts) {
    line.deskOnly = deskTakes(schools, row, line.dueOn);
    line.movedFrom = moves.get(`${row.id}:${line.dueOn}`) || [];
    line.deskSeenCents = payments.tied.get(`${row.membershipId}:${line.paidOnDay}`) || 0;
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
      share, row, open: true, item: null, stop: stopsOpen(row, share.dueOn, share.retryOn)?.reason ?? null,
      line: lineFor(row, share.dueOn, {
        kind: 'share', itemId: share.itemId, attempt: share.attempts + 1, retryOn: share.retryOn, tuitionCents: left, totalCents: left,
        invoiceNumber: shareInvoiceNumber(row.id, share.dueOn, share.slot),
        share: { id: share.id, splitId: share.splitId, slot: share.slot, guardianId: payer.guardianId, name: payer.name },
      }),
    });
    sharing[sharing.length - 1].line.movedFrom = moves.get(`${row.id}:${share.dueOn}`) || [];
  }

  // 2. Credits, then payments that already came in. Each cent is used once. A payment for the
  // whole price leaves the credit alone, so what it did not need goes to the bills still open.
  const lots = await loadLots(db, { on: input.since || on, families, members: [...new Set(rows.flatMap(row => row.memberIds))], schedules: rows.map(row => row.id) });
  if (input.tryCredit) lots.push({ ...input.tryCredit });
  for (const use of [...(input.paidBefore?.values() || [])].flat()) for (const lot of lots) if (lot.id === use.creditId) lot.left = Math.max(0, lot.left - use.cents);
  if (input.changes || input.promise) await planCreditSchools(db, lots, new Map([...(input.changes || [])].map(([id, change]) => [id, { on: change.on, locationId: change.stops ? null : change.locationId }])), config.finishMemberships);
  const creditsSeen = lots.map(lot => lot.id);
  // The desk takes the whole price, so no bill only the desk takes gets a credit, new or opened again. GymDesk takes the ones before the start.
  const creditable = drafts.filter(draft => draft.open && !draft.line.deskOnly && !(draft.line.kind === 'due' && beforeStart(schools, draft)));
  takeCredits(creditable, lots, dayFor, turnOf);
  const plans = await loadFamilyPlans(db, families);
  const doubts = matchGymdesk(drafts, payments.gymdesk, lots, await answeredBills(db, payments.gymdesk), plans);
  const termsFor = (draft: Draft) => splitFor(splits.get(draft.row.familyId || ''), draft.row.memberIds, draft.line.dueOn, draft.row.membershipId);
  // Until a student's first split bill nothing changes for that student, so there the card at LVLUP still counts. wholePayer() asks whose it is.
  const asBefore: CardRule = { ...cardRule, own: new Set() };
  const wholeFor = (draft: Draft) => wholePayer(splits.get(draft.row.familyId || ''), {
    memberIds: draft.row.memberIds, membershipId: draft.row.membershipId, cadence: draft.row.cadence, merchantLocationId: draft.row.merchantId, dueOn: draft.line.dueOn, cents: draft.line.tuitionCents,
    on: dayFor(draft.line), feeCents: feeOf(fees.get(draft.row.merchantId)), tried: draft.item,
    familyMethod: pickMethod(profiles.get(draft.row.familyId || '') || [], draft.row, dayFor(draft.line), asBefore, draft.item?.tried ?? null).method,
  });
  const byPayer: ByPayer | null = splits.size ? {
    named: payment => !!payment.payerId && hasPayers(splits.get(payment.familyId || '')),
    shared: draft => { const answer = termsFor(draft); return answer?.state === 'on' ? answer.terms : null; },
    payer: draft => (paysInPerson(draft.row) ? null : wholeFor(draft)?.guardianId ?? null),
  } : null;
  const own = byPayer ? takeOwnParts(drafts, payments, byPayer, lots) : null;
  const held = matchLedger(drafts, payments, lots, input.promise, byPayer);
  for (const [draft, found] of own?.holds || []) {
    if (!draft.open || held.has(draft)) continue;
    held.set(draft, found.reason);
    draft.line.openPayments = found.payments.map(openPayment);
  }
  takeCredits(creditable.filter(draft => draft.open), lots, dayFor, turnOf);
  holdUnclearGymdesk(drafts, payments.gymdesk, held, doubts);
  holdPending(drafts.filter(draft => !beforeStart(schools, draft)), await loadPending(db, { gymdeskIds: [...new Set(rows.map(row => row.gymdeskMemberId).filter(Boolean))], families, from: gymdeskFrom, on }), held, plans);
  const unanswered = await unansweredBills(db, rows.map(row => row.id));
  for (const draft of drafts) {
    if (!unanswered.has(`${draft.row.id}:${draft.line.paidOnDay}`)) continue;
    // A sale that came in while the card is being charged does not close the bill yet. The charge pays it if it goes through, and then the sale is for something else.
    if (!draft.open && draft.line.reason === 'crm_payment') draft.open = true;
    if (draft.open) held.set(draft, 'charge_unanswered');
  }
  // An open GymDesk payment is the first question, and leaves room for one more thing to say.
  const waitsMore = (draft: Draft) => !held.has(draft) || (held.get(draft) === 'gymdesk_pending' && !draft.line.besides);
  const waitFor = (draft: Draft, reason: PlanReason) => { if (held.has(draft)) draft.line.besides = reason; else held.set(draft, reason); };
  for (const draft of drafts) {
    const { row, line } = draft;
    if (draft.open && waitsMore(draft) && row.otherBilled.some(day => Math.abs(daysApart(day, line.dueOn)) <= matchDays(row.cadence))) waitFor(draft, 'other_plan_charged');
  }
  // GymDesk drafted a month the CRM charged, or one on hold, so it may still be billing this student.
  const doubled = await paidTwice(db, { locationIds: input.locationIds, on, gymdeskIds: [...new Set(rows.map(row => row.gymdeskMemberId).filter(Boolean))] });
  for (const draft of drafts) {
    if (!draft.open) continue;
    const twice = doubled.filter(row => row.gymdeskMemberId === draft.row.gymdeskMemberId && row.locationId === draft.row.locationId);
    // The payment near the day a hold moved this bill from is the one GymDesk took during the hold. That says more than "unclear", and an answer clears it.
    if (held.get(draft) === 'gymdesk_unclear' && draft.line.gymdeskPaid.length && draft.line.gymdeskPaid.every(paid => paid.oldDay && twice.some(row => row.hold && row.gymdeskRef === paid.ref))) held.delete(draft);
    if (!twice.length || !waitsMore(draft)) continue;
    waitFor(draft, twice.every(row => row.hold) ? 'gymdesk_during_hold' : 'gymdesk_also_paid');
    draft.line.openPayments = [...draft.line.openPayments, ...twice.filter(row => !draft.line.openPayments.some(payment => payment.source === 'gymdesk' && payment.ref === row.gymdeskRef)).map((row): OpenPayment => ({ source: 'gymdesk', ref: row.gymdeskRef, cents: row.gymdeskCents, on: row.gymdeskOn }))];
  }
  if (sharing.length) holdSharesPaidElsewhere(sharing, payments, held, doubled, plans);

  // 3. What is left is charged, or needs a person.
  const answerOn = (line: PlanLine) => (input.eachDay ? dayFor(line) : on);
  const dues = new Map<string, string[]>();
  for (const { row, line } of drafts) if (line.kind === 'due') dues.set(row.id, [...(dues.get(row.id) || []), line.dueOn]);
  /** A newer month of the same plan is due by then, so this one is not charged by itself any more. */
  const hasNewer = ({ row, line }: Draft) => !!dues.get(row.id)?.some(day => day > line.dueOn && day <= answerOn(line));
  // Memberships with a bill to charge today. A new card does not bring an older one forward as well.
  const trying = new Set(drafts.filter(draft => draft.open && (!draft.item || (!draft.item.needsStaff && draft.item.retryOn && draft.item.retryOn <= on)))
    .map(draft => draft.row.membershipId));
  for (const draft of drafts) {
    const { line, row, item } = draft;
    line.creditsSeen = creditsSeen;
    if (!draft.open) continue;
    const covered = line.creditCents > 0 && line.tuitionCents === 0;
    line.tried = item?.tried ?? null;
    const terms = termsFor(draft);
    const whole = terms ? undefined : wholeFor(draft);
    const picked = whole ? { method: whole.method, reason: whole.reason || 'no_saved_method' as const, expired: undefined } : pickMethod(profiles.get(row.familyId || '') || [], row, dayFor(line), cardRule, line.tried);
    if (whole) line.payer = paysInPerson(row) ? { guardianId: null, name: '' } : { guardianId: whole.guardianId, name: whole.name, ...(whole.earlier ? { earlier: true } : {}) };
    const fee = fees.get(row.merchantId);
    line.method = picked.method;
    line.noMethod = picked.method ? null : picked.reason;
    if (covered) line.totalCents = 0;
    else if (picked.method && fee) {
      line.feeCents = feeCentsFor(line.tuitionCents, picked.method.type, fee);
      line.totalCents = line.tuitionCents + line.feeCents;
    }
    const cash = !terms && (paysInPerson(row) || whole?.reason === 'pays_by_hand');
    const askForCard = () => {
      // Several saved methods and no default: staff choose one, and no family is asked for a new card.
      // With two payers, staff ask the one who pays, under Split payment. The other one never hears of it.
      if (cash || terms || whole || line.deskOnly || !(line.tuitionCents > 0) || picked.reason === 'no_default_method' || picked.reason === 'choose_lvlup_card') return;
      line.needsCard = {
        expired: picked.expired ? { profileId: picked.expired.id, type: 'card', brand: picked.expired.brand, last4: picked.expired.last4 } : null,
        addsFee: !!fee && feeCentsFor(line.tuitionCents, 'card', fee) > 0,
      };
    };
    const off = splitsOff && !!(terms || whole);
    if (off) { line.method = null; line.noMethod = 'split_off'; line.feeCents = 0; line.totalCents = covered ? 0 : line.tuitionCents; }
    const decide = (reason: PlanReason, move = false) => { line.action = 'decide'; line.reason = reason; if (!move) line.moveTo = null; };
    if (terms) {
      line.method = null;
      line.feeCents = 0;
      line.totalCents = covered ? 0 : line.tuitionCents;
      // Part of it is paid already, so its two shares do not add up. A person closes that one.
      if (terms.state === 'on' && !covered && !off && !item?.back?.keptCents) line.split = shareOut(line, row, terms.terms, fee ?? null, dayFor(line), own?.parts.get(draft));
    }
    if (item) {
      line.newMethod = !!picked.method && !!item.profileId && picked.method.profileId !== item.profileId;
      // The price went down since, and what is kept covers all of it now.
      if (item.back && item.back.keptCents > 0 && !line.tuitionCents && !line.creditCents) { settle(line, 'crm_payment', []); continue; }
      if (line.reason) continue; // cancelled or on hold: a person closes it
      if (covered && !held.has(draft)) { settle(line, 'account_credit', []); continue; }
      if (held.has(draft)) decide(held.get(draft)!);
      else if (off) decide('split_off');
      // It was tried whole before the family had two payers, or the terms do not fit it any more.
      else if (terms && (item.status !== 'skipped' || terms.state !== 'on')) decide(terms.state === 'choose' ? 'split_ended' : 'split_unclear');
      // The charge was answered since, and it did not go through.
      else if (item.reason === 'charge_unanswered' || item.reason === 'payment_month_unclear') decide('older_period');
      else if (item.reason === 'payment_returned' || item.reason === 'payment_disputed') decide(item.reason);
      else if (item.attempts >= 9) decide('declined');
      // GymDesk's row was canceled since, or is gone. A person still decides, but there is nothing left to look at first.
      else if (item.status === 'skipped') decide(item.reason === 'gymdesk_pending' ? 'gymdesk_let_go' : (item.reason || 'late') as PlanReason);
      // Out of tries, or a person stopped or answered it. A new card does not change that.
      else if (item.needsStaff || !item.retryOn) decide(item.status === 'error' ? (item.reason === 'record_not_found' ? 'record_not_found' : 'charge_error') : item.reason === 'answered_not_charged' ? 'answered_not_charged' : 'declined');
      else if (item.retryOn <= on && daysApart(item.retryOn, answerOn(line)) > config.maxDaysLate) decide('late');
      // The next try would go to the other parent, or to nobody. It never does that by itself.
      else if (whole && !whole.method) decide(whole.reason);
      else if (item.retryOn > on && (!line.newMethod || trying.has(row.membershipId))) { line.action = 'skip'; line.reason = 'retry_later'; }
      // It leaves the daily run now, so a new card is only charged when a person does it, under Needs attention.
      else if (!picked.method) { decide(picked.reason); askForCard(); }
      else { line.action = 'charge'; line.reason = null; trying.add(row.membershipId); }
      continue;
    }
    const lateFrom = line.until || line.dueOn;
    // Never charged by itself, however old it is. It stays until somebody ticks the freeze or answers.
    if (draft.holdUnclear) decide('gymdesk_hold');
    // Whatever its age, a bill only the desk takes says why it waits. So does one whose payment went back: "late" would hide that most of it may be paid.
    else if (held.has(draft) && (line.deskOnly || draft.tied || held.get(draft) === 'charge_unanswered')) {
      decide(held.get(draft)!, hasNewer(draft) || (!!draft.tied && !line.deskOnly && daysApart(lateFrom, answerOn(line)) > config.maxDaysLate));
    }
    else if (beforeStart(schools, draft)) decide('before_start', true);
    // GymDesk may still take this one. "Late" would hide that, however old it is.
    else if (held.get(draft) === 'gymdesk_pending') decide('gymdesk_pending', hasNewer(draft) || daysApart(lateFrom, answerOn(line)) > config.maxDaysLate);
    // Not an older bill nobody collected: it was, on the other plan.
    else if (held.get(draft) === 'other_plan_charged') decide('other_plan_charged', hasNewer(draft));
    else if (covered && !row.otherPlans.length && !held.has(draft)) settle(line, 'account_credit', []);
    else if (hasNewer(draft)) decide(held.get(draft) === 'payment_month_unclear' ? 'payment_month_unclear' : cash ? 'unpaid_in_person' : 'older_period', true);
    else if (daysApart(lateFrom, answerOn(line)) > config.maxDaysLate) decide(cash ? 'unpaid_in_person' : 'late', true);
    else if (held.has(draft)) decide(held.get(draft)!);
    else if (row.otherPlans.length) { decide('second_plan'); line.otherPlans = row.otherPlans; }
    else if (off) decide('split_off');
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
    else if (!picked.method) { line.action = 'no_method'; line.reason = picked.reason; line.moveTo = null; askForCard(); }
    else { line.action = 'charge'; line.reason = null; }
    line.until = null;
  }

  const tryingShares = new Set(sharing.filter(({ share }) => !share.needsStaff && share.retryOn && share.retryOn <= on).map(({ row, share }) => `${row.membershipId}:${share.slot}`));
  for (const draft of sharing) {
    const { line, row, share, stop } = draft;
    line.creditsSeen = creditsSeen;
    const agreed = splits.get(row.familyId || '')!.terms.find(terms => terms.id === share.splitId)!;
    const payer = agreed.payers.find(found => found.slot === share.slot)!;
    const ready = payerReady(payer, {
      membershipId: row.membershipId, cadence: row.cadence, merchantLocationId: row.merchantId, dueOn: line.dueOn, cents: share.amountCents, on: dayFor(line), feeCents: feeOf(fees.get(row.merchantId)),
    });
    const fee = fees.get(row.merchantId);
    if (splitsOff) line.noMethod = 'split_off';
    else if (ready.method && fee) {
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
    else if (splitsOff) decide('split_off');
    else if (!payer.inFamily) decide('split_payer_left');
    else if (share.reason === 'payment_returned' || share.reason === 'payment_disputed' || share.reason === 'payment_refunded') decide(share.reason);
    else if (share.attempts >= 9) decide('declined');
    // Opened early to put a payment on it. Nobody is charged before the bill date.
    else if (line.dueOn > on) { line.action = 'skip'; line.reason = 'share_not_due_yet'; }
    else if (share.status === 'due') {
      // Staff gave the payers time to agree. Whoever does is charged the next morning, also when a run was missed.
      const by = share.needsStaff || share.attempts ? null : agreeByFor(agreed, line.dueOn);
      if (by && on <= by && CAN_STILL_AGREE.has(ready.reason)) { line.action = 'skip'; line.reason = 'share_waits_to_agree'; }
      // Opened by a run that stopped, or waiting for this payer's new card.
      else if (daysApart(by || line.dueOn, answerOn(line)) > config.maxDaysLate) decide(ready.reason || 'late');
      else if (!ready.method) decide(ready.reason);
      else { line.action = 'share'; line.reason = null; }
    }
    else if (share.needsStaff || !share.retryOn) decide(share.status === 'error' ? (share.reason === 'record_not_found' ? 'record_not_found' : 'charge_error') : share.reason === 'answered_not_charged' ? 'answered_not_charged' : 'declined');
    else if (share.retryOn <= on && daysApart(share.retryOn, answerOn(line)) > config.maxDaysLate) decide('late');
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
    const carrier = line.method && line.method.merchantLocationId !== line.merchantLocationId ? line.method.merchantLocationId : null;
    // Only what the run, or a person, could charge now needs the LVLUP account. A bill that is over does not.
    if (!line.blockedBy && carrier && (line.action === 'charge' || line.action === 'decide' || line.reason === 'retry_later' || line.reason === 'pays_in_person')) line.blockedBy = carrierBlock(carrier);
    if (!TAKES_MONEY.has(line.action)) continue;
    // One on an LVLUP account has to fit in both limits, and counts in both.
    const accounts = carrier ? [line.merchantLocationId, carrier] : [line.merchantLocationId];
    const full = accounts.find(account => line.totalCents > (room.get(account) ?? 0));
    const runs = !line.blockedBy || (input.assume && line.blockedBy === 'gymdesk_payments_old');
    // One that cannot be charged does not use up another school's limit.
    if (carrier && !runs) continue;
    if (full && runs) { line.action = 'skip'; line.reason = 'over_day_cap'; line.moveTo = null; if (full === carrier) line.overAt = carrier; }
    else for (const account of accounts) room.set(account, (room.get(account) ?? 0) - line.totalCents);
  }
  return { on, config, schools, lines };
}

/** Made in the CRM and not charged by it on that date, so GymDesk does not know of it and only the desk can take it. */
function deskTakes(schools: Map<string, SchoolBilling>, row: ScheduleRow, dueOn: string): boolean {
  const school = schools.get(row.merchantId);
  return row.source === 'crm' && (!school?.startOn || !school.gate.liveEnabled || dueOn < school.startOn);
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
    const agreeBy = agreeByFor(terms, line.dueOn);
    if (!ready.method && agreeBy && on <= agreeBy && CAN_STILL_AGREE.has(ready.reason)) return [{ ...base, mode: 'auto', reason: ready.reason, agreeBy }];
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
 * What one payer paid that may also be for the other payer's share of this bill. Staff can say
 * it is not, and then it never is.
 */
function maybeForBoth(payment: Payment, draft: Draft, gymdesk: Payment[]): number {
  if (payment.ownShare || !(payment.left > 0) || payment.familyId !== draft.row.familyId || merchantAccountId(payment.locationId, null) !== draft.row.merchantId) return 0;
  const near = isFor(payment, draft, gymdesk) !== 'no';
  if (forFamily(payment) || isNamed(payment, draft.row)) return near || paidAhead(payment, draft.line.tuitionCents) ? payment.left : 0;
  // Rung up under a brother or sister: what that one's own bill does not need.
  return near && coversMore(payment) ? Math.max(0, payment.left - payment.prices.reduce((sum, price) => sum + price.cents, 0)) : 0;
}

/** About the whole bill, and enough of it is left to be the other share or part of it. */
const paidForBoth = (leftCents: number, usedCents: number, billCents: number, otherCents: number) => leftCents * 10 >= otherCents && (leftCents + usedCents) * 10 >= billCents * 9;

/**
 * Register payments that say which payer paid. One goes on that payer's share and never on the
 * other payer's, however big it is. What it did not need stays that payer's: it holds back
 * their other shares, and the whole bills they pay, until a person looks. A payment for the
 * family pays everything it could be for, or the one bill it is the exact price of. When one
 * payer paid about the whole bill, the other payer's share waits too: a person says if it was
 * for the whole month, and no card is charged before that.
 */
function takeOwnParts(drafts: Draft[], payments: { gymdesk: Payment[]; ledger: Payment[] }, by: ByPayer, lots: TuitionLot[]): {
  parts: Map<Draft, OwnParts>; holds: Map<Draft, { reason: PlanReason; payments: Payment[] }>;
} {
  const parts = new Map<Draft, OwnParts>();
  const holds = new Map<Draft, { reason: PlanReason; payments: Payment[] }>();
  /** Exactly what that payer owes now, with a brother's or sister's bill. Then none of it is for the other payer. */
  const exactly = new Map<Payment, number>();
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
    const owes = pieces.filter(piece => piece.answers === 'yes' && (piece.slot || [payerId, null].includes(by.payer(piece.draft)))).reduce((sum, piece) => sum + needOf(piece), 0);
    if (payment.left === owes) exactly.set(payment, owes);
    const unsure = (rest: Piece[]) => {
      for (const piece of rest) {
        if (!(payment.left > 0)) return;
        if (piece.answers === 'maybe') wait(piece, unsureWhy([payment]));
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
  for (const draft of inOrder) {
    const terms = draft.open && draft.line.tuitionCents > 0 ? by.shared(draft) : null;
    if (!terms) continue;
    const amounts = shareCents(terms, draft.line.tuitionCents);
    const all = parts.get(draft) || new Map() as OwnParts;
    for (const payer of terms.payers) {
      const left = payments.ledger.filter(payment => by.named(payment) && payment.payerId === payer.guardianId && [undefined, draft.line.tuitionCents].includes(exactly.get(payment))).reduce((sum, payment) => sum + maybeForBoth(payment, draft, payments.gymdesk), 0);
      const other = terms.payers.find(found => found !== payer)!;
      const used = (all.get(payer.guardianId)?.parts || []).reduce((sum, part) => sum + part.cents, 0);
      if (!amounts[payer.slot - 1] || !left || !paidForBoth(left, used, draft.line.tuitionCents, amounts[other.slot - 1])) continue;
      const found = all.get(other.guardianId) || { parts: [], unclear: null };
      found.unclear ||= 'other_payer_paid_whole';
      parts.set(draft, all.set(other.guardianId, found));
    }
  }
  return { parts, holds };
}

/** A payment nobody has put on a share, or one GymDesk took. It may be this share, so a person looks first. */
function holdSharesPaidElsewhere(
  sharing: Array<Draft & { share: OpenShare }>, payments: { gymdesk: Payment[]; ledger: Payment[] }, held: Map<Draft, PlanReason>, doubled: Awaited<ReturnType<typeof paidTwice>>, plans: FamilyPlan[],
): void {
  // One GymDesk payment for several children, also a while before this bill, is a question for the open share too.
  const doubts = new Map<Draft, Set<Payment>>();
  for (const payment of payments.gymdesk) {
    if (payment.left || payment.rest) for (const draft of sharedBills(payment, sharing, plans)) doubts.set(draft, (doubts.get(draft) || new Set()).add(payment));
  }
  holdUnclearGymdesk(sharing, payments.gymdesk, held, doubts);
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
    // The other payer paid about the whole bill, their own share by card or at the desk. This card waits until a person says if that was for both.
    const others = payments.ledger.filter(payment => payment.payerId && payment.payerId !== line.share!.guardianId && maybeForBoth(payment, draft, payments.gymdesk) > 0);
    const used = draft.share.otherPaidCents + draft.share.settledWith.filter(part => part.share === draft.share.id && part.source === 'ledger' && others.some(payment => payment.ref === part.ref)).reduce((sum, part) => sum + part.cents, 0);
    const both = paidForBoth(others.reduce((sum, payment) => sum + maybeForBoth(payment, draft, payments.gymdesk), 0), used, draft.share.billCents, line.tuitionCents) ? others : [];
    if (!maybe.length && !ahead.length && !both.length) continue;
    held.set(draft, !maybe.length && !ahead.length ? 'other_payer_paid_whole' : !maybe.length ? 'paid_ahead' : maybe.some(payment => isFor(payment, draft, payments.gymdesk) === 'yes') ? 'partial_payment' : unsureWhy(maybe));
    line.openPayments = [...maybe, ...ahead, ...both].map(openPayment);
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
function takeCredits(drafts: Draft[], lots: TuitionLot[], dayFor: (line: PlanLine) => string, turnOf: (line: PlanLine) => string): void {
  if (!lots.length) return;
  const take = (draft: Draft, from: TuitionLot[], day: string) => {
    const { line } = draft;
    const uses = useLots(from, line, line.tuitionCents, day);
    if (!uses.length) return;
    for (const use of uses) {
      const same = line.creditUses.find(row => row.creditId === use.creditId);
      if (same) same.cents += use.cents;
      else line.creditUses.push(use);
    }
    setCredit(line, line.creditCents + usedCents(uses));
  };
  // Looking ahead, a payment moved to a later day comes after the ones collected before it. In a run every day is the same.
  const inOrder = [...drafts].sort((a, b) => turnOf(a.line).localeCompare(turnOf(b.line)) || a.line.dueOn.localeCompare(b.line.dueOn));
  for (const draft of inOrder) take(draft, lots.filter(lot => lot.scheduleId && lot.dueOn === draft.line.dueOn), dayFor(draft.line));
  const again = new Set<Draft>();
  /** The day of the next try: a credit that ended while it waited is gone, and what is still there takes its place. */
  const retried = (draft: Draft) => {
    again.delete(draft);
    const { line } = draft;
    const gone = line.creditUses.filter(use => lots.some(lot => lot.id === use.creditId && lot.expiresOn && lot.expiresOn < dayFor(line)));
    if (!gone.length) return;
    line.creditUses = line.creditUses.filter(use => !gone.includes(use));
    setCredit(line, line.creditCents - usedCents(gone));
    take(draft, lots, dayFor(line));
  };
  const waits = ({ line, item }: Draft) => !!line.reason || (!!item && (item.needsStaff || !item.retryOn));
  for (const draft of [...inOrder.filter(row => !waits(row)), ...inOrder.filter(row => waits(row) && !row.line.reason && row.item?.reason !== 'payment_disputed')]) {
    // Every run until a declined bill is tried again keeps a credit for it, so no other bill gets that credit in between.
    for (const other of again) if (dayFor(other.line) <= turnOf(draft.line)) retried(other);
    take(draft, lots, turnOf(draft.line));
    if (dayFor(draft.line) > turnOf(draft.line)) again.add(draft);
  }
  for (const draft of again) retried(draft);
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

/** What is left of a payment is the price of this bill, with or without its credit. */
const fitsBill = (cents: number, line: PlanLine) => cents > 0 && (near(cents, line.tuitionCents) || near(cents, line.tuitionCents + line.creditCents));

/** This price, with or without what GymDesk adds for a card or a bank account. A cent for each bill is rounding. */
const isExactly = (cents: number, price: number, bills = 1) => [0, DEFAULT_PROCESSING_FEE.cardFeeBps, DEFAULT_PROCESSING_FEE.achFeeBps]
  .some(bps => Math.abs(cents - price - Math.round(price * bps / 10000)) <= bills);

/** What GymDesk may ask for this bill: today's price, without a credit or a one-time change it does not know of, or the old price. */
const gymdeskPrices = ({ line, row, item }: Draft): number[] =>
  [...new Set([line.tuitionCents + line.creditCents, ...(item ? [] : [line.priceCents, applyImportedDiscount(row.amountCents, row.discountBps)])])].filter(cents => cents > 0);

const isItsPrice = (payment: Payment, draft: Draft) => [draft.line.tuitionCents, ...gymdeskPrices(draft)].some(price => isExactly(payment.cents, price));

/** The price of each of these bills, when the payment is exactly all of them together. Null when it is not. */
function exactlyTogether(cents: number, family: Draft[]): number[] | null {
  const add = (index: number, prices: number[]): number[] | null => {
    if (index === family.length) return isExactly(cents, prices.reduce((sum, price) => sum + price, 0), family.length) ? prices : null;
    for (const price of gymdeskPrices(family[index])) {
      const found = add(index + 1, [...prices, price]);
      if (found) return found;
    }
    return null;
  };
  const left = family.map(({ line }) => line.tuitionCents);
  return add(0, []) || (left.every(price => price > 0) && isExactly(cents, left.reduce((sum, price) => sum + price, 0), family.length) ? left : null);
}

/** A bill of the family that is not open any more, and the payments it was closed with. */
type Answered = { scheduleId: string; charged: boolean; familyId: string; locationId: string; dueOn: string; cadence: string | null; cents: number; creditCents: number; paidWith: string[] };

/**
 * Bills around these payments that somebody answered, or that were charged. A family payment is still
 * a question for the others then: it is compared with all of them together, not with what is left open.
 */
async function answeredBills(db: Queryable, payments: Payment[]): Promise<Answered[]> {
  const asks = payments.filter(payment => payment.familyId && (payment.left || payment.rest));
  if (!asks.length) return [];
  const days = asks.map(payment => payment.on).sort();
  return (await db.query(
    `select i.schedule_id::text as schedule_id, i.status in ('charged', 'split') as charged, ms.family_id::text as family_id, i.location_id, i.bill_date::text as due_on, s.billing_cadence, i.amount_cents, i.credit_cents,
            array(select (x->>'source') || ':' || (x->>'ref') from jsonb_array_elements(i.settled_with) x) as paid_with
       from recurring_billing_items i join memberships ms on ms.id = i.membership_id join imported_billing_schedules s on s.id = i.schedule_id
      where ms.family_id = any($1::uuid[]) and i.bill_date between $2::date - 10 and $3::date + 10
        and (i.status in ('charged', 'settled', 'waived', 'unconfirmed', 'split') or (i.status = 'planned' and i.live_claim))`,
    [[...new Set(asks.map(payment => payment.familyId))], days[0], days[days.length - 1]],
  )).rows.map((row): Answered => ({
    scheduleId: String(row.schedule_id), charged: row.charged === true, familyId: String(row.family_id), locationId: String(row.location_id), dueOn: String(row.due_on), cadence: text(row.billing_cadence),
    cents: int(row.amount_cents), creditCents: int(row.credit_cents), paidWith: row.paid_with as string[],
  }));
}

/** A plan of the family, whenever its next bill is. `prices`: the old one and the 2027 one, because GymDesk may have taken either. */
type FamilyPlan = { id: string; familyId: string; locationId: string; gymdeskMemberId: string; dueOn: string | null; cadence: RecurringCadence | null; prices: number[] };

async function loadFamilyPlans(db: Queryable, families: string[]): Promise<FamilyPlan[]> {
  if (!families.length) return [];
  return (await db.query(
    `select s.id::text as id, ms.family_id::text as family_id, s.location_id, s.gymdesk_member_id, s.crm_next_bill_on::text as crm_next_bill_on, s.gymdesk_next_bill_on::text as gymdesk_next_bill_on,
            s.billing_cadence, s.amount_cents, s.rate_2027_cents, s.discount_bps
       from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where ms.family_id = any($1::uuid[]) and s.schedule_status in ('active', 'paused') order by s.id`,
    [families],
  )).rows.map((row): FamilyPlan => ({
    id: String(row.id), familyId: String(row.family_id), locationId: String(row.location_id), gymdeskMemberId: String(row.gymdesk_member_id || ''),
    dueOn: dueDateOf({ crm_next_bill_on: asDay(row.crm_next_bill_on), gymdesk_next_bill_on: asDay(row.gymdesk_next_bill_on) }), cadence: cadenceOf(text(row.billing_cadence)),
    prices: [...new Set([int(row.amount_cents), int(row.rate_2027_cents)].map(cents => applyImportedDiscount(cents, int(row.discount_bps))))].filter(cents => cents > 0),
  }));
}

type FamilyPayment = Pick<Payment, 'cents' | 'on' | 'familyId' | 'locationId' | 'gymdeskMemberId' | 'what'>;

/**
 * The plans one GymDesk payment may be for together, by schedule, also the ones that are not due yet:
 * brothers and sisters can have different billing days. Every plan counts at its old and its 2027 price.
 * Plans that add up to the payment to the cent are the answer. When none do, the ones close to it that
 * have the named child among them are, but not with a plan that was paid some other way (`apart`),
 * and not for a gala, a booking, or a down payment: its price is near many sums.
 * Empty for the regular payment of the child it names.
 */
function sharedBy(payment: FamilyPayment, plans: FamilyPlan[], apart: Set<string>): Set<string> {
  let sets: Array<{ plans: FamilyPlan[]; cents: number }> = [{ plans: [], cents: 0 }];
  for (const plan of plans) {
    if (plan.familyId !== payment.familyId || plan.locationId !== payment.locationId) continue;
    // Nothing that is already too much for this payment is looked at any further.
    sets = [...sets, ...sets.flatMap(set => plan.prices.filter(cents => near(payment.cents, set.cents + cents) || set.cents + cents < payment.cents).map(cents => ({ plans: [...set.plans, plan], cents: set.cents + cents })))];
  }
  const isNamed = (plan: FamilyPlan) => !!plan.gymdeskMemberId && plan.gymdeskMemberId === payment.gymdeskMemberId;
  const exact = sets.filter(set => set.plans.length > 0 && isExactly(payment.cents, set.cents, set.plans.length));
  const own = payment.what === 'other' ? [] : exact.filter(set => set.plans.every(isNamed));
  if (own.some(set => set.plans.length === 1)) return new Set();
  const several = (own.length ? own : exact).filter(set => set.plans.length > 1);
  const found = several.length || payment.what === 'other' ? several : sets.filter(set => set.plans.length > 1 && near(payment.cents, set.cents) && set.plans.some(isNamed)
    // More than the child it names is billed, or it is for that child alone.
    && set.plans.filter(isNamed).every(plan => Math.min(...plan.prices) < payment.cents) && !set.plans.every(isNamed) && !set.plans.some(plan => apart.has(plan.id)));
  return new Set(found.flatMap(set => set.plans.map(plan => plan.id)));
}

/** Does this plan have a bill close to that day? The dates before and after its next bill count too. */
function billsAround(plan: FamilyPlan, on: string): boolean {
  let day = plan.dueOn;
  for (let step = 0; day && step < 60; step += 1) {
    const off = daysApart(on, day);
    if (Math.abs(off) <= matchDays(plan.cadence)) return true;
    if (!plan.cadence) return false;
    const next: string = off > 0 ? previousBillDate(day, plan.cadence) : advanceBillDate(day, plan.cadence);
    // It went past that day.
    if (off > 0 !== daysApart(on, next) > 0 && Math.abs(daysApart(on, next)) > matchDays(plan.cadence)) return false;
    day = next;
  }
  return false;
}

/**
 * Can a payment for several plans be for this bill? Near its date, as any payment. Or a while before
 * it, when it was near another child's bill and not near this child's bill before, unless it is
 * plainly for something else.
 */
function sharedInTime(payment: FamilyPayment, { row, line }: Draft, shared: Set<string>, plans: FamilyPlan[]): boolean {
  const days = matchDays(row.cadence);
  if (daysOff(payment.on, line) <= days) return true;
  const ahead = daysApart(payment.on, line.dueOn);
  return payment.what !== 'other' && !!row.cadence && ahead > 0 && ahead <= days * 2 && Math.abs(daysApart(payment.on, previousBillDate(line.dueOn, row.cadence, row.anchorDay))) > days
    && plans.some(plan => plan.id !== row.id && shared.has(plan.id) && billsAround(plan, payment.on));
}

/** The open bills a payment for several plans may be for. */
function sharedBills(payment: FamilyPayment, drafts: Draft[], plans: FamilyPlan[], apart: Set<string> = new Set()): Draft[] {
  const mine = drafts.filter(draft => draft.open && draft.row.familyId === payment.familyId && draft.row.locationId === payment.locationId);
  if (!payment.familyId || !mine.length) return [];
  const shared = sharedBy(payment, plans, apart);
  return mine.filter(draft => shared.has(draft.row.id) && sharedInTime(payment, draft, shared, plans));
}

/**
 * A payment GymDesk took for this member, close to the amount and the date, or for the whole family.
 * For the family it has to be the bills together to the cent: the sum of a few bills is near many
 * other amounts. One that is plainly for something else closes nothing, and one GymDesk does not call
 * tuition only closes a bill of exactly that price. Answers the bills such a payment comes close to: a
 * person says what it was for, and none of them is charged before that. An answer about one child's
 * bill (`answered`) is not one about the others. `plans`: a payment can also be for a brother or sister
 * whose bill is not due yet, and then it is a question on the bill that is.
 */
function matchGymdesk(drafts: Draft[], payments: Payment[], lots: TuitionLot[], answered: Answered[], plans: FamilyPlan[]): Map<Draft, Set<Payment>> {
  const doubts = new Map<Draft, Set<Payment>>();
  const doubt = (draft: Draft, payment: Payment) => doubts.set(draft, (doubts.get(draft) || new Set()).add(payment));
  const open = drafts.filter(draft => draft.open).sort((a, b) => a.line.dueOn.localeCompare(b.line.dueOn));
  const take = (draft: Draft, payment: Payment, cents: number) => {
    // Anything clearly more than what the credit left to pay is the price without the credit.
    if (draft.line.creditCents && (isFullPrice(cents, draft.line) || !near(cents, draft.line.tuitionCents))) freeCredit(draft.line, lots, draft.line.creditCents);
    settle(draft.line, 'gymdesk_payment', [{ source: 'gymdesk', ref: payment.ref, cents }]);
    draft.line.gymdeskTook = { cents: payment.cents, on: payment.on, ...(payment.words ? { words: payment.words } : {}) };
    draft.open = false;
    payment.left = 0;
  };
  const isTuition = (payment: Payment, draft: Draft) => payment.what === 'tuition' || (payment.what === 'unsaid' && isItsPrice(payment, draft));
  for (const draft of open) {
    if (!draft.row.gymdeskMemberId || draft.row.source === 'crm') continue;
    const close = payments
      .filter(payment => payment.left > 0 && payment.gymdeskMemberId === draft.row.gymdeskMemberId && payment.locationId === draft.row.locationId
        && nearDate(payment, draft) && nearPrice(payment.cents, draft))
      .sort((a, b) => Math.abs(a.cents - draft.line.tuitionCents) - Math.abs(b.cents - draft.line.tuitionCents)
        || Math.abs(daysApart(a.on, draft.line.dueOn)) - Math.abs(daysApart(b.on, draft.line.dueOn)));
    const best = close.find(payment => isTuition(payment, draft));
    if (best) take(draft, best, best.cents);
    else for (const payment of close) doubt(draft, payment);
  }
  // One GymDesk payment for the whole family.
  for (const payment of payments) {
    if (!(payment.left || payment.rest) || !payment.familyId) continue;
    const family = open.filter(draft => draft.open && draft.row.familyId === payment.familyId && draft.row.locationId === payment.locationId && nearDate(payment, draft));
    // One that another payment closed is not part of this question.
    const done = answered.filter(bill => bill.familyId === payment.familyId && bill.locationId === payment.locationId && Math.abs(daysApart(payment.on, bill.dueOn)) <= matchDays(bill.cadence)
      && (!bill.paidWith.length || bill.paidWith.includes(`gymdesk:${payment.ref}`)));
    const isNear = (bills: Answered[]) => [0, 1].some(credit => near(payment.cents, family.reduce((sum, { line }) => sum + line.tuitionCents + credit * line.creditCents, 0)
      + bills.reduce((sum, bill) => sum + bill.cents + credit * bill.creditCents, 0)));
    // The regular payment of a brother or sister, to the cent, says nothing about bills that were charged with no answer from anybody.
    const isRegular = payment.what === 'tuition' && payment.prices.some(price => isExactly(payment.cents, price.cents)) && done.every(bill => bill.charged)
      && !payment.prices.some(price => [...family.map(draft => draft.row.id), ...done.map(bill => bill.scheduleId)].includes(price.scheduleId));
    if (family.length && done.length && !isRegular && isNear(done)) for (const draft of family) doubt(draft, payment);
    if (family.length < 2 || !(payment.left > 0)) continue;
    const prices = exactlyTogether(payment.cents, family);
    // The regular payment of a brother or sister whose bill is not one of these.
    const theirs = payment.prices.some(price => near(payment.cents, price.cents) && !family.some(draft => draft.row.id === price.scheduleId));
    if (prices && payment.what !== 'other' && !theirs) {
      const shares = splitCents(payment.cents, prices);
      family.forEach((draft, index) => take(draft, payment, shares[index]));
    } else if (prices || isNear([])) {
      for (const draft of family) doubt(draft, payment);
    }
  }
  // One for several plans, also when only one of them has a bill open now.
  for (const payment of payments) {
    if (!(payment.left || payment.rest)) continue;
    const paidApart = [
      ...answered.filter(bill => Math.abs(daysApart(payment.on, bill.dueOn)) <= matchDays(bill.cadence) && bill.paidWith.length && !bill.paidWith.includes(`gymdesk:${payment.ref}`)).map(bill => bill.scheduleId),
      ...drafts.filter(({ line }) => line.action === 'settle' && !line.settledWith.some(part => part.ref === payment.ref)).map(({ row }) => row.id),
    ];
    for (const draft of sharedBills(payment, open, plans, new Set(paidApart))) doubt(draft, payment);
  }
  return doubts;
}

/** Is the payment inside the time a payment for this bill would come in? */
const nearDate = (payment: Payment, draft: Draft) => Math.abs(daysApart(payment.on, draft.line.dueOn)) <= matchDays(draft.row.cadence);

const MONTH_WORDS = ['jan(uary)?', 'feb(ruary)?', 'mar(ch)?', 'apr(il)?', 'may', 'june?', 'july?', 'aug(ust)?', 'sept?(ember)?', 'oct(ober)?', 'nov(ember)?', 'dec(ember)?'];

/** Paid too early to be near this bill, but it is the price to the cent and its words name the month. Not when it is near the bill before, and that is in this month too. */
function namesItsMonth(payment: Payment, draft: Draft): boolean {
  const { row, line } = draft;
  const days = matchDays(row.cadence);
  const ahead = daysApart(payment.on, line.dueOn);
  if (payment.what === 'other' || !row.cadence || ahead <= 0 || ahead > days * 2 || !isItsPrice(payment, draft)) return false;
  const before = previousBillDate(line.dueOn, row.cadence, row.anchorDay);
  return new RegExp(`\\b${MONTH_WORDS[Number(line.dueOn.slice(5, 7)) - 1]}\\b`, 'i').test(payment.words || '')
    && !(before.slice(0, 7) === line.dueOn.slice(0, 7) && Math.abs(daysApart(payment.on, before)) <= days);
}

/** The days a GymDesk payment for this bill can be near: its own, and the ones staff or a hold moved it from. */
const billDays = (line: PlanLine): string[] => [line.dueOn, ...line.movedFrom];
const daysOff = (on: string, line: PlanLine): number => Math.min(...billDays(line).map(day => Math.abs(daysApart(on, day))));

/**
 * GymDesk took it, or may still, for this very student at the school the student was at before. When
 * that school still bills a plan for that GymDesk number, the payment is for that plan.
 */
const fromOldSchool = (payment: { locationId: string; studentId?: string | null }, plansThere: unknown[], row: ScheduleRow): boolean =>
  payment.locationId !== row.locationId && !!payment.studentId && row.memberIds.includes(payment.studentId) && !plansThere.length;

/** The payments GymDesk has, open or paid, that may be for this very bill. While there are any, moving the bill away from them would only hide the question. */
export const gymdeskNear = (line: PlanLine): OpenPayment[] => {
  const refs = new Set([...line.gymdeskPaid, ...(line.gymdeskShows?.rows || [])].map(payment => payment.ref));
  return line.openPayments.filter(payment => payment.source === 'gymdesk' && refs.has(payment.ref));
};

/** What the activity log calls a bill a person moved to another day. */
export const BILL_MOVED = 'bill_date_moved';

/**
 * The days bills were due before staff or a hold moved them, by "schedule:day it is due now". Of what
 * staff moved, only days in the same billing period are saved: moved a whole period ahead, a payment on
 * the old day paid the month before. A hold that moves a bill by days moves the same bill, however long
 * it is. One that skips a payment and keeps the billing day is not in here: that is another month.
 */
export async function movedBills(db: Queryable, scheduleIds: string[]): Promise<Map<string, string[]>> {
  const byStaff = await movedByStaff(db, scheduleIds);
  const byHold = new Map<string, string>();
  for (const row of (await db.query(
    `select s.id::text as id, h.skipped_from::text as from_day, h.moved_to::text as to_day
       from holds h join imported_billing_schedules s on s.membership_id = h.membership_id
      where s.id = any($1::uuid[]) and h.skipped_from >= h.start_on and h.moved_to > h.skipped_from
        and (exists (select 1 from membership_freezes f where f.hold_id = h.id and f.billing_mode = 'shift') or ${longPriceSql('h.membership_id')})
      order by h.start_on, h.id`,
    [scheduleIds],
  )).rows) byHold.set(`${row.id}:${row.to_day}`, String(row.from_day));
  const out = new Map<string, string[]>();
  for (const key of new Set([...byStaff.keys(), ...byHold.keys()])) {
    const id = key.slice(0, key.indexOf(':'));
    const days = new Set<string>();
    const heldFrom = (day: string) => {
      const from = byHold.get(`${id}:${day}`);
      if (from && !days.has(from)) { days.add(from); allFrom(from); }
    };
    const allFrom = (day: string) => {
      for (const old of byStaff.get(`${id}:${day}`) || []) { days.add(old); heldFrom(old); }
      heldFrom(day);
    };
    allFrom(key.slice(id.length + 1));
    days.delete(key.slice(id.length + 1));
    out.set(key, [...days]);
  }
  return out;
}

async function movedByStaff(db: Queryable, scheduleIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const row of (await db.query(
    `select a.entity_id::text as id, a.detail->>'to' as to_day, a.detail->'fromDays' as days from audit_log a
      where a.entity_type = 'billing_schedule' and a.entity_id = any($1::uuid[]) and a.action = '${BILL_MOVED}' and jsonb_typeof(a.detail->'fromDays') = 'array' order by a.at`,
    [scheduleIds],
  )).rows) out.set(`${row.id}:${row.to_day}`, (row.days as unknown[]).map(String).filter(day => DAY.test(day)));
  return out;
}

/** What to save as fromDays when a bill moves: the day it leaves, and the ones it had left before that. */
export async function daysMovedFrom(db: Queryable, input: { scheduleId: string; from: string; to: string; cadence: string | null }): Promise<string[]> {
  const cadence = cadenceOf(input.cadence);
  const before = (await movedBills(db, [input.scheduleId])).get(`${input.scheduleId}:${input.from}`) || [];
  return [...new Set([...before, input.from])].filter(day => day !== input.to && (!cadence || input.to < advanceBillDate(day, cadence, null)));
}

/** Half again as much as whoever it names is billed: it may cover somebody else, or another month. */
function coversMore(payment: Payment): boolean {
  const own = new Map(payment.prices.map(price => [price.scheduleId, price.cents]));
  return own.size > 0 && payment.cents * 2 >= [...own.values()].reduce((sum, cents) => sum + cents, 0) * 3;
}

/**
 * A GymDesk payment for this student or family near the bill date, for an amount that fits
 * nothing: a part month, a changed discount, or a price changed here first. Or one near the day
 * the bill was moved from, taken at the school the student was at before, or paid some days too
 * early with this month's name on it. It may well be
 * for this bill, so a person looks before the card is charged. A bill that waits for something
 * else too keeps that reason, and says both. `doubts`: what matchGymdesk would not close by itself.
 */
function holdUnclearGymdesk(drafts: Draft[], payments: Payment[], held: Map<Draft, PlanReason>, doubts: Map<Draft, Set<Payment>>): void {
  for (const draft of drafts) {
    const { row, line } = draft;
    if (!draft.open || !(line.tuitionCents > 0)) continue;
    const oldSchool = (payment: Payment) => fromOldSchool(payment, payment.prices, row);
    // After an answer about another bill, what is left of the payment is still a question. Less than a tenth is GymDesk's fee, or rounding.
    const spare = (payment: Payment) => payment.left || (doubts.get(draft)?.has(payment) || fitsBill(payment.rest || 0, line) || payment.rest! * 10 > payment.cents ? payment.rest || 0 : 0);
    const unclear = payments.filter(payment => {
      if (spare(payment) > 0 && doubts.get(draft)?.has(payment)) return true;
      const mine = payment.gymdeskMemberId === row.gymdeskMemberId || oldSchool(payment);
      if (!(spare(payment) > 0) || (payment.locationId !== row.locationId && !oldSchool(payment)) || !(mine || payment.familyId === row.familyId)) return false;
      if ((daysOff(payment.on, line) > matchDays(row.cadence) && !(mine && namesItsMonth(payment, draft))) || payment.cents * 10 < line.tuitionCents) return false;
      // The regular payment for another line or a brother or sister.
      if (payment.prices.some(price => price.scheduleId !== row.id && near(payment.cents, price.cents))) return false;
      return mine || !payment.prices.length || coversMore(payment);
    });
    if (!unclear.length) continue;
    line.gymdeskPaid = unclear.map(payment => ({ ref: payment.ref, cents: payment.cents, on: payment.on, otherSchool: oldSchool(payment), oldDay: !nearDate(payment, draft) && daysOff(payment.on, line) <= matchDays(row.cadence), ...(payment.words ? { words: payment.words } : {}) }));
    line.openPayments = [...line.openPayments, ...unclear.map(payment => ({ ...openPayment(payment), cents: spare(payment) }))];
    // Money that went back is collected at the desk, whatever GymDesk has.
    if (!held.has(draft) && !NEVER_CHARGED.has(draft.item?.reason)) held.set(draft, 'gymdesk_unclear');
  }
}

/** A payment GymDesk's list has for a student that is not paid, and is not surely over. */
type Pending = {
  ref: string; gymdeskMemberId: string; studentId: string | null; familyId: string | null; locationId: string; on: string; cents: number; status: string; answered: string[];
  /** What bills closed with this payment used of it. */
  used: number;
  what: Payment['what'];
  /** Bills a person charged here instead, by schedule, and what each cost. One that was closed with this payment after all is in `used`, and not here too. */
  chargedHere: Map<string, number>;
  byHand: boolean; description: string; plans: Array<{ id: string; name: string; cents: number }>;
};

/**
 * GymDesk rows that may still become a payment, or may be one already: pending, overdue, declined,
 * failed, held, and any word nobody here knows. Left out: paid and refunded ones, which the
 * matching above reads, canceled and void ones, which took nothing and never will, and planned
 * ones (scheduled), which are about the whole school. See gymdesk-loaded.ts.
 */
async function loadPending(db: Queryable, input: { gymdeskIds: string[]; families: string[]; from: string; on: string }): Promise<Pending[]> {
  if (!input.gymdeskIds.length) return [];
  const rows = (await db.query(
    `select p.gymdesk_ref as ref, p.gymdesk_member_id, p.member_id::text as student_id, m.family_id::text as family_id, p.location_id, coalesce(p.scheduled_on, p.paid_on)::text as on_day, ${importedPriceSql('p')} as cents,
            (select coalesce(sum((x->>'cents')::int), 0) from recurring_billing_items u, jsonb_array_elements(u.settled_with) x
              where u.settled_with @> jsonb_build_array(jsonb_build_object('source', 'gymdesk', 'ref', p.gymdesk_ref)) and x->>'source' = 'gymdesk' and x->>'ref' = p.gymdesk_ref) as used,
            (select array_agg(u.schedule_id::text) from recurring_billing_items u where u.settled_with @> jsonb_build_array(jsonb_build_object('source', 'gymdesk', 'ref', p.gymdesk_ref))) as closed_with,
            lower(btrim(coalesce(p.status, ''))) as status, lower(coalesce(p.description, '')) as description, ${gymdeskForSql('p')} as what,
            p.method_label ~* '(cash|che(ck|que)|manual|in person)' as by_hand,
            (select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.plan_name, 'cents', c.cents))
               from imported_billing_schedules s, lateral (values (s.amount_cents), (s.rate_2027_cents)) c(cents)
              where s.location_id = p.location_id and s.gymdesk_member_id = p.gymdesk_member_id and s.schedule_status = 'active' and c.cents is not null) as plans
       from imported_payments p left join members m on m.id = p.member_id
      where (p.gymdesk_member_id = any($3::text[]) or m.family_id = any($4::uuid[]))
        and coalesce(p.scheduled_on, p.paid_on) between $1::date - 20 and $2::date + 10
        and lower(btrim(coalesce(p.status, ''))) not in ${WENT_THROUGH}
        and lower(btrim(coalesce(p.status, ''))) not in ('refunded', 'partially refunded', 'canceled', 'cancelled', 'void', 'voided', 'scheduled', 'upcoming')
        and ${gymdeskTuitionSql('p')}
        and ${importedPriceSql('p')} > 0
        and not ${importedInLedgerSql('p')}
      order by 5 desc, 1`,
    [input.from, input.on, input.gymdeskIds, input.families],
  )).rows;
  if (!rows.length) return [];
  // A person already looked at this row and charged the bill here. With this very word on it, it is not asked again.
  const answered = (await db.query(
    `select a.entity_id::text as schedule, x->>'ref' as ref, x->>'status' as status, (x->>'cents')::int as cents from audit_log a, jsonb_array_elements(a.detail->'gymdesk') x
      where a.action = '${CHARGED_BY_STAFF}' and a.entity_type = 'billing_schedule' and jsonb_typeof(a.detail->'gymdesk') = 'array' and x->>'ref' = any($1::text[])`,
    [rows.map(row => row.ref)],
  )).rows;
  return rows.map((row): Pending => ({
    ref: String(row.ref), gymdeskMemberId: String(row.gymdesk_member_id), studentId: text(row.student_id), familyId: text(row.family_id), locationId: String(row.location_id), on: String(row.on_day), cents: int(row.cents), status: String(row.status),
    answered: answered.filter(one => one.ref === row.ref && one.status === row.status).map(one => String(one.schedule)),
    used: int(row.used), what: row.what as Payment['what'], chargedHere: new Map(answered.filter(one => one.ref === row.ref && !((row.closed_with as string[] | null) || []).includes(String(one.schedule))).map(one => [String(one.schedule), int(one.cents)])), byHand: row.by_hand === true, description: String(row.description),
    plans: (Array.isArray(row.plans) ? row.plans : []).map((plan: any) => ({ id: String(plan.id), name: String(plan.name || '').trim().toLowerCase(), cents: int(plan.cents) })),
  }));
}

/** Which of the student's plans a GymDesk row is for: by its price, or its words. All of them when neither says. */
function pendingFor(payment: Pending): Set<string> {
  const ids = (plans: Pending['plans']) => new Set(plans.map(plan => plan.id));
  const byPrice = ids(payment.plans.filter(plan => near(payment.cents, plan.cents)));
  if (byPrice.size === 1) return byPrice;
  const byName = ids(payment.plans.filter(plan => plan.name && payment.description.includes(plan.name) && (!byPrice.size || byPrice.has(plan.id))));
  return byName.size ? byName : byPrice.size ? byPrice : ids(payment.plans);
}

/** What of a GymDesk row no other bill has: not closed with it, and not charged here instead. */
const pendingLeft = (payment: Pending, mine: string[]) => payment.cents - payment.used
  - [...payment.chargedHere].reduce((sum, [schedule, cents]) => sum + (mine.includes(schedule) ? 0 : cents), 0);

/** Only the desk collects these again. An open GymDesk payment is shown with them, and does not make them a bill a card can be charged for. */
const NEVER_CHARGED = new Set<string | null | undefined>(['payment_returned', 'payment_disputed']);

/**
 * GymDesk may still collect this bill, or already has: the same student and plan, near the bill date,
 * or one payment for the whole family. It waits for a person. A row from another month holds nothing,
 * and neither does one a person already looked at and charged past. A bill that waits for something
 * else too, like a part that is paid, says both: a charge past an open payment can take the month twice.
 *
 * GymDesk does not know a plan made here. But a student who was canceled and enrolled again can still
 * have a payment open there for the old plan. Nobody here is billed for that GymDesk number any more,
 * so it holds the new plan's bill, and a brother's or sister's, just as one that is already paid does.
 */
function holdPending(drafts: Draft[], pending: Pending[], held: Map<Draft, PlanReason>, plans: FamilyPlan[]): void {
  const noPlan = (payment: Pending, row: ScheduleRow) => !payment.plans.length && payment.locationId === row.locationId
    && ((!!payment.studentId && row.memberIds.includes(payment.studentId)) || (!!payment.familyId && payment.familyId === row.familyId));
  const elsewhere = (payment: Pending, row: ScheduleRow) => noPlan(payment, row) || fromOldSchool(payment, payment.plans, row);
  // A plan GymDesk may know: brought over from there, or in the place of one that was.
  const known = ({ row }: Draft, payment: Pending) => (!!row.gymdeskMemberId && row.source !== 'crm') || elsewhere(payment, row);
  const may = (draft: Draft, payment: Pending) => mayAnyDay(draft, payment) && daysOff(payment.on, draft.line) <= matchDays(draft.row.cadence);
  const mayAnyDay = ({ row, line, item }: Draft, payment: Pending) => line.tuitionCents > 0 && !line.deskOnly && item?.reason !== 'before_start'
    && (payment.locationId === row.locationId || fromOldSchool(payment, payment.plans, row)) && !(payment.byHand && paysInPerson(row)) && !payment.answered.includes(row.id);
  // GymDesk does not know of a credit, or of a part paid here, so it collects the whole price.
  const whole = ({ line }: Draft) => line.tuitionCents + line.creditCents + (line.kind === 'due' ? line.deskPaidCents : 0);
  const found = new Map<Draft, Pending[]>();
  const hold = (draft: Draft, payment: Pending) => { if (!found.get(draft)?.includes(payment)) found.set(draft, [...(found.get(draft) || []), payment]); };
  for (const draft of drafts) {
    const { row, line } = draft;
    if (!draft.open) continue;
    for (const payment of pending) {
      if ((payment.gymdeskMemberId !== row.gymdeskMemberId && !elsewhere(payment, row)) || !known(draft, payment) || !may(draft, payment)) continue;
      const left = pendingLeft(payment, [row.id]);
      // Once a part of it is used, the rest holds the bill when it covers what is still owed.
      if ((left === payment.cents ? left * 10 >= line.tuitionCents : left > 0 && left * 10 >= line.tuitionCents * 9) && (!payment.plans.length || pendingFor(payment).has(row.id))) hold(draft, payment);
    }
  }
  // One GymDesk payment for the whole family, as in matchGymdesk. After one child's bill is answered, what is left of it still holds the others.
  for (const payment of pending) {
    if (!payment.familyId) continue;
    const family = drafts.filter(draft => draft.open && draft.row.familyId === payment.familyId && may(draft, payment));
    const left = pendingLeft(payment, family.map(draft => draft.row.id));
    if (!family.length || !(left > 0)) continue;
    const untouched = left === payment.cents;
    const theirs = family.filter(draft => known(draft, payment));
    const all = theirs.reduce((sum, draft) => sum + whole(draft), 0);
    // The regular payment for the student it names.
    const regular = untouched && payment.plans.some(plan => near(left, plan.cents) && Math.abs(left - plan.cents) <= Math.abs(left - all));
    // What is left can be far from the open bills when the whole payment was a little off, so the whole is compared too.
    const fits = (cents: number) => near(left, cents) || near(payment.cents, payment.cents - left + cents);
    const forAll = !regular && theirs.length > 0 && (theirs.length > 1 || !untouched) && (fits(theirs.reduce((sum, { line }) => sum + line.tuitionCents, 0)) || fits(all));
    // One child's month can be paid already, and then the rest of the family does not add up to the payment.
    const own = [...new Map(payment.plans.map(plan => [plan.id, plan.cents])).values()].reduce((sum, cents) => sum + cents, 0);
    const more = !untouched ? left : own && !regular ? left - own : 0;
    for (const draft of family) {
      // A plan made here can have another price than the one GymDesk still collects for that child, so what is asked about is what the paid ones are.
      const asked = known(draft, payment) ? forAll || more * 10 >= whole(draft) * 9 : !forAll && (more * 10 >= whole(draft) * 9 || (more * 10 >= draft.line.tuitionCents && payment.cents * 2 >= own * 3));
      if (asked && (forAll || draft.row.gymdeskMemberId !== payment.gymdeskMemberId)) hold(draft, payment);
    }
  }
  // One for several plans, also when only one of them has a bill open now.
  for (const payment of pending) for (const draft of sharedBills(payment, drafts, plans)) {
    if (mayAnyDay(draft, payment) && pendingLeft(payment, [draft.row.id]) > 0) hold(draft, payment);
  }
  for (const [draft, payments] of found) {
    const { line, row, item } = draft;
    const rows = [...payments].sort((a, b) => daysOff(a.on, line) - daysOff(b.on, line) || a.ref.localeCompare(b.ref));
    line.gymdeskShows = { status: rows[0].status, cents: rows[0].cents, on: rows[0].on, rows: rows.map(({ ref, status, cents, on }) => ({ ref, status, cents, on })) };
    line.openPayments = [...rows.map((payment): OpenPayment => ({ source: 'gymdesk', ref: payment.ref, cents: pendingLeft(payment, [row.id]), on: payment.on, status: payment.status })), ...line.openPayments];
    if (NEVER_CHARGED.has(held.get(draft)) || NEVER_CHARGED.has(item?.reason)) continue;
    line.besides = held.get(draft) ?? (item?.reason === 'gymdesk_gave_up' ? item.reason : null);
    held.set(draft, 'gymdesk_pending');
  }
}

const openPayment = (payment: Payment): OpenPayment => ({ source: payment.source, ref: payment.ref, cents: payment.left, on: payment.on });
const forFamily = (payment: Payment) => !payment.membershipId && !payment.memberId;
const isNamed = (payment: Payment, row: ScheduleRow) => (payment.membershipId
  ? payment.membershipId === row.membershipId
  : !!payment.memberId && row.memberIds.includes(payment.memberId));

/**
 * Cash, checks, and card tuition taken at the register. What it took for one bill pays that bill
 * and no other (takeTied). An ordinary sale for one student pays only that student's bills, and a
 * sale for the family has to cover everything the family has due at that school. Anything less,
 * or a payment that could be for another month, holds those bills for a person. What a bill has
 * and what it still needs is in one place, draft.part, whichever of these found it. Returns the
 * held bills and why. `ahead`: this plan looks at a later day, and the bills it closes are closed by then.
 */
function matchLedger(drafts: Draft[], payments: { gymdesk: Payment[]; ledger: Payment[] }, lots: TuitionLot[], ahead = false, by: ByPayer | null = null): Map<Draft, PlanReason> {
  const held = new Map<Draft, PlanReason>();
  const answered = takeTied(drafts, payments, lots);
  const groups = new Map<string, Draft[]>();
  for (const draft of drafts) {
    const key = `${draft.row.familyId}:${draft.row.merchantId}`;
    if (draft.open && draft.row.familyId) groups.set(key, [...(groups.get(key) || []), draft]);
  }
  /** One payer's money, and a bill or share that is the other payer's. */
  const notTheirs = (payment: Payment, draft: Draft) => !!by?.named(payment) && (!!by.shared(draft) || ![payment.payerId, null].includes(by.payer(draft)));
  for (const family of groups.values()) {
    const { familyId, merchantId } = family[0].row;
    const paid = payments.ledger.filter(payment => payment.familyId === familyId && payment.left > 0 && !answered.has(payment));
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

    const oldest = new Map<string, Draft>();
    for (const draft of [...family].sort((a, b) => b.line.dueOn.localeCompare(a.line.dueOn))) if (draft.open && owedOn(draft) > 0) oldest.set(draft.row.id, draft);
    for (const draft of family) {
      if (!draft.open || !(owedOn(draft) > 0)) continue;
      const timely = (payment: Payment) => payment.left > 0 && !notTheirs(payment, draft) && isFor(payment, draft, payments.gymdesk) !== 'no';
      const nobodyAsked = (payment: Payment, bill: Draft) => oldest.get(bill.row.id) === bill && !notTheirs(payment, bill) && payment.left * 10 >= owedOn(bill) && isOpenQuestion(payment, bill, payments.ledger, ahead ? drafts.filter(other => other.row.id === bill.row.id && other.line.action === 'settle').map(other => other.line.dueOn) : []);
      // One check for everybody, rung up under one child.
      const shared = here.filter(payment => !forFamily(payment) && !isNamed(payment, draft.row) && coversMore(payment)
        && payment.left * 10 >= owedOn(draft) && timely(payment));
      // Rung up at a school where nobody it could be for is billed.
      const elsewhere = paid.filter(payment => !here.includes(payment) && !payment.prices.length && (forFamily(payment) || isNamed(payment, draft.row))
        && ((near(payment.left, owedOn(draft)) && timely(payment)) || nobodyAsked(payment, draft)));
      if (!held.has(draft) && !draft.part && (shared.length || elsewhere.length)) held.set(draft, shared.length ? 'paid_ahead' : 'other_school_payment');
      const mine = here.filter(payment => payment.left > 0 && (forFamily(payment) || isNamed(payment, draft.row)) && !draft.part?.kept.includes(payment));
      // A hold or a new day can put the bill far behind a payment that was made for it.
      if (!held.has(draft) && draft.part?.why !== 'payment_disputed' && mine.some(payment => nobodyAsked(payment, draft))) held.set(draft, 'paid_ahead');
      if (!held.has(draft)) continue;
      const own = mine.filter(payment => !notTheirs(payment, draft) && (held.get(draft) === 'paid_ahead' || timely(payment)));
      draft.line.openPayments = [...own, ...shared, ...elsewhere].map(openPayment);
    }
  }
  for (const draft of drafts) if (draft.open && draft.part) {
    // Nobody said whose share it pays, so a person does. Until then it stays beside the whole bill.
    if (by?.shared(draft)) {
      if (!held.has(draft)) held.set(draft, draft.part.why);
      draft.line.openPayments = [...draft.part.kept.map(openPayment), ...draft.line.openPayments];
    } else keepPart(draft, draft.part, held, lots);
  }
  return held;
}

/** The register has part of this bill. That much is off it, a person takes the rest, and no credit is used on it yet. */
function keepPart(draft: Draft, part: Part, held: Map<Draft, PlanReason>, lots: TuitionLot[]): void {
  const { line, item } = draft;
  // A payment that may be for the rest is looked at first.
  if (!held.has(draft)) held.set(draft, part.why);
  line.deskPaidCents = part.kept.reduce((sum, payment) => sum + payment.left, 0);
  line.countedSales = part.kept.filter(payment => !payment.tiedTo).map(payment => ({ ref: payment.ref, cents: payment.left, whole: payment.left === payment.cents }));
  // An older bill keeps its amount, and has the payments beside it.
  if (item) line.openPayments = [...part.kept.map(openPayment), ...line.openPayments];
  else {
    if (line.creditCents) freeCredit(line, lots, line.creditCents);
    line.settledWith = part.kept.map(payment => ({ source: payment.source, ref: payment.ref, cents: payment.left }));
    line.tuitionCents = part.owedCents;
    line.totalCents = part.owedCents;
  }
  for (const payment of part.kept) payment.left = 0;
}

/**
 * Payments the register took for one bill pay that bill, and nothing else. The desk only takes
 * the whole price, or all that is left of it, so the bill stays paid when the price changes
 * afterwards, or when part of it is given back on purpose. What the bank took back is owed again.
 * Answers the payments that are spoken for.
 */
function takeTied(drafts: Draft[], payments: { gymdesk: Payment[]; ledger: Payment[] }, lots: TuitionLot[]): Set<Payment> {
  const answered = new Set<Payment>();
  for (const draft of [...drafts].sort((a, b) => a.line.dueOn.localeCompare(b.line.dueOn))) {
    const { line, row, item } = draft;
    // A credit may cover the whole bill. A payment taken for it comes first, and the credit stays.
    if (!draft.open || !row.membershipId || !(line.tuitionCents > 0 || (!item && line.creditCents > 0))) continue;
    const mine = payments.ledger.filter(payment => payment.tiedTo === row.membershipId && payment.periodOn === line.dueOn);
    if (!mine.length) continue;
    for (const payment of mine) answered.add(payment);
    const kept = mine.filter(payment => payment.left > 0);
    const have = kept.reduce((sum, payment) => sum + worth(payment), 0);
    // Of an older bill only what is still owed is on it, and what its settled part used is already off `left`.
    const price = line.tuitionCents + (item ? 0 : line.creditCents);
    // Of one that costs today's price again, the payments since say what is left, like for a bill that was never closed.
    const again = !!item?.back && !item.back.keptCents && !item.back.favorCents && !item.back.fixed;
    const owed = !item ? tiedOwed(mine, price) : again ? tiedOwed(mine, price) ?? price : Math.max(0, price - have);
    if (kept.length && owed === 0) {
      spend([draft], kept, lots, true);
      continue;
    }
    const back = mine.filter(payment => payment.money!.backCents > 0);
    if (!owed || (!back.length && !have)) continue;
    draft.tied = true;
    draft.part = { kept, owedCents: owed, why: back.some(payment => payment.money!.disputed) ? 'payment_disputed' : back.length ? 'payment_returned' : 'partial_payment' };
  }
  return answered;
}

/** When the register took it. */
const paidAt = (payment: Payment): number => Math.min(...payment.money!.moves.filter(move => move.type === 'payment').map(move => move.at));

/** What a payment counts for, when nothing else has used it: part of it given back on purpose is not asked for again. */
const worth = (payment: Payment): number => (payment.money && payment.left > 0 && payment.left === payment.cents ? Math.max(payment.left, payment.money.paidCents - payment.money.backCents) : payment.left);

/**
 * What is still owed on a bill the register took money for. Null when nobody has paid it, or all
 * of it was given back on purpose: then it is a month like any other, at today's price. This goes
 * through the payments the way they happened, so it answers the same as billing-items.ts does for
 * a bill that is closed already. What the bank took is owed, and a later desk payment pays that off.
 * Part of a refund owes nothing. A payment given back whole is as if it was never made, so what
 * the others leave of the price is owed. owedAgain says what that is at today's price.
 */
function tiedOwed(payments: Payment[], price: number): number | null {
  const moves = inOrder(payments.flatMap(payment => payment.money!.moves.map(move => ({ ...move, payment }))));
  const state = new Map(payments.map(payment => [payment, { paid: 0, back: 0, left: 0, favor: 0 }]));
  const all = (of: 'left' | 'favor') => [...state.values()].reduce((sum, row) => sum + Math.max(0, row[of]), 0);
  let owed: number | null = null;
  for (const { type, cents, payment } of moves) {
    const mine = state.get(payment)!;
    if (type === 'payment') {
      // The desk takes all that is left. When nothing was here that was the price of that day, whatever it had been before.
      owed = owed === null || !all('left') ? 0 : Math.max(0, owed - cents);
      mine.paid += cents;
      mine.left += cents;
      continue;
    }
    mine.left -= cents;
    if (type === 'return' || type === 'chargeback') {
      mine.back += cents;
      owed = (owed || 0) + cents;
    } else if (mine.left > 0) mine.favor += cents;
    else {
      mine.favor = 0;
      const others = [...state.values()].filter(row => row !== mine && row.left > 0);
      // Staff gave back the last of it: nobody paid this month, and no part of it was a favor.
      if (!others.length) for (const row of state.values()) row.favor = 0;
      owed = others.length ? Math.max((owed || 0) + mine.paid - mine.back, price - others.reduce((sum, row) => sum + row.paid - row.back, 0)) : null;
    }
  }
  return owed === null ? null : owedAgain(owed, { keptCents: all('left'), favorCents: all('favor'), fixed: false }, price);
}

/** These sales pay part of the bill, on top of what it has. */
function addPart(draft: Draft, sales: Payment[]): void {
  const { line, item, part } = draft;
  const have = sales.reduce((sum, payment) => sum + payment.left, 0);
  // They paid the price without the credit, so that stays for another payment.
  const need = part ? part.owedCents : line.tuitionCents + (item ? 0 : line.creditCents);
  draft.part = { kept: [...(part?.kept || []), ...sales], owedCents: need - have, why: part?.why || 'partial_payment' };
}

/**
 * Bills only the desk can take. Nothing is charged from here, so the oldest one is paid first and
 * only the one a payment falls short of, or may be for, waits for somebody to look.
 */
function coverAtDesk(bills: Draft[], pool: Payment[], gymdesk: Payment[], held: Map<Draft, PlanReason>, lots: TuitionLot[]): void {
  for (const draft of [...bills].sort((a, b) => a.line.dueOn.localeCompare(b.line.dueOn))) {
    const need = owedOn(draft);
    // Whether a disputed month is paid is not known yet. A person says what a new payment is for.
    if (!(need > 0) || draft.part?.why === 'payment_disputed') continue;
    const left = pool.filter(payment => payment.left > 0);
    const clear = left.filter(payment => isFor(payment, draft, gymdesk) === 'yes');
    if (clear.length && clear.reduce((sum, payment) => sum + worth(payment), 0) >= need) { spend([draft], clear, lots, true); continue; }
    if (clear.length) { addPart(draft, clear); return; }
    const maybe = left.filter(payment => isFor(payment, draft, gymdesk) === 'maybe');
    if (maybe.length) { held.set(draft, unsureWhy(maybe)); return; }
    // The register's own payments say which months are paid, so nothing else is guessed for one it has part of.
    if (!draft.part && left.some(payment => !payment.periodOn && payment.left * 10 >= need && (payment.left < payment.cents || payment.left * 2 >= need * 3))) { held.set(draft, 'paid_ahead'); return; }
  }
}

/** Settle these bills together when the payments cover them all. Otherwise hold them, if the payments could be for them. */
function cover(bills: Draft[], pool: Payment[], gymdesk: Payment[], held: Map<Draft, PlanReason>, lots: TuitionLot[]): void {
  if (!bills.length || !pool.length) return;
  if (bills.every(draft => draft.line.deskOnly)) { coverAtDesk(bills, pool, gymdesk, held, lots); return; }
  // A payment that can only be for one of these bills, and covers it, settles that one.
  if (bills.length > 1) {
    for (const draft of [...bills].sort((a, b) => a.line.dueOn.localeCompare(b.line.dueOn))) {
      const only = pool.filter(payment => payment.left > 0 && bills.every(other => isFor(payment, other, gymdesk) === (other === draft ? 'yes' : 'no')));
      const paid = only.reduce((sum, payment) => sum + payment.left, 0);
      if (!paid || !(owedOn(draft) > 0)) continue;
      if (paid >= owedOn(draft)) {
        spend([draft], only, lots);
        if (draft.open) continue;
      } else {
        // Part of this one and of no other. The rest of it is asked for, and the other bills go on without it.
        if (pool.some(payment => payment.left > 0 && !only.includes(payment) && isFor(payment, draft, gymdesk) !== 'no')) continue;
        if (!draft.item) draft.tied = true;
        addPart(draft, only);
        pool = pool.filter(payment => !only.includes(payment));
      }
      cover(bills.filter(other => other !== draft), pool.filter(payment => payment.left > 0), gymdesk, held, lots);
      return;
    }
  }
  const need = bills.reduce((sum, draft) => sum + owedOn(draft), 0);
  const clear: Payment[] = [];
  let unclear: PlanReason | null = null;
  /** The bills such a payment may be for. The others do not wait for the answer. */
  const asked = new Set<Draft>();
  for (const payment of pool) {
    const answers = bills.map(draft => isFor(payment, draft, gymdesk));
    if (answers.every(answer => answer === 'yes')) clear.push(payment);
    else if (answers.some(answer => answer !== 'no')) {
      unclear = unclear === 'payment_month_unclear' ? unclear : unsureWhy([payment]);
      bills.forEach((draft, index) => { if (answers[index] !== 'no') asked.add(draft); });
    }
    // Part of it paid an earlier bill, or it was too big for one: they may have paid ahead.
    // A few dollars left over from a rounded payment is not a payment ahead.
    else if (paidAhead(payment, need)) unclear = unclear || 'paid_ahead';
  }
  const have = clear.reduce((sum, payment) => sum + payment.left, 0);
  if (have > 0 && have >= need) {
    spend(bills, clear, lots);
    return;
  }
  // Part of the only bill it can be for. That much is paid, so only the rest is asked for, or charged when somebody says so.
  if (have > 0 && !unclear && bills.length === 1) {
    if (!bills[0].item) bills[0].tied = true;
    addPart(bills[0], clear);
    return;
  }
  // One child pays cash and another is on autopay: exactly the cash child's amount came in.
  const inPerson = bills.filter(draft => !draft.item && paysInPerson(draft.row));
  const cashNeed = inPerson.reduce((sum, draft) => sum + owedOn(draft), 0);
  const cashPrice = cashNeed + inPerson.reduce((sum, draft) => sum + (draft.part ? 0 : draft.line.creditCents), 0);
  if (!unclear && have > 0 && inPerson.length && (have === cashNeed || have === cashPrice)) {
    spend(inPerson, clear, lots);
    return;
  }
  const reason = have > 0 ? 'partial_payment' : unclear;
  const waits = reason === 'payment_month_unclear' && asked.size ? bills.filter(draft => asked.has(draft)) : bills;
  if (reason) for (const draft of waits) if (owedOn(draft) > 0 && !draft.part) held.set(draft, reason);
}

/**
 * An ordinary payment that paid nothing yet, and that nobody was asked about. Whatever the desk took
 * from the profile, a card was charged for, or a person answered since, somebody saw this one first.
 * One saved while the card was being charged was not seen.
 * For a membership from GymDesk only what came in after the last bill closed here can be told.
 */
function isOpenQuestion(payment: Payment, { row, line }: Draft, ledger: Payment[], closing: string[] = []): boolean {
  if (payment.tiedTo || payment.periodOn || (row.answeredOn && payment.on < row.answeredOn)) return false;
  const closed = [...row.closedOn, ...closing].filter(day => day < line.dueOn).sort().pop();
  if (row.source === 'crm' ? !!row.startedOn && payment.on < addDays(row.startedOn, -21) : !closed || payment.on < closed) return false;
  return ledger.every(other => other.tiedTo !== row.membershipId || (other.lookedAt ?? paidAt(other)) < paidAt(payment));
}

/**
 * Is this register payment for this bill? 'maybe' when it could be for the month before, or paid well ahead.
 * Never 'yes' for one staff recorded as paid once: it was not for one month, and it may be a fee that was
 * filed as tuition. So it closes no bill by itself, and a person says what it pays.
 */
function isFor(payment: Payment, draft: Draft, gymdesk: Payment[]): 'yes' | 'maybe' | 'no' {
  const answer = isForByDay(payment, draft, gymdesk);
  return answer === 'yes' && payment.paidOnce && !payment.periodOn ? 'maybe' : answer;
}

/** Why a bill waits for payments that may be for it. One that was paid once is not a question of which month. */
const unsureWhy = (payments: Payment[]): PlanReason => (payments.length > 0 && payments.every(payment => payment.paidOnce) ? 'paid_ahead' : 'payment_month_unclear');

function isForByDay(payment: Payment, draft: Draft, gymdesk: Payment[]): 'yes' | 'maybe' | 'no' {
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

/**
 * Close these bills with these payments, together with what the register already has for each. No more
 * than the bill costs is used. `favors`: part of a payment that was given back on purpose counts for
 * what the payments leave open, and is written down like one that is given back after the bill is
 * closed. So the rest of that payment going back later is answered the same either way.
 */
function spend(family: Draft[], payments: Payment[], lots: TuitionLot[], favors = false): void {
  const favor = new Map(favors ? payments.map(payment => [payment, worth(payment) - payment.left]) : []);
  const bills = [...family].sort((a, b) => a.line.dueOn.localeCompare(b.line.dueOn)).map(draft => ({ draft, parts: [] as SettledPart[] }));
  const pay = ({ parts }: { parts: SettledPart[] }, cents: number, from = payments): number => {
    let need = cents;
    for (const payment of from) {
      const take = Math.min(need, payment.left);
      if (take <= 0) continue;
      const same = parts.find(part => part.ref === payment.ref);
      if (same) same.cents += take;
      else parts.push({ source: 'ledger', ref: payment.ref, cents: take });
      payment.left -= take;
      need -= take;
    }
    for (const part of parts) {
      const [payment, more] = [...favor].find(([one]) => one.ref === part.ref) || [];
      if (!payment || from !== payments || need <= 0) continue;
      const take = Math.min(need, more!);
      part.cents += take;
      favor.set(payment, more! - take);
      need -= take;
    }
    return cents - need;
  };
  for (const bill of bills) {
    const { line, part } = bill.draft;
    if (part) pay(bill, Infinity, part.kept);
    pay(bill, part ? part.owedCents : line.tuitionCents);
  }
  // They paid the price without the credit: the credit stays for another payment.
  for (const bill of bills) {
    const { line, part } = bill.draft;
    if (line.creditCents) freeCredit(line, lots, part && !bill.draft.item ? line.creditCents : pay(bill, line.creditCents));
  }
  for (const { draft, parts } of bills) {
    if (!parts.length) continue;
    settle(draft.line, 'crm_payment', parts);
    draft.open = false;
  }
}
