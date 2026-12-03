-- Persisted shadow-billing runs (par-shadow).
--
-- Records the result of a SHADOW billing comparison: what the NEW (gated-off)
-- billing engine WOULD charge on a day, compared to what GymDesk ACTUALLY
-- charged that day. A shadow run never submits a charge, never calls the
-- Authorize.net gateway, never writes a membership or a billing/ledger row — it
-- only RECORDS, into its own two tables, the counts and dollar drift a one-day
-- comparison found, so the parallel-run window can be reviewed before the live
-- flip. These are an accounting/observability record, NOT a money movement.
--
-- Today the comparison (src/shadow-billing.ts compareShadowDay) is computed in
-- memory for a single day and thrown away. This backbone PERSISTS each run so a
-- reviewer can see the whole cutover window and drill into exactly which members
-- disagree. The comparison logic is unchanged and still pure — this only stores
-- its output.
--
-- "Gated off": additive, record-only, and behind the finance scope. There is NO
-- new feature flag — the route that writes these tables computes and records
-- only, and the never-charge invariant lives in src/shadow-billing.ts (the module
-- has no gateway/charge code path at all). Nothing here can enable charging.
--
-- TWO additive tables, siblings of the shipped record-only tables (checkins 040,
-- booking_capacity 042, account_adjustments 043, tax/receipts 044). No shipped
-- table is altered or dropped.
--
--   * shadow_billing_runs — one row per (run_on, scope, source) shadow comparison.
--                        The America/Chicago run_on date, an optional location_id
--                        (NULL = all schools), the four comparison counts (matched,
--                        amount_mismatch, would_only, gymdesk_only), the rolled-up
--                        dollar totals in integer cents (our would-charge vs GymDesk
--                        actual) and their absolute drift, a source_label naming the
--                        GymDesk export that fed it, the finance actor, created_at.
--                        A unique key on (run_on, location_id, source_label) — with
--                        NULL location folded to a sentinel so "all schools" is one
--                        slot — makes a re-run of the same day UPSERT (replace) rather
--                        than duplicate.
--   * shadow_billing_discrepancies — the member-level detail: one row per member that
--                        disagreed, carrying the member id / GymDesk ref, the kind
--                        (amount_mismatch | would_only | gymdesk_only), our would-charge
--                        cents, GymDesk actual cents, and our skip/charge reason, so
--                        staff can drill into exactly which members differ. FK to the
--                        run with ON DELETE CASCADE; a re-run replaces the children.
--
-- Money is always integer cents. Canonical location ids only (waunakee, eastmad,
-- verona, deforest, goninjaW, goninjaV).
--
-- Written by a FINANCE-scoped staff route through the normal API pool (like
-- account_adjustments / tax_rates / checkins), so NO row-level security block is
-- added; the route authorizes the writer (assertFinance + canSeeLocation for a
-- scoped run; an all-schools run requires full-school access). Shadow numbers are
-- finance-sensitive, so reads and runs both require finance scope.
--
-- Additive and idempotent: tables and indexes are created only when absent and no
-- shipped table is altered or dropped.
-- Numbered after 044_tax_and_receipts.sql (045 is reserved by a concurrent
-- pro-shop migration; this file is 046).
-- Local tests apply crm/migrations/046_shadow_billing_runs.sql.
-- The ordered Supabase copy would be 20261202000046_shadow_billing_runs.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, QuickBooks, delivery, or webhooks.

create table if not exists shadow_billing_runs (
  id uuid primary key default gen_random_uuid(),
  -- America/Chicago calendar date the shadow comparison is for.
  run_on date not null,
  -- The school this run is scoped to, or NULL for an all-schools roll-up.
  location_id text references locations (id),
  -- The four comparison buckets (counts of members in each).
  matched_count integer not null default 0 check (matched_count >= 0),
  amount_mismatch_count integer not null default 0 check (amount_mismatch_count >= 0),
  would_only_count integer not null default 0 check (would_only_count >= 0),
  gymdesk_only_count integer not null default 0 check (gymdesk_only_count >= 0),
  -- Rolled-up dollar totals, integer cents, non-negative. our_charge_cents is the
  -- sum of what the new engine WOULD have charged (matched + mismatched-ours +
  -- would-only); gymdesk_charge_cents is what GymDesk actually charged (matched +
  -- mismatched-gymdesk + gymdesk-only). drift_cents is |our - gymdesk|.
  our_charge_cents bigint not null default 0 check (our_charge_cents >= 0),
  gymdesk_charge_cents bigint not null default 0 check (gymdesk_charge_cents >= 0),
  drift_cents bigint not null default 0 check (drift_cents >= 0),
  -- Which GymDesk export fed the comparison (a label for provenance, e.g. a file
  -- name or an export date). Part of the idempotency key so two different exports
  -- for the same day are distinct runs.
  source_label text not null,
  -- The finance staff who ran it.
  actor_email text,
  created_at timestamptz not null default now()
);

-- Idempotency: one run per (run_on, scope, source). A NULL location_id (all
-- schools) folds to a sentinel so the "all schools" slot is unique too. A re-run
-- of the same day/scope/source UPSERTs in place (the route uses on conflict do
-- update), so a window can be recomputed without piling up duplicates.
create unique index if not exists shadow_billing_runs_key_idx
  on shadow_billing_runs (run_on, coalesce(location_id, '__all__'), source_label);
create index if not exists shadow_billing_runs_recent_idx
  on shadow_billing_runs (run_on desc, created_at desc);
create index if not exists shadow_billing_runs_location_idx
  on shadow_billing_runs (location_id, run_on desc)
  where location_id is not null;

comment on table shadow_billing_runs is
  'Persisted shadow-billing comparison (par-shadow). One row per (run_on, scope, source): the day the new (gated-off) engine was shadowed against GymDesk, the comparison counts, the rolled-up would-charge vs actual dollar totals and their drift. Keyed on (run_on, coalesce(location_id, ''__all__''), source_label) so a re-run replaces rather than duplicates. Recording a shadow run never charges a card, never calls the gateway, and never writes a membership or billing row — it only stores what the comparison found.';

create table if not exists shadow_billing_discrepancies (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references shadow_billing_runs (id) on delete cascade,
  -- The member the two sides disagree on. member_id is our/shadow member id;
  -- gymdesk_ref is the GymDesk payment reference when the disagreement has a
  -- GymDesk side (amount_mismatch / gymdesk_only), null for a would_only.
  member_id text not null,
  gymdesk_ref text,
  -- Which kind of disagreement this row captures.
  kind text not null check (kind in ('amount_mismatch', 'would_only', 'gymdesk_only')),
  -- What the new engine WOULD have charged (null when it would not charge), and
  -- what GymDesk actually charged (null when GymDesk did not). Integer cents.
  our_cents integer check (our_cents is null or our_cents >= 0),
  gymdesk_cents integer check (gymdesk_cents is null or gymdesk_cents >= 0),
  -- Our charge/skip reason (e.g. 'would_charge', 'skipped_hold', 'not_in_roster').
  our_reason text,
  created_at timestamptz not null default now()
);

create index if not exists shadow_billing_discrepancies_run_idx
  on shadow_billing_discrepancies (run_id, kind);

comment on table shadow_billing_discrepancies is
  'Member-level detail for a persisted shadow run (par-shadow). One row per member whose would-charge disagrees with GymDesk: the kind (amount_mismatch | would_only | gymdesk_only), our would-charge cents, GymDesk actual cents, and our reason. FK to shadow_billing_runs with on delete cascade; a re-run of a day replaces its children. Pure record — it never charges or reconciles billing.';
