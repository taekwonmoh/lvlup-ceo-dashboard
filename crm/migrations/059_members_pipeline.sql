-- Staff Members pipeline (members-pipeline).
--
-- Makes the staff Members view real: a single pipeline that runs
-- Leads -> Trials -> Active / On Hold / Canceled, grouped exactly as the
-- owner's mock describes (Pipeline = Leads + Trials; Members = Active +
-- On Hold + Canceled). This is a STATUS board. It moves people between
-- states and records WHY and WHEN; it never charges a card, calls the
-- Authorize.net gateway, writes an invoice, or touches billing. Suspending
-- billing for an On Hold member and resuming it later is the (gated-off)
-- billing engine's job, not this file's.
--
-- Additive + idempotent. Every statement is `add column if not exists` /
-- `create index if not exists` / `set default` — it ALTERS no shipped column,
-- DROPS nothing, and adds no new table or enum. It builds ON the schema that
-- already exists:
--
--   * leads (001_core) + leads.pipeline_status (006_platform:
--       'new' | 'trial_booked' | 'trial_attended' | 'converted' | 'lost')
--       already models the lead/trial funnel. We REUSE it, not replace it.
--       The owner's shorthand "lead | trial_booked | trial_done | converted
--       | lost" maps onto the live column as new=lead and
--       trial_attended=trial_done. We do NOT add a `leads` table.
--   * members.status (001_core member_status enum:
--       'trial' | 'active' | 'hold' | 'cancelled' | 'inactive') already models
--       the enrolled side. We REUSE it. The mock's Active/On Hold/Canceled are
--       members.status active/hold/cancelled.
--   * the richer holds / cancellation_requests tables (001_core) stay UNTOUCHED
--       — they carry the approval + notice-period workflow the billing engine
--       needs. The pipeline board only needs a lightweight reason + date on the
--       member row itself, which is what this migration adds.
--
-- Do NOT apply this file to Supabase project xxyndswrierztzdbjvrd,
-- belfzlyvgjheudxhviyt, or any other live database. Do NOT deploy. It enables
-- no charging, no QBO, no delivery, and no webhooks. Local tests apply it
-- through crm/src/migrate.ts.

-- ---------------------------------------------------------------------------
-- Lead / trial funnel — add only what the pipeline needs on top of the
-- existing leads + pipeline_status columns.
-- ---------------------------------------------------------------------------

-- The scheduled (or attended) trial date. Null until a trial is booked.
alter table leads add column if not exists trial_on date;

-- When a lead/trial is converted, link the member it became so a repeated
-- convert is idempotent (and the funnel is traceable member <- lead).
alter table leads add column if not exists converted_member_id uuid references members (id);

-- The dashboard's leads come from the lvlupma.com website form. The public
-- form already sets an explicit `source` ('form:<slug>'); this default only
-- covers a future lvlupma.com intake that upserts a bare lead row, so the
-- Leads sub-nav can show the "lvlupma.com" origin badge the mock calls for.
-- It does not rewrite any existing row.
alter table leads alter column source set default 'lvlupma.com';

create index if not exists leads_pipeline_status_idx
  on leads (location_id, pipeline_status);

-- ---------------------------------------------------------------------------
-- Enrolled side — a lightweight reason + date on the member row for the
-- board's On Hold and Canceled columns. The member_status enum already has
-- 'hold' and 'cancelled'; these columns only annotate WHY and WHEN. No money.
-- ---------------------------------------------------------------------------

-- On Hold: the reason (reusing the existing hold_reason enum, never a new one)
-- and the date the member is expected to resume. Both null while active.
alter table members add column if not exists hold_reason hold_reason;
alter table members add column if not exists hold_resume_on date;

-- Canceled: a free-text reason and the date the cancellation took effect.
-- Both null while active / on hold.
alter table members add column if not exists cancel_reason text;
alter table members add column if not exists canceled_on date;

-- When the pipeline status last changed, for the board's "on hold since" /
-- "canceled on" annotations. Null for rows never moved by the pipeline.
alter table members add column if not exists status_changed_at timestamptz;

alter table members drop constraint if exists members_cancel_reason_chk;
alter table members add constraint members_cancel_reason_chk
  check (cancel_reason is null or char_length(cancel_reason) <= 500);

create index if not exists members_status_loc_idx
  on members (location_id, status);
