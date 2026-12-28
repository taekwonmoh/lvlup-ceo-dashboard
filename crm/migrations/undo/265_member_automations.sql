-- Undo 265 only while the switch is off and nothing was sent.
-- The key check keeps every other name it allows and every flag row on the table.

do $$
begin
  if exists (select 1 from crm_feature_flags where key = 'member_automations' and enabled) then
    raise exception 'Keep 265. member_automations is on.';
  end if;
  if to_regclass('public.member_automation_sends') is null then return; end if; -- A second run finds nothing to ask.
  if exists (select 1 from member_automation_sends) then
    raise exception 'Keep 265. A message was already sent.';
  end if;
end $$;

drop table if exists member_automation_marks;
drop table if exists member_automation_tasks;
drop table if exists member_automation_sends;
drop table if exists member_automation_settings;

delete from crm_feature_flags where key = 'member_automations';

-- Without member_automations, and with every other name it allowed or that is stored.
do $$
declare
  def text := '';
  keys text[] := '{}';
  mine text[] := array['member_automations'];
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
