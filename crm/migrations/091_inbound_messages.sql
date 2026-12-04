-- Inbound message log (the "received" half of the messaging history).
--
-- Today the CRM's send side is logged (automation_step_runs, transactional_messages)
-- but a reply FROM a family is not kept anywhere: the Twilio inbound webhook
-- (src/sms-inbound.ts) only reads STOP/START/HELP into message_suppressions and drops
-- the rest. This table is where an inbound message is recorded so the messaging
-- center's History view can show it as "received". The inbound SMS webhook records a
-- best-effort row here after it has verified the signature and applied any consent
-- keyword; recording is additive and never blocks the webhook's reply to the carrier.
--
-- Channel is email|sms so it can also hold inbound email once an inbound-email route
-- exists (there is none in this build — inbound email is a documented follow-up, not
-- part of this migration). `from_address` is the sender's number/address, the same
-- kind of value message_suppressions already stores; no card or token data lands here.
--
-- Clients never write this table through the API — only the inbound webhook does, and
-- the messaging-history read is service-role scoped. RLS mirrors the neighboring comms
-- tables (message_suppressions 033 / transactional_messages 032 / email_broadcasts
-- 053): row-level security ON with NO client policy, so only the service role (the API
-- pool) reaches it.
--
-- Additive and idempotent: the table, its CHECKs, and its indexes are created only
-- when absent; no shipped table is altered or dropped. Numbered 091 (after
-- 090_event_registration_member_filter.sql). The ordered Supabase copy would be
-- 20261204000091_inbound_messages.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Performs no deletion. Does not enable charging, deletion, delivery, or webhooks.

create table if not exists inbound_messages (
  id uuid primary key default gen_random_uuid(),
  -- The channel the message arrived on. 'email' is reserved for a future inbound-email
  -- route; only 'sms' is written today.
  channel text not null check (channel in ('email', 'sms')),
  -- The sender (an E.164 number for SMS, an address for email). Same class of value
  -- message_suppressions already stores; never a card or token.
  from_address text not null,
  -- The school this message belongs to, when it can be resolved. Inbound SMS carries no
  -- school, so this is usually NULL; a NULL-location row is visible to owners only.
  location_id text references locations (id),
  -- The message body as received. Recorded verbatim (a reply is user content), bounded
  -- in length.
  body text not null default '' check (char_length(body) <= 4000),
  -- The provider's message id (e.g. a Twilio sid), a non-sensitive handle.
  provider_message_id text,
  -- The consent keyword the inbound webhook classified this as (stop|start|help|none),
  -- so a STOP reply is still visible in history as what it was.
  keyword text check (keyword in ('stop', 'start', 'help', 'none')),
  received_at timestamptz not null default now()
);

create index if not exists inbound_messages_recent_idx
  on inbound_messages (received_at desc);
create index if not exists inbound_messages_location_idx
  on inbound_messages (location_id, received_at desc);

comment on table inbound_messages is
  'Inbound message log (received half of the messaging history). One row per message a family sent in (SMS today; email reserved for a future inbound route). Written best-effort by the inbound SMS webhook after signature verification and consent handling; recording never blocks the carrier reply. Leak-safe columns only (sender address, body, provider id, consent keyword) — no card or token data. RLS on with no client policy (service role only).';

alter table inbound_messages enable row level security;
