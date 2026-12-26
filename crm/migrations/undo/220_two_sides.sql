-- Takes back 220_two_sides.sql. Not run by migrate: this folder is only for undoing by hand.
-- Undo 223, 222 and 221 first. It stops, and changes nothing, while the sides are on for anyone.
-- The list of named logins (232) is a column of this table, so it goes with it, and 232 is forgotten too.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from crm_sides where open_to <> 'off') then
    raise exception 'STOP: the two sides are still on. Set crm_sides.open_to to off first.';
  end if;
end $guard$;

drop table if exists crm_sides;

delete from schema_migrations where name in ('220_two_sides.sql', '232_sides_named_logins.sql');
commit;
