-- Go Ninja party host email copy: drop the doubled headings, label both reminder links.
--
-- Numbered 319. Follows 317_party_host_emails.sql. 318 is self-booking emails on main.
-- Updates stored templates only. enabled stays false. Sends nothing.
-- Do not apply this file to a live database from this pull request.
-- {{address}} is filled at send time. Go Ninja Verona stays on Clarity Street:
-- 1155 Clarity Street, Suite 203, Verona, WI 53593. If a stored template or
-- settings value has that street without Suite 203, this file puts the suite back.
-- Undo: migrations/undo/319_party_host_email_templates.sql.

update party_message_templates
   set subject = 'Your party at {{school}}',
       body = E'{{partyName}}\n{{when}}\n{{address}}\n\nShare the RSVP page:\n{{shortLink}}\nSee who has RSVP''d: {{hostLink}}\n\n{{included}}\n\nBirthday Ninja Perks\n{{perks}}\n\nInvitation download:\n{{invitationLink}}\n\n{{headcountFaq}}\n\n{{socks}}\n{{dropoff}}\n\n{{tipLine}}\n\n{{seating}}\n{{parking}}\n\n{{cancelPolicy}}',
       enabled = false
 where location_id in ('goninjaW', 'goninjaV')
   and kind = 'confirmation';

update party_message_templates
   set subject = 'Party reminder from {{school}}',
       body = E'{{partyName}} is in about a week.\n{{when}}\n{{address}}\n\nRSVP page (share with guests):\n{{shortLink}}\nPrivate host page (guest list):\n{{hostLink}}\n\n{{headcountFaq}}\n{{socks}}',
       enabled = false
 where location_id in ('goninjaW', 'goninjaV')
   and kind = 'reminder_7d';

update party_message_templates
   set subject = 'Party reminder from {{school}}',
       body = E'{{partyName}} is tomorrow.\n{{when}}\n{{address}}\n\nRSVP page (share with guests):\n{{shortLink}}\nPrivate host page (guest list):\n{{hostLink}}\n\n{{headcountFaq}}\n{{socks}}\n{{dropoff}}',
       enabled = false
 where location_id in ('goninjaW', 'goninjaV')
   and kind = 'reminder_1d';

-- Keep Clarity Street. Add Suite 203 wherever the Verona street was stored without it.
update party_message_templates
   set body = replace(replace(body,
         '1155 Clarity Street, Verona, WI 53593',
         '1155 Clarity Street, Suite 203, Verona, WI 53593'),
         '1155 Clarity Street, Verona WI 53593',
         '1155 Clarity Street, Suite 203, Verona, WI 53593'),
       subject = replace(replace(subject,
         '1155 Clarity Street, Verona, WI 53593',
         '1155 Clarity Street, Suite 203, Verona, WI 53593'),
         '1155 Clarity Street, Verona WI 53593',
         '1155 Clarity Street, Suite 203, Verona, WI 53593')
 where location_id = 'goninjaV'
   and (body like '%1155 Clarity Street%' or subject like '%1155 Clarity Street%')
   and body not like '%Suite 203%'
   and subject not like '%Suite 203%';

do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'locations' and column_name = 'address'
  ) then
    update locations
       set address = '1155 Clarity Street, Suite 203, Verona, WI 53593'
     where id = 'goninjaV'
       and address is not null
       and address like '%Clarity Street%'
       and address not like '%Suite 203%';
  end if;
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'party_settings' and column_name = 'address'
  ) then
    execute $sql$
      update party_settings
         set address = '1155 Clarity Street, Suite 203, Verona, WI 53593'
       where location_id = 'goninjaV'
         and address is not null
         and address like '%Clarity Street%'
         and address not like '%Suite 203%'
    $sql$;
  end if;
end $$;
