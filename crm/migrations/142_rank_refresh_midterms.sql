-- Rank refresh source tag and black belt midterm scores.
--
-- Numbered 142. Additive. Does not charge, does not send, and does not
-- remove rows. Apply to the TEST CRM database only when reviewing this
-- change. Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd.
--
-- member_rank_events.source gains gymdesk_refresh so the rank apply can
-- insert a tagged batch. Existing gymdesk_import, staff, and testing rows
-- stay valid. black_belt_progress and black_belt_midterms hold the Firebase
-- tracker snapshot. black_belt_link_review holds nodes that were not linked.

do $$
declare r record;
begin
  for r in
    select con.conname
    from pg_constraint con
    where con.conrelid = 'member_rank_events'::regclass
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%source%'
  loop
    execute format('alter table member_rank_events drop constraint %I', r.conname);
  end loop;
end $$;

alter table member_rank_events
  add constraint member_rank_events_source_check
  check (source in ('gymdesk_import', 'staff', 'testing', 'gymdesk_refresh'));

create table if not exists black_belt_progress (
  source_key text primary key,
  member_id uuid not null unique references members (id),
  bb_rank text not null,
  canonical_rank_id text,
  rank_start_on date,
  classes integer,
  stripes jsonb not null default '{}'::jsonb,
  tour_b integer,
  tour_c integer,
  tour_aa integer,
  registered boolean not null default false,
  tournament boolean not null default false,
  archived boolean not null default false,
  source text not null default 'firebase',
  synced_at timestamptz not null default now(),
  check (bb_rank in ('red-black', '1st', '2nd', '3rd', '4d')),
  check (canonical_rank_id is null or canonical_rank_id ~ '^songahm\.(red_black|bb[1-4])$'),
  check (char_length(source_key) between 1 and 200),
  check (source_key !~* ('te' || 'l:') and source_key !~* ('sm' || 's:')),
  check (classes is null or classes >= 0),
  check (tour_b is null or tour_b >= 0),
  check (tour_c is null or tour_c >= 0),
  check (tour_aa is null or tour_aa >= 0),
  check (source = 'firebase')
);

create table if not exists black_belt_midterms (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members (id),
  midterm_on date not null,
  form integer,
  weapons integer,
  spar integer,
  total integer not null,
  note text,
  source_key text not null,
  entry_hash text not null unique,
  superseded_at timestamptz,
  synced_at timestamptz not null default now(),
  check (form is null or form between 0 and 4),
  check (weapons is null or weapons between 0 and 2),
  check (spar is null or spar between 0 and 4),
  check (total between 0 and 10),
  check (char_length(source_key) between 1 and 200),
  check (source_key !~* ('te' || 'l:') and source_key !~* ('sm' || 's:')),
  check (entry_hash ~ '^[a-f0-9]{64}$'),
  check (note is null or (
    char_length(note) <= 500
    and note !~* ('te' || 'l:')
    and note !~* ('sm' || 's:')
  ))
);

create index if not exists black_belt_midterms_member_idx
  on black_belt_midterms (member_id, midterm_on);

create table if not exists black_belt_link_review (
  source_key text primary key,
  reason text not null,
  location_id text,
  candidate_count integer not null default 0,
  cleared_at timestamptz,
  updated_at timestamptz not null default now(),
  check (reason in ('unmatched', 'ambiguous', 'no_school', 'no_name', 'unknown_rank')),
  check (char_length(source_key) between 1 and 200),
  check (source_key !~* ('te' || 'l:') and source_key !~* ('sm' || 's:')),
  check (location_id is null or char_length(location_id) <= 40),
  check (candidate_count >= 0)
);

comment on table black_belt_progress is
  'Current black belt tracker row for one member. Upserted by source_key. Staff read. No public access.';
comment on table black_belt_midterms is
  'One midterm score. entry_hash is the idempotency key. An edited or removed Firebase entry sets superseded_at. Rows are not removed.';
comment on table black_belt_link_review is
  'Firebase black belt nodes that were not linked to a member. Never auto-linked.';

alter table black_belt_progress enable row level security;
alter table black_belt_midterms enable row level security;
alter table black_belt_link_review enable row level security;
