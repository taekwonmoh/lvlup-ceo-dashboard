-- Public membership checkout. One row per idempotency key so a double click or a
-- retry cannot charge twice. No card number is stored.
-- Numbered 224, after 223. Additive. Does not charge by itself.

create table if not exists public_enroll_checkouts (
  idempotency_key text primary key,
  location_id text not null,
  email text not null,
  status text not null check (status in ('pending', 'charged', 'declined', 'unclear', 'failed')),
  amount_cents integer not null check (amount_cents >= 0),
  transaction_id text,
  response jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
