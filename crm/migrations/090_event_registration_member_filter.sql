-- Indexes for the staff Members-list "registered / not registered for event X" filter.
--
-- The owner wants to segment the staff Members/pipeline list by whether a student HAS
-- or HAS NOT registered for a specific event (members-pipeline listPipeline now takes
-- an optional eventId + eventMode). That filter is a correlated EXISTS against the
-- event_registrations table that already ties a member OR a lead to an event — NO new
-- table and NO column: the registration data already exists. These two partial indexes
-- just make the EXISTS cheap:
--
--   event_registrations_event_member_active_idx — (event_id, member_id) for the member
--       buckets (Active / On Hold / Canceled), where a registration is not cancelled.
--   event_registrations_event_lead_active_idx   — (event_id, lead_id) for the lead and
--       trial buckets, where a registration is not cancelled.
--
-- Both are partial on `status <> 'cancelled'` because the filter only counts an active
-- (non-cancelled) registration as "registered"; a cancelled registration means the
-- student is NOT registered. member_id / lead_id are each nullable (a registration is
-- attributed to one or the other), so each index naturally skips the rows it does not
-- cover.
--
-- Additive and idempotent: both indexes are created only when absent (create index if
-- not exists); no table, column, or constraint is added, altered, or dropped. Numbered
-- 090 — 089 is the latest committed slot and 090 is unclaimed. The ordered Supabase copy
-- would be 20261204000090_event_registration_member_filter.sql (recent migrations 028+
-- are local-only; this line documents the name only).
--   * Do not apply to Supabase project xxyndswrierztzdbjvrd or any other live database.
--   * Do not deploy it. Local tests may read this file; they do not need Postgres.
--   * Performs no deletion of shipped data. Does not enable charging, deletion, delivery,
--     webhooks, or any mutation/send. A read-only list filter, no feature gate flipped.

create index if not exists event_registrations_event_member_active_idx
  on event_registrations (event_id, member_id)
  where status <> 'cancelled';

create index if not exists event_registrations_event_lead_active_idx
  on event_registrations (event_id, lead_id)
  where status <> 'cancelled';
