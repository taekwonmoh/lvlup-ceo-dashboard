-- Rank-gated member-app content library.
--
-- Spark's "content unlocks as students rank up": a library of videos / documents / links,
-- each tagged with a belt SYSTEM and a MINIMUM rank index, so a member sees an item once
-- their rank reaches it. This is separate from the cycle curriculum (which picks lessons
-- for the current rank) — it is a growing library the school curates.
--
-- min_rank_index is the belt-ladder position at which an item unlocks (0 = everyone); it
-- lines up with CrmBelts' rank `index`. 'shared' items show on every system. Writes are
-- gated behind CONTENT_LIBRARY_ENABLED (default '0'); while off nothing persists. Reading
-- is open to signed-in members (they see only their unlocked items). Nothing here charges.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion of data. Does not enable charging, deletion, delivery, QBO, or webhooks.

create table if not exists content_items (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 160),
  kind text not null check (kind in ('video', 'document', 'link')),
  -- A URL for a document/link, and/or an opaque Vimeo id for a video. No card/phone data.
  url text,
  vimeo_id text,
  system text not null default 'shared' check (system in ('taekwondo', 'tigers', 'mini_tigers', 'shared')),
  min_rank_index integer not null default 0 check (min_rank_index >= 0 and min_rank_index <= 1000),
  active boolean not null default true,
  sort_order integer not null default 0,
  created_by text,
  created_at timestamptz not null default now()
);

create index if not exists content_items_browse_idx on content_items (system, min_rank_index, sort_order) where active;

comment on table content_items is
  'Rank-gated member-app content library (videos/documents/links). min_rank_index gates an item to a belt-ladder position. Written only by the API pool (service role), gated by CONTENT_LIBRARY_ENABLED. Nothing here charges.';

alter table content_items enable row level security;
