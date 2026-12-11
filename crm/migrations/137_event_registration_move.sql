-- Move an event registration to another event without a new charge.
--
-- The registration id stays. event_id is updated. invoice_id, checkout_id,
-- family_id, member_id, and lead_id are left alone, so the paid booking stays
-- attached. A list-price difference is stored on the row for staff. Nothing
-- here charges, refunds, or sends mail.
--
-- events.cancelled_at marks an event that is not a transfer target.
-- audit_log.detail stores who moved it, from which event, and to which event.
-- outbound_message_log gains the registration_moved kind. Delivery stays off
-- until the existing flags are turned on.
--
-- Additive and idempotent. Numbered 137. Do not apply this file to Supabase
-- projects xxyndswrierztzdbjvrd or ywyvprxxtbosdfsydhrg, or to any other live
-- database. Do not deploy it. Performs no deletion.

alter table events add column if not exists cancelled_at timestamptz;

comment on column events.cancelled_at is
  'When set, the event is canceled and cannot be a transfer target. Null means it is still on the calendar.';

create index if not exists events_open_starts_idx
  on events (starts_on)
  where cancelled_at is null;

alter table event_registrations add column if not exists price_delta_cents integer;
alter table event_registrations add column if not exists price_note text;

alter table event_registrations drop constraint if exists event_registrations_price_note_len;
alter table event_registrations add constraint event_registrations_price_note_len
  check (price_note is null or char_length(price_note) <= 500);

comment on column event_registrations.price_delta_cents is
  'Target list price minus the list price of the event this registration left, in cents. Positive means the new event lists higher. A move never charges or refunds.';

comment on column event_registrations.price_note is
  'Staff note when a move changes the list price or seats someone on a full event. Empty when neither applies.';

alter table audit_log add column if not exists detail jsonb;

comment on column audit_log.detail is
  'Optional context for an audit row. A registration move stores fromEventId, toEventId, priceDeltaCents, and capacityOverride. No card data.';

alter table outbound_message_log drop constraint if exists outbound_message_log_kind_check;

do $$
declare cname text;
begin
  select con.conname into cname
    from pg_constraint con
   where con.conrelid = 'outbound_message_log'::regclass
     and con.contype = 'c'
     and pg_get_constraintdef(con.oid) like '%receipt%'
     and pg_get_constraintdef(con.oid) like '%staff_2fa%'
   limit 1;
  if cname is not null then
    execute format('alter table outbound_message_log drop constraint %I', cname);
  end if;
end $$;

alter table outbound_message_log add constraint outbound_message_log_kind_check
  check (kind in (
    'receipt', 'payment_failed', 'booking_confirmation', 'trial_confirmation', 'staff_2fa',
    'automation', 'class_reminder', 'dunning_notice', 'camp_confirmation', 'party_confirmation',
    'broadcast', 'waiver_request', 'registration_moved'
  ));
