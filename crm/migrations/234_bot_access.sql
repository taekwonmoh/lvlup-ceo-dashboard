-- Scoped bot credentials and drafts. The switches are added in 242, after 241,
-- so a fresh database does not lose waiver_easy_sign.
--
-- Numbered 234. 224 through 231 are reserved. 232, 240, and 241 are already
-- applied in production. 233 is in open pull request 422.
--
-- Additive. Does not send a message, charge a card, or write Firebase.
-- See docs/crm/BOT-ACCESS.md.

create table if not exists crm_bot_credentials (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  token_prefix text not null,
  token_hash text not null unique,
  location_ids text[] not null,
  scopes text[] not null,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by text not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  check (char_length(name) between 1 and 80),
  check (char_length(token_prefix) between 8 and 24),
  check (token_hash ~ '^[0-9a-f]{64}$'),
  check (cardinality(location_ids) between 1 and 6),
  check (cardinality(scopes) between 1 and 20)
);

create index if not exists crm_bot_credentials_prefix_idx
  on crm_bot_credentials (token_prefix)
  where revoked_at is null;

create table if not exists crm_bot_audit (
  id uuid primary key default gen_random_uuid(),
  bot_id uuid not null references crm_bot_credentials (id),
  bot_name text not null,
  action text not null,
  location_id text,
  entity_type text,
  entity_id text,
  detail jsonb not null default '{}'::jsonb,
  at timestamptz not null default now()
);

create index if not exists crm_bot_audit_bot_idx on crm_bot_audit (bot_id, at desc);

create table if not exists crm_bot_drafts (
  id uuid primary key default gen_random_uuid(),
  bot_id uuid references crm_bot_credentials (id),
  created_by text not null,
  kind text not null,
  location_id text not null,
  status text not null default 'draft',
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  check (kind in ('inbox_reply', 'message', 'schedule', 'event', 'participant_email')),
  check (status in ('draft', 'discarded'))
);

create index if not exists crm_bot_drafts_school_idx on crm_bot_drafts (location_id, created_at desc);

alter table crm_bot_credentials enable row level security;
alter table crm_bot_audit enable row level security;
alter table crm_bot_drafts enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on crm_bot_credentials, crm_bot_audit, crm_bot_drafts from anon, authenticated';
  end if;
end $$;
