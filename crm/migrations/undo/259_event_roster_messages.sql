-- Takes back 259_event_roster_messages.sql. Not run by migrate: this folder is only for undoing by hand.
-- Turn the switch off first. It stops, and changes nothing, once a message is stored: the switch alone
-- hides everything, and the list on the event says who got what.

do $$
begin
  if exists (select 1 from crm_feature_flags where key = 'event_roster_messages' and enabled) then
    raise exception 'Keep 259. event_roster_messages is on. Turn it off first.';
  end if;
  if to_regclass('public.event_messages') is not null then
    if exists (select 1 from event_messages) then
      raise exception 'Keep 259. A message is already stored. Turning the switch off is enough.';
    end if;
  end if;
end $$;

drop table if exists event_message_sends;
drop table if exists event_messages;

delete from crm_feature_flags where key = 'event_roster_messages';

-- Without event_roster_messages, and with every other name it allowed or that is stored.
do $$
declare
  def text;
  keys text[] := array['profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign'];
  quoted text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags' and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    keys := keys || array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]);
  end if;
  keys := keys || coalesce((select array_agg(key) from crm_feature_flags), '{}');
  select string_agg(quote_literal(k), ', ' order by k) into quoted
    from (select distinct unnest(keys) as k) as names where k <> 'event_roster_messages';
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
end $$;

delete from schema_migrations where name = '259_event_roster_messages.sql';
