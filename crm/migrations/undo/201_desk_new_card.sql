-- Takes back 201_desk_new_card.sql. Not run by migrate: this folder is only for undoing by hand.
-- No payment is touched: sales already made stay in the ledger. It stops, and changes nothing,
-- if a school still has the switch on.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from locations where desk_new_card_on) then
    raise exception 'STOP: new cards at the register are on at a school. Turn that off in Settings first.';
  end if;
end $guard$;

alter table locations drop column if exists desk_new_card_on;

delete from schema_migrations where name = '201_desk_new_card.sql';
commit;
