-- Lead check-ins have no GymDesk member id. Migration 114 dropped NOT NULL
-- on imported_checkins.member_id and left gymdesk_member_id required, so a
-- lead row with a blank member id is rejected.
-- A re-import marks earlier GymDesk memberships at that school superseded.
-- The row stays. This file only adds the status; the loader sets it.
-- Numbered 126. The next migration must be 127_*.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

alter table imported_checkins alter column gymdesk_member_id drop not null;

alter type membership_status add value if not exists 'superseded';

comment on column imported_checkins.gymdesk_member_id is
  'GymDesk member id when the check-in is a member. Blank for a lead check-in. member_id may also be blank.';
