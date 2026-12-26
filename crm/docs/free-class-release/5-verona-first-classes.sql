-- FILE 5. Verona's first classes at the new times, from January 2 to August 31, 2027. After file 4.
-- It adds 12 weekly first classes and their 414 classes on the calendar, 30 minutes each, beside the regular class at the same time.
-- 2 spots each, 1 for Mini Tigers. Days the school is closed come out canceled, the same way the app does it.
-- It also ends the old first class series on January 1, and marks the 380 canceled old classes as ours, so a GymDesk class load can never bring them back.
-- Running it again changes nothing. It also works after its undo. Any number that is off stops it, and then nothing is saved.
-- Paste the whole file and press Run. The answer must be 12 rows, January 4 to 9, all "scheduled".
begin;
set local role crm_owner;
set local lock_timeout = '8s';
set local statement_timeout = '120s';
do $$
declare
  first_day constant date := '2027-01-02';
  last_day constant date := '2027-08-31';
  old_canceled constant int := 380;
  n int;
begin
  perform pg_advisory_xact_lock(hashtext('verona first classes 2027'));
  create temporary table v (dow int, at time, title text, prog text, lo int, hi int, spots int, program text) on commit drop;
  insert into v values
    (1, '16:15', 'First Class: Mini-Tigers (ages 3-4)', 'mini_tigers', 3, 4, 1, 'mini_tigers'),
    (1, '16:50', 'First Class: Tigers (ages 4-7)', 'tigers', 4, 7, 2, 'tigers'),
    (1, '17:25', 'First Class: Beginners (ages 8+)', 'beginners', 8, null, 2, 'taekwondo'),
    (2, '16:45', 'First Class: Tigers (ages 4-7)', 'tigers', 4, 7, 2, 'tigers'),
    (3, '16:20', 'First Class: Mini-Tigers (ages 3-4)', 'mini_tigers', 3, 4, 1, 'mini_tigers'),
    (3, '16:55', 'First Class: Beginners (ages 8+)', 'beginners', 8, null, 2, 'taekwondo'),
    (3, '17:45', 'First Class: Tigers (ages 4-7)', 'tigers', 4, 7, 2, 'tigers'),
    (3, '19:05', 'First Class - Adults (18+)', 'adults', 18, null, 2, 'taekwondo'),
    (4, '16:30', 'First Class: Tigers (ages 4-7)', 'tigers', 4, 7, 2, 'tigers'),
    (4, '17:05', 'First Class: Beginners (ages 8+)', 'beginners', 8, null, 2, 'taekwondo'),
    (6, '09:30', 'First Class: Tigers (ages 4-7)', 'tigers', 4, 7, 2, 'tigers'),
    (6, '10:05', 'First Class: Beginners (ages 8+)', 'beginners', 8, null, 2, 'taekwondo');

  -- Two retired Saturday series of the old timetable start on the same day. They are not active, so they do not count.
  select count(*) into n from class_templates where location_id = 'verona' and trial_open and active and starts_on = first_day;
  if n = 12 then
    raise notice 'Already done. Nothing was changed.';
    return;
  elsif n > 0 then
    raise exception 'STOP: % new first class series are here already. Expected none or 12.', n;
  end if;

  -- Every new first class sits beside a regular class at the same time.
  select count(*) into n from v where exists (
    select 1 from class_sessions s where s.location_id = 'verona' and s.status = 'scheduled' and not s.trial_open
       and extract(dow from s.starts_at at time zone 'America/Chicago') = v.dow and (s.starts_at at time zone 'America/Chicago')::time = v.at
       and (s.starts_at at time zone 'America/Chicago')::date between first_day and first_day + 27);
  if n <> 12 then raise exception 'STOP: only % of the 12 times have a regular class at Verona in January. The timetable is not the one this was written for.', n; end if;

  select count(*) into n from class_sessions where location_id = 'verona' and status = 'scheduled' and (trial_open or title ~* '\m(1st|first|trial)\M')
     and (starts_at at time zone 'America/Chicago')::date >= first_day;
  if n <> 0 then raise exception 'STOP: % old first classes still run at Verona from January 2. Expected none.', n; end if;

  update class_sessions set desk_edited_at = now()
   where location_id = 'verona' and status = 'cancelled' and desk_edited_at is null and title ~* '\m(1st|first|trial|intro)\M' and (starts_at at time zone 'America/Chicago')::date >= first_day;
  get diagnostics n = row_count;
  -- None left to mark is right too, when this file ran before and was taken back.
  if n = 0 and (select count(*) from class_sessions where location_id = 'verona' and status = 'cancelled' and desk_edited_at is not null and title ~* '\m(1st|first|trial|intro)\M'
                   and (starts_at at time zone 'America/Chicago')::date >= first_day) >= old_canceled then
    n := old_canceled;
  end if;
  if n <> old_canceled then raise exception 'STOP: % canceled old first classes at Verona. Expected %.', n, old_canceled; end if;

  update class_templates set ends_on = first_day - 1, desk_edited_at = now()
   where location_id = 'verona' and (trial_open or title ~* '\m(1st|first|trial)\M') and coalesce(starts_on, first_day - 1) < first_day and (ends_on is null or ends_on >= first_day);

  insert into class_templates (location_id, program, title, weekday, weekdays, start_local, duration_min, capacity, age_min, age_max, starts_on, ends_on, active, trial_open, trial_program, desk_edited_at)
  select 'verona', v.program::program_code, v.title, v.dow, array[v.dow]::smallint[], v.at, 30, v.spots, v.lo, v.hi, first_day, last_day, true, true, v.prog, now() from v;

  -- The same columns the app fills in when a weekly class is put on the calendar (addSessions in src/class-schedule.ts).
  insert into class_sessions
    (template_id, location_id, title, starts_at, ends_at, capacity, status, program, waitlist_capacity, age_min, age_max, occurrence_on, credit_weight, credit_program,
     fee_mode, price_cents, drop_in_cents, session_kind, book_open_hours, book_close_min, cancel_cutoff_min, cancelled_at, cancel_reason, cancelled_closure_id, desk_edited_at, trial_open, trial_program)
  select t.id, t.location_id, t.title, (d.on_day + t.start_local) at time zone 'America/Chicago', ((d.on_day + t.start_local) at time zone 'America/Chicago') + make_interval(mins => t.duration_min),
         t.capacity, case when shut.id is null then 'scheduled' else 'cancelled' end, t.program, t.waitlist_capacity, t.age_min, t.age_max, d.on_day, t.credit_weight, t.credit_program,
         t.fee_mode, t.price_cents, t.drop_in_cents, t.session_kind, t.book_open_hours, t.book_close_min, t.cancel_cutoff_min,
         case when shut.id is null then null else now() end, shut.note, shut.id, now(), t.trial_open, t.trial_program
    from class_templates t
    join lateral (select g::date as on_day from generate_series(first_day::timestamp, last_day::timestamp, interval '1 day') g where extract(dow from g) = t.weekday) d on true
    left join lateral (
      select c.id, c.note from class_closures c where c.closed_on = d.on_day and c.template_id is null and (c.location_id is null or c.location_id = t.location_id) order by c.created_at limit 1
    ) shut on true
   where t.location_id = 'verona' and t.trial_open and t.active and t.starts_on = first_day;
  get diagnostics n = row_count;
  if n <> 414 then raise exception 'STOP: % classes would go on the calendar. Expected 414.', n; end if;
  raise notice 'OK: 12 weekly first classes and 414 classes added at Verona.';
end $$;
commit;

select to_char(starts_at at time zone 'America/Chicago', 'Dy Mon DD, HH12:MI AM') as class_time, title, capacity as spots, status
  from class_sessions where template_id in (select id from class_templates where location_id = 'verona' and trial_open and active and starts_on = '2027-01-02')
   and (starts_at at time zone 'America/Chicago')::date between '2027-01-04' and '2027-01-09' order by starts_at;
