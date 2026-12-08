-- Visitors from the GymDesk export. They are not billable members.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

create table if not exists imported_visitors (
  location_id text not null references locations (id),
  gymdesk_member_id text not null,
  first_name text not null default '',
  last_name text not null default '',
  email text not null default '',
  phone text not null default '',
  joined_on date,
  status text not null default 'visitor',
  notes text not null default '',
  imported_at timestamptz not null default now(),
  primary key (location_id, gymdesk_member_id),
  check (status = 'visitor'),
  check (email !~* ('te' || 'l:') and email !~* ('sm' || 's:')),
  check (notes !~* ('te' || 'l:') and notes !~* ('sm' || 's:')),
  check (phone !~* ('te' || 'l:') and phone !~* ('sm' || 's:'))
);

comment on table imported_visitors is
  'GymDesk visitors. Record-only. A visitor is not a member and has no billing schedule.';

alter table imported_visitors enable row level security;
