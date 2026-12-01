-- Confirmed Authorize.net CIM links for cutover.
-- A GymDesk member id is not a merchant customer id. The crosswalk import
-- sets link_status to confirmed. A household search that only proposes a
-- profile sets needs_staff_confirm. Null is not a confirmed link.
-- Numbered after 026. Main already uses 025 and 026 for the scheduler,
-- event links, party RSVP, waivers, and profile editing.
-- Local tests apply crm/migrations/027_payment_profile_link.sql.
-- The ordered Supabase copy is 20261201000027_payment_profile_link.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, QuickBooks, delivery, or webhooks.

alter table payment_profiles add column if not exists link_status text;
alter table payment_profiles drop constraint if exists payment_profiles_link_status_chk;
alter table payment_profiles add constraint payment_profiles_link_status_chk
  check (link_status is null or link_status in ('confirmed', 'needs_staff_confirm'));

comment on column payment_profiles.link_status is
  'confirmed: the cutover crosswalk set this Authorize.net customer profile id and payment profile id on this family and this school merchant account. needs_staff_confirm: a household-id search proposed this profile and staff have not confirmed it. Null is not a confirmed link. Billing does not look up a profile by GymDesk member id.';
