-- Why a 2027 amount differs from GymDesk. No names.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

create table if not exists imported_billing_overrides (
  location_id text not null references locations (id),
  gymdesk_member_id text not null,
  plan_name text not null default '',
  amount_cents integer not null,
  billing_cadence text not null,
  first_charge_on date not null,
  ignore_gymdesk_next_draft boolean not null default false,
  source text not null default '',
  recorded_at text not null default '',
  applied_to_membership_id uuid,
  imported_at timestamptz not null default now(),
  primary key (location_id, gymdesk_member_id, plan_name)
);

comment on table imported_billing_overrides is
  'Private billing override applied at load. Stores the amount and the first charge. Does not store a name.';

alter table imported_billing_overrides enable row level security;
