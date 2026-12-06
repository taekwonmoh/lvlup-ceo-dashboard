-- SmartPages: custom registration form fields on an event.
--
-- Manage My Dojo and Spark both let a registration page collect custom questions (a
-- "division" dropdown, a birthdate, a free-text note). This adds a field SCHEMA to each
-- event so the public page can render those questions. The collected ANSWERS are echoed
-- back in the (preview) registration result — event registration stays preview-only and
-- charge-free (registerFamilyForEvent persists nothing), so this stores no attendee data
-- and charges nothing.
--
-- custom_fields is a jsonb array of { key, label, type, required, options? }. Writing it
-- is gated behind the existing EVENTS_WRITE_ENABLED (default '0'); while off the admin
-- writer persists nothing. Reading it is open (the public page needs the schema).
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion. Does not enable charging, deletion, delivery, QBO, or webhooks.

alter table events add column if not exists custom_fields jsonb not null default '[]'::jsonb;

alter table events drop constraint if exists events_custom_fields_is_array;
alter table events add constraint events_custom_fields_is_array
  check (jsonb_typeof(custom_fields) = 'array');

comment on column events.custom_fields is
  'SmartPages registration form field SCHEMA (jsonb array of { key, label, type, required, options? }). Display/validation only; answers are not persisted (event registration is preview-only). Written by the events-admin writer, gated by EVENTS_WRITE_ENABLED.';
