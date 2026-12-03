-- Explicit Jan 1 2027 amount per membership.
--
-- GymDesk's next draft and the CRM plan amount stay where they are. This table
-- stores a separate approved amount for the January 1, 2027 rate, plus the
-- GymDesk draft figure the approver compared it to. Nothing here updates
-- plans.amount_cents, memberships, or a billing schedule. Nothing here imports
-- a roster. A preview reads these rows and reports before (the GymDesk draft
-- when one was stored, otherwise the current plan amount) and after (the
-- approved amount).
--
-- effective_on is fixed at 2027-01-01 so this cannot become a general price
-- schedule. One row per membership.
--
-- Written by a finance-scoped staff route through the normal API pool, so no
-- row-level security block is added; the route authorizes the writer
-- (assertFinance + canSeeLocation), same posture as account_adjustments (043).
--
-- Additive and idempotent. No shipped table is altered or dropped.
-- Numbered after 054_billing_charge_ledger.sql.
-- The ordered Supabase copy would be 20261203000055_jan1_amounts.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, QuickBooks, delivery, or webhooks.
-- Does not change a price.

create table if not exists membership_jan1_amounts (
  id uuid primary key default gen_random_uuid(),
  membership_id uuid not null references memberships (id),
  location_id text not null references locations (id),
  -- Approved January 1, 2027 amount, in cents. Not copied onto the plan.
  amount_cents integer not null check (amount_cents >= 0 and amount_cents <= 25000000),
  -- GymDesk's next-draft figure the approver saw, in cents. Optional.
  -- Stored so the preview stays put if a later draft changes. Not a price write.
  gymdesk_draft_cents integer check (gymdesk_draft_cents is null or (gymdesk_draft_cents >= 0 and gymdesk_draft_cents <= 25000000)),
  effective_on date not null default date '2027-01-01',
  note text,
  approved_by text,
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint membership_jan1_amounts_effective_chk check (effective_on = date '2027-01-01'),
  constraint membership_jan1_amounts_note_chk check (
    note is null or (char_length(note) <= 500 and note !~* 'tel:' and note !~* 'sms:')
  ),
  constraint membership_jan1_amounts_member_key unique (membership_id, effective_on)
);

create index if not exists membership_jan1_amounts_location_idx
  on membership_jan1_amounts (location_id);

comment on table membership_jan1_amounts is
  'Explicit approved January 1, 2027 amount per membership. Separate from the plan amount and from GymDesk''s next draft. A preview compares before and after. Saving a row does not change a price.';
