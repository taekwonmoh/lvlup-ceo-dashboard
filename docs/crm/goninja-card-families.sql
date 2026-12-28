-- Reads only. Every Go Ninja bill that is still running and whose family has no usable way to pay at
-- Go Ninja, what the CRM knows about at LVLUP, and whether the morning run would charge the bill at all.
-- "paid_by_itself" has to say yes. A saved card is never charged for a family marked as paying by cash or check.
-- The answer has names: do not copy it into a public place.
with bills as (
  select s.id, s.location_id, s.plan_name, s.amount_cents, s.billing_cadence, coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on) as next_on, ms.family_id, ms.id as membership_id,
         case s.location_id when 'goninjaW' then 'goninja_waunakee' else 'goninja_verona' end as account,
         case
           when ms.status::text = 'trial' then 'NO: the membership is still a trial'
           when ms.status::text = 'hold' then 'NO: on hold'
           when coalesce(ms.ends_on < coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on), false) then 'NO: the membership ends before that day'
           when not exists (select 1 from membership_members mm join members m on m.id = mm.member_id
                             where mm.membership_id = ms.id and m.status::text not in ('cancelled', 'inactive')) then 'NO: no active student'
           when ms.manual_payment then 'NO: marked as paying in person'
           when ms.autopay_method in ('card', 'bank') then 'yes'
           when btrim(regexp_replace(lower(coalesce(s.payment_method_type, '')), '[[:space:]_-]+', ' ', 'g')) in
                ('manual', 'manual payment', 'cash', 'check', 'cheque', 'ach manual', 'manual ach', 'invoice', 'non card', 'noncard', 'comp', 'offline')
             then 'NO: GymDesk had cash, check, or manual'
           else 'yes'
         end as paid_by_itself
    from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
   where s.location_id in ('goninjaW', 'goninjaV') and s.schedule_status = 'active' and ms.status::text not in ('cancelled', 'superseded')
), methods as (
  select distinct f.family_id, pp.id, pp.location_id, coalesce(pp.brand, pp.method_type, 'card') || ' ' || coalesce(pp.last4, '') as label
    from (select id as profile_id, family_id from payment_profiles where family_id is not null
          union select profile_id, family_id from payment_profile_links) f
    join payment_profiles pp on pp.id = f.profile_id
   where pp.link_status = 'confirmed' and pp.payment_profile_id is not null
     and (pp.method_type = 'bank' or pp.exp_year is null or pp.exp_month is null
          or (make_date(pp.exp_year::int, pp.exp_month::int, 1) + interval '1 month')::date > (now() at time zone 'America/Chicago')::date)
)
select b.next_on, b.location_id, b.plan_name, b.amount_cents / 100.0 as amount, b.billing_cadence::text as how_often,
       (select string_agg(btrim(m.first_name || ' ' || m.last_name), ', ') from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = b.membership_id) as students,
       b.paid_by_itself,
       (select string_agg(x.location_id || ': ' || x.label, ', ' order by x.location_id) from methods x where x.family_id = b.family_id and x.location_id in ('waunakee', 'eastmad', 'verona', 'deforest')) as saved_at_lvlup,
       b.membership_id
  from bills b
 where not exists (select 1 from methods x where x.family_id = b.family_id and x.location_id = b.account)
 order by b.next_on, students;
