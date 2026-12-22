-- Go Ninja confirmation copy: printable invitation link and 20% party-day merch.
--
-- Numbered 158. Latest file on main before this change is 157.
-- Additive and idempotent. Do not apply this file to a live database.
-- Message templates stay enabled = false. No card is charged and no message
-- is sent by this file.
--
-- The confirmation body keeps {{perks}} and {{invitationLink}}. The rendered
-- perks sentence and the Drive invitation URL are filled at send time from
-- code defaults. This file rewrites any stored confirmation that still has
-- the older perks sentence, and keeps enabled = false.

update party_message_templates
   set body = replace(
         body,
         'Birthday Ninja Perks: The birthday child gets a free Go Ninja headband and a pair of grip socks.',
         'We''ll give the birthday ninja a FREE pair of Go Ninja grip socks and a Go Ninja headband. You''ll also receive a 20% discount on Go Ninja merchandise on the day of the party — just let us know when you arrive if you''d like to shop!'
       ),
       enabled = false
 where location_id in ('goninjaW', 'goninjaV')
   and kind = 'confirmation';

update party_message_templates
   set enabled = false
 where location_id in ('goninjaW', 'goninjaV')
   and kind = 'confirmation';

alter table party_message_templates enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_owner') then
    execute 'alter table party_message_templates owner to crm_owner';
  end if;
end $$;
