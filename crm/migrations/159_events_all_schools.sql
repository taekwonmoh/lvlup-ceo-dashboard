-- Event member visibility: this location only, or every school of the host brand.
--
-- Numbered 159. Latest file on main before this change is 158.
-- Additive and idempotent. Do not apply this file to a live database.
--
-- events.location_id stays the host venue. all_schools controls whether members
-- at the other schools of that brand can see and register. An all-LVLUP event
-- hosted at Waunakee keeps Waunakee as its venue and is visible to members at
-- Waunakee, Verona, East Madison, and DeForest.
--
-- Existing rows default to all_schools = false (this location only). Readers
-- also treat a legacy location_id IS NULL as all-schools.
-- Existing check constraints on events (visible_to_brands,
-- show_in_lvlup_member_portal) are left in place.

alter table events add column if not exists all_schools boolean not null default false;

comment on column events.all_schools is
  'When true, members at every school of this event''s brand can see and register. location_id stays the host venue. A legacy null location_id is treated as all-schools when reading.';

alter table events enable row level security;
