-- Undo 276. Turn shop_discounts, adp_auto_orders and shop_free_email off first, and undo 277 first.
-- It stops when a discount or a free item is on record, when a student is marked, or when a rule was
-- made or changed on the screen, because that is written down nowhere else. Every sale, payment and
-- order stays as it is.
-- It does NOT stop for the two lists of people (who sets up discounts, and who may give by hand and
-- take back) or for what the two free rules cover. Those are dropped with the tables. After 276 is run
-- again both lists are empty, so nobody can give by hand or take back until a person is added again,
-- and the two free rules cover nothing until prepared file 03 is run again.

do $$
begin
  if exists (select 1 from crm_feature_flags where key in ('shop_discounts', 'adp_auto_orders', 'shop_free_email') and enabled) then
    raise exception 'Keep 276. Turn shop_discounts, adp_auto_orders and shop_free_email off first.';
  end if;
  if to_regclass('public.program_applications') is not null then
    raise exception 'Keep 276. Undo 277 first.';
  end if;
  if to_regclass('public.shop_discount_rules') is null then return; end if; -- A second run finds nothing to ask.
  if exists (select 1 from shop_discount_uses) or exists (select 1 from shop_discount_sales) then
    raise exception 'Keep 276. A discount or a free item is on record.';
  end if;
  if exists (select 1 from shop_discount_marks) then
    raise exception 'Keep 276. A student is marked as already given.';
  end if;
  if exists (select 1 from shop_discount_rules where system_key is null or updated_by is not null) then
    raise exception 'Keep 276. A rule was made or changed on the screen.';
  end if;
end $$;

drop table if exists shop_discount_uses;
drop table if exists shop_discount_sales;
drop table if exists shop_discount_marks;
drop table if exists shop_discount_admins;
drop table if exists shop_discount_givers;
drop table if exists shop_discount_rule_targets;
drop table if exists shop_discount_rules;

delete from crm_feature_flags where key in ('shop_discounts', 'adp_auto_orders', 'shop_free_email');

-- Without these three names, and with every other name it allowed or that is stored.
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
    from (select distinct unnest(keys) as k) names where k not in ('shop_discounts', 'adp_auto_orders', 'shop_free_email');
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
end $$;
