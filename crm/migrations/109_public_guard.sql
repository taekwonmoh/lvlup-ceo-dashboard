-- Public-endpoint hardening: email OTP + a DB-backed rate-limit log for the public join /
-- enroll pages. These protect the public, unauthenticated write + card-vault paths before
-- they can go live (see GO-LIVE.md phase 6). No PII beyond an email + a one-way code hash;
-- no card data. Operational security tables — nothing here charges, sends, or stores a card.
--
-- The public endpoints stay gated OFF (PUBLIC_ENROLL_ENABLED / JOIN_PAGES_ENABLED); these
-- tables are inert until those are on. Edge rate-limiting + CAPTCHA (Turnstile) are the
-- primary protection at go-live; the rate-limit log here is defense-in-depth.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion of data. Does not enable charging, deletion, delivery, QBO, or webhooks.

create table if not exists public_otp (
  id uuid primary key default gen_random_uuid(),
  purpose text not null check (purpose in ('enroll')),
  email text not null,
  code_hash text not null,
  expires_at timestamptz not null,
  attempts integer not null default 0 check (attempts >= 0 and attempts <= 20),
  consumed_at timestamptz,
  created_at timestamptz not null default now(),
  -- The handler validates the email shape (no colons/spaces) before issuing a code, so a
  -- contact-scheme link can't reach this column; a length bound is enough here.
  check (char_length(email) between 3 and 200)
);

create index if not exists public_otp_lookup_idx on public_otp (purpose, lower(email), created_at desc);

create table if not exists public_rate_events (
  id bigint generated always as identity primary key,
  bucket_key text not null,
  created_at timestamptz not null default now(),
  check (char_length(bucket_key) between 1 and 200)
);

create index if not exists public_rate_events_bucket_idx on public_rate_events (bucket_key, created_at desc);

comment on table public_otp is
  'One-time email codes for the public enroll flow (hashed, short TTL). No card data. Inert until PUBLIC_ENROLL_ENABLED.';
comment on table public_rate_events is
  'Sliding-window request log to rate-limit public join/enroll endpoints (defense-in-depth; edge rate-limiting is primary).';

alter table public_otp enable row level security;
alter table public_rate_events enable row level security;
