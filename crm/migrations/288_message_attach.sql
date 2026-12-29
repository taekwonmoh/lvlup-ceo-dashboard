-- 288: staff can attach a message from an unknown sender to a student or a lead. One switch, off.
--
-- message_attach: in Messages, a conversation with nobody on file gets a button to say who it is.
-- The save writes the student or the lead on the messages of that conversation that have nobody yet.
-- It uses columns that are already there (inbound_messages.member_id, and lead_id from 286), so 286 runs first.
-- Until the switch is on the button is not shown and the Worker refuses the save.
--
-- The list of switch names only grows: every name it allows now and every name stored stays allowed. So this file
-- can run before or after any other file that adds a switch, and it can run twice.
do $$
declare
  keys text[];
  def text;
begin
  select coalesce(array_agg(distinct key), '{}') into keys from crm_feature_flags;
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  keys := keys || array(select (regexp_matches(coalesce(def, ''), '''([a-z0-9_]+)''', 'g'))[1])
    || array['profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign', 'bot_access', 'html_newsletter',
             'participant_email', 'session_copy', 'party_concierge', 'first_class_followups', 'message_leads', 'message_typed_recipient', 'message_recipient_log', 'message_attach'];
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('message_attach', false, 'Staff can attach a message from an unknown sender to a student or a lead. Off until the owner turns it on.')
on conflict (key) do nothing;
