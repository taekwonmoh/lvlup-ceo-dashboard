-- Google-review request campaigns (review-requests backend).
--
-- The owner wants a STAFF-side way to push a prompt to SPECIFIC members, a saved GROUP,
-- or ALL members asking them to leave a GOOGLE review. This is mostly INTEGRATION: the
-- recipient set is resolved by the SAME scoped resolver the bulk-email picker and the
-- bulk-action dispatcher already use (audience.ts resolveRecipients / bulk-actions.ts
-- resolveSelection), delivery reuses the SAME gated email/SMS paths, and consent is the
-- SAME hard-suppression store. The only net-new state is three additive tables:
--
--   review_links               — the per-location Google review URL. One row per school.
--                                 Each member's ask links to THEIR location's URL. Admin
--                                 writes it; the campaign reads it. Config only — no
--                                 address, no send, no charge.
--   review_requests            — one review-request CAMPAIGN: who created it (actor email),
--                                 the channel (email | sms | in_app), a snapshot of the
--                                 resolved audience (kind + counts), an optional custom
--                                 message, and the campaign status. dry_run defaults true.
--   review_request_recipients  — one row per resolved recipient of a campaign: the member,
--                                 their location, the channel, the built ASK text, the
--                                 deliverable address (email/phone) or null (in_app), a
--                                 per-recipient status (requested | skipped | sent |
--                                 clicked | reviewed) and a skip reason, plus a random
--                                 click_token for the optional click/review callback.
--
-- GATING — nothing on this path ever sends while the feature is off, and nothing EVER
-- charges a card:
--   * Setting a review link is held behind REVIEW_REQUESTS_ENABLED (default '0'); reads
--     stay available. A link is config, not a send.
--   * Creating a campaign RESOLVES the scoped member set, builds each member's ask, and
--     RECORDS the campaign + its per-recipient rows as a PREVIEW (status 'previewed',
--     dry_run true, every recipient 'requested'). It SENDS / QUEUES NOTHING. A real send
--     needs BOTH REVIEW_REQUESTS_ENABLED and AUTOMATION_DELIVERY_ENABLED on AND a live
--     send loop, which this build does not ship — the module imports no send client on
--     this path, so no message can leave the Worker regardless of the flags.
--   * No row in this feature records a charge, a payment, or a settled transaction.
--
-- Scoped: a campaign belongs to the staffer who created it (actor email); the resolver
-- refuses any member outside the actor's locations, so a campaign can never reach a
-- student the actor cannot see. Written by a staff-scoped API route through the normal
-- API pool. RLS mirrors the neighboring comms tables (email_recipient_baskets 062 /
-- member_groups 068 / message_suppressions 033): row-level security ON with NO client
-- policy, so only the service role (the API pool) reaches it.
--
-- Additive and idempotent: all three tables, their indexes, and the RLS enablement are
-- created only when absent; no shipped table is altered or dropped. Numbered 078 (074 is
-- the latest applied; 075 is free but 076/077 are reserved by sibling sessions, so this
-- takes the next clear slot). The ordered Supabase copy would be
-- 20261204000078_review_requests.sql.
--   * Do not apply to Supabase project xxyndswrierztzdbjvrd or any other live database.
--   * Do not deploy it. Local tests may read this file; they do not need Postgres.
--   * Performs no deletion of shipped data. Does not enable charging, deletion, delivery,
--     webhooks, or any mutation/send while a feature gate is off.

create table if not exists review_links (
  -- The school this Google review URL belongs to. One row per location.
  location_id text primary key references locations (id),
  -- The Google review URL a member of this location is asked to open. Stored as plain
  -- config; no address, no member data.
  url text not null,
  -- The admin (actor email) who last set it.
  updated_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table review_links is
  'Per-location Google review URL (review-requests backend). One row per school; a review-request campaign links each member to THEIR location''s URL. Admin writes it (held behind REVIEW_REQUESTS_ENABLED); the campaign reads it. Config only — stores no address, no member data; setting it sends nothing and charges nothing. RLS on with no client policy (service role only).';

create table if not exists review_requests (
  id uuid primary key default gen_random_uuid(),
  -- The staffer who created this campaign (actor email). A campaign is private to its creator.
  created_by text not null,
  -- The channel the ask would go out on. in_app is an in-product prompt (no address).
  channel text not null default 'email' check (channel in ('email', 'sms', 'in_app')),
  -- A snapshot of the resolved audience: the selection KIND (memberIds | basketId |
  -- groupId | audienceQuery | all) and the resolved counts. Stores no address.
  audience_json jsonb not null default '{}'::jsonb,
  -- An optional custom lead-in the staffer wrote; the Google review link is appended to it.
  message text,
  -- How many recipient rows this campaign resolved to.
  recipient_count integer not null default 0,
  -- Campaign status. 'previewed' is the only state this build produces (dry_run true);
  -- 'sending'/'sent' are reserved for a future, owner-gated live send loop not built here.
  status text not null default 'previewed' check (status in ('previewed', 'sending', 'sent')),
  -- True whenever the campaign only resolved + recorded a preview and sent nothing. This
  -- build always records true.
  dry_run boolean not null default true,
  -- A snapshot of whether the SEND gate (REVIEW_REQUESTS_ENABLED && AUTOMATION_DELIVERY_ENABLED)
  -- was on when the campaign was created. This build ships both off, so always false.
  delivery_enabled boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists review_requests_creator_idx
  on review_requests (created_by, created_at desc);

comment on table review_requests is
  'One Google-review request CAMPAIGN (review-requests backend): its creator (actor email), the channel (email | sms | in_app), a snapshot of the resolved audience (kind + counts), an optional custom message, and the campaign status. Creating a campaign RESOLVES the scoped member set and RECORDS this row + its review_request_recipients as a PREVIEW (dry_run true); it sends/queues nothing and charges nothing. A live send needs both REVIEW_REQUESTS_ENABLED and AUTOMATION_DELIVERY_ENABLED and a send loop this build does not ship. Created-by scoped; RLS on with no client policy (service role only).';

create table if not exists review_request_recipients (
  id uuid primary key default gen_random_uuid(),
  -- The campaign this recipient belongs to; rows go when the campaign does.
  campaign_id uuid not null references review_requests (id) on delete cascade,
  -- The resolved member. Null is not expected (every recipient is a scoped member), but
  -- the column is nullable so a future lead/guest ask does not need a schema change.
  member_id uuid references members (id),
  -- The member's school, so a report can group by location and the ask uses that
  -- location's review link.
  location_id text references locations (id),
  channel text not null check (channel in ('email', 'sms', 'in_app')),
  -- The built ask text for this recipient (the custom/default lead-in + the review link).
  ask text,
  -- The deliverable address this ask WOULD go to: an email for channel 'email', an E.164
  -- number for 'sms', null for 'in_app'. Recorded for the preview exactly like
  -- email_broadcast_recipients records an address; nothing is sent in this build.
  address text,
  -- Per-recipient status. 'requested' = resolved + ask built + recorded (the only state
  -- this build produces, nothing sent). 'skipped' with skip_reason = resolved but not
  -- askable. 'sent'/'clicked'/'reviewed' are reserved for a future, owner-gated send +
  -- the click/review callback.
  status text not null default 'requested'
    check (status in ('requested', 'skipped', 'sent', 'clicked', 'reviewed')),
  -- Why a recipient was skipped (no_recipient | suppressed | no_review_link | ...).
  skip_reason text,
  -- A random opaque token for the optional click/review callback — so a follow-up link
  -- can mark this recipient 'clicked'/'reviewed' without exposing the member id.
  click_token text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists review_request_recipients_campaign_idx
  on review_request_recipients (campaign_id, created_at);

create index if not exists review_request_recipients_token_idx
  on review_request_recipients (click_token);

comment on table review_request_recipients is
  'One resolved recipient of a review-request campaign (review-requests backend): the member, their location, the channel, the built ASK text, the deliverable address (email/phone) or null (in_app), a per-recipient status (requested | skipped | sent | clicked | reviewed) with a skip reason, and a random click_token for the optional click/review callback. Recorded as a PREVIEW; nothing is sent while the feature is gated off and nothing here ever charges. Child of review_requests (cascade delete); RLS on with no client policy (service role only).';

alter table review_links enable row level security;
alter table review_requests enable row level security;
alter table review_request_recipients enable row level security;
