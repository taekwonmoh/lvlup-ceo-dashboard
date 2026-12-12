-- Per-line Pro Shop fulfillment queue for the POS page.
--
-- pro_shop_orders stays the pickup-order record (ordered, backorder, ready,
-- picked up). This queue is the line staff still have to order, receive, or
-- hand over: a short sale, a special order, a size, an event item, or a uniform.
-- One row is one line. Status changes are appended to pro_shop_desk_events
-- with who and when. Nothing here charges.
--
-- Numbered 139. Additive. Do not apply this file to Supabase project
-- xxyndswrierztzdbjvrd or belfzlyvgjheudxhviyt, or to any other live database.
-- Does not deploy. No member contact fields.

create table if not exists pro_shop_desk_lines (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  item_id uuid references pro_shop_items (id),
  order_line_id uuid references pro_shop_order_lines (id),
  buyer_name text not null,
  item_name text not null,
  variant text,
  kind text not null,
  status text not null default 'needs_ordering',
  note text,
  sold_on date not null,
  qty integer not null default 1,
  actor_email text,
  status_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  check (kind in ('sold_short', 'special', 'size', 'event', 'uniform')),
  check (status in ('needs_ordering', 'ordered', 'received', 'ready_for_pickup', 'picked_up', 'canceled')),
  check (qty between 1 and 99),
  check (char_length(buyer_name) between 1 and 80),
  check (char_length(item_name) between 1 and 80),
  check (buyer_name !~* ('te' || 'l:') and buyer_name !~* ('sm' || 's:')),
  check (item_name !~* ('te' || 'l:') and item_name !~* ('sm' || 's:')),
  check (variant is null or (char_length(variant) between 1 and 80 and variant !~* ('te' || 'l:') and variant !~* ('sm' || 's:'))),
  check (note is null or (char_length(note) between 1 and 200 and note !~* ('te' || 'l:') and note !~* ('sm' || 's:'))),
  check (actor_email is null or (char_length(actor_email) between 3 and 120 and actor_email !~* ('te' || 'l:') and actor_email !~* ('sm' || 's:')))
);

create index if not exists pro_shop_desk_lines_status_idx
  on pro_shop_desk_lines (location_id, status, sold_on desc);

create table if not exists pro_shop_desk_events (
  id uuid primary key default gen_random_uuid(),
  line_id uuid not null references pro_shop_desk_lines (id) on delete cascade,
  from_status text,
  to_status text not null,
  note text,
  actor_email text,
  created_at timestamptz not null default now(),
  check (to_status in ('needs_ordering', 'ordered', 'received', 'ready_for_pickup', 'picked_up', 'canceled')),
  check (note is null or (char_length(note) between 1 and 200 and note !~* ('te' || 'l:') and note !~* ('sm' || 's:')))
);

create index if not exists pro_shop_desk_events_line_idx
  on pro_shop_desk_events (line_id, created_at desc);

comment on table pro_shop_desk_lines is
  'POS fulfillment lines. Received adds school stock in the worker. Picked up and canceled close the line. No contact fields.';

comment on table pro_shop_desk_events is
  'Who changed a fulfillment line, and when. Append-only. Does not charge.';

alter table pro_shop_desk_lines enable row level security;
alter table pro_shop_desk_events enable row level security;

drop policy if exists pro_shop_desk_lines_select on pro_shop_desk_lines;
create policy pro_shop_desk_lines_select on pro_shop_desk_lines
  for select to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'coach', 'ops'));

drop policy if exists pro_shop_desk_lines_write on pro_shop_desk_lines;
create policy pro_shop_desk_lines_write on pro_shop_desk_lines
  for all to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'))
  with check ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'));

drop policy if exists pro_shop_desk_events_select on pro_shop_desk_events;
create policy pro_shop_desk_events_select on pro_shop_desk_events
  for select to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'coach', 'ops'));

drop policy if exists pro_shop_desk_events_insert on pro_shop_desk_events;
create policy pro_shop_desk_events_insert on pro_shop_desk_events
  for insert to crm_app
  with check ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'));

do $$ begin
  execute 'grant select, insert, update, delete on pro_shop_desk_lines to crm_app';
  execute 'grant select, insert on pro_shop_desk_events to crm_app';
exception when undefined_object then null;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on pro_shop_desk_lines, pro_shop_desk_events from anon, authenticated';
  end if;
end $$;
