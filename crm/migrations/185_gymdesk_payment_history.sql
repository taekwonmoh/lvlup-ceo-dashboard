-- The whole GymDesk payment history, kept so payments can be checked later.
--
-- Numbered 185. Additive and idempotent. Safe to re-run, and safe to apply while the Worker
-- from before it is live: that Worker neither reads nor writes anything new here.
-- Record-only. It does not charge, refund, or send, and it changes no schedule, price, bill
-- date, membership, or student. It deletes no row.
--
-- gymdesk_history_loads and gymdesk_history_rows keep what each GymDesk file said, row by row,
-- so the CRM can be compared with GymDesk after GymDesk is closed. Shop orders get their own
-- tables, because imported_pro_shop_sales joined orders together and dropped their numbers.

create table if not exists imported_shop_orders (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  gymdesk_ref text not null,
  order_number text not null default '',
  invoice_ref text not null default '',
  gateway_txn_ref text not null default '',
  gymdesk_member_id text not null default '',
  member_id uuid references members (id),
  family_id uuid references families (id),
  customer_name text not null default '',
  customer_email text not null default '',
  billed_to text not null default '',
  sold_on date not null,
  sold_at timestamptz,
  sold_by text not null default '',
  channel text not null default '',
  method_label text not null default '',
  discount_code text not null default '',
  discount_cents integer,
  amount_cents integer not null,
  tax_cents integer,
  fee_cents integer,
  total_cents integer not null,
  refunded_cents integer,
  status text not null,
  imported_at timestamptz not null default now(),
  unique (location_id, gymdesk_ref),
  check (char_length(customer_name) <= 200 and customer_name !~* ('te' || 'l:') and customer_name !~* ('sm' || 's:')),
  check (char_length(customer_email) <= 200 and customer_email !~* ('te' || 'l:') and customer_email !~* ('sm' || 's:')),
  check (char_length(billed_to) <= 200 and billed_to !~* ('te' || 'l:') and billed_to !~* ('sm' || 's:')),
  check (char_length(method_label) <= 80)
);

create index if not exists imported_shop_orders_school_day_idx on imported_shop_orders (location_id, sold_on);
create index if not exists imported_shop_orders_member_idx on imported_shop_orders (member_id) where member_id is not null;
create index if not exists imported_shop_orders_family_idx on imported_shop_orders (family_id) where family_id is not null;
create index if not exists imported_shop_orders_txn_idx on imported_shop_orders (gateway_txn_ref);

comment on table imported_shop_orders is
  'One GymDesk Pro Shop order, from GymDesk''s Sales list. Record-only: it does not charge. A blank family_id means nobody knows which family bought it.';

create table if not exists imported_shop_order_lines (
  order_id uuid not null references imported_shop_orders (id),
  line_no integer not null check (line_no >= 1),
  item_name text not null check (char_length(item_name) between 1 and 400),
  sku text not null default '',
  qty integer not null check (qty >= 1),
  amount_cents integer,
  primary key (order_id, line_no)
);

comment on table imported_shop_order_lines is
  'What was on a GymDesk shop order. amount_cents is null when GymDesk did not give the item its own price. The money is on the order.';

-- The older shop rows stay. One that a full order now stands for is marked and no longer counted.
alter table imported_pro_shop_sales add column if not exists replaced_by_order_id uuid references imported_shop_orders (id);
create index if not exists imported_pro_shop_sales_replaced_idx on imported_pro_shop_sales (replaced_by_order_id) where replaced_by_order_id is not null;
comment on column imported_pro_shop_sales.replaced_by_order_id is
  'The full GymDesk order this older row was part of. Set means the order is counted and this row is not.';

create table if not exists gymdesk_history_loads (
  id text primary key check (id ~ '^[A-Za-z]{3,20}:[a-z_]{3,20}:[0-9a-f]{12}$'),
  location_id text not null references locations (id),
  source text not null check (source in ('payments', 'sales', 'sales_direct', 'sales_online')),
  exported_on date not null,
  first_on date,
  complete_through date not null,
  row_count integer not null check (row_count >= 0),
  total_cents bigint not null,
  not_loaded jsonb not null default '[]'::jsonb check (jsonb_typeof(not_loaded) = 'array'),
  created_at timestamptz not null default now(),
  merged_at timestamptz,
  check (complete_through <= exported_on)
);

comment on table gymdesk_history_loads is
  'One GymDesk export file. complete_through is the last whole day it covers. not_loaded lists rows that could not be read: a row number and a reason, nothing else. merged_at is set when its rows are in the payment history.';

create table if not exists gymdesk_history_rows (
  load_id text not null references gymdesk_history_loads (id),
  row_no integer not null check (row_no >= 1),
  location_id text not null references locations (id),
  gymdesk_ref text not null,
  gymdesk_member_id text not null default '',
  person_name text not null default '',
  paid_on date not null,
  scheduled_on date,
  invoice_ref text not null default '',
  gateway_txn_ref text not null default '',
  status text not null,
  amount_cents integer not null,
  tax_cents integer,
  fee_cents integer,
  total_cents integer not null,
  refunded_cents integer,
  method_label text not null default '',
  billed_to text not null default '',
  description text not null default '',
  category text not null default '',
  -- Shop orders only: when, who sold it, where, the discount, and the items.
  sale jsonb,
  payment_id uuid references imported_payments (id) on delete set null,
  order_id uuid references imported_shop_orders (id) on delete set null,
  primary key (load_id, row_no)
);

create index if not exists gymdesk_history_rows_payment_idx on gymdesk_history_rows (payment_id) where payment_id is not null;
create index if not exists gymdesk_history_rows_order_idx on gymdesk_history_rows (order_id) where order_id is not null;
create index if not exists gymdesk_history_rows_school_idx on gymdesk_history_rows (location_id);

comment on table gymdesk_history_rows is
  'What a GymDesk export file said, one row per payment or shop order, and the CRM row it belongs to. Kept for comparing. Never read as money.';

-- One card charge can pay several GymDesk invoices, so a transaction number is not unique.
-- The replacement index accepts everything the old one did.
create index if not exists imported_payments_gateway_txn_lookup_idx on imported_payments (gateway_txn_ref, location_id)
  where gateway_txn_ref is not null;
drop index if exists imported_payments_gateway_txn_idx;
create index if not exists imported_payments_invoice_idx on imported_payments (location_id, invoice_ref) where invoice_ref is not null;

-- Only the server reads these. No browser role and no app role gets them.
alter table imported_shop_orders enable row level security;
alter table imported_shop_order_lines enable row level security;
alter table gymdesk_history_loads enable row level security;
alter table gymdesk_history_rows enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on imported_shop_orders, imported_shop_order_lines, gymdesk_history_loads, gymdesk_history_rows from anon, authenticated';
  end if;
end $$;
