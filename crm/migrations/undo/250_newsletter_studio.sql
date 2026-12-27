-- Undo 250 only when no newsletter has been stored.
-- The feature flag row is removed, and its name is taken off the key check.
-- Every other name the check allows, and every other saved switch, stays.

do $$
begin
  if exists (select 1 from newsletter_studio_sends) then
    raise exception 'Keep 250. A newsletter send is already stored.';
  end if;
  if exists (select 1 from newsletter_studio_drafts) then
    raise exception 'Keep 250. A newsletter draft is already stored.';
  end if;
end $$;

drop table if exists newsletter_studio_recipients;
drop table if exists newsletter_studio_sends;
drop table if exists newsletter_studio_templates;
drop table if exists newsletter_studio_drafts;
drop table if exists newsletter_studio_images;

delete from crm_feature_flags where key = 'newsletter_studio';

do $$
declare
  def text := '';
  keys text[] := array['profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign'];
  mine text[] := array['newsletter_studio'];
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
    'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (%s))',
    (select string_agg(quote_literal(k), ', ' order by k) from unnest(keys) as k)
  );
end $$;
