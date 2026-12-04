-- Member groups + the bulk-action dispatcher's static sets (bulk-member-actions).
--
-- The owner's GymDesk-style flow: check off students in a roster and bulk-act on the
-- selection — message / email, hold, cancel, or save them as a GROUP. The selection
-- itself already has a home (the cross-page recipient basket, migration 062). What is
-- missing is a durable, named GROUPING that bulk actions can target and that a staffer
-- can come back to. These two additive tables are that grouping:
--
--   member_groups          — one saved grouping: who created it (actor email), an
--                            optional home school + brand, a name, and a KIND:
--                              'static' — a hand-picked set; its members live in
--                                         member_group_members.
--                              'rule'   — a saved segment; rule_json holds the audience
--                                         filter (location / programs / ranks / age) and
--                                         the membership is resolved LIVE at use time, so
--                                         a rule group has no member_group_members rows.
--   member_group_members   — the explicitly-held members of a STATIC group. The
--                            (group_id, member_id) PRIMARY KEY makes a second add of the
--                            same student a no-op, so adding the same child from two
--                            different selections de-duplicates for free.
--
-- A group stores MEMBER IDS ONLY (static) or an audience FILTER (rule). It stores NO
-- email address, NO phone, NO card, NO account data. Creating, renaming, adding to, or
-- deleting a group sends NO message, charges NO card, and flips NO gate. Likewise the
-- bulk-action dispatcher that targets these groups: while BULK_ACTIONS_ENABLED is off it
-- RESOLVES + PREVIEWS the affected set only — it performs no send, no hold, no cancel,
-- no external call, and nothing it does moves money. The group WRITES in this feature are
-- additionally held behind BULK_ACTIONS_ENABLED (default '0'); reads and the live
-- (non-persisting) resolve/preview still work, but nothing is written until it is '1'.
--
-- Created-by scoped: a group belongs to the staffer who built it (actor email). The API
-- layer additionally enforces that every member added sits in a school that actor can
-- see, so a static group can never accumulate students outside the actor's scope. Written
-- by a staff-scoped API route through the normal API pool. RLS mirrors the neighboring
-- comms/basket tables (email_recipient_baskets 062 / message_suppressions 033): row-level
-- security ON with NO client policy, so only the service role (the API pool) reaches it.
--
-- Additive and idempotent: both tables, the indexes, and the RLS enablement are created
-- only when absent; no shipped table is altered or dropped. Numbered 068 (067 is the
-- time-clock migration reserved by a sibling session). The ordered Supabase copy would be
-- 20261203000068_member_groups.sql.
--   * Do not apply to Supabase project xxyndswrierztzdbjvrd or any other live database.
--   * Do not deploy it. Local tests may read this file; they do not need Postgres.
--   * Performs no deletion of shipped data. Does not enable charging, deletion,
--     delivery, webhooks, or any mutation/send while a feature gate is off.

create table if not exists member_groups (
  id uuid primary key default gen_random_uuid(),
  -- The staffer who owns this group (actor email). A group is private to its creator.
  created_by text not null,
  -- Optional home school for the group (the roster's current location). Nullable so a
  -- cross-school hand-built set is still possible; member scope is enforced per item in
  -- the API layer, not by this column.
  location_id text references locations (id),
  -- Optional brand label ('lvlup' | 'goninja') the picker may stamp on a group.
  brand text,
  -- A short label the staffer gives the group ("Testing invitees", "Verona teens").
  name text not null default 'Untitled group',
  -- 'static' = a hand-picked set (members in member_group_members);
  -- 'rule'   = a saved segment (membership resolved live from rule_json).
  kind text not null default 'static' check (kind in ('static', 'rule')),
  -- For a 'rule' group: the audience filter (location / programs / ranks / age window)
  -- resolved live at use time. Null for a 'static' group.
  rule_json jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists member_groups_creator_idx
  on member_groups (created_by, updated_at desc);

create index if not exists member_groups_location_idx
  on member_groups (location_id);

comment on table member_groups is
  'A saved member grouping for bulk actions (bulk-member-actions backend). One row per grouping: its creator (actor email), an optional home school/brand, a name, and a KIND — static (hand-picked members in member_group_members) or rule (a saved audience filter in rule_json, resolved live). Stores NO email/phone/card. Creating or editing a group sends nothing, charges nothing, and flips no gate; writes are held behind BULK_ACTIONS_ENABLED. Created-by scoped; RLS on with no client policy (service role only).';

create table if not exists member_group_members (
  -- The static group this membership belongs to; items go when the group does.
  group_id uuid not null references member_groups (id) on delete cascade,
  -- The explicitly-held member. No address is stored — deliverable contacts are resolved
  -- live at use time, never cached here.
  member_id uuid not null references members (id),
  added_at timestamptz not null default now(),
  -- The composite PRIMARY KEY is the dedupe: re-adding a student the group already holds
  -- is a no-op (insert ... on conflict do nothing), so the same child added from two
  -- selections is one group member.
  primary key (group_id, member_id)
);

create index if not exists member_group_members_group_idx
  on member_group_members (group_id);

comment on table member_group_members is
  'The explicitly-held members of a STATIC member_groups row (bulk-member-actions backend). (group_id, member_id) is the PRIMARY KEY so re-adding the same student de-duplicates for free. Stores member ids only — no addresses. A rule group has no rows here; its membership is resolved live from member_groups.rule_json. Child of member_groups (cascade delete); RLS on with no client policy (service role only).';

alter table member_groups enable row level security;
alter table member_group_members enable row level security;
