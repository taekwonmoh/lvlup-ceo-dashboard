-- Six Authorize.net merchant accounts.
-- Migration 120 put both Go Ninja schools on one shared account (`goninja`).
-- This file does not edit 120. Each Go Ninja school drafts on its own account:
--   goninjaW → goninja_waunakee
--   goninjaV → goninja_verona
-- Those ids are not locations.id. 120 dropped the merchant_routes foreign key
-- so `goninja` could be stored. The same key is dropped on the other tables
-- that store the account a draft, a payment profile, or a load writes.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

alter table merchant_routes drop constraint if exists merchant_routes_merchant_location_id_fkey;
alter table payment_profiles drop constraint if exists payment_profiles_location_id_fkey;
alter table billing_shadow_runs drop constraint if exists billing_shadow_runs_merchant_location_id_fkey;
alter table billing_charge_runs drop constraint if exists billing_charge_runs_merchant_location_id_fkey;
alter table crm_private.identity_crosswalk drop constraint if exists identity_crosswalk_merchant_location_id_fkey;

update merchant_routes
   set merchant_location_id = 'goninja_waunakee',
       note = 'Go Ninja Waunakee drafts on its own Authorize.net account.'
 where location_id = 'goninjaW';

update merchant_routes
   set merchant_location_id = 'goninja_verona',
       note = 'Go Ninja Verona drafts on its own Authorize.net account.'
 where location_id = 'goninjaV';
