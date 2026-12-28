-- Tournaments: people pick the events they compete in, and the price follows from the rules.
--
--   tournament_settings       one row for the four LVLUP schools: sign-up is on or off. No row means off.
--   tournament_rules          one event's groups, events, and prices, as src/tournament-rules.ts writes them.
--   tournament_entries        what one person signed up for, and the price they agreed to.
--   tournament_entry_changes  every later change to an entry: before, after, why, and the difference.
--
-- An event with no active row in tournament_rules works as it always did. events.tournament is another
-- thing (credit toward black belt) and is not touched.
--
-- Numbered 267, after 252. It was written as 229 and never ran anywhere under that number. 253 to 266 belong
-- to other work and may come before or after it: this file needs nothing from them and takes nothing of theirs.
-- Additive and idempotent. Everything starts empty and off. Safe to apply before the new Worker, because the
-- current one reads none of it. Charges nothing, sends nothing, deletes nothing.

create table if not exists tournament_settings (
  id boolean primary key default true check (id),
  sign_up_on boolean not null default false,
  updated_by text,
  updated_at timestamptz not null default now()
);

comment on table tournament_settings is
  'One switch for every LVLUP school: tournament prices and sign-up. Off until an owner turns it on.';

create table if not exists tournament_rules (
  event_id uuid primary key references events (id) on delete cascade,
  active boolean not null default false,
  rules jsonb not null check (jsonb_typeof(rules) = 'object'),
  -- The other date of a 2-tournament package.
  partner_event_id uuid references events (id) on delete set null,
  version integer not null default 1,
  updated_by text,
  updated_at timestamptz not null default now(),
  check (partner_event_id is null or partner_event_id <> event_id)
);

comment on table tournament_rules is
  'The groups, events, and prices of one tournament. Only an active row changes how an event is signed up for. A change never reaches people who already signed up.';

create table if not exists tournament_entries (
  registration_id uuid primary key references event_registrations (id) on delete cascade,
  group_key text not null,
  group_name text not null,
  -- Whose price it was.
  who text not null check (who in ('adp', 'member', 'visiting')),
  level text check (level in ('tigers', 'tiger_leaders', 'beginner', 'intermediate', 'advanced')),
  belt text,
  events text[] not null check (cardinality(events) between 1 and 30),
  package boolean not null default false,
  -- The sign-up on the other date of the package. The money is on the row where pays is true.
  package_registration_id uuid references event_registrations (id) on delete set null,
  pays boolean not null default true,
  jersey_size text,
  visiting_school text,
  birth_date date,
  -- What the price was made of, and the rules it came from, as they were on that day.
  lines jsonb not null default '[]'::jsonb check (jsonb_typeof(lines) = 'array'),
  total_cents integer not null check (total_cents >= 0),
  -- The part that is not given back when the rest is.
  keep_cents integer not null default 0 check (keep_cents >= 0),
  paid_to text not null default 'lvlup' check (paid_to in ('lvlup', 'host')),
  rules jsonb not null,
  -- The belt is not in the CRM, or staff picked another group: somebody should look.
  check_group boolean not null default false,
  reason text,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists tournament_entries_package_idx on tournament_entries (package_registration_id) where package_registration_id is not null;

comment on table tournament_entries is
  'The group and events one person signed up for, and the price they agreed to. Never a card number.';

create table if not exists tournament_entry_changes (
  id uuid primary key default gen_random_uuid(),
  registration_id uuid not null references event_registrations (id) on delete cascade,
  before jsonb,
  after jsonb not null,
  reason text not null check (char_length(btrim(reason)) between 3 and 200),
  -- More than zero: they owe it. Less: it can be given back. Zero while nothing was paid yet.
  owed_cents integer not null default 0,
  changed_by text not null,
  changed_at timestamptz not null default now(),
  handled_by text,
  handled_at timestamptz
);

create index if not exists tournament_entry_changes_idx on tournament_entry_changes (registration_id, changed_at);

comment on table tournament_entry_changes is
  'Changes staff made to a tournament sign-up. Nothing is charged or refunded by a change: the difference is shown until somebody marks it as handled.';

-- One payment can hold a seat on two dates.
alter table event_orders add column if not exists second_event_id uuid references events (id);
alter table event_orders add column if not exists second_seats integer not null default 0;
create index if not exists event_orders_second_idx on event_orders (second_event_id) where second_event_id is not null;

alter table tournament_settings enable row level security;
alter table tournament_rules enable row level security;
alter table tournament_entries enable row level security;
alter table tournament_entry_changes enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon')
     and exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table tournament_settings, tournament_rules, tournament_entries, tournament_entry_changes from anon, authenticated';
  end if;
end $$;
