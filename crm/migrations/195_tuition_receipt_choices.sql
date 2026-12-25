-- Who wants an email each time tuition is paid, what happened to each receipt, and email
-- addresses that no longer work.
--
-- The choice belongs to the email a parent signs in with, so two parents of one family can
-- choose differently. No row means off, so it starts off for every family, old and new.
--
-- A bounced address is kept in message_suppressions with its own reason. It is not an opt-out:
-- a family that unsubscribed from marketing still gets the notice that a payment was declined,
-- and only an address that does not exist holds that notice back.
--
-- Every one-time purchase and its refund emails a receipt. manual_payments.receipt_status says
-- what happened to it. Rows from before this file say 'before' and are never emailed by themselves.
-- The per-school switch in payment_receipt_settings no longer decides anything.
--
-- Numbered 195. Additive and idempotent. Safe to apply before the new Worker, and only that
-- Worker reads it. Charges nothing and sends nothing.

create table if not exists tuition_receipt_choices (
  -- Lower case, like the sign-in.
  email text primary key check (email = lower(btrim(email)) and char_length(email) <= 200),
  wants boolean not null,
  updated_at timestamptz not null default now(),
  updated_by text not null
);

comment on table tuition_receipt_choices is
  'Parents who turned tuition receipts by email on or off, by sign-in email. No row means off. Declined payment notices never read this.';

-- Rows already here become 'before'. A new row starts empty.
alter table manual_payments add column if not exists receipt_status text default 'before';
alter table manual_payments alter column receipt_status drop default;

comment on column manual_payments.receipt_status is
  'What happened to the emailed receipt: sent, off (receipt emails are off for the whole CRM), not_asked (tuition, and no parent turned receipts on), no_email, bounced, not_sent, or before (older than migration 195). Null: not looked at yet. On a return: the notice that the bank sent the payment back.';

-- Tuition written down on a profile is one month, unless staff said it was paid once, like a year.
alter table manual_payments add column if not exists tuition_paid_once boolean not null default false;

comment on column manual_payments.tuition_paid_once is
  'Staff said this tuition was paid once, not for one month. Its receipt always goes out, like any one-time purchase.';

alter table message_suppressions drop constraint if exists message_suppressions_reason_check;
alter table message_suppressions add constraint message_suppressions_reason_check
  check (reason in ('sms_stop', 'email_unsubscribe', 'manual', 'bounced'));

comment on column recurring_billing_items.notification_status is
  'What happened to the email about the last try: sent, not_asked (a receipt nobody turned on), no_email, bounced, disabled, skipped, failed, or late (the run stopped, and staff were asked to call). Null: not looked at yet.';

alter table tuition_receipt_choices enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon')
     and exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table tuition_receipt_choices from anon, authenticated';
  end if;
end $$;
