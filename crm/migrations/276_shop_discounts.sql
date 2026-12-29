-- 276: Pro Shop discount rules, free items, and the record of every use.
-- Numbered 276: 272, 274, 275, 278 and 279 are used or held on other branches. 277 is held for the
-- automatic ADP orders, which need this file first.
--
-- Three switches, all off: shop_discounts, adp_auto_orders, shop_free_email. While shop_discounts is
-- off the register, the Sales tab and Inventory work exactly as before, and nobody reads these tables.
--
-- New tables only. No table the CRM already has is altered, and no check on manual_payments,
-- pro_shop_desk_lines or pro_shop_sale_stock is touched, so the Worker that is live today does not
-- notice this file. The key check on crm_feature_flags is widened, never narrowed.
-- Safe to run twice: a rule that was changed on the screen stays changed. Takes no long lock.
--
-- Row rules are on, with no policy and no grant, as in 262 and 263. The Worker reads these tables
-- as their owner. Every other role is refused.
--
-- A free item writes no row in manual_payments. The ledger refuses a $0 payment, and every revenue,
-- sales tax and drawer page reads that table. shop_discount_sales and shop_discount_uses hold the
-- retail price, the amount off, the rule, the reason and the person instead.

do $$
declare
  keys text[];
  known text[] := array['shop_discounts', 'adp_auto_orders', 'shop_free_email'];
  def text;
  quoted text;
begin
  select coalesce(array_agg(distinct key), '{}') into keys from crm_feature_flags;
  -- Widen, never narrow: a name the check already allows stays allowed, with or without a saved row.
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    keys := keys || array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]);
  end if;
  select array_agg(distinct k order by k) into keys from unnest(known || keys) as k;
  select string_agg(quote_literal(k), ', ' order by k) into quoted from unnest(keys) as k;
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('shop_discounts', false, 'Pro Shop discount rules, codes and free items at the register, with a record of each one.'),
  ('adp_auto_orders', false, 'Free ADP items are prepared from the application. Does nothing while shop_discounts is off.'),
  ('shop_free_email', false, 'A free sale emails the family when its rule says so.')
on conflict (key) do nothing;

-- ---------------------------------------------------------------------------
-- 1. The rules. A rule is turned off, never deleted.
-- ---------------------------------------------------------------------------
create table if not exists shop_discount_rules (
  id uuid primary key default gen_random_uuid(),
  -- On the cart, the receipt and the report.
  name text not null check (char_length(name) between 2 and 60 and name = btrim(name)),
  -- Empty: staff pick the rule from a list.
  code text unique check (code ~ '^[A-Z0-9]{3,24}$'),
  -- comp is free.
  kind text not null check (kind in ('percent', 'amount', 'comp')),
  percent integer check (percent between 1 and 99),
  amount_cents integer check (amount_cents between 1 and 500000),
  -- piece: off each matching piece. sale: once per sale, shared over the matching lines.
  amount_per text check (amount_per in ('piece', 'sale')),
  -- The most one piece can have taken off: a fixed number, or today's price of the standard
  -- uniform of this style on the custom price list.
  cap_cents integer check (cap_cents between 1 and 500000),
  cap_style text check (cap_style ~ '^[a-z0-9-]{1,20}$'),
  applies_to text not null check (applies_to in ('all', 'chosen')),
  brand text not null default 'lvlup' check (brand in ('lvlup', 'goninja', 'both')),
  -- Empty: every school of the brand.
  location_ids text[] not null default '{}'
    check (location_ids <@ array['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV']::text[]),
  audience text not null default 'anyone' check (audience in ('anyone', 'members', 'tiers', 'one_member')),
  -- For tiers. Values of class_access_plans.plan_group.
  plan_groups text[] not null default '{}'
    check (plan_groups <@ array['standard', 'adp', 'legacy', 'tigers', 'competition', 'fitboxing', 'other', 'fee']::text[]),
  member_id uuid references members (id),
  per_member_limit integer check (per_member_limit between 1 and 99),
  total_limit integer check (total_limit between 1 and 100000),
  -- The most pieces one use covers, across the whole cart.
  pieces_per_use integer check (pieces_per_use between 1 and 99),
  -- Chicago days.
  starts_on date,
  ends_on date,
  -- Who may use it at a sale. Owners and discount managers always may.
  apply_roles text[] not null default '{}'
    check (apply_roles <@ array['owner', 'school_lead', 'front_desk', 'coach', 'family']::text[]),
  reason_required boolean not null default false,
  -- Does nothing while shop_free_email is off.
  email_family boolean not null default false,
  -- How the automatic ADP orders find their rule.
  system_key text unique check (system_key in ('adp_weapon', 'adp_uniform')),
  active boolean not null default true,
  created_by text,
  created_at timestamptz not null default now(),
  updated_by text,
  updated_at timestamptz not null default now(),
  constraint shop_discount_rules_percent_chk check ((kind = 'percent') = (percent is not null)),
  constraint shop_discount_rules_amount_chk check ((kind = 'amount') = (amount_cents is not null) and (kind = 'amount') = (amount_per is not null)),
  constraint shop_discount_rules_cap_chk check ((cap_cents is null or cap_style is null) and (kind <> 'amount' or (cap_cents is null and cap_style is null))),
  -- A free rule names its items. It never follows "everything".
  constraint shop_discount_rules_comp_chk check (kind <> 'comp' or applies_to = 'chosen'),
  constraint shop_discount_rules_tiers_chk check ((audience = 'tiers') = (cardinality(plan_groups) > 0)),
  constraint shop_discount_rules_one_member_chk check ((audience = 'one_member') = (member_id is not null)),
  constraint shop_discount_rules_limit_chk check ((per_member_limit is null and total_limit is null) or pieces_per_use is not null),
  constraint shop_discount_rules_days_chk check (starts_on is null or ends_on is null or starts_on <= ends_on)
);

comment on table shop_discount_rules is
  'Pro Shop discounts and free items. Each use keeps the name and amounts of its day in shop_discount_uses, so a change here never rewrites the past.';

-- ---------------------------------------------------------------------------
-- 2. What a "chosen" rule covers. A rule with no row here covers nothing.
-- ---------------------------------------------------------------------------
create table if not exists shop_discount_rule_targets (
  id uuid primary key default gen_random_uuid(),
  rule_id uuid not null references shop_discount_rules (id),
  target text not null check (target in ('category', 'group', 'item', 'variant', 'custom')),
  category text check (char_length(category) between 1 and 40),
  product_group text check (char_length(product_group) between 1 and 80),
  -- An item a rule points at cannot be deleted.
  item_id uuid references pro_shop_items (id),
  -- One size of that item. Compared without case or extra spaces.
  variant text check (char_length(variant) between 1 and 80),
  custom_product text check (custom_product in ('uniform', 'belt')),
  custom_style text check (custom_style ~ '^[a-z0-9-]{1,20}$'),
  added_by text,
  added_at timestamptz not null default now(),
  constraint shop_discount_rule_targets_shape_chk check (
    (target = 'category' and category is not null and product_group is null and item_id is null and variant is null and custom_product is null and custom_style is null)
    or (target = 'group' and product_group is not null and category is null and item_id is null and variant is null and custom_product is null and custom_style is null)
    or (target = 'item' and item_id is not null and category is null and product_group is null and variant is null and custom_product is null and custom_style is null)
    or (target = 'variant' and item_id is not null and variant is not null and category is null and product_group is null and custom_product is null and custom_style is null)
    or (target = 'custom' and custom_product is not null and category is null and product_group is null and item_id is null and variant is null)
  )
);

create unique index if not exists shop_discount_rule_targets_one_uidx on shop_discount_rule_targets (
  rule_id, target, coalesce(category, ''), coalesce(product_group, ''), coalesce(item_id, '00000000-0000-0000-0000-000000000000'::uuid),
  lower(coalesce(variant, '')), coalesce(custom_product, ''), coalesce(custom_style, ''));
create index if not exists shop_discount_rule_targets_item_idx on shop_discount_rule_targets (item_id) where item_id is not null;

-- ---------------------------------------------------------------------------
-- 3. The discount managers. Owners change this list.
-- ---------------------------------------------------------------------------
create table if not exists shop_discount_admins (
  email text primary key check (email = lower(btrim(email)) and email ~ '^[^@[:space:]]+@[^@[:space:]]+$' and char_length(email) <= 200),
  added_by text,
  added_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 3b. Who may give by hand. A second, shorter list. Only a login on it may give a discount or a
--     free item with no rule, give a rule's item again after its limit is used up, and take a free
--     item back. Being an owner or a discount manager does not grant any of the three.
--     It starts empty, so nobody can until an owner adds a person. Owners change this list.
-- ---------------------------------------------------------------------------
create table if not exists shop_discount_givers (
  email text primary key check (email = lower(btrim(email)) and email ~ '^[^@[:space:]]+@[^@[:space:]]+$' and char_length(email) <= 200),
  added_by text,
  added_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 4. "Already got theirs." A mark with no removed_at counts as one use and has no dollar value.
--    "Still owed" sets removed_at. The row stays, so a later baseline run can see that a person chose to remove it.
-- ---------------------------------------------------------------------------
create table if not exists shop_discount_marks (
  rule_id uuid not null references shop_discount_rules (id),
  member_id uuid not null references members (id),
  why text not null check (why in ('earlier', 'hand')),
  note text check (char_length(note) <= 200),
  added_by text,
  added_at timestamptz not null default now(),
  removed_by text,
  removed_at timestamptz,
  primary key (rule_id, member_id)
);

create index if not exists shop_discount_marks_member_idx on shop_discount_marks (member_id);

-- ---------------------------------------------------------------------------
-- 5. The record. One row per sale that has any discount, and one row per discounted line.
-- ---------------------------------------------------------------------------
create table if not exists shop_discount_sales (
  sale_key text primary key check (sale_key ~ '^[A-Za-z0-9:_-]{8,80}$'),
  location_id text not null references locations (id),
  member_id uuid references members (id) on delete set null,
  family_id uuid references families (id) on delete set null,
  buyer_name text not null default '' check (char_length(buyer_name) <= 80),
  source text not null check (source in ('desk', 'adp_application', 'staff_adp', 'app')),
  -- The whole sale: retail, amount off, what was paid before tax, the tax, and the total.
  list_cents integer not null check (list_cents >= 0),
  off_cents integer not null check (off_cents >= 0),
  paid_cents integer not null check (paid_cents >= 0),
  tax_cents integer not null check (tax_cents >= 0),
  total_cents integer not null check (total_cents >= 0),
  -- A free sale has no tax, so 0 is allowed here.
  tax_rate_milli integer not null default 0 check (tax_rate_milli >= 0),
  -- held: a card is being charged. done: paid, or free and finished. void: nothing was paid.
  status text not null check (status in ('held', 'done', 'void')),
  actor_email text,
  email_status text check (char_length(email_status) <= 40),
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  constraint shop_discount_sales_paid_chk check (list_cents - off_cents = paid_cents),
  constraint shop_discount_sales_total_chk check (paid_cents + tax_cents = total_cents)
);

create index if not exists shop_discount_sales_held_idx on shop_discount_sales (created_at) where status = 'held';
create index if not exists shop_discount_sales_school_idx on shop_discount_sales (location_id, created_at desc);

create table if not exists shop_discount_uses (
  id uuid primary key default gen_random_uuid(),
  sale_key text not null references shop_discount_sales (sale_key),
  -- The item's place in the sale's stock list. The Orders key is sale:<key>:<stock_line>.
  stock_line integer not null check (stock_line between 0 and 999),
  -- Empty for a discount given by hand.
  rule_id uuid references shop_discount_rules (id),
  -- As they were that day.
  rule_name text not null check (char_length(rule_name) between 1 and 60),
  code text,
  kind text not null check (kind in ('percent', 'amount', 'comp')),
  location_id text not null references locations (id),
  member_id uuid references members (id) on delete set null,
  family_id uuid references families (id) on delete set null,
  -- No foreign key: this is a record. It outlives the item and the custom order.
  item_id uuid,
  custom_order_id uuid,
  ref_id text not null default '',
  description text not null default '',
  item_name text not null check (char_length(item_name) between 1 and 200),
  variant text not null default '' check (char_length(variant) <= 80),
  qty integer not null check (qty between 1 and 999),
  list_unit_cents integer not null check (list_unit_cents >= 0),
  list_cents integer not null,
  off_cents integer not null,
  paid_cents integer not null,
  reason text check (char_length(reason) <= 200),
  -- "Give another anyway."
  over_limit boolean not null default false,
  actor_email text,
  source text not null check (source in ('desk', 'adp_application', 'staff_adp', 'app')),
  status text not null check (status in ('held', 'applied', 'void')),
  void_by text,
  void_at timestamptz,
  void_reason text check (char_length(void_reason) <= 200),
  created_at timestamptz not null default now(),
  unique (sale_key, stock_line),
  constraint shop_discount_uses_list_chk check (list_cents = list_unit_cents * qty),
  -- A line with nothing off writes no row.
  constraint shop_discount_uses_off_chk check (off_cents > 0 and off_cents <= list_cents),
  constraint shop_discount_uses_paid_chk check (paid_cents = list_cents - off_cents),
  constraint shop_discount_uses_item_chk check (item_id is null or custom_order_id is null)
);

create index if not exists shop_discount_uses_rule_member_idx on shop_discount_uses (rule_id, member_id) where status <> 'void';
create index if not exists shop_discount_uses_member_idx on shop_discount_uses (member_id, created_at desc) where member_id is not null;
create index if not exists shop_discount_uses_school_idx on shop_discount_uses (location_id, created_at desc);

comment on table shop_discount_uses is
  'One discounted or free line of a sale, with its retail price. One use, for limits, is one rule on one sale. Never joined to ledger rows by number.';

alter table shop_discount_rules enable row level security;
alter table shop_discount_rule_targets enable row level security;
alter table shop_discount_admins enable row level security;
alter table shop_discount_givers enable row level security;
alter table shop_discount_marks enable row level security;
alter table shop_discount_sales enable row level security;
alter table shop_discount_uses enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on shop_discount_rules, shop_discount_rule_targets, shop_discount_admins, shop_discount_givers, shop_discount_marks, shop_discount_sales, shop_discount_uses from anon, authenticated';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 6. The two day-one rules. Neither has a target yet, so neither covers anything:
--    the shop item is live data and is picked after this file, on the screen or by the prepared SQL.
--    Both are for students on the Athlete Development Program and for Tiger Leaders, once per
--    student. Legacy is not included. Neither emails the family: the welcome email covers them.
-- ---------------------------------------------------------------------------
insert into shop_discount_rules
  (name, kind, cap_style, applies_to, brand, audience, plan_groups, per_member_limit, pieces_per_use, apply_roles, reason_required, email_family, system_key, created_by)
values
  ('ADP free combat weapon', 'comp', null, 'chosen', 'lvlup', 'tiers', '{adp,tigers}', 1, 1, '{front_desk,coach,school_lead}', false, false, 'adp_weapon', 'migration 276'),
  ('ADP free custom uniform', 'comp', 'ata-mid', 'chosen', 'lvlup', 'tiers', '{adp,tigers}', 1, 1, '{front_desk,coach,school_lead}', false, false, 'adp_uniform', 'migration 276')
on conflict (system_key) do nothing;

-- A database that ran this file before Tiger Leaders were added has the two rules for ADP alone, and
-- the insert above leaves them as they are. They are widened here, unless a person changed the rule
-- on the screen: that choice stays.
update shop_discount_rules
   set plan_groups = '{adp,tigers}'
 where system_key in ('adp_weapon', 'adp_uniform') and plan_groups = '{adp}' and updated_by is null;
