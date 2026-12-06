-- Pro-shop polish — promo codes + an order-level discount column.
--
-- Manage My Dojo and Spark both show promo codes ("Black Friday") and a cart/desk
-- discount at checkout. This adds a promo-code table and two columns on the preview order
-- so a discount can be recorded. NOTHING here charges: a pro-shop order is already a
-- charge-free preview (charged=false, preview=true); a promo only reduces its total.
--
-- Promo management writes are gated behind PROMO_CODES_ENABLED (default '0'). Applying a
-- code at checkout is pure price math and is not separately gated (the order never
-- charges). Variant color swatches need no column — pro_shop_items.variants is jsonb and
-- already accepts either a size string or a { label, color } object.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion. Does not enable charging, deletion, delivery, QBO, or webhooks.

create table if not exists shop_promo_codes (
  code text primary key check (code ~ '^[A-Z0-9]{3,24}$'),
  kind text not null check (kind in ('percent', 'fixed')),
  percent integer check (percent is null or (percent between 1 and 100)),
  amount_cents integer check (amount_cents is null or (amount_cents between 1 and 100000000)),
  brand text not null default 'shared' check (brand in ('lvlup', 'goninja', 'shared')),
  active boolean not null default true,
  starts_at timestamptz,
  ends_at timestamptz,
  created_by text,
  created_at timestamptz not null default now(),
  -- Exactly one of percent / amount_cents is set, matching kind.
  check ((kind = 'percent' and percent is not null and amount_cents is null)
      or (kind = 'fixed' and amount_cents is not null and percent is null))
);

-- Order-level discount. Additive with safe defaults so existing inserts are unaffected.
alter table pro_shop_orders add column if not exists discount_cents integer not null default 0
  check (discount_cents >= 0);
alter table pro_shop_orders add column if not exists promo_code text;

-- The order total was pinned to `subtotal + shipping` by a CHECK. Replace it with a
-- discount-aware one. Existing rows have discount_cents = 0, so they still satisfy it.
-- (Mirrors how migration 045 rebuilds a pro_shop_orders CHECK by definition, robust to the
-- auto-generated constraint name.)
do $$
declare cname text;
begin
  for cname in
    select con.conname
      from pg_constraint con
      join pg_class c on c.oid = con.conrelid
     where c.relname = 'pro_shop_orders'
       and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%total_cents%'
       and pg_get_constraintdef(con.oid) ilike '%subtotal_cents%'
       and pg_get_constraintdef(con.oid) ilike '%shipping_cents%'
       and pg_get_constraintdef(con.oid) not ilike '%discount_cents%'
  loop
    execute format('alter table public.pro_shop_orders drop constraint %I', cname);
  end loop;
end $$;

alter table pro_shop_orders
  add constraint pro_shop_orders_total_after_discount
  check (total_cents = subtotal_cents - discount_cents + shipping_cents);

-- Variant color swatches: an item variant may now be a size string OR a { label, color }
-- object. The order-line trigger validated the variant with the jsonb `?` operator, which
-- only matches string elements. Replace the function so it matches EITHER a string element
-- or an object's label. Mode and price checks are unchanged.
create or replace function public.pro_shop_line_ok()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  method text;
  modes text[];
  variants jsonb;
  price_cents integer;
begin
  select o.fulfillment_method into method
  from pro_shop_orders o
  where o.id = new.order_id;
  select i.fulfillment_modes, i.variants, i.price_cents
    into modes, variants, price_cents
  from pro_shop_items i
  where i.id = new.item_id;
  if method is null or modes is null or not (method = any (modes)) then
    raise exception 'pro_shop_mode_not_allowed';
  end if;
  if price_cents is null or new.unit_price_cents <> price_cents then
    raise exception 'pro_shop_price_mismatch';
  end if;
  if variants is not null and jsonb_typeof(variants) = 'array' and jsonb_array_length(variants) > 0 then
    if new.variant is null or not exists (
      select 1 from jsonb_array_elements(variants) as v
      where (jsonb_typeof(v) = 'string' and (v #>> '{}') = new.variant)
         or (jsonb_typeof(v) = 'object' and (v ->> 'label') = new.variant)
    ) then
      raise exception 'pro_shop_bad_variant';
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.pro_shop_line_ok() from public;

comment on table shop_promo_codes is
  'Pro-shop promo codes (percent or fixed off). Written only by the API pool (service role), gated by PROMO_CODES_ENABLED. Carries no money and charges nothing — a code only reduces a charge-free preview order total.';

alter table shop_promo_codes enable row level security;
