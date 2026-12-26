-- Takes back 221_gn_sessions.sql. Not run by migrate: this folder is only for undoing by hand.
-- Undo 223 and 222 first. It stops, and changes nothing, once a location is on or a date exists.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from gn_settings where camps_on) then
    raise exception 'STOP: camps are on at a location. Turn them off first.';
  end if;
  if exists (select 1 from gn_sessions) then
    raise exception 'STOP: there are camp or Parent Night Out dates. They must be kept.';
  end if;
end $guard$;

drop table if exists gn_session_days;
drop table if exists gn_sessions;
drop table if exists gn_settings;

delete from schema_migrations where name = '221_gn_sessions.sql';
commit;
