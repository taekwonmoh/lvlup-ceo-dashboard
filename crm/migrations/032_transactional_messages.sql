-- Transactional-message idempotency ledger.
--
-- One row per transactional message the CRM has put (or tried to put) on the
-- wire: a payment receipt, a failed-payment notice, or a waiver request. It is
-- the record that stops a second nightly run — or a webhook that re-reports the
-- same decline — from double-sending the same receipt/notice to a family.
--
-- The key is (kind, idempotency_key): the idempotency_key is the charge's
-- transactionId for a receipt, the invoice+attempt for a failed-payment notice,
-- or the waiver link's token for a waiver request. Before a send the module
-- checks for a row with status 'sent'; after a successful send it records one.
-- A 'failed' row does NOT block a later retry (the next run may try again).
--
-- Leak-safe columns only: safe ids, the channel, a short reason CODE, and the
-- provider message id. NEVER a card number, a token, an email, or a phone number.
-- Clients never write this table through the API — only the transactional module
-- does (gated by AUTOMATION_DELIVERY_ENABLED, same as every send).
create table if not exists transactional_messages (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('receipt', 'payment_failed', 'waiver_request')),
  channel text not null check (channel in ('email', 'sms')),
  idempotency_key text not null,
  location_id text references locations (id),
  invoice_number text,
  status text not null check (status in ('sent', 'failed')),
  -- Short failure CODE on a 'failed' row (a CrmError.code), never a raw message.
  reason text,
  -- The provider's message id on a 'sent' row (non-sensitive handle).
  provider_message_id text,
  created_at timestamptz not null default now(),
  -- One SENT row per (kind, key). A failed attempt is a distinct row, so a retry
  -- that finally lands can still be recorded without colliding.
  unique (kind, idempotency_key, status)
);

-- RLS mirrors billing_charge_runs: locked to the service role (no client policy).
alter table transactional_messages enable row level security;
