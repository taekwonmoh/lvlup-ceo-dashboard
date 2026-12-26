-- Takes back 202_extend_classes.sql. Not run by migrate: this folder is only for undoing by hand.
-- Classes already on the calendar stay there. It stops, and changes nothing, if a school still
-- has the switch on.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from locations where extend_classes_on) then
    raise exception 'STOP: a school still keeps its weekly classes going. Turn that off in Schedule first.';
  end if;
end $guard$;

alter table locations drop column if exists extend_classes_on;

delete from schema_migrations where name = '202_extend_classes.sql';
commit;
