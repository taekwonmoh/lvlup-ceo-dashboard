-- Undo 318. Puts back the template copy from 157. enabled stays false.
-- Safe to run twice. Sends nothing.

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

delete from schema_migrations where name = '318_party_host_email_templates.sql';
