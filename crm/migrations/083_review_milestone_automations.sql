-- Automated milestone review asks + reputation (review-automation backend).
--
-- The owner wants a Google-review ask to fire AUTOMATICALLY after a member milestone —
-- a first check-in, and a belt test / promotion — instead of a staffer composing a
-- campaign by hand every time. This is INTEGRATION, not a new send path: the ask itself
-- is a review-request CAMPAIGN created through the SAME review-requests path shipped in
-- migration 078 / src/review-requests.ts (it resolves the one member, honors the review
-- link + consent/suppression store, and RECORDS a preview). The only net-new state is two
-- additive tables:
--
--   review_milestone_config  — per (location, milestone) config the admin manages: whether
--                              that milestone's auto-ask is ON, after how long (delay), and
--                              on which channel. Ships DISABLED for every location (dark),
--                              so no ask fires until an admin turns one on. Config only —
--                              no address, no send, no charge.
--   review_milestone_asks    — one row per auto-fired milestone ask: the milestone, the
--                              member + location, the channel, when the ask WOULD send
--                              (now + delay, the configurable delay made concrete), and a
--                              link to the review-request campaign that recorded it. The
--                              campaign + its recipient row (review_requests /
--                              review_request_recipients, migration 078) hold the actual
--                              ask + per-recipient status; this row is the milestone
--                              provenance + the scheduled time. Records a PENDING ask; it
--                              sends nothing and charges nothing.
--
-- GATING — nothing on this path ever sends while the feature is off, and nothing EVER
-- charges a card:
--   * Turning a milestone auto-ask ON (review_milestone_config write) is held behind
--     REVIEW_REQUESTS_ENABLED (default '0'), mirroring setReviewLink. Reads stay available.
--     While the flag is off every milestone stays disabled, so no auto-ask can fire.
--   * When a milestone IS enabled and fires, it creates a review-request campaign the same
--     way a staff campaign does: it RESOLVES the one member, builds the ask with THEIR
--     location's Google review link (honoring consent/suppressions), and RECORDS the
--     campaign + recipient row + this milestone row as a PREVIEW (dry_run true, nothing
--     sent). A real send needs BOTH REVIEW_REQUESTS_ENABLED and AUTOMATION_DELIVERY_ENABLED
--     on AND a live send loop this build does not ship — the review-request path imports no
--     send client, so no message can leave the Worker regardless of the flags.
--   * No row in this feature records a charge, a payment, or a settled transaction.
--
-- Scoped: a milestone config is HQ config (admin-only). An ask row records the member's
-- school so the reputation view can group by location; the review-request campaign it links
-- to is created by a system automation actor. Written by staff/admin-scoped API routes
-- through the normal API pool. RLS mirrors the review-requests tables (078) and the
-- neighboring comms tables: row-level security ON with NO client policy, so only the service
-- role (the API pool) reaches it.
--
-- Additive and idempotent: both tables, their indexes, and the RLS enablement are created
-- only when absent; no shipped table is altered or dropped. Numbered 083 (079 is the latest
-- committed; 080-082 are left clear for sibling sessions in flight, so this takes the next
-- unclaimed slot). The ordered Supabase copy would be 20261204000083_review_milestone_automations.sql.
--   * Do not apply to Supabase project xxyndswrierztzdbjvrd or any other live database.
--   * Do not deploy it. Local tests may read this file; they do not need Postgres.
--   * Performs no deletion of shipped data. Does not enable charging, deletion, delivery,
--     webhooks, or any mutation/send while a feature gate is off.

create table if not exists review_milestone_config (
  -- The school this milestone config belongs to.
  location_id text not null references locations (id),
  -- The milestone that triggers the auto-ask. 'first_checkin' = a member's first door
  -- check-in; 'belt_test' = a belt test / promotion.
  milestone text not null check (milestone in ('first_checkin', 'belt_test')),
  -- Whether this milestone's auto-ask is ON for this school. Ships false (dark).
  enabled boolean not null default false,
  -- How long after the milestone the ask WOULD send, in hours. The configurable delay.
  delay_hours integer not null default 24 check (delay_hours >= 0 and delay_hours <= 8760),
  -- The channel the auto-ask uses. 'in_app' is an in-product prompt (no address); email/sms
  -- resolve a deliverable address through the same review-requests consent/suppression path.
  channel text not null default 'in_app' check (channel in ('email', 'sms', 'in_app')),
  -- The admin (actor email) who last set it.
  updated_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (location_id, milestone)
);

comment on table review_milestone_config is
  'Per (location, milestone) config for the automated Google-review ask (review-automation backend): whether that milestone''s auto-ask is ON, after how long (delay_hours), and on which channel. Ships disabled for every location (dark); an admin enables it, and that write is held behind REVIEW_REQUESTS_ENABLED. Config only — stores no address, no member data; enabling it sends nothing and charges nothing. RLS on with no client policy (service role only).';

create table if not exists review_milestone_asks (
  id uuid primary key default gen_random_uuid(),
  -- The milestone that fired this ask.
  milestone text not null check (milestone in ('first_checkin', 'belt_test')),
  -- The member the ask is for, and their school (for grouping the reputation view).
  member_id uuid references members (id),
  location_id text references locations (id),
  -- The channel this ask was recorded on (snapshot of the config at fire time).
  channel text not null check (channel in ('email', 'sms', 'in_app')),
  -- When the ask WOULD send: the milestone time + the configured delay. The pending time.
  scheduled_for timestamptz,
  -- The review-request campaign (migration 078) this milestone ask recorded through. The
  -- campaign + its recipient row hold the ask text + per-recipient status; this points at
  -- them. Null only if the campaign row could not be created.
  campaign_id uuid references review_requests (id) on delete set null,
  -- The system automation actor that created it (an email-shaped identifier). Not a member.
  created_by text,
  created_at timestamptz not null default now()
);

create index if not exists review_milestone_asks_location_idx
  on review_milestone_asks (location_id, created_at desc);

create index if not exists review_milestone_asks_member_idx
  on review_milestone_asks (member_id, milestone);

create index if not exists review_milestone_asks_campaign_idx
  on review_milestone_asks (campaign_id);

comment on table review_milestone_asks is
  'One automatically-fired milestone Google-review ask (review-automation backend): the milestone (first_checkin | belt_test), the member + location, the channel, when it WOULD send (milestone time + the configured delay), and a link to the review-request campaign (migration 078) that recorded it as a preview. Records a PENDING ask; nothing is sent while the feature is gated off and nothing here ever charges. RLS on with no client policy (service role only).';

alter table review_milestone_config enable row level security;
alter table review_milestone_asks enable row level security;
