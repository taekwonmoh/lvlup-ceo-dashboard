-- Inbound Authorize.net webhook events (receive-side reconciliation).
--
-- Authorize.net re-delivers webhooks, so every event is deduped on its
-- notificationId (unique). The inbound endpoint (src/authnet-webhook.ts) verifies
-- the X-ANET-Signature HMAC over the raw body, stores the event here, then
-- reconciles it against the recorded charge outcomes (028 billing_charge_runs /
-- recurring-billing.ts) and the dunning ladder (029 billing_dunning /
-- dunning-run.ts): a settlement confirms the matching charge, while a refund,
-- void, held, or eCheck return on a previously-charged period reopens dunning.
-- The endpoint charges nothing and makes no outbound gateway call — it only
-- records what the gateway reports and advances existing state.
--
-- Posture mirrors billing_charge_runs (028) / billing_dunning (029): the webhook
-- handler is the only writer and clients never write it through the API — RLS is
-- enabled with no client policy, so only the service role can touch it. trans_id
-- is the Authorize.net transaction id (payload.id) used to match the charge run;
-- it is stored as text and left nullable because some event types carry no
-- transaction. processed_at is set once reconciliation completes; a redelivered
-- notification_id is a no-op (the unique constraint turns the insert into a skip).
create table if not exists billing_webhook_events (
  id uuid primary key default gen_random_uuid(),
  notification_id text not null unique,
  event_type text not null,
  trans_id text,
  payload jsonb not null,
  received_at timestamptz not null default now(),
  processed_at timestamptz
);

-- Reconciliation looks a charge up by its Authorize.net transaction id; index it.
create index if not exists billing_webhook_events_trans_idx
  on billing_webhook_events (trans_id)
  where trans_id is not null;

-- RLS mirrors billing_charge_runs / billing_dunning: locked to the service role
-- (no client policy).
alter table billing_webhook_events enable row level security;
