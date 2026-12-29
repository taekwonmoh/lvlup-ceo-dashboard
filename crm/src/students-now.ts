/**
 * Who trains today, in one place. Today's headcount and How we are doing both count with this.
 *
 * A student on hold is not training, whichever page put them on hold: the Members list marks the
 * student, and a freeze or a family's own hold only has dates. A student who gave notice still
 * trains, and pays, until the last day, and has left after it (leftSql).
 */
import { scheduledCents } from './billing-plan.ts';
import { asDay } from './dates.ts';
import type { SqlPool } from './query.ts';

/** SQL: a hold with these dates runs on that day. One that waits for staff to end it runs on after its last day. */
const running = (dates: string, freeze: string, today: string) => `(${dates}.start_on <= ${today}
  and (${dates}.end_on is null or ${dates}.end_on >= ${today} or (${freeze}.status = 'active' and not ${freeze}.auto_resume)))`;

/** SQL: the student `memberId` trains on membership `ms` on this day. */
export const trainsNowSql = (ms: string, memberId: string, today: string): string => `(
  (${ms}.status::text in ('active', 'past_due')
    or (${ms}.status::text = 'pending_cancel' and (${ms}.ends_on is null or ${ms}.ends_on >= ${today})
        and not exists (select 1 from scheduled_cancellations tc where tc.membership_id = ${ms}.id and tc.status = 'scheduled' and tc.resume_status = 'trial')))
  and not exists (select 1 from members tm where tm.id = ${memberId} and tm.status::text in ('hold', 'cancelled', 'inactive'))
  and not exists (select 1 from holds th left join membership_freezes tf on tf.hold_id = th.id
                   where th.membership_id = ${ms}.id and th.status::text in ('approved', 'active') and ${running('th', 'tf', today)})
  and not exists (select 1 from membership_freezes tf where tf.membership_id = ${ms}.id and tf.hold_id is null and tf.status = 'active' and ${running('tf', 'tf', today)}))`;

/**
 * SQL: this student trains today, on a membership at any school. Today's "Active members" counts the
 * students for whom this is true, and the Members list calls the same students Active.
 */
export const studentTrainsNowSql = (memberId: string, today: string): string => `exists (
  select 1 from membership_members amm join memberships ams on ams.id = amm.membership_id
   where amm.member_id = ${memberId} and ${trainsNowSql('ams', memberId, today)})`;

/**
 * SQL: everybody who left, with the day: member_id, name, location_id, on_day, plan. The ones who
 * canceled here, and the ones who left while GymDesk kept the list, once each.
 *
 * A student whose last day passed has left, also when the morning job that ends memberships is
 * off or has not run yet. It is the same student, on the same day, that job would save.
 */
export const leftSql = (today: string): string => `(
  with gone as (
    select m.id, m.first_name, m.last_name, m.location_id, m.canceled_on as on_day from members m where m.canceled_on is not null
    union all
    select m.id, m.first_name, m.last_name, m.location_id, max(sc.effective_on)
      from scheduled_cancellations sc join membership_members mm on mm.membership_id = sc.membership_id join members m on m.id = mm.member_id
     where sc.status = 'scheduled' and sc.effective_on <= ${today} and m.canceled_on is null and m.status::text in ('active', 'hold', 'trial')
       -- One with another plan that goes on is still here.
       and not exists (select 1 from membership_members om join memberships o on o.id = om.membership_id
                        where om.member_id = m.id and o.status::text in ('trial', 'active', 'hold', 'past_due', 'pending_cancel')
                          and not exists (select 1 from scheduled_cancellations os where os.membership_id = o.id and os.status = 'scheduled' and os.effective_on <= ${today}))
     group by m.id
  )
  select g.id::text as member_id, btrim(concat_ws(' ', g.first_name, g.last_name)) as name, g.location_id, g.on_day, '' as plan from gone g
   union all
  select null, btrim(concat_ws(' ', f.first_name, f.last_name)), f.location_id, f.canceled_on, coalesce(f.plan_name, '')
    from imported_former_members f
   where f.canceled_on is not null
     and not exists (select 1 from gone g join membership_members mm on mm.member_id = g.id join memberships ms on ms.id = mm.membership_id
                      where ms.gymdesk_member_id = f.gymdesk_member_id and g.location_id = f.location_id))`;

export type StudentNow = { memberId: string; name: string; locationId: string; plan: string; /** Their next bill is more than $0. */ pays: boolean };

/** The students at these schools today, by name. One at two schools is listed at both. */
export async function studentsNow(pool: SqlPool, ids: string[], today: string): Promise<StudentNow[]> {
  const rows = (await pool.query(
    `select ms.location_id, mm.member_id::text as member_id, btrim(concat_ws(' ', m.first_name, m.last_name)) as name, coalesce(p.name, '') as plan,
            p.interval::text as interval, p.amount_cents as plan_cents, ms.discount_bps as own_bps, ms.paid_through_on::text as paid_through_on,
            (select json_agg(json_build_object('amountCents', s.amount_cents, 'discountBps', s.discount_bps, 'rate2027Cents', s.rate_2027_cents, 'rateEffectiveOn', s.rate_effective_on,
                       'on', greatest(coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on), $2::date)))
               from imported_billing_schedules s where s.membership_id = ms.id and s.schedule_status = 'active') as bills
       from memberships ms join membership_members mm on mm.membership_id = ms.id join members m on m.id = mm.member_id left join plans p on p.id = ms.plan_id
      where ms.location_id = any($1::text[]) and ${trainsNowSql('ms', 'mm.member_id', '$2::date')}
      order by 3, 2, 4`,
    [ids, today],
  )).rows;
  const by = new Map<string, StudentNow>();
  for (const row of rows) {
    const key = `${row.location_id} ${row.member_id}`;
    const one = by.get(key) || { memberId: String(row.member_id), name: String(row.name || '') || 'No name', locationId: String(row.location_id), plan: '', pays: false };
    if (row.plan && !one.plan.split(', ').includes(String(row.plan))) one.plan = [one.plan, row.plan].filter(Boolean).join(', ');
    one.pays ||= pays(row, today);
    by.set(key, one);
  }
  return [...by.values()];
}

type Bill = { amountCents: number; discountBps: number | null; rate2027Cents: number | null; rateEffectiveOn: string | null; on: string | null };

/** The price the daily run will use, discount and price change included. A plan with no bill of its own pays only when it is not prepaid. */
function pays(row: Record<string, unknown>, today: string): boolean {
  const bills = (row.bills || []) as Bill[];
  if (bills.length) return bills.some(bill => scheduledCents({ ...bill, discountBps: Number(bill.discountBps) || 0, rateEffectiveOn: asDay(bill.rateEffectiveOn) }, asDay(bill.on) || today).amountCents > 0);
  const paidThrough = asDay(row.paid_through_on);
  if (row.interval === 'prepaid_term' || (paidThrough && paidThrough >= today)) return false;
  return scheduledCents({ amountCents: Number(row.plan_cents) || 0, discountBps: Number(row.own_bps) || 0, rate2027Cents: null, rateEffectiveOn: null }, today).amountCents > 0;
}
