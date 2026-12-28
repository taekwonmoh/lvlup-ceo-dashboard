-- Undo 264. Turn both switches off first. It stops when a custom item was sold, or a price or the
-- suggestion list was changed, because the choices of a sold uniform are written down nowhere else.

do $$
begin
  if exists (select 1 from crm_feature_flags where key in ('shop_custom_orders', 'shop_rank_picks') and enabled) then
    raise exception 'Keep 264. Turn shop_custom_orders and shop_rank_picks off first.';
  end if;
  if exists (select 1 from shop_custom_orders where desk_line_id is not null or sale_key is not null) then
    raise exception 'Keep 264. A custom uniform or belt was sold.';
  end if;
  if exists (select 1 from shop_custom_prices where updated_by is not null) then
    raise exception 'Keep 264. An owner changed the price list.';
  end if;
  if exists (select 1 from shop_rank_picks where updated_by is not null) then
    raise exception 'Keep 264. Staff changed the suggestion list.';
  end if;
end $$;

drop table if exists shop_rank_picks;
drop table if exists shop_custom_orders;
drop table if exists shop_custom_prices;

delete from crm_feature_flags where key in ('shop_custom_orders', 'shop_rank_picks');

-- Without these two names, and with every other name it allowed or that is stored.
do $$
declare
  def text;
  keys text[] := '{}';
  quoted text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    keys := array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]);
  end if;
  keys := keys || coalesce((select array_agg(key) from crm_feature_flags), '{}');
  select string_agg(quote_literal(k), ', ' order by k) into quoted
    from (select distinct unnest(keys) as k) names where k not in ('shop_custom_orders', 'shop_rank_picks');
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
end $$;
