-- Takes back 305_gn_movement_academy.sql. Not run by migrate: this folder is only for undoing by hand.
-- Put the older Worker back first. It stops, and changes nothing, while the switch is on or while a
-- Movement Academy class, or a price for one, is there: a class has children and payments on it, and
-- those records are kept. Safe to run twice.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from information_schema.columns where table_name = 'gn_settings' and column_name = 'book_academy_on')
     and exists (select 1 from gn_settings where (to_jsonb(gn_settings)->>'book_academy_on')::boolean) then
    raise exception 'STOP: booking for Movement Academy is on. Turn it off first.';
  end if;
  if exists (select 1 from gn_sessions where kind = 'movement_academy') then
    raise exception 'STOP: there are Movement Academy classes. Their records must be kept.';
  end if;
  if exists (select 1 from gn_prices where kind = 'movement_academy') or exists (select 1 from gn_price_steps where kind = 'movement_academy') then
    raise exception 'STOP: there are Movement Academy prices. Take them away first.';
  end if;
  if exists (select 1 from information_schema.columns where table_name = 'gn_sessions' and column_name = 'min_age')
     and exists (select 1 from gn_sessions s where to_jsonb(s)->>'min_age' is not null or to_jsonb(s)->>'max_age' is not null) then
    raise exception 'STOP: a date has its own ages. Take them away first.';
  end if;
end $guard$;

alter table gn_sessions drop constraint if exists gn_sessions_ages_chk;
alter table gn_sessions drop column if exists max_age;
alter table gn_sessions drop column if exists min_age;
alter table gn_settings drop column if exists book_academy_on;

alter table gn_price_steps drop constraint if exists gn_price_steps_kind_check;
alter table gn_price_steps add constraint gn_price_steps_kind_check check (kind in ('summer_week', 'no_school_day', 'parent_night_out'));
alter table gn_prices drop constraint if exists gn_prices_kind_check;
alter table gn_prices add constraint gn_prices_kind_check check (kind in ('summer_week', 'no_school_day', 'parent_night_out'));
alter table gn_sessions drop constraint if exists gn_sessions_kind_check;
alter table gn_sessions add constraint gn_sessions_kind_check check (kind in ('summer_week', 'no_school_day', 'parent_night_out'));

delete from schema_migrations where name = '305_gn_movement_academy.sql';
commit;
