-- Daily billing engine: start dates, late limit, retries, unclear charges, CRM-owned
-- bill dates and amounts, future-dated plan changes, and a log of the daily jobs.
--
-- Numbered 171. Latest file on main before this change is 170.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Safe to apply before the Worker is deployed: every new column has a default or is
-- null, and the checks only allow more than they did.
--
-- Billing stays off. recurring_billing_config.enabled and dry_run are not touched. Every
-- school's own tuition switch starts off, and a school with no billing_start_on is never
-- charged by the daily run.

-- Per school. merchant_accounts uses goninja_waunakee and goninja_verona for Go Ninja.
alter table merchant_accounts add column if not exists billing_start_on date;
alter table merchant_accounts add column if not exists tuition_billing_on boolean not null default false;
alter table merchant_accounts add column if not exists billing_day_cap_cents integer
  check (billing_day_cap_cents is null or billing_day_cap_cents > 0);
comment on column merchant_accounts.billing_start_on is
  'First bill date the CRM may charge at this school. Null means the daily run never charges it. Earlier dates were GymDesk''s to collect.';
comment on column merchant_accounts.tuition_billing_on is
  'Whether the daily run collects tuition at this school. Off until the owner turns it on. It does not touch the register or one-off charges. billing_paused stops those too.';
comment on column merchant_accounts.billing_day_cap_cents is
  'Most the daily run may charge at this school in one day. Null means no limit.';

alter table recurring_billing_config add column if not exists max_days_late integer not null default 5
  check (max_days_late between 0 and 60);
alter table recurring_billing_config add column if not exists retry_days text not null default '3,7'
  check (retry_days ~ '^[0-9]{1,2}(,[0-9]{1,2}){0,3}$');
alter table recurring_billing_config add column if not exists decline_notices boolean not null default false;
alter table recurring_billing_config add column if not exists finish_memberships boolean not null default false;
comment on column recurring_billing_config.finish_memberships is
  'Whether the morning job ends holds and cancellations whose day came. Off until the owner has looked at the list and turned it on.';
comment on column recurring_billing_config.max_days_late is
  'A bill later than this waits for a person instead of being charged.';
comment on column recurring_billing_config.retry_days is
  'Days after the first decline to try again.';
comment on column recurring_billing_config.decline_notices is
  'Email or text the family when a daily charge is declined. Off until the owner turns it on. The Worker''s own notice switches still have to be on.';

alter table imported_billing_schedules add column if not exists source text not null default 'gymdesk'
  check (source in ('gymdesk', 'crm'));
alter table imported_billing_schedules add column if not exists crm_date_owned boolean not null default false;
alter table imported_billing_schedules add column if not exists crm_amount_owned boolean not null default false;
alter table imported_billing_schedules add column if not exists crm_billed_through_on date;
alter table imported_billing_schedules add column if not exists family_count integer;
comment on column imported_billing_schedules.source is
  'gymdesk rows come from the export. crm rows were made here for members who joined here, and an import never touches them.';
comment on column imported_billing_schedules.crm_date_owned is
  'The CRM set or moved crm_next_bill_on, so an import must leave it alone.';
comment on column imported_billing_schedules.crm_amount_owned is
  'The CRM set the amount, school, and plan (a transfer or a plan change), so an import must leave them alone.';
comment on column imported_billing_schedules.crm_billed_through_on is
  'Latest bill date the CRM has claimed, settled, or closed.';
comment on column imported_billing_schedules.family_count is
  'Active memberships in the family when the amount was last set. A different count now means a sibling discount may need a look.';
-- When GymDesk's list first and last had this line. A new line for a student whose other line
-- dropped off the list is usually the same tuition under a new plan name.
alter table imported_billing_schedules add column if not exists gymdesk_first_seen_at timestamptz not null default now();
alter table imported_billing_schedules add column if not exists gymdesk_seen_at timestamptz not null default now();
alter table imported_billing_schedules add column if not exists gymdesk_missing_at timestamptz;
comment on column imported_billing_schedules.gymdesk_seen_at is
  'The last load that listed this line, or the day staff said it is a separate plan.';
comment on column imported_billing_schedules.gymdesk_missing_at is
  'The first load of the member or the school that no longer listed this line. Null while GymDesk still lists it. A line first seen after gymdesk_seen_at is held with this one until a person looks.';
create index if not exists imported_billing_schedules_due_idx
  on imported_billing_schedules (coalesce(crm_next_bill_on, gymdesk_next_bill_on)) where schedule_status = 'active';
create index if not exists imported_billing_schedules_membership_idx
  on imported_billing_schedules (membership_id) where membership_id is not null;

-- "Are GymDesk payments loaded up to the start date?" is asked for every family in a run.
create index if not exists imported_payments_school_day_idx on imported_payments (location_id, paid_on);

alter table recurring_billing_runs add column if not exists location_ids text[];
alter table recurring_billing_runs add column if not exists lines jsonb not null default '[]'::jsonb;
alter table recurring_billing_runs add column if not exists leftover_count integer not null default 0;
alter table recurring_billing_runs add column if not exists unconfirmed_count integer not null default 0;
comment on column recurring_billing_runs.lines is
  'What this run did with each member: ids, amounts, and a reason code. No names and no card details.';

alter table recurring_billing_items add column if not exists attempt_count integer not null default 0
  check (attempt_count between 0 and 9);
alter table recurring_billing_items add column if not exists first_failed_on date;
alter table recurring_billing_items add column if not exists retry_on date;
alter table recurring_billing_items add column if not exists needs_staff boolean not null default false;
alter table recurring_billing_items add column if not exists attempted_at timestamptz;
alter table recurring_billing_items add column if not exists payment_profile_id uuid;
alter table recurring_billing_items add column if not exists method_label text;
alter table recurring_billing_items add column if not exists settled_with jsonb not null default '[]'::jsonb
  check (jsonb_typeof(settled_with) = 'array');
alter table recurring_billing_items add column if not exists resolved_by text;
alter table recurring_billing_items add column if not exists resolved_at timestamptz;
alter table recurring_billing_items add column if not exists resolution_note text
  check (char_length(coalesce(resolution_note, '')) <= 300);
comment on column recurring_billing_items.needs_staff is
  'Nothing more happens to this bill until a person answers.';
comment on column recurring_billing_items.settled_with is
  'The payments that covered this bill: [{source, ref, cents}]. source is gymdesk (imported_payments.gymdesk_ref) or ledger (manual_payments.payment_ref). cents is how much was used here, so one check can cover siblings but no payment is used twice.';

alter table recurring_billing_items drop constraint if exists recurring_billing_items_status_check;
alter table recurring_billing_items add constraint recurring_billing_items_status_check check (status in (
  'planned', 'charged', 'declined', 'skipped', 'missing_profile', 'error', 'unconfirmed', 'settled', 'waived'
));

-- One membership is billed once for a date, even if two schedules point at it.
create unique index if not exists recurring_billing_items_membership_period_uidx
  on recurring_billing_items (membership_id, bill_date) where live_claim and membership_id is not null;
create index if not exists recurring_billing_items_open_idx
  on recurring_billing_items (status, retry_on) where status in ('planned', 'declined', 'error', 'unconfirmed') or needs_staff;
create index if not exists recurring_billing_items_settled_idx
  on recurring_billing_items (bill_date) where settled_with <> '[]'::jsonb;
create index if not exists recurring_billing_items_trans_idx
  on recurring_billing_items (gateway_transaction_id) where gateway_transaction_id is not null;

-- settled: another payment covered it. waived: staff closed it. Neither is owed.
alter table billing_charge_ledger drop constraint if exists billing_charge_ledger_status_check;
alter table billing_charge_ledger add constraint billing_charge_ledger_status_check
  check (status in ('pending', 'charged', 'failed', 'settled', 'waived'));

-- A plan or school change dated later waits here. The default marks every change made
-- by the older Worker as applied, because it applies them at once.
alter table membership_transfers add column if not exists applied_at timestamptz default now();
alter table membership_transfers add column if not exists amount_cents integer
  check (amount_cents is null or amount_cents >= 0);
create index if not exists membership_transfers_waiting_idx
  on membership_transfers (effective_on) where applied_at is null;
comment on column membership_transfers.applied_at is
  'When the membership was switched. Null means the change is waiting for effective_on.';
comment on column membership_transfers.amount_cents is 'The agreed price after the change.';

do $$ begin
  if not exists (select 1 from information_schema.columns where table_name = 'holds' and column_name = 'skipped_from') then
    alter table holds add column skipped_from date;
    -- A hold from before this change already pushed the bill date once. A date before
    -- the hold started says so, with nothing to go back to.
    update holds h set skipped_from = h.start_on - 1
      from membership_freezes f where f.hold_id = h.id and f.billing_mode = 'shift';
  end if;
end $$;
comment on column holds.skipped_from is
  'The bill date this hold moved. If the hold changes or ends early, billing goes back to this date and is worked out again.';

alter table declined_card_rescues add column if not exists recurring_item_id uuid;
comment on column declined_card_rescues.recurring_item_id is
  'The daily bill this case is about, so a retry charges the right one.';

create table if not exists job_runs (
  id uuid primary key default gen_random_uuid(),
  job text not null check (char_length(job) between 1 and 40),
  run_on date not null,
  status text not null default 'running' check (status in ('running', 'done', 'partial', 'failed')),
  attempts integer not null default 1,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  detail jsonb not null default '{}'::jsonb,
  unique (job, run_on)
);
comment on table job_runs is
  'One row per daily job and America/Chicago date. partial means some of the work was left for the next run. Counts and codes only, no names.';

alter table job_runs enable row level security;

-- Resuming a member from the Members list ended the hold but left the old end date on
-- the freeze, so an active student still looked frozen.
update membership_freezes f
   set end_on = greatest(h.end_on, f.start_on), indefinite = false, updated_at = now()
  from holds h
 where h.id = f.hold_id
   and h.status = 'ended'
   and f.status = 'ended'
   and h.end_on is not null
   and (f.end_on is null or f.end_on > greatest(h.end_on, f.start_on));

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on job_runs from anon, authenticated';
  end if;
end $$;
