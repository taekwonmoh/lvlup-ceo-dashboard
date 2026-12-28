-- Custom uniforms and belts in the Pro Shop, and shop suggestions by belt.
--
-- Both are off until crm_feature_flags.shop_custom_orders and shop_rank_picks are on.
-- Numbered 264: 253 through 263 are used on other branches.
--
-- Additive, and safe to run again: a price an owner changed stays changed. No table the CRM
-- already has is altered, so the Worker that is live today does not notice this file.
-- The key check on crm_feature_flags is widened, never narrowed.

do $$
declare
  keys text[];
  known text[] := array['shop_custom_orders', 'shop_rank_picks'];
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
  ('shop_custom_orders', false, 'Custom uniforms and belts, priced and paid in the Pro Shop.'),
  ('shop_rank_picks', false, 'Pro Shop suggestions by belt.')
on conflict (key) do nothing;

-- ---------------------------------------------------------------------------
-- One price list. The starting prices are the ones on lvlupma.com/uniform-order.
-- ---------------------------------------------------------------------------
create table if not exists shop_custom_prices (
  product text not null check (product in ('uniform', 'belt')),
  part text not null check (part in ('style', 'collar', 'lettering', 'patch', 'base', 'thread', 'rank')),
  code text not null check (code ~ '^[a-z0-9-]{1,20}$'),
  label text not null check (char_length(label) between 1 and 60),
  detail text not null default '',
  price_cents integer not null check (price_cents between 0 and 200000),
  -- Only a uniform style has sizes.
  sizes text[],
  -- A collar goes on white uniforms only.
  white boolean not null default false,
  sort_order integer not null default 0,
  active boolean not null default true,
  updated_by text,
  updated_at timestamptz not null default now(),
  primary key (product, part, code)
);

alter table shop_custom_prices enable row level security;

drop policy if exists shop_custom_prices_staff on shop_custom_prices;
create policy shop_custom_prices_staff on shop_custom_prices
  for all to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'))
  with check ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'));

do $$ begin
  execute 'grant select, insert, update on shop_custom_prices to crm_app';
exception when undefined_object then null;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on shop_custom_prices from anon, authenticated';
  end if;
end $$;

insert into shop_custom_prices (product, part, code, label, detail, price_cents, sizes, white, sort_order) values
  ('uniform', 'style', 'ata-mid', 'ATA Middleweight', 'White. Thick and heavy, with better snap. Includes a Leadership or Legacy collar', 19900, '{0,1,2,3,4,5,6,7,8}', true, 10),
  ('uniform', 'style', 'adi-open', 'Adidas "Open" White', 'Light and comfortable. Includes a Leadership or Legacy collar', 24900, '{0,1,2,3,4,5,6,7,8}', true, 20),
  ('uniform', 'style', 'adi-champ', 'Adidas "Champ III" White', 'Light, with mesh that breathes. Includes a Leadership or Legacy collar', 27900, '{0,1,2,3,4,5,6,7,8}', true, 30),
  ('uniform', 'style', 'adi-black', 'Adidas Black', 'No collar', 19900, '{0,1,2,3,4,5,6,7,8}', false, 40),
  ('uniform', 'style', 'flying', 'ATA Flying Dragon 50/50', 'White, heavy weight. Includes a Leadership or Legacy collar', 39900, '{2,2.5,3,3.5,4,4.5,5,5.5,6,6.5,7}', true, 50),
  ('uniform', 'collar', 'none', 'No collar', 'Not on the Leadership or Legacy team', 0, null, false, 10),
  ('uniform', 'collar', 'leadership', 'Leadership Team', 'Red, white, and blue', 0, null, false, 20),
  ('uniform', 'collar', 'legacy', 'Legacy Team', 'Red', 0, null, false, 30),
  ('uniform', 'collar', 'legacy1', 'Legacy Level 1', 'Red and black', 0, null, false, 40),
  ('uniform', 'collar', 'legacy2', 'Legacy Level 2', 'Black, red, and black', 0, null, false, 50),
  ('uniform', 'collar', 'legacy3', 'Legacy Level 3', 'Black', 0, null, false, 60),
  ('uniform', 'lettering', 'standard', 'Standard "TAEKWONDO" lettering', '', 0, null, false, 10),
  ('uniform', 'lettering', 'champ1', 'Champion lettering + 1 event patch', '', 5000, null, false, 20),
  ('uniform', 'lettering', 'champ2', 'Champion lettering + 2 event patches', '', 7000, null, false, 30),
  ('uniform', 'lettering', 'champ3', 'Champion lettering + 3 event patches', '', 9000, null, false, 40),
  ('uniform', 'lettering', 'champ4', 'Champion lettering + 4 event patches', '', 11000, null, false, 50),
  ('uniform', 'lettering', 'champ5', 'Champion lettering + 5 event patches', '', 13000, null, false, 60),
  ('uniform', 'lettering', 'champ6', 'Champion lettering + 6 event patches', '', 15000, null, false, 70),
  ('uniform', 'patch', 'none', 'No extra patch', '', 0, null, false, 10),
  ('uniform', 'patch', 'lead', 'Leadership patch', '', 2000, null, false, 20),
  ('uniform', 'patch', 'legacy', 'Legacy patch', '', 2000, null, false, 30),
  ('uniform', 'patch', 'judge1', 'Judging Level 1', '1 patch', 2400, null, false, 40),
  ('uniform', 'patch', 'judge2', 'Judging Level 2', '2 patches', 4800, null, false, 50),
  ('uniform', 'patch', 'judge3', 'Judging Level 3', '3 patches', 7200, null, false, 60),
  ('belt', 'base', 'belt', 'Custom belt', 'Name, thread color, rank patch, and motto are included', 5000, null, false, 10),
  ('belt', 'thread', 'gold', 'Gold', 'The only color allowed at ATA tournaments, National Testing, and National Trainings', 0, null, false, 10),
  ('belt', 'thread', 'silver', 'Silver', 'For classes and tests at our schools. Not allowed at ATA tournaments, National Testing, or National Trainings', 0, null, false, 20),
  ('belt', 'thread', 'blue', 'Blue', 'For classes and tests at our schools. Not allowed at ATA tournaments, National Testing, or National Trainings', 0, null, false, 30),
  ('belt', 'thread', 'red', 'Red', 'For classes and tests at our schools. Not allowed at ATA tournaments, National Testing, or National Trainings', 0, null, false, 40),
  ('belt', 'thread', 'purple', 'Purple', 'For classes and tests at our schools. Not allowed at ATA tournaments, National Testing, or National Trainings', 0, null, false, 50),
  ('belt', 'rank', 'none', 'No rank patch', '', 0, null, false, 10),
  ('belt', 'rank', '1', '1st Degree', '', 0, null, false, 20),
  ('belt', 'rank', '2', '2nd Degree', '', 0, null, false, 30),
  ('belt', 'rank', '3', '3rd Degree', '', 0, null, false, 40),
  ('belt', 'rank', '4', '4th Degree', '', 0, null, false, 50),
  ('belt', 'rank', '5', '5th Degree', '', 0, null, false, 60)
on conflict (product, part, code) do nothing;

-- ---------------------------------------------------------------------------
-- One custom item, with every choice in words. Its id is the item id on the sale.
-- ---------------------------------------------------------------------------
create table if not exists shop_custom_orders (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  -- Set when a family ordered it on their own page.
  member_id uuid references members (id) on delete set null,
  family_id uuid references families (id) on delete set null,
  product text not null check (product in ('uniform', 'belt')),
  -- The codes picked, and the words typed.
  choices jsonb not null check (jsonb_typeof(choices) = 'object'),
  -- What the family and the front desk read: [{ label, value, cents }].
  details jsonb not null check (jsonb_typeof(details) = 'array'),
  item_name text not null check (char_length(item_name) between 1 and 80),
  variant text not null default '' check (char_length(variant) <= 80),
  price_cents integer not null check (price_cents >= 0),
  -- The payment number of an order paid on the family page.
  sale_key text unique,
  -- Its line on Orders, once it is paid.
  desk_line_id uuid references pro_shop_desk_lines (id) on delete set null,
  created_by text,
  created_at timestamptz not null default now()
);

create index if not exists shop_custom_orders_line_idx on shop_custom_orders (desk_line_id) where desk_line_id is not null;
create index if not exists shop_custom_orders_family_idx on shop_custom_orders (family_id, created_at desc) where family_id is not null;

alter table shop_custom_orders enable row level security;

drop policy if exists shop_custom_orders_staff on shop_custom_orders;
create policy shop_custom_orders_staff on shop_custom_orders
  for all to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'))
  with check ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'));

do $$ begin
  execute 'grant select, insert, update on shop_custom_orders to crm_app';
exception when undefined_object then null;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on shop_custom_orders from anon, authenticated';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- What the Pro Shop suggests by belt. Staff change this list. A row is turned off, never deleted.
-- ---------------------------------------------------------------------------
create table if not exists shop_rank_picks (
  id uuid primary key default gen_random_uuid(),
  -- Set on the rows below, so running this file again does not add them twice.
  seed_key text unique,
  program text not null check (program in ('songahm', 'tiger', 'mini_tiger')),
  -- Ids from ranks.canonical_id, first belt and last belt.
  rank_from text not null,
  rank_to text not null,
  -- Words that are all in the name of the shop item, or custom:uniform or custom:belt.
  item text not null check (char_length(item) between 2 and 60),
  -- The testing cycles it is for. Empty is all year.
  cycles integer[] not null default '{}' check (cycles <@ array[1, 2, 3, 4, 5, 6]),
  -- Only for students on this team.
  team text check (team in ('adp', 'legacy', 'competition', 'tigers')),
  min_age integer check (min_age between 2 and 99),
  max_age integer check (max_age between 2 and 99),
  why text not null check (char_length(why) between 1 and 120),
  sort_order integer not null default 0,
  active boolean not null default true,
  updated_by text,
  updated_at timestamptz not null default now(),
  check (min_age is null or max_age is null or min_age <= max_age)
);

alter table shop_rank_picks enable row level security;

drop policy if exists shop_rank_picks_staff on shop_rank_picks;
create policy shop_rank_picks_staff on shop_rank_picks
  for all to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'))
  with check ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'));

do $$ begin
  execute 'grant select, insert, update on shop_rank_picks to crm_app';
exception when undefined_object then null;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on shop_rank_picks from anon, authenticated';
  end if;
end $$;

-- Only what the curriculum and the website already say:
--   the weapon of each cycle (curriculum-catalog.ts), sparring gear from camo belt and for Tiger
--   Leaders (website), the Middleweight uniform for intermediate and advanced students (order form),
--   and the 1st to 5th Degree patches on a custom belt (order form).
insert into shop_rank_picks (seed_key, program, rank_from, rank_to, item, cycles, team, why, sort_order) values
  ('bo-songahm', 'songahm', 'songahm.white', 'songahm.red_decided', 'Bo Staff', '{2,3,4}', null, 'The bo staff is the weapon in class this cycle.', 10),
  ('bo-tiger', 'tiger', 'tiger.white', 'tiger.baron', 'Bo Staff', '{2,3,4}', null, 'The bo staff is the weapon in class this cycle.', 10),
  ('nunchucks-songahm', 'songahm', 'songahm.white', 'songahm.red_decided', 'Nunchucks', '{5,6}', null, 'Nunchucks are the weapon in class this cycle.', 10),
  ('nunchucks-tiger', 'tiger', 'tiger.white', 'tiger.baron', 'Nunchucks', '{5,6}', null, 'Nunchucks are the weapon in class this cycle.', 10),
  ('sword-songahm', 'songahm', 'songahm.green_recommended', 'songahm.red_decided', 'Sword', '{2}', null, 'The sword is the bonus weapon this cycle.', 20),
  ('sparring-songahm', 'songahm', 'songahm.camo_recommended', 'songahm.bb9', 'Sparring Gear', '{}', null, 'From camo belt on, students spar in their own gear.', 30),
  ('sparring-tiger-leaders', 'tiger', 'tiger.white', 'tiger.baron', 'Sparring Gear', '{}', 'tigers', 'Tiger Leaders need their own full set.', 30),
  ('uniform-songahm', 'songahm', 'songahm.green_recommended', 'songahm.red_decided', 'custom:uniform', '{}', null, 'A heavier uniform with more snap, with their name on it.', 40),
  ('belt-songahm', 'songahm', 'songahm.bb1', 'songahm.bb5', 'custom:belt', '{}', null, 'A black belt with their name on it.', 50)
on conflict (seed_key) do nothing;
