-- Black belt progression targets from Mike Moh, 17 Dec 2026.
--
-- Numbered 150. 146, 148, and 149 are on main. 147 is reserved by an open
-- pull request. Additive. Does not charge, does not send, and does not
-- remove rows. Apply to the TEST CRM database only when reviewing this
-- change. Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd.
--
-- Default midterm targets become 36 / 75 / 115. grandfather_midterm_points
-- keeps 36 / 70 / 100 for a student who already held the current rank before
-- 2027-01-01 and already had points in that rank. The cutoff and the
-- current-degree point total are computed in the app from rank_start_on and
-- midterm dates. 3rd to 4th requires Legacy only. 5th degree and above stay
-- set with the instructor, so the tracker can store those ranks.

alter table degree_requirements
  add column if not exists grandfather_midterm_points integer;

comment on column degree_requirements.grandfather_midterm_points is
  'Point target kept for this degree when the student already held the rank before 2027-01-01 and already had midterm points in it. Null when this degree has no point target.';

update degree_requirements set
  tournaments = '["1 ATA-sanctioned tournament, including in-school, within 6 months of the test"]'::jsonb,
  grandfather_midterm_points = null
where canonical_id = 'songahm.red_black';

update degree_requirements set
  tournaments = '["Class B+ ATA tournament — Champion division","Class C (in-school) tournament — Champion division"]'::jsonb,
  midterm_points = 36,
  grandfather_midterm_points = 36
where canonical_id = 'songahm.bb1';

update degree_requirements set
  tournaments = '["1 Class B+ ATA tournament — Champion division","2 Class C (in-school) tournaments — Champion division"]'::jsonb,
  midterm_points = 75,
  grandfather_midterm_points = 70
where canonical_id = 'songahm.bb2';

update degree_requirements set
  tournaments = '["1 Class AA (Nationals) or Worlds — Champion division","2 Class C+ tournaments — Champion division"]'::jsonb,
  midterm_points = 115,
  grandfather_midterm_points = 100,
  team_gate = 'Legacy'
where canonical_id = 'songahm.bb3';

do $$
declare r record;
begin
  if to_regclass('public.black_belt_progress') is null then
    return;
  end if;
  for r in
    select con.conname
    from pg_constraint con
    where con.conrelid = 'black_belt_progress'::regclass
      and con.contype = 'c'
      and (
        pg_get_constraintdef(con.oid) ilike '%bb_rank%'
        or pg_get_constraintdef(con.oid) ilike '%canonical_rank_id%'
      )
  loop
    execute format('alter table black_belt_progress drop constraint %I', r.conname);
  end loop;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'black_belt_progress'::regclass
      and conname = 'black_belt_progress_bb_rank_check'
  ) then
    alter table black_belt_progress
      add constraint black_belt_progress_bb_rank_check
      check (bb_rank in ('red-black', '1st', '2nd', '3rd', '4d', '5th', '6th', '7th', '8th', '9th'));
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'black_belt_progress'::regclass
      and conname = 'black_belt_progress_canonical_rank_check'
  ) then
    alter table black_belt_progress
      add constraint black_belt_progress_canonical_rank_check
      check (canonical_rank_id is null or canonical_rank_id ~ '^songahm\.(red_black|bb[1-9])$');
  end if;
end $$;
