-- Go-live charge bookkeeping: one automatic retry, staff follow-up, and
-- idempotency for one-off / POS / refund / void. Voids join the member ledger.
--
-- This file is 112. 110 is binding waivers and 111 is scheduled cancellations.
--
-- Does not enable charging. Does not set live_billing_enabled. Does not set a
-- card fee, a bank fee, or a retry delay. Does not store a card or bank number.
--
-- Additive. No shipped table is dropped.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

alter table billing_charge_ledger
  add column if not exists automatic_retries integer not null default 0;
alter table billing_charge_ledger
  add column if not exists needs_staff boolean not null default false;
alter table billing_charge_ledger
  add column if not exists retry_on date;
alter table billing_charge_ledger
  add column if not exists discount_cents integer not null default 0;
alter table billing_charge_ledger
  add column if not exists fee_cents integer not null default 0;

alter table billing_charge_ledger drop constraint if exists billing_charge_ledger_retries_chk;
alter table billing_charge_ledger
  add constraint billing_charge_ledger_retries_chk
  check (automatic_retries between 0 and 1);

comment on column billing_charge_ledger.automatic_retries is
  'How many automatic retries have been claimed for this period. 0 after the first decline. 1 once that single retry starts. The charge run does not claim a third attempt.';

comment on column billing_charge_ledger.needs_staff is
  'True when the one automatic retry was used, or when no retry delay is configured. Staff follow up. The run does not charge the period again.';

comment on column billing_charge_ledger.retry_on is
  'America/Chicago date of the one automatic retry. Null when the delay is not configured or the period is not waiting on a retry.';

-- A void is a full reversal of an unsettled transaction. A partial return stays
-- a refund. The original transaction id is required, same as a refund.
do $$
declare r record;
begin
  -- The original kind check is inline, so Postgres names it itself and prints
  -- it as "kind = ANY (ARRAY[...])" rather than "kind in (...)".
  for r in
    select con.conname
    from pg_constraint con
    where con.conrelid = 'account_adjustments'::regclass
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%refund%'
      and pg_get_constraintdef(con.oid) ilike '%credit%'
      and pg_get_constraintdef(con.oid) ilike '%adjustment%'
      and pg_get_constraintdef(con.oid) not ilike '%original_trans_id%'
  loop
    execute format('alter table account_adjustments drop constraint %I', r.conname);
  end loop;
end $$;

alter table account_adjustments
  add constraint account_adjustments_kind_check
  check (kind in ('refund', 'credit', 'adjustment', 'void'));

alter table account_adjustments drop constraint if exists account_adjustments_refund_ref_chk;
alter table account_adjustments
  add constraint account_adjustments_refund_ref_chk
  check (
    (kind in ('refund', 'void') and original_trans_id is not null)
    or (kind not in ('refund', 'void') and original_trans_id is null)
  );

alter table account_adjustments drop constraint if exists account_adjustments_gateway_ref_chk;
alter table account_adjustments
  add constraint account_adjustments_gateway_ref_chk
  check (gateway_trans_id is null or kind in ('refund', 'void'));

create table if not exists billing_gateway_claims (
  idempotency_key text primary key,
  kind text not null check (kind in ('charge', 'refund', 'void')),
  location_id text not null references locations (id),
  amount_cents integer not null check (amount_cents > 0),
  invoice_number text not null,
  status text not null check (status in ('pending', 'approved', 'declined', 'voided', 'error')),
  gateway_trans_id text,
  ref_trans_id text,
  attempt_count integer not null default 0 check (attempt_count between 0 and 2),
  automatic_retries integer not null default 0 check (automatic_retries between 0 and 1),
  needs_staff boolean not null default false,
  staff_reason text,
  retry_on date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (idempotency_key ~ '^[A-Za-z0-9:_-]{8,80}$'),
  check (char_length(invoice_number) between 1 and 40)
);

comment on table billing_gateway_claims is
  'Idempotency for one-off, POS, refund, and void gateway calls. Inserted pending before Authorize.net is called. Replaying an approved or pending key does not call the gateway again. No card or bank account number is stored.';

create index if not exists billing_gateway_claims_location_idx
  on billing_gateway_claims (location_id, created_at);

alter table billing_gateway_claims enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on billing_gateway_claims from anon, authenticated';
  end if;
end $$;
