-- One-off copies of selected class sessions. The switch is
-- crm_feature_flags.session_copy and stays off.
--
-- Numbered 235. 234 holds the switch. 236 is reserved for birthday-party work.
-- Additive. Copies never delete or overwrite a class already at the target
-- school, and they never copy bookings.

create table if not exists crm_session_copies (
  id uuid primary key default gen_random_uuid(),
  source_session_id uuid not null references class_sessions (id),
  target_session_id uuid not null references class_sessions (id),
  source_location_id text not null,
  target_location_id text not null,
  target_starts_at timestamptz not null,
  created_by text not null,
  created_at timestamptz not null default now(),
  unique (source_session_id, target_location_id, target_starts_at)
);

create index if not exists crm_session_copies_target_idx
  on crm_session_copies (target_location_id, target_starts_at);

alter table crm_session_copies enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on crm_session_copies from anon, authenticated';
  end if;
end $$;
