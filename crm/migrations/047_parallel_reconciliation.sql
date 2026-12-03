-- Parallel-run reconciliation (par-reconcile).
--
-- The RECONCILIATION layer over the persisted shadow-billing runs (par-shadow,
-- migration 046). par-shadow records, one day at a time, what the NEW (gated-off)
-- billing engine WOULD charge versus what GymDesk ACTUALLY charged, down to the
-- member-level discrepancies. This layer lets a finance reviewer drive each of
-- those discrepancies to a RESOLUTION and roll the whole parallel-run window up
-- into a PREPARED go/no-go recommendation, so the numbers are trusted before the
-- live flip.
--
-- NEVER charges, NEVER reconciles real money movement. These are review/sign-off
-- records only: a resolution is a human disposition of a disagreement ("explained:
-- GymDesk pro-rated, we charge full"), and a sign-off row is a COMPUTED
-- recommendation for the owner's separate par-signoff to act on — it changes
-- nothing live, submits no charge, and calls no gateway. Like 046, the module that
-- writes these tables (src/parallel-reconcile.ts) has no charge code path at all.
--
-- "Gated off": additive, record-only, behind the finance scope. There is NO new
-- feature flag — the route that writes these tables records and reads only.
--
-- TWO additive tables, siblings of the shipped record-only tables (checkins 040,
-- booking_capacity 042, account_adjustments 043, tax/receipts 044, shadow runs
-- 046). No shipped table is altered or dropped.
--
--   * shadow_discrepancy_resolutions — one row per resolved shadow discrepancy.
--                        Keyed to a discrepancy by its STABLE identity
--                        (run_id + member_id + kind) rather than by the
--                        shadow_billing_discrepancies.id, because par-shadow
--                        DELETEs and re-INSERTs the discrepancy children on every
--                        re-run (fresh ids each time) while the parent run row is
--                        UPSERTed in place (stable id). Keying to the run id + the
--                        member + the kind therefore survives a re-run of the day:
--                        a resolution is not wiped when the discrepancy row is
--                        regenerated, and it is cascade-deleted only if the whole
--                        run is deleted. A unique (run_id, member_id, kind) makes a
--                        re-resolution UPSERT in place rather than duplicate.
--                        Carries the review status, a required free-text note, an
--                        optional expected_cents (what we now believe is correct),
--                        the finance actor, and created/updated timestamps.
--   * parallel_reconciliation_signoffs — one row per (window_start, window_end,
--                        scope) go/no-go roll-up: the count of runs in the window,
--                        the total drift cents, the count of still-unresolved
--                        discrepancies, and a DERIVED recommendation
--                        (go | hold | no_go) computed from the documented thresholds
--                        (see src/parallel-reconcile.ts rollupWindow). This is a
--                        PREPARED recommendation for the owner's par-signoff — it is
--                        NOT the sign-off itself and nothing here goes live. Keyed on
--                        (window_start, window_end, coalesce(location_id,'__all__'))
--                        so re-preparing a window UPSERTs in place.
--
-- The go/no-go rule (documented in src/parallel-reconcile.ts, precedence first):
--   1. any discrepancy left needs_fix (a known bug in the new engine) -> no_go
--   2. any unresolved amount_mismatch (wrong dollar amount)           -> no_go
--   3. total window drift >= noGoMinDriftCents (default $100)          -> no_go
--   4. else any unresolved discrepancy at all                         -> hold
--   5. else total window drift >  goMaxDriftCents (default 0)          -> hold
--   6. else                                                           -> go
-- A discrepancy counts as RESOLVED only when its resolution status is 'explained'
-- or 'accepted'; 'open', 'investigating', 'needs_fix', or no resolution row at all
-- count as unresolved.
--
-- Money is always integer cents. Canonical location ids only (waunakee, eastmad,
-- verona, deforest, goninjaW, goninjaV).
--
-- Written by a FINANCE-scoped staff route through the normal API pool (like 046 /
-- account_adjustments / tax_rates / checkins), so NO row-level security block is
-- added; the route authorizes the writer (assertFinance + canSeeLocation for a
-- scoped run/window; an all-schools window requires full-school access). Shadow
-- and reconciliation numbers are finance-sensitive, so reads and writes both
-- require finance scope.
--
-- Additive and idempotent: tables and indexes are created only when absent and no
-- shipped table is altered or dropped.
-- Numbered after 046_shadow_billing_runs.sql (this file is 047).
-- Local tests apply crm/migrations/047_parallel_reconciliation.sql.
-- The ordered Supabase copy would be 20261202000047_parallel_reconciliation.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, QuickBooks, delivery, or webhooks.

create table if not exists shadow_discrepancy_resolutions (
  id uuid primary key default gen_random_uuid(),
  -- The persisted shadow run this disagreement belongs to. Cascade so deleting a
  -- run removes its resolutions. The run id is STABLE across re-runs (the run row
  -- is UPSERTed in place), which is why the resolution is keyed to it rather than
  -- to the regenerated discrepancy child row.
  run_id uuid not null references shadow_billing_runs (id) on delete cascade,
  -- The member + kind that, together with run_id, stably identify the discrepancy
  -- even after par-shadow regenerates the shadow_billing_discrepancies child rows.
  member_id text not null,
  kind text not null check (kind in ('amount_mismatch', 'would_only', 'gymdesk_only')),
  -- Where this disagreement stands in review. 'explained'/'accepted' mean resolved
  -- (counts as cleared for the roll-up); 'open'/'investigating'/'needs_fix' do not.
  -- 'needs_fix' flags a real bug in the new engine and forces a no_go.
  status text not null check (status in ('open', 'investigating', 'explained', 'accepted', 'needs_fix')),
  -- Required free-text disposition note. Never blank.
  resolution_note text not null check (length(btrim(resolution_note)) > 0),
  -- Optional: what we now believe the correct charge is, integer cents.
  expected_cents integer check (expected_cents is null or expected_cents >= 0),
  -- The finance staff who resolved it.
  actor_staff_id text,
  actor_email text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Idempotency: one resolution per (run, member, kind). A re-resolution UPSERTs in
-- place (the route uses on conflict do update), so dispositions can be revised
-- without piling up duplicates and survive a re-run of the same day.
create unique index if not exists shadow_discrepancy_resolutions_key_idx
  on shadow_discrepancy_resolutions (run_id, member_id, kind);
create index if not exists shadow_discrepancy_resolutions_run_idx
  on shadow_discrepancy_resolutions (run_id, status);

comment on table shadow_discrepancy_resolutions is
  'Human disposition of a shadow-billing discrepancy (par-reconcile). One row per (run_id, member_id, kind) — the STABLE identity of a par-shadow discrepancy, resilient to the child rows being regenerated on a re-run. Carries the review status (open|investigating|explained|accepted|needs_fix), a required note, and an optional expected_cents. FK to shadow_billing_runs on delete cascade. A review record only — it never charges or moves money.';

create table if not exists parallel_reconciliation_signoffs (
  id uuid primary key default gen_random_uuid(),
  -- Inclusive America/Chicago date window the roll-up covers.
  window_start date not null,
  window_end date not null,
  -- The school this window is scoped to, or NULL for an all-schools roll-up. A
  -- scoped window rolls up that school's scoped shadow runs; an all-schools window
  -- rolls up the all-schools (location_id null) shadow runs — the two scopes never
  -- mix, so a day is never double counted.
  location_id text references locations (id),
  -- Roll-up outputs. total_runs is how many shadow runs fell in the window+scope;
  -- total_drift_cents is the sum of their drift; unresolved_count is how many of
  -- their member-level discrepancies are not yet resolved.
  total_runs integer not null default 0 check (total_runs >= 0),
  total_drift_cents bigint not null default 0 check (total_drift_cents >= 0),
  unresolved_count integer not null default 0 check (unresolved_count >= 0),
  -- The DERIVED recommendation from the documented thresholds. A PREPARED input to
  -- the owner's separate par-signoff — not the sign-off itself; it changes nothing.
  recommendation text not null check (recommendation in ('go', 'hold', 'no_go')),
  -- The finance staff who prepared it.
  prepared_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (window_end >= window_start)
);

-- Idempotency: one prepared roll-up per (window, scope). Re-preparing UPSERTs in
-- place. NULL location folds to a sentinel so the "all schools" slot is unique too.
create unique index if not exists parallel_reconciliation_signoffs_key_idx
  on parallel_reconciliation_signoffs (window_start, window_end, coalesce(location_id, '__all__'));
create index if not exists parallel_reconciliation_signoffs_recent_idx
  on parallel_reconciliation_signoffs (window_end desc, created_at desc);

comment on table parallel_reconciliation_signoffs is
  'Prepared go/no-go roll-up over a parallel-run window (par-reconcile). One row per (window_start, window_end, scope): the run count, total drift cents, unresolved discrepancy count, and a DERIVED recommendation (go|hold|no_go) from the documented thresholds. A PREPARED recommendation for the owner''s par-signoff to act on — it is NOT the sign-off and changes nothing live. Keyed on (window_start, window_end, coalesce(location_id, ''__all__'')) so re-preparing replaces rather than duplicates.';
