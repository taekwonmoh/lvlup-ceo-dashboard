-- Daily recurring billing runner: config, run audit, and per-period items.
--
-- Numbered 166. Latest file on main before this change is 165.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Do not apply this file to a live database from this pull request.
-- Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd.
--
-- Safety defaults: enabled = false, dry_run = true. Deploying this table and
-- the Worker cron cannot charge a card until Mike flips those columns, and
-- even then BILLING_CHARGES_ENABLED, AUTHORIZENET_MODE, AUTHORIZENET_LIVE,
-- and each school's merchant_accounts gates still have to be on.
--
-- No new Worker text binding is required. Live execution is gated here.

create table if not exists recurring_billing_config (
  id smallint primary key default 1 check (id = 1),
  enabled boolean not null default false,
  dry_run boolean not null default true,
  updated_at timestamptz not null default now(),
  updated_by text
);

insert into recurring_billing_config (id, enabled, dry_run)
values (1, false, true)
on conflict (id) do nothing;

comment on table recurring_billing_config is
  'Single-row gate for the daily recurring billing runner. enabled defaults false and dry_run defaults true, so a deploy cannot charge until both are flipped. Live charges still need BILLING_CHARGES_ENABLED, live Authorize.net, and a live unpaused merchant_accounts row.';

alter table recurring_billing_config enable row level security;

create table if not exists recurring_billing_runs (
  id uuid primary key default gen_random_uuid(),
  run_date date not null,
  mode text not null check (mode in ('dry_run', 'live')),
  triggered_by text not null check (triggered_by in ('cron', 'manual')),
  planned_count integer not null default 0,
  charged_count integer not null default 0,
  declined_count integer not null default 0,
  skipped_count integer not null default 0,
  missing_profile_count integer not null default 0,
  error_count integer not null default 0,
  planned_cents integer not null default 0,
  charged_cents integer not null default 0,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  error_summary text,
  actor_email text
);

create index if not exists recurring_billing_runs_date_idx
  on recurring_billing_runs (run_date desc, started_at desc);

comment on table recurring_billing_runs is
  'One row per daily cron or manual recurring-billing run. run_date is the America/Chicago calendar date. mode is dry_run or live.';

alter table recurring_billing_runs enable row level security;

create table if not exists recurring_billing_items (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references recurring_billing_runs (id),
  schedule_id uuid not null references imported_billing_schedules (id),
  bill_date date not null,
  location_id text not null,
  membership_id uuid,
  amount_cents integer not null default 0 check (amount_cents >= 0),
  fee_cents integer not null default 0 check (fee_cents >= 0),
  total_cents integer not null default 0 check (total_cents >= 0),
  rate_source text,
  status text not null check (status in (
    'planned', 'charged', 'declined', 'skipped', 'missing_profile', 'error'
  )),
  live_claim boolean not null default false,
  gateway_transaction_id text,
  reason text,
  notification_status text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint recurring_billing_items_schedule_bill_uidx unique (schedule_id, bill_date)
);

create index if not exists recurring_billing_items_run_idx
  on recurring_billing_items (run_id, status);

create index if not exists recurring_billing_items_status_idx
  on recurring_billing_items (status, bill_date);

comment on table recurring_billing_items is
  'One row per imported billing schedule and bill date. UNIQUE (schedule_id, bill_date) is the double-charge key. A dry-run writes planned with live_claim false so a later live run can still claim the same period. A live claim sets live_claim true before Authorize.net is called.';
comment on column recurring_billing_items.bill_date is
  'The due date being billed: COALESCE(crm_next_bill_on, gymdesk_next_bill_on). Using the due date, not the run date, keeps an overdue period from charging again the next day if a crash left crm_next_bill_on unmoved.';
comment on column recurring_billing_items.live_claim is
  'True once a live run has claimed this (schedule_id, bill_date) before the gateway call. Dry-run rows stay false.';

alter table recurring_billing_items enable row level security;
