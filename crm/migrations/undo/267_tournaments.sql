-- Takes back 267_tournaments.sql. Not run by migrate: this folder is only for undoing by hand.
-- Put the Worker from before 267 back first. It stops, and changes nothing, once somebody signed up
-- for a tournament, because undoing would lose the events they picked.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from tournament_entries) then
    raise exception 'STOP: people picked their tournament events. That must be kept.';
  end if;
  if exists (select 1 from event_orders where second_event_id is not null) then
    raise exception 'STOP: a 2-tournament package was paid for. That must be kept.';
  end if;
end $guard$;

drop table if exists tournament_entry_changes;
drop table if exists tournament_entries;
drop table if exists tournament_rules;
drop table if exists tournament_settings;
drop index if exists event_orders_second_idx;
alter table event_orders drop column if exists second_seats, drop column if exists second_event_id;

delete from schema_migrations where name = '267_tournaments.sql';
commit;
