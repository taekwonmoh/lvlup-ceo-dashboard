-- FILE 1. Migration 187_intro_credit.sql
-- Paste this whole file into the Supabase SQL editor of the production CRM and press Run.
-- All of it is saved, or nothing. Safe to run a second time. It charges nobody and sends nothing.
-- The $100 same-day credit. It starts off at every school.
begin;
set local role crm_owner;
-- Give up instead of making the live CRM wait. If it says "lock timeout", run the file again.
set local lock_timeout = '8s';
set local statement_timeout = '120s';
do $guard$
declare n int;
begin
  if not exists (select 1 from schema_migrations where name = '195_tuition_receipt_choices.sql') then
    raise exception 'STOP. 195_tuition_receipt_choices.sql is not in yet. Run the files in order.';
  end if;
end $guard$;

-- migration:start
-- $100 off when a new student enrolls the same day as their intro class.
--
-- Numbered 187. Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Safe to apply before the new Worker: the current one reads and writes none of this.

-- Per school: on or off, and how much. No row means off.
create table if not exists intro_credit_settings (
  location_id text primary key references locations (id),
  is_on boolean not null default false,
  amount_cents integer not null default 10000 check (amount_cents between 100 and 50000),
  updated_by text,
  updated_at timestamptz not null default now()
);

comment on table intro_credit_settings is
  'Per school: the same-day intro credit is on or off, and how much it is. A change is for new enrollments only.';

-- Off everywhere. An owner turns it on for each LVLUP school (Memberships, Same-day intro credit).
-- A re-run never undoes an owner's change.
insert into intro_credit_settings (location_id, is_on, amount_cents, updated_by)
select id, false, 10000, 'migration 187'
  from locations
 where id in ('waunakee', 'verona', 'eastmad', 'deforest', 'goninjaW', 'goninjaV')
on conflict (location_id) do nothing;

-- One row per student per brand, ever. It is never deleted, so a second one is refused by the database.
create table if not exists intro_credits (
  id uuid primary key default gen_random_uuid(),
  brand text not null,
  member_id uuid not null references members (id),
  membership_id uuid not null references memberships (id),
  location_id text not null references locations (id),
  first_key text not null,
  last_key text not null,
  birth_date date,
  guardian_email text not null default '',
  amount_cents integer not null check (amount_cents > 0),
  taken_by text not null check (taken_by in ('crm', 'desk')),
  credit_id uuid unique references tuition_credits (id),
  first_payment_on date not null,
  intro_on date not null,
  known_from text not null check (known_from in ('booking', 'check_in', 'lead', 'staff')),
  booking_id uuid references bookings (id),
  lead_id uuid references leads (id),
  request_id uuid references enrollment_requests (id),
  recorded_by text not null,
  undone_at timestamptz,
  undone_by text,
  undone_reason text,
  created_at timestamptz not null default now()
);

create unique index if not exists intro_credits_member_idx on intro_credits (member_id, brand);
create unique index if not exists intro_credits_email_idx on intro_credits (brand, guardian_email, first_key, coalesce(birth_date, date '0001-01-01')) where guardian_email <> '';
create unique index if not exists intro_credits_birth_idx on intro_credits (brand, first_key, last_key, birth_date) where birth_date is not null;
create index if not exists intro_credits_school_idx on intro_credits (location_id, created_at);
create index if not exists intro_credits_membership_idx on intro_credits (membership_id);

comment on table intro_credits is
  'Who got the same-day intro credit, for which intro class, and who said so. taken_by crm: credit_id is an ordinary tuition credit. taken_by desk: the membership was paid in full up front and has no bill here, so staff take it off by hand. location_id is the school that gave it.';

-- Every day the family sent this request. A second try updates the request and keeps created_at.
alter table enrollment_requests add column if not exists sent_days date[] not null default '{}';

alter table intro_credit_settings enable row level security;
alter table intro_credits enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on intro_credit_settings, intro_credits from anon, authenticated';
  end if;
end $$;
-- migration:end

insert into schema_migrations (name) values ('187_intro_credit.sql') on conflict (name) do nothing;
commit;
select 'File 1 is saved. Go on with file 2.' as result;
