-- 3. Changes nothing. Run right after migrations 187 and 188. It stops with an error when something is not as planned.
do $$
declare
  n int;
  bad text;
begin
  select count(*) into n from first_class_settings where location_id in ('waunakee', 'eastmad', 'verona', 'deforest');
  if n <> 4 or (select count(*) from first_class_settings) <> 4 then raise exception 'STOP: expected 4 schools in first_class_settings, found %.', n; end if;
  if exists (select 1 from first_class_settings where booking_on or messages <> '{}'::jsonb) then raise exception 'STOP: a school or a message is on. Everything must start off.'; end if;
  -- Verona is not in this list. Its new classes come in step 4.
  select string_agg(l.id, ', ') into bad from locations l where l.id in ('waunakee', 'eastmad', 'deforest')
     and not exists (select 1 from class_sessions s where s.location_id = l.id and s.trial_open and s.status = 'scheduled' and s.starts_at between now() and now() + interval '28 days');
  if bad is not null then raise exception 'STOP: no first class is marked in the next 4 weeks at %.', bad; end if;
  if exists (select 1 from class_sessions where trial_open and trial_program is null and location_id in ('waunakee', 'eastmad', 'verona', 'deforest') and (starts_at at time zone 'America/Chicago')::date >= (now() at time zone 'America/Chicago')::date) then
    raise exception 'STOP: a coming class is marked without a class type.';
  end if;
  raise notice 'OK: four schools, everything off, first classes marked.';
end $$;

-- What families will be offered, by school. Compare it with Schedule.
select location_id as school, title, trial_program as type, age_min, age_max, min(capacity) as spots, count(*) as classes_in_4_weeks
  from class_sessions where trial_open and status = 'scheduled' and starts_at between now() and now() + interval '28 days' and location_id in ('waunakee', 'eastmad', 'verona', 'deforest')
 group by 1, 2, 3, 4, 5 order by 1, 2;
