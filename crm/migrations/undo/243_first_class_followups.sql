-- Undo 243 only when the follow-up switch is still off and no journey was written.
-- The key check keeps every flag row that is still on the table, including newsletter_studio.

do $$
begin
  if exists (select 1 from crm_feature_flags where key = 'first_class_followups' and enabled) then
    raise exception 'Keep 243. first_class_followups is already on.';
  end if;
  if exists (select 1 from first_class_followup_journeys) then
    raise exception 'Keep 243. A follow-up journey is already stored.';
  end if;
end $$;

drop table if exists first_class_followup_releases;
drop table if exists first_class_followup_holds;
drop table if exists first_class_followup_tasks;
drop table if exists first_class_followup_steps;
drop table if exists first_class_followup_journeys;

delete from tags
 where location_id is null
   and name in (
     'PROGRAM - MINI TIGERS', 'PROGRAM - TIGERS', 'PROGRAM - BEGINNERS',
     'PROGRAM - ADULT', 'PROGRAM - FITBOXING', 'VOICE - ADULT'
   )
   and not exists (select 1 from entity_tags e where e.tag_id = tags.id);

delete from crm_feature_flags where key = 'first_class_followups';

do $$
declare
  keys text[];
  quoted text;
begin
  select coalesce(array_agg(distinct key order by key), array[
    'profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign',
    'bot_access', 'html_newsletter', 'participant_email', 'session_copy', 'party_concierge'
  ]) into keys from crm_feature_flags;
  select string_agg(quote_literal(k), ', ' order by k) into quoted from unnest(keys) as k;
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
end $$;
