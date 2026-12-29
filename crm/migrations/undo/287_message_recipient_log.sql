-- Undo 287: the switch goes, and so does the column of addresses on receipts and notices.
-- The messages stay in the log. Only the note of where each one went is lost. Every other switch and its name stay.
-- Safe to run twice.
do $$
declare
  keys text[];
  def text;
begin
  delete from crm_feature_flags where key in ('message_recipient_log');
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is null then return; end if;
  keys := array(select k from (select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1] as k union select key from crm_feature_flags) names
                 where k not in ('message_recipient_log'));
  execute 'alter table crm_feature_flags drop constraint crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

alter table transactional_messages drop column if exists sent_to;
