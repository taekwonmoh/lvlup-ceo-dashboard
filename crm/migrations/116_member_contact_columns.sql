-- Contact columns for the full export. birth_date, belt_size, and the member
-- address columns already exist, so they are not added again.
-- guardians.phone and guardians.secondary_email already exist.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

alter table guardians add column if not exists email_2 text;
alter table guardians add column if not exists phone_2 text;

alter table members add column if not exists checkin_code text;
alter table members add column if not exists restrictions text;

alter table families add column if not exists address_line text;
alter table families add column if not exists city text;
alter table families add column if not exists state text;
alter table families add column if not exists postal_code text;

create unique index if not exists members_checkin_code_loc_idx
  on members (location_id, checkin_code)
  where checkin_code is not null and checkin_code <> '';

comment on column members.checkin_code is
  'Door code from GymDesk. Unique per school. Never printed by the loader.';
comment on column members.restrictions is
  'Restrictions or allergies from the Verona export. Not a phone number.';
