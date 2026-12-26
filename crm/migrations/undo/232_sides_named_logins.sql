-- Takes back 232_sides_named_logins.sql. Not run by migrate: this folder is only for undoing by hand.
-- Undo it before 220. It stops, and changes nothing, while a login is still named, so nobody
-- loses the Go Ninja side without somebody deciding it. The Worker reads a missing column as nobody named.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  -- Read through to_jsonb, so a second run, with the column gone already, has nothing to stop for.
  if exists (select 1 from crm_sides s where coalesce(to_jsonb(s) -> 'also_logins', '[]'::jsonb) <> '[]'::jsonb) then
    raise exception 'STOP: a login is still named for the switch. Take every login off the list first.';
  end if;
end $guard$;

alter table crm_sides drop constraint if exists crm_sides_also_logins_chk;
alter table crm_sides drop column if exists also_logins;

delete from schema_migrations where name = '232_sides_named_logins.sql';
commit;
