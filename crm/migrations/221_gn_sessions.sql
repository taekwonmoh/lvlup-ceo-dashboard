-- Go Ninja camp weeks, no-school days, and Parent Night Out: the switch for each location, the
-- dates, and how many children fit.
--
-- Numbered 221. It follows 220_two_sides.sql.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows, and adds none.
-- Safe to apply before the new Worker. Nothing shows until a location is turned on.

-- Off until an owner turns it on. No row means off.
create table if not exists gn_settings (
  location_id text primary key references locations (id) check (location_id in ('goninjaW', 'goninjaV')),
  camps_on boolean not null default false,
  updated_by text,
  updated_at timestamptz not null default now()
);

comment on table gn_settings is
  'Per Go Ninja location: staff see Camps and Parent Night Out. Off until an owner turns it on. Turning it off hides the pages and keeps every record.';

-- One camp week, one no-school day, or one night. The 40 is written here and nowhere else.
create table if not exists gn_sessions (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id) check (location_id in ('goninjaW', 'goninjaV')),
  kind text not null check (kind in ('summer_week', 'no_school_day', 'parent_night_out')),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  spots integer not null default 40 check (spots between 0 and 500),
  status text not null default 'on' check (status in ('on', 'canceled')),
  source text not null default 'crm' check (source in ('crm', 'gymdesk')),
  gymdesk_ref text,
  client_key text,
  created_by text,
  created_at timestamptz not null default now(),
  updated_by text,
  updated_at timestamptz not null default now()
);

create unique index if not exists gn_sessions_gymdesk_uidx on gn_sessions (location_id, gymdesk_ref) where gymdesk_ref is not null;
create unique index if not exists gn_sessions_press_uidx on gn_sessions (client_key) where client_key is not null;

comment on table gn_sessions is
  'A Go Ninja camp week, no-school day, or Parent Night Out. Its dates are in gn_session_days. Fewer spots than children signed up removes nobody: it only closes sign-up.';
comment on column gn_sessions.spots is
  'How many children fit. Staff change it on the page. Who changed it, from what to what, and when, is in audit_log as gn_spots_changed.';

-- The clock on the wall in Wisconsin, so a clock change never moves a camp.
create table if not exists gn_session_days (
  session_id uuid not null references gn_sessions (id),
  on_day date not null,
  start_time time,
  end_time time,
  primary key (session_id, on_day),
  constraint gn_session_days_times_chk check (end_time is null or (start_time is not null and end_time > start_time))
);

create index if not exists gn_session_days_day_idx on gn_session_days (on_day);

comment on table gn_session_days is
  'The days of a gn_sessions row. A week has 5, a night has 1. Times are Wisconsin wall clock. An empty time is not set yet.';

alter table gn_settings enable row level security;
alter table gn_sessions enable row level security;
alter table gn_session_days enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on gn_settings, gn_sessions, gn_session_days from anon, authenticated';
  end if;
end $$;
