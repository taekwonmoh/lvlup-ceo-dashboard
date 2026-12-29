-- 283: lead profiles. A birth date on a lead, a mark on a lead that was merged into another, and three switches.
--
-- Additive and idempotent. Safe to run twice, and safe to apply before or after the new Worker:
-- the old Worker reads none of this, and the new one checks that the columns are there before it
-- reads them. No row that is there is changed. Nothing is sent, charged, or deleted.
-- Every switch starts off:
--   lead_birth_date    Add a lead asks for the date of birth in place of the age, and saves it.
--   lead_profile_edit  staff may change a lead's details, add a note, and close or reopen a lead.
--   lead_merge         an owner or a manager may merge two leads that are the same person.
-- Numbered 283: 275 through 282 are kept for other work.

-- The key check is widened, never narrowed, as in 262.
do $$
declare
  keys text[];
  known text[] := array['lead_birth_date', 'lead_profile_edit', 'lead_merge'];
  def text;
  quoted text;
begin
  select coalesce(array_agg(distinct key), '{}') into keys from crm_feature_flags;
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  -- Without a check every key is allowed already, and adding one could shut a key out.
  if def is not null then
    keys := keys || array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]);
    select string_agg(quote_literal(k), ', ' order by k) into quoted from (select distinct k from unnest(known || keys) as k) as names;
    execute 'alter table crm_feature_flags drop constraint crm_feature_flags_key_check';
    execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
  end if;
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('lead_birth_date', false, 'Add a lead asks for the date of birth in place of the age, and saves it.'),
  ('lead_profile_edit', false, 'Staff may change a lead''s details, add a note to a lead, and close or reopen a lead.'),
  ('lead_merge', false, 'An owner or a manager may merge two leads that are the same person.')
on conflict (key) do nothing;

-- A date of birth. The age box stays: an older lead has only an age.
alter table leads add column if not exists birth_date date;
-- A lead that was merged into another one is kept, and points at the lead that was kept.
alter table leads add column if not exists merged_into_id uuid;
alter table leads add column if not exists merged_at timestamptz;
alter table leads add column if not exists merged_by text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'leads_birth_date_chk') then
    alter table leads add constraint leads_birth_date_chk check (birth_date is null or birth_date >= date '1900-01-01');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'leads_merged_into_fkey') then
    alter table leads add constraint leads_merged_into_fkey foreign key (merged_into_id) references leads (id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'leads_merged_chk') then
    alter table leads add constraint leads_merged_chk check (
      (merged_into_id is null and merged_at is null and merged_by is null)
      or (merged_into_id is not null and merged_into_id <> id and merged_at is not null));
  end if;
end $$;

create index if not exists leads_merged_into_idx on leads (merged_into_id) where merged_into_id is not null;
