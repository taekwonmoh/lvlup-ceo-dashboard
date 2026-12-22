-- Go Ninja party templates, cancel state, and slot release.
--
-- Numbered 157. Latest file on main before this change is 156.
-- Additive and idempotent. Do not apply this file to a live database.
-- Message templates stay enabled = false. No card is charged and no message
-- is sent by this file.

alter table party_bookings drop constraint if exists party_bookings_flow_state_chk;
alter table party_bookings add constraint party_bookings_flow_state_chk
  check (flow_state in ('booked', 'paid', 'rsvp_open', 'canceled'));

comment on column party_bookings.flow_state is
  'booked, then paid, then rsvp_open. canceled is a staff-approved cancellation. The slot row is a separate record for that start time.';

do $$
declare cname text;
begin
  for cname in
    select c.conname
      from pg_constraint c
     where c.conrelid = 'public.party_bookings'::regclass
       and c.contype = 'c'
       and pg_get_constraintdef(c.oid) ilike '%status%'
       and pg_get_constraintdef(c.oid) not ilike '%payment_status%'
       and pg_get_constraintdef(c.oid) not ilike '%flow_state%'
       and pg_get_constraintdef(c.oid) not ilike '%short_status%'
       and pg_get_constraintdef(c.oid) not ilike '%refund_status%'
  loop
    execute format('alter table party_bookings drop constraint %I', cname);
  end loop;
end $$;

alter table party_bookings add constraint party_bookings_status_chk
  check (status in ('booked', 'cancelled', 'canceled'));

drop index if exists party_bookings_one_slot;
create unique index party_bookings_one_slot
  on party_bookings (slot_id) where status not in ('cancelled', 'canceled');

-- Location-accurate copy. Existing rows are rewritten. enabled stays false.
update party_message_templates
   set subject = 'Your party at {{school}}',
       body = E'{{partyName}}\n{{when}}\n{{address}}\n\nShare the RSVP page:\n{{shortLink}}\nSee who has RSVP''d: {{hostLink}}\n\nWhat''s Included\n{{included}}\n\nBirthday Ninja Perks\n{{perks}}\n\nInvitation download:\n{{invitationLink}}\n\n{{headcountFaq}}\n\n{{socks}}\n{{dropoff}}\n\n{{tipLine}}\n\n{{seating}}\n{{parking}}\n\nCancellation policy\n{{cancelPolicy}}',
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
       body = E'Thank you for celebrating with {{school}}.\n\n{{tipLine}}',
       enabled = false
 where location_id in ('goninjaW', 'goninjaV')
   and kind = 'thank_you';

update party_message_templates
   set subject = 'You are on the list for {{partyName}}',
       body = E'You are on the list for {{partyName}} at {{school}}.\n{{when}}\n{{address}}\n\n{{socks}}\n{{guestDropoff}}\n\n{{shortLink}}',
       enabled = false
 where location_id in ('goninjaW', 'goninjaV')
   and kind = 'rsvp_guest';

insert into party_message_templates (location_id, kind, subject, body, enabled)
select l.loc, t.kind, t.subject, t.body, false
from (values ('goninjaW'), ('goninjaV')) as l(loc)
cross join (values
  ('confirmation', 'Your party at {{school}}', E'{{partyName}}\n{{when}}\n{{address}}\n\nShare the RSVP page:\n{{shortLink}}\nSee who has RSVP''d: {{hostLink}}\n\nWhat''s Included\n{{included}}\n\nBirthday Ninja Perks\n{{perks}}\n\nInvitation download:\n{{invitationLink}}\n\n{{headcountFaq}}\n\n{{socks}}\n{{dropoff}}\n\n{{tipLine}}\n\n{{seating}}\n{{parking}}\n\nCancellation policy\n{{cancelPolicy}}'),
  ('reminder_7d', 'Party reminder from {{school}}', E'{{partyName}} is in about a week.\n{{when}}\n{{address}}\n\n{{shortLink}}\n{{hostLink}}\n\n{{headcountFaq}}\n{{socks}}'),
  ('reminder_1d', 'Party reminder from {{school}}', E'{{partyName}} is tomorrow.\n{{when}}\n{{address}}\n\n{{shortLink}}\n{{hostLink}}\n\n{{headcountFaq}}\n{{socks}}\n{{dropoff}}'),
  ('thank_you', 'Thank you from {{school}}', E'Thank you for celebrating with {{school}}.\n\n{{tipLine}}'),
  ('rsvp_guest', 'You are on the list for {{partyName}}', E'You are on the list for {{partyName}} at {{school}}.\n{{when}}\n{{address}}\n\n{{socks}}\n{{guestDropoff}}\n\n{{shortLink}}')
) as t(kind, subject, body)
where exists (select 1 from locations loc2 where loc2.id = l.loc)
  and not exists (
    select 1 from party_message_templates existing
    where existing.location_id = l.loc and existing.kind = t.kind
  );

alter table party_bookings enable row level security;
alter table party_message_templates enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_owner') then
    execute 'alter table party_bookings owner to crm_owner';
    execute 'alter table party_message_templates owner to crm_owner';
  end if;
end $$;
