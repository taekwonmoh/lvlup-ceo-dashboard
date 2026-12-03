-- Per-charge ledger and per-school billing pause (double-charge protection).
--
-- billing_charge_runs (migration 028) is one JSON summary per merchant per day,
-- written after the batch, and a second run the same day overwrites it. A crash
-- after the gateway approves and before that write leaves the charge unrecorded.
-- This table is the write-ahead record: one row per membership and billing period,
-- inserted as 'pending' BEFORE the gateway call, then updated to 'charged' or
-- 'failed'. The unique key is (membership_id, period_on). A pending or charged
-- row blocks a second charge of that period. A failed row may be claimed again
-- on a later run (the dunning retry); it is not charged twice in the same claim.
--
-- The per-school kill switch is merchant_accounts.billing_paused. The charge run
-- also reads the existing live_billing_enabled column and the merchant
-- environment. A school is chargeable only when billing_paused is false,
-- live_billing_enabled is true, and environment is sandbox. Both flags default
-- so that no school is chargeable: live_billing_enabled stays false, and
-- billing_paused defaults false (nothing is paused, and nothing is enabled).
-- This migration does not set live_billing_enabled, does not set
-- BILLING_CHARGES_ENABLED, and does not select Authorize.net live mode. Live
-- mode stays refused in code.
--
-- Clients do not write the ledger. The charge run is the only writer. The pause
-- flag is updated by a finance-scoped route that can set only billing_paused.
-- No row-level security block is added on the new table; the route and the run
-- authorize the writer, same posture as account_adjustments (043).
-- merchant_accounts already has row-level security from 001. The worker uses
-- the table-owner connection, which is what already writes that table.
--
-- Additive and idempotent. No shipped table is dropped. plans and memberships
-- amounts are not updated.
-- Numbered after 050. Open PRs use 051–053; this file does not touch those.
-- The ordered Supabase copy would be 20261203000054_billing_charge_ledger.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, QuickBooks, delivery, or webhooks.

create table if not exists billing_charge_ledger (
  id uuid primary key default gen_random_uuid(),
  membership_id uuid not null references memberships (id),
  location_id text not null references locations (id),
  -- The billing period is the draft date (America/Chicago), not the run date.
  period_on date not null,
  invoice_number text not null,
  amount_cents integer not null check (amount_cents > 0),
  status text not null check (status in ('pending', 'charged', 'failed')),
  gateway_trans_id text,
  gateway_code text,
  failure_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint billing_charge_ledger_period_key unique (membership_id, period_on)
);

create index if not exists billing_charge_ledger_location_idx
  on billing_charge_ledger (location_id, period_on);

comment on table billing_charge_ledger is
  'Write-ahead recurring charge ledger. One row per membership and billing period. Inserted pending before the gateway call and updated to charged or failed after. Unique on (membership_id, period_on) so that period cannot be charged twice. Not the daily billing_charge_runs summary.';

alter table merchant_accounts
  add column if not exists billing_paused boolean not null default false;

comment on column merchant_accounts.billing_paused is
  'Per-school kill switch. True skips that school on the recurring charge run without a redeploy and without changing BILLING_CHARGES_ENABLED. Default false. Does not turn on Authorize.net live mode.';

comment on column merchant_accounts.live_billing_enabled is
  'Per-school cutover switch. The charge run charges a school only when this is true, billing_paused is false, environment is sandbox, and BILLING_CHARGES_ENABLED is on. Default false. This column does not select the Authorize.net environment; live mode stays refused in code.';
