-- Go Ninja account keys match the routes from 121.
-- 113 seeded merchant_accounts.location_id as the school id (goninjaW, goninjaV).
-- 121 routes those schools to goninja_waunakee and goninja_verona and is left
-- as it was, because that file may already be applied. The loader and the
-- billing run look up the routed name. Those names are not locations.id, so
-- the locations foreign key on merchant_accounts.location_id comes off, the
-- same way 120 dropped it on merchant_routes.
-- Fees, the pause flag, and the environment already stored on a school-keyed
-- row move with the rename. A missing row is inserted sandbox, not chargeable.
-- This does not enable charging.
-- Numbered 125. The next migration must be 126_*.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

alter table merchant_accounts drop constraint if exists merchant_accounts_location_id_fkey;

update merchant_accounts
   set location_id = 'goninja_waunakee',
       label = 'Go Ninja Waunakee'
 where location_id = 'goninjaW'
   and not exists (
     select 1 from merchant_accounts existing
      where existing.location_id = 'goninja_waunakee'
   );

update merchant_accounts
   set location_id = 'goninja_verona',
       label = 'Go Ninja Verona'
 where location_id = 'goninjaV'
   and not exists (
     select 1 from merchant_accounts existing
      where existing.location_id = 'goninja_verona'
   );

insert into merchant_accounts (
  location_id, label, environment, live_billing_enabled, billing_paused,
  pass_through, card_fee_bps, card_fee_fixed_cents, ach_fee_bps, ach_fee_cents
) values
  ('goninja_waunakee', 'Go Ninja Waunakee', 'sandbox', false, false, true, 290, 0, 80, 0),
  ('goninja_verona', 'Go Ninja Verona', 'sandbox', false, false, true, 290, 0, 80, 0)
on conflict (location_id) do nothing;

-- A school-keyed row left beside the routed row is the old key. Drop it when
-- no charge still points at that uuid. A renamed row is no longer school-keyed.
delete from merchant_accounts old
 where old.location_id in ('goninjaW', 'goninjaV')
   and not exists (
     select 1 from charges c where c.merchant_account_id = old.id
   );

update merchant_routes
   set merchant_location_id = 'goninja_waunakee',
       note = 'Go Ninja Waunakee drafts on its own Authorize.net account.'
 where location_id = 'goninjaW';

update merchant_routes
   set merchant_location_id = 'goninja_verona',
       note = 'Go Ninja Verona drafts on its own Authorize.net account.'
 where location_id = 'goninjaV';
