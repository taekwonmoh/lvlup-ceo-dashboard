-- Refunds from the payment history, a daily check for payments the bank took back,
-- staff notes that can be closed, and payment plans that remember which payment paid
-- each part.
--
-- Numbered 176. Builds on 170, which is the payments ledger.
-- Additive and idempotent. Safe to re-run. Does not charge, refund, send, or delete rows.
-- Safe to apply before the Worker is deployed: every new column is nullable or has a
-- default, and the older Worker never reads the new tables.
--
-- Both switches start OFF. An owner turns them on in Billing.

create table if not exists payment_controls (
  id smallint primary key default 1 check (id = 1),
  allow_card_refunds boolean not null default false,
  check_returns boolean not null default false,
  updated_by text,
  updated_at timestamptz not null default now()
);

insert into payment_controls (id) values (1) on conflict (id) do nothing;

comment on table payment_controls is
  'One row. allow_card_refunds lets an owner or manager send money back through Authorize.net. check_returns lets the daily job look for returned bank payments and disputes. Both start off.';

-- merchant_location_id is the Authorize.net account, so goninja_waunakee, not goninjaW.
create table if not exists payment_return_checks (
  merchant_location_id text primary key,
  checked_through timestamptz,
  last_run_at timestamptz not null default now(),
  problem text check (char_length(coalesce(problem, '')) <= 300)
);

comment on table payment_return_checks is
  'How far the daily returns check has read each Authorize.net account, and why the last read failed. No payment details.';

alter table billing_staff_tasks add column if not exists payment_ref uuid;
alter table billing_staff_tasks add column if not exists done_by text;
alter table billing_staff_tasks add column if not exists done_at timestamptz;

alter table installment_payments add column if not exists payment_ref uuid;
alter table installment_payments add column if not exists paid_on date;
comment on column installment_payments.payment_ref is
  'manual_payments.payment_ref of the payment staff took for this part. A plan never charges by itself.';

-- Finding every refund that was tried against one payment.
create index if not exists billing_gateway_claims_refund_of_idx
  on billing_gateway_claims ((detail->>'refundOf')) where kind in ('refund', 'void');
create index if not exists billing_gateway_claims_trans_idx
  on billing_gateway_claims (gateway_trans_id) where gateway_trans_id is not null;
create index if not exists billing_gateway_claims_invoice_idx
  on billing_gateway_claims (invoice_number);
create index if not exists manual_payments_invoice_idx
  on manual_payments (invoice_number) where invoice_number is not null;

alter table payment_controls enable row level security;
alter table payment_return_checks enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on payment_controls, payment_return_checks from anon, authenticated';
  end if;
end $$;
