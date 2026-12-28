-- Undo 253 only while nobody depends on it. Turn the three switches off first.
-- It stops when a person was given access, somebody said no to newsletters, or a household was joined:
-- those are answers from families and must not be thrown away.
-- Every other switch and every other name the key check allows stays.

do $$
begin
  if exists (select 1 from crm_feature_flags where key in ('family_logins', 'message_choices', 'family_links') and enabled) then
    raise exception 'Turn off family_logins, message_choices, and family_links before undoing 253.';
  end if;
  if to_regclass('public.family_logins') is null then return; end if; -- A second run finds nothing to ask.
  if exists (select 1 from family_logins) then
    raise exception 'Keep 253. A family has given somebody a sign-in or newsletters.';
  end if;
  if exists (select 1 from message_choices) then
    raise exception 'Keep 253. Somebody has made a message choice.';
  end if;
  if exists (select 1 from family_link_requests where state in ('asked', 'with_school', 'joined')) then
    raise exception 'Keep 253. A family request is open or done.';
  end if;
end $$;

drop table if exists class_reminder_claims;
drop table if exists family_account_mail;
drop table if exists family_link_requests;
drop table if exists family_calendar_links;
drop table if exists message_choices;
drop table if exists family_logins;

delete from crm_feature_flags where key in ('family_logins', 'message_choices', 'family_links');

do $$
declare
  def text := '';
  keys text[] := array[]::text[];
  mine text[] := array['family_logins', 'message_choices', 'family_links'];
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
