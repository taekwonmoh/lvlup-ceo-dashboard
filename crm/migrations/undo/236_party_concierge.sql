-- Undo 236 only when no concierge job has been stored.

do $$
begin
  if exists (select 1 from crm_party_concierge) then
    raise exception 'Keep 236. A party concierge job is already stored.';
  end if;
end $$;

drop trigger if exists crm_party_concierge_since on crm_feature_flags;
drop function if exists crm_party_concierge_mark_since();
drop table if exists crm_party_concierge;
drop table if exists crm_party_concierge_settings;
alter table party_bookings drop column if exists party_title;
-- The party_concierge flag row belongs to 242. Undo of 236 leaves it.
