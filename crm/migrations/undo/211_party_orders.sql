-- Takes back 211_party_orders.sql. Not run by migrate: this folder is only for undoing by hand.
-- Undo 212 first. It stops, and changes nothing, once anyone has pressed Pay.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from party_orders) then
    raise exception 'STOP: there are party payments. Their record must be kept.';
  end if;
end $guard$;

drop table if exists party_orders;

delete from schema_migrations where name = '211_party_orders.sql';
commit;
