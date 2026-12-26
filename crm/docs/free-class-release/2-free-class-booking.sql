-- FILE 2. Migration 188_free_class_booking.sql
-- Paste this whole file into the Supabase SQL editor of the production CRM and press Run.
-- All of it is saved, or nothing. Safe to run a second time. It charges nobody and sends nothing.
-- Free class booking. It starts off at every school, and every message is off.
begin;
set local role crm_owner;
-- Give up instead of making the live CRM wait. If it says "lock timeout", run the file again.
set local lock_timeout = '8s';
set local statement_timeout = '120s';
do $guard$
declare n int;
begin
  if not exists (select 1 from schema_migrations where name = '187_intro_credit.sql') then
    raise exception 'STOP. 187_intro_credit.sql is not in yet. Run the files in order.';
  end if;
  -- 188 keeps one place for a child who is twice in one class. A few doubles at most are expected.
  select (select coalesce(sum(c - 1), 0) from (select count(*) as c from bookings where lead_id is not null and status in ('booked', 'waitlist') group by session_id, lead_id having count(*) > 1) x)
       + (select coalesce(sum(c - 1), 0) from (select count(*) as c from attendance where lead_id is not null group by session_id, lead_id having count(*) > 1) x) into n;
  if n > 25 then raise exception 'STOP. % doubles would be cleaned up. Expected 25 at most. Look at them first.', n; end if;
end $guard$;

-- migration:start
-- Families book a free first class on lvlupma.com. A free class is a trial booking on a
-- class with the first-class mark. This adds the mark to class series, the switch per
-- school, the presses of the button, and what the front desk needs to follow up.
-- Additive. Safe to run twice, and safe while the old Worker is live.
-- The title list below is the same as src/first-class-titles.ts. A test compares them.

create temporary table first_class_before as
  select to_regclass('public.first_class_settings') is null as fresh;

alter table class_templates add column if not exists trial_open boolean not null default false;
alter table class_templates add column if not exists trial_program text;
alter table class_sessions add column if not exists trial_program text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'class_templates_trial_program_check') then
    alter table class_templates add constraint class_templates_trial_program_check
      check (trial_program is null or trial_program in ('mini_tigers', 'tigers', 'beginners', 'teens', 'adults', 'fitboxing'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'class_sessions_trial_program_check') then
    alter table class_sessions add constraint class_sessions_trial_program_check
      check (trial_program is null or trial_program in ('mini_tigers', 'tigers', 'beginners', 'teens', 'adults', 'fitboxing'));
  end if;
end $$;

-- One row per LVLUP school. Everything starts off.
create table if not exists first_class_settings (
  location_id text primary key references locations (id),
  booking_on boolean not null default false,
  booking_on_at timestamptz,
  booking_on_by text,
  messages jsonb not null default '{}'::jsonb check (jsonb_typeof(messages) = 'object'),
  gymdesk_checked_at timestamptz,
  gymdesk_checked_by text,
  gymdesk_closed_at timestamptz,
  gymdesk_closed_by text,
  version integer not null default 1,
  updated_by text,
  updated_at timestamptz not null default now()
);
insert into first_class_settings (location_id)
select id from locations where id in ('waunakee', 'eastmad', 'verona', 'deforest')
on conflict (location_id) do nothing;

-- One press of the button. The page makes the key and keeps it until the press succeeds.
create table if not exists first_class_requests (
  id uuid primary key default gen_random_uuid(),
  request_key uuid not null unique,
  location_id text not null references locations (id),
  kind text not null check (kind in ('booked', 'ask', 'unfinished')),
  -- In the order the students were typed.
  lead_ids uuid[] not null default '{}',
  booking_ids uuid[] not null default '{}',
  asked_for text check (asked_for is null or char_length(asked_for) <= 300),
  -- What was typed: the email, the phone, the students and their classes. The same press sent
  -- again is compared with it. "made" is the leads this press added.
  -- "held" is the older leads with a blank email or phone. What was typed for them waits here
  -- until staff say it is theirs.
  typed jsonb,
  -- One line for each time the same press came again with something different: when, which
  -- school and visitor, and the email and phone it had before. They count toward the limits.
  changes jsonb not null default '[]'::jsonb check (jsonb_typeof(changes) = 'array'),
  -- The visitor's address, signed so it cannot be read back. One visitor gets a few spots a day.
  visitor text,
  created_at timestamptz not null default now(),
  handled_at timestamptz,
  handled_by text
);
create index if not exists first_class_requests_open_idx
  on first_class_requests (location_id, created_at) where handled_at is null;

alter table bookings add column if not exists first_class_request_id uuid references first_class_requests (id);
alter table bookings add column if not exists confirmed_at timestamptz;
alter table bookings add column if not exists confirmed_by text;
alter table bookings add column if not exists family_changed_at timestamptz;
alter table bookings add column if not exists moved_from timestamptz;
alter table bookings add column if not exists call_done_at timestamptz;
alter table bookings add column if not exists desk_edited_at timestamptz;
-- How many of the follow-up calls after a first class are done. 9 means no more calls.
alter table bookings add column if not exists calls_done smallint not null default 0;
alter table first_class_requests add column if not exists calls_done smallint not null default 0;
-- Why the desk should call about a booked class nobody has confirmed: a place on the waiting
-- list came free, or GymDesk moved the class to another time or put a canceled one back.
alter table bookings add column if not exists call_reason text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'bookings_call_reason_check') then
    alter table bookings add constraint bookings_call_reason_check check (call_reason is null or call_reason in ('promoted', 'school_moved', 'back_on'));
  end if;
end $$;
create index if not exists first_class_requests_recent_idx on first_class_requests (location_id, created_at desc);
create index if not exists bookings_first_class_request_idx
  on bookings (first_class_request_id) where first_class_request_id is not null;

-- A null text_consent_at means no texts.
alter table leads add column if not exists note text;
alter table leads add column if not exists text_consent_at timestamptz;
alter table leads add column if not exists text_consent_words text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'leads_note_length_check') then
    alter table leads add constraint leads_note_length_check check (note is null or char_length(note) <= 1000);
  end if;
end $$;

-- One child, one place in a class. Older doubles first: a held place stays before a waiting
-- one, then the earliest.
update bookings b set status = 'cancelled'
  from (select id, row_number() over (partition by session_id, lead_id
                                      order by (status = 'booked') desc, created_at, id) as n
          from bookings where lead_id is not null and status in ('booked', 'waitlist')) d
 where d.id = b.id and d.n > 1;
create unique index if not exists bookings_lead_session_live_idx on bookings (session_id, lead_id)
  where lead_id is not null and status in ('booked', 'waitlist');

delete from attendance a
 where a.lead_id is not null
   and exists (select 1 from attendance e where e.session_id = a.session_id and e.lead_id = a.lead_id and e.id < a.id);
create unique index if not exists attendance_lead_session_idx on attendance (session_id, lead_id) where lead_id is not null;

-- The marks, from titles we know. Only the first time this runs, only the four LVLUP
-- schools, and only series and classes from today on. An age somebody set is kept.
create temporary table first_class_titles (title text primary key, program text not null, age_min int not null, age_max int);
-- titles:start
insert into first_class_titles (title, program, age_min, age_max) values
  ('1st class - tigers', 'tigers', 5, 7),
  ('first class - tigers', 'tigers', 5, 7),
  ('first class: tigers (ages 4-7)', 'tigers', 4, 7),
  ('first class: mini-tigers (ages 3-4)', 'mini_tigers', 3, 4),
  ('first class: beginners (ages 8+)', 'beginners', 8, null),
  ('first class - ages 8+', 'beginners', 8, null),
  ('first class - beginners', 'beginners', 8, null),
  ('first class : ages 8 - adult', 'beginners', 8, null),
  ('1st class : ages 8 - adult', 'beginners', 8, null),
  ('1st class : teen/adults (13+)', 'teens', 13, null),
  ('first class - adults (18+)', 'adults', 18, null),
  ('trial class - fitboxing', 'fitboxing', 18, null);
-- titles:end

update class_templates t
   set trial_open = k.title is not null, trial_program = k.program,
       age_min = coalesce(t.age_min, k.age_min),
       age_max = case when t.age_min is null and t.age_max is null then k.age_max else t.age_max end
  from class_templates s
  left join first_class_titles k on k.title = lower(regexp_replace(btrim(s.title), '\s+', ' ', 'g'))
 where s.id = t.id and (select fresh from first_class_before)
   and t.location_id in ('waunakee', 'eastmad', 'verona', 'deforest');

update class_sessions c
   set trial_open = k.title is not null, trial_program = k.program,
       age_min = coalesce(c.age_min, k.age_min),
       age_max = case when c.age_min is null and c.age_max is null then k.age_max else c.age_max end
  from class_sessions s
  left join first_class_titles k on k.title = lower(regexp_replace(btrim(s.title), '\s+', ' ', 'g'))
 where s.id = c.id and (select fresh from first_class_before)
   and c.location_id in ('waunakee', 'eastmad', 'verona', 'deforest')
   and (c.starts_at at time zone 'America/Chicago')::date >= (now() at time zone 'America/Chicago')::date;

drop table first_class_titles;
drop table first_class_before;

alter table first_class_settings enable row level security;
alter table first_class_requests enable row level security;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on first_class_settings, first_class_requests from anon, authenticated';
  end if;
end $$;
-- migration:end

insert into schema_migrations (name) values ('188_free_class_booking.sql') on conflict (name) do nothing;
commit;
select 'File 2 is saved. Go on with file 3.' as result;
