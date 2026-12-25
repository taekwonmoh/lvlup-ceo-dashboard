-- Pro Shop: orders that remember their stock, sales that can be finished later, and
-- staff corrections to which rows are the same product.
--
-- Numbered 172. Latest file on main before this change is 169.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Safe to apply before the new Worker: every new column has a default or allows null,
-- and the replaced checks and trigger accept everything the old ones did.

-- Which card a row belongs to when its name alone does not say. Null groups by name.
alter table pro_shop_items add column if not exists product_group text;
alter table pro_shop_items drop constraint if exists pro_shop_items_product_group_ck;
alter table pro_shop_items add constraint pro_shop_items_product_group_ck
  check (product_group is null
    or (char_length(product_group) between 1 and 80 and product_group !~* ('te' || 'l:') and product_group !~* ('sm' || 's:')));

comment on column pro_shop_items.product_group is
  'Card name staff chose for this row. Null means rows with the same category and name share a card. Display only.';

-- What this line did to the shelf count, so picking up and undoing put back exactly that.
do $$ begin
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'pro_shop_desk_lines' and column_name = 'stock_added_qty'
  ) then
    alter table pro_shop_desk_lines add column stock_added_qty integer not null default 0;
    -- Lines already received added their pieces under the earlier code.
    update pro_shop_desk_lines l set stock_added_qty = l.qty
     where l.item_id is not null and l.status in ('received', 'ready_for_pickup')
       and exists (select 1 from pro_shop_desk_events e where e.line_id = l.id and e.to_status = 'received');
  end if;
end $$;
alter table pro_shop_desk_lines add column if not exists stock_removed_qty integer not null default 0;
alter table pro_shop_desk_lines drop constraint if exists pro_shop_desk_lines_stock_ck;
alter table pro_shop_desk_lines add constraint pro_shop_desk_lines_stock_ck
  check (stock_added_qty >= 0 and stock_removed_qty >= 0 and stock_removed_qty <= stock_added_qty);

-- A retry of the same save returns the line already saved.
alter table pro_shop_desk_lines add column if not exists request_key text;
create unique index if not exists pro_shop_desk_lines_request_key_idx
  on pro_shop_desk_lines (request_key) where request_key is not null;

alter table pro_shop_desk_events add column if not exists is_undo boolean not null default false;

-- 'assigned' puts pieces that were counted but not placed onto a school. The total stays.
alter table pro_shop_stock_moves drop constraint if exists pro_shop_stock_moves_reason_check;
alter table pro_shop_stock_moves add constraint pro_shop_stock_moves_reason_check
  check (reason in ('received', 'sold', 'damaged', 'transfer', 'adjust', 'assigned', 'returned'));

-- One row per register sale, written before the money is taken and closed when the
-- stock is updated. A row left open is a sale whose stock still has to be finished.
create table if not exists pro_shop_sale_stock (
  sale_key text primary key,
  location_id text not null references locations (id),
  buyer_name text not null default 'Guest',
  method text not null,
  lines jsonb not null,
  status text not null default 'open',
  actor_email text,
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  check (sale_key ~ '^[A-Za-z0-9:_-]{8,80}$'),
  check (char_length(buyer_name) between 1 and 80 and buyer_name !~* ('te' || 'l:') and buyer_name !~* ('sm' || 's:')),
  check (method in ('card', 'cash', 'check', 'none')),
  check (jsonb_typeof(lines) = 'array'),
  check (status in ('open', 'done', 'dropped'))
);

create index if not exists pro_shop_sale_stock_open_idx
  on pro_shop_sale_stock (location_id, created_at) where status = 'open';

comment on table pro_shop_sale_stock is
  'Stock side of a register sale, keyed by the sale number. Done once per sale. No card data, no contact fields, and no amounts.';

alter table pro_shop_sale_stock enable row level security;

drop policy if exists pro_shop_sale_stock_select on pro_shop_sale_stock;
create policy pro_shop_sale_stock_select on pro_shop_sale_stock
  for select to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'));

drop policy if exists pro_shop_sale_stock_write on pro_shop_sale_stock;
create policy pro_shop_sale_stock_write on pro_shop_sale_stock
  for all to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'))
  with check ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'));

do $$ begin
  execute 'grant select, insert, update on pro_shop_sale_stock to crm_app';
exception when undefined_object then null;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on pro_shop_sale_stock from anon, authenticated';
  end if;
end $$;

-- The price and size are checked when a line is written. Marking an older line as
-- backordered must not fail because the price has changed since.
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
  if tg_op = 'UPDATE' then
    if new.order_id = old.order_id and new.item_id = old.item_id
       and new.unit_price_cents = old.unit_price_cents
       and new.variant is not distinct from old.variant then
      return new;
    end if;
  end if;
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
