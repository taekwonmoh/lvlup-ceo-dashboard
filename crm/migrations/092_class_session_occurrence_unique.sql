-- Idempotent materialization key for the class schedule BUILDER.
--
-- Publishing a class_template materializes one class_sessions row per occurrence date
-- (src/class-schedule.ts). Re-publishing the same window must NOT duplicate sessions,
-- so each template owns at most one session per calendar date. This partial unique
-- index is the conflict target for the publish insert's `on conflict do nothing`.
--
-- Partial (template_id is not null) so ad-hoc / detached sessions created outside the
-- builder — which carry no template_id — are unaffected and may still coexist freely.
-- Additive and safe to run on a populated table; if a duplicate already existed the
-- CREATE would fail, but no builder has ever written these rows (the write side is new).

create unique index if not exists class_sessions_template_occurrence_uniq
  on class_sessions (template_id, occurrence_on)
  where template_id is not null;
