-- Undo 317. Turn party_host_emails off first. Send records are deleted with the table.
-- Safe to run twice. Does not change party bookings or template copy.

do $$
begin
  if exists (select 1 from crm_feature_flags where key = 'party_host_emails' and enabled) then
    raise exception 'Keep 317. party_host_emails is on. Turn it off first.';
  end if;
end $$;

drop table if exists party_message_sends;
drop table if exists party_message_settings;
alter table party_settings drop column if exists invitation_url;

delete from crm_feature_flags where key = 'party_host_emails';

do $$
declare
  keys text[];
  def text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is null then return; end if;
  keys := array(select k from (select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1] as k union select key from crm_feature_flags) names
                 where k not in ('party_host_emails'));
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

delete from schema_migrations where name = '317_party_host_emails.sql';
