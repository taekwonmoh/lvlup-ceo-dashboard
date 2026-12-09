-- Staff notes are internal. A family session, including a parent signed in with a
-- sandbox token, cannot read member_notes. That includes a note on a sibling
-- enrolled at the other brand. School staff still read notes for their schools.
-- visibility stays 'staff' (see 026_profile_editing.sql).
--
-- Numbered 124. 120 and 121 are the merchant-account migrations.
-- 122 is the outbound message log and 123 is the GymDesk history capture.
-- The next migration must be 125_*.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

create or replace function crm_private.can_read_note(p_member uuid, p_lead uuid, p_family uuid)
returns boolean
language sql
stable
security definer
set search_path = crm_private, public
as $$
  select (select crm_private.actor_role()) = 'owner'
  or (
    (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'coach', 'ops')
    and (
      (p_member is not null and exists (
        select 1 from public.members m
        where m.id = p_member and m.location_id = any (crm_private.actor_locations())
      ))
      or (p_lead is not null and exists (
        select 1 from public.leads l
        where l.id = p_lead and l.location_id = any (crm_private.actor_locations())
      ))
      or (p_family is not null and exists (
        select 1 from public.members m
        where m.family_id = p_family and m.location_id = any (crm_private.actor_locations())
      ))
    )
  );
$$;

revoke all on function crm_private.can_read_note(uuid, uuid, uuid) from public;

do $$ begin
  execute 'grant execute on function crm_private.can_read_note(uuid, uuid, uuid) to crm_app';
exception when undefined_object then null;
end $$;

drop policy if exists member_notes_select on member_notes;
create policy member_notes_select on member_notes
  for select to crm_app
  using (
    deleted_at is null
    and visibility = 'staff'
    and crm_private.can_read_note(member_id, lead_id, family_id)
  );
