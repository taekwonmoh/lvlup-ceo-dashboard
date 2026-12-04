-- Named price tiers for an event (events-admin / public booking).
--
-- Beyond the single member_price_cents / non_member_price_cents an event carries,
-- staff can define SEVERAL named tiers (e.g. "Early bird", "Regular", "Competitor",
-- "Spectator"). The public booking page lists the active tiers and the booker picks
-- one; when an event has no tiers, the member / non-member price stays the default.
-- One new child table; the events table is not altered here.
--
-- Supabase mirror filename: supabase/migrations/20261203000073_event_price_tiers.sql
--   (recent migrations 028+ are local-only; this mirror line documents the name.)
-- Do not apply to live DB.
-- Do not deploy.
-- Performs no deletion (additive; create table if not exists).
-- Does not enable charging, deletion, delivery, QBO, or webhooks. A tier is a
-- price RECORD; nothing here charges a card. Booking stays preview/no-charge.
--
-- Numbered 073. 065-072 are used (072 = events_fields in this same PR); the next
-- migration must be 074_*.

create table if not exists event_price_tiers (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references events (id) on delete cascade,
  name text not null,
  amount_cents integer not null check (amount_cents >= 0),
  -- A member-only tier is offered to a signed-in member, not a guest.
  member_only boolean not null default false,
  -- Optional per-tier cap. Null = no separate cap (the event capacity governs).
  capacity integer check (capacity is null or capacity >= 0),
  sort integer not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create index if not exists event_price_tiers_event_idx
  on event_price_tiers (event_id, sort);

alter table event_price_tiers enable row level security;
