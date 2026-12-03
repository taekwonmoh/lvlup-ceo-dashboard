-- Grokbot -> ATA belt-testing promotion hook (grok-ata).
--
-- The CRM side of the owner's ask: "after a belt testing, a button in the CRM
-- activates one of our Grok agents to process the promotion(s) on
-- atamartialarts.com." The CRM does TWO things and no more:
--   1. EMIT a signed job describing the promotion(s) — which students, from rank
--      -> to rank, the test date, location, and each student's ATA membership
--      number (migration 051 `members.ata_membership_number`).
--   2. Expose a signed STATUS CALLBACK the agent calls back with progress/result.
-- The AGENT and the ATA automation are Mike's side and OUT OF SCOPE here.
--
-- This migration is RECORD-ONLY. A job is a record of an intent to hand a
-- promotion to the agent; nothing in this feature charges a card, calls a
-- gateway, moves money, or (while gated off) sends any outbound HTTP. The signed
-- payload itself is not stored in plaintext — only its HMAC digest + signature are
-- kept, so the job is verifiable without re-exposing the body.
--
-- Three additive tables (all idempotent, create-if-not-exists):
--   * grok_ata_jobs — one row per emit: the testing-cycle ref (optional), the
--     overall status, the subject count, the signed payload's digest + signature,
--     the emitting staff actor, the test date, timestamps, and the agent's final
--     result jsonb. `status` starts 'queued' (flag off records queued and stops).
--   * grok_ata_job_subjects — the SUBJECT refs: one row per promoted student on a
--     job, with the member id, belt system, and from/to rank keys. The ATA number
--     is NOT stored here (it lives on the member; the signed payload carried it) —
--     this table is a queryable record of who moved and how far.
--   * grok_ata_job_events — the status/callback log: every emit/dispatch/callback
--     event on a job, deduped on the agent's `callback_id` (UNIQUE) so a redelivered
--     signed callback is idempotent. Verifying the HMAC happens in src/grok-ata.ts
--     BEFORE a row is written; an unsigned/invalid callback writes nothing.
--
-- Gate: the EMIT dispatch and the CALLBACK route are gated behind
-- GROK_ATA_ENABLED (default '0'). With the flag OFF, emit RECORDS the job as
-- 'queued' and performs NO outbound dispatch — the module imports no HTTP client,
-- so an external host (atamartialarts.com or any other) is unreachable from this
-- code path. The callback route is additionally disabled (404) without the
-- GROK_ATA_SIGNING_SECRET. This migration creates empty tables and enables no live
-- behavior on its own.
--
-- Canonical location ids only (waunakee, eastmad, verona, deforest, goninjaW,
-- goninjaV) via the members it references; no location is stored here directly.
--
-- Posture (every line true):
--   * Do not apply to Supabase project xxyndswrierztzdbjvrd or any other live database.
--   * Do not deploy it. Local tests may read this file; they do not need Postgres.
--   * Performs no deletion. Additive and idempotent (create table if not exists).
--   * Does not enable charging, deletion, delivery, QBO, or (while gated) webhooks.
--   * No row in this schema can record a charge — there are no money columns.
--
-- Numbered 063. Migrations 060 (external_ids firebase_events) and 061
-- (camp_registrations) are on main; 062 and 064 are reserved by concurrent
-- siblings. The ordered Supabase copy would be 20261203000063_grok_ata_jobs.sql
-- (the repo stopped committing per-migration supabase mirrors after 027; this
-- header is the record).

-- ---------------------------------------------------------------------------
-- 1. The emitted jobs
-- ---------------------------------------------------------------------------
create table if not exists grok_ata_jobs (
  id uuid primary key default gen_random_uuid(),
  -- Optional link to the testing cycle this promotion batch came out of (migration
  -- 018 testing_cycles). Null when emitted from an ad-hoc student list.
  testing_cycle_id text references testing_cycles (id),
  -- The belt test date the promotion is for (America/Chicago calendar date).
  test_date date not null,
  status text not null default 'queued'
    check (status in ('queued', 'dispatched', 'acknowledged', 'succeeded', 'partial', 'failed', 'error')),
  subject_count integer not null default 0 check (subject_count >= 0),
  -- HMAC digest (hex) of the canonical signed payload, and the signature itself.
  -- The plaintext payload is NOT persisted; these make the job verifiable later.
  payload_digest text not null,
  signature text not null,
  -- The staff/admin email that emitted the job.
  actor text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  dispatched_at timestamptz,
  last_callback_at timestamptz,
  -- The agent's final structured result (per-subject outcomes, errors). Null until
  -- a callback carries it.
  result jsonb
);

create index if not exists grok_ata_jobs_cycle_idx
  on grok_ata_jobs (testing_cycle_id, created_at);
create index if not exists grok_ata_jobs_status_idx
  on grok_ata_jobs (status, created_at);

-- ---------------------------------------------------------------------------
-- 2. The subjects (promoted students) on each job
-- ---------------------------------------------------------------------------
create table if not exists grok_ata_job_subjects (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references grok_ata_jobs (id) on delete cascade,
  member_id uuid not null references members (id),
  belt_system text not null check (belt_system in ('taekwondo', 'tigers', 'mini_tigers')),
  from_rank_key text,
  to_rank_key text not null,
  -- The agent's per-subject outcome, mirrored from the callback result for queryability.
  outcome text check (outcome in ('pending', 'succeeded', 'failed', 'skipped')),
  outcome_note text,
  unique (job_id, member_id)
);

create index if not exists grok_ata_job_subjects_member_idx
  on grok_ata_job_subjects (member_id);

-- ---------------------------------------------------------------------------
-- 3. The status / callback event log (idempotent on the agent's callback_id)
-- ---------------------------------------------------------------------------
create table if not exists grok_ata_job_events (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references grok_ata_jobs (id) on delete cascade,
  -- 'emit' | 'dispatch' | 'callback'. Who/what produced the event.
  kind text not null check (kind in ('emit', 'dispatch', 'callback')),
  -- The status this event moved (or tried to move) the job to.
  status text,
  -- The agent-supplied idempotency key on a callback. UNIQUE so a redelivered
  -- signed callback is a no-op. Null for the CRM's own emit/dispatch events.
  callback_id text unique,
  detail jsonb,
  created_at timestamptz not null default now()
);

create index if not exists grok_ata_job_events_job_idx
  on grok_ata_job_events (job_id, created_at);
