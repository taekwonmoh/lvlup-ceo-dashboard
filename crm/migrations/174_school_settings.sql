-- One Settings area: saved values per school and section, with a change history.
--
-- Numbered 174. Latest file on main before this change is 169.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
--
-- school_settings holds only values that have no other home. Card and bank fees
-- stay in merchant_accounts, sales tax in sales_tax_settings, emailed receipts in
-- payment_receipt_settings, the school name and check-in window and distance in
-- locations, and the review link in review_links.
-- A school with no row for a section has never saved it, and the CRM keeps doing
-- what it did before.

create table if not exists school_settings (
  location_id text not null references locations (id),
  section text not null check (section in ('booking', 'memberships')),
  saved jsonb not null check (jsonb_typeof(saved) = 'object'),
  updated_at timestamptz not null default now(),
  updated_by text,
  primary key (location_id, section)
);

comment on table school_settings is
  'Settings a school saved, one row per section. No row means the section was never saved.';

-- location_id is null for a change to a staff login, which only owners can read.
create table if not exists school_settings_history (
  id uuid primary key default gen_random_uuid(),
  location_id text references locations (id),
  section text not null,
  subject text,
  changes jsonb not null check (jsonb_typeof(changes) = 'array'),
  changed_by text,
  changed_at timestamptz not null default now()
);

create index if not exists school_settings_history_loc_idx
  on school_settings_history (location_id, changed_at desc);

comment on table school_settings_history is
  'Who changed which setting, with the old and new value. Append only.';

alter table school_settings enable row level security;
alter table school_settings_history enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon')
     and exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on table school_settings from anon, authenticated;
    revoke all on table school_settings_history from anon, authenticated;
  end if;
end $$;

-- The old settings page saved its sample "expiring this week" list with the real settings.
update gymdesk_settings
   set settings = settings #- '{membership,expiringThisWeek}'
 where settings #> '{membership,expiringThisWeek}' is not null;
