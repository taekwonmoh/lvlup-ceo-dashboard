-- Family multi-member enrollment + link-to-existing-household (family-enroll).
--
-- The owner's GymDesk pain point: linked family members have to SWITCH PROFILES
-- to enroll/book each one. This records ONE enrollment pass in which a parent
-- enrolls SEVERAL children at once (each with their own plan), or adds a NEW
-- child to an EXISTING family/household — one payer, sibling rates applied across
-- the set. It builds ON the existing family/member/membership model (001_core)
-- and the conversion-enroll plan model (066); it adds NO new plan or membership
-- schema and it does NOT fork conversion_enrollments (which is lead-keyed).
--
-- This table is a RECORD, never a money mover. A family enrollment NEVER charges
-- a card, NEVER calls the Authorize.net gateway, and NEVER reaches a live gateway.
-- The chosen plans and the billing INTENT are recorded; the actual recurring
-- drafts stay the (gated-off) billing engine's job (billing-run.ts, gated by
-- BILLING_CHARGES_ENABLED). While CONVERSION_BILLING_ENABLED is off the intent
-- stays 'recorded' and each membership carries no scheduled draft (next_bill_on
-- stays null), so nothing downstream can draft it. payment_profile_id references
-- an EXISTING, already-vaulted CIM payment profile row by id — a reference only,
-- holding no card number — and it is shared by the whole family (one payer).
--
-- Additive + idempotent: `create table if not exists` / `create index if not
-- exists` only. It ALTERS no shipped column and DROPS nothing. It builds on
-- families / members / plans / payment_profiles / memberships (001_core).
--
-- Numbered 083. 074/076/077 are in use and 078/079 may be taken by just-merged
-- siblings, so a safe high number avoids any collision.
--
-- Do NOT apply this file to Supabase project xxyndswrierztzdbjvrd,
-- belfzlyvgjheudxhviyt, or any other live database. Do NOT deploy. It enables no
-- charging, no QBO, no delivery, and no webhooks. Local tests apply it through
-- crm/src/migrate.ts.

-- ---------------------------------------------------------------------------
-- family_enrollments — one enrollment PASS for a family (one payer, one intent).
-- ---------------------------------------------------------------------------

create table if not exists family_enrollments (
  id uuid primary key default gen_random_uuid(),

  -- The family every enrolled member in this pass belongs to. A new family is
  -- created in the same transaction when the pass starts a brand-new household;
  -- an existing family id is reused when a new child is linked to a household.
  family_id uuid not null references families (id),

  -- Whether this pass created the family or linked to an existing one. Audit only.
  family_mode text not null check (family_mode in ('new', 'existing')),

  -- An EXISTING vaulted CIM payment profile the whole family would bill against —
  -- ONE payer for every member in the pass. A reference by id ONLY. No card number
  -- is ever stored here. Null when no card is on file yet.
  payment_profile_id uuid references payment_profiles (id),

  -- Who enrolled: 'self_serve' (a guardian/member enrolling their OWN family) or
  -- 'staff' (front desk assisting). actor_email is the enrolling account, for the
  -- audit trail only.
  actor_kind text not null check (actor_kind in ('self_serve', 'staff')),
  actor_email text,

  -- Billing intent lifecycle, shared by the pass. 'recorded' = captured but NOT
  -- scheduled (the gated preview state; the billing engine ignores it). 'active'
  -- = the gated billing engine may draft the memberships — and even then only
  -- while BILLING_CHARGES_ENABLED is on, a separate gate. Default 'recorded'.
  billing_intent_status text not null default 'recorded'
    check (billing_intent_status in ('recorded', 'active')),

  -- How any prepaid lump would be collected for the family. 'authnet' (card/ACH
  -- via the gated CIM path) is the only live method; 'klarna' (BNPL) is a recorded
  -- future option and is refused at the handler. Nothing here charges either way.
  payment_method text not null default 'authnet'
    check (payment_method in ('authnet', 'klarna')),

  -- Rolled-up amounts for the pass (cents), all snapshots, never charged:
  --   subtotal   = sum of each member's full monthly tuition (list),
  --   sibling    = sum of the sibling discount applied across the set,
  --   total      = sum of what each member's intent WOULD bill (monthly rate after
  --                the sibling discount, or the prepaid lump for a prepaid term).
  member_count integer not null check (member_count >= 0),
  subtotal_cents integer not null default 0 check (subtotal_cents >= 0),
  sibling_discount_cents integer not null default 0 check (sibling_discount_cents >= 0),
  total_cents integer not null default 0 check (total_cents >= 0),

  created_at timestamptz not null default now()
);

create index if not exists family_enrollments_family_idx
  on family_enrollments (family_id);
create index if not exists family_enrollments_intent_idx
  on family_enrollments (billing_intent_status);

-- ---------------------------------------------------------------------------
-- family_enrollment_members — one row per member enrolled in the pass.
-- ---------------------------------------------------------------------------

create table if not exists family_enrollment_members (
  id uuid primary key default gen_random_uuid(),

  family_enrollment_id uuid not null references family_enrollments (id),

  -- The member created/enrolled in this pass and the membership it set up (the
  -- attached plan). One tuition charge per student: exactly one plan per member.
  member_id uuid not null references members (id),
  plan_id uuid not null references plans (id),
  membership_id uuid references memberships (id),
  location_id text not null references locations (id),

  -- Sibling rank within the household (existing members occupy the earliest
  -- ranks, then the new cart order). 1 pays list; 2 and later carry the sibling
  -- discount. Drives sibling_discount_cents.
  sibling_rank integer not null check (sibling_rank >= 1),

  -- One-time per-season team add-ons (Competition / Demo / Fight), stored as the
  -- chosen plan ids. A team add-on is a one-time charge, not recurring tuition.
  team_addon_plan_ids text[] not null default '{}',

  -- The MONTHLY tuition rate recorded at enrollment (cents), a snapshot of
  -- plans.amount_cents. The sibling discount and the billing amount derive from it.
  tuition_amount_cents integer not null check (tuition_amount_cents >= 0),

  -- The sibling discount applied to this member's monthly tuition (cents). 0 for
  -- the first child in the household.
  sibling_discount_cents integer not null default 0 check (sibling_discount_cents >= 0),

  -- Payment term for this member. 'monthly' recurs; 'prepaid_12mo' is 12 months up
  -- front at −15%, recorded as ONE lump intent (never a recurring draft).
  billing_term text not null default 'monthly'
    check (billing_term in ('monthly', 'prepaid_12mo')),

  -- What this member's intent WOULD bill (cents): the sibling-discounted monthly
  -- rate for a monthly term, or the 12-month prepaid lump of that discounted rate
  -- for a prepaid term. Never charged while gated.
  billing_amount_cents integer not null default 0 check (billing_amount_cents >= 0),

  -- The prepaid discount in basis points (1500 = 15%); null for a monthly term.
  prepaid_discount_bps integer check (prepaid_discount_bps is null or prepaid_discount_bps between 0 and 10000),

  created_at timestamptz not null default now()
);

create index if not exists family_enrollment_members_enrollment_idx
  on family_enrollment_members (family_enrollment_id);
create index if not exists family_enrollment_members_member_idx
  on family_enrollment_members (member_id);
