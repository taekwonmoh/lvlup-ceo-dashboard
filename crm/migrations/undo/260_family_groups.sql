-- Undo 260 only while nobody depends on it. Turn the switch family_groups off first.
-- It stops when accounts were grouped or somebody said "Not a family": those are answers from staff,
-- and the list of what moved is the only way to undo a group.
-- Every other switch, and every other name the key check allows, stays.

do $$
begin
  if exists (select 1 from crm_feature_flags where key = 'family_groups' and enabled) then
    raise exception 'Turn off family_groups before undoing 260.';
  end if;
  if to_regclass('family_group_joins') is not null then
    if exists (select 1 from family_group_joins) then
      raise exception 'Keep 260. Accounts were grouped with it.';
    end if;
  end if;
  if to_regclass('family_group_marks') is not null then
    if exists (select 1 from family_group_marks) then
      raise exception 'Keep 260. Staff said that some accounts are not one family.';
    end if;
  end if;
end $$;

drop table if exists family_group_joins;
drop table if exists family_group_marks;

delete from crm_feature_flags where key = 'family_groups';

do $$
declare
  def text := '';
  keys text[] := array[]::text[];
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
  keys := array(select distinct k from unnest(keys) as k where k <> 'family_groups' order by 1);
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute format(
    'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (%s))',
    (select string_agg(quote_literal(k), ', ' order by k) from unnest(keys) as k)
  );
end $$;
