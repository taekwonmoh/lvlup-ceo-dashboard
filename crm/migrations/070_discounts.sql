-- Unified discount engine: one discount primitive + the redemption/deferred ledger.
-- Supabase mirror filename: supabase/migrations/20261203000070_discounts.sql
--   (recent migrations 028+ are local-only; this mirror line documents the name.)
-- Do not apply to live DB.
-- Do not deploy.
-- Performs no deletion.
-- Does not enable charging, deletion, delivery, QBO, or webhooks.
--
-- One discount = a value (percent | fixed | free_item | free_period) that
-- applies_to membership | event | retail | any, fired by a code or an automatic
-- rule, inside an active window, with usage limits, a minimum, an eligibility
-- band, and a location/brand scope. Non-stacking by default; `stackable` opts in.
-- A DEFERRED discount does not reduce the order total — it is scheduled to a
-- future billing cycle (`deferred_cycle`), which is how the referral free 2nd
-- installment works. Nothing in this file charges, credits live, or deletes.
-- Gift cards / account credit (tender) and the prepaid 15% (a plan term) are
-- deliberately NOT modeled here: they are not discounts.

-- ---------------------------------------------------------------------------
-- The discount primitive. Codes are unique when present; automatic rules carry
-- a rule_key (e.g. household_sibling, event_promo) instead of a code.
-- ---------------------------------------------------------------------------

create table if not exists discount_definitions (
  id uuid primary key default gen_random_uuid(),
  code text,
  label text not null default '',
  value_kind text not null check (value_kind in ('percent', 'fixed', 'free_item', 'free_period')),
  value_percent numeric(5,2),
  value_amount_cents integer,
  value_item_ref text,
  value_free_periods integer,
  applies_to text not null default 'any' check (applies_to in ('membership', 'event', 'retail', 'any')),
  applies_scope text not null default 'all' check (applies_scope in ('all', 'program', 'tier', 'plan')),
  applies_ref text,
  trigger text not null check (trigger in ('code', 'automatic_rule')),
  rule_key text,
  stackable boolean not null default false,
  deferred boolean not null default false,
  deferred_cycle integer,
  active boolean not null default true,
  starts_on date,
  ends_on date,
  usage_limit_total integer,
  usage_limit_per_customer integer,
  min_purchase_cents integer,
  eligibility text not null default 'any' check (eligibility in ('any', 'new', 'existing')),
  location_id text references locations (id),
  brand brand_code,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (code is null or code ~ '^[A-Z0-9]{3,24}$'),
  check (char_length(label) <= 160),
  check (value_percent is null or (value_percent >= 0 and value_percent <= 100)),
  check (value_amount_cents is null or value_amount_cents >= 0),
  check (value_free_periods is null or (value_free_periods >= 1 and value_free_periods <= 24)),
  check (value_kind <> 'percent' or value_percent is not null),
  check (value_kind <> 'fixed' or value_amount_cents is not null),
  check (value_kind <> 'free_item' or value_item_ref is not null),
  check (value_kind <> 'free_period' or value_free_periods is not null),
  check (trigger <> 'code' or code is not null),
  check (trigger <> 'automatic_rule' or rule_key is not null),
  check (deferred = false or deferred_cycle is not null),
  check (deferred_cycle is null or (deferred_cycle >= 1 and deferred_cycle <= 36)),
  check (usage_limit_total is null or usage_limit_total >= 0),
  check (usage_limit_per_customer is null or usage_limit_per_customer >= 0),
  check (min_purchase_cents is null or min_purchase_cents >= 0),
  check (ends_on is null or starts_on is null or ends_on >= starts_on)
);

create unique index if not exists discount_definitions_code_uidx
  on discount_definitions (code)
  where code is not null;

create index if not exists discount_definitions_auto_idx
  on discount_definitions (trigger, active, applies_to);

create index if not exists discount_definitions_scope_idx
  on discount_definitions (location_id, brand);

comment on table discount_definitions is
  'Unified discount primitive. Resolves and previews only. Never charges, credits live, or deletes. Stackable opts in; non-stacking is best-wins.';

-- ---------------------------------------------------------------------------
-- Every resolution of a discount against a cart. Preview by default. A record
-- here is inert: it is not a ledger entry and never a charge.
-- ---------------------------------------------------------------------------

create table if not exists discount_redemptions (
  id uuid primary key default gen_random_uuid(),
  discount_id uuid not null references discount_definitions (id),
  family_id uuid references families (id),
  member_id uuid references members (id),
  location_id text references locations (id),
  cart_ref text,
  applied_cents integer not null default 0 check (applied_cents >= 0),
  deferred boolean not null default false,
  cycle_index integer,
  status text not null default 'previewed' check (status in ('previewed', 'scheduled', 'applied', 'reversed')),
  note text,
  created_at timestamptz not null default now(),
  check (cart_ref is null or char_length(cart_ref) <= 120),
  check (note is null or char_length(note) <= 500)
);

create index if not exists discount_redemptions_discount_idx
  on discount_redemptions (discount_id, status);

create index if not exists discount_redemptions_family_idx
  on discount_redemptions (family_id, created_at);

comment on table discount_redemptions is
  'One row per discount resolution. Previewed/scheduled/applied/reversed. Not a charge, not a live credit.';

-- ---------------------------------------------------------------------------
-- Deferred / installment-targeted discounts. The free 2nd installment lives
-- here: scheduled at order time, applied at the target billing cycle by the
-- gated billing run. Applying it reduces a DRAFT only; nothing is charged.
-- ---------------------------------------------------------------------------

create table if not exists deferred_discounts (
  id uuid primary key default gen_random_uuid(),
  discount_id uuid references discount_definitions (id),
  family_id uuid references families (id),
  member_id uuid references members (id),
  membership_id uuid references memberships (id),
  location_id text references locations (id),
  cycle_index integer not null check (cycle_index >= 1 and cycle_index <= 36),
  value_kind text not null check (value_kind in ('percent', 'fixed', 'free_item', 'free_period')),
  value_percent numeric(5,2),
  value_amount_cents integer,
  value_free_periods integer,
  status text not null default 'scheduled' check (status in ('scheduled', 'applied', 'reversed', 'expired')),
  source text not null default 'manual' check (source in ('manual', 'referral', 'promo', 'rule')),
  source_ref uuid,
  applied_invoice_id uuid references invoices (id),
  applied_cents integer not null default 0 check (applied_cents >= 0),
  scheduled_on date,
  applied_at timestamptz,
  reversed_at timestamptz,
  created_at timestamptz not null default now(),
  check (value_percent is null or (value_percent >= 0 and value_percent <= 100)),
  check (value_amount_cents is null or value_amount_cents >= 0),
  check (value_free_periods is null or (value_free_periods >= 1 and value_free_periods <= 24))
);

create index if not exists deferred_discounts_pending_idx
  on deferred_discounts (family_id, status, cycle_index);

create index if not exists deferred_discounts_source_idx
  on deferred_discounts (source, source_ref);

comment on table deferred_discounts is
  'Installment-targeted credits applied at a future cycle by the gated billing run. The referral free 2nd installment. Reduces drafts only — never charges.';

-- ---------------------------------------------------------------------------
-- RLS. The Worker connects as the table owner and scopes in code; crm_app is
-- what the RLS tests use. Families see their own rows; staff see their schools.
-- ---------------------------------------------------------------------------

alter table discount_definitions enable row level security;
alter table discount_redemptions enable row level security;
alter table deferred_discounts enable row level security;

drop policy if exists discount_definitions_select on discount_definitions;
create policy discount_definitions_select on discount_definitions
  for select to crm_app
  using (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'coach', 'ops')
      and (location_id is null or location_id = any (crm_private.actor_locations()))
    )
    or (select crm_private.actor_role()) = 'family'
  );

drop policy if exists discount_definitions_write on discount_definitions;
create policy discount_definitions_write on discount_definitions
  for all to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'ops'))
  with check ((select crm_private.actor_role()) in ('owner', 'school_lead', 'ops'));

drop policy if exists discount_redemptions_select on discount_redemptions;
create policy discount_redemptions_select on discount_redemptions
  for select to crm_app
  using (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'coach', 'ops')
      and (location_id is null or location_id = any (crm_private.actor_locations()))
    )
    or (
      (select crm_private.actor_role()) = 'family'
      and family_id = any (crm_private.actor_families())
    )
  );

drop policy if exists deferred_discounts_select on deferred_discounts;
create policy deferred_discounts_select on deferred_discounts
  for select to crm_app
  using (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'coach', 'ops')
      and (location_id is null or location_id = any (crm_private.actor_locations()))
    )
    or (
      (select crm_private.actor_role()) = 'family'
      and family_id = any (crm_private.actor_families())
    )
  );

do $$ begin
  execute 'grant select, insert, update on discount_definitions to crm_app';
  execute 'grant select, insert, update on discount_redemptions to crm_app';
  execute 'grant select, insert, update on deferred_discounts to crm_app';
exception when undefined_object then null;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on discount_definitions, discount_redemptions, deferred_discounts from anon, authenticated';
  end if;
end $$;
