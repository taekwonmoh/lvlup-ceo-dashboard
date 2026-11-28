-- Referral bonus months.
-- Sandbox schema only. Do not apply this file to Supabase project
-- xxyndswrierztzdbjvrd or to any live database.
-- Draft invoices stay uncharged. Pro Shop lines are never bonus months.
-- The ordered copy is crm/supabase/migrations/20261128000020_referral_bonus_months.sql.

-- ---------------------------------------------------------------------------
-- Pipeline statuses. Legacy values stay so existing cent rewards still fit.
-- invited → lead → trial / first_class → signed_up → confirmed → rewarded
-- converted and trial_booked are the earlier names for signed up and trial.
-- ---------------------------------------------------------------------------

do $$
declare
  name text;
begin
  for name in
    select con.conname
    from pg_constraint con
    where con.conrelid = 'public.referrals'::regclass
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%trial_booked%'
  loop
    execute format('alter table public.referrals drop constraint %I', name);
  end loop;
end $$;

alter table referrals add constraint referrals_status_check
  check (status in (
    'invited', 'lead', 'trial', 'first_class', 'trial_booked',
    'signed_up', 'converted', 'confirmed', 'rewarded',
    'rejected', 'expired', 'voided'
  ));

alter table referrals add column if not exists source_code text;
alter table referrals add column if not exists referred_email text;
alter table referrals add column if not exists status_reason text;
alter table referrals add column if not exists invited_at timestamptz;
alter table referrals add column if not exists lead_at timestamptz;
alter table referrals add column if not exists trial_at timestamptz;
alter table referrals add column if not exists signed_up_at timestamptz;
alter table referrals add column if not exists confirmed_at timestamptz;
alter table referrals add column if not exists rejected_at timestamptz;
alter table referrals add column if not exists expired_at timestamptz;
alter table referrals add column if not exists reversible_until date;

create unique index if not exists referrals_family_open_uidx
  on referrals (referred_family_id)
  where referred_family_id is not null
    and status not in ('rejected', 'expired', 'voided');

create unique index if not exists referrals_email_open_uidx
  on referrals (lower(referred_email))
  where referred_email is not null
    and referred_email <> ''
    and status not in ('rejected', 'expired', 'voided');

-- ---------------------------------------------------------------------------
-- One program per school, plus a brand default when location_id is null.
-- bonus_months is how many upcoming tuition drafts the referrer skips.
-- ---------------------------------------------------------------------------

create table if not exists referral_programs (
  id uuid primary key default gen_random_uuid(),
  location_id text references locations (id),
  brand brand_code,
  bonus_months integer not null default 1 check (bonus_months >= 0 and bonus_months <= 12),
  yearly_cap integer check (yearly_cap is null or (yearly_cap >= 0 and yearly_cap <= 100)),
  confirm_wait_days integer not null default 0 check (confirm_wait_days >= 0 and confirm_wait_days <= 90),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (location_id is not null or brand is not null)
);

create unique index if not exists referral_programs_location_uidx
  on referral_programs (location_id)
  where location_id is not null;

create unique index if not exists referral_programs_brand_uidx
  on referral_programs (brand)
  where location_id is null and brand is not null;

insert into referral_programs (location_id, brand, bonus_months, yearly_cap, confirm_wait_days, active)
select id, brand, 1, null, 0, true
from locations
where not exists (
  select 1 from referral_programs p where p.location_id = locations.id
);

insert into referral_programs (location_id, brand, bonus_months, yearly_cap, confirm_wait_days, active)
select null, brand, 1, null, 0, true
from (values ('lvlup'::brand_code), ('goninja'::brand_code)) as brands(brand)
where not exists (
  select 1 from referral_programs p
  where p.location_id is null and p.brand = brands.brand
);

comment on table referral_programs is
  'Bonus months per confirmed referral. A zero or inactive program does not waive tuition. Never applies to Pro Shop.';

-- ---------------------------------------------------------------------------
-- One row per bonus month. pending until a tuition draft consumes it.
-- ---------------------------------------------------------------------------

create table if not exists referral_rewards (
  id uuid primary key default gen_random_uuid(),
  referral_id uuid not null references referrals (id),
  referrer_family_id uuid not null references families (id),
  referrer_member_id uuid references members (id),
  location_id text not null references locations (id),
  month_index integer not null check (month_index between 1 and 12),
  status text not null default 'pending' check (status in ('pending', 'applied', 'reversed')),
  billing_period_start date,
  billing_period_end date,
  invoice_id uuid references invoices (id),
  membership_id uuid references memberships (id),
  amount_cents integer not null default 0 check (amount_cents >= 0),
  reason text,
  applied_at timestamptz,
  reversed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (referral_id, month_index)
);

create index if not exists referral_rewards_family_idx
  on referral_rewards (referrer_family_id, status);

comment on table referral_rewards is
  'Tuition bonus months earned by a referrer. Applied on the next tuition draft as Referral bonus month. Not Pro Shop.';

alter type line_kind add value if not exists 'referral_bonus';

-- ---------------------------------------------------------------------------
-- Audit every status change. search_path is pinned.
-- ---------------------------------------------------------------------------

create or replace function public.referral_status_audit()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then
    return new;
  end if;
  if new.status = 'invited' and new.invited_at is null then new.invited_at := now(); end if;
  if new.status = 'lead' and new.lead_at is null then new.lead_at := now(); end if;
  if new.status in ('trial', 'first_class', 'trial_booked') and new.trial_at is null then new.trial_at := now(); end if;
  if new.status in ('signed_up', 'converted') and new.signed_up_at is null then new.signed_up_at := now(); end if;
  if new.status = 'confirmed' and new.confirmed_at is null then new.confirmed_at := now(); end if;
  if new.status = 'rewarded' and new.rewarded_at is null then new.rewarded_at := now(); end if;
  if new.status = 'rejected' and new.rejected_at is null then new.rejected_at := now(); end if;
  if new.status = 'expired' and new.expired_at is null then new.expired_at := now(); end if;
  new.updated_at := now();
  insert into audit_log (actor_email, action, entity_type, entity_id, location_id)
  values (
    nullif(current_setting('crm.actor_email', true), ''),
    'referral_status_' || new.status,
    'referral',
    new.id,
    new.location_id
  );
  return new;
end;
$$;

drop trigger if exists referral_status_audit_trg on referrals;
create trigger referral_status_audit_trg
  before insert or update on referrals
  for each row execute function public.referral_status_audit();

create or replace function public.referral_reward_status_audit()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then
    return new;
  end if;
  if new.status = 'applied' and new.applied_at is null then new.applied_at := now(); end if;
  if new.status = 'reversed' and new.reversed_at is null then new.reversed_at := now(); end if;
  insert into audit_log (actor_email, action, entity_type, entity_id, location_id)
  values (
    nullif(current_setting('crm.actor_email', true), ''),
    'referral_reward_' || new.status,
    'referral_reward',
    new.id,
    new.location_id
  );
  return new;
end;
$$;

drop trigger if exists referral_reward_status_audit_trg on referral_rewards;
create trigger referral_reward_status_audit_trg
  before insert or update on referral_rewards
  for each row execute function public.referral_reward_status_audit();

-- ---------------------------------------------------------------------------
-- RLS. The Worker uses the table owner and scopes in code.
-- crm_app is what the RLS tests use.
-- ---------------------------------------------------------------------------

alter table referral_programs enable row level security;
alter table referral_rewards enable row level security;

drop policy if exists referral_programs_select on referral_programs;
create policy referral_programs_select on referral_programs
  for select to crm_app
  using (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'coach', 'ops')
      and (
        location_id = any (crm_private.actor_locations())
        or location_id is null
      )
    )
  );

drop policy if exists referral_rewards_select on referral_rewards;
create policy referral_rewards_select on referral_rewards
  for select to crm_app
  using (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'coach', 'ops')
      and location_id = any (crm_private.actor_locations())
    )
    or (
      (select crm_private.actor_role()) = 'family'
      and referrer_family_id = any (crm_private.actor_families())
    )
  );

do $$ begin
  execute 'grant select on referral_programs, referral_rewards to crm_app';
exception when undefined_object then null;
end $$;
