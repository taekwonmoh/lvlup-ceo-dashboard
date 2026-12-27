-- Undo 234 only when no bot credential has been created.

do $$
begin
  if exists (select 1 from crm_bot_credentials) then
    raise exception 'Keep 234. A bot credential is already stored.';
  end if;
end $$;

drop table if exists crm_bot_drafts;
drop table if exists crm_bot_audit;
drop table if exists crm_bot_credentials;
