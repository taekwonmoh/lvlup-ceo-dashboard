-- FILE 4. READ ONLY. After files 1, 2, and 3. "ok" must be true on every row that has one. If one is not, stop.
with off as (select * from first_class_settings)
select 1 as n, 'files 1, 2, and 3 are recorded' as what, count(*) = 3 as ok, string_agg(name, ', ' order by name) as answer
  from schema_migrations where name in ('187_intro_credit.sql', '188_free_class_booking.sql', '198_auto_checkin.sql')
union all select 2, 'the new tables belong to crm_owner, are locked, and are closed to the public',
       count(*) = 4 and bool_and(c.relrowsecurity and pg_get_userbyid(c.relowner) = 'crm_owner'
         and not exists (select 1 from aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a where a.grantee = 0 or pg_get_userbyid(a.grantee) in ('anon', 'authenticated'))),
       string_agg(c.relname::text, ', ' order by c.relname)
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname in ('first_class_settings', 'first_class_requests', 'intro_credit_settings', 'intro_credits')
union all select 3, 'the columns the new Worker reads are there', count(*) = 9, count(*) || ' of 9' from information_schema.columns
 where table_schema = 'public' and (table_name, column_name) in (('class_templates', 'trial_program'), ('class_sessions', 'trial_program'), ('bookings', 'first_class_request_id'), ('bookings', 'calls_done'), ('bookings', 'auto_checkin_at'),
       ('leads', 'text_consent_at'), ('locations', 'auto_checkin_on'), ('locations', 'auto_checkin_from'), ('enrollment_requests', 'sent_days'))
union all select 4, 'free class booking and all its messages are off at the four schools', count(*) = 4 and not bool_or(booking_on or messages <> '{}'::jsonb), string_agg(location_id, ', ' order by location_id) from off
union all select 5, 'the $100 credit is off everywhere', not bool_or(is_on), count(*) || ' schools' from intro_credit_settings
union all select 6, 'automatic check-in is off everywhere', not bool_or(auto_checkin_on), count(*) || ' schools' from locations
union all select 7, 'Waunakee, East Madison, and DeForest have first classes in the next 4 weeks. Verona gets its own in file 5', count(distinct location_id) = 3, string_agg(distinct location_id, ', ')
  from class_sessions where location_id in ('waunakee', 'eastmad', 'deforest') and trial_open and status = 'scheduled' and starts_at between now() and now() + interval '28 days'
union all select 8, 'every coming first class has a type and a youngest age', count(*) = 0, count(*) || ' without' from class_sessions
 where trial_open and (trial_program is null or age_min is null) and location_id in ('waunakee', 'eastmad', 'verona', 'deforest') and (starts_at at time zone 'America/Chicago')::date >= (now() at time zone 'America/Chicago')::date
union all select 20, 'offered in the next 4 weeks at ' || location_id || '. Compare with Schedule', null, string_agg(line, '; ' order by line)
  from (select location_id, btrim(title) || ', ages ' || age_min || coalesce(' to ' || age_max, ' and up') || ', ' || min(capacity) || ' spots, ' || count(*) || ' classes' as line
          from class_sessions where trial_open and status = 'scheduled' and starts_at between now() and now() + interval '28 days' and location_id in ('waunakee', 'eastmad', 'verona', 'deforest')
         group by location_id, btrim(title), age_min, age_max) x group by location_id
order by 1, 2;
