-- Per-location email sender identity (segmented bulk-email backend).
--
-- The owner wants a bulk email sent from Waunakee to go out `From: waunakee@…`,
-- from East Madison `From: eastmad@…`, and so on — each school its own sending
-- identity. This ONE additive table holds that per-location From/Reply-To so the
-- recipient picker's "the From is the selected location" is backed by stored config
-- rather than a hard-coded map.
--
-- It is CONFIG ONLY. A row names a display From (`from_name`), a From address
-- (`from_email`), and an optional `reply_to`; `active` lets a school's identity be
-- turned off without deleting it. Seed NOTHING live here — an absent (or inactive)
-- row falls back to the documented per-brand default in src/audience.ts
-- (`DEFAULT_LOCATION_SENDER`). The actual verified sending identity used at send
-- time still comes from the Resend config (RESEND_FROM* env), and SEND ITSELF STAYS
-- GATED OFF (AUTOMATION_DELIVERY_ENABLED=0) — this table changes no delivery state.
--
-- Light CHECKs keep the stored value sane: `from_email` must look like an email and
-- carry no `tel:`/`sms:` scheme (an email identity is never a phone handle), and the
-- same no-phone-scheme guard applies to `reply_to`. No card/account data ever lands
-- here; the writing route rejects a card/phone payload up front.
--
-- Written by a FINANCE-scoped staff route through the normal API pool. RLS mirrors
-- the neighboring comms tables (message_suppressions 033 / transactional_messages
-- 032 / push_notification_outbox): row-level security ON with NO client policy, so
-- only the service role (the API pool) reaches it and no Supabase client role can.
--
-- Additive and idempotent: the table and its CHECKs are created only when absent and
-- no shipped table is altered or dropped. Nothing here enables charging, deletion,
-- delivery, or webhooks.
-- Numbered after 050_retention_review_snapshots.sql (this file is 052; 051 is taken
-- by a concurrent sibling). The ordered Supabase copy would be
-- 20261202000052_location_email_senders.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Performs no deletion. Does not enable charging, deletion, delivery, or webhooks.

create table if not exists location_email_senders (
  -- One identity per school; the location id is the primary key.
  location_id text primary key references locations (id),
  -- Display name on the From line (e.g. "LVLUP Waunakee"). Optional.
  from_name text,
  -- The From address a send from this school uses (e.g. waunakee@lvlupma.com). Must
  -- look like an email and must not be a tel:/sms: handle.
  from_email text
    check (from_email is null or (
      from_email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
      and from_email !~* '(^|[^a-z])(tel|sms):'
    )),
  -- Optional Reply-To. Same no-phone-scheme guard; a loose address shape is allowed
  -- so a plain mailbox or a "Name <a@b>" form both pass.
  reply_to text
    check (reply_to is null or reply_to !~* '(^|[^a-z])(tel|sms):'),
  -- A school's identity can be parked without deleting the row.
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table location_email_senders is
  'Per-location email sender identity (segmented bulk-email backend). One row per school: the From name/address and optional Reply-To a bulk send from that location uses, so "the From is the selected location". CONFIG ONLY — an absent/inactive row falls back to the documented per-brand default in src/audience.ts, and sending stays gated off (AUTOMATION_DELIVERY_ENABLED=0). Written by a finance-scoped staff route; RLS on with no client policy (service role only), mirroring message_suppressions / transactional_messages. Stores no card or account data.';

alter table location_email_senders enable row level security;
