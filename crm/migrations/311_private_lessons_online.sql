-- 311: private lessons that instructors run themselves and families book and pay for in the app.
-- One switch, off: crm_feature_flags.private_lessons_online.
--
-- While the switch is off nothing reads what this file adds. A paid private lesson still says
-- "Call the school", every lesson time still shows to families, and no instructor can add a time.
-- The Worker that is live today does not know the switch or the tables and runs with them.
--
-- Additive. No row of events, event_registrations or private_lesson_instructors is changed or
-- removed, and nothing is charged or sent. Lesson times that clash with a class stay in the table;
-- with the switch on they are only hidden from families and cannot be booked.
--
-- Apply by hand, to the TEST database first. Do not run npm run migrate against production.
-- Undo: migrations/undo/311_private_lessons_online.sql.
--
-- The list of switch names only grows: every name it allows now and every name stored stays allowed.
do $$
declare
  keys text[];
  def text;
begin
  select coalesce(array_agg(distinct key), '{}') into keys from crm_feature_flags;
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  keys := keys || array(select (regexp_matches(coalesce(def, ''), '''([a-z0-9_]+)''', 'g'))[1])
    || array['profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign', 'bot_access', 'html_newsletter',
             'participant_email', 'session_copy', 'party_concierge', 'first_class_followups', 'private_lessons_online'];
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('private_lessons_online', false, 'Instructors add their own private lesson times and families book and pay in the app. Off until the owner turns it on.')
on conflict (key) do nothing;

-- The owner's rule for a family that cancels. One row.
create table if not exists private_lesson_settings (
  id boolean primary key default true check (id),
  -- A family that cancels this many hours or more before the lesson gets a full refund.
  refund_hours integer not null default 12 check (refund_hours between 0 and 720),
  -- A late cancel may move the lesson once, to a time at most this many days after the lesson.
  move_days integer not null default 60 check (move_days between 1 and 365),
  updated_by text,
  updated_at timestamptz not null default now()
);
insert into private_lesson_settings (id) values (true) on conflict (id) do nothing;

-- The picture an instructor uploaded. Families see it beside the instructor's name, so it is not private.
-- It is stored after the camera's notes (the place it was taken) are removed. One per instructor.
create table if not exists private_lesson_photos (
  instructor_id uuid primary key references private_lesson_instructors (id) on delete cascade,
  content_type text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp')),
  bytes bytea not null,
  byte_size integer not null check (byte_size between 1 and 2097152),
  width integer,
  height integer,
  version integer not null default 1,
  updated_by text not null default '',
  updated_at timestamptz not null default now()
);

-- Every time a family moved a lesson. A late cancel may move once; a lesson the school canceled may move again.
create table if not exists private_lesson_moves (
  id uuid primary key default gen_random_uuid(),
  registration_id uuid not null references event_registrations (id) on delete cascade,
  from_event_id uuid not null references events (id),
  to_event_id uuid not null references events (id),
  -- late: inside the no-refund hours. early: before them. school: the school canceled the lesson.
  reason text not null check (reason in ('late', 'early', 'school')),
  moved_by text not null default '',
  moved_at timestamptz not null default now()
);
create index if not exists private_lesson_moves_registration_idx on private_lesson_moves (registration_id);

-- One instructor, one day: the lesson times are looked up this way every time one is added or booked.
create index if not exists events_instructor_day_idx on events (instructor_id, starts_on) where instructor_id is not null;

-- Who the instructor is on the staff schedule (ceo/timeclock/staff/{id} in the Realtime Database), when a
-- manager picked it. Empty: the clock record of the instructor's staff login, or the one with the same email.
alter table private_lesson_instructors add column if not exists clock_staff_id text
  check (clock_staff_id is null or clock_staff_id ~ '^[A-Za-z0-9_-]{1,80}$');

-- The last time the staff schedule was read: approved time off, and who is on the clock (id, name, email,
-- home school). A copy for when it cannot be read. Time off is entered on the staff schedule only; nothing
-- writes it here by hand and nothing here is written back. One row.
create table if not exists private_lesson_schedule_copy (
  id boolean primary key default true check (id),
  time_off jsonb not null default '[]'::jsonb,
  staff jsonb not null default '[]'::jsonb,
  read_at timestamptz,
  failed_at timestamptz,
  -- The last try, read or not. A read that fails is not tried again on every page.
  tried_at timestamptz
);
insert into private_lesson_schedule_copy (id) values (true) on conflict (id) do nothing;

alter table private_lesson_settings enable row level security;
alter table private_lesson_schedule_copy enable row level security;
alter table private_lesson_photos enable row level security;
alter table private_lesson_moves enable row level security;

-- Supabase grants public tables to these two roles by default.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on private_lesson_settings, private_lesson_photos, private_lesson_moves, private_lesson_schedule_copy from anon, authenticated';
  end if;
end $$;
