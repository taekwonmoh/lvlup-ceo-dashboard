-- Recurring billing schedules from the GymDesk export (mig-schedules).
--
-- The member staging import (`crm/src/import-job.ts` importStaging) already sets
-- a membership's billing fields (amount via the plan, billing_cadence,
-- next_bill_on, discount_bps) from the GymDesk MEMBERS export. The GymDesk
-- recurring-billing SCHEDULES export is a second, authoritative source for the
-- same facts. This table records that authoritative schedule per active member
-- WITHOUT mutating the live `memberships` biller fields, so the schedule import
-- can never shift a next-bill date in a way that double-bills or skips a cycle.
-- A later, separately gated step resolves a flagged conflict; mig-validate and
-- par-shadow reconcile dollar totals and compare against this record.
--
-- Nothing here is destructive: it is a brand-new, additive table, every
-- statement is `if not exists`, and no shipped column is dropped or retyped.
-- The load is migration tooling only — it never charges a card, never submits a
-- transaction, and never writes to `memberships`.
--
--   * gymdesk_next_bill_on — the EXACT next-bill date GymDesk carries, preserved
--     verbatim and never recomputed. The safety anchor for reconciliation.
--   * crm_next_bill_on — the first CRM draft on or after cutover, derived from
--     gymdesk_next_bill_on by stepping the cadence grid forward to cutover
--     (billing.ts importedNextBillOn). It preserves the cadence so no cycle is
--     skipped and no period is double-billed; a date already on/after cutover is
--     kept exactly.
--   * reconciliation / conflict_fields — how the authoritative schedule compares
--     to what the member load already set on the membership. 'conflict' means the
--     two disagree on amount, cadence, or next-bill; the row is FLAGGED, not
--     silently applied over the membership.
--   * membership_* — the member-load values captured at import time, so a
--     conflict can be reconciled later without re-reading history.

create table if not exists imported_billing_schedules (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  gymdesk_member_id text not null,
  membership_id uuid references memberships (id),
  plan_name text not null default 'Standard',
  amount_cents integer not null check (amount_cents >= 0),
  billing_cadence text,
  discount_bps integer not null default 0 check (discount_bps >= 0 and discount_bps <= 10000),
  payment_method_type text,
  schedule_status text not null default 'active',
  merchant_location_id text,
  -- The exact GymDesk next-bill date, never recomputed forward.
  gymdesk_next_bill_on date,
  paid_through_on date,
  -- The cutover-safe first CRM draft derived from gymdesk_next_bill_on.
  crm_next_bill_on date,
  -- Reconciliation against the membership the member load created.
  reconciliation text not null default 'match',
  conflict_fields text[] not null default '{}',
  membership_amount_cents integer,
  membership_cadence text,
  membership_next_bill_on date,
  imported_at timestamptz not null default now(),
  constraint imported_billing_schedules_cadence_chk check (
    billing_cadence is null
    or billing_cadence in ('weekly', 'every_2_weeks', 'every_4_weeks', 'monthly', 'every_6_months', 'yearly')
  ),
  constraint imported_billing_schedules_reconciliation_chk check (
    reconciliation in ('match', 'conflict')
  )
);

-- Idempotency key: one authoritative schedule record per member per school. A
-- re-run of the same export updates this row in place instead of duplicating.
create unique index if not exists imported_billing_schedules_member_idx
  on imported_billing_schedules (location_id, gymdesk_member_id);

comment on table imported_billing_schedules is
  'Authoritative GymDesk recurring-billing schedule per active member (mig-schedules). Records amount/cadence/next-bill without mutating memberships; flags conflicts with the member load. Migration tooling only — nothing here charges a card.';
comment on column imported_billing_schedules.gymdesk_next_bill_on is
  'The exact next-bill date from the GymDesk schedule export, preserved verbatim and never recomputed.';
comment on column imported_billing_schedules.crm_next_bill_on is
  'First CRM draft on/after cutover, stepped from gymdesk_next_bill_on along the cadence grid (billing.ts importedNextBillOn). Preserves the cadence so no cycle is skipped or double-billed.';
comment on column imported_billing_schedules.reconciliation is
  'match or conflict. conflict = the authoritative schedule disagrees with the member-load membership on amount, cadence, or next-bill; flagged, not applied over the membership.';
