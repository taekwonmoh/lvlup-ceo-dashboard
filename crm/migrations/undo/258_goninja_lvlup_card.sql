-- Takes back 258_goninja_lvlup_card.sql. Not run by migrate: this folder is only for undoing by hand.
-- Put the Worker from before 258 back first. It stops, and changes nothing, once a Go Ninja bill was
-- charged on an LVLUP account: a refund has to know which account that was. To stop the rule itself,
-- turn the switch off. Nothing has to be undone for that.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  -- Read through to_jsonb, so a second run, with the columns gone already, has nothing to stop for.
  if exists (select 1 from recurring_billing_config c where to_jsonb(c)->>'goninja_uses_lvlup_card' = 'true') then
    raise exception 'STOP: Go Ninja still uses LVLUP cards. Turn the switch off first.';
  end if;
  if exists (select 1 from recurring_billing_items i where i.location_id in ('goninjaW', 'goninjaV') and to_jsonb(i)->>'merchant_location_id' in ('waunakee', 'eastmad', 'verona', 'deforest')) then
    raise exception 'STOP: a Go Ninja bill was charged on an LVLUP account. Where it was charged must be kept.';
  end if;
end $guard$;

drop table if exists goninja_card_choices;
alter table recurring_billing_items drop column if exists merchant_location_id;
alter table recurring_billing_config drop column if exists goninja_uses_lvlup_card;

delete from schema_migrations where name = '258_goninja_lvlup_card.sql';
commit;
