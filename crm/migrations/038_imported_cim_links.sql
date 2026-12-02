-- Cutover family → Authorize.net CIM profile reconciliation record (mig-cim-link).
-- Maps each migrated member to the CIM customer profile that will draft their
-- recurring billing at cutover: the opaque customer_profile_id and default
-- payment_profile_id, plus masked card metadata (brand, last-4, expiration) when
-- the CIM export carries it. A member with no matching profile, or a profile with
-- no stored payment method, is recorded as an explicit UNLINKED row so mig-cards
-- and mig-validate can act on it instead of guessing a method.
--
-- This is a RECORD-ONLY table, a sibling of imported_billing_schedules and
-- imported_account_balances. It stores IDENTIFIERS and masked metadata only:
-- card_last4 is constrained to exactly four digits so a full PAN cannot be
-- written here, and no card number is ever accepted. It does NOT charge, does
-- NOT call Authorize.net, and writing it enables no gate. The confirmed link the
-- charge path reads still lives in payment_profiles (link_status) and is set by
-- the hand-verified crosswalk import, not by this reconciliation record.
--
-- Numbered after 037. Additive and idempotent: the table is created only when
-- absent and no shipped table is altered.
-- Local tests apply crm/migrations/038_imported_cim_links.sql.
-- The ordered Supabase copy is 20261202000038_imported_cim_links.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, QuickBooks, delivery, or webhooks.

create table if not exists imported_cim_links (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  gymdesk_member_id text not null,
  member_id uuid references members (id),
  family_id uuid references families (id),
  link_state text not null check (link_state in ('linked', 'unlinked')),
  unlinked_reason text check (unlinked_reason is null or unlinked_reason in ('no_profile', 'no_payment_method')),
  customer_profile_id text check (customer_profile_id is null or customer_profile_id ~ '^[0-9]{1,12}$'),
  payment_profile_id text check (payment_profile_id is null or payment_profile_id ~ '^[0-9]{1,12}$'),
  method_type text check (method_type is null or method_type in ('card', 'bank')),
  brand text,
  card_last4 text check (card_last4 is null or card_last4 ~ '^[0-9]{4}$'),
  exp_month smallint check (exp_month is null or exp_month between 1 and 12),
  exp_year smallint check (exp_year is null or exp_year between 2000 and 2199),
  imported_at timestamptz not null default now(),
  -- A linked row carries a customer profile; an unlinked row carries a reason.
  check (
    (link_state = 'linked' and customer_profile_id is not null and payment_profile_id is not null and unlinked_reason is null)
    or (link_state = 'unlinked' and unlinked_reason is not null)
  ),
  -- One record per migrated member per school, so a re-run updates in place.
  unique (location_id, gymdesk_member_id)
);

comment on table imported_cim_links is
  'Cutover family → Authorize.net CIM profile mapping (mig-cim-link). One row per migrated member per school: a linked row carries the customer_profile_id and default payment_profile_id billing will later resolve, plus masked brand/last-4/exp; an unlinked row carries only why (no_profile or no_payment_method). Record-only reconciliation, keyed on the GymDesk member id and idempotent. Not a confirmed charge link (that is payment_profiles.link_status) and it enables no charging.';
