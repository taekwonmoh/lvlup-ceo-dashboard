-- Go Ninja party flow: one booking per slot, pay in full, RSVP page, short link,
-- tips, staff roster fields, append-only activity, message templates, and
-- reschedule/cancel requests.
--
-- Numbered 146. Additive. Do not apply this file to a live database.
-- charged stays false. Message templates are inserted with enabled = false.
-- No card is charged and no message is sent by this file.

-- Slot status gains "held" for a reserved, unpaid time. booked is still not a
-- slot status. A paid party closes that one slot.

do $$
declare cname text;
begin
  for cname in
    select c.conname
      from pg_constraint c
     where c.conrelid = 'public.party_slots'::regclass
       and c.contype = 'c'
       and pg_get_constraintdef(c.oid) ilike '%status%'
  loop
    execute format('alter table party_slots drop constraint %I', cname);
  end loop;
end $$;

alter table party_slots add constraint party_slots_status_chk
  check (status in ('open', 'held', 'closed'));

comment on column party_slots.status is
  'open is bookable. held is reserved for one unpaid booking. closed is that exact date and time after payment. A series is never edited in place.';

-- Details can arrive after the slot is held, so the package is filled in then.
alter table party_bookings alter column package_id drop not null;

alter table party_bookings add column if not exists flow_state text not null default 'booked';
alter table party_bookings drop constraint if exists party_bookings_flow_state_chk;
alter table party_bookings add constraint party_bookings_flow_state_chk
  check (flow_state in ('booked', 'paid', 'rsvp_open'));

alter table party_bookings add column if not exists details_complete boolean not null default false;
alter table party_bookings add column if not exists theme text not null default '';
alter table party_bookings add column if not exists allergies text not null default '';
alter table party_bookings add column if not exists notes text not null default '';
alter table party_bookings add column if not exists host_last text not null default '';
alter table party_bookings add column if not exists public_url text;
alter table party_bookings add column if not exists short_url text;
alter table party_bookings add column if not exists short_alias text;
alter table party_bookings add column if not exists short_status text;
alter table party_bookings add column if not exists short_target text;
alter table party_bookings add column if not exists sandbox_txn_id text;
alter table party_bookings add column if not exists party_price_cents integer not null default 0;
alter table party_bookings add column if not exists tax_cents integer not null default 0;
alter table party_bookings add column if not exists fee_cents integer not null default 0;
alter table party_bookings add column if not exists assigned_staff_id uuid;
alter table party_bookings add column if not exists assigned_staff_name text not null default '';
alter table party_bookings add column if not exists rsvp_opened_at timestamptz;
alter table party_bookings add column if not exists flow_json jsonb;

comment on column party_bookings.flow_json is
  'Snapshot of the party flow (guests, tips, activity, short link). The worker rewrites this row. It is not a second party model.';

alter table party_bookings drop constraint if exists party_bookings_short_status_chk;
alter table party_bookings add constraint party_bookings_short_status_chk
  check (short_status is null or short_status in ('verified', 'fallback', 'mismatch'));

do $$ begin
  alter table party_bookings
    add constraint party_bookings_assigned_staff_fk
    foreign key (assigned_staff_id) references staff_users (id);
exception when duplicate_object then null;
end $$;

create unique index if not exists party_bookings_short_alias_uidx
  on party_bookings (short_alias) where short_alias is not null;

comment on column party_bookings.short_alias is
  'goninja.live alias from the host last name and MMDD. Frozen if the child name changes.';
comment on column party_bookings.flow_state is
  'booked, then paid, then rsvp_open. The slot row is a separate record for that start time.';
comment on column party_bookings.sandbox_txn_id is
  'Authorize.net sandbox transaction id. Live charges are refused. charged stays false.';

-- Base party price: Waunakee $299, Verona $279. Paid in full, no deposit.
-- 105-minute slot. Guest cap 25.
update party_packages
   set price_cents = 29900, deposit_cents = 0, duration_min = 105, guest_capacity = 25
 where location_id = 'goninjaW' and name = 'Ninja Party';

update party_packages
   set price_cents = 27900, deposit_cents = 0, duration_min = 105, guest_capacity = 25
 where location_id = 'goninjaV' and name = 'Ninja Party';

update party_packages
   set deposit_cents = 0, duration_min = 105
 where location_id in ('goninjaW', 'goninjaV')
   and name in ('Ninja Party Plus', 'Ultimate Ninja Party');

-- Standard preview windows: Friday 6:15 PM, weekend 10:45 / 1:00 / 3:15.
-- 105 minutes. Idempotent. Does not rewrite a slot that already has a booking.
insert into party_slots (location_id, starts_at, ends_at, status)
select l.loc,
       (s.day || ' ' || s.start_t)::timestamptz,
       (s.day || ' ' || s.end_t)::timestamptz,
       'open'
from (values
  ('2027-05-14', '18:15:00-05', '20:00:00-05'),
  ('2027-05-15', '10:45:00-05', '12:30:00-05'),
  ('2027-05-15', '13:00:00-05', '14:45:00-05'),
  ('2027-05-15', '15:15:00-05', '17:00:00-05'),
  ('2027-05-16', '10:45:00-05', '12:30:00-05'),
  ('2027-05-16', '13:00:00-05', '14:45:00-05'),
  ('2027-05-16', '15:15:00-05', '17:00:00-05'),
  ('2027-05-21', '18:15:00-05', '20:00:00-05'),
  ('2027-05-22', '10:45:00-05', '12:30:00-05'),
  ('2027-05-22', '13:00:00-05', '14:45:00-05'),
  ('2027-05-22', '15:15:00-05', '17:00:00-05')
) as s(day, start_t, end_t)
cross join (values ('goninjaW'), ('goninjaV')) as l(loc)
where exists (select 1 from locations loc2 where loc2.id = l.loc)
  and not exists (
    select 1 from party_slots ps
    where ps.location_id = l.loc
      and ps.starts_at = (s.day || ' ' || s.start_t)::timestamptz
  );

alter table party_rsvps add column if not exists counts_toward_cap boolean not null default true;
alter table party_rsvps add column if not exists participant_role text not null default 'participant';
alter table party_rsvps add column if not exists lead_id uuid;

alter table party_rsvps drop constraint if exists party_rsvps_participant_role_chk;
alter table party_rsvps add constraint party_rsvps_participant_role_chk
  check (participant_role in ('participant', 'toddler'));

do $$ begin
  alter table party_rsvps
    add constraint party_rsvps_lead_fk
    foreign key (lead_id) references leads (id);
exception when duplicate_object then null;
end $$;

create table if not exists party_tips (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references party_bookings (id),
  staff_user_id uuid,
  staff_name text not null,
  amount_cents integer not null check (amount_cents > 0 and amount_cents <= 100000),
  percent integer,
  party_price_cents integer not null check (party_price_cents >= 0),
  sandbox_txn_id text,
  charged boolean not null default false check (charged = false),
  created_at timestamptz not null default now(),
  check (percent is null or percent between 1 and 100)
);

do $$ begin
  alter table party_tips
    add constraint party_tips_staff_fk
    foreign key (staff_user_id) references staff_users (id);
exception when duplicate_object then null;
end $$;

comment on table party_tips is
  'Gratuity after the party starts. A separate ledger row for the assigned staff. Never added into the party price. charged stays false.';

create table if not exists party_activity (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references party_bookings (id),
  kind text not null,
  summary text not null,
  created_at timestamptz not null default now()
);

comment on table party_activity is
  'Append-only party log: emails queued, edits, RSVPs, tips, change requests. Rows are not updated.';

create table if not exists party_change_requests (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references party_bookings (id),
  kind text not null check (kind in ('reschedule', 'cancel')),
  to_slot_id uuid references party_slots (id),
  status text not null default 'pending' check (status in ('pending', 'approved', 'denied')),
  refund_mode text not null default 'staff_approval',
  automatic_refund boolean not null default false check (automatic_refund = false),
  created_at timestamptz not null default now()
);

comment on table party_change_requests is
  'Host reschedule or cancel. Default refund_mode is staff_approval. automatic_refund cannot be true in this migration.';

create table if not exists party_refund_config (
  id smallint primary key default 1 check (id = 1),
  mode text not null default 'staff_approval' check (mode in ('staff_approval')),
  automatic_refund boolean not null default false check (automatic_refund = false)
);

insert into party_refund_config (id) values (1) on conflict (id) do nothing;

create table if not exists party_message_templates (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  kind text not null check (kind in ('confirmation', 'reminder_7d', 'reminder_1d', 'thank_you', 'rsvp_guest')),
  subject text not null,
  body text not null,
  enabled boolean not null default false,
  unique (location_id, kind)
);

comment on table party_message_templates is
  'Per-school party copy. enabled defaults false. The worker does not send unless PARTY_MESSAGES and EMAIL_DELIVERY_ENABLED are both 1. PARTY_MESSAGES is not a Worker setting.';

insert into party_message_templates (location_id, kind, subject, body, enabled)
select l.loc, t.kind, t.subject, t.body, false
from (values
  ('goninjaW'),
  ('goninjaV')
) as l(loc)
cross join (values
  ('confirmation', 'Your party at {{school}}', E'{{partyName}}\n{{when}}\n\n{{shortLink}}\n\n{{headcountFaq}}\n\n{{tipLine}}\n\n{{seating}}\n{{parking}}'),
  ('reminder_7d', 'Party reminder from {{school}}', E'{{partyName}} is in about a week.\n{{when}}\n\n{{shortLink}}\n\n{{headcountFaq}}'),
  ('reminder_1d', 'Party reminder from {{school}}', E'{{partyName}} is tomorrow.\n{{when}}\n\n{{shortLink}}\n\n{{headcountFaq}}'),
  ('thank_you', 'Thank you from {{school}}', E'Thank you for celebrating with {{school}}.\n\n{{tipLine}}\n\nAdd a gratuity: {{tipLink}}'),
  ('rsvp_guest', 'Thanks for celebrating with us', 'Thanks for celebrating with us at {{school}}. {{partyName}} is on the list.')
) as t(kind, subject, body)
where exists (select 1 from locations loc2 where loc2.id = l.loc)
  and not exists (
    select 1 from party_message_templates existing
    where existing.location_id = l.loc and existing.kind = t.kind
  );

alter table party_tips enable row level security;
alter table party_activity enable row level security;
alter table party_change_requests enable row level security;
alter table party_refund_config enable row level security;
alter table party_message_templates enable row level security;
