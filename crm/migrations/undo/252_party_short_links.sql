-- Takes back 252_party_short_links.sql. Not run by migrate: this folder is only for undoing by hand.
-- Put the Worker from before 252 back first. Most of the time that is enough: these columns bother nobody.
--
-- After this, every short link that was sent out is dead, and running 252 again makes new host links.
-- The long links keep working. So it stops, and changes nothing, unless you say that it is fine:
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

drop function if exists party_short_codes(uuid, boolean);
drop function if exists party_new_host_short();
drop function if exists party_host_last(text);
drop index if exists party_bookings_guest_short_uidx;
drop index if exists party_bookings_host_short_uidx;
alter table party_bookings drop column if exists guest_short, drop column if exists host_short;

delete from schema_migrations where name = '252_party_short_links.sql';
commit;
