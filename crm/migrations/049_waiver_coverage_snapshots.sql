-- Waiver coverage attestation snapshots (leg-waiver).
--
-- The go-live PROOF layer over the existing waiver library (migration 026). The
-- coverage report itself (src/waiver-coverage.ts) is READ-ONLY: for a scope it
-- classifies every ACTIVE member against the membership waiver template(s) that
-- apply to them (from waiver_rules, honoring brand + location + per-member
-- overrides) as covered / missing / needs_resign / not_applicable, straight from
-- waiver_signatures and waiver_template_versions. That read needs no table.
--
-- This ONE additive table only RECORDS a point-in-time attestation of those rolled-
-- up counts, so the cutover / owner's par-signoff can cite "as of <date>, N members
-- covered, M missing, K need a re-sign" without re-running the report. A snapshot
-- row is a COMPUTED review record — it stores NO member identity, NO signature, and
-- NO revenue; it is never the sign-off itself and it changes nothing live.
--
-- NEVER signs a waiver, NEVER charges, NEVER moves money, NEVER flips a gate. The
-- module that writes this table (src/waiver-coverage.ts) has no signature-write path
-- and no gateway/charge path at all; every write is finance-scoped and rejects a
-- card/phone payload up front. There is NO new feature flag — the report and the
-- snapshot work read-only/record-only behind the finance scope.
--
-- "Gated off": additive, record-only, behind the finance scope. No shipped table is
-- altered or dropped; nothing here enables charging, delivery, webhooks, or a live
-- waiver-enforcement flip (WAIVER_ENFORCEMENT_ENABLED stays off).
--
-- Written by a FINANCE-scoped staff route through the normal API pool (like 046 /
-- 047 / 048 / account_adjustments / tax_rates / checkins), so NO row-level security
-- block is added; the route authorizes the writer (assertFinance + canSeeLocation
-- for a scoped snapshot; an all-schools snapshot requires full-school access).
-- Coverage counts are compliance/finance-sensitive, so reads and writes both require
-- finance scope.
--
-- Additive and idempotent: the table and its indexes are created only when absent
-- and no shipped table is altered or dropped.
-- Numbered after 048_qbo_parallel_reconciliation.sql (this file is 049).
-- Local tests apply crm/migrations/049_waiver_coverage_snapshots.sql.
-- The ordered Supabase copy would be 20261202000049_waiver_coverage_snapshots.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, waiver enforcement, delivery, or webhooks.

create table if not exists waiver_coverage_snapshots (
  id uuid primary key default gen_random_uuid(),
  -- The America/Chicago date the attestation was taken. One snapshot per scope per
  -- day; re-attesting the same scope the same day UPSERTs in place.
  taken_on date not null,
  -- The school this snapshot is scoped to, or NULL for an all-schools attestation. A
  -- scoped snapshot covers that school's active members; an all-schools snapshot
  -- covers every school together.
  scope_location text references locations (id),
  -- An optional brand filter ('lvlup' | 'goninja'), or NULL for both brands.
  scope_brand text check (scope_brand is null or scope_brand in ('lvlup', 'goninja')),
  -- Rolled-up member counts at the moment the snapshot was taken.
  covered integer not null default 0 check (covered >= 0),
  missing integer not null default 0 check (missing >= 0),
  needs_resign integer not null default 0 check (needs_resign >= 0),
  -- Active members to whom no membership waiver template applies (a config gap,
  -- counted on its own so it never inflates "covered").
  not_applicable integer not null default 0 check (not_applicable >= 0),
  -- Every active member evaluated in the scope (covered + missing + needs_resign +
  -- not_applicable).
  total integer not null default 0 check (total >= 0),
  -- The finance staff who took the attestation.
  prepared_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (total = covered + missing + needs_resign + not_applicable)
);

-- Idempotency: one snapshot per (day, scope). Re-attesting UPSERTs in place. NULL
-- location/brand fold to sentinels so the "all schools" / "both brands" slots are
-- unique too.
create unique index if not exists waiver_coverage_snapshots_key_idx
  on waiver_coverage_snapshots (taken_on, coalesce(scope_location, '__all__'), coalesce(scope_brand, ''));
create index if not exists waiver_coverage_snapshots_recent_idx
  on waiver_coverage_snapshots (taken_on desc, created_at desc);

comment on table waiver_coverage_snapshots is
  'Point-in-time waiver coverage attestation (leg-waiver). One row per (taken_on, scope): the rolled-up counts of active members classified covered / missing / needs_resign / not_applicable by the READ-ONLY coverage report (src/waiver-coverage.ts), so the cutover / owner''s par-signoff can cite "as of <date>, N covered, M missing". A COMPUTED review record only — it stores no member identity or signature, signs no waiver, charges nothing, and flips no gate. Keyed on (taken_on, coalesce(scope_location, ''__all__''), coalesce(scope_brand, '''')) so re-attesting a scope the same day replaces rather than duplicates.';
