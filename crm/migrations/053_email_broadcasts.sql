-- Gated bulk-email broadcast record + its resolved recipients (segmented bulk-email).
--
-- The recipient picker (approved mock) lets staff filter students by rank / age /
-- program / location, hand-pick individuals, and preview who WOULD receive a send
-- from that location's identity. These two additive tables RECORD that preview:
--
--   email_broadcasts            — one previewed/draft send: the location, subject, the
--                                 From snapshot, the exact audience filter used
--                                 (audience_json), and the resolved counts.
--   email_broadcast_recipients  — the resolved recipient lines for a broadcast: the
--                                 member + email that WOULD be sent to, and a
--                                 skip_reason (e.g. 'suppressed') for an address that
--                                 is withheld for consent.
--
-- DRY-RUN ONLY. `email_broadcasts.dry_run` is `not null default true` AND carries a
-- CHECK that FORCES it true — this build has no path that sets it false and never
-- flips it. `status` walks draft → previewed only here; 'sent' exists in the CHECK
-- for the future, owner-gated live step but is never written while
-- AUTOMATION_DELIVERY_ENABLED=0. Recording a broadcast sends NO email, charges NO
-- card, and flips NO gate. The writing route rejects a card/phone payload up front;
-- no card/account data lands in either table.
--
-- Written by a FINANCE-scoped staff route through the normal API pool. RLS mirrors
-- the neighboring comms tables (message_suppressions 033 / transactional_messages
-- 032 / push_notification_outbox): row-level security ON with NO client policy, so
-- only the service role (the API pool) reaches it — a recipient list is comms-
-- sensitive and is never exposed to a Supabase client role.
--
-- Additive and idempotent: both tables, the CHECKs, and the indexes are created only
-- when absent; no shipped table is altered or dropped.
-- Numbered after 052_location_email_senders.sql (this file is 053). The ordered
-- Supabase copy would be 20261202000053_email_broadcasts.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Performs no deletion. Does not enable charging, deletion, delivery, or webhooks.

create table if not exists email_broadcasts (
  id uuid primary key default gen_random_uuid(),
  -- The school the send is scoped to (a bulk send is per-location). Its identity
  -- supplies the From.
  location_id text not null references locations (id),
  -- The subject line of the planned send.
  subject text not null,
  -- The From identity snapshot at preview time (resolved from location_email_senders
  -- or the documented default). Stored so the record stands on its own even if the
  -- per-location identity later changes.
  from_name text,
  from_email text,
  reply_to text,
  -- The exact audience filter used (location / programs / ranks / age / status) plus
  -- the hand-picked include/exclude id sets — the picker's basket, replayable.
  audience_json jsonb not null default '{}'::jsonb,
  -- Resolved counts at preview time: how many addresses WOULD send, and how many were
  -- withheld for consent (hard-suppressed).
  recipient_count integer not null default 0 check (recipient_count >= 0),
  suppressed_count integer not null default 0 check (suppressed_count >= 0),
  -- draft → previewed here; 'sent' is reserved for a future owner-gated live step and
  -- is never written while delivery is gated off.
  status text not null default 'draft' check (status in ('draft', 'previewed', 'sent')),
  -- This build is dry-run only. The CHECK FORCES it true so no record can claim a
  -- real send.
  dry_run boolean not null default true check (dry_run = true),
  -- The finance staff who built the preview.
  actor text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists email_broadcasts_location_idx
  on email_broadcasts (location_id, created_at desc);
create index if not exists email_broadcasts_recent_idx
  on email_broadcasts (created_at desc);

comment on table email_broadcasts is
  'A gated (dry-run-only) bulk-email broadcast record (segmented bulk-email backend). One row per previewed send: location, subject, From snapshot, the audience filter + hand-picked id sets (audience_json), and resolved recipient/suppressed counts. dry_run is CHECK-forced true and status never reaches ''sent'' while AUTOMATION_DELIVERY_ENABLED=0 — recording a broadcast sends no email, charges nothing, flips no gate. Finance-scoped; RLS on with no client policy (service role only).';

create table if not exists email_broadcast_recipients (
  id uuid primary key default gen_random_uuid(),
  -- The broadcast this line belongs to; children go when the parent does.
  broadcast_id uuid not null references email_broadcasts (id) on delete cascade,
  -- The member this address was resolved from (a household secondary email may be
  -- shared across members; the first contributing member is kept). Nullable so a
  -- resolved address is never dropped for want of a member link.
  member_id uuid references members (id),
  -- The resolved deliverable address this line WOULD send to (or be skipped for).
  email text not null,
  -- NULL when the address would send; a reason (e.g. 'suppressed') when it is
  -- withheld for consent. This is how the picker shows suppressed recipients greyed.
  skip_reason text,
  created_at timestamptz not null default now()
);

create index if not exists email_broadcast_recipients_broadcast_idx
  on email_broadcast_recipients (broadcast_id);

comment on table email_broadcast_recipients is
  'Resolved recipient lines for an email_broadcasts row (segmented bulk-email backend). Each line is the member + deliverable email that WOULD receive the send, with skip_reason set (e.g. ''suppressed'') when the address is withheld for consent. Records who would receive it; no email is sent while delivery is gated off. Child of email_broadcasts (cascade delete); RLS on with no client policy (service role only).';

alter table email_broadcasts enable row level security;
alter table email_broadcast_recipients enable row level security;
