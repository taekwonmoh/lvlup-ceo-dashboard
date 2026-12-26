-- FILE 7. Migration 200_membership_categories.sql
-- Paste this whole file into the Supabase SQL editor of the production CRM and press Run.
-- All of it is saved, or nothing. Safe to run a second time. It charges nobody and sends nothing.
-- What staff pick by hand on the Memberships page. No price and no bill changes.
begin;
set local role crm_owner;
-- Give up instead of making the live CRM wait. If it says "lock timeout", run the file again.
set local lock_timeout = '8s';
set local statement_timeout = '120s';
do $guard$
begin
  if not exists (select 1 from schema_migrations where name = '199_class_access.sql') then
    raise exception 'STOP. 199_class_access.sql is not in yet. Run the files in order.';
  end if;
end $guard$;

-- migration:start
-- Which membership category a person or an old plan name is in, when staff picked it.
--
-- The Memberships page works out the category from the plan names (src/membership-category.ts).
-- These two tables hold only what a person at a school decided, and that always wins:
--
--   member_categories           one student, by hand. Kept over every later load, until staff change them
--                               to a plan of another category.
--   membership_name_categories  every membership with that name at one school.
--
-- A category is a label for staff. Nothing that makes a bill, a receipt, or the price list for
-- enrolling reads either table, and no plan, membership, or billing line is changed here.
--
-- A category that starts with "own:" is a membership the school sells under a name of its own.
--
-- Numbered 200. Additive and idempotent. Both tables start empty. Safe to apply before the new
-- Worker, and only that Worker reads them. Charges nothing and sends nothing.

create table if not exists member_categories (
  member_id uuid primary key references members (id) on delete cascade,
  category text not null
    check (category in ('legacy', 'adp', 'tiger_leaders', 'standard', 'mini_tigers', 'fitboxing') or category ~ '^own:.{1,200}$'),
  -- The school it was picked at. A category that starts with "own:" counts only there, and where it is sold too.
  location_id text not null references locations (id),
  picked_by text not null check (char_length(btrim(picked_by)) between 1 and 200),
  picked_at timestamptz not null default now()
);

comment on table member_categories is
  'The membership category staff picked for a student. It wins over the plan names. No row means the names decide. Never read by billing.';

create table if not exists membership_name_categories (
  location_id text not null references locations (id),
  -- As nameKey() in src/membership-category.ts writes it.
  name_key text not null check (char_length(name_key) between 1 and 200 and name_key <> 'standard'),
  name text not null check (char_length(name) between 1 and 200),
  category text not null
    check (category in ('legacy', 'adp', 'tiger_leaders', 'standard', 'mini_tigers', 'fitboxing') or category ~ '^own:.{1,200}$'),
  picked_by text not null check (char_length(btrim(picked_by)) between 1 and 200),
  picked_at timestamptz not null default now(),
  primary key (location_id, name_key)
);

comment on table membership_name_categories is
  'The category staff picked for a plan name at one school. It wins over the guess. "standard" alone is refused, because the import writes that word when GymDesk gave no name. Never read by billing.';

alter table member_categories enable row level security;
alter table membership_name_categories enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon')
     and exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table member_categories, membership_name_categories from anon, authenticated';
  end if;
end $$;
-- migration:end

insert into schema_migrations (name) values ('200_membership_categories.sql') on conflict (name) do nothing;
commit;
select 'File 7 is saved. Go on with file 8.' as result;
