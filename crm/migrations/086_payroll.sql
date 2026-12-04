-- CRM payroll — pay rates + computed runs (payroll).
--
-- The record/calculation/export half of payroll, built ON TOP of the CRM time
-- clock (067_time_punches → staff_time_punches). It turns worked time into what
-- to PAY: a per-staff effective-dated hourly rate, and (optionally) a persisted
-- snapshot of a computed run over a pay period.
--
-- This is a LEDGER OF INTENT ONLY. Nothing here, and nothing in crm/src/
-- payroll.ts, moves money. There is no payout rail, no bank/routing column, no
-- gateway call: payroll COMPUTES gross from hours × rate and EXPORTS it (CSV).
-- Paying a person is a human action outside this system. `hourly_rate_cents`
-- and `gross_cents` are integer cents of an amount to pay, never an instruction
-- to pay it.
--
-- This is SEPARATE from the dashboard's Firebase payroll/timesheet surfaces and
-- from `ceo/timeclock`. Nothing here reads them, writes them, or migrates them.
--
-- Additive + idempotent. `create table if not exists` / `create index if not
-- exists` only. It ALTERS no shipped column, DROPS nothing, and references only
-- tables that already exist: staff_users (001_core) and locations (001_core).
--
-- Numbered 086. The highest committed migration is 079; 080–085 are reserved
-- headroom for the other in-flight sessions so this one cannot collide.
--
-- Do NOT apply this file to Supabase project xxyndswrierztzdbjvrd,
-- belfzlyvgjheudxhviyt, or any other live database. Do NOT deploy. It performs
-- no deletion. It enables no charging, no payout, no deletion, no delivery, no
-- QBO, and no webhooks. Local tests apply it through crm/src/migrate.ts.

-- ---------------------------------------------------------------------------
-- staff_pay_rates — one row per (staff member, effective date).
--
-- An effective-dated hourly rate. The rate that applies to a worked day is the
-- latest row whose effective_on is on or before that day. Raising a rate on a
-- date leaves every earlier day on the earlier rate.
-- ---------------------------------------------------------------------------
create table if not exists staff_pay_rates (
  id uuid primary key default gen_random_uuid(),
  -- The staff member this rate is for.
  staff_id uuid not null references staff_users (id),
  -- Cents per worked hour. A record of an amount to pay — not a payout order.
  hourly_rate_cents integer not null check (hourly_rate_cents >= 0),
  -- The calendar day (America/Chicago) this rate starts applying.
  effective_on date not null,
  -- An optional note (why the rate changed). No card/phone data — payroll
  -- collects neither.
  note text,
  created_at timestamptz not null default now(),
  -- One rate per staff member per effective day; re-saving the same day updates.
  constraint staff_pay_rates_staff_day_uniq unique (staff_id, effective_on)
);

-- Effective-dated lookup: the rate in force on a day for a staff member.
create index if not exists staff_pay_rates_staff_eff_idx
  on staff_pay_rates (staff_id, effective_on);

-- ---------------------------------------------------------------------------
-- payroll_runs — an optional persisted snapshot of a computed run.
--
-- Writing one is gated behind PAYROLL_ENABLED (default off). A run is a
-- read-only RECORD of a computation (period, optional location, per-staff lines
-- as jsonb, and the gross total). Persisting it pays no one.
-- ---------------------------------------------------------------------------
create table if not exists payroll_runs (
  id uuid primary key default gen_random_uuid(),
  -- The pay period this run covers (inclusive calendar days, America/Chicago).
  period_start date not null,
  period_end date not null,
  -- The run's scope. Null = every school the computing staffer can see.
  location_id text references locations (id),
  -- Who computed it (resolved from the session email). Null tolerated.
  computed_by uuid references staff_users (id),
  -- The totals of the run, in integer cents / whole seconds.
  gross_cents integer not null default 0 check (gross_cents >= 0),
  total_seconds bigint not null default 0 check (total_seconds >= 0),
  staff_count integer not null default 0 check (staff_count >= 0),
  -- The per-staff lines exactly as computed, for an audit trail. No money moves.
  lines jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  -- A period never ends before it starts.
  constraint payroll_runs_period_chk check (period_end >= period_start)
);

-- List a school's / company's runs newest-first.
create index if not exists payroll_runs_period_idx
  on payroll_runs (period_start, period_end);
