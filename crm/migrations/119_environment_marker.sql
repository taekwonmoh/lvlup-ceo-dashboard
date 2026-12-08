-- Test-project marker. The loader refuses to write when this row is absent.
-- The host allow-list still refuses every project other than fzsnmkcayqhwsvicwppb.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

create table if not exists crm_private.environment_marker (
  kind text primary key,
  note text not null default '',
  created_at timestamptz not null default now(),
  check (kind = 'test_copy')
);

insert into crm_private.environment_marker (kind, note)
values ('test_copy', 'CRM test project marker')
on conflict (kind) do nothing;

comment on table crm_private.environment_marker is
  'Present on the test copy. A commit refuses to write when kind test_copy is missing.';
