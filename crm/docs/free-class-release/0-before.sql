-- FILE 0. READ ONLY. It changes nothing. Paste it into the Supabase SQL editor of the production CRM and keep the answer.
-- "ok" must be true on every row that has one. A row with no "ok" is for you to read. No names, emails, or phones are shown.
with old_verona as (
  select btrim(title) as title, status, desk_edited_at from class_sessions
   where location_id = 'verona' and title ~* '\m(1st|first|trial|intro)\M' and (starts_at at time zone 'America/Chicago')::date >= '2027-01-02' and (template_id is null or template_id not in (select id from class_templates where active and starts_on = '2027-01-02' and location_id = 'verona'))
), times (dow, at) as (
  values (1, '16:15'::time), (1, '16:50'), (1, '17:25'), (2, '16:45'), (3, '16:20'), (3, '16:55'), (3, '17:45'), (3, '19:05'), (4, '16:30'), (4, '17:05'), (6, '09:30'), (6, '10:05')
), named as (
  select location_id as school, btrim(title) as title, count(*) as n, lower(regexp_replace(btrim(title), '\s+', ' ', 'g')) in (
         '1st class - tigers', 'first class - tigers', 'first class: tigers (ages 4-7)', 'first class: mini-tigers (ages 3-4)', 'first class: beginners (ages 8+)', 'first class - ages 8+', 'first class - beginners',
         'first class : ages 8 - adult', '1st class : ages 8 - adult', '1st class : teen/adults (13+)', 'first class - adults (18+)', 'trial class - fitboxing') as kept
    from class_sessions where location_id in ('waunakee', 'eastmad', 'verona', 'deforest') and status = 'scheduled' and starts_at > now() and title ~* '\m(1st|first|trial|intro)\M' group by 1, 2
)
select 1 as n, 'the database is at 195, and 187 and 188 are not in yet' as what,
       exists (select 1 from schema_migrations where name = '195_tuition_receipt_choices.sql') and not exists (select 1 from schema_migrations where name in ('187_intro_credit.sql', '188_free_class_booking.sql')) as ok,
       (select max(name) || ', ' || count(*) || ' recorded' from schema_migrations) as answer
union all select 2, 'this login may act as crm_owner', pg_has_role(current_user, 'crm_owner', 'member'), current_user::text
union all select 3, 'crm_owner may make tables, and record the steps',
       has_schema_privilege('crm_owner', 'public', 'create') and has_database_privilege('crm_owner', current_database(), 'temp') and has_table_privilege('crm_owner', 'public.schema_migrations', 'insert'), null
union all select 4, 'crm_owner owns every table these steps change or point to',
       (select count(*) from pg_tables where schemaname = 'public' and tableowner = 'crm_owner' and tablename in ('class_templates', 'class_sessions', 'bookings', 'attendance', 'leads', 'locations', 'checkins', 'enrollment_requests', 'tuition_credits', 'members', 'memberships')) = 11,
       (select string_agg(tablename || ': ' || tableowner, ', ') from pg_tables where schemaname = 'public' and tableowner <> 'crm_owner' and tablename in ('class_templates', 'class_sessions', 'bookings', 'attendance', 'leads', 'locations', 'checkins', 'enrollment_requests', 'tuition_credits', 'members', 'memberships'))
union all select 5, 'a few doubles at most: one child twice in one class', x.n <= 25, x.n::text
  from (select (select coalesce(sum(c - 1), 0) from (select count(*) as c from bookings where lead_id is not null and status in ('booked', 'waitlist') group by session_id, lead_id having count(*) > 1) b)
             + (select coalesce(sum(c - 1), 0) from (select count(*) as c from attendance where lead_id is not null group by session_id, lead_id having count(*) > 1) a) as n) x
union all select 6, 'Verona from January 2: 380 canceled first classes, and none running',
       count(*) filter (where status = 'cancelled' and desk_edited_at is null) = 380 and count(*) filter (where status = 'scheduled') = 0,
       count(*) filter (where status = 'cancelled' and desk_edited_at is null) || ' canceled, ' || count(*) filter (where status = 'scheduled') || ' running' from old_verona
union all select 7, 'Verona has a regular class at all 12 new first class times', count(*) = 12, count(*) || ' of 12' from times v where exists (
       select 1 from class_sessions s where s.location_id = 'verona' and s.status = 'scheduled' and s.title !~* '\m(1st|first|trial|intro)\M'
          and extract(dow from s.starts_at at time zone 'America/Chicago') = v.dow and (s.starts_at at time zone 'America/Chicago')::time = v.at
          and (s.starts_at at time zone 'America/Chicago')::date between '2027-01-02' and '2027-01-29')
union all select 8, 'December 31 and January 1 are closed at all four schools', count(*) = 8, count(*) || ' of 8'
  from (select distinct l.id, c.closed_on from locations l join class_closures c on c.template_id is null and (c.location_id is null or c.location_id = l.id)
         where l.id in ('waunakee', 'eastmad', 'verona', 'deforest') and c.closed_on in ('2026-12-31', '2027-01-01')) x
union all select 19, 'is automatic check-in (198) in already? Both answers are fine', null,
       case when exists (select 1 from schema_migrations where name = '198_auto_checkin.sql') then 'yes, it came with the parties release. Run file 3 anyway' else 'no, file 3 puts it in' end
union all select 20, 'classes families will be offered at ' || school, null, string_agg(title || ' (' || n || ')', ', ' order by title) from named where kept group by school
union all select 21, 'sounds like a first class but will NOT be offered at ' || school || '. A real one: write it down, and mark it in Schedule once the new CRM pages are live', null, string_agg(title || ' (' || n || ')', ', ' order by title) from named where not kept group by school
union all select 22, 'families with a booking on a canceled Verona first class. They come up on Today to be called', null, count(*)::text
  from bookings b join class_sessions s on s.id = b.session_id
 where s.location_id = 'verona' and s.status = 'cancelled' and s.title ~* '\m(1st|first|trial|intro)\M' and b.lead_id is not null and b.cancelled_with_class is not null and (s.starts_at at time zone 'America/Chicago')::date >= '2027-01-02'
order by 1, 2;
