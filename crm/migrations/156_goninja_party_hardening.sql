-- Go Ninja party hardening: overlap-free 105-minute slots, inactive extra
-- packages, 15-minute hold expiry, host phone, and location-accurate templates.
--
-- Numbered 156. Latest file on main before this change is 155.
-- Additive and idempotent. Do not apply this file to a live database.
-- Unbooked phantom 120-minute weekend slots are marked inactive. A slot that
-- already has a booking is left alone. Message templates stay enabled = false.
-- No card is charged and no message is sent by this file.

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
  check (status in ('open', 'held', 'closed', 'inactive'));

alter table party_slots add column if not exists held_at timestamptz;

comment on column party_slots.status is
  'open is bookable. held is reserved for one unpaid booking. closed is that exact date and time after payment. inactive is a retired overlapping window.';
comment on column party_slots.held_at is
  'When the current hold started. A held slot older than 15 minutes returns to open.';

alter table party_bookings add column if not exists host_phone text not null default '';
alter table party_bookings add column if not exists held_at timestamptz;
alter table party_bookings add column if not exists refund_status text not null default '';
alter table party_bookings add column if not exists refund_txn_id text;

comment on column party_bookings.host_phone is
  'Host phone collected at hold. Staff roster only. Public RSVP pages do not read it.';

-- Extra packages stay in the table and go inactive. The base Ninja Party stays active.
update party_packages
   set active = false
 where location_id in ('goninjaW', 'goninjaV')
   and name in ('Ninja Party Plus', 'Ultimate Ninja Party')
   and active = true;

update party_packages
   set price_cents = 29900, deposit_cents = 0, duration_min = 105, guest_capacity = 25, active = true
 where location_id = 'goninjaW' and name = 'Ninja Party';

update party_packages
   set price_cents = 27900, deposit_cents = 0, duration_min = 105, guest_capacity = 25, active = true
 where location_id = 'goninjaV' and name = 'Ninja Party';

-- Retire unbooked 120-minute weekend windows that collide with the 105-minute
-- starts (Sat/Sun 10:45, 1:00, 3:15). Booked rows stay as they are.
update party_slots s
   set status = 'inactive', held_at = null
 where s.location_id in ('goninjaW', 'goninjaV')
   and s.status in ('open', 'held')
   and extract(dow from (s.starts_at at time zone 'America/Chicago')) in (0, 6)
   and to_char(s.starts_at at time zone 'America/Chicago', 'HH24:MI') in ('11:00', '14:00')
   and s.ends_at - s.starts_at >= interval '120 minutes'
   and s.ends_at - s.starts_at < interval '121 minutes'
   and not exists (
     select 1 from party_bookings b
      where b.slot_id = s.id
        and coalesce(b.status, 'booked') <> 'cancelled'
   );

-- Location-accurate copy. Existing placeholder rows are rewritten. enabled stays false.
update party_message_templates
   set subject = 'Your party at {{school}}',
       body = E'{{partyName}}\n{{when}}\n{{address}}\n\nShare the RSVP page: {{shortLink}}\nSee who has RSVP''d: {{hostLink}}\n\n{{headcountFaq}}\n\n{{socks}}\n{{dropoff}}\n\n{{tipLine}}\n\n{{seating}}\n{{parking}}',
       enabled = false
 where location_id in ('goninjaW', 'goninjaV')
   and kind = 'confirmation';

update party_message_templates
   set subject = 'Party reminder from {{school}}',
       body = E'{{partyName}} is in about a week.\n{{when}}\n{{address}}\n\n{{shortLink}}\n{{hostLink}}\n\n{{headcountFaq}}\n{{socks}}',
       enabled = false
 where location_id in ('goninjaW', 'goninjaV')
   and kind = 'reminder_7d';

update party_message_templates
   set subject = 'Party reminder from {{school}}',
       body = E'{{partyName}} is tomorrow.\n{{when}}\n{{address}}\n\n{{shortLink}}\n{{hostLink}}\n\n{{headcountFaq}}\n{{socks}}\n{{dropoff}}',
       enabled = false
 where location_id in ('goninjaW', 'goninjaV')
   and kind = 'reminder_1d';

update party_message_templates
   set subject = 'Thank you from {{school}}',
       body = E'Thank you for celebrating with {{school}}.\n\n{{tipLine}}\n\nAdd a gratuity: {{tipLink}}',
       enabled = false
 where location_id in ('goninjaW', 'goninjaV')
   and kind = 'thank_you';

update party_message_templates
   set subject = 'You are on the list for {{partyName}}',
       body = E'You are on the list for {{partyName}} at {{school}}.\n{{when}}\n{{address}}\n\n{{socks}}\n{{dropoff}}\n\nThe RSVP page is {{shortLink}}.',
       enabled = false
 where location_id in ('goninjaW', 'goninjaV')
   and kind = 'rsvp_guest';

insert into party_message_templates (location_id, kind, subject, body, enabled)
select l.loc, t.kind, t.subject, t.body, false
from (values ('goninjaW'), ('goninjaV')) as l(loc)
cross join (values
  ('confirmation', 'Your party at {{school}}', E'{{partyName}}\n{{when}}\n{{address}}\n\nShare the RSVP page: {{shortLink}}\nSee who has RSVP''d: {{hostLink}}\n\n{{headcountFaq}}\n\n{{socks}}\n{{dropoff}}\n\n{{tipLine}}\n\n{{seating}}\n{{parking}}'),
  ('reminder_7d', 'Party reminder from {{school}}', E'{{partyName}} is in about a week.\n{{when}}\n{{address}}\n\n{{shortLink}}\n{{hostLink}}\n\n{{headcountFaq}}\n{{socks}}'),
  ('reminder_1d', 'Party reminder from {{school}}', E'{{partyName}} is tomorrow.\n{{when}}\n{{address}}\n\n{{shortLink}}\n{{hostLink}}\n\n{{headcountFaq}}\n{{socks}}\n{{dropoff}}'),
  ('thank_you', 'Thank you from {{school}}', E'Thank you for celebrating with {{school}}.\n\n{{tipLine}}\n\nAdd a gratuity: {{tipLink}}'),
  ('rsvp_guest', 'You are on the list for {{partyName}}', E'You are on the list for {{partyName}} at {{school}}.\n{{when}}\n{{address}}\n\n{{socks}}\n{{dropoff}}\n\nThe RSVP page is {{shortLink}}.')
) as t(kind, subject, body)
where exists (select 1 from locations loc2 where loc2.id = l.loc)
  and not exists (
    select 1 from party_message_templates existing
    where existing.location_id = l.loc and existing.kind = t.kind
  );

alter table party_slots enable row level security;
alter table party_packages enable row level security;
alter table party_bookings enable row level security;
alter table party_message_templates enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_owner') then
    execute 'alter table party_slots owner to crm_owner';
    execute 'alter table party_packages owner to crm_owner';
    execute 'alter table party_bookings owner to crm_owner';
    execute 'alter table party_message_templates owner to crm_owner';
  end if;
end $$;
