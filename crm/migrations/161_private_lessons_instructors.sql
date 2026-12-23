-- Private-lesson instructors and the events.instructor_id link.
--
-- Numbered 161. Latest file on main before this change is 160.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Do not deploy from this file.
--
-- Instructors who offer private lessons live in private_lesson_instructors.
-- staff_user_id is nullable so an instructor without a staff login (Chase Moh)
-- still has a row. Private-lesson slots stay on events; they are not a second
-- calendar. Member Events and the Staff Events tab hide those rows.

create table if not exists private_lesson_instructors (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,
  display_name text not null,
  title text,
  bio text,
  photo_url text,
  banner_accent text,
  staff_user_id uuid null references staff_users (id) on delete set null,
  location_ids text[] not null default '{}',
  default_price_cents integer,
  default_duration_min integer not null default 30,
  match_patterns text[] not null default '{}',
  sort_order integer not null default 100,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table private_lesson_instructors add column if not exists slug text;
alter table private_lesson_instructors add column if not exists display_name text;
alter table private_lesson_instructors add column if not exists title text;
alter table private_lesson_instructors add column if not exists bio text;
alter table private_lesson_instructors add column if not exists photo_url text;
alter table private_lesson_instructors add column if not exists banner_accent text;
alter table private_lesson_instructors add column if not exists staff_user_id uuid;
alter table private_lesson_instructors add column if not exists location_ids text[] not null default '{}';
alter table private_lesson_instructors add column if not exists default_price_cents integer;
alter table private_lesson_instructors add column if not exists default_duration_min integer not null default 30;
alter table private_lesson_instructors add column if not exists match_patterns text[] not null default '{}';
alter table private_lesson_instructors add column if not exists sort_order integer not null default 100;
alter table private_lesson_instructors add column if not exists active boolean not null default true;
alter table private_lesson_instructors add column if not exists created_at timestamptz not null default now();
alter table private_lesson_instructors add column if not exists updated_at timestamptz not null default now();

alter table private_lesson_instructors drop constraint if exists private_lesson_instructors_photo_url_chk;
alter table private_lesson_instructors add constraint private_lesson_instructors_photo_url_chk
  check (
    photo_url is null
    or (
      char_length(photo_url) <= 500
      and (photo_url ~* '^https?://' or photo_url like '/images/%')
    )
  );

alter table private_lesson_instructors drop constraint if exists private_lesson_instructors_price_chk;
alter table private_lesson_instructors add constraint private_lesson_instructors_price_chk
  check (default_price_cents is null or default_price_cents >= 0);

alter table private_lesson_instructors drop constraint if exists private_lesson_instructors_duration_chk;
alter table private_lesson_instructors add constraint private_lesson_instructors_duration_chk
  check (default_duration_min > 0);

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'private_lesson_instructors_staff_user_id_fkey'
  ) then
    alter table private_lesson_instructors
      add constraint private_lesson_instructors_staff_user_id_fkey
      foreign key (staff_user_id) references staff_users (id) on delete set null;
  end if;
end $$;

create unique index if not exists private_lesson_instructors_slug_uidx
  on private_lesson_instructors (slug);

create index if not exists private_lesson_instructors_sort_idx
  on private_lesson_instructors (sort_order, display_name);

comment on table private_lesson_instructors is
  'Instructors who offer private lessons. staff_user_id is null when the instructor has no staff login.';
comment on column private_lesson_instructors.photo_url is
  'Optional photo. An http(s) URL or a /images/... path, at most 500 characters.';
comment on column private_lesson_instructors.staff_user_id is
  'Optional staff login. Null for instructors such as Chase Moh who do not sign in.';
comment on column private_lesson_instructors.match_patterns is
  'Case-insensitive name fragments used to attach existing private-lesson event rows.';

alter table events add column if not exists instructor_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'events_instructor_id_fkey'
  ) then
    alter table events
      add constraint events_instructor_id_fkey
      foreign key (instructor_id) references private_lesson_instructors (id) on delete set null;
  end if;
end $$;

create index if not exists events_instructor_id_idx on events (instructor_id);

comment on column events.instructor_id is
  'Private-lesson instructor for this slot. Null on camps, tests, parties, and other events.';

insert into private_lesson_instructors (
  slug, display_name, location_ids, default_price_cents, default_duration_min,
  match_patterns, sort_order, staff_user_id, active
) values
  ('maya-moh', 'Maya Moh', '{waunakee}', 3000, 30, '{maya moh}', 10, null, true),
  ('chase-moh', 'Chase Moh', '{waunakee}', 2000, 30, '{chase moh}', 20, null, true),
  ('carsten-cable', 'Carsten Cable', '{waunakee}', 2500, 30, '{"mr. cable","mr cable"}', 30, null, true),
  ('tarik-murrell', 'Tarik Murrell', '{waunakee}', 10000, 60, '{"mr. murrell","mr murrell"}', 40, null, true),
  ('ash-mouille', 'Ash Mouille', '{waunakee,eastmad}', 3500, 30, '{"ms. mouille","ms mouille"}', 50, null, true),
  ('griffin-phelps', 'Griffin Phelps', '{waunakee}', 3500, 30, '{"mr phelps","mr. phelps"}', 60, null, true)
on conflict (slug) do nothing;

update events e
   set instructor_id = i.id
  from private_lesson_instructors i
 where e.instructor_id is null
   and e.name ilike '%private lesson%'
   and exists (
     select 1
       from unnest(i.match_patterns) as pattern
      where length(trim(pattern)) > 0
        and e.name ilike '%' || pattern || '%'
   );

alter table private_lesson_instructors enable row level security;
alter table events enable row level security;
