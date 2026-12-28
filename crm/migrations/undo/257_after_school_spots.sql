-- Takes back 257_after_school_spots.sql. Not run by migrate: this folder is only for undoing by hand.
-- Put the older Worker back first. It stops, and changes nothing, while a switch is on, or once a
-- family is in the list or got an email, because those records must be kept.
-- To stop using After School spots, turn the switches off on the After School page. That is enough.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  -- One question inside the other: with the tables gone, a second run finds nothing to ask.
  if to_regclass('public.gn_after_school') is not null then
    if exists (select 1 from gn_after_school where staff_on or wait_on or join_on or email_on) then
      raise exception 'STOP: After School spots are turned on. Turn every switch off first.';
    end if;
  end if;
  if to_regclass('public.gn_after_school_requests') is not null then
    if exists (select 1 from gn_after_school_requests) then
      raise exception 'STOP: families asked for a spot. The record of them must be kept.';
    end if;
  end if;
  if exists (select 1 from transactional_messages where kind = 'after_school') or exists (select 1 from outbound_message_log where kind = 'after_school') then
    raise exception 'STOP: After School emails went out. The record of them must be kept.';
  end if;
end $guard$;

drop table if exists gn_after_school_requests;
drop table if exists gn_after_school;

do $$
declare
  one record;
  kinds text[];
begin
  for one in select * from (values ('transactional_messages', 'transactional_messages_kind_check'), ('outbound_message_log', 'outbound_message_log_kind_check')) as t(tab, chk) loop
    select array_agg(distinct word[1]) into kinds
      from pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([a-z0-9_]+)''', 'g') as word
     where c.conname = one.chk and c.conrelid = to_regclass(one.tab);
    if 'after_school' = any (kinds) then
      execute format('alter table %I drop constraint %I', one.tab, one.chk);
      execute format('alter table %I add constraint %I check (kind in (%s))', one.tab, one.chk,
        (select string_agg(quote_literal(kind), ', ' order by kind) from unnest(array_remove(kinds, 'after_school')) as kind));
    end if;
  end loop;
end $$;

delete from schema_migrations where name = '257_after_school_spots.sql';
commit;
