-- Unified per-channel message suppression store (the HARD opt-out).
--
-- One row per (channel, normalized address) that must NEVER be messaged again on
-- that channel: an inbound SMS STOP (reason `sms_stop`), an email one-click
-- unsubscribe (`email_unsubscribe`), or a manual staff suppression (`manual`).
--
-- This is the HARD opt-out and it is stricter than the marketing opt-out in
-- `notification_preferences.marketing` (migration 010). The two relate as:
--
--   hard suppression  ⊇  marketing opt-out
--
--   * `notification_preferences.marketing = false` is the SOFT, marketing-only
--     opt-out: a receipt, a failed-payment notice, or a waiver request still
--     reaches that family — only promotional / lifecycle nurture is withheld. It
--     is keyed by guardian and scoped to a channel-agnostic "marketing" flag.
--   * a `message_suppressions` row is the HARD opt-out: it blocks EVERY message
--     on that channel to that address, transactional included. It is what an
--     SMS STOP or an "unsubscribe from everything" link produces, and it is keyed
--     by the concrete address/number so it works even for a lead with no guardian
--     record yet.
--
-- The outbound choke points (`email-send.ts` / `sms-send.ts`) consult this table
-- (via `isSuppressed`) and refuse a suppressed recipient on every path, so a STOP
-- or an unsubscribe is honored whether the message is marketing or transactional.
--
-- `address` is stored NORMALIZED so a lookup is a plain equality match: an email
-- is lower-cased and trimmed; an SMS number is E.164 (`+1…`). `suppress` upserts
-- (an idempotent repeat STOP just refreshes `updated_at`); `unsuppress` deletes the
-- row (an SMS START / a resubscribe). A unique (channel, address) keeps it to one
-- row per recipient per channel.
--
-- Posture mirrors the other receive-side tables (`billing_webhook_events` 030,
-- `transactional_messages` 032): RLS on, no client policy — only the service role
-- (the webhook / unsubscribe handlers) writes it. Clients never touch it through
-- the API, and it holds no card, token, or free-text PII beyond the address that
-- is the key itself.
create table if not exists message_suppressions (
  id uuid primary key default gen_random_uuid(),
  channel text not null check (channel in ('email', 'sms')),
  -- Normalized recipient: email lower-cased/trimmed, SMS in E.164.
  address text not null,
  reason text not null check (reason in ('sms_stop', 'email_unsubscribe', 'manual')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- One suppression row per recipient per channel; `suppress` upserts on it.
  unique (channel, address)
);

-- RLS mirrors billing_webhook_events / transactional_messages: locked to the
-- service role (no client policy).
alter table message_suppressions enable row level security;
