-- Staff Add/Edit Event fields, modeled on the current dashboard's Events form.
-- Additive only: it adds the columns the dashboard form has that the CRM events
-- table was missing, so a staff-created event can round-trip every field. It does
-- NOT touch the columns events-import.ts writes (name/event_type/location_id/
-- starts_on/ends_on/capacity/price_cents/description/brand/member_price_cents/
-- non_member_price_cents/published/registered), so the importer keeps working.
-- Supabase mirror filename: supabase/migrations/20261203000072_events_fields.sql
--   (recent migrations 028+ are local-only; this mirror line documents the name.)
-- Do not apply to live DB.
-- Do not deploy.
-- Performs no deletion.
-- Does not enable charging, deletion, delivery, QBO, or webhooks.
--
-- Dashboard form field -> events column:
--   NAME                -> name                 (already present, 001)
--   START date          -> starts_on            (already present, 001)
--   START time          -> start_time           (already present, 025, text "HH:MM")
--   END date            -> ends_on              (already present, 001)
--   END time            -> end_time             (NEW here, text "HH:MM")
--   LOCATION (All/each)  -> location_id (null = all/company-wide, already present)
--   TYPE                -> event_type           (check-set, already present, 001)
--   DESCRIPTION          -> description          (already present, 025)
--   HIDE FROM STUDENTS   -> hidden_from_students (NEW here; see note below)
--   FEATURED (pin)       -> featured             (NEW here)
--   ADD PHOTO            -> photo_url            (NEW here; a reference, not the file)
--
-- Hide-from-students representation: a NEW column `hidden_from_students` rather
-- than reusing `published`. `published` already means "public booking is offered"
-- and the importer lands rows published=false as a preview; overloading it would
-- conflict with that booking gate. `hidden_from_students` is the member-site
-- visibility flag only, independent of whether booking is live.

alter table events add column if not exists end_time text;
alter table events add column if not exists featured boolean not null default false;
alter table events add column if not exists hidden_from_students boolean not null default false;
alter table events add column if not exists photo_url text;
-- Availability DISPLAY mode (MyStudio-style). Cosmetic/marketing only: it changes
-- how spots-left is shown on the public page, never the real capacity. Booking is
-- always enforced against the true capacity − registered.
alter table events add column if not exists spots_display text not null default 'precise'
  check (spots_display in ('precise', 'half', 'limited', 'none'));

comment on column events.end_time is
  'Optional end time of day, stored as an "HH:MM" string (mirrors start_time).';
comment on column events.featured is
  'Staff pin: a featured event floats to the top of the member-site list.';
comment on column events.hidden_from_students is
  'When true the event is hidden from the member site. Independent of published (the booking gate).';
comment on column events.photo_url is
  'Optional banner/photo reference. The image file is stored elsewhere, not in this column.';
comment on column events.spots_display is
  'Public availability DISPLAY mode (precise|half|limited|none). Cosmetic only; real capacity enforcement is unchanged.';
