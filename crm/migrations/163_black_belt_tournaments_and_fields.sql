-- Black belt tournaments and tracker fields from the Firebase students/{key}/bb node.
--
-- Numbered 163. Latest file on main before this change is 162.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Do not apply this file to a live database from this pull request.
-- Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd.
--
-- black_belt_progress keeps stripes, rank_start_on, and the degree fields.
-- classes_done, registered, approved, tag, and test_date hold the tracker
-- extras. black_belt_tournaments stores student-logged meets. A remove sets
-- superseded_at. Rows are not deleted.
--
-- Degree targets stay the 17 Dec 2026 rules already stored by migration 150:
-- 36 / 75 / 115 from 2027-01-01, with 36 / 70 / 100 grandfathering for a
-- student who already held the current rank before that date and already had
-- points in it. Midterm points restart on rank_start_on. 3rd to 4th requires
-- Legacy. Red / Black pass mark is 7/10. Degree pass mark is 8/10.

alter table black_belt_progress add column if not exists classes_done integer not null default 0;
alter table black_belt_progress add column if not exists registered boolean not null default false;
alter table black_belt_progress add column if not exists approved boolean not null default false;
alter table black_belt_progress add column if not exists tag text;
alter table black_belt_progress add column if not exists test_date date;

update black_belt_progress
   set classes_done = classes
 where classes is not null
   and classes_done = 0
   and classes > 0;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'black_belt_progress'::regclass
      and conname = 'black_belt_progress_classes_done_chk'
  ) then
    alter table black_belt_progress
      add constraint black_belt_progress_classes_done_chk
      check (classes_done >= 0);
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'black_belt_progress'::regclass
      and conname = 'black_belt_progress_tag_chk'
  ) then
    alter table black_belt_progress
      add constraint black_belt_progress_tag_chk
      check (tag is null or (
        char_length(tag) between 1 and 80
        and tag !~* ('te' || 'l:')
        and tag !~* ('sm' || 's:')
      ));
  end if;
end $$;

alter table black_belt_progress drop constraint if exists black_belt_progress_source_check;
alter table black_belt_progress drop constraint if exists black_belt_progress_source_chk;
do $$
declare r record;
begin
  for r in
    select con.conname
    from pg_constraint con
    where con.conrelid = 'black_belt_progress'::regclass
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%source%'
      and pg_get_constraintdef(con.oid) not ilike '%source_key%'
  loop
    execute format('alter table black_belt_progress drop constraint %I', r.conname);
  end loop;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'black_belt_progress'::regclass
      and conname = 'black_belt_progress_source_chk'
  ) then
    alter table black_belt_progress
      add constraint black_belt_progress_source_chk
      check (source in ('firebase', 'crm', 'staff', 'member'));
  end if;
end $$;

alter table black_belt_midterms drop constraint if exists black_belt_midterms_source_chk;
alter table black_belt_midterms
  add constraint black_belt_midterms_source_chk
  check (source in ('firebase', 'crm', 'staff', 'member'));

create table if not exists black_belt_tournaments (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members (id),
  event_date date not null,
  name text not null,
  division text,
  is_champion boolean not null default false,
  is_in_school boolean not null default false,
  notes text,
  source text not null default 'crm',
  firebase_key text,
  superseded_at timestamptz,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (char_length(name) between 1 and 160),
  check (name !~* ('te' || 'l:') and name !~* ('sm' || 's:')),
  check (division is null or char_length(division) <= 40),
  check (notes is null or (
    char_length(notes) <= 500
    and notes !~* ('te' || 'l:')
    and notes !~* ('sm' || 's:')
  )),
  check (source in ('firebase', 'member', 'staff', 'crm')),
  check (firebase_key is null or (
    char_length(firebase_key) between 1 and 200
    and firebase_key !~* ('te' || 'l:')
    and firebase_key !~* ('sm' || 's:')
  )),
  check (created_by is null or char_length(created_by) <= 180)
);

create unique index if not exists black_belt_tournaments_member_firebase_uidx
  on black_belt_tournaments (member_id, firebase_key)
  where firebase_key is not null;

create index if not exists black_belt_tournaments_member_date_idx
  on black_belt_tournaments (member_id, event_date desc)
  where superseded_at is null;

comment on table black_belt_tournaments is
  'One tournament logged for a black belt student. A remove sets superseded_at. Rows are not deleted.';
comment on column black_belt_progress.classes_done is
  'Red / Black class count from the tracker. Kept in step with classes when staff or the Firebase extras sync writes a count.';
comment on column black_belt_progress.approved is
  'Staff approval for the upcoming black belt test. A family login cannot set this.';
comment on column black_belt_progress.test_date is
  'Upcoming black belt test date. Staff only.';
comment on column black_belt_tournaments.firebase_key is
  'Stable Firebase tournament key for an idempotent import. Unique per member when present.';

alter table black_belt_tournaments enable row level security;
