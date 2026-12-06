-- Self-service "update your card" links — the backend behind a per-member secure link
-- that lets a member replace the payment card on file without a staff phone call.
--
-- Why: involuntary churn (a failed payment on an expired card) is the cheapest churn to
-- prevent. A staff member issues a tokenized link; the member opens it and updates their
-- card at the PROCESSOR's hosted form. This table stores ONLY the link's lifecycle and,
-- on completion, an opaque PROCESSOR reference (e.g. a gateway customer/profile id). It
-- NEVER stores a card number, CVV, or expiry — card data goes straight to the processor
-- and is never seen by this app. char-length + a strict charset keep the token opaque
-- and card-shaped digit runs out of the column.
--
-- Writes go through the API pool (service role) only and are gated behind
-- CARD_UPDATE_LINKS_ENABLED (default '0'); while off nothing persists and no processor is
-- called. Nothing here charges, authorizes, refunds, or sends — issuing a link is inert
-- until a certified go-live wires the processor's hosted tokenization form.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion. Does not enable charging, deletion, delivery, QBO, or webhooks.

create table if not exists card_update_links (
  -- Opaque URL-safe token (base64url of random bytes). Not card-shaped: letters, digits,
  -- - and _ only, and long enough that no 13-19 digit run can be a card number.
  token text primary key check (token ~ '^[A-Za-z0-9_-]{24,64}$'),
  member_id uuid not null references members (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'used', 'expired', 'void')),
  created_by text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  -- A PROCESSOR-side reference ONLY (opaque gateway customer/profile id), never a card
  -- number, CVV, or expiry. Null until a (gated, certified) completion records it.
  processor_ref text check (processor_ref is null or char_length(processor_ref) <= 128)
);

create index if not exists card_update_links_member_idx
  on card_update_links (member_id, created_at desc);

comment on table card_update_links is
  'Self-service card-update link lifecycle. Written only by the API pool (service role), gated by CARD_UPDATE_LINKS_ENABLED. Stores NO card data — processor_ref is an opaque gateway reference; card entry happens at the processor hosted form, never here. Issuing/completing a link charges nothing.';

alter table card_update_links enable row level security;
