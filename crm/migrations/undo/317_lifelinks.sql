-- Undo 317: the lifelinks switch and its table go. Every nomination, with who approved it and which clips
-- were handed out, is deleted with it, so copy the table first if it should be kept.
-- No student, class, belt, badge, membership or payment changes. Every other switch and its name stay.
-- Safe to run twice.
drop table if exists lifelink_nominations;

do $$
declare
  keys text[];
  def text;
begin
  delete from crm_feature_flags where key in ('lifelinks');
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is null then return; end if;
  keys := array(select k from (select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1] as k union select key from crm_feature_flags) names
                 where k not in ('lifelinks'));
  execute 'alter table crm_feature_flags drop constraint crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;
