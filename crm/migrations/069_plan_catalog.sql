-- Plan-catalog admin: the WRITE side of the plan model conversion-enroll READS.
--
-- The owner needs one place to create / edit / activate / deactivate the
-- membership PLANS and the one-time per-season team ADD-ONS that the trial
-- conversion picker (conversion-enroll.ts, migration 066) already consumes. This
-- migration extends the existing `plans` table with the catalog's explicit
-- taxonomy columns (so a plan no longer has to be inferred from its name) and
-- adds a `membership_addons` table for team / membership add-ons.
--
-- ONE tuition charge per student stays the model: program + frequency + tier =
-- one monthly rate; term is monthly or a 12-month prepaid lump; team add-ons are
-- a SEPARATE one-time per-season charge, never a second tuition rate.
--
-- Editing the catalog NEVER charges anything. These are catalog records only:
-- no row here moves money, calls a gateway, or schedules a draft. The catalog
-- WRITE endpoints are admin-only and gated by PLAN_CATALOG_WRITE_ENABLED
-- (default '0'); reads are staff-scoped.
--
-- Additive + idempotent. `add column if not exists` / `create table if not
-- exists` / `create index if not exists` / `drop constraint if exists` only. It
-- ALTERS no shipped column's type, DROPS nothing destructive, and keeps every
-- existing `plans` row valid (the new columns are nullable / defaulted, so the
-- plan inserts in store.ts, import-job.ts, and platform-api.ts still work
-- untouched). conversion-enroll's plan reads (p.id, p.location_id, p.name,
-- p.program, p.amount_cents, p.interval) are unchanged.
--
-- Numbered 069. 064 was skipped earlier; 057-063, 065, 066 are taken; 067
-- (time punches) and 068 (bulk actions) are reserved by sibling sessions.
--
-- Do NOT apply this file to Supabase project xxyndswrierztzdbjvrd,
-- belfzlyvgjheudxhviyt, or any other live database. Do NOT deploy. It enables
-- no charging, no QBO, no delivery, and no webhooks. Local tests apply it
-- through crm/src/migrate.ts.

-- ---------------------------------------------------------------------------
-- plans — the catalog taxonomy, aligned with migration 066's conversion fields.
-- ---------------------------------------------------------------------------

-- Frequency / access level the plan is sold at. '2x_week' is the standard track
-- (the only one that may carry a tier); 'unlimited' deliberately excludes the
-- ADP / Legacy specialty classes, so it can never carry a tier. Null on a legacy
-- plan created before the catalog (conversion-enroll still infers it from name).
alter table plans add column if not exists membership_frequency text;
alter table plans drop constraint if exists plans_membership_frequency_chk;
alter table plans add constraint plans_membership_frequency_chk
  check (membership_frequency is null or membership_frequency in ('2x_week', 'unlimited'));

-- Standard-track upgrade tier (a RATE, not a separate charge): 'adp', 'legacy',
-- or 'tiger_leaders'. Null = the standard rate for the program. A tier is only
-- valid on the '2x_week' track; the application layer rejects a tier on an
-- 'unlimited' plan and an invalid program/tier combo.
alter table plans add column if not exists tier text;
alter table plans drop constraint if exists plans_tier_chk;
alter table plans add constraint plans_tier_chk
  check (tier is null or tier in ('adp', 'legacy', 'tiger_leaders'));

-- The default offered payment term. 'monthly' recurs at amount_cents; 'prepaid_12mo'
-- is 12 months up front at -15% (the lump is prepaid_amount_cents). amount_cents
-- stays the MONTHLY rate either way. Null on a legacy plan.
alter table plans add column if not exists billing_term text;
alter table plans drop constraint if exists plans_billing_term_chk;
alter table plans add constraint plans_billing_term_chk
  check (billing_term is null or billing_term in ('monthly', 'prepaid_12mo'));

-- The derived 12-month-prepaid lump in cents (round(12 * amount_cents * 0.85)),
-- overridable by an admin. Never charged; a catalog figure only. Null unless the
-- plan offers a prepaid term.
alter table plans add column if not exists prepaid_amount_cents integer;
alter table plans drop constraint if exists plans_prepaid_amount_chk;
alter table plans add constraint plans_prepaid_amount_chk
  check (prepaid_amount_cents is null or prepaid_amount_cents >= 0);

-- Mirrors conversion_enrollments.membership_frequency so the picker and the
-- catalog agree on the same scoping dimension.
create index if not exists plans_catalog_freq_idx
  on plans (location_id, membership_frequency);

-- ---------------------------------------------------------------------------
-- membership_addons — team (one-time per-season) + membership add-ons.
-- ---------------------------------------------------------------------------
--
-- A team add-on (Competition / Demo / Fight) is a one-time per-season charge,
-- NOT recurring tuition and NOT a second tuition rate. A membership add-on is
-- any other extra. conversion-enroll records the CHOSEN team add-ons on an
-- enrollment (conversion_enrollments.team_addon_plan_ids); this table is the
-- admin-owned CATALOG those choices are drawn from. No row here charges anything.

create table if not exists membership_addons (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  name text not null,

  -- 'team' = a Competition / Demo / Fight team add-on (one-time per season);
  -- 'membership' = any other membership add-on.
  kind text not null check (kind in ('team', 'membership')),

  -- Which team, for a 'team' add-on; null for a 'membership' add-on.
  team_kind text check (team_kind is null or team_kind in ('competition', 'demo', 'fight')),

  -- The add-on price in cents. A catalog figure only; never charged here.
  amount_cents integer not null check (amount_cents >= 0),

  -- Team add-ons are one-time (per season). A membership add-on may be recurring.
  one_time boolean not null default true,

  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  -- A 'team' add-on names a team; a 'membership' add-on does not.
  constraint membership_addons_team_kind_chk check (
    (kind = 'team' and team_kind is not null)
    or (kind = 'membership' and team_kind is null)
  )
);

create index if not exists membership_addons_loc_idx
  on membership_addons (location_id, active);
create index if not exists membership_addons_kind_idx
  on membership_addons (location_id, kind, active);
