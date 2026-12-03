-- Events importer crosswalk system (events-import).
--
-- The events importer carries FUTURE events from the current dashboard's Firebase
-- `ceo/events` node into the CRM `events` table and anchors idempotency on the
-- Firebase event key, recorded as an `external_ids` row (entity_type `event`,
-- system `firebase_events`). The shipped `external_ids_system_check` constraint
-- (migration 006) allows only gymdesk / firebase_student / authorize_cim /
-- firebase_family, so this one value has to be added for the crosswalk to insert.
--
-- The CRM `events` table itself already holds every column the importer writes
-- (name, event_type, location_id, starts_on, ends_on, capacity, price_cents,
-- brand, member_price_cents, non_member_price_cents, description, published —
-- from migrations 001 / 004 / 025), so NO events column is added or altered.
-- The only schema change needed is widening the external_ids system CHECK.
--
-- Numbered 060. Migrations 057 (rank), 058 (pro-shop), 059 (members-pipeline) are
-- reserved by concurrent sessions.
-- Additive and idempotent: the constraint is dropped-if-exists and re-created with
-- the extra value; no data is rewritten, no table is dropped.
-- Local tests may read this file. They do not need Postgres to run.
-- The ordered Supabase copy would be 20261203000060_external_ids_firebase_events.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Performs no deletion. Does not enable charging, deletion, delivery, QBO, or webhooks.

alter table external_ids drop constraint if exists external_ids_system_check;
alter table external_ids add constraint external_ids_system_check
  check (system in (
    'gymdesk', 'firebase_student', 'authorize_cim', 'firebase_family', 'firebase_events'
  ));

comment on constraint external_ids_system_check on external_ids is
  'Known crosswalk systems. firebase_events maps a CRM event to its source dashboard Firebase ceo/events key for the idempotent events importer.';
