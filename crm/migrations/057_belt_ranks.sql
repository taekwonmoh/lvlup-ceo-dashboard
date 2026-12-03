-- Member rank & belt system (member-portal belt progression + self-service rank
-- correction).
--
-- The persistence behind the "Update My Rank" mock and the member-portal belt
-- progression. A rank is a RECORD, never a money movement: nothing in this feature
-- charges a card, calls the Authorize.net gateway, writes a membership, or
-- reconciles billing. It records where a member is on their belt ladder and the
-- requests to change that.
--
-- Three belt systems (the catalog the member app renders from), mirrored from the
-- RUNTIME AUTHORITY in src/rank.ts (keep the two in sync):
--   * taekwondo (ATA Songahm): White / Orange / Yellow solid, then Camo→Red each
--     with a Recommended (solid) and a Decided (black-stripe) level, then Red/Black,
--     then 1st–9th Degree Black (1st–4th gold STRIPES 1..4, 5th–9th gold STARS 1..5).
--   * tigers: one belt per rank with an animal MASCOT + a patterned (Korean) name,
--     colors White→Red across nine ranks.
--   * mini_tigers: a white belt earning a row of STARS, by star color Orange→Red.
--
-- FOUR additive changes, all idempotent. No shipped table is altered destructively
-- and the coarse `ranks` catalog from migration 001 (a GymDesk-import ladder keyed
-- by sort_order) is LEFT UNTOUCHED. `belt_ranks` is a SIBLING, member-facing,
-- testing-grade catalog keyed by a stable (belt_system, rank_key) with the Rec/Dec
-- sub-levels and the visual descriptors the member app needs — the shipped `ranks`
-- seed does not carry those and tightening it in place would drift against the
-- lvlupma.com rank aliases. The member STATE tables store those stable text keys
-- (not row UUIDs), so src/rank.ts stays the source of truth.
--
--   * rank_programs.testing_cycle_weeks — per-program testing cycle (weeks), used to
--     project the next test date. Added as a nullable column + seeded for the three
--     ranked member programs (songahm 9, tiger 8, mini_tiger 6) only where NULL, so
--     a re-run and any later hand override are preserved.
--   * belt_ranks — the member-facing ordered belt catalog with visual descriptors
--     (band color, recommended/decided flags, red/black flag, degree, stripe count,
--     star count + color, tiger mascot/pattern). Seeded to mirror src/rank.ts.
--   * member_belt_status — one row per member: the VERIFIED current rank (what an
--     instructor has confirmed), an optional member SELF-REPORTED rank (pending an
--     instructor's confirmation — ordering/projection may use it, but it is NOT the
--     verified rank), and stripes earned this cycle. 1:1 with members.
--   * rank_change_requests — a log of rank-change requests: member, system, from/to
--     rank keys, source (member_self_report | staff), status (pending | confirmed |
--     denied), signed delta (ranks moved), the actor, and decision metadata. A
--     member self-report lands pending; the verified rank moves ONLY when staff
--     confirm.
--
-- Scoping (enforced in src/rank.ts, not in the DB): a member may read/correct only
-- their OWN record and only within ±2 ranks; staff (the instructor) confirm/deny and
-- may submit without the ±2 limit; a guardian may read their family. These tables
-- are written by the normal API pool like the other record-only features, so no
-- row-level security block is added here.
--
-- Gate: the WRITE endpoints are gated behind RANK_SELF_SERVICE_ENABLED (default
-- '0'); with it off they refuse and nothing is written. Reads stay available.
-- This migration seeds a catalog and creates empty state tables — it enables no
-- live behavior on its own.
--
-- Canonical location ids only (waunakee, eastmad, verona, deforest, goninjaW,
-- goninjaV) are used by the members it references; no location is stored here.
--
-- Supabase mirror: mirrored by filename in the lvlupma.com deploy (the repo stopped
-- committing per-migration supabase copies after 027; this header is the record).
--
-- DO NOT APPLY THIS TO THE LIVE DATABASE. DO NOT DEPLOY. This does not enable
-- charging, QBO sync, message delivery, or webhooks, and flips no live flag.

-- ---------------------------------------------------------------------------
-- 1. Per-program testing cycle (weeks)
-- ---------------------------------------------------------------------------
alter table rank_programs add column if not exists testing_cycle_weeks integer;

update rank_programs set testing_cycle_weeks = 9 where code = 'songahm' and testing_cycle_weeks is null;
update rank_programs set testing_cycle_weeks = 8 where code = 'tiger' and testing_cycle_weeks is null;
update rank_programs set testing_cycle_weeks = 6 where code = 'mini_tiger' and testing_cycle_weeks is null;

-- ---------------------------------------------------------------------------
-- 2. The member-facing belt catalog (mirror of src/rank.ts)
-- ---------------------------------------------------------------------------
create table if not exists belt_ranks (
  id uuid primary key default gen_random_uuid(),
  belt_system text not null check (belt_system in ('taekwondo', 'tigers', 'mini_tigers')),
  sort_index integer not null,
  rank_key text not null,
  name text not null,
  band_color text not null,
  recommended boolean not null default false,
  decided boolean not null default false,
  redblack boolean not null default false,
  degree integer,
  stripe_count integer,
  star_count integer,
  star_color text,
  mascot text,
  pattern text,
  unique (belt_system, rank_key),
  unique (belt_system, sort_index)
);

-- Taekwondo (ATA Songahm) — 25 ranks.
insert into belt_ranks
  (belt_system, sort_index, rank_key, name, band_color, recommended, decided, redblack, degree, stripe_count, star_count, star_color, mascot, pattern)
values
  ('taekwondo',  0, 'white',             'White',                   '#f1f5f9', false, false, false, null, null, null, null, null, null),
  ('taekwondo',  1, 'orange',            'Orange',                  '#f97316', false, false, false, null, null, null, null, null, null),
  ('taekwondo',  2, 'yellow',            'Yellow',                  '#facc15', false, false, false, null, null, null, null, null, null),
  ('taekwondo',  3, 'camo_recommended',  'Camo - Recommended',      '#557142', true,  false, false, null, null, null, null, null, null),
  ('taekwondo',  4, 'camo_decided',      'Camo - Decided',          '#557142', false, true,  false, null, null, null, null, null, null),
  ('taekwondo',  5, 'green_recommended', 'Green - Recommended',     '#16a34a', true,  false, false, null, null, null, null, null, null),
  ('taekwondo',  6, 'green_decided',     'Green - Decided',         '#16a34a', false, true,  false, null, null, null, null, null, null),
  ('taekwondo',  7, 'purple_recommended','Purple - Recommended',    '#7c3aed', true,  false, false, null, null, null, null, null, null),
  ('taekwondo',  8, 'purple_decided',    'Purple - Decided',        '#7c3aed', false, true,  false, null, null, null, null, null, null),
  ('taekwondo',  9, 'blue_recommended',  'Blue - Recommended',      '#2563eb', true,  false, false, null, null, null, null, null, null),
  ('taekwondo', 10, 'blue_decided',      'Blue - Decided',          '#2563eb', false, true,  false, null, null, null, null, null, null),
  ('taekwondo', 11, 'brown_recommended', 'Brown - Recommended',     '#7c4a2d', true,  false, false, null, null, null, null, null, null),
  ('taekwondo', 12, 'brown_decided',     'Brown - Decided',         '#7c4a2d', false, true,  false, null, null, null, null, null, null),
  ('taekwondo', 13, 'red_recommended',   'Red - Recommended',       '#dc2626', true,  false, false, null, null, null, null, null, null),
  ('taekwondo', 14, 'red_decided',       'Red - Decided',           '#dc2626', false, true,  false, null, null, null, null, null, null),
  ('taekwondo', 15, 'red_black',         'Red / Black',             '#dc2626', false, false, true,  null, null, null, null, null, null),
  ('taekwondo', 16, 'bb1',               '1st Degree Black Belt',   '#141414', false, false, false, 1, 1, null, null, null, null),
  ('taekwondo', 17, 'bb2',               '2nd Degree Black Belt',   '#141414', false, false, false, 2, 2, null, null, null, null),
  ('taekwondo', 18, 'bb3',               '3rd Degree Black Belt',   '#141414', false, false, false, 3, 3, null, null, null, null),
  ('taekwondo', 19, 'bb4',               '4th Degree Black Belt',   '#141414', false, false, false, 4, 4, null, null, null, null),
  ('taekwondo', 20, 'bb5',               '5th Degree Black Belt',   '#141414', false, false, false, 5, null, 1, null, null, null),
  ('taekwondo', 21, 'bb6',               '6th Degree Black Belt',   '#141414', false, false, false, 6, null, 2, null, null, null),
  ('taekwondo', 22, 'bb7',               '7th Degree Black Belt',   '#141414', false, false, false, 7, null, 3, null, null, null),
  ('taekwondo', 23, 'bb8',               '8th Degree Black Belt',   '#141414', false, false, false, 8, null, 4, null, null, null),
  ('taekwondo', 24, 'bb9',               '9th Degree Black Belt',   '#141414', false, false, false, 9, null, 5, null, null, null)
on conflict (belt_system, rank_key) do nothing;

-- Tigers — 9 ranks, animal mascot + patterned name, colors White→Red.
insert into belt_ranks
  (belt_system, sort_index, rank_key, name, band_color, recommended, decided, redblack, degree, stripe_count, star_count, star_color, mascot, pattern)
values
  ('tigers', 0, 'turtle',  'Turtle / Ara',      '#f1f5f9', false, false, false, null, null, null, null, 'Turtle',  'Ara'),
  ('tigers', 1, 'tiger',   'Tiger / Baeoh',     '#f97316', false, false, false, null, null, null, null, 'Tiger',   'Baeoh'),
  ('tigers', 2, 'cheetah', 'Cheetah / Cheeri',  '#facc15', false, false, false, null, null, null, null, 'Cheetah', 'Cheeri'),
  ('tigers', 3, 'lion',    'Lion / Raon',       '#557142', false, false, false, null, null, null, null, 'Lion',    'Raon'),
  ('tigers', 4, 'eagle',   'Eagle / Suri',      '#16a34a', false, false, false, null, null, null, null, 'Eagle',   'Suri'),
  ('tigers', 5, 'phoenix', 'Phoenix / Choa',    '#7c3aed', false, false, false, null, null, null, null, 'Phoenix', 'Choa'),
  ('tigers', 6, 'dragon',  'Dragon / Mir',      '#2563eb', false, false, false, null, null, null, null, 'Dragon',  'Mir'),
  ('tigers', 7, 'cobra',   'Cobra / Narsha',    '#7c4a2d', false, false, false, null, null, null, null, 'Cobra',   'Narsha'),
  ('tigers', 8, 'panther', 'Panther / Baron',   '#dc2626', false, false, false, null, null, null, null, 'Panther', 'Baron')
on conflict (belt_system, rank_key) do nothing;

-- Mini Tigers — a white belt earning a row of stars, by star color Orange→Red.
insert into belt_ranks
  (belt_system, sort_index, rank_key, name, band_color, recommended, decided, redblack, degree, stripe_count, star_count, star_color, mascot, pattern)
values
  ('mini_tigers', 0, 'star_orange', 'Orange Star', '#f1f5f9', false, false, false, null, null, 1, '#f97316', null, null),
  ('mini_tigers', 1, 'star_yellow', 'Yellow Star', '#f1f5f9', false, false, false, null, null, 2, '#facc15', null, null),
  ('mini_tigers', 2, 'star_green',  'Green Star',  '#f1f5f9', false, false, false, null, null, 3, '#16a34a', null, null),
  ('mini_tigers', 3, 'star_purple', 'Purple Star', '#f1f5f9', false, false, false, null, null, 4, '#7c3aed', null, null),
  ('mini_tigers', 4, 'star_blue',   'Blue Star',   '#f1f5f9', false, false, false, null, null, 5, '#2563eb', null, null),
  ('mini_tigers', 5, 'star_red',    'Red Star',    '#f1f5f9', false, false, false, null, null, 6, '#dc2626', null, null)
on conflict (belt_system, rank_key) do nothing;

-- ---------------------------------------------------------------------------
-- 3. Member belt status (1:1): verified rank + optional self-reported rank
-- ---------------------------------------------------------------------------
create table if not exists member_belt_status (
  member_id uuid primary key references members (id),
  belt_system text not null check (belt_system in ('taekwondo', 'tigers', 'mini_tigers')),
  verified_rank_key text not null,
  verified_source text not null default 'gymdesk_import'
    check (verified_source in ('gymdesk_import', 'staff', 'testing')),
  verified_at timestamptz not null default now(),
  -- A member-submitted rank awaiting instructor confirmation. NOT the verified rank.
  self_reported_rank_key text,
  self_reported_at timestamptz,
  stripes_earned integer not null default 0 check (stripes_earned >= 0),
  updated_at timestamptz not null default now(),
  foreign key (belt_system, verified_rank_key) references belt_ranks (belt_system, rank_key),
  foreign key (belt_system, self_reported_rank_key) references belt_ranks (belt_system, rank_key)
);

-- ---------------------------------------------------------------------------
-- 4. Rank-change requests (log; verified rank moves only on a staff confirm)
-- ---------------------------------------------------------------------------
create table if not exists rank_change_requests (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members (id),
  belt_system text not null check (belt_system in ('taekwondo', 'tigers', 'mini_tigers')),
  from_rank_key text,
  to_rank_key text not null,
  source text not null check (source in ('member_self_report', 'staff')),
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'denied')),
  -- Signed number of ranks moved (to_index - from_index). Negative = correction down.
  delta integer not null,
  actor text,
  note text,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by text,
  foreign key (belt_system, to_rank_key) references belt_ranks (belt_system, rank_key)
);

create index if not exists rank_change_requests_member_idx
  on rank_change_requests (member_id, created_at);
-- One open (pending) request per member at a time — a new submit supersedes the
-- undecided one (src/rank.ts deletes it first). A confirmed/denied row is free.
create unique index if not exists rank_change_requests_pending_idx
  on rank_change_requests (member_id)
  where status = 'pending';
