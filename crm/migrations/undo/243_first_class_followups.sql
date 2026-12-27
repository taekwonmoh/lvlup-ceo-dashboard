-- Undo 243 only when the follow-up switch is still off and no journey was written.

do $$
begin
  if exists (select 1 from crm_feature_flags where key = 'first_class_followups' and enabled) then
    raise exception 'Keep 243. first_class_followups is already on.';
  end if;
  if exists (select 1 from first_class_followup_journeys) then
    raise exception 'Keep 243. A follow-up journey is already stored.';
  end if;
end $$;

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

alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check;
alter table crm_feature_flags add constraint crm_feature_flags_key_check
  check (key in (
    'profile_edit',
    'member_self_edit',
    'public_enroll_checkout',
    'waiver_easy_sign',
    'bot_access',
    'html_newsletter',
    'participant_email',
    'session_copy',
    'party_concierge'
  ));
