-- Testing registration class gate — record, on each belt-test registration, how many
-- classes the student had attended since their last promotion at sign-up time, and whether
-- a staff member overrode the 12-class minimum to register an under-threshold student.
-- These are a LOG: the gate itself is enforced in the handler (src/belt-testing.ts), which
-- counts attendance + check-ins since the member's last member_rank_events award.
--
-- The minimum exists because the gym stopped charging a separate testing fee, so attendance
-- is the readiness floor instead of payment. Registration writes stay gated behind
-- BELT_TESTING_ENABLED (default '0'); while off nothing persists.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion of data. Does not enable charging, deletion, delivery, QBO, or webhooks.

alter table testing_registrations add column if not exists classes_at_registration integer;
alter table testing_registrations add column if not exists under_min_override boolean not null default false;

alter table testing_registrations drop constraint if exists testing_registrations_classes_chk;
alter table testing_registrations add constraint testing_registrations_classes_chk
  check (classes_at_registration is null or (classes_at_registration >= 0 and classes_at_registration <= 100000));

comment on column testing_registrations.classes_at_registration is
  'Classes attended since the last promotion, counted at registration. A log, not a live value.';
comment on column testing_registrations.under_min_override is
  'True when staff registered this student below the class minimum via an explicit override.';
