-- Takes back 261_email_pictures.sql. Not run by migrate: this folder is only for undoing by hand.
--
-- Almost never needed: an older Worker does not look at any of this. To stop pictures, turn the switch off.
-- It changes nothing, and stops, when somebody said no to newsletters or a picture was added.

begin;
set local lock_timeout = '5s';

do $$ begin
  if to_regclass('newsletter_optouts') is not null then
    if exists (select 1 from newsletter_optouts) then
      raise exception 'Keep 261. Somebody said no to newsletters, and that must not be forgotten.';
    end if;
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'newsletter_studio_images' and column_name = 'in_message') then
    if exists (select 1 from newsletter_studio_images where in_message) then
      raise exception 'Keep 261. A picture for an email is already stored.';
    end if;
  end if;
end $$;

drop table if exists newsletter_optouts;
alter table messages drop column if exists pictured;
alter table newsletter_studio_images drop column if exists in_message;

delete from crm_feature_flags where key = 'email_pictures';

do $$
declare
  def text := '';
  keys text[] := '{}';
  found text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is null then return; end if;
  for found in select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]
  loop
    keys := array_append(keys, found);
  end loop;
  keys := array(select distinct k from unnest(keys || coalesce((select array_agg(key) from crm_feature_flags), '{}')) as k where k <> 'email_pictures' order by 1);
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute format(
    'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (%s))',
    (select string_agg(quote_literal(k), ', ' order by k) from unnest(keys) as k)
  );
end $$;

delete from schema_migrations where name = '261_email_pictures.sql';
commit;
