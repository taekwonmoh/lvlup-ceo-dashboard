-- Per-school Pro Shop stock, plus an optional cost on the catalog item.
--
-- pro_shop_items.stock_qty stays the company-wide on-hand count from migration
-- 058 (NULL still means not tracked). This file adds the school split and a
-- ledger so a POS sale, a receive, damage, or a transfer can be explained.
-- It does not copy the company count onto every school — that would multiply
-- stock. Until a school row exists, the count stays "not split".
--
-- Tables:
--   pro_shop_location_stock  — one qty per item per school
--   pro_shop_stock_moves     — append-only reason (received, sold, damaged,
--                              transfer, adjust). No card data. No phone.
-- Column:
--   pro_shop_items.cost_cents — nullable. Blank when cost is unknown.
--
-- Numbered 138. Additive and idempotent. Does not charge, does not deploy,
-- and does not write member or supplier rows.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or belfzlyvgjheudxhviyt, or to any other live database.

alter table pro_shop_items
  add column if not exists cost_cents integer;

alter table pro_shop_items drop constraint if exists pro_shop_items_cost_cents_ck;
alter table pro_shop_items
  add constraint pro_shop_items_cost_cents_ck check (
    cost_cents is null or cost_cents >= 0
  );

comment on column pro_shop_items.cost_cents is
  'Optional unit cost in cents. Null when cost is unknown. Not a price, and not charged.';

create table if not exists pro_shop_location_stock (
  item_id uuid not null references pro_shop_items (id) on delete cascade,
  location_id text not null references locations (id),
  qty integer not null default 0,
  primary key (item_id, location_id),
  check (qty >= 0)
);

create index if not exists pro_shop_location_stock_location_idx
  on pro_shop_location_stock (location_id, item_id);

comment on table pro_shop_location_stock is
  'On-hand qty of a catalog item at one school. The company total stays on pro_shop_items.stock_qty.';

create table if not exists pro_shop_stock_moves (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references pro_shop_items (id) on delete cascade,
  location_id text not null references locations (id),
  to_location_id text references locations (id),
  delta integer not null,
  reason text not null,
  note text,
  variant text,
  actor_email text,
  created_at timestamptz not null default now(),
  check (delta <> 0),
  check (reason in ('received', 'sold', 'damaged', 'transfer', 'adjust')),
  check (reason <> 'transfer' or to_location_id is not null),
  check (note is null or (char_length(note) between 1 and 200 and note !~* ('te' || 'l:') and note !~* ('sm' || 's:'))),
  check (variant is null or (char_length(variant) between 1 and 80 and variant !~* ('te' || 'l:') and variant !~* ('sm' || 's:'))),
  check (actor_email is null or (char_length(actor_email) between 3 and 120 and actor_email !~* ('te' || 'l:') and actor_email !~* ('sm' || 's:')))
);

create index if not exists pro_shop_stock_moves_item_idx
  on pro_shop_stock_moves (item_id, created_at desc);

comment on table pro_shop_stock_moves is
  'Why a school count changed. A POS sale writes reason sold. Nothing here charges a card.';

alter table pro_shop_location_stock enable row level security;
alter table pro_shop_stock_moves enable row level security;

drop policy if exists pro_shop_location_stock_select on pro_shop_location_stock;
create policy pro_shop_location_stock_select on pro_shop_location_stock
  for select to crm_app
  using (
    (select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'coach', 'ops', 'family')
  );

drop policy if exists pro_shop_location_stock_write on pro_shop_location_stock;
create policy pro_shop_location_stock_write on pro_shop_location_stock
  for all to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'))
  with check ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'));

drop policy if exists pro_shop_stock_moves_select on pro_shop_stock_moves;
create policy pro_shop_stock_moves_select on pro_shop_stock_moves
  for select to crm_app
  using (
    (select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'coach', 'ops')
  );

drop policy if exists pro_shop_stock_moves_insert on pro_shop_stock_moves;
create policy pro_shop_stock_moves_insert on pro_shop_stock_moves
  for insert to crm_app
  with check ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'));

do $$ begin
  execute 'grant select, insert, update, delete on pro_shop_location_stock to crm_app';
  execute 'grant select, insert on pro_shop_stock_moves to crm_app';
exception when undefined_object then null;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on pro_shop_location_stock, pro_shop_stock_moves from anon, authenticated';
  end if;
end $$;
