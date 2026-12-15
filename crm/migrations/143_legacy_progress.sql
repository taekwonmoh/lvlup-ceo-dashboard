-- Legacy tracker progress from the members-site portal.
--
-- Numbered 143. Additive. Does not charge, does not send, and does not
-- remove rows. Apply to the TEST CRM database only when reviewing this
-- change. Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd.
--
-- The portal stores each trainee at legacy/students/{key}: a level 1–9,
-- an older collarLevel 0–3, and levelDates. This table keeps that snapshot.
-- legacy_link_review holds nodes that were not linked.

create table if not exists legacy_progress (
  source_key text primary key,
  member_id uuid not null unique references members (id),
  level integer,
  collar_key text,
  level_dates jsonb not null default '{}'::jsonb,
  belt_label text,
  joined_on date,
  source text not null default 'firebase',
  synced_at timestamptz not null default now(),
  check (level is null or level between 1 and 9),
  check (collar_key is null or collar_key in ('red', 'rb', 'brb', 'black')),
  check (char_length(source_key) between 1 and 200),
  check (source_key !~* ('te' || 'l:') and source_key !~* ('sm' || 's:')),
  check (belt_label is null or (
    char_length(belt_label) <= 40
    and belt_label !~* ('te' || 'l:')
    and belt_label !~* ('sm' || 's:')
  )),
  check (source = 'firebase')
);

create table if not exists legacy_link_review (
  source_key text primary key,
  reason text not null,
  location_id text,
  candidate_count integer not null default 0,
  cleared_at timestamptz,
  updated_at timestamptz not null default now(),
  check (reason in ('unmatched', 'ambiguous', 'no_name')),
  check (char_length(source_key) between 1 and 200),
  check (source_key !~* ('te' || 'l:') and source_key !~* ('sm' || 's:')),
  check (location_id is null or char_length(location_id) <= 40),
  check (candidate_count >= 0)
);

comment on table legacy_progress is
  'One Legacy portal trainee linked to a member. Upserted by source_key. Staff read. No public access.';
comment on table legacy_link_review is
  'Legacy portal nodes that were not linked to a member. Never auto-linked.';

alter table legacy_progress enable row level security;
alter table legacy_link_review enable row level security;
