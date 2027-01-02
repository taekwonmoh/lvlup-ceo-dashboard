-- Undo 321. Drops the optional class scope and weekly cap. Existing grant rows stay.
-- Safe to run twice.

alter table membership_location_access drop constraint if exists membership_location_access_week_cap_chk;
alter table membership_location_access drop constraint if exists membership_location_access_name_match_chk;
alter table membership_location_access drop column if exists max_bookings_per_week;
alter table membership_location_access drop column if exists class_name_match;
alter table membership_location_access drop column if exists class_template_ids;
