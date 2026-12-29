/**
 * Families GymDesk still drafts after the CRM started billing them. Reads only.
 *
 * Two kinds. A month both systems collected, and a payment GymDesk took while the student was on
 * hold: the hold moved the bill away, so there is no bill here for it to be compared with.
 *
 * Before a bill is charged, a GymDesk payment for it settles it. A payment loaded after the
 * bill was charged here, paid at the desk, or covered by a credit means the family paid twice for that month, and will
 * again until somebody stops GymDesk. The student's next bill waits for a person.
 */
import type { Sql } from './query.ts';
import type { Queryable } from './payment-link.ts';
import { importedCentsSql, importedCoversSql, importedInLedgerSql, importedPriceSql } from './payments-ledger.ts';

/** The activity log's name for a GymDesk payment a person said was not tuition. */
export const NOT_TUITION = 'gymdesk_payment_not_tuition';
/** The activity log's name for taking that answer back. */
export const TUITION_AFTER_ALL = 'gymdesk_payment_tuition_after_all';
/** SQL: a person said this GymDesk payment was for something else, and nobody took that back since. */
export const saidNotTuitionSql = (alias: string) => `exists (select 1 from audit_log nt where nt.entity_type = 'gymdesk_payment' and nt.entity_id = ${alias}.id and nt.action = '${NOT_TUITION}'
  and not exists (select 1 from audit_log ta where ta.entity_type = 'gymdesk_payment' and ta.entity_id = nt.entity_id and ta.action = '${TUITION_AFTER_ALL}' and ta.at > nt.at))`;

/** SQL: a GymDesk payment that is for tuition, as far as its category says, and nobody said otherwise. */
export const gymdeskTuitionSql = (alias: string) =>
  `(coalesce(${alias}.payment_class, ${alias}.kind) !~* '(retail|merch|product|shop|point of sale|event|camp|party|testing|tournament)' and not ${saidNotTuitionSql(alias)})`;

const FIRST_PART = String.raw`\ydown[\s_-]*pay|\ydeposits?\y`;
// A fee to get into a program is never a month of tuition, whatever it costs. "Entry fee" is what the upgrade page calls it.
// A fee named after a plan ("ADP fees") is left out: GymDesk writes "Fees" after a plan's own name.
const FEE = String.raw`\y(registration|sign[ -]?up|enroll?ment|upgrade|entry|entrance|joining|initiation|initial|application|admission|activation|one[ -]?time) fees?\y`;
const SOLD = String.raw`\y(upgrades?|bookings?|events?|camps?|part(y|ies)|birthdays?|tournaments?|testing|belt tests?|test fees?|seminars?|clinics?|uniforms?|gear|merch(andise)?|pro ?shop|t-?shirts?|weapons?|private lessons?)\y|${FEE}`;

/**
 * SQL, what a GymDesk payment is for by its category and its words: 'tuition', plainly something
 * 'other', or 'unsaid'. "Other" as a category can be a month taken at the desk, so it says nothing by
 * itself. A plan can have any name, so the student's own plan is never something else. A recurring
 * payment can have an old plan's name, so only a down payment or a fee is something else there.
 */
export const gymdeskForSql = (alias: string) => `(select case
    when f.category ~* 'booking' or f.category ~* '${FIRST_PART}' or (not f.own_plan and (f.words ~* '${FIRST_PART}' or f.words ~* '^\\s*booking\\y' or f.words ~* '${FEE}')) then 'other'
    when f.category ~* 'recurring' then 'tuition'
    when not f.own_plan and f.words ~* '\\yupgrades?\\y' then 'other'
    when f.category ~* '(member|tuition|subscription)' then 'tuition'
    when not f.own_plan and f.words ~* '${SOLD}' then 'other' else 'unsaid' end
  from (select coalesce(nullif(btrim(${alias}.payment_class), ''), ${alias}.kind, '') as category, coalesce(${alias}.description, '') as words,
               exists (select 1 from imported_billing_schedules fs where fs.location_id = ${alias}.location_id and fs.gymdesk_member_id = ${alias}.gymdesk_member_id
                         and lower(btrim(fs.plan_name)) = lower(btrim(${alias}.description))) as own_plan) f)`;

/** The activity log's name for a bill a person charged. `gymdeskSeen` in it: the paid GymDesk payments the page showed them. */
export const CHARGED_BY_STAFF = 'bill_charged_by_staff';

/** How far from a bill date a payment can be and still clearly be for it. */
export function matchDays(cadence: string | null): number {
  return cadence === 'weekly' ? 3 : cadence === 'every_2_weeks' ? 6 : 10;
}

/** One month both systems collected, or a payment GymDesk took during a hold: then `hold` is set, itemId is null, and nothing was charged here. itemId is the bill the CRM charged, or that the desk or a credit paid. creditCents is what a credit paid of it. */
export type PaidTwice = {
  itemId: string | null; hold: { startOn: string; endOn: string | null } | null; scheduleId: string; membershipId: string | null; familyId: string | null; memberId: string | null; memberNames: string;
  locationId: string; gymdeskMemberId: string; dueOn: string; chargedCents: number; creditCents: number; paidAtDesk: boolean; gymdeskRef: string; gymdeskCents: number; gymdeskOn: string;
};

const NEAR = `case s.billing_cadence when 'weekly' then ${matchDays('weekly')} when 'every_2_weeks' then ${matchDays('every_2_weeks')} else ${matchDays('monthly')} end`;

/**
 * SQL, one row per bill the CRM collected that GymDesk was also paid for. A payment that is
 * used on a bill, or a charge or payment that was given back, is explained. Cash typed into
 * both systems is one payment, so a bill paid at the desk counts only GymDesk's own card and
 * bank payments. GymDesk does not know about credits given here, so it takes the whole price
 * of a bill a credit covered. A bill staff moved is compared with the day it was moved from too, and
 * one of a student who changed schools with what GymDesk took at the school before. A student who was
 * canceled and enrolled again has a new plan GymDesk does not know, so what it took for the old plan is
 * found by the student. A booking or a uniform is no second tuition payment. One GymDesk does not call
 * tuition has its answer when the person who charged this bill was shown it. One it does call tuition
 * still counts then, because GymDesk may be billing this student. $1: schools.
 *
 * seen_on is the first day the row is worth showing, and last_on the day it starts to age.
 */
export const PAID_TWICE_SQL = `
  select i.bill_date as seen_on, i.bill_date as last_on, null::text as hold_start, null::text as hold_end, i.id::text as item_id, i.schedule_id::text as schedule_id, i.membership_id::text as membership_id, ms.family_id::text as family_id,
         i.location_id, s.gymdesk_member_id, i.bill_date::text as due_on, coalesce(shared.cents, i.total_cents) as total_cents, i.credit_cents, i.status = 'settled' and i.total_cents > 0 and shared.cents is null as at_desk, p.gymdesk_ref, p.cents, p.on_day::text as on_day,
         (select min(mm.member_id::text) from membership_members mm where mm.membership_id = ms.id) as member_id,
         (select string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id)
            from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = ms.id) as names
    from recurring_billing_items i
    join imported_billing_schedules s on s.id = i.schedule_id and s.gymdesk_member_id <> ''
    left join memberships ms on ms.id = i.membership_id
    left join lateral (select array_agg(mm.member_id) as ids from membership_members mm where mm.membership_id = i.membership_id) kids on true
    join lateral (
      select i.location_id as school
      union select t.from_location_id from membership_transfers t where t.membership_id = i.membership_id and t.applied_at is not null
      -- Canceled at one school and enrolled again at another one of the same brand.
      union select o.location_id from membership_members a join membership_members b on b.member_id = a.member_id join memberships o on o.id = b.membership_id
             where a.membership_id = i.membership_id and o.id <> i.membership_id and o.status::text = 'cancelled' and (o.location_id like 'goninja%') = (i.location_id like 'goninja%')
    ) at on true
    -- The days staff moved this bill from.
    left join lateral (
      select array_agg(d::date) as days, min(d::date) as first_day from audit_log a, jsonb_array_elements_text(a.detail->'fromDays') d
       where a.entity_type = 'billing_schedule' and a.entity_id = s.id and a.action = 'bill_date_moved' and a.detail->>'to' = i.bill_date::text
    ) moved on true
    join lateral (
      select ip.gymdesk_ref, ${importedCentsSql('ip')} as cents, coalesce(ip.scheduled_on, ip.paid_on) as on_day
        from imported_payments ip
       where ip.location_id = at.school and ${importedCoversSql('ip')}
         and case when at.school = i.location_id and ip.gymdesk_member_id = s.gymdesk_member_id then true
                  else ip.member_id = any(kids.ids)
                   -- Somebody is still billed for this number there, so it is for that plan.
                   and not exists (select 1 from imported_billing_schedules o where o.location_id = ip.location_id and o.gymdesk_member_id = ip.gymdesk_member_id and o.schedule_status = 'active') end
         and ip.paid_on between least(i.bill_date, moved.first_day) - 45 and i.bill_date + 45
         and (abs(coalesce(ip.scheduled_on, ip.paid_on) - i.bill_date) <= ${NEAR}
              or exists (select 1 from unnest(moved.days) d where abs(coalesce(ip.scheduled_on, ip.paid_on) - d) <= ${NEAR}))
         and ${gymdeskTuitionSql('ip')} and ${gymdeskForSql('ip')} <> 'other' and ${importedCentsSql('ip')} * 10 >= i.amount_cents + i.credit_cents
         and (${gymdeskForSql('ip')} = 'tuition' or not exists (select 1 from audit_log ch where ch.entity_type = 'billing_schedule' and ch.entity_id = i.schedule_id and ch.action = '${CHARGED_BY_STAFF}'
                          and ch.detail->>'dueOn' = i.bill_date::text and ch.detail->'gymdeskSeen' @> jsonb_build_array(ip.gymdesk_ref)))
         and not ${importedInLedgerSql('ip')}
         and (i.status = 'charged' or i.reason = 'account_credit' or ip.method_label !~* '(cash|che(ck|que)|manual|in person)')
         and not exists (select 1 from recurring_billing_items u
                          where u.settled_with @> jsonb_build_array(jsonb_build_object('source', 'gymdesk', 'ref', ip.gymdesk_ref)))
         -- The regular payment for another plan of the same student.
         and not exists (select 1 from imported_billing_schedules o
                          where o.location_id = ip.location_id and o.gymdesk_member_id = ip.gymdesk_member_id and o.id <> s.id and o.schedule_status = 'active'
                            and abs(${importedPriceSql('ip')} - o.amount_cents) * 10 <= o.amount_cents and abs(${importedPriceSql('ip')} - i.amount_cents - i.credit_cents) * 10 > i.amount_cents + i.credit_cents)
    ) p on true
    -- A split bill counts once a card was charged for a share, until that money is given back.
    left join lateral (
      select sum(x.total_cents) filter (where x.gateway_transaction_id is not null)::int as cents, count(*) > 0 as any from recurring_billing_shares x
       where x.item_id = i.id and x.status = 'paid'
         and coalesce((select -sum(r.amount_cents) from manual_payments r where r.billing_share_id = x.id and r.entry_type <> 'payment'), 0) * 10 < x.amount_cents * 9) shared on true
   where i.location_id = any($1::text[]) and i.amount_cents + i.credit_cents > 0
     -- A desk payment that is given back opens its bill again, so a settled one is still paid.
     and (i.status = 'charged' or (i.status in ('split', 'settled') and shared.cents > 0)
          or (i.status = 'settled' and (i.reason = 'account_credit' or i.settled_with @> '[{"source": "ledger"}]')
              and (shared.any or not exists (select 1 from recurring_billing_shares x where x.item_id = i.id))))
     and not exists (select 1 from billing_charge_ledger l where l.membership_id = i.membership_id and l.period_on = i.bill_date
                      and l.refunded_cents * 10 >= l.amount_cents * 9)
  union all
  select * from (
    select distinct on (ip.location_id, ip.gymdesk_ref)
           greatest(at.on_day, a.billing_start_on) as seen_on, greatest(at.on_day, coalesce(d.end_on, 'infinity'::date)) as last_on, h.start_on::text as hold_start, d.end_on::text as hold_end,
           null::text as item_id, s.id::text as schedule_id, s.membership_id::text as membership_id, ms.family_id::text as family_id,
           s.location_id, s.gymdesk_member_id, at.on_day::text as due_on, 0 as total_cents, 0 as credit_cents, false as at_desk, ip.gymdesk_ref, ${importedCentsSql('ip')} as cents, at.on_day::text as on_day,
           (select min(mm.member_id::text) from membership_members mm where mm.membership_id = ms.id) as member_id,
           (select string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id)
              from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = ms.id) as names
      from holds h
      left join membership_freezes f on f.hold_id = h.id
      join lateral (select case when f.status = 'active' and not f.auto_resume then null else h.end_on end as end_on) d on true
      join memberships ms on ms.id = h.membership_id
      join imported_billing_schedules s on s.membership_id = ms.id and s.gymdesk_member_id <> '' and s.source <> 'crm' and s.schedule_status = 'active'
      -- Only where this app bills. Before that, GymDesk is meant to collect.
      join merchant_routes mr on mr.location_id = s.location_id
      join merchant_accounts a on a.location_id = mr.merchant_location_id and a.billing_start_on is not null
      join imported_payments ip on ip.location_id = s.location_id and ip.gymdesk_member_id = s.gymdesk_member_id and ${importedCoversSql('ip')}
      join lateral (select coalesce(ip.scheduled_on, ip.paid_on) as on_day,
                           ${NEAR} as near) at on true
     where s.location_id = any($1::text[]) and s.amount_cents > 0
       and h.status::text in ('approved', 'active', 'ended') and not (h.status::text = 'ended' and h.end_on is null)
       and ((at.on_day >= a.billing_start_on and at.on_day >= h.start_on and at.on_day <= coalesce(d.end_on, 'infinity'::date))
         or (h.skipped_from >= a.billing_start_on and abs(at.on_day - h.skipped_from) <= at.near))
       and ${gymdeskTuitionSql('ip')} and ${gymdeskForSql('ip')} <> 'other' and ${importedCentsSql('ip')} * 10 >= s.amount_cents
       and not ${importedInLedgerSql('ip')}
       and not exists (select 1 from recurring_billing_items u
                        where u.settled_with @> jsonb_build_array(jsonb_build_object('source', 'gymdesk', 'ref', ip.gymdesk_ref)))
       -- A bill of this plan around that day has its own answer.
       and not exists (select 1 from recurring_billing_items i where i.schedule_id = s.id and abs(at.on_day - i.bill_date) <= at.near)
       -- The regular payment for another plan of the same student.
       and not exists (select 1 from imported_billing_schedules o
                        where o.location_id = ip.location_id and o.gymdesk_member_id = ip.gymdesk_member_id and o.id <> s.id and o.schedule_status = 'active'
                          and abs(${importedPriceSql('ip')} - o.amount_cents) * 10 <= o.amount_cents and abs(${importedPriceSql('ip')} - s.amount_cents) * 10 > s.amount_cents)
     order by ip.location_id, ip.gymdesk_ref, abs(${importedPriceSql('ip')} - s.amount_cents), s.id, h.start_on
  ) held`;

/** A GymDesk payment that counts for no bill, because a person said it was for something else. scheduleId and dueOn: the bill it was said on. */
export type NotTuition = { scheduleId: string; dueOn: string; locationId: string; memberNames: string; ref: string; cents: number; on: string; words: string | null; by: string | null; saidOn: string; note: string | null };

/** Those of the last 90 days, the newest answer first. They stay on the page, so a wrong answer can be seen and taken back. */
export async function saidNotTuition(db: Queryable, input: { locationIds: string[]; on: string }): Promise<NotTuition[]> {
  return (await db.query(
    `select * from (
       select distinct on (p.id) a.at, a.actor_email, a.detail->>'scheduleId' as schedule_id, a.detail->>'dueOn' as due_on, a.detail->>'note' as note, (a.at at time zone 'America/Chicago')::date::text as said_on,
              p.location_id, p.gymdesk_ref as ref, ${importedCentsSql('p')} as cents, coalesce(p.scheduled_on, p.paid_on)::text as on_day, nullif(btrim(p.description), '') as words,
              coalesce((select btrim(concat_ws(' ', m.first_name, m.last_name)) from members m where m.id = p.member_id),
                       (select string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id)
                          from imported_billing_schedules s join membership_members mm on mm.membership_id = s.membership_id join members m on m.id = mm.member_id where s.id::text = a.detail->>'scheduleId')) as names
         from audit_log a join imported_payments p on p.id = a.entity_id
        where a.entity_type = 'gymdesk_payment' and a.action = '${NOT_TUITION}' and a.location_id = any($1::text[]) and a.at >= $2::date - 90 and ${saidNotTuitionSql('p')}
        order by p.id, a.at desc) q
      order by q.at desc, q.ref`,
    [input.locationIds, input.on],
  )).rows.map(row => ({
    scheduleId: String(row.schedule_id), dueOn: String(row.due_on), locationId: String(row.location_id), memberNames: String(row.names || ''), ref: String(row.ref), cents: Number(row.cents), on: String(row.on_day),
    words: row.words == null ? null : String(row.words).slice(0, 60), by: row.actor_email == null ? null : String(row.actor_email), saidOn: String(row.said_on), note: row.note == null ? null : String(row.note),
  }));
}

/** SQL: which of those rows are shown on a day. $2: the day. */
export const PAID_TWICE_NOW = `q.seen_on <= $2::date and q.last_on >= $2::date - 120`;

export async function paidTwice(db: Queryable, input: { locationIds: string[]; on: string; gymdeskIds?: string[] }): Promise<PaidTwice[]> {
  return (await db.query(
    `select * from (${PAID_TWICE_SQL}) q where ${PAID_TWICE_NOW} and ($3::text[] is null or q.gymdesk_member_id = any($3::text[]))
      order by q.due_on, q.item_id, q.gymdesk_ref`,
    [input.locationIds, input.on, input.gymdeskIds ?? null],
  )).rows.map(row => ({
    itemId: row.item_id == null ? null : String(row.item_id), hold: row.hold_start == null ? null : { startOn: String(row.hold_start), endOn: row.hold_end == null ? null : String(row.hold_end) }, scheduleId: String(row.schedule_id), membershipId: row.membership_id == null ? null : String(row.membership_id),
    familyId: row.family_id == null ? null : String(row.family_id), memberId: row.member_id == null ? null : String(row.member_id), memberNames: String(row.names || ''),
    locationId: String(row.location_id), gymdeskMemberId: String(row.gymdesk_member_id), dueOn: String(row.due_on), chargedCents: Number(row.total_cents), creditCents: Number(row.credit_cents), paidAtDesk: row.at_desk === true,
    gymdeskRef: String(row.gymdesk_ref), gymdeskCents: Number(row.cents), gymdeskOn: String(row.on_day),
  }));
}

/**
 * A person looked at these double payments and answered the student's next bill, so they stop
 * holding it. Each payment is put on the bill it doubled, or on the answered one when it was taken
 * during a hold and doubled none. It never pays another one.
 */
export async function markPaidTwiceSeen(db: Sql, found: PaidTwice[], answered: { scheduleId: string; dueOn: string }): Promise<void> {
  for (const row of found) {
    await db.query(
      `update recurring_billing_items set settled_with = settled_with || $2::jsonb, updated_at = now()
        where (id = $1 or ($1::uuid is null and schedule_id = $4 and bill_date = $5::date)) and not exists (select 1 from recurring_billing_items u where u.settled_with @> $3::jsonb)`,
      [row.itemId, JSON.stringify([{ source: 'gymdesk', ref: row.gymdeskRef, cents: row.gymdeskCents }]), JSON.stringify([{ source: 'gymdesk', ref: row.gymdeskRef }]), answered.scheduleId, answered.dueOn],
    );
  }
}
