-- Refunds, credits & account adjustments (ops-refunds).
--
-- Records a REFUND, a goodwill/account CREDIT, or a manual ACCOUNT ADJUSTMENT
-- against a member/family on the CRM ledger. This is the accounting record of a
-- money-return or balance correction — it is NOT the money movement itself. The
-- actual gateway refund (Authorize.net refundTransaction) is a separate, SANDBOX-
-- ONLY, gated-OFF path (src/authorize.ts submitRefund, behind the existing
-- BILLING_CHARGES_ENABLED charge gate); this table is written whether or not the
-- gateway is ever touched, so a goodwill credit or a manual correction posts here
-- with no gateway call at all.
--
-- ONE additive table, a sibling of the shipped tuition_credits (008) and the
-- record-only imported_account_balances (037). It never charges a card, never
-- calls the network, never writes memberships, and never materializes a
-- tuition_credits row — it is the authoritative log of what staff refunded /
-- credited / adjusted and why.
--
--   * account_adjustments — one row per staff-posted refund/credit/adjustment.
--     A deterministic idempotency_key makes a retried post of the SAME refund a
--     no-op (insert ... on conflict do nothing), so a double-submit or a retry
--     never double-posts a refund.
--
-- Sign convention (documented, never recomputed), always in the MEMBER's favor:
--     positive amount_cents = money/credit returned to the member
--                             (a refund, a goodwill account credit);
--     negative amount_cents = a debit added to the member
--                             (a manual correction that increases what they owe).
--   A refund and a credit are always positive; an adjustment may be either sign;
--   never zero.
--
-- A refund references the ORIGINAL payment it reverses (the Authorize.net
-- transaction id + the invoice/period key + the original amount), so the ledger
-- ties a refund back to the charge. A credit/adjustment carries no original
-- reference. The refund amount can never exceed the original payment, and the sum
-- of all refunds posted against one original transaction can never exceed it
-- either (enforced in src/refunds.ts, inside the posting transaction).
--
-- gateway_status reflects whether the Authorize.net gateway was touched:
--   'none'      — ledger-only (the default). No gateway call was made. This is the
--                 state every row carries while BILLING_CHARGES_ENABLED is off,
--                 and the only state a credit/adjustment ever has.
--   'submitted' — a sandbox gateway refund actually posted; gateway_trans_id holds
--                 the refund's Authorize.net transaction id. This backbone never
--                 flips the charge gate live, so nothing writes this state here.
--   'pending' / 'failed' — reserved for a gateway attempt in flight / that errored.
--
-- Written by a FINANCE-scoped staff route through the normal API pool (like
-- tuition_credits / checkins), so NO row-level security block is added; the route
-- authorizes the writer (assertFinance + canSeeLocation).
--
-- Additive and idempotent: the table and its indexes are created only when absent
-- and no shipped table is altered or dropped.
-- Numbered after 042_booking_capacity.sql.
-- Local tests apply crm/migrations/043_account_adjustments.sql.
-- The ordered Supabase copy would be 20261202000043_account_adjustments.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, QuickBooks, delivery, or webhooks.

create table if not exists account_adjustments (
  id uuid primary key default gen_random_uuid(),
  -- America/Chicago calendar date the adjustment is posted for.
  occurred_on date not null,
  location_id text not null references locations (id),
  -- The CRM family and/or member the adjustment belongs to. At least one is set
  -- (enforced below); a member-level refund carries both, a family-level credit
  -- may carry only the family.
  family_id uuid references families (id),
  member_id uuid references members (id),
  kind text not null check (kind in ('refund', 'credit', 'adjustment')),
  -- Signed cents, in the member's favor (see the sign convention above). Never 0.
  amount_cents integer not null check (amount_cents <> 0),
  -- Required free-text staff reason.
  reason text not null,
  -- Optional reporting category.
  category text check (category in ('refund', 'goodwill', 'correction', 'overpayment', 'promo', 'other')),
  -- Original payment reference. Set for a refund (the charge being reversed),
  -- null for a credit/adjustment.
  original_trans_id text,
  original_invoice_number text,
  original_amount_cents integer check (original_amount_cents is null or original_amount_cents > 0),
  -- Whether the Authorize.net gateway was touched for this row (see above).
  gateway_status text not null default 'none'
    check (gateway_status in ('none', 'pending', 'submitted', 'failed')),
  gateway_trans_id text,
  -- The finance staff who posted it.
  actor_staff_id uuid references staff_users (id),
  actor_email text,
  -- Stable idempotency key; a retried post of the same adjustment is a no-op.
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  -- At least one of family / member is present.
  constraint account_adjustments_subject_chk check (
    family_id is not null or member_id is not null
  ),
  -- A refund references the original payment; a credit/adjustment must not.
  constraint account_adjustments_refund_ref_chk check (
    (kind = 'refund' and original_trans_id is not null)
    or (kind <> 'refund' and original_trans_id is null)
  ),
  -- A refund/credit is always in the member's favor (positive); an adjustment may
  -- be either sign.
  constraint account_adjustments_sign_chk check (
    kind = 'adjustment' or amount_cents > 0
  ),
  -- A posted gateway transaction id only ever accompanies a refund.
  constraint account_adjustments_gateway_ref_chk check (
    gateway_trans_id is null or kind = 'refund'
  )
);

-- Idempotency: one row per idempotency_key. A retried post collapses to a no-op.
create unique index if not exists account_adjustments_idem_idx
  on account_adjustments (idempotency_key);
create index if not exists account_adjustments_family_idx
  on account_adjustments (family_id, occurred_on);
create index if not exists account_adjustments_member_idx
  on account_adjustments (member_id, occurred_on);
create index if not exists account_adjustments_location_idx
  on account_adjustments (location_id, occurred_on);
-- A refund looks up prior refunds against the same original payment to enforce
-- the "cumulative refunds never exceed the original" rule.
create index if not exists account_adjustments_original_trans_idx
  on account_adjustments (original_trans_id)
  where original_trans_id is not null;

comment on table account_adjustments is
  'Refunds, credits & account adjustments (ops-refunds). One row per staff-posted refund/credit/adjustment, keyed on a deterministic idempotency_key so a retry is a no-op. The accounting record, not the money movement: the actual Authorize.net refund is a separate sandbox-only gated-off path (submitRefund behind BILLING_CHARGES_ENABLED). A credit/adjustment posts here with no gateway call. amount_cents is signed in the member''s favor (positive = returned to the member).';
