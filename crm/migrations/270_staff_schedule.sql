-- One switch: My schedule, Time off, Staff schedule and Hours in the CRM. It starts off.
--
-- Nothing else is made here. The schedule, the time off, and the punches stay in the Firebase database, under
-- ceo/timeclock, where the classic dashboard and the clock read and write them too. See docs/crm/STAFF-SCHEDULE.md.
--
-- The list of switch names only grows: every name it allows now and every name stored stays allowed. So this file
-- can run before or after any other file that adds a switch, and it can run twice. The Worker of today does not
-- know this name and leaves it alone.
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
             'participant_email', 'session_copy', 'party_concierge', 'first_class_followups', 'staff_schedule'];
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('staff_schedule', false, 'The staff schedule, time off and hours pages stay off until the owner turns them on.')
on conflict (key) do nothing;
