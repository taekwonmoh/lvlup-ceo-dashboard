-- First-class follow-ups after a person reports Here, Did not come, or Enrolled.
-- Off until the owner turns crm_feature_flags.first_class_followups on.
--
-- Numbered 243. 224 through 231 are reserved. 232, 240, and 241 are applied.
-- 233 is in pull request 422. Pull request 425 uses 234, 235, 236, and 242.
-- Pull request 428 uses 250 and adds newsletter_studio.
--
-- Additive. Does not send a message, charge a card, write Firebase, or call ATA.
-- Existing automation workflows stay disabled. See docs/crm/FIRST-CLASS-FOLLOWUPS.md.
--
-- The key check is widened, never narrowed. A second run keeps every flag row
-- already on the table, including waiver_easy_sign and newsletter_studio, and
-- every name the check already allows.

do $$
declare
  keys text[];
  known text[] := array[
    'profile_edit',
    'member_self_edit',
    'public_enroll_checkout',
    'waiver_easy_sign',
    'bot_access',
    'html_newsletter',
    'participant_email',
    'session_copy',
    'party_concierge',
    'first_class_followups',
    'newsletter_studio'
  ];
  def text;
  quoted text;
begin
  select coalesce(array_agg(distinct key), '{}') into keys from crm_feature_flags;
  -- Widen, never narrow: a name the check already allows stays allowed, with or without a saved row.
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    keys := keys || array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]);
  end if;
  select array_agg(distinct k order by k) into keys from unnest(known || keys) as k;
  select string_agg(quote_literal(k), ', ' order by k) into quoted from unnest(keys) as k;
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('first_class_followups', false, 'First-class follow-ups stay off until the owner turns them on.')
on conflict (key) do nothing;

insert into tags (location_id, name, group_name)
select null, v.name, v.group_name
  from (values
    ('PROGRAM - MINI TIGERS', 'PROGRAM'),
    ('PROGRAM - TIGERS', 'PROGRAM'),
    ('PROGRAM - BEGINNERS', 'PROGRAM'),
    ('PROGRAM - ADULT', 'PROGRAM'),
    ('PROGRAM - FITBOXING', 'PROGRAM'),
    ('VOICE - ADULT', 'VOICE')
  ) as v(name, group_name)
 where not exists (
   select 1 from tags t where t.location_id is null and lower(t.name) = lower(v.name)
 );

create table if not exists first_class_followup_journeys (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references bookings (id),
  lead_id uuid not null references leads (id),
  location_id text not null references locations (id),
  outcome text not null check (outcome in ('attended', 'no_show', 'enrolled')),
  track text check (track in ('kids', 'adult', 'fitboxing')),
  family_email text not null default '',
  status text not null default 'active' check (status in ('active', 'stopped', 'done')),
  stop_reason text,
  reported_by text not null default 'staff',
  started_at timestamptz not null default now(),
  stopped_at timestamptz,
  unique (booking_id, outcome, started_at)
);

create unique index if not exists first_class_followup_journeys_active_uidx
  on first_class_followup_journeys (booking_id)
  where status = 'active';

create index if not exists first_class_followup_journeys_lead_idx
  on first_class_followup_journeys (lead_id, status);

create index if not exists first_class_followup_journeys_email_idx
  on first_class_followup_journeys (family_email, status);

create table if not exists first_class_followup_steps (
  id uuid primary key default gen_random_uuid(),
  journey_id uuid not null references first_class_followup_journeys (id) on delete cascade,
  step_key text not null,
  due_at timestamptz not null,
  status text not null default 'pending' check (status in ('pending', 'done', 'skipped', 'canceled')),
  skip_reason text,
  done_at timestamptz,
  unique (journey_id, step_key)
);

create index if not exists first_class_followup_steps_due_idx
  on first_class_followup_steps (status, due_at)
  where status = 'pending';

create table if not exists first_class_followup_tasks (
  id uuid primary key default gen_random_uuid(),
  journey_id uuid not null references first_class_followup_journeys (id) on delete cascade,
  booking_id uuid not null references bookings (id),
  lead_id uuid not null references leads (id),
  location_id text not null references locations (id),
  kind text not null check (kind in ('attended_day1', 'noshow_day2')),
  title text not null,
  status text not null default 'open' check (status in ('open', 'done', 'canceled')),
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  unique (journey_id, kind)
);

create index if not exists first_class_followup_tasks_school_idx
  on first_class_followup_tasks (location_id, status, created_at desc);

-- Staff can hold a family the import markers cannot classify. GymDesk is not read.
create table if not exists first_class_followup_holds (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid references bookings (id),
  location_id text references locations (id),
  family_email text not null default '',
  reason text not null default 'gymdesk',
  created_at timestamptz not null default now(),
  cleared_at timestamptz
);

alter table first_class_followup_holds add column if not exists location_id text references locations (id);

-- An owner can release automatic GymDesk suppression for one family. Old messages are not restarted.
create table if not exists first_class_followup_releases (
  id uuid primary key default gen_random_uuid(),
  family_email text not null,
  location_id text references locations (id),
  released_by text not null,
  released_at timestamptz not null default now(),
  unique (family_email)
);

create index if not exists first_class_followup_holds_email_idx
  on first_class_followup_holds (family_email)
  where cleared_at is null;

create index if not exists first_class_followup_holds_booking_idx
  on first_class_followup_holds (booking_id)
  where cleared_at is null and booking_id is not null;

alter table first_class_followup_journeys enable row level security;
alter table first_class_followup_steps enable row level security;
alter table first_class_followup_tasks enable row level security;
alter table first_class_followup_holds enable row level security;
alter table first_class_followup_releases enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on first_class_followup_journeys, first_class_followup_steps, first_class_followup_tasks, first_class_followup_holds, first_class_followup_releases from anon, authenticated';
  end if;
end $$;
