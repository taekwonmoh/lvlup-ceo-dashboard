-- Takes back 223_gn_visits.sql. Not run by migrate: this folder is only for undoing by hand.
-- Undo 223, then 222, then 221, then 220. It stops, and changes nothing, once any child was checked in.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from gn_visits) then
    raise exception 'STOP: children were checked in. Who picked them up must be kept.';
  end if;
end $guard$;

drop function if exists gn_join_kids(uuid, uuid, text);
drop table if exists gn_visits;

delete from schema_migrations where name = '223_gn_visits.sql';
commit;
