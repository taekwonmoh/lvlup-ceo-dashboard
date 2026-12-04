-- Referral invites + the refined reward wiring (pay-first / free-2nd-installment
-- / bonus-on-first-payment). Builds on migration 008 (referrals, referral_codes),
-- migration 020 (referral_programs, referral_rewards) and migration 070
-- (deferred_discounts). Only the one NEW table referral_invites is added here;
-- the referrer bonus reuses referral_rewards and the friend's free 2nd
-- installment reuses deferred_discounts.
-- Supabase mirror filename: supabase/migrations/20261203000071_referrals.sql
--   (recent migrations 028+ are local-only; this mirror line documents the name.)
-- Do not apply to live DB.
-- Do not deploy.
-- Performs no deletion.
-- Does not enable charging, deletion, delivery, QBO, or webhooks.
--
-- The refined reward, modeled exactly:
--   * A member submits friends' cell numbers and/or emails -> one invite row each.
--   * The referred friend, when they enroll, pays the full FIRST installment —
--     there is NO free first month.
--   * The friend's bonus is a FREE 2ND INSTALLMENT: a deferred_discounts row at
--     cycle_index 2, applied by the gated billing run, never at checkout.
--   * The REFERRER's bonus is released ONLY after the friend's first payment
--     CLEARS (a payment-success event), never at enrollment.
-- While gated off everything is recorded/previewed; nothing credits or sends live.

create table if not exists referral_invites (
  id uuid primary key default gen_random_uuid(),
  referrer_family_id uuid not null references families (id),
  referrer_member_id uuid references members (id),
  location_id text not null references locations (id),
  channel text not null check (channel in ('sms', 'email')),
  contact text not null,
  referral_id uuid references referrals (id),
  referred_membership_id uuid references memberships (id),
  deferred_discount_id uuid references deferred_discounts (id),
  referrer_reward_id uuid references referral_rewards (id),
  referrer_reward_state text not null default 'pending'
    check (referrer_reward_state in ('pending', 'released', 'void')),
  status text not null default 'sent'
    check (status in ('sent', 'accepted', 'enrolled', 'first_payment_cleared', 'expired', 'revoked')),
  delivery_state text not null default 'not_sent'
    check (delivery_state in ('not_sent', 'queued', 'sent', 'failed')),
  note text,
  invited_at timestamptz not null default now(),
  enrolled_at timestamptz,
  first_payment_cleared_at timestamptz,
  released_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (char_length(contact) between 3 and 160),
  check (note is null or char_length(note) <= 1000)
);

create index if not exists referral_invites_referrer_idx
  on referral_invites (referrer_family_id, status);

create index if not exists referral_invites_contact_idx
  on referral_invites (location_id, lower(contact));

create unique index if not exists referral_invites_open_contact_uidx
  on referral_invites (referrer_family_id, channel, lower(contact))
  where status not in ('expired', 'revoked');

comment on table referral_invites is
  'A referring member''s invite to a friend. Delivery stays gated (never sent live here). Links the friend''s free 2nd installment (deferred_discounts) and the referrer''s pending bonus (referral_rewards).';

comment on column referral_invites.referrer_reward_state is
  'pending until the friend''s first payment clears, then released. Enrollment alone never releases it.';

-- Audit every invite status change. search_path pinned.
create or replace function public.referral_invite_audit()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status
     and new.referrer_reward_state is not distinct from old.referrer_reward_state then
    new.updated_at := now();
    return new;
  end if;
  if new.status = 'enrolled' and new.enrolled_at is null then new.enrolled_at := now(); end if;
  if new.status = 'first_payment_cleared' and new.first_payment_cleared_at is null then
    new.first_payment_cleared_at := now();
  end if;
  if new.referrer_reward_state = 'released' and new.released_at is null then new.released_at := now(); end if;
  new.updated_at := now();
  insert into audit_log (actor_email, action, entity_type, entity_id, location_id)
  values (
    nullif(current_setting('crm.actor_email', true), ''),
    'referral_invite_' || new.status,
    'referral_invite',
    new.id,
    new.location_id
  );
  return new;
end;
$$;

drop trigger if exists referral_invite_audit_trg on referral_invites;
create trigger referral_invite_audit_trg
  before insert or update on referral_invites
  for each row execute function public.referral_invite_audit();

-- ---------------------------------------------------------------------------
-- RLS. crm_app scoped in code. A referring family sees its own invites; staff
-- see their schools. The raw contact is never exposed to another family.
-- ---------------------------------------------------------------------------

alter table referral_invites enable row level security;

drop policy if exists referral_invites_select on referral_invites;
create policy referral_invites_select on referral_invites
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

drop policy if exists referral_invites_write on referral_invites;
create policy referral_invites_write on referral_invites
  for all to crm_app
  using (
    (select crm_private.actor_role()) in ('owner', 'school_lead', 'ops')
    or (
      (select crm_private.actor_role()) = 'family'
      and referrer_family_id = any (crm_private.actor_families())
    )
  )
  with check (
    (select crm_private.actor_role()) in ('owner', 'school_lead', 'ops')
    or (
      (select crm_private.actor_role()) = 'family'
      and referrer_family_id = any (crm_private.actor_families())
    )
  );

do $$ begin
  execute 'grant select, insert, update on referral_invites to crm_app';
exception when undefined_object then null;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on referral_invites from anon, authenticated';
  end if;
end $$;
