-- Payment receipts, decline notices, and staff refunds.
--
-- Numbered 141. Additive. Does not enable a feature flag, does not charge,
-- and does not send mail. Apply to the TEST CRM database only when reviewing
-- this change. Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd.
--
-- The retry cap was 1 (one automatic retry). The configurable schedule
-- (BILLING_RETRY_DAYS, default 3,7) needs a second retry, so the checks
-- widen. The charge run still uses one retry until PAYMENT_DUNNING_ENABLED
-- is 1.

alter table billing_charge_ledger drop constraint if exists billing_charge_ledger_retries_chk;
alter table billing_charge_ledger
  add constraint billing_charge_ledger_retries_chk
  check (automatic_retries between 0 and 8);

alter table billing_charge_ledger
  add column if not exists first_failed_on date;

alter table billing_charge_ledger
  add column if not exists refunded_cents integer not null default 0;

alter table billing_gateway_claims drop constraint if exists billing_gateway_claims_automatic_retries_check;
alter table billing_gateway_claims drop constraint if exists billing_gateway_claims_attempt_count_check;

do $$
declare r record;
begin
  for r in
    select con.conname
    from pg_constraint con
    where con.conrelid = 'billing_gateway_claims'::regclass
      and con.contype = 'c'
      and (
        pg_get_constraintdef(con.oid) ilike '%automatic_retries%'
        or pg_get_constraintdef(con.oid) ilike '%attempt_count%'
      )
  loop
    execute format('alter table billing_gateway_claims drop constraint %I', r.conname);
  end loop;
end $$;

alter table billing_gateway_claims
  add constraint billing_gateway_claims_automatic_retries_check
  check (automatic_retries between 0 and 8);
alter table billing_gateway_claims
  add constraint billing_gateway_claims_attempt_count_check
  check (attempt_count between 0 and 12);

alter table billing_gateway_claims
  add column if not exists first_failed_on date;

alter table billing_dunning
  add column if not exists member_id uuid,
  add column if not exists amount_cents integer,
  add column if not exists decline_reason text,
  add column if not exists description text,
  add column if not exists card_brand text,
  add column if not exists card_last4 text,
  add column if not exists last_notice_at timestamptz;

alter table invoices
  add column if not exists refunded_cents integer not null default 0;

alter table charges
  add column if not exists refunded_cents integer not null default 0;

-- A refund reduces collected revenue. A void does the same for an unsettled charge.
do $$
declare cname text;
begin
  for cname in
    select c.conname
    from pg_constraint c
    where c.conrelid = 'public.ledger_entries'::regclass
      and c.contype = 'c'
      and pg_get_constraintdef(c.oid) ilike '%source_type%'
  loop
    execute format('alter table public.ledger_entries drop constraint %I', cname);
  end loop;
end $$;

alter table ledger_entries drop constraint if exists ledger_entries_source_type_chk;
alter table ledger_entries add constraint ledger_entries_source_type_chk
  check (source_type in (
    'membership', 'payment', 'event_registration', 'private_lesson', 'retail', 'party',
    'tuition_credit', 'referral_reward', 'rollover', 'refund', 'void'
  ));

create table if not exists billing_staff_tasks (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  member_id uuid,
  invoice_number text not null,
  title text not null,
  body text not null,
  status text not null default 'open' check (status in ('open', 'done')),
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  unique (idempotency_key)
);

create index if not exists billing_staff_tasks_location_idx
  on billing_staff_tasks (location_id, status);

alter table billing_staff_tasks enable row level security;

create table if not exists member_activity (
  id uuid primary key default gen_random_uuid(),
  member_id uuid,
  family_id uuid,
  location_id text references locations (id),
  kind text not null check (kind in ('receipt', 'refund_receipt', 'payment_failed')),
  summary text not null check (char_length(summary) between 1 and 240),
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  unique (idempotency_key)
);

create index if not exists member_activity_member_idx
  on member_activity (member_id, created_at desc);

alter table member_activity enable row level security;

comment on table billing_staff_tasks is
  'School desk task for a failed payment. One row per invoice. No card number and no phone.';

comment on table member_activity is
  'Short history line for a receipt or a decline notice. No email address and no phone.';
