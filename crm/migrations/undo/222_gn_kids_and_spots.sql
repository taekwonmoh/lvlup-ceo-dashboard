-- Takes back 222_gn_kids_and_spots.sql. Not run by migrate: this folder is only for undoing by hand.
-- Undo 223 first. It stops, and changes nothing, once any child or spot exists.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from gn_spots) then
    raise exception 'STOP: children are signed up. The lists must be kept.';
  end if;
  if exists (select 1 from gn_kids) then
    raise exception 'STOP: there are children with allergies or pickup people. That must be kept.';
  end if;
end $guard$;

drop table if exists gn_spots;
drop table if exists gn_kids;
drop function if exists gn_one_name(text, text);
drop function if exists gn_runs(text);
drop function if exists gn_name(text);

delete from schema_migrations where name = '222_gn_kids_and_spots.sql';
commit;
