-- Member notes were keyed with the load date, so a second dry run inserted
-- a copy of every note. Keep the earliest row for each school, member, and
-- body. The loader now matches that body and rewrites the ref in place.
-- Payments, bookings, check-ins, ranks, leads, waivers, balances, and
-- schedules already use a stable key and are not collapsed here.
-- Numbered 128. The next migration must be 129_*.
-- Does not add a table. Does not add a client policy.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

delete from imported_member_notes extra
 where exists (
   select 1
     from imported_member_notes keep
    where keep.location_id = extra.location_id
      and keep.gymdesk_member_id = extra.gymdesk_member_id
      and keep.body = extra.body
      and (keep.imported_at, keep.id) < (extra.imported_at, extra.id)
 );
