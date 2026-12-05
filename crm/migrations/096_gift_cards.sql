-- Gift cards (stored-value), the backend the staff Gift Cards tool never had.
--
-- crm/ui/giftcards.js issued and redeemed gift cards only in browser localStorage.
-- This persists them so every desk sees the same cards and balances. A gift card is
-- STORED VALUE: issuing creates a balance (the customer's payment for the card is a
-- separate, out-of-scope step) and redeeming decrements the balance. NOTHING here
-- charges, authorizes, or touches a card/gateway — balance_cents is an internal ledger.
--
-- Writes go through the API pool (service role) only and are gated behind
-- GIFT_CARDS_ENABLED (default '0'); while off nothing persists. The card code is an
-- opaque GIFT-XXXX-XXXX handle (letters + 2-9, no card-shaped digit runs).
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion. Does not enable charging, deletion, delivery, QBO, or webhooks.

create table if not exists gift_cards (
  code text primary key check (code ~ '^GIFT-[A-Z2-9]{4}-[A-Z2-9]{4}$'),
  brand text not null check (brand in ('LVLUP', 'GO NINJA')),
  -- Stored value, an internal ledger in cents — never a charge amount.
  amount_cents integer not null check (amount_cents >= 0 and amount_cents <= 1000000),
  balance_cents integer not null check (balance_cents >= 0 and balance_cents <= 1000000),
  recipient text,
  note text,
  from_name text,
  email text,
  status text not null default 'active' check (status in ('active', 'void')),
  issued_at timestamptz not null default now(),
  created_by text
);

-- The per-card ledger (issue + each redemption). amount_cents is positive on issue
-- and negative on redeem, mirroring the client history rows.
create table if not exists gift_card_transactions (
  id uuid primary key default gen_random_uuid(),
  card_code text not null references gift_cards (code) on delete cascade,
  kind text not null check (kind in ('issue', 'redeem')),
  amount_cents integer not null,
  memo text,
  created_by text,
  created_at timestamptz not null default now()
);

create index if not exists gift_card_transactions_card_idx
  on gift_card_transactions (card_code, created_at);

comment on table gift_cards is
  'Stored-value gift cards (internal balance ledger, NOT a charge). Written only by the API pool (service role), gated by GIFT_CARDS_ENABLED. No card/gateway data — balance_cents is an internal ledger; the card purchase payment is a separate, out-of-scope step.';

alter table gift_cards enable row level security;
alter table gift_card_transactions enable row level security;
