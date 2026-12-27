-- Per-school waiver wording for the trial class and LVLUP membership waivers,
-- and a longer waiver body so a school can publish its full text.
--
-- Numbered 240. Open pull request 420 uses 232. This file does not use 156.
-- Additive. Existing versions stay, with location_id empty, and keep covering
-- every school that has not published its own wording. Signed copies are not
-- rewritten. Nobody is asked to sign again. Waiver checks are not changed.
-- No waiver text is inserted here.

alter table waiver_template_versions
  add column if not exists location_id text references locations (id);

alter table waiver_template_versions
  drop constraint if exists waiver_template_versions_template_code_version_number_key;

do $$
declare
  con text;
begin
  for con in
    select c.conname
      from pg_constraint c
     where c.conrelid = 'waiver_template_versions'::regclass
       and c.contype = 'c'
       and pg_get_constraintdef(c.oid) like '%char_length(body)%'
  loop
    execute format('alter table waiver_template_versions drop constraint %I', con);
  end loop;
end $$;

alter table waiver_template_versions
  drop constraint if exists waiver_template_versions_body_len;

alter table waiver_template_versions
  add constraint waiver_template_versions_body_len
  check (char_length(body) between 8 and 20000);

alter table waiver_template_versions
  drop constraint if exists waiver_template_versions_school_chk;

alter table waiver_template_versions
  add constraint waiver_template_versions_school_chk
  check (
    location_id is null
    or (
      location_id in ('waunakee', 'eastmad', 'verona', 'deforest')
      and template_code in ('trial_class', 'lvlup_membership')
    )
  );

create unique index if not exists waiver_template_versions_scope_uidx
  on waiver_template_versions (template_code, coalesce(location_id, ''), version_number);

create index if not exists waiver_template_versions_school_idx
  on waiver_template_versions (template_code, location_id, version_number)
  where published;

do $$
declare
  con text;
begin
  for con in
    select c.conname
      from pg_constraint c
     where c.conrelid = 'waiver_signed_records'::regclass
       and c.contype = 'c'
       and pg_get_constraintdef(c.oid) like '%char_length(signed_text)%'
  loop
    execute format('alter table waiver_signed_records drop constraint %I', con);
  end loop;
end $$;

alter table waiver_signed_records
  drop constraint if exists waiver_signed_records_signed_text_len;

alter table waiver_signed_records
  add constraint waiver_signed_records_signed_text_len
  check (char_length(signed_text) between 8 and 40000);
