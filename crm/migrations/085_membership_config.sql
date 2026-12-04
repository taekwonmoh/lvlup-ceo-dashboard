-- Membership configuration -> GymDesk parity (membership-config).
--
-- GymDesk configures a membership on two panels, and the owner wants the CRM's
-- membership (plan) editor to match them field-for-field so a plan can be fully
-- configured without GymDesk:
--
--   PANEL 1 — "Access To Training":
--     (a) attendance  — N sessions per WEEK or MONTH  (sessions_per_period +
--         attendance_period). sessions_per_period already exists (migration 012);
--         this migration adds the week/month period it is counted over.
--     (b) membership capacity — Unlimited (null) or a numeric cap.
--     (c) session roll over — a checkbox (session_rollover). The existing
--         rollover_cap (migration 012) stays the OPTIONAL ceiling on how many
--         unused sessions roll; this flag is the on/off GymDesk shows.
--     (d) PROGRAMS access — the membership grants access to a SET of programs,
--         each with an "ALL SESSIONS" toggle (vs specific rosters). A child table
--         plan_program_access holds the set.
--
--   PANEL 2 — "Pricing":
--     (a) TYPE — Recurring | One-time | Per-session | Trial (pricing_type).
--     (b) PRICE — cost (amount_cents, migration 001) + "Every N Week(s)/Month(s)"
--         (billing_interval + billing_period) + MAX NUMBER OF PAYMENTS
--         (max_payments; null = No Limit).
--     (c) START MEMBERSHIP ON FIRST CHECK-IN — already exists as plans
--         .start_on_first_checkin (migration 012); the editor reuses it.
--     (d) FEES — SIGN-UP FEE (signup_fee_cents) + CHARGE LATE FEES
--         (late_fee_cents when late_fee_days overdue).
--     (e) FAMILY DISCOUNTS — 2nd / 3rd / 4th+ family-member percent-or-$ off, in a
--         child table plan_family_discounts keyed by member ordinal.
--
-- This EXTENDS the plan model conversion-enroll (migration 066) READS and the
-- plan catalog (migration 069) WRITES. It reuses the existing plans columns
-- (amount_cents, interval, membership_frequency, tier, billing_term,
-- prepaid_amount_cents, sessions_per_period, rollover_cap, start_on_first_checkin)
-- and ADDS only what GymDesk's two panels still need. conversion-enroll's plan
-- reads (p.id, p.location_id, p.name, p.program, p.amount_cents, p.interval) are
-- unchanged, and every existing plans row stays valid (new columns are nullable /
-- defaulted, so the inserts in store.ts, import-job.ts, platform-api.ts, and
-- plan-catalog.ts still work untouched).
--
-- Editing a membership's configuration NEVER charges anything. These are catalog
-- records only: no row here moves money, calls a gateway, or schedules a draft.
-- The catalog WRITE endpoints stay admin-only and gated by
-- PLAN_CATALOG_WRITE_ENABLED (default '0'); reads stay staff-scoped.
--
-- Additive + idempotent. `add column if not exists` / `create table if not
-- exists` / `create index if not exists` / `drop constraint if exists` only. It
-- ALTERS no shipped column's type and DROPS nothing destructive.
--
-- Numbered 085. 074, 076-079 are taken; 075, 080-084 are left clear for sibling
-- sessions, so 085 avoids any collision with in-flight work.
--
-- Do NOT apply this file to Supabase project xxyndswrierztzdbjvrd,
-- belfzlyvgjheudxhviyt, or any other live database. Do NOT deploy. It enables
-- no charging, no QBO, no delivery, and no webhooks. Local tests apply it
-- through crm/src/migrate.ts.

-- ---------------------------------------------------------------------------
-- plans — Access To Training (panel 1) + Pricing (panel 2) scalar config.
-- ---------------------------------------------------------------------------

-- Panel 1 (a): the period the attendance count (sessions_per_period, migration
-- 012) is measured over. 'week' or 'month'. Null on a plan that is not
-- session-counted (sessions_per_period is null) or predates this config.
alter table plans add column if not exists attendance_period text;
alter table plans drop constraint if exists plans_attendance_period_chk;
alter table plans add constraint plans_attendance_period_chk
  check (attendance_period is null or attendance_period in ('week', 'month'));

-- Panel 1 (b): membership capacity. Null = Unlimited (GymDesk's default); a
-- non-negative integer caps how many members the plan admits.
alter table plans add column if not exists membership_capacity integer;
alter table plans drop constraint if exists plans_membership_capacity_chk;
alter table plans add constraint plans_membership_capacity_chk
  check (membership_capacity is null or membership_capacity >= 0);

-- Panel 1 (c): session roll over on/off. The existing rollover_cap (migration
-- 012) remains the optional ceiling on how many unused sessions roll; this is the
-- plain on/off GymDesk shows. Default off.
alter table plans add column if not exists session_rollover boolean not null default false;

-- Panel 2 (a): pricing type. 'recurring' is the default tuition model; 'one_time'
-- is a single charge; 'per_session' bills per attended session; 'trial' is a
-- limited intro. Null on a legacy plan (treated as 'recurring' by the editor).
alter table plans add column if not exists pricing_type text;
alter table plans drop constraint if exists plans_pricing_type_chk;
alter table plans add constraint plans_pricing_type_chk
  check (pricing_type is null or pricing_type in ('recurring', 'one_time', 'per_session', 'trial'));

-- Panel 2 (b): "Every N Week(s)/Month(s)". The billing cadence a recurring plan
-- bills on, as a count (billing_interval, e.g. 1) over a period (billing_period,
-- 'week' or 'month'). Separate from the enum `interval` (migration 001), which
-- stays the coarse monthly / every_4_weeks / prepaid_term category the billing
-- engine reads. Null on a legacy plan.
alter table plans add column if not exists billing_interval integer;
alter table plans drop constraint if exists plans_billing_interval_chk;
alter table plans add constraint plans_billing_interval_chk
  check (billing_interval is null or (billing_interval >= 1 and billing_interval <= 60));
alter table plans add column if not exists billing_period text;
alter table plans drop constraint if exists plans_billing_period_chk;
alter table plans add constraint plans_billing_period_chk
  check (billing_period is null or billing_period in ('week', 'month'));

-- Panel 2 (b): MAX NUMBER OF PAYMENTS. Null = No Limit (bills forever); a positive
-- integer stops after N payments. A catalog figure only; the gated billing engine
-- would honor it. Never charged here.
alter table plans add column if not exists max_payments integer;
alter table plans drop constraint if exists plans_max_payments_chk;
alter table plans add constraint plans_max_payments_chk
  check (max_payments is null or max_payments >= 1);

-- Panel 2 (d): FEES. A one-time sign-up fee, and a late fee of late_fee_cents
-- charged when a payment is late_fee_days overdue. 0 = no fee. Catalog figures
-- only; nothing here charges.
alter table plans add column if not exists signup_fee_cents integer not null default 0;
alter table plans drop constraint if exists plans_signup_fee_chk;
alter table plans add constraint plans_signup_fee_chk
  check (signup_fee_cents >= 0);
alter table plans add column if not exists late_fee_cents integer not null default 0;
alter table plans drop constraint if exists plans_late_fee_chk;
alter table plans add constraint plans_late_fee_chk
  check (late_fee_cents >= 0);
alter table plans add column if not exists late_fee_days integer not null default 0;
alter table plans drop constraint if exists plans_late_fee_days_chk;
alter table plans add constraint plans_late_fee_days_chk
  check (late_fee_days >= 0);

-- ---------------------------------------------------------------------------
-- plan_program_access — Panel 1 (d): the SET of programs a membership grants.
-- ---------------------------------------------------------------------------
--
-- GymDesk lists a membership's access as a checklist of programs, each with an
-- "ALL SESSIONS" toggle (every roster of that program) vs specific rosters. This
-- child table is that set: one row per program the plan grants, with all_sessions
-- marking the "all rosters" toggle. The program code is the GymDesk access-program
-- taxonomy (broader than the program_code enum on plans.program, which is the
-- plan's own primary program). No row here charges anything.

create table if not exists plan_program_access (
  plan_id uuid not null references plans (id) on delete cascade,
  program text not null check (program in (
    'ata_instructor_certification', 'athlete_development', 'competition_team',
    'events_camps', 'fitboxing', 'lvlup_legacy', 'mini_tigers', 'taekwondo',
    'tiger_leadership', 'tigers'
  )),
  -- true = access to ALL sessions / rosters of that program; false = specific
  -- rosters (the roster set is managed elsewhere; this flag is GymDesk's toggle).
  all_sessions boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (plan_id, program)
);

create index if not exists plan_program_access_plan_idx
  on plan_program_access (plan_id);

-- ---------------------------------------------------------------------------
-- plan_family_discounts — Panel 2 (e): 2nd / 3rd / 4th+ family-member discounts.
-- ---------------------------------------------------------------------------
--
-- A per-plan family (sibling) discount, applied when other paying members share
-- the family account. Keyed by member ordinal: 2 = the 2nd family member, 3 = the
-- 3rd, 4 = the 4th and beyond (4th+). Each is a percent OR a flat dollar amount
-- off, matching the Go Ninja household-discounts spec shape (percent 0-100, or a
-- non-negative amount in cents). A catalog figure only; nothing here charges.

create table if not exists plan_family_discounts (
  plan_id uuid not null references plans (id) on delete cascade,
  -- 2 = 2nd family member, 3 = 3rd, 4 = 4th and beyond (4th+).
  ordinal integer not null check (ordinal in (2, 3, 4)),
  discount_kind text not null check (discount_kind in ('percent', 'amount')),
  -- percent off (0-100) when discount_kind = 'percent'; null otherwise.
  percent_off numeric(5, 2) check (percent_off is null or (percent_off >= 0 and percent_off <= 100)),
  -- flat amount off in cents when discount_kind = 'amount'; null otherwise.
  amount_off_cents integer check (amount_off_cents is null or amount_off_cents >= 0),
  created_at timestamptz not null default now(),
  primary key (plan_id, ordinal),
  -- Exactly one of percent_off / amount_off_cents is set, matching discount_kind.
  constraint plan_family_discounts_shape_chk check (
    (discount_kind = 'percent' and percent_off is not null and amount_off_cents is null)
    or (discount_kind = 'amount' and amount_off_cents is not null and percent_off is null)
  )
);

create index if not exists plan_family_discounts_plan_idx
  on plan_family_discounts (plan_id);
