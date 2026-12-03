-- Saved cross-page recipient basket for the segmented bulk-email picker (segmented bulk-email).
--
-- The owner's pain: GymDesk won't let him hand-build a send list. He wants to search
-- one student, pick them, search the next, pick them — across MANY result pages — and
-- have the 11-odd students he picked SURVIVE as a saved list he can come back to and
-- turn into a preview. The inline include/exclude id sets on email_broadcasts
-- (migration 053) only live for one preview call; they do not persist a selection the
-- staffer is still assembling. These two additive tables are that persistent basket:
--
--   email_recipient_baskets        — one saved list: who owns it, an optional home
--                                    school, a name/note. No recipients, no addresses.
--   email_recipient_basket_items   — the explicitly-picked members in a basket. The
--                                    (basket_id, member_id) PRIMARY KEY makes a second
--                                    pick of the same student a no-op, so picking the
--                                    same child from two different search pages
--                                    de-duplicates for free (the cross-page dedupe).
--
-- A basket stores MEMBER IDS ONLY. It stores NO email address, NO phone, NO card, NO
-- account data — the deliverable addresses are resolved live at preview time through
-- the shared primary+secondary fan-out and the hard-suppression store, never cached
-- here. Saving, adding to, or emptying a basket sends NO email, charges NO card, and
-- flips NO gate. The basket is only an input to the already-gated (dry-run-only)
-- preview on email_broadcasts; this build has no path that puts email on the wire.
--
-- Owner-scoped: a basket belongs to the staffer who built it (actor email). The API
-- layer additionally enforces that every member added sits in a school that actor can
-- see, so a basket can never accumulate students outside the actor's scope. Basket
-- WRITES are additionally held behind a new feature flag EMAIL_BASKETS_ENABLED that
-- defaults OFF ('0'), mirroring the comms/automation dry-run posture — reads and the
-- live (non-persisting) resolve still work, but nothing is written until it is '1'.
--
-- Written by a FINANCE-scoped staff route through the normal API pool. RLS mirrors the
-- neighboring comms tables (email_broadcasts 053 / message_suppressions 033): row-level
-- security ON with NO client policy, so only the service role (the API pool) reaches
-- it — a hand-built recipient list is comms-sensitive and is never exposed to a
-- Supabase client role.
--
-- Additive and idempotent: both tables, the indexes, and the RLS enablement are
-- created only when absent; no shipped table is altered or dropped.
-- Numbered after 061_camp_registrations.sql (this file is 062). The ordered Supabase
-- copy would be 20261202000062_email_recipient_baskets.sql.
--   * Do not apply to Supabase project xxyndswrierztzdbjvrd or any other live database.
--   * Do not deploy it. Local tests may read this file; they do not need Postgres.
--   * Performs no deletion of shipped data. Does not enable charging, deletion,
--     delivery, or webhooks.

create table if not exists email_recipient_baskets (
  id uuid primary key default gen_random_uuid(),
  -- The staffer who owns this basket (actor email). A basket is private to its owner.
  owner text not null,
  -- Optional home school for the basket (the picker's current location). Nullable so a
  -- cross-school hand-built list is still possible; member scope is enforced per item
  -- in the API layer, not by this column.
  location_id text references locations (id),
  -- A short label the staffer gives the list ("Testing invitees", "Verona teens").
  name text not null default 'Untitled list',
  -- An optional free-text note; never a recipient address.
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists email_recipient_baskets_owner_idx
  on email_recipient_baskets (owner, updated_at desc);

comment on table email_recipient_baskets is
  'A saved cross-page recipient basket for the segmented bulk-email picker (segmented bulk-email backend). One row per hand-built list: its owner (actor email), an optional home school, and a name/note. Stores NO email/phone/card — only member ids live in email_recipient_basket_items, and deliverable addresses are resolved live at preview time. Saving a basket sends nothing and flips no gate. Owner-scoped; RLS on with no client policy (service role only).';

create table if not exists email_recipient_basket_items (
  -- The basket this pick belongs to; items go when the basket does.
  basket_id uuid not null references email_recipient_baskets (id) on delete cascade,
  -- The explicitly-picked member. No address is stored — resolution happens live.
  member_id uuid not null references members (id),
  added_at timestamptz not null default now(),
  -- The composite PRIMARY KEY is the cross-page dedupe: re-picking a student the basket
  -- already holds is a no-op (insert ... on conflict do nothing), so the same child
  -- found on two search pages is one basket item.
  primary key (basket_id, member_id)
);

create index if not exists email_recipient_basket_items_basket_idx
  on email_recipient_basket_items (basket_id);

comment on table email_recipient_basket_items is
  'The explicitly-picked members of an email_recipient_baskets row (segmented bulk-email backend). (basket_id, member_id) is the PRIMARY KEY so re-picking the same student across search pages de-duplicates for free. Stores member ids only — no addresses; deliverable emails are resolved live at preview time. Child of email_recipient_baskets (cascade delete); RLS on with no client policy (service role only).';

alter table email_recipient_baskets enable row level security;
alter table email_recipient_basket_items enable row level security;
