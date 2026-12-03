-- Parallel-run QuickBooks reconciliation (par-qbo).
--
-- The QBO TIE-OUT layer of the parallel run. par-shadow (migration 046) persists,
-- one day at a time, what the NEW (gated-off) billing engine WOULD charge versus
-- what GymDesk actually charged; par-reconcile (migration 047) drives the
-- member-level discrepancies to a go/no-go. This layer proves the BOOKS tie out:
-- for a window, it compares the QuickBooks journal/revenue the new engine WOULD
-- produce (per category / account / school) against the GymDesk-era booked
-- figures, and records whether the ledgers agree ("books match" / "off by $X").
--
-- NEVER charges, NEVER syncs to QuickBooks, NEVER moves money. These are
-- produced/compared EXPORT records only: the new engine's would-be journal lines
-- reconciled against the GymDesk-booked figures a finance reviewer supplies. The
-- module that writes these tables (src/qbo-parallel.ts) has no gateway/charge path
-- and no Intuit call at all, and every write runs under assertQboOffline(env) so the
-- QBO sync path (QBO_SYNC_ENABLED, QBO_ENABLED — both stay "0") can never fire. A
-- reconciliation row is a COMPUTED tie-out check; a prepared books-match input to
-- the owner's separate par-signoff. It changes nothing live and submits nothing.
--
-- "Gated off": additive, record-only, behind the finance scope. There is NO new
-- feature flag — the route reuses the existing QBO_ENABLED / QBO_SYNC_ENABLED gates
-- (both "0") and keeps working read-only with them off.
--
-- TWO additive tables, siblings of the shipped record-only tables (checkins 040,
-- booking_capacity 042, account_adjustments 043, tax/receipts 044, shadow runs 046,
-- reconciliation sign-offs 047). No shipped table is altered or dropped.
--
--   * qbo_parallel_reconciliations — one row per (window_start, window_end, scope)
--                        QBO tie-out. our_journal_cents is the total our would-be
--                        journal books over the window; gymdesk_booked_cents is the
--                        total GymDesk booked over the same window (from the supplied
--                        GymDesk figures); variance_cents is the signed difference
--                        (our - gymdesk); line_variance_count is how many
--                        category/account/school lines disagree beyond tolerance; and
--                        a DERIVED status (tie_out | variance | blocked) from the
--                        documented tolerance rule (see src/qbo-parallel.ts
--                        reconcileQboWindow). A PREPARED books-match input to the
--                        owner's par-signoff — not the sign-off itself. Keyed on
--                        (window_start, window_end, coalesce(location_id,'__all__'))
--                        so re-running a window UPSERTs in place.
--   * qbo_parallel_line_variances — child rows (FK on delete cascade), one per
--                        category/account/school line that differs: the category_id
--                        (one of the QBO revenue categories, or null for an
--                        account-level line), the QBO account_name, the class_name
--                        (school), our_cents, gymdesk_cents, the signed variance_cents,
--                        and a note — so finance sees exactly which accounts are off.
--
-- The tie-out rule (documented in src/qbo-parallel.ts, precedence first):
--   1. abs(total variance) >= blockMinVarianceCents (default $100)  -> blocked
--   2. else abs(total variance) <= totalTolCents (default 0) AND no
--      single line off by more than perLineTolCents (default 0)     -> tie_out
--   3. else (some line off, or total off but below the block floor)  -> variance
-- "blocked" dominates: a materially off ledger cannot be signed off, however the
-- per-line figures fall.
--
-- Money is always integer cents. Canonical location ids only (waunakee, eastmad,
-- verona, deforest, goninjaW, goninjaV). Variance is signed; the totals are
-- non-negative dollar sums.
--
-- Written by a FINANCE-scoped staff route through the normal API pool (like 046 /
-- 047 / account_adjustments / tax_rates / checkins), so NO row-level security block
-- is added; the route authorizes the writer (assertFinance + canSeeLocation for a
-- scoped window; an all-schools window requires full-school access). QBO/booking
-- numbers are finance-sensitive, so reads and writes both require finance scope.
--
-- Additive and idempotent: tables and indexes are created only when absent and no
-- shipped table is altered or dropped.
-- Numbered after 047_parallel_reconciliation.sql (this file is 048).
-- Local tests apply crm/migrations/048_qbo_parallel_reconciliation.sql.
-- The ordered Supabase copy would be 20261202000048_qbo_parallel_reconciliation.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, QuickBooks, QBO sync, delivery, or webhooks.

create table if not exists qbo_parallel_reconciliations (
  id uuid primary key default gen_random_uuid(),
  -- Inclusive America/Chicago date window the tie-out covers.
  window_start date not null,
  window_end date not null,
  -- The school this window is scoped to, or NULL for an all-schools tie-out. A
  -- scoped window reconciles that school's would-be books; an all-schools window
  -- reconciles every school together — the two scopes never mix.
  location_id text references locations (id),
  -- Our side: the total would-be QuickBooks journal/revenue the new (gated-off)
  -- engine produces over the window+scope, integer cents.
  our_journal_cents bigint not null default 0 check (our_journal_cents >= 0),
  -- GymDesk side: the total GymDesk-booked revenue over the same window+scope, from
  -- the supplied GymDesk figures, integer cents.
  gymdesk_booked_cents bigint not null default 0 check (gymdesk_booked_cents >= 0),
  -- Signed difference (our_journal_cents - gymdesk_booked_cents). Can be negative
  -- (our books under GymDesk) or positive; 0 means the totals match.
  variance_cents bigint not null default 0,
  -- How many category/account/school lines disagree beyond the per-line tolerance.
  line_variance_count integer not null default 0 check (line_variance_count >= 0),
  -- The DERIVED tie-out status from the documented tolerance rule. A PREPARED
  -- books-match input to the owner's separate par-signoff — it changes nothing.
  status text not null check (status in ('tie_out', 'variance', 'blocked')),
  -- The finance staff who prepared it.
  prepared_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (window_end >= window_start)
);

-- Idempotency: one tie-out per (window, scope). Re-running UPSERTs in place. NULL
-- location folds to a sentinel so the "all schools" slot is unique too.
create unique index if not exists qbo_parallel_reconciliations_key_idx
  on qbo_parallel_reconciliations (window_start, window_end, coalesce(location_id, '__all__'));
create index if not exists qbo_parallel_reconciliations_recent_idx
  on qbo_parallel_reconciliations (window_end desc, created_at desc);

comment on table qbo_parallel_reconciliations is
  'Prepared QuickBooks tie-out over a parallel-run window (par-qbo). One row per (window_start, window_end, scope): our would-be journal total, the GymDesk-booked total, the signed variance, the count of disagreeing category/account/school lines, and a DERIVED status (tie_out|variance|blocked) from the documented tolerance rule. A PREPARED books-match input to the owner''s par-signoff — NOT the sign-off; it produces/compares export records only and never charges or syncs to QuickBooks. Keyed on (window_start, window_end, coalesce(location_id, ''__all__'')) so re-running replaces rather than duplicates.';

create table if not exists qbo_parallel_line_variances (
  id uuid primary key default gen_random_uuid(),
  -- The parent tie-out this line belongs to. Cascade so re-running a window (which
  -- DELETEs + re-INSERTs the child lines) and deleting the parent both clean up.
  reconciliation_id uuid not null references qbo_parallel_reconciliations (id) on delete cascade,
  -- The QBO revenue category this line is for (one of the catalog category ids), or
  -- NULL for an account-level line (refunds, fees, credits).
  category_id text,
  -- The QuickBooks account this line posts to (e.g. '4010 LVLUP Tuition').
  account_name text not null,
  -- The QuickBooks class / school this line is under, or NULL for a company-level
  -- adjustment account.
  class_name text,
  -- Our side vs the GymDesk side for this one line, integer cents.
  our_cents bigint not null default 0 check (our_cents >= 0),
  gymdesk_cents bigint not null default 0 check (gymdesk_cents >= 0),
  -- Signed difference for this line (our_cents - gymdesk_cents).
  variance_cents bigint not null default 0,
  -- Optional free-text note on why the line is off.
  note text,
  created_at timestamptz not null default now()
);

create index if not exists qbo_parallel_line_variances_parent_idx
  on qbo_parallel_line_variances (reconciliation_id);

comment on table qbo_parallel_line_variances is
  'Per category/account/school line variance for a par-qbo tie-out. One row per line that disagrees beyond tolerance: category_id (or null for an account-level line), account_name, class_name (school), our_cents, gymdesk_cents, the signed variance_cents, and a note. FK to qbo_parallel_reconciliations on delete cascade; the parent replaces its children on every re-run. A review record only — it never charges or syncs to QuickBooks.';
