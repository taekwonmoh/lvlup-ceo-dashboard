-- Takes back 267_tournaments.sql. Not run by migrate: this folder is only for undoing by hand.
-- Put the Worker from before 267 back first. It stops, and changes nothing, once somebody signed up
-- for a tournament, because undoing would lose the events they picked.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from crm_feature_flags where key in ('tournament_paid_list', 'tournament_notice') and enabled) then
    raise exception 'STOP: a tournament switch is on. Turn it off first.';
  end if;
  if to_regclass('public.tournament_entries') is null then return; end if; -- A second run finds nothing to ask.
  if exists (select 1 from tournament_entries) then
    raise exception 'STOP: people picked their tournament events. That must be kept.';
  end if;
  if exists (select 1 from event_orders where second_event_id is not null) then
    raise exception 'STOP: a 2-tournament package was paid for. That must be kept.';
  end if;
  if exists (select 1 from tournament_prepaid) then
    raise exception 'STOP: there is a list of students who already paid. That must be kept.';
  end if;
end $guard$;

drop table if exists tournament_notices;
drop table if exists tournament_prepaid_extras;
drop table if exists tournament_prepaid;
drop table if exists tournament_entry_changes;
drop table if exists tournament_entries;
drop table if exists tournament_rules;
drop table if exists tournament_settings;
drop index if exists event_orders_second_idx;
alter table event_orders drop column if exists second_seats, drop column if exists second_event_id;

delete from crm_feature_flags where key in ('tournament_paid_list', 'tournament_notice');
-- The switch-name check keeps every other name.
do $$
declare
  def text := '';
  keys text[] := '{}';
  found text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is null then return; end if;
  for found in select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]
  loop
    keys := array_append(keys, found);
  end loop;
  keys := keys || coalesce((select array_agg(key) from crm_feature_flags), '{}');
  keys := array(select distinct k from unnest(keys) as k where k not in ('tournament_paid_list', 'tournament_notice'));
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute format(
    'alter table crm_feature_flags add constraint crm_feature_flags_key_check check (key in (%s))',
    (select string_agg(quote_literal(k), ', ' order by k) from unnest(keys) as k)
  );
end $$;

delete from schema_migrations where name = '267_tournaments.sql';
commit;
