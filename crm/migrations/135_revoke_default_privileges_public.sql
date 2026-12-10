-- Stop anon and authenticated from receiving privileges on future tables,
-- sequences, and functions created in schema public. Also remove any current
-- privileges those roles hold on objects already in schema public.
--
-- Idempotent. Safe on Supabase and on plain Postgres. Running it again
-- changes nothing. No policies are added. Row security is not changed.
-- No rows are written, changed, or removed.
--
-- Default privileges are stored per grantor role. This revokes them for
-- postgres, for the role running the migration, and for crm_owner when that
-- role exists. A missing anon, authenticated, or grantor role is skipped.
-- Defaults owned by supabase_admin are left alone. If this session cannot
-- act for a grantor, insufficient_privilege is ignored and the rest runs.

do $$
declare
  grantor text;
  object_kind text;
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    return;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    return;
  end if;

  for grantor in
    select distinct r.rolname
    from pg_roles r
    where r.rolname in ('postgres', current_user, 'crm_owner')
      and r.rolname <> 'supabase_admin'
    order by r.rolname
  loop
    foreach object_kind in array array['TABLES', 'SEQUENCES', 'FUNCTIONS']
    loop
      begin
        execute format(
          'alter default privileges for role %I in schema public revoke all on %s from anon, authenticated',
          grantor,
          object_kind
        );
      exception
        when insufficient_privilege then
          null;
      end;
    end loop;
  end loop;

  begin
    revoke all on all tables in schema public from anon, authenticated;
  exception
    when insufficient_privilege then
      null;
  end;

  begin
    revoke all on all sequences in schema public from anon, authenticated;
  exception
    when insufficient_privilege then
      null;
  end;

  begin
    revoke all on all functions in schema public from anon, authenticated;
  exception
    when insufficient_privilege then
      null;
  end;
end $$;
