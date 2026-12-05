-- Enable row level security on every table in public, and leave anon and
-- authenticated with no privileges on those tables. No policies are added.
-- Existing policies stay. The table owner (the Worker and the migrator) is
-- not subject to row level security unless a table forces it. None of these
-- statements force it.
--
-- Idempotent. Safe to run again. Do not apply this file as part of a code
-- change. The owner applies it later, to a new database only.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
end $$;

do $$
declare
  rel record;
begin
  for rel in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
  loop
    execute format('alter table public.%I enable row level security', rel.relname);
    execute format('revoke all on table public.%I from anon, authenticated', rel.relname);
  end loop;
end $$;

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from anon, authenticated;

alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;
