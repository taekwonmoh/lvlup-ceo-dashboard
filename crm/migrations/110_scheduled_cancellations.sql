-- Future-dated membership cancellations and the hold/cancel approval queue.
--
-- A scheduled cancellation is a staff (or approved-request) date. Billing drafts
-- that start on or after effective_on are not created. The membership stays
-- pending_cancel until that date, then a staff/job execute sets it to cancelled
-- and clears next_bill_on. No notice-tuition invoice is created here: the
-- unpublished prorated-final draft stays off (prorate_final defaults false).
--
-- hold_cancel_requests is the CRM landing spot for lvlupma.com/hold-cancel.
-- The live form keeps writing Firebase until HOLD_CANCEL_CRM_ENABLED is '1'.
-- This migration does not read or write Firebase, GymDesk, or Authorize.net.
--
-- Notice defaults (overridable in the worker env, see scheduled-cancel.ts):
--   * 30 calendar days
--   * counted from the written request (America/Chicago), not from approval
--   * days already spent on hold are recorded and do not lengthen the clock
--   * a staff date may be later than the earliest date, never earlier
--
-- Additive. create table if not exists only. Do NOT apply this file to Supabase
-- project xxyndswrierztzdbjvrd, belfzlyvgjheudxhviyt, or any other live database.
-- Do NOT deploy. Local tests do not apply it. It enables no charging.

create table if not exists scheduled_cancellations (
  id uuid primary key default gen_random_uuid(),
  membership_id uuid not null references memberships (id),
  location_id text not null references locations (id),
  received_on date not null,
  earliest_completion_on date not null,
  effective_on date not null,
  status text not null default 'scheduled'
    check (status in ('scheduled', 'withdrawn', 'executed')),
  reason text,
  notice_days integer not null default 30
    check (notice_days >= 0 and notice_days <= 365),
  notice_anchor text not null default 'request'
    check (notice_anchor in ('request', 'approval')),
  prorate_final boolean not null default false,
  prior_hold_days integer not null default 0
    check (prior_hold_days >= 0),
  resume_status text,
  prior_ends_on date,
  source text not null default 'staff'
    check (source in ('staff', 'request')),
  request_id uuid,
  created_by text,
  updated_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  withdrawn_at timestamptz,
  executed_at timestamptz,
  check (earliest_completion_on >= received_on),
  check (effective_on >= earliest_completion_on)
);

create unique index if not exists scheduled_cancellations_open_idx
  on scheduled_cancellations (membership_id)
  where status = 'scheduled';

create index if not exists scheduled_cancellations_due_idx
  on scheduled_cancellations (effective_on)
  where status = 'scheduled';

create table if not exists hold_cancel_requests (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('hold', 'cancel')),
  membership_id uuid references memberships (id),
  location_id text not null references locations (id),
  received_on date not null,
  earliest_completion_on date,
  requested_on date,
  hold_end_on date,
  reason text,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'denied', 'withdrawn')),
  agreement_version text,
  agreement_accepted_at timestamptz,
  source text not null default 'hold-cancel-page',
  decided_by text,
  decided_at timestamptz,
  decision_note text,
  scheduled_cancellation_id uuid references scheduled_cancellations (id),
  hold_id uuid references holds (id),
  created_at timestamptz not null default now(),
  check (kind <> 'hold' or (requested_on is not null and hold_end_on is not null and hold_end_on >= requested_on)),
  check (kind <> 'cancel' or earliest_completion_on is not null)
);

create index if not exists hold_cancel_requests_queue_idx
  on hold_cancel_requests (location_id, status, created_at);

alter table scheduled_cancellations enable row level security;
alter table hold_cancel_requests enable row level security;

comment on table scheduled_cancellations is
  'Future cancel date for one membership. Drafts on or after effective_on are not created. Execute sets the membership to cancelled. No invoice.';
comment on table hold_cancel_requests is
  'Hold or cancel intake for the staff approval queue. Inert until HOLD_CANCEL_CRM_ENABLED. Does not write Firebase.';
