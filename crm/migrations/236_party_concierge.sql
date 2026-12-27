-- Party concierge jobs for Kiki. The switch is added in 242 and stays off.
-- Turning it on records the start time so older parties are not queued.
--
-- Numbered 236, reserved for birthday-party work.
-- Additive. The CRM does not create TinyURL links and does not send the host email.

alter table party_bookings add column if not exists party_title text;

create table if not exists crm_party_concierge (
  booking_id uuid primary key references party_bookings (id),
  status text not null default 'queued',
  claimed_by text,
  claimed_until timestamptz,
  short_url text,
  short_alias text,
  email_state text not null default 'unsent',
  email_error text,
  emailed_at timestamptz,
  updated_at timestamptz not null default now(),
  check (status in ('queued', 'claimed', 'linked', 'done', 'failed', 'skipped')),
  check (email_state in ('unsent', 'sending', 'sent', 'failed', 'needs_review'))
);

alter table crm_party_concierge add column if not exists claim_token text;
alter table crm_party_concierge add column if not exists approved_by text;
alter table crm_party_concierge add column if not exists approved_at timestamptz;
alter table crm_party_concierge add column if not exists approved_to text;
alter table crm_party_concierge add column if not exists approved_link text;
alter table crm_party_concierge add column if not exists approved_content text;

create index if not exists crm_party_concierge_status_idx
  on crm_party_concierge (status, email_state);

create table if not exists crm_party_concierge_settings (
  id boolean primary key default true check (id),
  since timestamptz
);

insert into crm_party_concierge_settings (id, since) values (true, null)
on conflict (id) do nothing;

-- Record the start time when the switch is turned on, not on the first bot request.
create or replace function crm_party_concierge_mark_since() returns trigger
language plpgsql
as $$
begin
  if new.key = 'party_concierge' and new.enabled and (tg_op = 'INSERT' or old.enabled is distinct from true) then
    update crm_party_concierge_settings set since = coalesce(since, now()) where id = true;
  end if;
  return new;
end $$;

drop trigger if exists crm_party_concierge_since on crm_feature_flags;
create trigger crm_party_concierge_since
  after insert or update of enabled on crm_feature_flags
  for each row execute function crm_party_concierge_mark_since();

alter table crm_party_concierge enable row level security;
alter table crm_party_concierge_settings enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on crm_party_concierge, crm_party_concierge_settings from anon, authenticated';
  end if;
end $$;
