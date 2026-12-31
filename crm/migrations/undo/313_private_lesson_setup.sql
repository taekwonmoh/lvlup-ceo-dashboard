-- Undo 313: the private_lesson_setup switch, the list of lesson times added on My lessons, and what
-- families saw of each instructor before setup go. Turn the switch off and publish the Worker before
-- this one first.
-- Careful while private_lessons_online is off: after this, families see every lesson time that was
-- added on My lessons, and the picture, bio, rate and schools as they are now. Cancel those times
-- first if they should not show. No lesson time, sign-up, payment or instructor is changed here.
-- Safe to run twice.
drop table if exists private_lesson_family_view;
drop table if exists private_lesson_desk_times;
do $$
declare
  keys text[];
  def text;
begin
  delete from crm_feature_flags where key in ('private_lesson_setup');
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is null then return; end if;
  keys := array(select k from (select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1] as k union select key from crm_feature_flags) names
                 where k not in ('private_lesson_setup'));
  execute 'alter table crm_feature_flags drop constraint crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;
