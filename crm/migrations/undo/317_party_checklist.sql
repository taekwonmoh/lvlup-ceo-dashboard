-- Undo 317: the party checklist tables and its two switches go. Checklist rows are deleted
-- with the tables, so copy them first if they should be kept. No party booking, payment, or
-- guest row changes. Every other switch and its name stay. Safe to run twice.
drop table if exists party_checklist_steps;
drop table if exists party_checklist_runs;

do $$
declare
  keys text[];
  def text;
begin
  delete from crm_feature_flags where key in ('party_checklist', 'party_checklist_slack');
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is null then return; end if;
  keys := array(select k from (select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1] as k union select key from crm_feature_flags) names
                 where k not in ('party_checklist', 'party_checklist_slack'));
  execute 'alter table crm_feature_flags drop constraint crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;
