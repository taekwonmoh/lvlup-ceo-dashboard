-- 310: batch belt-test promotions and stored results for a later ATA export.
--
-- Staff open Promote testers on a testing event, fix exceptions, and confirm
-- once. Each tester keeps current rank, new rank, test type, outcome, test
-- date, and school. Rank changes still go through member_rank_events.
-- awarded_by and testing_event_id on that history record who confirmed and
-- which testing event it was.
--
-- Additive. Does not charge, does not send, and does not remove rows.
-- Apply to the TEST CRM database only when reviewing this change.
-- Do not apply it to production. Do not run npm run migrate against production.
-- Undo: migrations/undo/310_testing_promotions.sql.

alter table member_rank_events add column if not exists awarded_by text;
alter table member_rank_events add column if not exists testing_event_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'member_rank_events_testing_event_fk'
  ) then
    alter table member_rank_events
      add constraint member_rank_events_testing_event_fk
      foreign key (testing_event_id) references testing_events (id);
  end if;
end $$;

create index if not exists member_rank_events_testing_event_idx
  on member_rank_events (testing_event_id)
  where testing_event_id is not null;

create table if not exists testing_promotion_batches (
  id uuid primary key default gen_random_uuid(),
  testing_event_id uuid not null references testing_events (id),
  location_id text not null references locations (id),
  test_on date not null,
  status text not null default 'confirmed',
  tiger_session boolean not null default false,
  confirmed_by text not null,
  confirmed_at timestamptz not null default now(),
  undone_by text,
  undone_at timestamptz,
  check (status in ('confirmed', 'undone')),
  check (char_length(confirmed_by) between 3 and 180),
  check (confirmed_by !~* ('te' || 'l:') and confirmed_by !~* ('sm' || 's:')),
  check (undone_by is null or (
    char_length(undone_by) between 3 and 180
    and undone_by !~* ('te' || 'l:')
    and undone_by !~* ('sm' || 's:')
  ))
);

create unique index if not exists testing_promotion_batches_open_uidx
  on testing_promotion_batches (testing_event_id)
  where status = 'confirmed';

create index if not exists testing_promotion_batches_event_idx
  on testing_promotion_batches (testing_event_id, confirmed_at desc);

create table if not exists testing_promotion_drafts (
  testing_event_id uuid not null references testing_events (id),
  member_id uuid not null references members (id),
  outcome text not null default 'pass',
  test_type text not null default 'color',
  new_rank_id text,
  updated_by text,
  updated_at timestamptz not null default now(),
  primary key (testing_event_id, member_id),
  check (outcome in ('pass', 'midterm', 'no_show', 'not_passed')),
  check (test_type in ('color', 'midterm', 'degree', 'tiger_to_tkd', 'double', 'manual')),
  check (new_rank_id is null or char_length(new_rank_id) between 3 and 80),
  check (updated_by is null or (
    char_length(updated_by) between 3 and 180
    and updated_by !~* ('te' || 'l:')
    and updated_by !~* ('sm' || 's:')
  ))
);

create table if not exists testing_promotion_results (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references testing_promotion_batches (id),
  testing_event_id uuid not null references testing_events (id),
  member_id uuid not null references members (id),
  registration_id uuid references testing_registrations (id),
  location_id text not null references locations (id),
  test_on date not null,
  current_rank_id text,
  current_rank_name text,
  new_rank_id text,
  new_rank_name text,
  test_type text not null,
  outcome text not null,
  promoted boolean not null default false,
  source_ref text,
  promoted_by text not null,
  promoted_at timestamptz not null default now(),
  unique (batch_id, member_id),
  check (test_type in ('color', 'midterm', 'degree', 'tiger_to_tkd', 'double', 'manual')),
  check (outcome in ('pass', 'midterm', 'no_show', 'not_passed')),
  check (char_length(promoted_by) between 3 and 180),
  check (promoted_by !~* ('te' || 'l:') and promoted_by !~* ('sm' || 's:'))
);

create index if not exists testing_promotion_results_event_idx
  on testing_promotion_results (testing_event_id, test_on);

create index if not exists testing_promotion_results_export_idx
  on testing_promotion_results (location_id, test_on, outcome);

comment on table testing_promotion_batches is
  'One confirmed Promote testers run for a testing event. A second confirm returns this batch. Undo marks it undone so a later confirm can run.';
comment on table testing_promotion_results is
  'Per-tester result for a later ATA test-submission export: current rank, new rank, test type, pass/midterm/no-show/not passed, test date, and school.';
comment on table testing_promotion_drafts is
  'Staff exceptions on the Promote testers review screen, saved before confirm.';
comment on column member_rank_events.awarded_by is
  'Staff email that recorded this rank award, when the CRM wrote it.';
comment on column member_rank_events.testing_event_id is
  'Testing event that awarded this belt, when the award came from belt testing.';

alter table testing_promotion_batches enable row level security;
alter table testing_promotion_drafts enable row level security;
alter table testing_promotion_results enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on table testing_promotion_batches, testing_promotion_drafts, testing_promotion_results from anon, authenticated';
  end if;
end $$;
