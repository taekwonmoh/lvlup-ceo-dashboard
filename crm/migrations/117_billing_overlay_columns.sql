-- Per-line billing identity and the 2027 rate beside GymDesk's current amount.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging.

alter table memberships add column if not exists gymdesk_subscription_id text;
alter table memberships add column if not exists anchor_day smallint;
alter table memberships drop constraint if exists memberships_anchor_day_chk;
alter table memberships add constraint memberships_anchor_day_chk
  check (anchor_day is null or anchor_day between 1 and 31);

alter table imported_billing_schedules add column if not exists gymdesk_subscription_id text;
alter table imported_billing_schedules add column if not exists rate_2027_cents integer;
alter table imported_billing_schedules add column if not exists rate_source text;
alter table imported_billing_schedules add column if not exists rate_effective_on date;

drop index if exists imported_billing_schedules_member_idx;
create unique index if not exists imported_billing_schedules_line_idx
  on imported_billing_schedules (
    location_id,
    gymdesk_member_id,
    (coalesce(gymdesk_subscription_id, plan_name || ':' || amount_cents::text))
  );

comment on column imported_billing_schedules.amount_cents is
  'GymDesk recurring amount in cents, kept for reconciliation. The 2027 amount is rate_2027_cents.';
comment on column memberships.anchor_day is
  'Day of month for monthly drafts. Each step clamps from this day, not from a short month.';
