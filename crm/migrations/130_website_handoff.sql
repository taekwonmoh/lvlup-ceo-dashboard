-- Website handoff tables for the GymDesk links the public sites still use.
-- Numbered 130. The next migration must be 131_*.
-- 129 is crm/migrations/129_due_line_method_fallback.sql. The test copy already
-- recorded that filename, so this file keeps a new name and the runner applies it.
-- Apply only on the CRM test copy. Do not apply this file to Supabase project
-- xxyndswrierztzdbjvrd or any other live database. Do not deploy it.
-- These tables do not store a card number. Checkout rows stay sandbox.
-- Every statement is idempotent (create table if not exists, enable row level
-- security, revoke). A second run does not change an existing table.

create table if not exists website_contact_messages (
  id uuid primary key default gen_random_uuid(),
  location_id text not null,
  guardian_name text not null,
  email text not null,
  message text not null,
  about text,
  created_at timestamptz not null default now()
);

create table if not exists website_roster_batches (
  id uuid primary key default gen_random_uuid(),
  location_id text not null,
  source text not null,
  row_count integer not null,
  note text,
  created_at timestamptz not null default now()
);

create table if not exists website_roster_rows (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references website_roster_batches (id),
  location_id text not null,
  first_name text not null,
  last_name text not null,
  joined_on date,
  status text not null,
  created_at timestamptz not null default now()
);

create table if not exists website_checkout_intents (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  location_id text not null,
  sku text not null,
  amount_cents integer not null,
  email text not null,
  charged boolean not null default false,
  sandbox boolean not null default true,
  transaction_id text,
  created_at timestamptz not null default now(),
  check (charged = false or sandbox = true)
);

create table if not exists website_finance_snapshot (
  month_key text not null,
  location_id text not null,
  expected_billing_cents integer,
  collected_cents integer,
  pending_cents integer,
  paying_members integer,
  is_partial boolean not null default false,
  as_of date,
  primary key (month_key, location_id)
);

comment on table website_finance_snapshot is
  'CRM aggregates for the dashboard finance page. Empty until billing writes them. Not a GymDesk export.';

alter table website_contact_messages enable row level security;
alter table website_roster_batches enable row level security;
alter table website_roster_rows enable row level security;
alter table website_checkout_intents enable row level security;
alter table website_finance_snapshot enable row level security;

revoke all on table website_contact_messages from anon, authenticated;
revoke all on table website_roster_batches from anon, authenticated;
revoke all on table website_roster_rows from anon, authenticated;
revoke all on table website_checkout_intents from anon, authenticated;
revoke all on table website_finance_snapshot from anon, authenticated;
