-- Data-retention review attestation snapshots (leg-retention).
--
-- The go-live PROOF of a retention posture. The retention report itself
-- (src/retention-report.ts) is READ-ONLY and NON-DESTRUCTIVE: for a scope it COUNTS,
-- per data class (liability waivers, financial records, member PII, consent/comms
-- logs, raw check-ins, internal review records), how many records are past the
-- retention window defined in RETENTION_SCHEDULE / crm/docs/data-retention.md. That
-- read needs no table.
--
-- This ONE additive table only RECORDS a point-in-time attestation of those rolled-up
-- per-class candidate counts, so the cutover / owner's sign-off can cite "as of
-- <date>, N records past their retention window, by class" without re-running the
-- report. A snapshot row is a COMPUTED review record — it stores ONLY counts (a
-- counts-only JSON of per-class tallies), NO member identity, NO record id, NO PII,
-- NO revenue; it is never the sign-off itself and it changes nothing live.
--
-- PERFORMS NO DELETION. The module that writes this table (src/retention-report.ts)
-- builds NO purge/delete/anonymize path at all — it issues only select/count queries
-- over the data-class tables and writes only this attestation row. It NEVER signs, it
-- NEVER charges, it NEVER moves money, and it NEVER flips a gate. Actual disposition
-- of past-window records is explicitly OUT OF SCOPE here and left to a future,
-- separately-reviewed, owner-gated step. Every write is finance-scoped and rejects a
-- card/phone payload up front. There is NO new feature flag.
--
-- "Gated off": additive, record-only, behind the finance scope. No shipped table is
-- altered or dropped; nothing here enables charging, deletion, delivery, or webhooks.
--
-- Written by a FINANCE-scoped staff route through the normal API pool (like 046 / 047
-- / 048 / 049 / account_adjustments / tax_rates / checkins), so NO row-level security
-- block is added; the route authorizes the writer (assertFinance; an all-schools
-- snapshot requires full-school access, a scoped snapshot requires canSeeLocation).
-- Retention candidate counts are compliance/finance-sensitive, so reads and writes
-- both require finance scope.
--
-- Additive and idempotent: the table and its indexes are created only when absent and
-- no shipped table is altered or dropped.
-- Numbered after 049_waiver_coverage_snapshots.sql (this file is 050).
-- The ordered Supabase copy would be 20261202000050_retention_review_snapshots.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Performs no deletion. Does not enable charging, deletion, delivery, or webhooks.

create table if not exists retention_review_snapshots (
  id uuid primary key default gen_random_uuid(),
  -- The America/Chicago date the attestation was taken. One snapshot per scope per
  -- day; re-attesting the same scope the same day UPSERTs in place.
  taken_on date not null,
  -- The school this snapshot is scoped to, or NULL for an all-schools attestation.
  scope_location text references locations (id),
  -- Counts-only per-class tallies at the moment the snapshot was taken:
  --   { "<class>": { "total": N, "pastWindow": M, "unknown": K, "disposition": "purge" } }
  -- No record ids, no member identity, no PII — just how many are past the window.
  class_counts jsonb not null default '{}'::jsonb,
  -- Total records past their retention window across every reported class (the
  -- candidate count the future, gated disposition step would act on).
  candidates integer not null default 0 check (candidates >= 0),
  -- How many classes were counted in this scope (a scoped view omits company-wide
  -- classes that cannot be bounded to one school).
  classes_reported integer not null default 0 check (classes_reported >= 0),
  -- The finance staff who took the attestation.
  prepared_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Idempotency: one snapshot per (day, scope). Re-attesting UPSERTs in place. A NULL
-- location folds to a sentinel so the "all schools" slot is unique too.
create unique index if not exists retention_review_snapshots_key_idx
  on retention_review_snapshots (taken_on, coalesce(scope_location, '__all__'));
create index if not exists retention_review_snapshots_recent_idx
  on retention_review_snapshots (taken_on desc, created_at desc);

comment on table retention_review_snapshots is
  'Point-in-time data-retention review attestation (leg-retention). One row per (taken_on, scope): counts-only per-class tallies of how many records are past their retention window, computed by the READ-ONLY, NON-DESTRUCTIVE retention report (src/retention-report.ts), so the cutover / owner''s sign-off can cite "as of <date>, N past-window candidates, by class". A COMPUTED review record only — it stores no record id, member identity, or PII, deletes nothing, charges nothing, and flips no gate. Disposition of past-window records is out of scope and left to a future, owner-gated step. Keyed on (taken_on, coalesce(scope_location, ''__all__'')) so re-attesting a scope the same day replaces rather than duplicates.';
