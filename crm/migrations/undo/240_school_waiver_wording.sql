-- Takes back 240_school_waiver_wording.sql. Not run by migrate.
-- Stops if any school has published its own wording, or any waiver body is longer than 8,000.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from waiver_template_versions where location_id is not null) then
    raise exception 'STOP: a school has its own waiver wording. Keep those versions.';
  end if;
  if exists (select 1 from waiver_template_versions where char_length(body) > 8000) then
    raise exception 'STOP: a waiver is longer than 8,000 characters.';
  end if;
  if exists (select 1 from waiver_signed_records where char_length(signed_text) > 24000) then
    raise exception 'STOP: a signed copy is longer than the old limit.';
  end if;
end $guard$;

drop index if exists waiver_template_versions_school_idx;
drop index if exists waiver_template_versions_scope_uidx;

alter table waiver_template_versions drop constraint if exists waiver_template_versions_school_chk;
alter table waiver_template_versions drop constraint if exists waiver_template_versions_body_len;
alter table waiver_template_versions
  add constraint waiver_template_versions_body_len
  check (char_length(body) between 8 and 8000);
alter table waiver_template_versions
  add constraint waiver_template_versions_template_code_version_number_key
  unique (template_code, version_number);
alter table waiver_template_versions drop column if exists location_id;

alter table waiver_signed_records drop constraint if exists waiver_signed_records_signed_text_len;
alter table waiver_signed_records
  add constraint waiver_signed_records_signed_text_len
  check (char_length(signed_text) between 8 and 24000);

commit;
