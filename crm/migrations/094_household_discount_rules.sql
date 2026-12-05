-- Go Ninja household sibling-discount RULES config.
--
-- The staff "Household discounts" control (crm/ui/household-panel.js via
-- crm/lib/household-discounts.js) edits the sibling / multi-week discount rules per
-- Go Ninja location and program. Until now those rules lived only in the browser's
-- localStorage; this table is where they persist so every staffer sees the same
-- published rules. The row shape mirrors the client lib's ruleFromRow() exactly.
--
-- This is CONFIG, not money: a rule sets a percent/amount off that the enrollment
-- quote (family-enroll) applies. Nothing here charges, credits, or sends. Writes go
-- through the API pool (service role) only and are gated behind
-- HOUSEHOLD_DISCOUNTS_ENABLED (default '0'); while off the handler persists nothing.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion. Does not enable charging, deletion, delivery, QBO, or webhooks.

create table if not exists household_discount_rules (
  -- Short stable rule id, e.g. 'gnw-all' (location slug + program slug).
  id text primary key check (id ~ '^[a-z0-9-]{2,40}$'),
  -- 'all' is a wildcard, not a real location, so this is a check — not an FK.
  location_id text not null check (location_id in ('goninjaW', 'goninjaV', 'all')),
  program text not null check (program in ('ninja_8wk', 'summer_camp', 'afterschool', 'pno', 'all')),
  active boolean not null default true,
  mode text not null check (mode in ('stackable', 'best')),
  -- 2nd child discount: percent (0-100) OR a non-negative amount in cents.
  second_kind text not null check (second_kind in ('percent', 'amount')),
  second_percent numeric check (second_percent is null or (second_percent >= 0 and second_percent <= 100)),
  second_amount_cents integer check (second_amount_cents is null or second_amount_cents >= 0),
  -- 3rd+ child discount, same shape.
  third_kind text not null check (third_kind in ('percent', 'amount')),
  third_percent numeric check (third_percent is null or (third_percent >= 0 and third_percent <= 100)),
  third_amount_cents integer check (third_amount_cents is null or third_amount_cents >= 0),
  -- Optional multi-week (camp) discount. All four columns are NULL when unused.
  multi_week_min integer check (multi_week_min is null or (multi_week_min >= 2 and multi_week_min <= 16)),
  multi_week_kind text check (multi_week_kind is null or multi_week_kind in ('percent', 'amount')),
  multi_week_percent numeric check (multi_week_percent is null or (multi_week_percent >= 0 and multi_week_percent <= 100)),
  multi_week_amount_cents integer check (multi_week_amount_cents is null or multi_week_amount_cents >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists household_discount_rules_loc_idx
  on household_discount_rules (location_id, program);

comment on table household_discount_rules is
  'Go Ninja household sibling/multi-week discount rules (config, not money). One row per location+program; mirrors crm/lib/household-discounts.js ruleFromRow(). Written only by the API pool (service role), gated by HOUSEHOLD_DISCOUNTS_ENABLED. No card/token/charge data.';

alter table household_discount_rules enable row level security;
