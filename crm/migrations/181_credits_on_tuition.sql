-- Credits on tuition. The credit ledger is still tuition_credits and tuition_credit_events
-- (008). This lets a credit be for one chosen payment, records which bill used it and when it
-- was given back, and keeps the credit next to the amount on the bill.
--
-- Numbered 181. Additive and idempotent. Safe to apply while the Worker from before it is
-- live: every new column is optional or has a default, and that Worker writes none of them.
-- Charges nothing and changes no bill.

alter table tuition_credits add column if not exists schedule_id uuid references imported_billing_schedules (id);
alter table tuition_credits add column if not exists due_on date;
alter table tuition_credits add column if not exists request_key uuid;
alter table tuition_credits add column if not exists voided_at timestamptz;
alter table tuition_credits add column if not exists voided_by text;
alter table tuition_credits add column if not exists void_reason text;

alter table tuition_credits drop constraint if exists tuition_credits_one_payment_chk;
alter table tuition_credits add constraint tuition_credits_one_payment_chk check ((schedule_id is null) = (due_on is null));
alter table tuition_credits drop constraint if exists tuition_credits_void_reason_chk;
alter table tuition_credits add constraint tuition_credits_void_reason_chk check (void_reason is null or char_length(void_reason) <= 300);

create unique index if not exists tuition_credits_request_key_uidx on tuition_credits (request_key) where request_key is not null;
create index if not exists tuition_credits_schedule_idx on tuition_credits (schedule_id) where schedule_id is not null;

comment on column tuition_credits.schedule_id is
  'Set with due_on when the credit is for one chosen tuition payment. Otherwise it is for the student in member_id, or for the whole family when that is null.';
comment on column tuition_credits.due_on is
  'The bill date of the chosen payment. If that payment is skipped, the credit goes to the next one on the same schedule.';
comment on column tuition_credits.request_key is
  'Made by the screen for one press of the button, so a second press does not add a second credit.';

alter table tuition_credit_events add column if not exists schedule_id uuid references imported_billing_schedules (id);
alter table tuition_credit_events add column if not exists bill_date date;
alter table tuition_credit_events drop constraint if exists tuition_credit_events_action_check;
alter table tuition_credit_events add constraint tuition_credit_events_action_check
  check (action in ('issued', 'adjusted', 'applied', 'returned', 'voided'));

create index if not exists tuition_credit_events_bill_idx on tuition_credit_events (schedule_id, bill_date) where schedule_id is not null;

comment on column tuition_credit_events.schedule_id is
  'With bill_date: the tuition bill that used the credit (applied) or gave it back (returned).';

alter table recurring_billing_items add column if not exists credit_cents integer not null default 0;
alter table recurring_billing_items drop constraint if exists recurring_billing_items_credit_chk;
alter table recurring_billing_items add constraint recurring_billing_items_credit_chk check (credit_cents >= 0);

comment on column recurring_billing_items.credit_cents is
  'Credit used on this bill. amount_cents is what was left to collect after it, before the card fee.';

-- The same roles as 008.
do $$ begin
  execute 'grant select on tuition_credits, tuition_credit_events to crm_app';
exception when undefined_object then null;
end $$;
