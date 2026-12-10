-- Five Authorize.net merchant accounts.
-- Waunakee, East Madison, Verona, and DeForest each keep their own account.
-- Both Go Ninja schools draft on one Go Ninja account (`goninja`).
-- That id is not a school. locations.id stays the six canonical schools, so
-- merchant_routes.merchant_location_id can no longer require a locations row.
-- DeForest is not the Waunakee account.
-- A member can keep more than one active membership at a school.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

alter table merchant_routes drop constraint if exists merchant_routes_merchant_location_id_fkey;

update merchant_routes
   set merchant_location_id = 'goninja',
       note = 'Go Ninja Authorize.net merchant. Both Go Ninja schools draft here. Not the Waunakee account.'
 where location_id in ('goninjaW', 'goninjaV');

update merchant_routes
   set merchant_location_id = 'deforest',
       note = 'DeForest drafts on its own Authorize.net account.'
 where location_id = 'deforest';

drop index if exists memberships_gymdesk_loc_idx;
