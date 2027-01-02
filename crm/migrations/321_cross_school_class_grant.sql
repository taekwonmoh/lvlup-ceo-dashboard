-- 321: a cross-school grant can name the classes it covers and a weekly cap.
--
-- membership_location_access already lets a membership check in and be booked
-- by staff at another school. These columns are optional. Null means the grant
-- is unchanged: every class at that school, and no extra weekly cap.
--
-- class_template_ids: class templates (the weekly series) the grant covers.
-- class_name_match: a class title or program name, matched without regard to case.
-- When both are set, a class is covered if it is one of those templates or its
-- title matches. max_bookings_per_week counts only bookings under this grant,
-- Monday through Sunday in America/Chicago.
--
-- Additive. No existing row is rewritten. Apply by hand, to the TEST database
-- first. Do not run npm run migrate against production.
-- Undo: migrations/undo/321_cross_school_class_grant.sql.

alter table membership_location_access add column if not exists class_template_ids uuid[];
alter table membership_location_access add column if not exists class_name_match text;
alter table membership_location_access add column if not exists max_bookings_per_week integer;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'membership_location_access_week_cap_chk'
  ) then
    alter table membership_location_access
      add constraint membership_location_access_week_cap_chk
      check (max_bookings_per_week is null or max_bookings_per_week >= 1);
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'membership_location_access_name_match_chk'
  ) then
    alter table membership_location_access
      add constraint membership_location_access_name_match_chk
      check (class_name_match is null or char_length(btrim(class_name_match)) between 1 and 80);
  end if;
end $$;
