-- Undo 286: the two switches go, and so do the two lead columns. Compose then finds students only, as before.
-- A message stays in the log. Only the note of which lead it was for is lost. Every other switch and its name stay.
-- Run the undo of 288 and 287 first. Safe to run twice.
do $$
declare
  keys text[];
  def text;
begin
  delete from crm_feature_flags where key in ('message_leads', 'message_typed_recipient');
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is null then return; end if;
  keys := array(select k from (select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1] as k union select key from crm_feature_flags) names
                 where k not in ('message_leads', 'message_typed_recipient'));
  execute 'alter table crm_feature_flags drop constraint crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

drop index if exists outbound_message_log_lead_idx;
drop index if exists inbound_messages_lead_idx;
alter table outbound_message_log drop column if exists lead_id;
alter table inbound_messages drop column if exists lead_id;
