-- Takes back 220_two_sides.sql. Not run by migrate: this folder is only for undoing by hand.
-- Undo 223, 222 and 221 first. It stops, and changes nothing, while the sides are on for anyone.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from crm_sides where open_to <> 'off') then
    raise exception 'STOP: the two sides are still on. Set crm_sides.open_to to off first.';
  end if;
end $guard$;

drop table if exists crm_sides;

delete from schema_migrations where name = '220_two_sides.sql';
commit;
