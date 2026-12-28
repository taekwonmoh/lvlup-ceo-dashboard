-- Automatic messages for new members, sparring gear, and upgrades. Everything starts off.
--
-- Numbered 265. Additive and safe with the Worker that is live now: it adds one switch name and
-- four tables nobody reads yet. It sends nothing, charges nothing, and changes no member.
-- See docs/crm/MEMBER-AUTOMATIONS.md.
--
-- The key check is widened, never narrowed. A second run keeps every flag row already on the
-- table and every name the check already allows.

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
    'newsletter_studio',
    'member_automations'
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
  ('member_automations', false, 'Automatic member messages stay off until the owner turns them on in Settings, Automations.')
on conflict (key) do nothing;

-- One row for each LVLUP school. Go Ninja has none, so nothing can be turned on there.
-- groups: {"welcome": {"on": true, "at": "<when>", "by": "<who>", "words": "<which wording was read>"}}
create table if not exists member_automation_settings (
  location_id text primary key references locations (id) check (location_id in ('waunakee', 'eastmad', 'verona', 'deforest')),
  master_at timestamptz,
  on_at timestamptz,
  on_by text,
  groups jsonb not null default '{}'::jsonb,
  gymdesk_off_at timestamptz,
  gymdesk_off_by text,
  version integer not null default 0,
  updated_by text,
  updated_at timestamptz not null default now()
);
insert into member_automation_settings (location_id)
select id from locations where id in ('waunakee', 'eastmad', 'verona', 'deforest')
on conflict (location_id) do nothing;

-- One row for each message a student was sent. The unique key is what makes a message go once: once
-- for each student, also when the first day or the day of the belt is corrected later.
-- occurrence is the day it counted from: the first day of the membership, or the day of the belt.
-- track is the program it was about. to_student: the student reads it, not a parent.
create table if not exists member_automation_sends (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members (id) on delete cascade,
  family_id uuid references families (id) on delete cascade,
  location_id text not null references locations (id),
  message_key text not null,
  occurrence date not null,
  channel text not null check (channel in ('email', 'sms')),
  sent_to text not null default '',
  track text,
  to_student boolean not null default false,
  -- sending: claimed. After 15 minutes it is failed with the reason 'unknown', and staff get a task.
  -- It is not tried again, so nobody gets it twice.
  status text not null default 'sending' check (status in ('sending', 'sent', 'failed', 'stopped')),
  reason text,
  answer text check (answer in ('great', 'okay', 'not_great')),
  answer_words text,
  answered_at timestamptz,
  created_at timestamptz not null default now(),
  done_at timestamptz,
  unique (member_id, message_key)
);
create index if not exists member_automation_sends_family_idx on member_automation_sends (family_id, created_at desc);
create index if not exists member_automation_sends_day_idx on member_automation_sends (created_at);

-- For the lead of that school, on Today. Never for one named person.
create table if not exists member_automation_tasks (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members (id) on delete cascade,
  location_id text not null references locations (id),
  kind text not null,
  occurrence date not null,
  title text not null,
  detail text not null default '',
  status text not null default 'open' check (status in ('open', 'done')),
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  closed_by text,
  unique (member_id, kind, occurrence)
);
-- Each task comes once for a student. A reply can come again on another day, and Legacy again at a later belt.
create unique index if not exists member_automation_tasks_once_uidx on member_automation_tasks (member_id, kind) where kind not in ('replied', 'legacy');
create index if not exists member_automation_tasks_open_idx on member_automation_tasks (location_id, created_at) where status = 'open';

-- What staff said: pause this family, this student has gear, not this message, yes to this message.
-- A family that replied is paused the same way.
create table if not exists member_automation_marks (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('pause', 'has_gear', 'skip', 'yes')),
  family_id uuid references families (id) on delete cascade,
  member_id uuid references members (id) on delete cascade,
  message_key text,
  reason text not null default 'staff',
  created_by text,
  created_at timestamptz not null default now(),
  cleared_at timestamptz,
  cleared_by text,
  check ((kind = 'pause') = (member_id is null)),
  check (family_id is not null or member_id is not null)
);
create unique index if not exists member_automation_marks_pause_uidx on member_automation_marks (family_id) where kind = 'pause' and cleared_at is null;
create unique index if not exists member_automation_marks_member_uidx on member_automation_marks (member_id, kind, coalesce(message_key, '')) where member_id is not null and cleared_at is null;

alter table member_automation_settings enable row level security;
alter table member_automation_sends enable row level security;
alter table member_automation_tasks enable row level security;
alter table member_automation_marks enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on member_automation_settings, member_automation_sends, member_automation_tasks, member_automation_marks from anon, authenticated';
  end if;
end $$;
