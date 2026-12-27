-- Public membership checkout. One row per idempotency key so a double click or a
-- retry cannot charge twice. No card number is stored.
-- Numbered 233. 224 through 231 are reserved by other work, and 232 is used by
-- another open pull request. Additive. Does not charge by itself.
-- The checkout switch lives in crm_feature_flags and stays off.

alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check;
alter table crm_feature_flags add constraint crm_feature_flags_key_check
  check (key in ('profile_edit', 'member_self_edit', 'public_enroll_checkout'));

insert into crm_feature_flags (key, enabled, note) values
  ('public_enroll_checkout', false, 'Public membership checkout stays off until the owner turns it on.')
on conflict (key) do nothing;

create table if not exists public_enroll_checkouts (
  idempotency_key text primary key,
  location_id text not null,
  email text not null,
  child_name text not null default '',
  status text not null check (status in ('pending', 'charged', 'declined', 'unclear', 'failed', 'reconcile')),
  amount_cents integer not null check (amount_cents >= 0),
  transaction_id text,
  response jsonb,
  intro_follow_up boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists public_enroll_checkouts_student_idx
  on public_enroll_checkouts (location_id, lower(email), lower(child_name), status);

create unique index if not exists public_enroll_checkouts_open_student_idx
  on public_enroll_checkouts (location_id, lower(email), lower(child_name))
  where status in ('pending', 'unclear', 'reconcile');

alter table public_enroll_checkouts enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on public_enroll_checkouts from anon, authenticated';
  end if;
end $$;
