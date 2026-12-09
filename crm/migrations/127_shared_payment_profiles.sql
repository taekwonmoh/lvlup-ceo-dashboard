-- One Authorize.net payment profile can bill more than one family when
-- siblings were split into separate families at the same school.
-- The profile row stays on the first family. Each additional family is a
-- link, and only when that family attends that school on that merchant.
-- A link across merchants is rejected.
--
-- Also stores the dry-run due-billing report and the optional per-merchant
-- weekday split for Go Ninja after-school (card vs bank). No row here
-- submits a charge. gateway_calls stays 0.
--
-- Numbered 127. The next migration must be 128_*.
-- RLS is on. No client policy is created.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

create table if not exists payment_profile_links (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references payment_profiles (id),
  family_id uuid not null references families (id),
  location_id text not null references locations (id),
  merchant_location_id text not null,
  created_at timestamptz not null default now(),
  constraint payment_profile_links_merchant_chk check (
    merchant_location_id in (
      'waunakee', 'eastmad', 'verona', 'deforest', 'goninja_waunakee', 'goninja_verona'
    )
  ),
  constraint payment_profile_links_one unique (profile_id, family_id, location_id)
);

create index if not exists payment_profile_links_family_idx
  on payment_profile_links (family_id, location_id, merchant_location_id);

comment on table payment_profile_links is
  'A saved gateway profile shared with another family at the same school and the same merchant account. The profile row is not copied. A different merchant cannot be linked.';

create table if not exists merchant_draft_weekdays (
  merchant_location_id text not null,
  method_type text not null,
  weekday smallint not null,
  primary key (merchant_location_id, method_type),
  constraint merchant_draft_weekdays_method_chk check (method_type in ('card', 'bank')),
  constraint merchant_draft_weekdays_day_chk check (weekday between 0 and 6),
  constraint merchant_draft_weekdays_merchant_chk check (
    merchant_location_id in (
      'waunakee', 'eastmad', 'verona', 'deforest', 'goninja_waunakee', 'goninja_verona'
    )
  )
);

comment on table merchant_draft_weekdays is
  'Optional draft weekday per merchant and payment type. 0 is Sunday. When a merchant has no rows, card and bank draft on the membership date. When only one type is set, both types use that weekday. When both are set, each type uses its own day.';

create table if not exists due_billing_runs (
  id uuid primary key default gen_random_uuid(),
  billing_on date not null,
  merchant_location_id text not null,
  dry_run boolean not null default true,
  submitted boolean not null default false,
  charged boolean not null default false,
  gateway_calls integer not null default 0,
  draft_count integer not null default 0,
  held_count integer not null default 0,
  skipped_count integer not null default 0,
  total_cents integer not null default 0,
  charge_block text,
  created_at timestamptz not null default now(),
  constraint due_billing_runs_no_charge check (
    submitted = false and charged = false and gateway_calls = 0
  ),
  constraint due_billing_runs_counts_chk check (
    draft_count >= 0 and held_count >= 0 and skipped_count >= 0 and total_cents >= 0
  ),
  constraint due_billing_runs_merchant_chk check (
    merchant_location_id in (
      'waunakee', 'eastmad', 'verona', 'deforest', 'goninja_waunakee', 'goninja_verona'
    )
  )
);

comment on table due_billing_runs is
  'One due-billing pass for a merchant and a billing date. Dry-run by default. This table cannot record a submitted charge or a gateway call.';

create table if not exists due_billing_lines (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references due_billing_runs (id) on delete cascade,
  membership_id uuid,
  family_id uuid,
  member_ref text not null,
  location_id text not null,
  merchant_location_id text not null,
  plan_name text not null default '',
  billing_on date not null,
  list_cents integer not null default 0,
  discount_cents integer not null default 0,
  tuition_cents integer not null default 0,
  fee_cents integer not null default 0,
  total_cents integer not null default 0,
  method_type text,
  payment_profile_ref text,
  disposition text not null,
  reason text,
  retry boolean not null default false,
  created_at timestamptz not null default now(),
  constraint due_billing_lines_disposition_chk check (
    (disposition = 'draft' and reason is null)
    or (disposition = 'held' and reason in ('zero_amount', 'manual_pay', 'no_saved_payment'))
    or (disposition = 'skipped' and reason = 'duplicate_line')
  ),
  constraint due_billing_lines_method_chk check (
    method_type is null or method_type in ('card', 'bank')
  ),
  constraint due_billing_lines_profile_chk check (
    payment_profile_ref is null or payment_profile_ref ~ '^[0-9]{1,12}$'
  ),
  constraint due_billing_lines_money_chk check (
    list_cents >= 0 and discount_cents >= 0 and tuition_cents >= 0
    and fee_cents >= 0 and total_cents >= 0
  )
);

create index if not exists due_billing_lines_run_idx on due_billing_lines (run_id);

comment on table due_billing_lines is
  'Draft, held, or skipped line from a due-billing run. payment_profile_ref is the gateway profile id, not a card or bank number.';

create or replace function crm_private.guard_payment_profile_link()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  profile_merchant text;
  school_merchant text;
begin
  select location_id into profile_merchant
    from payment_profiles
   where id = new.profile_id;
  if profile_merchant is null then
    raise exception 'payment profile link has no saved profile';
  end if;
  if profile_merchant is distinct from new.merchant_location_id then
    raise exception 'payment profile link crosses merchants';
  end if;
  select merchant_location_id into school_merchant
    from merchant_routes
   where location_id = new.location_id;
  if school_merchant is null or school_merchant is distinct from new.merchant_location_id then
    raise exception 'payment profile link school is not on that merchant';
  end if;
  if not exists (
    select 1 from memberships m
     where m.family_id = new.family_id
       and m.location_id = new.location_id
  ) then
    raise exception 'payment profile link family is not at that school';
  end if;
  return new;
end;
$$;

drop trigger if exists payment_profile_links_guard on payment_profile_links;
create trigger payment_profile_links_guard
  before insert or update on payment_profile_links
  for each row execute function crm_private.guard_payment_profile_link();

revoke all on function crm_private.guard_payment_profile_link() from public;

alter table payment_profile_links enable row level security;
alter table merchant_draft_weekdays enable row level security;
alter table due_billing_runs enable row level security;
alter table due_billing_lines enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on payment_profile_links from anon, authenticated';
    execute 'revoke all on merchant_draft_weekdays from anon, authenticated';
    execute 'revoke all on due_billing_runs from anon, authenticated';
    execute 'revoke all on due_billing_lines from anon, authenticated';
  end if;
end $$;
