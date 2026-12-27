-- Undo 242 only when every new switch is still off.

do $$
begin
  if exists (
    select 1 from crm_feature_flags
     where key in ('bot_access', 'html_newsletter', 'participant_email', 'session_copy', 'party_concierge')
       and enabled
  ) then
    raise exception 'Keep 242. A new switch is already on.';
  end if;
end $$;

delete from crm_feature_flags
 where key in ('bot_access', 'html_newsletter', 'participant_email', 'session_copy', 'party_concierge');

alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check;
alter table crm_feature_flags add constraint crm_feature_flags_key_check
  check (key in ('profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign'));
