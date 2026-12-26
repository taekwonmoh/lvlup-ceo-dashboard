-- FILE 6. Migration 199_class_access.sql
-- Paste this whole file into the Supabase SQL editor of the production CRM and press Run.
-- All of it is saved, or nothing. Safe to run a second time. It charges nobody and sends nothing.
-- How many classes a week a membership has. It starts off at every school.
begin;
set local role crm_owner;
-- Give up instead of making the live CRM wait. If it says "lock timeout", run the file again.
set local lock_timeout = '8s';
set local statement_timeout = '120s';
do $guard$
begin
  if not exists (select 1 from schema_migrations where name = '192_cycles_2027.sql') then
    raise exception 'STOP. 192_cycles_2027.sql is not in yet. Run the files in order.';
  end if;
end $guard$;

-- migration:start
-- How many classes a week each membership has, and which classes it opens. LVLUP schools only.
--
-- Two lists, one for all four LVLUP schools. class_access_plans says what each membership plan
-- name gives. class_access_titles says what kind of class each title on the calendar is. A name
-- with no row is "not set yet", and nobody is ever refused because of it.
--
-- Plans are matched by name, because most students have only the name GymDesk had. Names are
-- compared by class_name_key(): small letters, one space between words, every dash alike.
--
-- Both lists start with a guess, from the names below and from the names already in use here.
-- checked_at stays empty until an owner says the guess is right.
--
-- A plan named only "Standard" gets no guess. The import writes that word when GymDesk gave no name.
--
-- locations.class_limits_on is the one switch for each school. It starts off, and while it is off
-- nothing here changes a booking or a check-in.
--
-- Numbered 199. Additive and idempotent: a second run never changes a saved row. Safe to apply
-- before the new Worker, and only that Worker reads it. Charges nothing and sends nothing.

create or replace function public.class_name_key(name text)
returns text
language sql
immutable
parallel safe
set search_path = pg_catalog
as $$
  select btrim(regexp_replace(
    lower(translate(coalesce(name, ''), chr(160) || chr(8208) || chr(8209) || chr(8210) || chr(8211) || chr(8212) || chr(8722), ' ------')),
    '\s+', ' ', 'g'))
$$;

create table if not exists class_access_plans (
  name_key text primary key check (name_key = public.class_name_key(name)),
  name text not null check (char_length(name) <= 200),
  -- competition is an add-on: it opens Competition Team classes and changes nothing else.
  -- fee is a line that is not a membership, such as a certification: it gives and limits nothing.
  plan_group text not null check (plan_group in ('standard', 'adp', 'legacy', 'tigers', 'competition', 'fitboxing', 'other', 'fee')),
  -- Null: no limit.
  per_week integer check (per_week between 1 and 14),
  checked_at timestamptz,
  checked_by text,
  updated_at timestamptz not null default now()
);

comment on table class_access_plans is
  'What each LVLUP membership plan name gives: its group and how many classes a week. per_week null means no limit. checked_at null means the first guess was never confirmed. A plan with no row limits nobody.';

create table if not exists class_access_titles (
  title_key text primary key check (title_key = public.class_name_key(title)),
  title text not null check (char_length(title) <= 200),
  kind text not null check (kind in ('regular', 'adp', 'legacy', 'competition', 'tigers', 'fitboxing', 'everybody')),
  -- False: going to it does not use up one of the week's classes, like a belt test or a first class.
  counts boolean not null default true,
  checked_at timestamptz,
  checked_by text,
  updated_at timestamptz not null default now(),
  -- The add-on pays for a Competition Team class, so it never uses up a class of the membership.
  check (kind <> 'competition' or not counts)
);

comment on table class_access_titles is
  'What kind of class each LVLUP class title is. A new class with the same title is the same kind. A title with no row is open to everyone and counts for nothing.';

create table if not exists class_access_overrides (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members(id),
  session_id uuid not null references class_sessions(id),
  location_id text not null references locations(id),
  -- What was in the way, as class-access.ts names it.
  rule text not null check (char_length(rule) between 1 and 40),
  staff_reason text not null check (char_length(btrim(staff_reason)) between 3 and 200),
  actor_email text not null check (char_length(btrim(actor_email)) >= 1),
  actor_role text not null check (char_length(btrim(actor_role)) >= 1),
  created_at timestamptz not null default now()
);

create index if not exists class_access_overrides_seat_idx on class_access_overrides (session_id, member_id);
create index if not exists class_access_overrides_member_idx on class_access_overrides (member_id, created_at desc);
create index if not exists class_access_overrides_location_idx on class_access_overrides (location_id);

comment on table class_access_overrides is
  'Each time staff booked a student past the class limit or into a class that is not in the plan, and why. Good for that one student in that one class.';

alter table locations add column if not exists class_limits_on boolean not null default false;
alter table locations drop constraint if exists locations_class_limits_lvlup_chk;
alter table locations add constraint locations_class_limits_lvlup_chk
  check (not class_limits_on or id in ('waunakee', 'eastmad', 'verona', 'deforest'));

comment on column locations.class_limits_on is
  'Limit classes by membership. Off: nobody is limited. Only an LVLUP school can turn it on, because Go Ninja classes are sold by the session.';

-- The first guess for plans. The order matters: "ADP Add On for MPK students" is ADP, not MPK, and
-- "Tiger Leadership Team" is Tiger Leaders, not Leadership.
with names(name) as (
  values
    ('Grandfathered Monthly Standard Membership Fees'), ('Black Belt Journey — Flex (Fees)'), ('Black Belt Journey — Committed · 6 Months'),
    ('MPK Grandfathered Membership Fees'), ('Grandfathered Basic'), ('1x Basic'), ('3X/week Grandfathered Monthly Standard'),
    ('Grandfathered Monthly Leadership Membership Fees'), ('LVLUP Leadership Team'), ('Leadership Team Add-On'),
    ('Leadership Supplement from previous prepaid membership'),
    ('LVLUP Athlete Development Program'), ('ADP Add On for MPK students'), ('LVLUP - ADP Add-On'),
    ('Grandfathered Monthly LEGACY Membership Fees'), ('Legacy Training Team'), ('Legacy Upgrade'),
    ('2026-2027 Competition Team'), ('Legacy Level 1 Collar Certification'),
    ('LVLUP Fitboxing : Unlimited'), ('Fitboxing 1X / Week'),
    ('LVLUP - Mini-Tigers 1X'), ('Tiger Leaders'), ('Tiger Leaders Team'), ('Tiger Leadership Team')
  union
  select s.plan_name from imported_billing_schedules s
   where s.location_id in ('waunakee', 'eastmad', 'verona', 'deforest') and s.schedule_status in ('active', 'paused', 'cancelled')
  union
  select p.name from plans p
   where p.location_id in ('waunakee', 'eastmad', 'verona', 'deforest')
     and (p.offered or exists (select 1 from memberships ms where ms.plan_id = p.id and ms.status::text <> 'superseded'))
), keyed as (
  select distinct on (public.class_name_key(name)) public.class_name_key(name) as name_key, left(btrim(name), 200) as name
    from names where char_length(btrim(name)) between 1 and 200 order by public.class_name_key(name), name
), guessed as (
  select name_key, name, substring(name_key from '(\d{1,2}) ?x')::int as times,
         case
           when name_key ~ '\mcomp(etition)?[ -]team\M' then 'competition'
           when name_key ~ '\mcertification\M|\mbooking fees?\M' then 'fee'
           when name_key ~ '\mlegacy\M' then 'legacy'
           when name_key ~ '\mtigers? leader' then 'tigers'
           when name_key ~ '\madp\M|\math[a-z]* dev|\mleadership\M' then 'adp'
           when name_key ~ '\mfit[ -]?box' then 'fitboxing'
           when name_key ~ '\mmini[ -]*tiger' then 'other'
           when name_key ~ '\mblack belt journey\M|\mmpk\M|\mbasic\M' or (name_key ~ '\mstandard\M' and name_key <> 'standard') then 'standard'
         end as plan_group
    from keyed
)
insert into class_access_plans (name_key, name, plan_group, per_week)
select name_key, name, plan_group,
       case when plan_group in ('adp', 'legacy', 'tigers', 'competition', 'fee') or name_key ~ '\munlimited\M' then null
            when times between 1 and 14 then times
            when plan_group = 'standard' then 2 end
  from guessed where plan_group is not null
on conflict (name_key) do nothing;

-- The first guess for classes. Tests, first classes, and special events come first: they are for
-- everybody and count for nothing. "Specialty Class: Combat Weapons", "... Sparring", and "... XMA" are
-- ADP classes, as the owner said. Any other "Specialty Class: ..." gets no guess.
with titles(title) as (
  values
    ('LVLUP - ADP Combat Weapons (Kids 12 and Under)'), ('Athlete Development (Sparring & Combat)'), ('LVLUP Athlete Development (XMA)'),
    ('LVLUP - Athlete Development (Strength&Conditiioning)'), ('LVLUP - LEGACY'), ('LVLUP - Competition Team'), ('Competition Team Class'),
    ('Tiger Leaders'), ('Fitboxing'), ('LVLUP - Beginners'), ('LVLUP Tigers'), ('Family Class (members only)'),
    ('Specialty Class: Combat Weapons'), ('Specialty Class: Sparring (gear required)'), ('Specialty Class: XMA')
  union
  select t.title from class_templates t where t.location_id in ('waunakee', 'eastmad', 'verona', 'deforest')
  union
  select s.title from class_sessions s where s.location_id in ('waunakee', 'eastmad', 'verona', 'deforest')
), keyed as (
  select distinct on (public.class_name_key(title)) public.class_name_key(title) as title_key, left(btrim(title), 200) as title
    from titles where char_length(btrim(title)) between 1 and 200 order by public.class_name_key(title), title
), guessed as (
  select title_key, title,
         case
           when title_key ~ '\mspecialty\M' then case when title_key ~ '\m(combat|sparring|xma)\M' then 'adp' end
           when title_key ~ '\m(belt|rank|midterm|private)[a-z]* test|\mtesting\M|\mgraduation\M|\m(first|1st) class\M|\mintro\M|\mtrial\M|\mpreview\M|\m500 kicks\M|\mholiday family\M' then 'nothing'
           when title_key ~ '\mfit[ -]?box' then 'fitboxing'
           when title_key ~ '\mcomp(etition)?[ -]team\M' then 'competition'
           when title_key ~ '\mtigers? leader' then 'tigers'
           when title_key ~ '\madp\M|\math[a-z]* dev|\mleadership\M' then 'adp'
           when title_key ~ '\mlegacy\M' then 'legacy'
           when title_key ~ '\mfamily\M' then 'everybody'
           when title_key ~ '\m(beginner|intermediate|advance|tiger|taekwondo|tkd|kid|teen|adult|all level|all belt|all rank|black belt|color belt|ages? \d)|\mint ?/ ?adv' then 'regular'
         end as guess
    from keyed
)
insert into class_access_titles (title_key, title, kind, counts)
select title_key, title, case guess when 'nothing' then 'everybody' else guess end, guess not in ('nothing', 'competition')
  from guessed where guess is not null
on conflict (title_key) do nothing;

alter table class_access_plans enable row level security;
alter table class_access_titles enable row level security;
alter table class_access_overrides enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon')
     and exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table class_access_plans, class_access_titles, class_access_overrides from anon, authenticated';
  end if;
end $$;
-- migration:end

insert into schema_migrations (name) values ('199_class_access.sql') on conflict (name) do nothing;
commit;
select 'File 6 is saved. Go on with file 7.' as result;
