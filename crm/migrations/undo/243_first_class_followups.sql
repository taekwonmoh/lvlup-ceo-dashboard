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

-- Without first_class_followups, and with every other name it allowed or that is stored.
do $$
declare
  def text := '';
  keys text[] := array['profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign'];
  mine text[] := array['first_class_followups'];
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
