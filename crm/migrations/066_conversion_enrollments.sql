-- Trial conversion -> plan selection + billing setup (conversion-enroll).
--
-- When a trial converts into a member, this records the LINK between the lead,
-- the member it became, the chosen plan (one tuition rate per student), any
-- one-time per-season team add-ons, and a BILLING INTENT. Both callers write it:
-- the self-serve path (a guardian/member completing their own enrollment) and
-- the staff-assisted path (front desk at the counter). Same backend, one table.
--
-- This table is a RECORD, never a money mover. Creating an enrollment NEVER
-- charges a card, NEVER calls the Authorize.net gateway, and NEVER reaches a live
-- gateway. The chosen plan and the billing intent are recorded; the actual
-- recurring drafts remain the (gated-off) billing engine's job (billing-run.ts,
-- gated by BILLING_CHARGES_ENABLED). While CONVERSION_BILLING_ENABLED is off the
-- intent stays 'recorded' and the membership carries no scheduled draft
-- (next_bill_on stays null), so nothing downstream can draft it. payment_profile_id
-- references an EXISTING, already-vaulted CIM payment profile row by id — it is a
-- reference only and holds no card number.
--
-- Additive + idempotent. `create table if not exists` / `create index if not
-- exists` / `add column if not exists` only. It ALTERS no shipped column, DROPS
-- nothing destructive, and builds on tables that already exist: leads (001_core)
-- + leads.converted_member_id (059_members_pipeline), members / plans /
-- payment_profiles / memberships (001_core). It REUSES the plans table for the
-- program+tier rate and the memberships table for the attached plan; it adds no
-- new plan or membership schema.
--
-- Numbered 066. Main already uses 062 (email baskets), 063 (grok/ATA jobs), and
-- 065 (social posts); 064 is unused but skipped to avoid a collision.
--
-- Do NOT apply this file to Supabase project xxyndswrierztzdbjvrd,
-- belfzlyvgjheudxhviyt, or any other live database. Do NOT deploy. It enables
-- no charging, no QBO, no delivery, and no webhooks. Local tests apply it
-- through crm/src/migrate.ts.

-- ---------------------------------------------------------------------------
-- conversion_enrollments — lead -> member -> plan -> billing intent.
-- ---------------------------------------------------------------------------

create table if not exists conversion_enrollments (
  id uuid primary key default gen_random_uuid(),

  -- The trial lead that converted, and the member it became. member_id is set in
  -- the same transaction the member is created in.
  lead_id uuid not null references leads (id),
  member_id uuid references members (id),
  location_id text not null references locations (id),

  -- The chosen plan = program + tier -> ONE tuition rate (plans.amount_cents).
  -- A tier (ADP / Legacy / Tiger Leaders) changes the single rate; it is not a
  -- separate charge. So exactly one tuition plan per enrollment.
  plan_id uuid not null references plans (id),

  -- The membership this enrollment set up (the attached plan). Null only if the
  -- caller recorded an intent without materializing a membership row.
  membership_id uuid references memberships (id),

  -- One-time per-season team add-ons (Competition / Demo / Fight), stored as the
  -- chosen plan ids. A team add-on is a one-time charge, not recurring tuition.
  -- An array of plan id text; empty by default.
  team_addon_plan_ids text[] not null default '{}',

  -- An EXISTING vaulted CIM payment profile this enrollment would bill against.
  -- A reference by id ONLY. No card number is ever stored here.
  payment_profile_id uuid references payment_profiles (id),

  -- Who enrolled: 'self_serve' (a guardian/member completing their own) or
  -- 'staff' (front desk assisting). actor_email is the enrolling account, for
  -- the audit trail only.
  actor_kind text not null check (actor_kind in ('self_serve', 'staff')),
  actor_email text,

  -- Billing intent lifecycle. 'recorded' = captured but NOT scheduled (the gated
  -- preview state; the billing engine ignores it). 'active' = the gated billing
  -- engine may draft it — and even then only while BILLING_CHARGES_ENABLED is on,
  -- which is a separate gate. Default 'recorded'.
  billing_intent_status text not null default 'recorded'
    check (billing_intent_status in ('recorded', 'active')),

  -- The MONTHLY tuition rate recorded at enrollment (cents), a snapshot of
  -- plans.amount_cents. Stays the base rate even for a prepaid term.
  tuition_amount_cents integer not null check (tuition_amount_cents >= 0),

  -- Frequency / access level the plan was sold at. '2x_week' is the standard track
  -- (the only one that may carry a tier); 'unlimited' excludes ADP/Legacy access.
  -- Null when the plan name did not state a frequency.
  membership_frequency text check (membership_frequency in ('2x_week', 'unlimited')),

  -- Chosen standard-track tier (ADP / Legacy / Tiger Leaders), display label; null
  -- for the standard rate or any Unlimited plan (which can never carry a tier).
  tier text,

  -- Payment term. 'monthly' recurs; 'prepaid_12mo' is 12 months up front at −15%,
  -- recorded as ONE lump intent (never a recurring draft).
  billing_term text not null default 'monthly'
    check (billing_term in ('monthly', 'prepaid_12mo')),

  -- How a prepaid lump would be collected. 'authnet' (card/ACH via the gated CIM
  -- path) is the only live method; 'klarna' (BNPL) is a recorded future option and
  -- is refused at the handler for now. Nothing here charges either way.
  payment_method text not null default 'authnet'
    check (payment_method in ('authnet', 'klarna')),

  -- What the intent WOULD bill (cents): the monthly rate for a monthly term, or the
  -- 12-month prepaid lump (12 * monthly * 0.85) for a prepaid term. Never charged
  -- while gated.
  billing_amount_cents integer not null default 0 check (billing_amount_cents >= 0),

  -- The prepaid discount in basis points (1500 = 15%); null for a monthly term.
  prepaid_discount_bps integer check (prepaid_discount_bps is null or prepaid_discount_bps between 0 and 10000),

  created_at timestamptz not null default now()
);

-- One enrollment per lead — a repeated convert-with-plan is idempotent.
create unique index if not exists conversion_enrollments_lead_idx
  on conversion_enrollments (lead_id);

create index if not exists conversion_enrollments_member_idx
  on conversion_enrollments (member_id);

create index if not exists conversion_enrollments_loc_idx
  on conversion_enrollments (location_id, billing_intent_status);
