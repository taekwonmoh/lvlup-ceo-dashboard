-- First-class follow-ups after a person reports Here, Did not come, or Enrolled.
-- Off until the owner turns crm_feature_flags.first_class_followups on.
--
-- Numbered 243. 224 through 231 are reserved. 232, 240, and 241 are applied.
-- 233 is in pull request 422. Pull request 425 uses 234, 235, 236, and 242.
--
-- Additive. Does not send a message, charge a card, write Firebase, or call ATA.
-- Existing automation workflows stay disabled. See docs/crm/FIRST-CLASS-FOLLOWUPS.md.

alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check;
alter table crm_feature_flags add constraint crm_feature_flags_key_check
  check (key in (
    'profile_edit',
    'member_self_edit',
    'public_enroll_checkout',
    'waiver_easy_sign',
    'bot_access',
    'html_newsletter',
    'participant_email',
    'session_copy',
    'party_concierge',
    'first_class_followups'
  ));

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

alter table first_class_followup_journeys enable row level security;
alter table first_class_followup_steps enable row level security;
alter table first_class_followup_tasks enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on first_class_followup_journeys, first_class_followup_steps, first_class_followup_tasks from anon, authenticated';
  end if;
end $$;
