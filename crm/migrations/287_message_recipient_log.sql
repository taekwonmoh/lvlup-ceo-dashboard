-- 287: the message log keeps who each message went to. One switch, off.
--
-- message_recipient_log: a receipt, a payment notice, an event email, an automation step and a message that was
-- held back each keep the address they were for, so All messages can show it. Until it is on, nothing new is saved.
--
-- One new column, empty for every row that is there now:
--   transactional_messages.sent_to   the email addresses or phone numbers one receipt or notice went to
-- Nothing that is stored now is changed, no message is sent, and what is sent, when and to whom stays as it is.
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
             'participant_email', 'session_copy', 'party_concierge', 'first_class_followups', 'message_leads', 'message_typed_recipient', 'message_recipient_log'];
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('message_recipient_log', false, 'Receipts, payment notices, event emails, automation steps and held-back messages keep the address they were for, so the message log can show it. Off until the owner turns it on.')
on conflict (key) do nothing;

alter table transactional_messages add column if not exists sent_to text[];

comment on column transactional_messages.sent_to is
  'The email addresses or phone numbers this receipt or notice went to. Written only while crm_feature_flags.message_recipient_log is on. Empty on older rows.';
