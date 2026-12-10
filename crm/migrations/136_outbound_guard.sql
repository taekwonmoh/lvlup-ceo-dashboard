-- Outbound guard: more message kinds, a masked original recipient, and a
-- looser idempotency rule.
--
-- A dropped or failed row does not consume the idempotency key. sent,
-- suppressed, and deferred still do. A test drop can be retried for the same
-- template, entity, and occurrence. A new occurrence is a different key.
--
-- original_masked stores a masked address such as j***@g***.com or ***-1234
-- when OUTBOUND_MODE is redirect. It is not a full address and not a number.
--
-- Additive. Numbered 136. Do not apply this file to a live database other than
-- the CRM database this Worker uses. Does not enable charging or delivery.

alter table outbound_message_log add column if not exists original_masked text;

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
    'broadcast', 'waiver_request'
  ));

drop index if exists outbound_message_log_once_idx;

create unique index if not exists outbound_message_log_once_idx
  on outbound_message_log (kind, channel, idempotency_key)
  where status in ('sent', 'suppressed', 'deferred');

comment on column outbound_message_log.original_masked is
  'Masked original recipient when a message is redirected. Not a full address.';
