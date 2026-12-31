-- 313: instructors set up their private lessons before families book them in the app.
-- One switch, off: crm_feature_flags.private_lesson_setup.
--
-- On, with private_lessons_online still off: the My lessons page works for staff (picture, bio, rate,
-- schools, adding and taking off lesson times, and every check). Families see what they saw before:
--   - a lesson time added on My lessons is not shown to families and cannot be booked by them,
--   - an instructor's picture, bio, rate and schools are shown to families as they were before the
--     first change made on My lessons (private_lesson_family_view keeps that).
-- When private_lessons_online is turned on, families see the times and the new profile.
-- private_lessons_online on means setup is on too, whatever this switch says.
--
-- While both switches are off nothing reads what this file adds. The Worker that is live today does
-- not know the switch or the tables and runs with them.
--
-- Additive. No row of events or private_lesson_instructors is changed or removed, and nothing is
-- charged or sent. Apply by hand, to the TEST database first. Do not run npm run migrate against production.
-- Undo: migrations/undo/313_private_lesson_setup.sql.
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
             'participant_email', 'session_copy', 'party_concierge', 'first_class_followups', 'private_lessons_online', 'private_lesson_setup'];
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('private_lesson_setup', false, 'Instructors set up their private lessons on My lessons. Families see no change until private_lessons_online is on. Off until the owner turns it on.')
on conflict (key) do nothing;

-- The lesson times that were added on My lessons. While private_lessons_online is off, families do not
-- see these and cannot book them. A time that came from GymDesk or from the Private Lessons page is not here.
create table if not exists private_lesson_desk_times (
  event_id uuid primary key references events (id) on delete cascade,
  added_by text not null default '',
  added_at timestamptz not null default now()
);

-- What families saw of an instructor before the first change on My lessons. Written once for each
-- instructor, and only while private_lessons_online is off. Read only while it is off.
create table if not exists private_lesson_family_view (
  instructor_id uuid primary key references private_lesson_instructors (id) on delete cascade,
  title text,
  bio text,
  photo_url text,
  location_ids text[] not null default '{}',
  default_price_cents integer,
  default_duration_min integer not null default 30,
  kept_at timestamptz not null default now()
);

alter table private_lesson_desk_times enable row level security;
alter table private_lesson_family_view enable row level security;

-- Supabase grants public tables to these two roles by default.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on private_lesson_desk_times, private_lesson_family_view from anon, authenticated';
  end if;
end $$;
