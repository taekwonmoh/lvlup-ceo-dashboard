/**
 * Registration gate. A paying member whose family is past due, or who has no
 * usable saved payment method at that school's merchant, cannot be booked into
 * a class or an event. Visitors, leads, and free trials are not blocked.
 * A membership marked manual_payment skips the card rule and is still blocked
 * when past due.
 *
 * A membership can carry card_not_required_until (migration 308): through that
 * day, a student on that membership books at that membership's school with no
 * card saved. The day after, the card rule is back by itself. It is read here
 * and nowhere else: billing, charges, reminders, and past due do not know it.
 *
 * Past due means an unpaid draft or invoice whose due date is before today and
 * whose one retry (3 days after the decline, or the ledger retry date) has
 * passed with no successful payment.
 *
 * This module does not charge, does not call a gateway, and does not log
 * amounts or member contact details.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { merchantAccountKey } from './billing.ts';
import { schoolsCharging } from './billing-next-run.ts';
import { loadSchoolBookingSettings } from './booking-settings.ts';
import type { ChargeEnv } from './charge-gate.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { canSeeStatements } from './family-scope.ts';
import { newestTriedSql } from './gymdesk-loaded.ts';
import { isGoNinjaAccount, LVLUP_ACCOUNTS } from './goninja-card.ts';
import { payerOf } from './payer-scope.ts';
import { cardIsExpired } from './payment-link.ts';
import { importedPriceSql } from './payments-ledger.ts';
import type { Sql } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { lineFindings } from './sensitive-scan.ts';

export const REGISTRATION_RETRY_DAYS = 3;

export type RegistrationReason = 'past_due' | 'no_payment_method';

export type RegistrationEligibility = {
  allowed: boolean;
  reasons: RegistrationReason[];
  amountDue: number;
  exempt: 'missing' | 'visitor' | 'trial' | null;
  locationId: string | null;
  manualPayment: boolean;
  /** Set only when a missing card was let through by the membership's free period: its last day. */
  cardNotRequiredUntil?: string;
  /** Where the student trains, and the school of each bill counted in amountDue. An empty name is a bill with no school on it. */
  homeSchool?: string;
  dueSchools?: string[];
  /** For staff, where two payers share the family: whose share is unpaid. */
  unpaidPayers?: string[];
};

/** What says whether the morning run charges cards. */
export type RegistrationBillingEnv = ChargeEnv;

/**
 * A school's card-on-file and past-due rules for a class booking. Events keep their own.
 *
 * A saved card is needed only at a school that asks for one, and only once this CRM takes
 * that school's tuition itself: daily billing on, out of its dry run, and past the school's
 * start date. Until then GymDesk still charges those families, so most have no card here and
 * must not be turned away.
 */
export async function classBookingRules(
  db: Sql,
  env: RegistrationBillingEnv | null | undefined,
  locationId: string,
  known?: { requireCardOnFile: boolean; disableOverdueBookings: boolean },
): Promise<{ requirePaymentMethod: boolean; blockPastDue: boolean }> {
  const settings = known || await loadSchoolBookingSettings(db, locationId);
  return {
    requirePaymentMethod: settings.requireCardOnFile && (await schoolsCharging(db, env || {}, new Date()))(locationId),
    blockPastDue: settings.disableOverdueBookings,
  };
}

/** The card half of classBookingRules, for an event that costs money. */
export async function cardRequiredToBook(db: Sql, env: RegistrationBillingEnv | null | undefined, locationId: string): Promise<boolean> {
  return (await classBookingRules(db, env, locationId)).requirePaymentMethod;
}

export type Obligation = {
  key: string;
  dueOn: string | null;
  amountCents: number;
  declinedOn: string | null;
  retryOn: string | null;
  needsStaff: boolean;
  automaticRetries: number;
  paid: boolean;
  locationId?: string | null;
  /** One payer's share of a split bill: whose it is. */
  payerId?: string | null;
  /** That payer can still agree to it until this day, and is charged the morning after. */
  agreeBy?: string | null;
};

type MembershipFact = {
  status: string;
  manualPayment: boolean;
  locationId: string;
  linked: boolean;
  /** Last day (America/Chicago) this membership books with no card saved. */
  cardNotRequiredUntil?: string | null;
};

type ProfileFact = {
  merchantLocationId: string;
  methodType: string | null;
  expMonth: number | null;
  expYear: number | null;
  linkStatus: string | null;
  owned: boolean;
  linkSchoolId: string | null;
  linkMerchantId: string | null;
};

const BILLABLE = new Set(['active', 'hold', 'pending_cancel', 'past_due', 'trial']);

/** The CRM's date once the CRM has moved it. GymDesk's own date stops changing after that. */
const DUE = `(case when s.crm_date_owned and s.crm_next_bill_on is null then null
              when s.crm_date_owned then s.crm_next_bill_on
              else coalesce(s.gymdesk_next_bill_on, s.crm_next_bill_on) end)`;

/** Tuition this family paid here for that day or later: the daily run, a card, cash, or a check. */
const paidHere = (day: string) => `exists (
          select 1 from manual_payments mp
          where mp.family_id = m.family_id and mp.entry_type = 'payment' and mp.status = 'paid'
            and mp.kind in ('tuition', 'gn_classes', 'gn_after_school')
            and coalesce(mp.period_on, mp.paid_on) >= ${day}
            and mp.amount_cents + coalesce((select sum(r.amount_cents) from manual_payments r where r.refund_of = mp.payment_ref and r.kind = mp.kind), 0) > 0
        )`;

const FACTS_SQL = `
/* registration-eligibility */
select
  m.id::text as member_id,
  m.family_id::text as family_id,
  m.location_id,
  m.status::text as member_status,
  (select c.goninja_uses_lvlup_card from recurring_billing_config c where c.id = 1) as goninja_uses_lvlup_card,
  coalesce((
    select json_agg(json_build_object(
      'status', ms.status::text,
      'manualPayment', coalesce(ms.manual_payment, false),
      'locationId', ms.location_id,
      -- Read through the row as JSON, so a database that has not run migration 308 answers null and the query still runs.
      'cardNotRequiredUntil', to_jsonb(ms)->>'card_not_required_until',
      'linked', exists (
        select 1 from membership_members mm
        where mm.membership_id = ms.id and mm.member_id = m.id
      )
    ))
    from memberships ms
    where ms.family_id = m.family_id
  ), '[]'::json) as memberships,
  coalesce((
    select json_agg(json_build_object(
      'merchantLocationId', pp.location_id,
      'methodType', pp.method_type,
      'expMonth', pp.exp_month,
      'expYear', pp.exp_year,
      'linkStatus', pp.link_status,
      'owned', pp.family_id = m.family_id,
      'linkSchoolId', ppl.location_id,
      'linkMerchantId', ppl.merchant_location_id
    ))
    from payment_profiles pp
    left join payment_profile_links ppl
      on ppl.profile_id = pp.id
     and ppl.family_id = m.family_id
     and ppl.merchant_location_id = pp.location_id
    where pp.link_status = 'confirmed'
      and (pp.family_id = m.family_id or ppl.id is not null)
  ), '[]'::json) as profiles,
  -- One payer's own methods. They have no family, so the list above does not find them.
  coalesce((
    select json_agg(json_build_object(
      'merchantLocationId', pp.location_id, 'methodType', pp.method_type, 'expMonth', pp.exp_month, 'expYear', pp.exp_year,
      'linkStatus', pp.link_status, 'owned', true
    ))
    from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id
    where o.family_id = m.family_id and pp.link_status = 'confirmed' and pp.family_id is null
  ), '[]'::json) as own_profiles,
  coalesce((
    select json_agg(item) from (
      select json_build_object(
        'locationId', l.location_id,
        'key', 'ledger:' || l.membership_id::text || ':' || to_char(l.period_on, 'YYYY-MM-DD'),
        'dueOn', to_char(l.period_on, 'YYYY-MM-DD'),
        'amountCents', l.amount_cents,
        'declinedOn', to_char(l.period_on, 'YYYY-MM-DD'),
        'retryOn', to_char(l.retry_on, 'YYYY-MM-DD'),
        'needsStaff', l.needs_staff,
        'automaticRetries', l.automatic_retries,
        -- Paid at the desk since. The next billing run closes the bill itself.
        'paid', ${paidHere("l.period_on and mp.source is distinct from 'recurring'")}
      ) as item
      from billing_charge_ledger l
      join memberships ms on ms.id = l.membership_id
      where ms.family_id = m.family_id
        and l.status = 'failed'
        -- A split bill is its shares, below. Half of it paid here does not close the other half.
        and not exists (select 1 from recurring_billing_items x where x.membership_id = l.membership_id and x.bill_date = l.period_on and x.status = 'split')
      union all
      select json_build_object(
        'key', 'share:' || x.id::text,
        'dueOn', to_char(it.bill_date, 'YYYY-MM-DD'),
        'amountCents', x.amount_cents - x.paid_cents,
        'declinedOn', to_char(it.bill_date, 'YYYY-MM-DD'),
        'retryOn', to_char(x.retry_on, 'YYYY-MM-DD'),
        'needsStaff', x.needs_staff,
        'automaticRetries', 0,
        'paid', false,
        'payerId', x.guardian_id,
        'agreeBy', case when x.status = 'due' and x.attempt_count = 0 and (x.reason is null or x.reason in ('share_no_method', 'share_not_agreed'))
          then (select to_char(ps.charge_by, 'YYYY-MM-DD') from payment_splits ps where ps.id = x.split_id and ps.ends_on is null and it.bill_date <= ps.charge_by) end
      )
      from recurring_billing_shares x
      join recurring_billing_items it on it.id = x.item_id
      join memberships ms on ms.id = it.membership_id
      where ms.family_id = m.family_id and it.status = 'split' and x.status not in ('paid', 'waived')
      union all
      select json_build_object(
        'locationId', i.location_id,
        'key', 'invoice:' || i.id::text,
        'dueOn', to_char(i.period_start, 'YYYY-MM-DD'),
        'amountCents', i.total_cents,
        'declinedOn', to_char((
          select min(c.created_at)::date from charges c
          where c.invoice_id = i.id and c.status = 'declined'
        ), 'YYYY-MM-DD'),
        'retryOn', (
          select to_char(min(d.next_retry_on), 'YYYY-MM-DD')
          from billing_dunning d
          where d.resolved_at is null
            and i.membership_id is not null
            and d.membership_id = i.membership_id::text
            and d.invoice_number = i.id::text
        ),
        'needsStaff', false,
        'automaticRetries', 0,
        'paid', exists (
          select 1 from charges c where c.invoice_id = i.id and c.status = 'approved'
        )
      )
      from invoices i
      where i.family_id = m.family_id
        and i.shadow = false
        and i.status in ('draft', 'open')
        and i.period_start is not null
        and i.total_cents > 0
      union all
      select json_build_object(
        'locationId', s.location_id,
        'key', 'schedule:' || s.id::text,
        'dueOn', to_char(${DUE}, 'YYYY-MM-DD'),
        'amountCents', s.amount_cents,
        'declinedOn', to_char(${DUE}, 'YYYY-MM-DD'),
        'retryOn', null,
        'needsStaff', false,
        'automaticRetries', 0,
        'paid', (
          s.paid_through_on is not null
          and s.paid_through_on >= ${DUE}
        ) or exists (
          select 1 from imported_payments ip
          where lower(ip.status) in ('paid', 'settled', 'approved', 'captured', 'success', 'succeeded', 'charged')
            and ip.paid_on >= ${DUE}
            and (
              (s.membership_id is not null and ip.member_id in (
                select mm.member_id from membership_members mm where mm.membership_id = s.membership_id
              ))
              or (ip.gymdesk_member_id = s.gymdesk_member_id and ip.location_id = s.location_id)
            )
        ) or ${paidHere(`${DUE} - 10`)} or (
          -- GymDesk still moves this date, and no payment it tried later than that is loaded, so nobody knows.
          not s.crm_date_owned
          and coalesce(${newestTriedSql('s.location_id', `'infinity'::date`)}, '-infinity'::date) < ${DUE} + ${REGISTRATION_RETRY_DAYS}
        )
      )
      from imported_billing_schedules s
      where s.schedule_status = 'active'
        and ${DUE} is not null
        and not exists (select 1 from recurring_billing_items x where x.schedule_id = s.id and x.bill_date = ${DUE} and x.status = 'split')
        and (
          s.membership_id in (select id from memberships where family_id = m.family_id)
          or (
            s.gymdesk_member_id is not null
            and exists (
              select 1 from memberships ms
              where ms.family_id = m.family_id
                and ms.gymdesk_member_id = s.gymdesk_member_id
                and ms.location_id = s.location_id
            )
          )
        )
      union all
      select json_build_object(
        'locationId', dl.location_id,
        'key', 'due:' || dl.membership_id::text || ':' || to_char(dl.billing_on, 'YYYY-MM-DD'),
        'dueOn', to_char(dl.billing_on, 'YYYY-MM-DD'),
        'amountCents', dl.total_cents,
        'declinedOn', case when dl.retry then null else to_char(dl.billing_on, 'YYYY-MM-DD') end,
        'retryOn', case when dl.retry then to_char(dl.billing_on, 'YYYY-MM-DD') else null end,
        'needsStaff', false,
        'automaticRetries', case when dl.retry then 1 else 0 end,
        'paid', exists (
          select 1 from billing_charge_ledger l
          where l.membership_id = dl.membership_id
            and l.period_on = dl.billing_on
            and l.status in ('charged', 'settled', 'waived')
        )
      )
      from due_billing_lines dl
      where dl.family_id = m.family_id
        and dl.disposition = 'draft'
        and dl.total_cents > 0
        and dl.membership_id is not null
      union all
      select json_build_object(
        'locationId', p.location_id,
        'key', 'payment:' || p.id::text,
        'dueOn', to_char(coalesce(p.scheduled_on, p.paid_on), 'YYYY-MM-DD'),
        'amountCents', greatest(${importedPriceSql('p')}, 0),
        'declinedOn', to_char(coalesce(p.scheduled_on, p.paid_on), 'YYYY-MM-DD'),
        'retryOn', null,
        'needsStaff', false,
        'automaticRetries', 0,
        'paid', exists (
          select 1 from imported_payments ok
          where lower(ok.status) in ('paid', 'settled', 'approved', 'captured', 'success', 'succeeded', 'charged')
            and ok.paid_on >= coalesce(p.scheduled_on, p.paid_on)
            and ${importedPriceSql('ok')} >= ${importedPriceSql('p')}
            and ok.id <> p.id
            and (
              (p.member_id is not null and ok.member_id = p.member_id)
              or (p.gymdesk_member_id is not null and ok.gymdesk_member_id = p.gymdesk_member_id and ok.location_id = p.location_id)
            )
        ) or ${paidHere('coalesce(p.scheduled_on, p.paid_on)')}
      )
      from imported_payments p
      where lower(p.status) in ('declined', 'failed', 'unpaid', 'past_due', 'pastdue')
        and (
          p.member_id in (select id from members where family_id = m.family_id)
          or (
            p.gymdesk_member_id is not null
            and exists (
              select 1 from memberships ms
              where ms.family_id = m.family_id
                and ms.gymdesk_member_id = p.gymdesk_member_id
                and ms.location_id = p.location_id
            )
          )
        )
      union all
      select json_build_object(
        'locationId', b.location_id,
        'key', 'balance:' || b.id::text,
        'dueOn', to_char(coalesce(b.as_of, date '2000-01-01'), 'YYYY-MM-DD'),
        'amountCents', b.owed_cents,
        'declinedOn', to_char(coalesce(b.as_of, date '2000-01-01'), 'YYYY-MM-DD'),
        'retryOn', null,
        'needsStaff', false,
        'automaticRetries', 0,
        'paid', false
      )
      from imported_account_balances b
      where b.family_id = m.family_id
        and b.owed_cents > 0
    ) obligations
  ), '[]'::json) as obligations
from members m
where m.id = $1::uuid
`;

export function addCalendarDays(iso: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return iso;
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** The one retry has passed and the obligation is still unpaid. */
export function obligationPastDue(ob: Obligation, asOf: string): boolean {
  if (ob.paid) return false;
  if (!ob.dueOn || ob.dueOn >= asOf) return false;
  if (ob.needsStaff) return true;
  if (ob.agreeBy && asOf <= addCalendarDays(ob.agreeBy, 1)) return false;
  if (ob.retryOn) return ob.retryOn < asOf;
  if (ob.automaticRetries >= 1) return true;
  const anchor = ob.declinedOn || ob.dueOn;
  return addCalendarDays(anchor, REGISTRATION_RETRY_DAYS) < asOf;
}

export function registrationBlockMessage(reasons: RegistrationReason[]): { code: RegistrationReason; message: string } {
  const past = reasons.includes('past_due');
  const card = reasons.includes('no_payment_method');
  if (past && card) {
    return {
      code: 'past_due',
      message: 'Your account has a past-due balance. Please update your payment method.',
    };
  }
  if (past) return { code: 'past_due', message: 'Your account has a past-due balance' };
  return { code: 'no_payment_method', message: 'Please update your payment method' };
}

export const HIDDEN_REASON_MESSAGE = 'Something on this account needs a look. Write a reason to book anyway.';
export const HIDDEN_BLOCK_MESSAGE = 'Something on this account needs a look before booking. Ask an owner.';

/**
 * The answer as this login may read it. A family's debt can sit at a school where the
 * login does not work or has no payments, whichever school the caller asked about, so the
 * amount shows only when every school behind it is one where they do. Otherwise the reason only says that
 * somebody who can see the account should look.
 */
export function eligibilityShown(actor: Actor | null, found: RegistrationEligibility): {
  allowed: boolean; reasons: Array<RegistrationReason | 'account_check'>; amountDue: number | null;
} {
  const sees = (school: string | null | undefined) => !actor || (canSeeStatements(actor, school) && canSeeLocation(actor, String(school || '')));
  const amount = sees(found.homeSchool) && sees(found.locationId) && (found.dueSchools || []).every(sees);
  const reasons = found.reasons.map(reason =>
    (reason === 'past_due' ? amount : sees(found.locationId)) ? reason : 'account_check' as const);
  return { allowed: found.allowed, reasons: [...new Set(reasons)], amountDue: amount ? found.amountDue : null };
}

/** Owner, school lead, and ops can book a blocked member. Front desk and coach cannot. */
export function canOverrideRegistrationBlock(actor: { role: string; platformRole?: string | null } | null): boolean {
  if (!actor) return false;
  if (actor.role !== 'admin' && actor.role !== 'staff') return false;
  const role = platformRoleOf(actor);
  return role === 'owner' || role === 'school_lead' || role === 'ops';
}

export function cleanOverrideReason(value: unknown): string | null {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (text.length < 8 || text.length > 500) return null;
  if (lineFindings(text).length) return null;
  return text;
}

function asList<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === 'string' && value) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed as T[] : [];
    } catch {
      return [];
    }
  }
  return [];
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function text(value: unknown): string | null {
  if (value == null) return null;
  const s = String(value);
  return s && s !== 'null' ? s : null;
}

function parseObligation(raw: Record<string, unknown>): Obligation {
  return {
    key: String(raw.key || ''),
    dueOn: text(raw.dueOn),
    amountCents: Math.max(0, num(raw.amountCents)),
    declinedOn: text(raw.declinedOn),
    retryOn: text(raw.retryOn),
    needsStaff: raw.needsStaff === true,
    automaticRetries: Math.max(0, num(raw.automaticRetries)),
    paid: raw.paid === true,
    locationId: text(raw.locationId),
    ...(raw.payerId ? { payerId: String(raw.payerId) } : {}),
    ...(raw.agreeBy ? { agreeBy: String(raw.agreeBy) } : {}),
  };
}

function relevantMemberships(rows: MembershipFact[], locationId: string): MembershipFact[] {
  const billable = rows.filter(row => BILLABLE.has(row.status));
  const linked = billable.filter(row => row.linked);
  if (linked.length) return linked;
  const atSchool = billable.filter(row => row.locationId === locationId);
  return atSchool.length ? atSchool : billable;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The last day of a free period that lets this student book at this school with no card, or null.
 *
 * Only this student's own memberships at this school count: linked to the student, billable, and
 * at the school being booked. Every one of them must need no card today (a free period that has
 * not ended, paid by hand, or a trial), and at least one must be a free period. So a second paying
 * membership at the same school still needs a card, and a date on a sibling's membership, on a
 * family membership the student is not on, or at another school does nothing here.
 */
export function cardFreeUntil(memberships: MembershipFact[], school: string, asOf: string): string | null {
  if (!school || !DAY.test(asOf)) return null;
  const mine = memberships.filter(row => BILLABLE.has(row.status) && row.linked && row.locationId === school);
  const free = (row: MembershipFact) => !!row.cardNotRequiredUntil && DAY.test(row.cardNotRequiredUntil) && asOf <= row.cardNotRequiredUntil;
  if (!mine.length || !mine.every(row => free(row) || row.manualPayment || row.status === 'trial')) return null;
  const days = mine.filter(free).map(row => row.cardNotRequiredUntil as string).sort();
  // The earliest one: the day the first of them starts needing a card.
  return days.length ? days[0] : null;
}

function exemptKind(memberStatus: string, memberships: MembershipFact[]): 'visitor' | 'trial' | null {
  if (memberStatus === 'trial') return 'trial';
  const billable = memberships.filter(row => BILLABLE.has(row.status));
  if (!billable.length) return 'visitor';
  if (billable.every(row => row.status === 'trial')) return 'trial';
  return null;
}

function profileUsable(profile: ProfileFact, merchant: string, school: string, asOf: string, lvlupToo = false): boolean {
  if (profile.linkStatus !== 'confirmed') return false;
  // Go Ninja can be paid from a method the family has at LVLUP, when the owner's rule is on (goninja-card.ts).
  const atLvlup = lvlupToo && isGoNinjaAccount(merchant) && LVLUP_ACCOUNTS.includes(profile.merchantLocationId);
  if (profile.merchantLocationId !== merchant && !atLvlup) return false;
  const linkedHere = (atLvlup || profile.linkSchoolId === school) && profile.linkMerchantId === profile.merchantLocationId;
  if (!profile.owned && !linkedHere) return false;
  if (profile.methodType === 'bank') return true;
  return !cardIsExpired(profile.expMonth, profile.expYear, asOf);
}

export function evaluateRegistrationEligibility(input: {
  memberStatus: string;
  locationId: string;
  memberships: MembershipFact[];
  profiles: ProfileFact[];
  obligations: Obligation[];
  asOf: string;
  /** When false, a missing card does not block. Default true keeps the live-billing rule. */
  requirePaymentMethod?: boolean;
  /** When false, a past-due balance is reported in amountDue but does not block. */
  blockPastDue?: boolean;
  goninjaUsesLvlupCard?: boolean;
}): RegistrationEligibility {
  const school = input.locationId;
  const exempt = exemptKind(input.memberStatus, input.memberships);
  if (exempt) {
    return { allowed: true, reasons: [], amountDue: 0, exempt, locationId: school || null, manualPayment: false };
  }
  const seen = new Set<string>();
  const dueSchools = new Set<string>();
  let amountDue = 0;
  for (const ob of input.obligations) {
    if (!obligationPastDue(ob, input.asOf)) continue;
    if (ob.key && seen.has(ob.key)) continue;
    if (ob.key) seen.add(ob.key);
    amountDue += ob.amountCents;
    dueSchools.add(ob.locationId || '');
  }
  const reasons: RegistrationReason[] = [];
  if (input.blockPastDue !== false && input.obligations.some(ob => obligationPastDue(ob, input.asOf))) {
    reasons.push('past_due');
  }
  const relevant = relevantMemberships(input.memberships, school);
  const manualPayment = relevant.length > 0 && relevant.every(row => row.manualPayment || row.status === 'trial');
  let merchant = '';
  try {
    if (school) merchant = merchantAccountKey(school);
  } catch {
    merchant = '';
  }
  const hasMethod = input.profiles.some(profile => profileUsable(profile, merchant, school, input.asOf, input.goninjaUsesLvlupCard));
  const noCard = input.requirePaymentMethod !== false && !manualPayment && !hasMethod;
  const freeUntil = noCard ? cardFreeUntil(input.memberships, school, input.asOf) : null;
  if (noCard && !freeUntil) reasons.push('no_payment_method');
  return {
    allowed: reasons.length === 0,
    reasons,
    amountDue,
    exempt: null,
    locationId: school || null,
    manualPayment,
    ...(freeUntil ? { cardNotRequiredUntil: freeUntil } : {}),
    dueSchools: [...dueSchools],
  };
}

export async function getRegistrationEligibility(
  db: Sql,
  memberId: string,
  opts: {
    locationId?: string | null; asOf?: string; requirePaymentMethod?: boolean; blockPastDue?: boolean;
    /** Who is booking. Where two payers share the family, a parent is stopped only by their own share, and nobody else but staff hears about money. */
    actor?: Actor | null;
  } = {},
): Promise<RegistrationEligibility> {
  const found = await db.query(FACTS_SQL, [memberId]);
  const row = found.rows[0] as Record<string, unknown> | undefined;
  if (!row) {
    return { allowed: true, reasons: [], amountDue: 0, exempt: 'missing', locationId: null, manualPayment: false };
  }
  const home = String(row.location_id || '');
  const school = String(opts.locationId || home || '');
  const memberships = asList<MembershipFact>(row.memberships).map(item => ({
    status: String(item.status || ''),
    manualPayment: item.manualPayment === true,
    locationId: String(item.locationId || ''),
    linked: item.linked === true,
    cardNotRequiredUntil: item.cardNotRequiredUntil ? String(item.cardNotRequiredUntil).slice(0, 10) : null,
  }));
  const profiles = [...asList<ProfileFact>(row.profiles), ...asList<ProfileFact>(row.own_profiles)].map(item => ({
    merchantLocationId: String(item.merchantLocationId || ''),
    methodType: item.methodType == null ? null : String(item.methodType),
    expMonth: item.expMonth == null ? null : num(item.expMonth),
    expYear: item.expYear == null ? null : num(item.expYear),
    linkStatus: item.linkStatus == null ? null : String(item.linkStatus),
    owned: item.owned === true,
    linkSchoolId: item.linkSchoolId == null ? null : String(item.linkSchoolId),
    linkMerchantId: item.linkMerchantId == null ? null : String(item.linkMerchantId),
  }));
  let obligations = asList<Record<string, unknown>>(row.obligations).map(parseObligation);
  let requirePaymentMethod = opts.requirePaymentMethod;
  const asOf = opts.asOf || chicagoToday();
  const staff = opts.actor != null && (opts.actor.role === 'admin' || opts.actor.role === 'staff');
  const familyId = String(row.family_id || '');
  const scope = familyId ? await payerOf(db, opts.actor && !staff ? opts.actor : { role: 'member', email: '' }, familyId) : null;
  if (scope?.separate) {
    if (!staff) obligations = obligations.filter(ob => !!ob.payerId && ob.payerId === scope.guardianId);
    // A share that is paid by hand needs no card, and neither does one whose payer still has time to add it.
    if (scope.split!.terms.some(terms => (!terms.endsOn || !terms.afterEnd) && (terms.payers.some(payer => payer.byHand) || (!!terms.chargeBy && !terms.endsOn && asOf <= terms.chargeBy)))) requirePaymentMethod = false;
  }
  const answer: RegistrationEligibility = { ...evaluateRegistrationEligibility({
    memberStatus: String(row.member_status || ''),
    locationId: school,
    memberships,
    profiles,
    obligations,
    asOf,
    requirePaymentMethod,
    blockPastDue: opts.blockPastDue,
    goninjaUsesLvlupCard: row.goninja_uses_lvlup_card === true,
  }), homeSchool: home };
  if (!staff || !scope?.separate) return answer;
  const late = new Set(obligations.filter(ob => ob.payerId && obligationPastDue(ob, asOf)).map(ob => ob.payerId));
  const names = new Map(scope.split!.terms.flatMap(terms => terms.payers).map(payer => [payer.guardianId, payer.name]));
  return late.size ? { ...answer, unpaidPayers: [...names].filter(([id]) => late.has(id)).map(([, name]) => name) } : answer;
}

export async function enforceRegistration(
  db: Sql,
  input: {
    actor: Actor | null;
    memberId: string;
    locationId: string;
    targetKind: 'class' | 'event';
    targetId: string;
    overrideReason?: unknown;
    asOf?: string;
    requirePaymentMethod?: boolean;
    blockPastDue?: boolean;
  },
): Promise<RegistrationEligibility> {
  const eligibility = await getRegistrationEligibility(db, input.memberId, {
    actor: input.actor,
    locationId: input.locationId,
    asOf: input.asOf,
    requirePaymentMethod: input.requirePaymentMethod,
    blockPastDue: input.blockPastDue,
  });
  if (eligibility.exempt === 'missing') throw new CrmError(404, 'not_found', 'Not found.');
  if (eligibility.allowed) return eligibility;
  const staff = input.actor != null && (input.actor.role === 'admin' || input.actor.role === 'staff');
  if (staff && canOverrideRegistrationBlock(input.actor)) {
    const reason = cleanOverrideReason(input.overrideReason);
    if (!reason) {
      const hidden = eligibilityShown(input.actor, eligibility).reasons.includes('account_check');
      throw new CrmError(409, 'override_reason_required', hidden ? HIDDEN_REASON_MESSAGE : 'Add a reason to book this member.');
    }
    const family = await db.query(`select family_id from members where id = $1`, [input.memberId]);
    const familyId = family.rows[0]?.family_id ? String(family.rows[0].family_id) : null;
    await db.query(
      `insert into registration_block_overrides (
         member_id, family_id, location_id, target_kind, target_id,
         reasons, amount_cents, staff_reason, actor_role, actor_email
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        input.memberId,
        familyId,
        input.locationId,
        input.targetKind,
        input.targetId,
        eligibility.reasons,
        eligibility.amountDue,
        reason,
        platformRoleOf(input.actor!),
        String(input.actor!.email || '').slice(0, 200),
      ],
    );
    return eligibility;
  }
  const shown = staff ? eligibilityShown(input.actor, eligibility).reasons : eligibility.reasons;
  if (shown.includes('account_check')) throw new CrmError(409, 'account_check', HIDDEN_BLOCK_MESSAGE);
  const block = registrationBlockMessage(eligibility.reasons);
  throw new CrmError(409, block.code, block.message);
}
