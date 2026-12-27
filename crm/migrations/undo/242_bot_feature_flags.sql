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

-- The switch-name check keeps every name it allowed and every name stored, without the five of 242.
-- So it never throws out a switch of a later file, such as first_class_followups or newsletter_studio.
do $$
declare
  def text := '';
  keys text[] := array['profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign'];
  mine text[] := array['bot_access', 'html_newsletter', 'participant_email', 'session_copy', 'party_concierge'];
  found text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    for found in select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]
    loop
      keys := array_append(keys, found);
    end loop;
  end if;
  keys := keys || coalesce((select array_agg(key) from crm_feature_flags), '{}');
  keys := array(select distinct k from unnest(keys) as k where k <> all (mine) order by 1);
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute format(
    'alter table crm_feature_flags add constraint crm_feature_flags_key_check check (key in (%s))',
    (select string_agg(quote_literal(k), ', ' order by k) from unnest(keys) as k)
  );
end $$;
