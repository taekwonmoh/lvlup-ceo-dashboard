-- Takes back 210_party_times.sql. Not run by migrate: this folder is only for undoing by hand.
-- Undo 212 and 211 first. The sample times and extras stay put away: they were never real.
-- It stops, and changes nothing, if booking is on or any party time is open, because the Worker
-- from before 210 would offer that time without payment. Close every open time first.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from party_settings where booking_on) then
    raise exception 'STOP: booking on the website is on at a location. Turn it off on the party board first.';
  end if;
  if exists (select 1 from party_slots where status = 'open' and starts_at > now()) then
    raise exception 'STOP: there are open party times. Close them first, or the older Worker would book them without payment.';
  end if;
end $guard$;

drop index if exists party_slots_board_idx;
drop index if exists party_slots_one_start;
alter table party_slots
  drop column if exists closed_reason, drop column if exists closed_note, drop column if exists created_by,
  drop column if exists updated_by, drop column if exists updated_at;
drop table if exists party_settings;

delete from schema_migrations where name = '210_party_times.sql';
commit;
