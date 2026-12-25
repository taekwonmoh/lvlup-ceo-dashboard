/**
 * What to clean up before a school's daily billing is turned on, and to look at every so
 * often after. Reads only: it finds records that disagree and changes nothing.
 */
import { PAID_TWICE_SQL } from './billing-gymdesk-check.ts';
import { OTHER_PLANS_SQL } from './billing-plan.ts';
import type { Queryable } from './payment-link.ts';

export type PreflightRow = {
  locationId: string;
  memberId: string | null;
  membershipId: string | null;
  familyId: string | null;
  memberNames: string;
  /** Dates, prices, and schools that disagree, in plain words. */
  detail: string;
};

export type PreflightCheck = { id: string; title: string; count: number; rows: PreflightRow[] };

const LIMIT = 500;
const LIVE = `('active', 'past_due', 'hold', 'pending_cancel')`;
const NAMES = `(select string_agg(btrim(concat_ws(' ', x.first_name, x.last_name)), ', ' order by x.first_name, x.id)
                  from membership_members xm join members x on x.id = xm.member_id where xm.membership_id = ms.id)`;
const FIRST = `(select min(xm.member_id::text) from membership_members xm where xm.membership_id = ms.id)`;
const DUE = `coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)`;
const MONEY = (cents: string) => `'$' || to_char(${cents} / 100.0, 'FM999990.00')`;
const MEMBERSHIP = `ms.location_id, ms.id::text as membership_id, ms.family_id::text as family_id, ${FIRST} as member_id, ${NAMES} as names`;

/** A split payment covers this family. */
const SPLIT_ON = `select 1 from payment_splits ps where ps.family_id = ms.family_id and (ps.ends_on is null or ps.after_end is null)`;

/** $1: schools. $2: today. */
const CHECKS: Array<{ id: string; title: string; sql: string }> = [
  {
    id: 'cancelled_still_active',
    title: 'Cancelled students whose membership is still active',
    sql: `select ${MEMBERSHIP}, 'Every student on it has left.' as detail
            from memberships ms
           where ms.location_id = any($1) and ms.status::text in ${LIVE} and $2::date is not null
             and exists (select 1 from membership_members mm where mm.membership_id = ms.id)
             and not exists (select 1 from membership_members mm join members m on m.id = mm.member_id
                              where mm.membership_id = ms.id and m.status::text not in ('cancelled', 'inactive'))`,
  },
  {
    id: 'cancel_date_passed',
    title: 'Memberships past their cancel or end date',
    sql: `select ${MEMBERSHIP}, 'Ended ' || least(ms.ends_on, c.effective_on)::text || '.' as detail
            from memberships ms left join scheduled_cancellations c on c.membership_id = ms.id and c.status = 'scheduled'
           where ms.location_id = any($1) and ms.status::text in ${LIVE} and (ms.ends_on < $2::date or c.effective_on <= $2::date)`,
  },
  {
    id: 'hold_ended',
    title: 'Holds past their end date',
    sql: `select ${MEMBERSHIP}, 'The hold ended ' || h.end_on::text || '.' as detail
            from memberships ms
            join lateral (select max(h.end_on) as end_on from holds h where h.membership_id = ms.id and h.status::text in ('approved', 'active')
                           having bool_and(h.end_on is not null)) h on h.end_on < $2::date
           where ms.location_id = any($1) and ms.status::text in ${LIVE}
             and (ms.status::text = 'hold' or exists (select 1 from membership_members mm join members m on m.id = mm.member_id
                                                       where mm.membership_id = ms.id and m.status::text = 'hold'))`,
  },
  {
    id: 'hold_no_dates',
    title: 'On hold with no hold dates saved',
    sql: `select ${MEMBERSHIP}, 'Nothing says when the hold started or ends. After Resume, billing starts again at the next regular bill date.' as detail
            from memberships ms
           where ms.location_id = any($1) and ms.status::text in ${LIVE} and $2::date is not null
             and (ms.status::text = 'hold' or (exists (select 1 from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = ms.id and m.status::text = 'hold')
                  and not exists (select 1 from membership_members mm join members m on m.id = mm.member_id
                                   where mm.membership_id = ms.id and m.status::text not in ('hold', 'cancelled', 'inactive'))))
             and not exists (select 1 from holds h where h.membership_id = ms.id and h.status::text in ('approved', 'active'))
             and not exists (select 1 from membership_freezes f where f.membership_id = ms.id and f.status = 'active')`,
  },
  {
    id: 'stale_due_date',
    title: 'Bill dates more than 10 days old',
    sql: `select ${MEMBERSHIP}, 'The next bill date is still ' || ${DUE}::text || '.' as detail
            from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
           where s.location_id = any($1) and s.schedule_status = 'active' and ms.status::text in ${LIVE} and ${DUE} < $2::date - 10`,
  },
  {
    id: 'price_differs',
    title: 'Billing price that differs from the membership plan',
    sql: `select ${MEMBERSHIP}, 'Billing ' || ${MONEY('s.amount_cents')} || '. ' || p.name || ' is ' || ${MONEY('p.amount_cents')} || '.' as detail
            from imported_billing_schedules s join memberships ms on ms.id = s.membership_id join plans p on p.id = ms.plan_id
           where s.location_id = any($1) and s.schedule_status = 'active' and ms.status::text in ${LIVE} and $2::date is not null
             and not s.crm_amount_owned
             and s.amount_cents not in (p.amount_cents, round(p.amount_cents * (10000 - coalesce(ms.discount_bps, 0)) / 10000.0)::int)`,
  },
  {
    id: 'school_differs',
    title: 'Billing at a different school than the membership or student',
    sql: `select distinct ${MEMBERSHIP}, 'Billed by ' || l.name || '. The membership is at ' || ml.name || coalesce('. A student is at ' || sl.name, '') || '.' as detail
            from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
            join locations l on l.id = s.location_id join locations ml on ml.id = ms.location_id
            left join membership_members mm on mm.membership_id = ms.id
            left join members m on m.id = mm.member_id and m.location_id <> s.location_id and m.status::text not in ('cancelled', 'inactive')
            left join locations sl on sl.id = m.location_id
           where s.location_id = any($1) and s.schedule_status = 'active' and ms.status::text in ${LIVE} and $2::date is not null
             and (ms.location_id <> s.location_id or m.id is not null)`,
  },
  {
    id: 'no_schedule',
    title: 'Active members nobody would bill',
    sql: `select ${MEMBERSHIP}, p.name || ' has no billing schedule.' as detail
            from memberships ms join plans p on p.id = ms.plan_id
           where ms.location_id = any($1) and ms.status::text in ('active', 'past_due') and p.amount_cents > 0
             and p.interval::text not in ('one_time', 'prepaid_term') and coalesce(ms.paid_through_on, $2::date - 1) < $2::date
             and not exists (select 1 from imported_billing_schedules s where s.membership_id = ms.id and s.schedule_status in ('active', 'paused'))`,
  },
  {
    id: 'two_schedules',
    title: 'Memberships with more than one billing schedule',
    sql: `select ${MEMBERSHIP}, n.n || ' schedules. Neither is charged until one is stopped.' as detail
            from memberships ms join (select membership_id, count(*) as n from imported_billing_schedules
                                       where schedule_status = 'active' and membership_id is not null group by 1 having count(*) > 1) n on n.membership_id = ms.id
           where ms.location_id = any($1) and ms.status::text in ${LIVE} and $2::date is not null`,
  },
  {
    id: 'student_billed_twice',
    title: 'Students on more than one billed membership',
    // An add-on, and two plans somebody already said are both right, are not listed.
    sql: `select m.location_id, null::text as membership_id, m.family_id::text as family_id, m.id::text as member_id,
                 btrim(concat_ws(' ', m.first_name, m.last_name)) as names, string_agg(s.plan_name, ', ' order by s.plan_name) as detail
            from members m join membership_members mm on mm.member_id = m.id
            join memberships ms on ms.id = mm.membership_id and ms.status::text in ${LIVE}
            join imported_billing_schedules s on s.membership_id = ms.id and s.schedule_status = 'active'
           where m.location_id = any($1) and $2::date is not null and ${OTHER_PLANS_SQL} is not null
           group by m.id having count(distinct ms.id) > 1`,
  },
  {
    id: 'gymdesk_also_paid',
    title: 'Families GymDesk charged after the CRM did',
    sql: `select q.location_id, q.membership_id, q.family_id, q.member_id, q.names,
                 'Charged ' || ${MONEY('q.total_cents')} || ' here for ' || q.due_on || ', and GymDesk took ' || ${MONEY('q.cents')} || ' on ' || q.on_day || '. Stop GymDesk for this family and give one payment back.' as detail
            from (${PAID_TWICE_SQL}) q where q.due_on::date between $2::date - 120 and $2::date`,
  },
  {
    id: 'several_default_cards',
    title: 'Families with more than one default payment method',
    sql: `select a.location_id, null::text as membership_id, f.id::text as family_id, a.member_id, a.names, n.n || ' methods are marked as the default.' as detail
            from (select family_id, location_id as merchant, count(*) as n from payment_profiles
                   where is_default and link_status = 'confirmed' group by 1, 2 having count(*) > 1) n
            join families f on f.id = n.family_id
            join lateral (select min(m.location_id) as location_id, min(m.id::text) as member_id,
                                 string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name) as names
                            from members m join merchant_routes r on r.location_id = m.location_id and r.merchant_location_id = n.merchant
                           where m.family_id = f.id and m.status::text not in ('cancelled', 'inactive')) a on a.location_id = any($1)
           where $2::date is not null
             -- Choosing a card shared from another family settles it. See chosenDefault.
             and (select count(*) from payment_profile_links l join payment_profiles sp on sp.id = l.profile_id
                   where l.family_id = n.family_id and l.merchant_location_id = n.merchant and l.is_default
                     and sp.link_status = 'confirmed' and sp.location_id = n.merchant and sp.family_id is distinct from l.family_id) <> 1`,
  },
  {
    id: 'no_saved_method',
    title: 'Members on automatic pay with no saved payment method here',
    sql: `select ${MEMBERSHIP},
                 case when exists (select 1 from imported_cim_links c where c.location_id = ms.location_id and c.gymdesk_member_id = ms.gymdesk_member_id)
                      then 'GymDesk has one, but it is not on the family''s list here.' else 'None is saved.' end as detail
            from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
            join merchant_routes r on r.location_id = s.location_id
           where s.location_id = any($1) and s.schedule_status = 'active' and ms.status::text in ${LIVE} and not ms.manual_payment and $2::date is not null
             and lower(coalesce(s.payment_method_type, '')) !~ '(manual|cash|check)'
             and not exists (select 1 from payment_profiles pp where pp.link_status = 'confirmed' and pp.location_id = r.merchant_location_id
                              and (pp.family_id = ms.family_id or exists (select 1 from payment_profile_links l where l.profile_id = pp.id and l.family_id = ms.family_id)))
             and not exists (${SPLIT_ON} and (ps.member_id is null or exists (select 1 from membership_members xm where xm.membership_id = ms.id and xm.member_id = ps.member_id)))
          union all
          select m.location_id, null, f.family_id::text, m.id::text, btrim(concat_ws(' ', m.first_name, m.last_name)),
                 'Split payment: ' || btrim(concat_ws(' ', g.first_name, g.last_name)) || ' has none saved here.'
            from (select distinct ps.family_id, p.guardian_id from payment_splits ps join payment_split_payers p on p.split_id = ps.id and not p.pays_by_hand
                   where ps.ends_on is null and (p.slot = 2 or ps.first_percent is distinct from 0) and (p.slot = 1 or ps.first_percent is distinct from 100)) f
            join guardians g on g.id = f.guardian_id
            join lateral (select m.* from members m where m.family_id = f.family_id and m.location_id = any($1) and m.status::text not in ('cancelled', 'inactive') order by m.first_name, m.id limit 1) m on true
            join merchant_routes r on r.location_id = m.location_id
           where not exists (select 1 from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id
                              where o.family_id = f.family_id and o.guardian_id = f.guardian_id and pp.link_status = 'confirmed' and pp.location_id = r.merchant_location_id)`,
  },
  {
    id: 'family_size_changed',
    title: 'Families whose number of memberships changed since the price was set',
    sql: `select ${MEMBERSHIP}, 'The price was set for ' || s.family_count || '. There are now ' || n.n || '. Check the sibling discount.' as detail
            from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
            join lateral (select count(*) as n from memberships f where f.family_id = ms.family_id and f.status::text in ${LIVE}) n on true
           where s.location_id = any($1) and s.schedule_status = 'active' and ms.status::text in ${LIVE} and $2::date is not null
             and s.family_count is not null and s.family_count <> n.n`,
  },
];

export async function billingPreflight(db: Queryable, input: { locationIds: string[]; today: string }): Promise<PreflightCheck[]> {
  const out: PreflightCheck[] = [];
  for (const check of CHECKS) {
    const rows = (await db.query(
      `select q.*, count(*) over ()::int as total from (${check.sql}) q order by location_id, names nulls last, membership_id limit ${LIMIT}`,
      [input.locationIds, input.today],
    )).rows;
    out.push({
      id: check.id,
      title: check.title,
      count: Number(rows[0]?.total ?? 0),
      rows: rows.map(row => ({
        locationId: String(row.location_id),
        memberId: row.member_id == null ? null : String(row.member_id),
        membershipId: row.membership_id == null ? null : String(row.membership_id),
        familyId: row.family_id == null ? null : String(row.family_id),
        memberNames: String(row.names || ''),
        detail: String(row.detail || ''),
      })),
    });
  }
  return out;
}
