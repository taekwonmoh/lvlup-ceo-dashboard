-- Pro Shop backorder & partially-ready fulfillment. Migration 045.
--
-- Adds two first-class STUDIO-PICKUP fulfillment statuses on top of the shipped
-- pro_shop_* tables (014), plus a per-line backorder flag and an append-only
-- order-event log that the staff fulfillment board reads.
--
--   * 'backorder'       — an order-level short-stock hold, reachable from and
--                         returnable to the 'ordered' ("Needs fulfilling") state,
--                         or straight to 'ready_for_pickup' when stock lands.
--   * 'partially_ready' — a multi-item order where some lines are ready and at
--                         least one line is on backorder. DERIVED from the per-line
--                         `backordered` flags by the worker, never hand-set.
--
-- The ship-to-home ladder is UNTOUCHED: 'ordered' -> 'packed' -> 'shipped' ->
-- 'delivered', still strictly one step forward. The two new values are pickup-only.
--
-- Additive and idempotent: it re-runs cleanly (drop-constraint-if-exists, add
-- column if not exists, create table/policy if not exists, create-or-replace the
-- status trigger). It renames NO existing enum value, so existing 'ordered' /
-- 'ready_for_pickup' / 'picked_up' rows are never stranded.
--
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd or
-- belfzlyvgjheudxhviyt, or to any other live database. Do not deploy it.
-- The ordered Supabase copy would be 20261202000045_pro_shop_backorder.sql.
-- Orders are sandbox previews. charged stays false. preview stays true. Nothing
-- here takes a card or a phone number. No tel: or sms: links.
-- Does not enable charging, QuickBooks, delivery, or webhooks.

-- ---------------------------------------------------------------------------
-- 1. Widen the pickup status ladder on pro_shop_orders.
--
-- 014 pins the status ladder inside an UNNAMED, inline combined CHECK that also
-- couples each fulfillment_method to its pickup/shipping columns. An unnamed check
-- cannot be dropped by a guessed name, and a NEW parallel check could not help
-- here: both checks are ANDed, so 014's would still reject 'backorder'. So we
-- discover the real (auto-generated) name of that combined check, drop it, and
-- re-add the SAME combined check with the two extra pickup statuses — preserving
-- every method/column coupling it enforced. The separate charged=false /
-- preview=true checks (also from 014) are left in place, untouched.
-- ---------------------------------------------------------------------------

alter table pro_shop_orders drop constraint if exists pro_shop_orders_fulfillment_combo;

do $$
declare
  cname text;
begin
  for cname in
    select con.conname
    from pg_constraint con
    join pg_class c on c.oid = con.conrelid
    join pg_namespace n on n.oid = c.relnamespace
    where c.relname = 'pro_shop_orders'
      and n.nspname = 'public'
      and con.contype = 'c'
      and con.conname <> 'pro_shop_orders_fulfillment_combo'
      and pg_get_constraintdef(con.oid) ilike '%ready_for_pickup%'
      and pg_get_constraintdef(con.oid) ilike '%fulfillment_method%'
  loop
    execute format('alter table public.pro_shop_orders drop constraint %I', cname);
  end loop;
end $$;

alter table pro_shop_orders
  add constraint pro_shop_orders_fulfillment_combo check (
    (
      fulfillment_method = 'studio_pickup'
      and pickup_location_id is not null
      and shipping_address is null
      and shipping_cents = 0
      and tracking_number is null
      and fulfillment_status in ('ordered', 'backorder', 'partially_ready', 'ready_for_pickup', 'picked_up')
    )
    or (
      fulfillment_method = 'ship_to_home'
      and pickup_location_id is null
      and shipping_address is not null
      and fulfillment_status in ('ordered', 'packed', 'shipped', 'delivered')
    )
  );

-- ---------------------------------------------------------------------------
-- 2. Per-line backorder flag. Drives 'partially_ready'. Defaults false so every
--    existing line is "in stock". Additive.
-- ---------------------------------------------------------------------------

alter table pro_shop_order_lines
  add column if not exists backordered boolean not null default false;

-- ---------------------------------------------------------------------------
-- 3. Replace the status-step trigger with an explicit transition graph.
--
-- 014's trigger only allowed a strictly-linear forward step. The widened pickup
-- graph below permits the board moves (ready, hold, back-to-queue) and their undo
-- edges, plus the derived 'partially_ready' / 'backorder' writes the worker makes
-- when per-line backorder flags change. SHIP-to-home stays exactly linear, one
-- step forward, as in 014. INSERT still must start at 'ordered'. charged/preview
-- stay locked. updated_at still bumps.
-- ---------------------------------------------------------------------------

create or replace function public.pro_shop_status_step()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  ship_flow text[] := array['ordered', 'packed', 'shipped', 'delivered'];
  prev int;
  nxt int;
  allowed text[];
begin
  if tg_op = 'INSERT' then
    if new.fulfillment_status <> 'ordered' then
      raise exception 'pro_shop_status_start';
    end if;
    if new.charged is distinct from false or new.preview is distinct from true then
      raise exception 'pro_shop_preview_only';
    end if;
    return new;
  end if;
  if new.fulfillment_method is distinct from old.fulfillment_method
     or new.family_id is distinct from old.family_id
     or new.member_id is distinct from old.member_id
     or new.charged is distinct from false
     or new.preview is distinct from true
  then
    raise exception 'pro_shop_locked_fields';
  end if;
  if new.fulfillment_status is distinct from old.fulfillment_status then
    if new.fulfillment_method = 'studio_pickup' then
      -- Explicit pickup transition graph (board moves + undo + derived holds).
      allowed := case old.fulfillment_status
        when 'ordered'          then array['ready_for_pickup', 'backorder', 'partially_ready']
        when 'backorder'        then array['ready_for_pickup', 'ordered', 'partially_ready']
        when 'partially_ready'  then array['ready_for_pickup', 'ordered', 'backorder']
        when 'ready_for_pickup' then array['picked_up', 'ordered']
        when 'picked_up'        then array['ready_for_pickup']
        else array[]::text[]
      end;
      if not (new.fulfillment_status = any (allowed)) then
        raise exception 'pro_shop_status_step';
      end if;
    else
      -- Ship-to-home: one linear step forward, unchanged from 014.
      prev := array_position(ship_flow, old.fulfillment_status);
      nxt := array_position(ship_flow, new.fulfillment_status);
      if prev is null or nxt is null or nxt <> prev + 1 then
        raise exception 'pro_shop_status_step';
      end if;
    end if;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists pro_shop_orders_status_step on pro_shop_orders;
create trigger pro_shop_orders_status_step
  before insert or update on pro_shop_orders
  for each row execute function public.pro_shop_status_step();

revoke all on function public.pro_shop_status_step() from public;

-- ---------------------------------------------------------------------------
-- 4. Append-only order-event log. One row per status change / backorder toggle /
--    note, so the board can show the latest note and an undo trail. Staff-written
--    only; it never charges and never takes a phone number or a tel:/sms: link.
-- ---------------------------------------------------------------------------

create table if not exists pro_shop_order_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references pro_shop_orders (id) on delete cascade,
  line_id uuid references pro_shop_order_lines (id) on delete cascade,
  event_type text not null,
  from_status text,
  to_status text,
  note text,
  actor_email text,
  created_at timestamptz not null default now(),
  check (event_type in ('status_change', 'backorder_set', 'backorder_clear', 'note')),
  check (
    note is null
    or (
      char_length(note) between 1 and 1000
      and note !~* 'tel:'
      and note !~* 'sms:'
    )
  )
);

create index if not exists pro_shop_order_events_order_idx
  on pro_shop_order_events (order_id, created_at desc);

-- ---------------------------------------------------------------------------
-- 5. RLS on the event log, matching 014's pro_shop_orders scope: owner, staff at
--    the order's home or pickup school; read-only for family. crm_app only, no
--    anon. The worker still scopes in code.
-- ---------------------------------------------------------------------------

alter table pro_shop_order_events enable row level security;

drop policy if exists pro_shop_order_events_select on pro_shop_order_events;
create policy pro_shop_order_events_select on pro_shop_order_events
  for select to crm_app
  using (
    exists (
      select 1 from pro_shop_orders o
      where o.id = pro_shop_order_events.order_id
        and (
          (select crm_private.actor_role()) = 'owner'
          or crm_private.staff_at(o.location_id)
          or (o.pickup_location_id is not null and crm_private.staff_at(o.pickup_location_id))
          or (
            (select crm_private.actor_role()) = 'family'
            and o.family_id = any (crm_private.actor_families())
          )
        )
    )
  );

drop policy if exists pro_shop_order_events_insert on pro_shop_order_events;
create policy pro_shop_order_events_insert on pro_shop_order_events
  for insert to crm_app
  with check (
    exists (
      select 1 from pro_shop_orders o
      where o.id = pro_shop_order_events.order_id
        and o.charged = false
        and o.preview = true
        and (
          (select crm_private.actor_role()) = 'owner'
          or crm_private.staff_at(o.location_id)
          or (o.pickup_location_id is not null and crm_private.staff_at(o.pickup_location_id))
        )
    )
  );

do $$ begin
  execute 'grant select, insert on pro_shop_order_events to crm_app';
exception when undefined_object then null;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on pro_shop_order_events from anon, authenticated';
  end if;
end $$;

comment on table pro_shop_order_events is
  'Append-only Pro Shop fulfillment-board log: status changes, per-line backorder toggles, and staff notes. Read-only history + undo trail. Never charges; no phone numbers.';

comment on column pro_shop_order_lines.backordered is
  'Per-line short-stock hold. Drives the DERIVED order status: any line backordered + any not => partially_ready; all backordered => backorder.';
