-- Member profile editing and household membership.
-- Local copy: crm/migrations/026_profile_editing.sql
-- Ordered copy: crm/supabase/migrations/20261201000026_profile_editing.sql
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- PROFILE_EDIT_ENABLED and MEMBER_SELF_EDIT_ENABLED stay off.
-- Rows are archived or unlinked. This file does not delete a member.

create table if not exists crm_feature_flags (
  key text primary key,
  enabled boolean not null default false,
  note text not null,
  check (key in ('profile_edit', 'member_self_edit')),
  check (char_length(note) between 1 and 200)
);

insert into crm_feature_flags (key, enabled, note) values
  ('profile_edit', false, 'Staff profile edits stay off until the January 1, 2027 cutover.'),
  ('member_self_edit', false, 'Parent profile edits stay off until the January 1, 2027 cutover.')
on conflict (key) do nothing;

alter table members add column if not exists gender text;
alter table members add column if not exists email text;
alter table members add column if not exists address_line1 text;
alter table members add column if not exists address_city text;
alter table members add column if not exists address_region text;
alter table members add column if not exists address_postal text;
alter table members add column if not exists brand text;
alter table members add column if not exists program_label text;
alter table members add column if not exists rank_label text;
alter table members add column if not exists belt_size text;
alter table members add column if not exists uniform_size text;
alter table members add column if not exists started_on date;
alter table members add column if not exists medical_notes text;
alter table members add column if not exists email_opt_in boolean not null default false;
alter table members add column if not exists sms_opt_in boolean not null default false;

alter table members drop constraint if exists members_gender_chk;
alter table members add constraint members_gender_chk
  check (gender is null or gender in ('female', 'male', 'nonbinary', 'unspecified'));

alter table members drop constraint if exists members_email_chk;
alter table members add constraint members_email_chk
  check (
    email is null
    or (
      char_length(email) between 3 and 200
      and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
      and email !~* 'tel:'
      and email !~* 'sms:'
    )
  );

alter table members drop constraint if exists members_address_chk;
alter table members add constraint members_address_chk
  check (
    (address_line1 is null or (char_length(address_line1) <= 80 and address_line1 !~* 'tel:' and address_line1 !~* 'sms:'))
    and (address_city is null or (char_length(address_city) <= 80 and address_city !~* 'tel:' and address_city !~* 'sms:'))
    and (address_region is null or char_length(address_region) <= 20)
    and (address_postal is null or address_postal ~ '^[0-9]{5}$')
  );

alter table members drop constraint if exists members_brand_chk;
alter table members add constraint members_brand_chk
  check (brand is null or brand in ('lvlup', 'goninja'));

alter table members drop constraint if exists members_profile_text_chk;
alter table members add constraint members_profile_text_chk
  check (
    (program_label is null or (char_length(program_label) <= 80 and program_label !~* 'tel:' and program_label !~* 'sms:'))
    and (rank_label is null or (char_length(rank_label) <= 40 and rank_label !~* 'tel:' and rank_label !~* 'sms:'))
    and (belt_size is null or char_length(belt_size) <= 20)
    and (uniform_size is null or char_length(uniform_size) <= 20)
    and (medical_notes is null or (char_length(medical_notes) <= 4000 and medical_notes !~* 'tel:' and medical_notes !~* 'sms:'))
    and (birth_date is null or birth_date >= date '1900-01-01')
    and (started_on is null or (started_on >= date '1990-01-01' and started_on <= date '2035-12-31'))
  );

comment on column members.medical_notes is
  'Allergy and medical notes. Parents may edit them after member self-edit is enabled. The preview does not store a phone number.';

comment on column members.sms_opt_in is
  'SMS opt-in flag. It is not a phone number and it does not send a message.';

alter table member_notes add column if not exists visibility text not null default 'staff';
alter table member_notes drop constraint if exists member_notes_visibility_chk;
alter table member_notes add constraint member_notes_visibility_chk
  check (visibility = 'staff');

comment on column member_notes.visibility is
  'Staff only. Member and parent reads never include these notes.';

alter table families add column if not exists billing_member_id uuid;
alter table families add column if not exists archived_at timestamptz;
alter table families add column if not exists merged_into uuid;

alter table families drop constraint if exists families_billing_member_fk;
alter table families add constraint families_billing_member_fk
  foreign key (billing_member_id) references members (id);

alter table families drop constraint if exists families_merged_into_fk;
alter table families add constraint families_merged_into_fk
  foreign key (merged_into) references families (id);

comment on column families.archived_at is
  'Set when a household is merged. The household row stays.';

create table if not exists household_memberships (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null references families (id),
  member_id uuid not null references members (id),
  kind text not null check (kind in ('child', 'adult')),
  is_guardian boolean not null default false,
  can_pickup boolean not null default false,
  gets_email boolean not null default false,
  is_billing boolean not null default false,
  unlinked_at timestamptz,
  unlink_reason text,
  created_at timestamptz not null default now(),
  check (unlink_reason is null or unlink_reason in ('unlink', 'move', 'merge')),
  check (kind = 'adult' or (is_guardian = false and can_pickup = false and gets_email = false and is_billing = false))
);

create unique index if not exists household_memberships_open_idx
  on household_memberships (member_id)
  where unlinked_at is null;

create unique index if not exists household_memberships_billing_idx
  on household_memberships (family_id)
  where is_billing and unlinked_at is null;

create index if not exists household_memberships_family_idx
  on household_memberships (family_id, unlinked_at);

comment on table household_memberships is
  'Who belongs to a household. Remove sets unlinked_at. The member row stays.';

create table if not exists profile_audit (
  id uuid primary key default gen_random_uuid(),
  at timestamptz not null default now(),
  actor_email text not null,
  actor_role text not null,
  actor_kind text not null check (actor_kind in ('staff', 'parent')),
  action text not null,
  entity_type text not null,
  entity_id uuid not null,
  family_id uuid,
  field text not null,
  old_value text,
  new_value text,
  changed_by_parent boolean not null default false,
  location_id text,
  check (char_length(actor_email) <= 200),
  check (actor_email !~* 'tel:' and actor_email !~* 'sms:'),
  check (old_value is null or (char_length(old_value) <= 4000 and old_value !~* 'tel:' and old_value !~* 'sms:')),
  check (new_value is null or (char_length(new_value) <= 4000 and new_value !~* 'tel:' and new_value !~* 'sms:')),
  check (field <> 'staffNotes' or changed_by_parent = false)
);

create index if not exists profile_audit_entity_idx
  on profile_audit (entity_id, at desc);

comment on table profile_audit is
  'Append-only field history. Parent edits set changed_by_parent. Staff notes stay out of parent reads.';

create or replace function crm_private.guard_household_membership()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  role text := coalesce((select crm_private.actor_role()), '');
begin
  if tg_op = 'DELETE' then
    raise exception 'household_delete_locked' using errcode = '42501';
  end if;
  if role in ('owner', 'school_lead', 'import') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.is_billing then
      raise exception 'billing_contact_locked' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.family_id is distinct from old.family_id
     or new.unlinked_at is distinct from old.unlinked_at
     or new.is_billing is distinct from old.is_billing then
    raise exception 'household_move_locked' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists household_memberships_guard on household_memberships;
create trigger household_memberships_guard
  before insert or update or delete on household_memberships
  for each row execute function crm_private.guard_household_membership();

create or replace function crm_private.guard_profile_audit()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' or tg_op = 'DELETE' then
    raise exception 'audit_is_append_only' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists profile_audit_guard on profile_audit;
create trigger profile_audit_guard
  before update or delete on profile_audit
  for each row execute function crm_private.guard_profile_audit();

alter table crm_feature_flags enable row level security;
alter table household_memberships enable row level security;
alter table profile_audit enable row level security;

drop policy if exists crm_feature_flags_select on crm_feature_flags;
create policy crm_feature_flags_select on crm_feature_flags
  for select to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'coach', 'ops'));

drop policy if exists household_memberships_select on household_memberships;
create policy household_memberships_select on household_memberships
  for select to crm_app
  using (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'coach', 'ops')
      and exists (
        select 1 from members m
        where m.family_id = household_memberships.family_id
          and m.location_id = any (crm_private.actor_locations())
      )
    )
    or (
      (select crm_private.actor_role()) = 'family'
      and family_id = any (crm_private.actor_families())
    )
  );

drop policy if exists household_memberships_write on household_memberships;
create policy household_memberships_write on household_memberships
  for insert to crm_app
  with check (
    (select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'coach', 'ops')
  );

drop policy if exists household_memberships_update on household_memberships;
create policy household_memberships_update on household_memberships
  for update to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'coach', 'ops'))
  with check ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'coach', 'ops'));

drop policy if exists profile_audit_select on profile_audit;
create policy profile_audit_select on profile_audit
  for select to crm_app
  using (
    (
      field <> 'staffNotes'
      and (
        (select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'coach', 'ops')
        or (
          (select crm_private.actor_role()) = 'family'
          and family_id = any (crm_private.actor_families())
        )
      )
    )
    or (
      field = 'staffNotes'
      and (select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'coach', 'ops')
    )
  );

drop policy if exists profile_audit_insert on profile_audit;
create policy profile_audit_insert on profile_audit
  for insert to crm_app
  with check (
    (select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'coach', 'ops')
    or (
      (select crm_private.actor_role()) = 'family'
      and changed_by_parent = true
      and field <> 'staffNotes'
      and family_id = any (crm_private.actor_families())
    )
  );

do $$ begin
  execute 'grant select on crm_feature_flags to crm_app';
  execute 'grant select, insert, update on household_memberships to crm_app';
  execute 'grant select, insert on profile_audit to crm_app';
exception when undefined_object then null;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on crm_feature_flags, household_memberships, profile_audit from anon, authenticated';
  end if;
end $$;
