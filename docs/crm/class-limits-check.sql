-- Limit classes by membership: the live names that the two lists do not cover.
-- Read only. Run it after migration 199, before any school is turned on, and again after a new
-- membership or class name. Names and counts, no people. No rows means there is nothing to do.
-- "how_many" is students for a membership, and classes in the next 60 days for a class.
-- "two plans on one membership": one membership bills for two different plan names. A change of plan
-- renames every line on it, so an add-on there is lost. Give the add-on its own membership first.
-- "two plans, ended" is the same for a membership that has ended. It only says how many there are.
with schools(id) as (values ('waunakee'), ('eastmad'), ('verona'), ('deforest')),
lines as (
  select s.plan_name as name, ms.location_id, mm.member_id
    from memberships ms join membership_members mm on mm.membership_id = ms.id
    join imported_billing_schedules s on s.schedule_status in ('active', 'paused')
     and (s.membership_id = ms.id or (s.membership_id is null and s.gymdesk_member_id = ms.gymdesk_member_id and s.location_id = ms.location_id))
   where ms.status::text in ('active', 'past_due', 'hold', 'pending_cancel') and ms.location_id in (select id from schools)
), plan_names as (
  select name, location_id, member_id from lines
  union all
  select p.name, ms.location_id, mm.member_id
    from memberships ms join membership_members mm on mm.membership_id = ms.id join plans p on p.id = ms.plan_id
   where ms.status::text in ('active', 'past_due', 'hold', 'pending_cancel') and ms.location_id in (select id from schools)
     and not exists (select 1 from lines l where l.member_id = mm.member_id)
  union all
  select p.name, p.location_id, null from plans p where p.offered and p.active and p.location_id in (select id from schools)
), doubles as (
  select ms.status::text = 'cancelled' as ended, ms.location_id, mm.member_id, has.name
    from memberships ms join membership_members mm on mm.membership_id = ms.id
    cross join lateral (
      select string_agg(distinct public.class_name_key(s.plan_name), ' + ') as name, count(distinct public.class_name_key(s.plan_name)) as names
        from imported_billing_schedules s
       where (s.membership_id = ms.id or (s.membership_id is null and s.gymdesk_member_id = ms.gymdesk_member_id and s.location_id = ms.location_id))
         and s.schedule_status = any(case when ms.status::text = 'cancelled' then array['cancelled'] else array['active', 'paused'] end)) has
   where has.names > 1 and ms.status::text in ('active', 'past_due', 'hold', 'pending_cancel', 'cancelled') and ms.location_id in (select id from schools)
), titles as (
  select s.title as name, s.location_id from class_sessions s left join class_templates w on w.id = s.template_id
   where s.location_id in (select id from schools) and s.status = 'scheduled' and s.starts_at between now() - interval '14 days' and now() + interval '60 days'
     and coalesce(s.session_kind, w.session_kind, 'class') not in ('belt_test', 'private')
)
select 'membership' as list, min(n.name) as name, string_agg(distinct n.location_id, ', ') as schools, count(distinct n.member_id)::int as how_many
  from plan_names n where not exists (select 1 from class_access_plans c where c.name_key = public.class_name_key(n.name))
 group by public.class_name_key(n.name)
union all
select 'class', min(t.name), string_agg(distinct t.location_id, ', '), count(*)::int
  from titles t where not exists (select 1 from class_access_titles c where c.title_key = public.class_name_key(t.name))
 group by public.class_name_key(t.name)
union all
select case when d.ended then 'two plans, ended' else 'two plans on one membership' end, d.name, string_agg(distinct d.location_id, ', '), count(distinct d.member_id)::int
  from doubles d
 group by d.ended, d.name
 order by 1 desc, 4 desc, 2;
