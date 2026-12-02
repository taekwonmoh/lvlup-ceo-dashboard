-- Recurring / scheduled tuition charge-run outcomes.
--
-- Mirrors billing_shadow_runs (migration 006): one jsonb summary per merchant
-- per run date, unique on (merchant_location_id, run_on). The recurring charge
-- run writes a row here when BILLING_CHARGES_ENABLED is on and the mode is
-- sandbox; the shadow run keeps writing billing_shadow_runs. Clients never write
-- this table through the API — only the run does, via storeChargeRun.
create table if not exists billing_charge_runs (
  id uuid primary key default gen_random_uuid(),
  merchant_location_id text not null references locations (id),
  run_on date not null,
  summary jsonb not null,
  created_at timestamptz not null default now(),
  unique (merchant_location_id, run_on)
);

-- RLS mirrors billing_shadow_runs: locked to the service role (no client policy).
alter table billing_charge_runs enable row level security;
