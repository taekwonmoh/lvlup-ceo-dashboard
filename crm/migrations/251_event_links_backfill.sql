-- Every coming event gets the link staff can share: lvlupma.com/events/<name>-<day>.
--
-- Numbered 251. Publishing an event saves its link now. This is for the events that were
-- published, or loaded from GymDesk, before that.
--
-- Run it only after the Worker that keeps guests out of members-only events and belt tests is
-- live. An event with a link and an open price can be booked by anyone who has the link.
--
-- Left out, so they get no link here:
--   * events that are over or canceled, and events that already have a link
--   * private lessons and birthday parties, which carry a family's name
--   * members-only events and belt tests
--   * Go Ninja camps, no-school days, and Parent Night Out, which are booked on goninja.net
--
-- A link is made the same way the CRM makes one, and two events never share it. Every link this
-- adds is written to audit_log as event_link_added, which is what the undo reads.
-- Nothing here publishes an event, sends a message, or charges a card. Safe to run again.

do $links$
declare
  event record;
  base text;
  link text;
  n integer;
begin
  for event in
    select id, name, location_id, starts_on
      from events
     where slug is null
       and cancelled_at is null
       and coalesce(ends_on, starts_on) >= (now() at time zone 'America/Chicago')::date
       and instructor_id is null
       and coalesce(name, '') !~* 'private\s*lesson|birthday'
       and coalesce(audience, 'public') <> 'members'
       and coalesce(event_type, '') <> 'belt_test'
       and rank_advancement is not true
       and coalesce(name, '') !~* '\m(belts?|ranks?)[\s-]*test|\mtesting\M|\mmid[\s-]*terms?\M|\mtest\s*#?\d'
       and not (coalesce(location_id, '') like 'goninja%'
                and (coalesce(event_type, '') in ('camp', 'summer_camp', 'pno', 'parents_night_out')
                     or coalesce(name, '') ~* '\mcamps?\M|no[\s-]*school|parents?[''’]?s?[''’]?\s*night|night\s*out|\mpno\M'))
     order by starts_on, id
       for update
  loop
    base := trim(both '-' from regexp_replace(lower(regexp_replace(coalesce(event.name, ''), '[''’]', '', 'g')), '[^a-z0-9]+', '-', 'g'));
    base := rtrim(left(base, 48), '-');
    if base = '' or base ~ 'phone|sms|\d{3}-\d{3}-\d{4}' then base := 'event'; end if;
    if event.starts_on is not null then base := base || '-' || to_char(event.starts_on, 'YYYY-MM-DD'); end if;
    link := base;
    n := 1;
    while exists (select 1 from events where slug = link) loop
      n := n + 1;
      link := base || '-' || n;
    end loop;
    update events set slug = link where id = event.id;
    insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
    values ('migration 251', 'event_link_added', 'event', event.id, event.location_id, jsonb_build_object('slug', link));
  end loop;
end
$links$;
