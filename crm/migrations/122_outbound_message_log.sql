-- Outbound message log for email and SMS.
--
-- One row per delivery attempt on the go-live path: a receipt, a failed-payment
-- notice, a class or trial confirmation, or a staff sign-in code. The row records
-- the outcome (sent, dropped, deferred, suppressed, disabled, failed). It does
-- not store a sign-in code. A quiet-hours SMS keeps a payload until it is sent
-- or abandoned; that payload is service-role only.
--
-- While the Worker is parked or OUTBOUND_MODE is not live, a recipient who is
-- not on the allowlist is stored as status 'dropped' with reason 'allowlist'.
-- Delivery flags stay off until they are set to 1. This file does not flip them.
--
-- RLS is on with no client policy, matching message_suppressions and
-- transactional_messages. Only the service role (the API pool) reaches the table.
--
-- Seeds the six school email identities. Those mailboxes are placeholders on a
-- sending subdomain. RESEND_FROM_<SCHOOL> replaces one without editing this file.
-- No phone number is stored.
--
-- Additive. Numbered 122. 120 and 121 are the merchant-account migrations.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Performs no deletion. Does not enable charging or delivery.

create table if not exists outbound_message_log (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in (
    'receipt', 'payment_failed', 'booking_confirmation', 'trial_confirmation', 'staff_2fa'
  )),
  channel text not null check (channel in ('email', 'sms')),
  location_id text references locations (id),
  status text not null check (status in (
    'sent', 'dropped', 'deferred', 'suppressed', 'disabled', 'failed'
  )),
  reason text,
  provider_message_id text,
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 160),
  member_id uuid references members (id),
  not_before timestamptz,
  preview text check (
    preview is null or (
      char_length(preview) <= 240
      and preview !~* ('te' || 'l:')
      and preview !~* ('sm' || 's:')
    )
  ),
  payload jsonb,
  created_at timestamptz not null default now()
);

create index if not exists outbound_message_log_due_idx
  on outbound_message_log (not_before)
  where status = 'deferred';

create unique index if not exists outbound_message_log_once_idx
  on outbound_message_log (kind, channel, idempotency_key)
  where status in ('sent', 'dropped', 'suppressed', 'deferred');

comment on table outbound_message_log is
  'Outbound email and SMS log. One row per delivery attempt. RLS on, no client policy. A staff sign-in code is not stored. Quiet-hours SMS wait in payload until flush. Allowlist drops are status dropped / reason allowlist.';

alter table outbound_message_log enable row level security;

insert into location_email_senders (location_id, from_name, from_email, reply_to, active)
values
  ('waunakee', 'LVLUP Waunakee', 'waunakee@mail.lvlupma.com', 'waunakee@mail.lvlupma.com', true),
  ('eastmad', 'LVLUP East Madison', 'eastmad@mail.lvlupma.com', 'eastmad@mail.lvlupma.com', true),
  ('verona', 'LVLUP Verona', 'verona@mail.lvlupma.com', 'verona@mail.lvlupma.com', true),
  ('deforest', 'LVLUP DeForest', 'deforest@mail.lvlupma.com', 'deforest@mail.lvlupma.com', true),
  ('goninjaW', 'Go Ninja Waunakee', 'waunakee@mail.goninjama.com', 'waunakee@mail.goninjama.com', true),
  ('goninjaV', 'Go Ninja Verona', 'verona@mail.goninjama.com', 'verona@mail.goninjama.com', true)
on conflict (location_id) do nothing;

insert into system_emails (code, name, description)
select v.code, v.name, v.description
from (values
  ('trial_confirmation', 'Trial confirmation', 'Sent when a trial class is booked.'),
  ('staff_2fa', 'Staff sign-in code', 'One-time code for a staff sign-in.')
) as v(code, name, description)
where not exists (select 1 from system_emails s where s.code = v.code);
