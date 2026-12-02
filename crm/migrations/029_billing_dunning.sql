-- Dunning / retry ladder for failed recurring tuition charges.
--
-- One row per membership per period (unique on membership_id, invoice_number):
-- the retry ladder state driven by src/dunning-run.ts off the outcomes of the
-- gated recurring charge run (028 billing_charge_runs / recurring-billing.ts).
-- Dunning never charges anything itself; it only tracks which periods are still
-- retrying, when the next retry is due, and whether the membership has slipped to
-- past_due. No comms are sent (that is a later item).
--
-- Posture mirrors billing_charge_runs (028) / billing_shadow_runs (006): the run
-- is the only writer and clients never write it through the API — RLS is enabled
-- with no client policy, so only the service role can touch it. membership_id is
-- stored as text (like the jsonb membership ids in billing_charge_runs) rather
-- than FK'd, so a dunning row survives independently of membership-row churn;
-- location_id references locations(id) like the charge-run merchant id.
create table if not exists billing_dunning (
  id uuid primary key default gen_random_uuid(),
  membership_id text not null,
  location_id text not null references locations (id),
  invoice_number text not null,
  attempt int not null,
  first_failed_on date not null,
  last_attempt_on date not null,
  next_retry_on date,
  status text not null,
  membership_status text not null,
  last_gateway_code text,
  resolved_at date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (membership_id, invoice_number)
);

-- Open records are the ones a run re-selects for retry; index that hot path.
create index if not exists billing_dunning_open_due_idx
  on billing_dunning (next_retry_on)
  where status = 'open';

-- RLS mirrors billing_charge_runs: locked to the service role (no client policy).
alter table billing_dunning enable row level security;
