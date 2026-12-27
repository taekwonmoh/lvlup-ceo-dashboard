-- Undo 235 only when no session copy has been recorded.

do $$
begin
  if exists (select 1 from crm_session_copies) then
    raise exception 'Keep 235. A session copy is already stored.';
  end if;
end $$;

drop table if exists crm_session_copies;
