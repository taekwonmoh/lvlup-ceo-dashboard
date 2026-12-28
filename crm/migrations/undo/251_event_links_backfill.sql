-- Takes back 251_event_links_backfill.sql. Not run by migrate.
-- Only a link that 251 added and nobody changed is taken away. Once shared, those links stop opening.
-- The next time one of these events is published it gets the same kind of link again.

begin;
set local lock_timeout = '5s';

update events e set slug = null
  from audit_log a
 where a.action = 'event_link_added' and a.actor_email = 'migration 251'
   and a.entity_type = 'event' and a.entity_id = e.id and a.detail->>'slug' = e.slug;

delete from audit_log where action = 'event_link_added' and actor_email = 'migration 251';

commit;
