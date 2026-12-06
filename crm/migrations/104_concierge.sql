-- AI booking concierge ("Sensei") — config + conversation threads.
--
-- Spark's Sensei / MMD's Sensei: an AI front desk that answers an inbound lead over
-- SMS/portal, qualifies them, offers a trial booking link, and AUTO-PAUSES the moment a
-- human staffer replies, so it never talks over your team. Configurable identity, tone,
-- active hours and a follow-up cap (so it doesn't nag forever).
--
-- This migration stores the per-school config and the per-contact thread state. The
-- concierge NEVER sends while CONCIERGE_ENABLED is off (the shipped state): it drafts a
-- reply for preview and records nothing outbound. The reply text here is produced by a
-- deterministic template; swapping in a live LLM is a separate, certified go-live step.
-- Nothing here charges.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion of data. Does not enable charging, deletion, delivery, QBO, or webhooks.

create table if not exists concierge_config (
  location_id text primary key references locations (id),
  -- The school has turned the concierge on for itself. SEPARATE from CONCIERGE_ENABLED,
  -- which is the deploy gate that lets it actually send; both must be true to send.
  enabled boolean not null default false,
  channels text[] not null default '{portal}',
  identity text,                 -- persona/instructions, e.g. "the friendly front desk for Waunakee"
  tone text not null default 'friendly',
  -- { start: 'HH:MM', end: 'HH:MM', always: bool } — when the concierge answers.
  active_hours jsonb not null default '{"always": true}'::jsonb,
  followup_cap integer not null default 3 check (followup_cap >= 0 and followup_cap <= 20),
  booking_link text,
  offer text,
  updated_by text,
  updated_at timestamptz not null default now()
);

create table if not exists concierge_threads (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  -- channel + sender (the SMS number or a portal family id, joined by a colon). Not a
  -- card/token.
  contact_key text not null,
  status text not null default 'active' check (status in ('active', 'paused', 'closed')),
  program_interest text,
  followup_count integer not null default 0 check (followup_count >= 0),
  last_staff_reply_at timestamptz,
  last_bot_reply_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (location_id, contact_key)
);

create index if not exists concierge_threads_loc_idx on concierge_threads (location_id, updated_at desc);

comment on table concierge_config is
  'AI booking concierge per-school config. enabled is the school switch; CONCIERGE_ENABLED is the deploy gate — both must be true to send. Written only by the API pool (service role). Nothing here charges.';
comment on table concierge_threads is
  'AI concierge per-contact conversation state (status, follow-up count, auto-pause timestamps). contact_key is channel:address — no card/token data. Written only by the API pool (service role).';

alter table concierge_config enable row level security;
alter table concierge_threads enable row level security;
