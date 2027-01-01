-- Undo 312: the achievements switch and its three tables go. Badges that were given, the reward list and
-- the reward settings are deleted with them, so copy those tables first if they should be kept.
-- No class, belt, event, membership or payment changes. Every other switch and its name stay.
-- Safe to run twice.
drop table if exists achievement_rewards;
drop table if exists member_achievement_stats;
drop table if exists member_achievements;

do $$
declare
  keys text[];
  def text;
begin
  delete from crm_feature_flags where key in ('achievements');
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is null then return; end if;
  keys := array(select k from (select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1] as k union select key from crm_feature_flags) names
                 where k not in ('achievements'));
  execute 'alter table crm_feature_flags drop constraint crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;
