-- Takes back 272_app_shop_orders.sql. Not run by migrate: this folder is only for undoing by hand.
-- No payment is touched: what families paid stays in the ledger and on Orders. It stops, and changes
-- nothing, while a school has the switch on or once any family has ordered in the app, because who an
-- order is for is written down nowhere else.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  -- A second run finds no switch to ask about.
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'locations' and column_name = 'app_shop_orders_on') then
    if exists (select 1 from locations l where (to_jsonb(l)->>'app_shop_orders_on')::boolean) then
      raise exception 'STOP: ordering in the app is on at a school. Turn that off in Settings first.';
    end if;
  end if;
  if to_regclass('public.shop_app_orders') is not null then
    if exists (select 1 from shop_app_orders) then
      raise exception 'STOP: keep 272. A family ordered in the app.';
    end if;
  end if;
end $guard$;

drop table if exists shop_app_order_lines;
drop table if exists shop_app_orders;
alter table locations drop column if exists app_shop_orders_on;

delete from schema_migrations where name = '272_app_shop_orders.sql';
commit;
