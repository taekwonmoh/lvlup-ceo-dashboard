-- Rank-advancement and tournament flags on events, plus the idempotent
-- application log those flags would write when the apply flag is on.
--
-- Do not apply to Supabase project xxyndswrierztzdbjvrd or any other live database.
-- Do not deploy.
-- Performs no deletion. Additive only.
-- Does not enable charging, deletion, delivery, QBO, or webhooks.
-- RANK_EVENT_APPLY_ENABLED defaults off. While it is off, no route inserts here.
--
-- rank_advancement: students who were checked in move one rank and their
-- promotion-attendance counter starts over. Historical check-in rows stay.
-- tournament: a checked-in black belt gets one tournament credit. It does not
-- change a rank and does not reset attendance. The two flags are independent.
--
-- Numbered 077. 076_membership_lifecycle.sql is the previous migration.

alter table events add column if not exists rank_advancement boolean not null default false;
alter table events add column if not exists tournament boolean not null default false;

comment on column events.rank_advancement is
  'When true, checked-in students advance one catalog rank and promotion attendance restarts on the event date. Registered-only students are unchanged.';
comment on column events.tournament is
  'When true, a checked-in black belt records one tournament credit. It does not rank anyone up and does not reset attendance.';

create table if not exists rank_event_applications (
  event_id uuid not null references events (id),
  member_id uuid not null references members (id),
  kind text not null check (kind in ('rank_advancement', 'tournament')),
  from_canonical_id text,
  to_canonical_id text,
  progress_since date,
  attended_on date,
  counted boolean not null default false,
  note text,
  created_at timestamptz not null default now(),
  primary key (event_id, member_id, kind)
);

comment on table rank_event_applications is
  'One row per student per event per kind. A second apply is a no-op. Promotion attendance is a date anchor (progress_since), not a deleted check-in history.';
