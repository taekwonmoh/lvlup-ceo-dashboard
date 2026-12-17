-- Multi-judge belt testing score sheet.
--
-- Numbered 149. 146 and 148 are on main. 147 is reserved by an open pull
-- request. Additive. Does not charge, does not send, and does not remove
-- rows. Apply to the TEST CRM database only when reviewing this change.
-- Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd.
--
-- Judges tap scores and recognition picks per registration. A head judge
-- writes one official rubric score. That score upserts black_belt_midterms
-- with source 'crm'. A later Firebase midterm refresh supersedes only
-- source 'firebase' rows, so a CRM testing score stays active.

create table if not exists testing_judge_marks (
  id uuid primary key default gen_random_uuid(),
  testing_event_id uuid not null references testing_events (id),
  testing_registration_id uuid not null references testing_registrations (id),
  judge_key text not null,
  form smallint,
  weapons smallint,
  spar smallint,
  top_form boolean not null default false,
  top_weapons boolean not null default false,
  top_sparring boolean not null default false,
  top_attitude boolean not null default false,
  note text,
  updated_at timestamptz not null default now(),
  unique (testing_registration_id, judge_key),
  check (char_length(judge_key) between 3 and 180),
  check (position('@' in judge_key) > 1),
  check (judge_key !~* ('te' || 'l:') and judge_key !~* ('sm' || 's:')),
  check (form is null or form between 0 and 4),
  check (weapons is null or weapons between 0 and 2),
  check (spar is null or spar between 0 and 4),
  check (note is null or (
    char_length(note) <= 280
    and note !~* ('te' || 'l:')
    and note !~* ('sm' || 's:')
  ))
);

create index if not exists testing_judge_marks_event_idx
  on testing_judge_marks (testing_event_id);

create table if not exists testing_official_scores (
  testing_registration_id uuid primary key references testing_registrations (id),
  testing_event_id uuid not null references testing_events (id),
  form smallint not null,
  weapons smallint not null,
  spar smallint not null,
  total smallint not null,
  mode text not null,
  finalized_by text not null,
  finalized_at timestamptz not null default now(),
  midterm_id uuid,
  check (form between 0 and 4),
  check (weapons between 0 and 2),
  check (spar between 0 and 4),
  check (total = form + weapons + spar),
  check (total between 0 and 10),
  check (mode in ('average', 'override')),
  check (char_length(finalized_by) between 3 and 180),
  check (finalized_by !~* ('te' || 'l:') and finalized_by !~* ('sm' || 's:'))
);

create index if not exists testing_official_scores_event_idx
  on testing_official_scores (testing_event_id);

create table if not exists testing_award_winners (
  id uuid primary key default gen_random_uuid(),
  testing_event_id uuid not null references testing_events (id),
  award text not null,
  rank_group text not null default '',
  testing_registration_id uuid not null references testing_registrations (id),
  finalized_by text not null,
  finalized_at timestamptz not null default now(),
  unique (testing_event_id, award, rank_group, testing_registration_id),
  check (award in ('form', 'weapons', 'sparring', 'attitude')),
  check (char_length(rank_group) <= 80),
  check (rank_group !~* ('te' || 'l:') and rank_group !~* ('sm' || 's:')),
  check (char_length(finalized_by) between 3 and 180),
  check (finalized_by !~* ('te' || 'l:') and finalized_by !~* ('sm' || 's:'))
);

create index if not exists testing_award_winners_event_idx
  on testing_award_winners (testing_event_id, award, rank_group);

alter table black_belt_midterms add column if not exists source text not null default 'firebase';
alter table black_belt_midterms drop constraint if exists black_belt_midterms_source_chk;
alter table black_belt_midterms add constraint black_belt_midterms_source_chk
  check (source in ('firebase', 'crm'));

alter table black_belt_midterms add column if not exists testing_registration_id uuid;
alter table black_belt_midterms add column if not exists testing_event_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'black_belt_midterms_testing_registration_fk'
  ) then
    alter table black_belt_midterms
      add constraint black_belt_midterms_testing_registration_fk
      foreign key (testing_registration_id) references testing_registrations (id);
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'black_belt_midterms_testing_event_fk'
  ) then
    alter table black_belt_midterms
      add constraint black_belt_midterms_testing_event_fk
      foreign key (testing_event_id) references testing_events (id);
  end if;
end $$;

create unique index if not exists black_belt_midterms_testing_reg_uidx
  on black_belt_midterms (testing_registration_id)
  where testing_registration_id is not null;

comment on table testing_judge_marks is
  'One judge tap-sheet for one testing registration. Upserted by registration and judge. Scores are the black-belt rubric. Recognition flags are the four Top awards.';
comment on table testing_official_scores is
  'Head-judge final rubric for one registration. mode average or override. midterm_id points at the CRM midterm row.';
comment on table testing_award_winners is
  'Final Top award picks for one event. rank_group empty means the full session. More than one row is a tie.';
comment on column black_belt_midterms.source is
  'firebase for a tracker import. crm for a score written from belt testing. Refresh supersedes firebase rows only.';
comment on column black_belt_midterms.testing_registration_id is
  'Testing registration this CRM midterm was saved from. One row per registration.';

alter table testing_judge_marks enable row level security;
alter table testing_official_scores enable row level security;
alter table testing_award_winners enable row level security;
