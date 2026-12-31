-- Undo 311: the private_lessons_online switch, its settings, the uploaded instructor pictures, the
-- list of moved lessons, the copy of the staff schedule and the picked clock record of an instructor go. Turn the switch off and publish the Worker before this one first.
-- No lesson time, sign-up, payment or instructor is changed. An instructor whose picture was uploaded
-- keeps the address in photo_url; it answers "not found" after this, and the app shows initials.
-- Safe to run twice.
drop index if exists events_instructor_day_idx;
drop table if exists private_lesson_moves;
drop table if exists private_lesson_schedule_copy;
alter table private_lesson_instructors drop column if exists clock_staff_id;
drop table if exists private_lesson_photos;
drop table if exists private_lesson_settings;
do $$
declare
  keys text[];
  def text;
begin
  delete from crm_feature_flags where key in ('private_lessons_online');
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is null then return; end if;
  keys := array(select k from (select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1] as k union select key from crm_feature_flags) names
                 where k not in ('private_lessons_online'));
  execute 'alter table crm_feature_flags drop constraint crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;
