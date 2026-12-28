-- Takes back 252_party_short_links.sql. Not run by migrate: this folder is only for undoing by hand.
--
-- STOP AND READ. Families who booked after 252 hold only short links, goninja.net/p/... and /h/...
--   1. Putting a Worker from before the short links back kills all of them, without this file: every one
--      answers "This link does not work" until a Worker that knows them is back. No link is lost.
--      So go back only to a Worker that knows them. The one that was live before 252 ran is the first.
--   2. This file kills them for good. Running 252 again makes other host links.
-- The long links keep working in both cases. To see who has to get a long link, before you do either:
--   select b.id, b.location_id from party_bookings b join party_slots s on s.id = b.slot_id
--    where b.guest_short is not null and b.status = 'booked' and s.starts_at > now();
-- This file is almost never needed: the columns bother no Worker, old or new. It stops, and changes
-- nothing, unless you say that it is fine:
--   set party.drop_short_links = 'yes';

begin;
set local lock_timeout = '5s';

do $guard$
begin
  -- Read through to_jsonb, so a second run, with the columns gone already, has nothing to stop for.
  if exists (select 1 from party_bookings b where to_jsonb(b) ->> 'guest_short' is not null or to_jsonb(b) ->> 'host_short' is not null)
     and coalesce(current_setting('party.drop_short_links', true), '') <> 'yes' then
    raise exception 'STOP: parties have short links that families may have sent out. See the top of this file.';
  end if;
end $guard$;

drop trigger if exists party_bookings_short_links on party_bookings;
drop function if exists party_short_links_follow();
drop function if exists party_short_codes(uuid);
drop function if exists party_new_guest_short(text, text, uuid);
drop function if exists party_new_host_short();
drop function if exists party_host_last(text);
drop index if exists party_bookings_guest_short_uidx;
drop index if exists party_bookings_host_short_uidx;
alter table party_bookings drop column if exists guest_short, drop column if exists host_short;

delete from schema_migrations where name = '252_party_short_links.sql';
commit;
