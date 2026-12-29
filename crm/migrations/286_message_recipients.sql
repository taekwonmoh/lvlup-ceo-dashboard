-- 286: who staff can write to from Messages. Two switches, both off, and where a lead's messages are kept.
--
-- message_leads: New Message also finds leads and trials, and a message to a lead is kept with that lead.
-- message_typed_recipient: a school lead or an owner can send to one typed phone number or email address.
--
-- Two new columns, both empty for every row that is there now:
--   outbound_message_log.lead_id   the lead a message we sent was for
--   inbound_messages.lead_id       the lead who wrote to us
-- A message is found by lead with these. Nothing that is stored now is changed, and no message is sent.
-- While message_leads is off the Worker never writes either column.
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
             'participant_email', 'session_copy', 'party_concierge', 'first_class_followups', 'message_leads', 'message_typed_recipient'];
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('message_leads', false, 'New Message finds leads and trials, and keeps a lead''s messages with the lead. Off until the owner turns it on.'),
  ('message_typed_recipient', false, 'A school lead or an owner can send a message to one typed phone number or email address. Off until the owner turns it on.')
on conflict (key) do nothing;

alter table outbound_message_log add column if not exists lead_id uuid references leads (id) on delete set null;
alter table inbound_messages add column if not exists lead_id uuid references leads (id) on delete set null;

create index if not exists outbound_message_log_lead_idx on outbound_message_log (lead_id, created_at desc) where lead_id is not null;
create index if not exists inbound_messages_lead_idx on inbound_messages (lead_id, received_at desc) where lead_id is not null;

comment on column outbound_message_log.lead_id is
  'The lead this message was for, when it was for a lead and not a student. Written only while crm_feature_flags.message_leads is on.';
comment on column inbound_messages.lead_id is
  'The lead who sent this message, when the sender is a lead and not a family on file. Written only while crm_feature_flags.message_leads is on, or when staff attach it.';
