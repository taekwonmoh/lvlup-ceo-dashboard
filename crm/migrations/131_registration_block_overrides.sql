-- Staff override when a past-due or no-card member is booked anyway.
-- The reason is required. The row stores the member id and the reason code,
-- not a name, a card, or a bank account.
-- Numbered 131. 129 is the due-line fallback and the website handoff.
-- 130 is reserved for the website-handoff renumber. The next migration must be 132_*.
-- RLS is on. No client policy is created.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

create table if not exists registration_block_overrides (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members (id),
  family_id uuid references families (id),
  location_id text not null references locations (id),
  target_kind text not null,
  target_id uuid not null,
  reasons text[] not null,
  amount_cents integer not null default 0,
  staff_reason text not null,
  actor_role text not null,
  actor_email text not null,
  created_at timestamptz not null default now(),
  constraint registration_block_overrides_kind_chk check (target_kind in ('class', 'event')),
  constraint registration_block_overrides_reasons_chk check (
    cardinality(reasons) >= 1
    and reasons <@ array['past_due', 'no_payment_method']::text[]
  ),
  constraint registration_block_overrides_amount_chk check (amount_cents >= 0),
  constraint registration_block_overrides_reason_len_chk check (
    char_length(btrim(staff_reason)) between 8 and 500
  ),
  constraint registration_block_overrides_actor_chk check (
    char_length(btrim(actor_role)) between 1 and 40
    and char_length(btrim(actor_email)) between 3 and 200
  )
);

create index if not exists registration_block_overrides_member_idx
  on registration_block_overrides (member_id, created_at desc);

comment on table registration_block_overrides is
  'A staff override that booked a member who was past due or had no usable saved payment method. The reason is required. No card or bank number is stored.';

alter table registration_block_overrides enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on registration_block_overrides from anon, authenticated';
  end if;
end $$;
