-- Undo 236 only when no concierge job has been stored.

do $$
begin
  if exists (select 1 from crm_party_concierge) then
    raise exception 'Keep 236. A party concierge job is already stored.';
  end if;
end $$;

drop table if exists crm_party_concierge;
drop table if exists crm_party_concierge_settings;
alter table party_bookings drop column if exists party_title;

delete from crm_feature_flags where key = 'party_concierge';
