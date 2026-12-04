-- CRM time clock — staff punches (timeclock).
--
-- The CRM's OWN time clock, backing the staff-desk clock UI and the Home
-- quick-punch. A staff member clocks IN (opens a punch at a location) and later
-- clocks OUT (closes it). From these rows the API derives current status
-- (clocked in since when / clocked out), today's and this-week's worked totals,
-- today's punch list, and a timesheet (hours by day for one staff member or one
-- location over a date range) for the Timesheets / Payroll view.
--
-- This is SEPARATE from the dashboard's Firebase `ceo/timeclock` system. That
-- system stays exactly as it is; nothing here reads it, writes it, or migrates
-- it. These are fresh CRM Postgres rows only.
--
-- A punch is a worked-time RECORD. It moves NO money: there are no amount,
-- rate, or charge columns, and no row here can draft, charge, or settle. A
-- punch stores the location it was opened at and a `location_verified` flag the
-- client may set (the geofence check is the client's / a later concern — this
-- schema only stores the boolean; it computes no geofence).
--
-- Additive + idempotent. `create table if not exists` / `create index if not
-- exists` only. It ALTERS no shipped column, DROPS nothing, and references only
-- tables that already exist: staff_users (001_core) and locations (001_core).
--
-- Numbered 067. Main uses 057–063, 065, and 066; 064 was skipped to avoid a
-- collision. The ordered Supabase copy would be 20261203000067_time_punches.sql
-- (the repo stopped committing per-migration Supabase mirrors after 027; this
-- header is the record).
--
-- Do NOT apply this file to Supabase project xxyndswrierztzdbjvrd,
-- belfzlyvgjheudxhviyt, or any other live database. Do NOT deploy. It performs
-- no deletion. It enables no charging, no deletion, no delivery, no QBO, and no
-- webhooks. Local tests apply it through crm/src/migrate.ts.

-- ---------------------------------------------------------------------------
-- staff_time_punches — one row per clock-in, closed on clock-out.
-- ---------------------------------------------------------------------------
create table if not exists staff_time_punches (
  id uuid primary key default gen_random_uuid(),
  -- The staff member who owns the punch (resolved from the session email).
  staff_id uuid not null references staff_users (id),
  -- Where the shift was opened. Canonical CRM location id.
  location_id text not null references locations (id),
  -- Opened on clock-in, closed on clock-out. An open punch has a null out time.
  clock_in_at timestamptz not null default now(),
  clock_out_at timestamptz,
  -- How the punch was recorded (e.g. 'crm' staff desk, 'home' quick-punch). No
  -- enum — a free label the client may set; defaults to 'crm'.
  source text not null default 'crm',
  -- A flag the client may pass (e.g. a geofence pass). Stored only; this schema
  -- computes no geofence.
  location_verified boolean not null default false,
  created_at timestamptz not null default now(),
  -- A closed punch never clocks out before it clocked in.
  constraint staff_time_punches_out_after_in_chk
    check (clock_out_at is null or clock_out_at >= clock_in_at)
);

-- At most ONE open punch per staff member — the clock-in conflict guard. A
-- partial unique index so re-clocking while already in is rejected at the DB,
-- and closed punches (clock_out_at not null) never collide.
create unique index if not exists staff_time_punches_one_open_idx
  on staff_time_punches (staff_id)
  where clock_out_at is null;

-- Open-punch lookup / per-staff range queries (status, self timesheet).
create index if not exists staff_time_punches_staff_in_idx
  on staff_time_punches (staff_id, clock_in_at);

-- Per-location range queries (location timesheet for Payroll).
create index if not exists staff_time_punches_loc_in_idx
  on staff_time_punches (location_id, clock_in_at);
