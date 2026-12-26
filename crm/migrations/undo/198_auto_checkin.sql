-- Takes back 198_auto_checkin.sql. Not run by migrate: this folder is only for undoing by hand.
-- Put the Worker from before 198 back first. It stops, and changes nothing, if a school has the
-- switch on or the system has checked anyone in, because undoing would lose who came to class.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from locations where auto_checkin_on) then
    raise exception 'STOP: automatic check-in is on at a school. Turn it off in Settings first.';
  end if;
  if exists (select 1 from checkins where source = 'system') then
    raise exception 'STOP: the system has checked students in. Those visits count toward belts and must be kept.';
  end if;
  if exists (select 1 from bookings where auto_checkin_at is not null) then
    raise exception 'STOP: staff have marked who came. Undoing would lose those marks.';
  end if;
end $guard$;

drop index if exists checkins_session_idx;
alter table checkins drop constraint if exists checkins_source_check;
alter table checkins add constraint checkins_source_check check (source in ('kiosk', 'qr', 'manual', 'staff'));

drop index if exists bookings_auto_checkin_idx;
alter table bookings drop column if exists auto_checkin_note;
alter table bookings drop column if exists auto_checkin_at;

alter table locations drop constraint if exists locations_auto_checkin_chk;
alter table locations drop column if exists auto_checkin_from;
alter table locations drop column if exists auto_checkin_on;

delete from schema_migrations where name = '198_auto_checkin.sql';
commit;
