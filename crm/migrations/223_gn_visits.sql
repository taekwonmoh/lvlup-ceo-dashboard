-- Go Ninja children checked in and picked up: when, by whom, and which login saved it.
--
-- Numbered 223. It follows 222_gn_kids_and_spots.sql.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows, and adds none.
-- Safe to apply before the new Worker.

-- One child, one day, one program. A mistake is undone by closing the line and, for a pick up,
-- writing a new one with the same arrival. No line is changed back or deleted.
create table if not exists gn_visits (
  id uuid primary key default gen_random_uuid(),
  kid_id uuid not null references gn_kids (id),
  location_id text not null references locations (id) check (location_id in ('goninjaW', 'goninjaV')),
  on_day date not null,
  program text not null check (program in ('after_school', 'session')),
  session_id uuid references gn_sessions (id),
  arrived_at timestamptz not null default now(),
  arrived_by text not null,
  left_at timestamptz,
  picked_up_by text,
  picked_up_how text check (picked_up_how in ('parent', 'pickup', 'parent_said_yes')),
  released_by text,
  undone_at timestamptz,
  undone_by text,
  undone_what text check (undone_what in ('here', 'left')),
  copied_from uuid references gn_visits (id),
  constraint gn_visits_program_chk check ((program = 'session') = (session_id is not null)),
  constraint gn_visits_left_chk check (
    (left_at is null) = (picked_up_by is null) and (left_at is null) = (released_by is null) and (left_at is null) = (picked_up_how is null)),
  constraint gn_visits_undone_chk check ((undone_at is null) = (undone_by is null) and (undone_at is null) = (undone_what is null))
);

create unique index if not exists gn_visits_one_uidx
  on gn_visits (kid_id, on_day, program, coalesce(session_id, '00000000-0000-0000-0000-000000000000'::uuid)) where undone_at is null;
create index if not exists gn_visits_day_idx on gn_visits (location_id, on_day);

comment on table gn_visits is
  'A Go Ninja child was here, and who picked them up. arrived_by, released_by, and undone_by are the email of the login. picked_up_by is the name of the person who took the child home.';
comment on column gn_visits.picked_up_how is
  'parent: a parent on file. pickup: on the pickup list. parent_said_yes: not on the list, and staff called the parent first.';

alter table gn_visits enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on gn_visits from anon, authenticated';
  end if;
end $$;
