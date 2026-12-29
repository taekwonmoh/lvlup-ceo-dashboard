-- 277: automatic ADP orders. The forms the website hands over, the two free items of each form, and
-- one row of settings.
--
-- Needs 276 first: the free sale of an item is written by the discount engine, and the switch
-- adp_auto_orders is a row 276 made. This file adds no switch and turns none on. It reads nothing
-- from 278, 279 or 281: the upgrade tables are looked for when the code runs.
--
-- New tables only. No table the CRM already has is altered, shop_custom_prices included, so the
-- register's size list is what it was. Safe to run twice. Takes no long lock.
--
-- Row rules are on, with no policy and no grant, as in 276. The Worker reads these tables as their
-- owner. Every other role is refused, so no family login can read a form.
--
-- A form keeps no age, no birth date, no rank, no phone number and no pay note. The door drops them.

do $$ begin
  if to_regclass('public.shop_discount_uses') is null then raise exception 'Run 276 first.'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 1. One row per form the door took.
-- ---------------------------------------------------------------------------
create table if not exists program_applications (
  id uuid primary key default gen_random_uuid(),
  -- One key is one form, however often the website sends it.
  request_key text not null unique check (request_key ~ '^[A-Za-z0-9_-]{16,64}$'),
  program text not null check (program in ('adp', 'tiger-leaders')),
  -- The school the family picked. Null when they picked Other.
  location_id text check (location_id in ('waunakee', 'eastmad', 'verona', 'deforest')),
  -- Only the name part of the box: the text before the first comma or digit.
  applicant_name text not null check (char_length(applicant_name) between 1 and 80),
  email text not null check (email = lower(email) and char_length(email) between 3 and 120),
  uniform_size text not null default '' check (char_length(uniform_size) <= 8),
  name_on_uniform text not null default '' check (char_length(name_on_uniform) <= 60),
  weapon_size_form text check (weapon_size_form in ('youth', 'adult')),
  -- Staff tick it. The uniform then is never placed from the card.
  adidas boolean not null default false,
  member_id uuid references members (id) on delete set null,
  matched_by text check (matched_by in ('auto', 'staff')),
  matched_by_email text,
  matched_at timestamptz,
  -- The earlier form of the same student. A row with same_as never has items.
  same_as uuid references program_applications (id),
  settled_at timestamptz,
  settled_by text,
  approved_at timestamptz,
  approved_by text,
  fee_confirmed_at timestamptz,
  fee_confirmed_by text,
  fee_note text check (char_length(fee_note) between 3 and 200),
  hold_at timestamptz,
  hold_by text,
  hold_note text check (char_length(hold_note) between 3 and 200),
  -- Staff said the size on an old form is still right.
  size_checked_at timestamptz,
  size_checked_by text,
  received_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint program_applications_same_chk check (same_as is null or same_as <> id)
);

create index if not exists program_applications_member_idx on program_applications (member_id);
create index if not exists program_applications_email_idx on program_applications (lower(email));
create index if not exists program_applications_received_idx on program_applications (received_at desc);

comment on table program_applications is
  'ADP and Tiger Leaders forms from lvlupma.com, as the door took them. No age, birth date, rank, phone or pay note is kept.';

-- ---------------------------------------------------------------------------
-- 2. Two rows per form that is not a second form: one uniform, one weapon.
-- ---------------------------------------------------------------------------
create table if not exists adp_free_items (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references program_applications (id),
  item text not null check (item in ('uniform', 'weapon')),
  state text not null default 'waiting' check (state in ('waiting', 'placed', 'had_before', 'declined', 'taken_back')),
  -- The last hard stop of a try to place it. Cleared on the next try.
  problem text check (problem in ('not_covered', 'rule_off')),
  -- The size that was picked, never the age.
  weapon_size text check (weapon_size in ('youth', 'adult')),
  weapon_size_from text check (weapon_size_from in ('staff', 'birth_date', 'form')),
  -- The size that was ordered.
  uniform_size text check (char_length(uniform_size) <= 8),
  -- The student's home school on the day it was placed.
  location_id text check (location_id in ('waunakee', 'eastmad', 'verona', 'deforest')),
  -- The value on the day it was placed.
  list_cents integer check (list_cents >= 0),
  -- adp:<application id>:<item>
  sale_key text unique check (sale_key ~ '^adp:[0-9a-f-]{36}:(uniform|weapon)$'),
  desk_line_id uuid references pro_shop_desk_lines (id) on delete set null,
  -- The shop_custom_orders row of a uniform.
  custom_order_id uuid,
  placed_at timestamptz,
  placed_by text,
  -- For had_before, declined and taken_back.
  closed_at timestamptz,
  closed_by text,
  note text check (char_length(note) <= 200),
  unique (application_id, item),
  constraint adp_free_items_placed_chk check (state <> 'placed' or sale_key is not null)
);

create index if not exists adp_free_items_line_idx on adp_free_items (desk_line_id);
create index if not exists adp_free_items_state_idx on adp_free_items (state);

comment on table adp_free_items is
  'The free uniform and the free Dragon combat weapon of a form. Whether a student already had one is asked of shop_discount_uses and shop_discount_marks, never of this table.';

-- ---------------------------------------------------------------------------
-- 3. The settings. One row.
-- ---------------------------------------------------------------------------
create table if not exists adp_order_settings (
  id boolean primary key default true check (id),
  -- The morning job, the Approve tap and the fee tap may place a cleared order. False: only Order now does.
  auto_place boolean not null default true,
  -- A waiting form older than this asks staff to check the size.
  stale_after_days integer not null default 60 check (stale_after_days between 7 and 365),
  -- The free uniform: the standard Middleweight, with this collar.
  uniform_style text not null default 'ata-mid' check (uniform_style ~ '^[a-z0-9-]{1,20}$'),
  uniform_collar text not null default 'leadership' check (uniform_collar ~ '^[a-z0-9-]{1,20}$'),
  -- Sizes the form offers that the register's size list does not have yet.
  uniform_sizes_extra text[] not null default '{000,00,9}' check (cardinality(uniform_sizes_extra) <= 12),
  -- Words only. What the form and the card say an Adidas uniform costs more.
  adidas_extra_cents integer not null default 5000 check (adidas_extra_cents between 0 and 100000),
  -- The Youth Dragon and the Adult Dragon in the catalog. Null until an owner picks them.
  weapon_youth_item_id uuid references pro_shop_items (id) on delete set null,
  weapon_youth_variant text check (char_length(weapon_youth_variant) <= 80),
  weapon_adult_item_id uuid references pro_shop_items (id) on delete set null,
  weapon_adult_variant text check (char_length(weapon_adult_variant) <= 80),
  updated_at timestamptz not null default now(),
  updated_by text
);

insert into adp_order_settings (id) values (true) on conflict (id) do nothing;

comment on table adp_order_settings is
  'Automatic ADP orders: one row. Nothing here is read while adp_auto_orders or shop_discounts is off.';

alter table program_applications enable row level security;
alter table adp_free_items enable row level security;
alter table adp_order_settings enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on program_applications, adp_free_items, adp_order_settings from anon, authenticated';
  end if;
end $$;
