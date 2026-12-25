-- Payment methods families manage themselves, safe removal, and "View as family".
--
-- Numbered 173. Latest file on main before this change is 169; 170 to 172 belong
-- to other branches. Additive and idempotent. Safe to re-run. Does not charge,
-- send, or delete rows. The Worker from before this file keeps working: every new
-- column has a default, and 'removed' rows already fail its link_status filter.

-- ---------------------------------------------------------------------------
-- Removal keeps the row, so past charges and enrollments keep their reference.
-- ---------------------------------------------------------------------------

alter table payment_profiles drop constraint if exists payment_profiles_link_status_chk;
alter table payment_profiles add constraint payment_profiles_link_status_chk
  check (link_status is null or link_status in ('confirmed', 'needs_staff_confirm', 'removed'));

alter table payment_profiles add column if not exists removed_at timestamptz;
alter table payment_profiles add column if not exists removed_by text;
alter table payment_profiles add column if not exists gateway_removed_at timestamptz;

comment on column payment_profiles.link_status is
  'confirmed can be charged. needs_staff_confirm and removed never are. Only saving the card again brings back a removed one.';
comment on column payment_profiles.gateway_removed_at is
  'When Authorize.net confirmed the stored card is gone there. Null while it is still stored there.';

create index if not exists payment_profiles_gateway_removal_idx
  on payment_profiles (location_id, removed_at)
  where link_status = 'removed' and gateway_removed_at is null;

-- What each family took off file, including a card shared from another family,
-- where the card itself stays. Imports read this so they cannot put it back.
create table if not exists payment_method_removals (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null references families (id) on delete cascade,
  merchant_location_id text not null,
  customer_profile_id text not null,
  payment_profile_id text not null,
  removed_at timestamptz not null default now(),
  removed_by text not null default '',
  constraint payment_method_removals_one
    unique (family_id, merchant_location_id, customer_profile_id, payment_profile_id),
  constraint payment_method_removals_merchant_chk check (
    merchant_location_id in (
      'waunakee', 'eastmad', 'verona', 'deforest', 'goninja_waunakee', 'goninja_verona'
    )
  )
);

comment on table payment_method_removals is
  'Gateway ids a family took off file. No card data. A row is deleted when the family saves that card again.';

-- ---------------------------------------------------------------------------
-- A family's own default when the card it chose is shared from another family.
-- ---------------------------------------------------------------------------

alter table payment_profile_links add column if not exists is_default boolean not null default false;

comment on column payment_profile_links.is_default is
  'This family chose this shared card. It then wins over every other mark for this family only. Ignored on the owning family''s own link.';

-- ---------------------------------------------------------------------------
-- Per-school switches, both off.
-- ---------------------------------------------------------------------------

alter table merchant_accounts add column if not exists delete_removed_cards boolean not null default false;
alter table merchant_accounts add column if not exists email_card_changes boolean not null default false;

comment on column merchant_accounts.delete_removed_cards is
  'Also delete a removed card at Authorize.net. Permanent there. Keep off until GymDesk no longer bills this school, because GymDesk drafts the same stored cards.';
comment on column merchant_accounts.email_card_changes is
  'Email the paying parent when a payment method is added, changed or removed.';

-- ---------------------------------------------------------------------------
-- View as family: a short, read-only session a staff person opens.
-- ---------------------------------------------------------------------------

create table if not exists view_as_sessions (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  staff_email text not null,
  member_id uuid not null references members (id) on delete cascade,
  login_email text,
  viewing_name text not null default '',
  login_role text not null,
  login_member_id uuid,
  family_ids uuid[] not null,
  location_ids text[],
  hide_billing boolean not null default false,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  ended_at timestamptz,
  constraint view_as_sessions_hash_chk check (token_hash ~ '^[0-9a-f]{64}$'),
  constraint view_as_sessions_role_chk check (login_role in ('guardian', 'member')),
  constraint view_as_sessions_families_chk check (cardinality(family_ids) > 0)
);

create index if not exists view_as_sessions_member_idx on view_as_sessions (member_id);

comment on table view_as_sessions is
  'A read-only look at the members site as one parent sees it. The token is stored only as a hash.';
comment on column view_as_sessions.location_ids is
  'Schools the staff person may see. Null means every school. Children at other schools are left out.';

alter table payment_method_removals enable row level security;
alter table view_as_sessions enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon')
     and exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on payment_method_removals, view_as_sessions from anon, authenticated';
  end if;
end $$;
