-- Takes back 283_lead_profiles.sql. Not run by migrate: this folder is only for undoing by hand.
--
-- To stop a part, turn its switch off instead. Nothing here has to be undone for the old Worker.
-- What is lost: every date of birth saved on a lead, and which lead each merged lead went into.
-- It stops, and changes nothing, while a switch is on, or while a birth date or a merge is stored,
-- unless you say:
--   set lead_profiles.drop = 'yes';
-- Safe to run twice.

begin;
set local lock_timeout = '5s';

do $guard$
declare
  kept boolean := false;
begin
  if exists (select 1 from crm_feature_flags where enabled and key in ('lead_birth_date', 'lead_profile_edit', 'lead_merge')) then
    raise exception 'Keep 283. One of its switches is on. Turn it off first.';
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'leads' and column_name = 'merged_into_id') then
    execute 'select exists (select 1 from leads where birth_date is not null or merged_into_id is not null)' into kept;
  end if;
  if kept and coalesce(current_setting('lead_profiles.drop', true), '') <> 'yes' then
    raise exception 'STOP: a lead has a date of birth or was merged. See the top of this file.';
  end if;
end $guard$;

drop index if exists leads_merged_into_idx;
alter table leads drop constraint if exists leads_merged_chk;
alter table leads drop constraint if exists leads_merged_into_fkey;
alter table leads drop constraint if exists leads_birth_date_chk;
alter table leads drop column if exists merged_by, drop column if exists merged_at, drop column if exists merged_into_id, drop column if exists birth_date;

delete from crm_feature_flags where key in ('lead_birth_date', 'lead_profile_edit', 'lead_merge');

-- Every other name the check allows stays allowed.
do $$
declare
  def text;
  quoted text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    select string_agg(quote_literal(k), ', ' order by k) into quoted from (
      select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1] as k union select key from crm_feature_flags
    ) as names where k <> all (array['lead_birth_date', 'lead_profile_edit', 'lead_merge']);
    execute 'alter table crm_feature_flags drop constraint crm_feature_flags_key_check';
    execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
  end if;
end $$;

delete from schema_migrations where name = '283_lead_profiles.sql';
commit;
