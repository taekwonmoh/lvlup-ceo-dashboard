-- Recurring GymDesk schedule rows can reuse one session_id across dates.
-- Open party slots do this. The importer keys each occurrence by school,
-- session id, date, and start time, so the unique indexes have to match.
--
-- Numbered 153. Additive uniqueness change. Does not charge, does not send,
-- and does not remove rows. Apply to the TEST CRM database only when
-- reviewing this change. Do not apply it to Supabase project
-- ywyvprxxtbosdfsydhrg or xxyndswrierztzdbjvrd. Do not deploy.
--
-- Existing imported rows stay unique: the old index already allowed only one
-- row per school and session id. The new index allows one row per occurrence.

drop index if exists events_gymdesk_session_ref_uidx;
create unique index if not exists events_gymdesk_session_ref_uidx
  on events (location_id, gymdesk_session_ref, starts_on, start_time)
  where gymdesk_session_ref is not null;

comment on column events.gymdesk_session_ref is
  'GymDesk session id for this school. Recurring rows may share the id across dates. Unique with starts_on and start_time when set. Null on events that were not imported.';

drop index if exists class_sessions_gymdesk_session_ref_uidx;
create unique index if not exists class_sessions_gymdesk_session_ref_uidx
  on class_sessions (location_id, gymdesk_session_ref, occurrence_on, starts_at)
  where gymdesk_session_ref is not null;

comment on column class_sessions.gymdesk_session_ref is
  'GymDesk session id for this school. Recurring rows may share the id across dates. Unique with occurrence_on and starts_at when set.';
