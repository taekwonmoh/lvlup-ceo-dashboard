-- Undo 233 only when the checkout switch is still off and no checkout was started.
-- Not run by migrate: this folder is only for undoing by hand. Safe to run again.
-- The switch-name check is left as it is. It only allows names, 241 allows
-- public_enroll_checkout too, and a later file may have added its own.

do $$
begin
  if exists (select 1 from crm_feature_flags where key = 'public_enroll_checkout' and enabled) then
    raise exception 'Keep 233. public_enroll_checkout is already on.';
  end if;
  if to_regclass('public.public_enroll_checkouts') is not null then
    if exists (select 1 from public_enroll_checkouts) then
      raise exception 'Keep 233. An online enrollment is already stored.';
    end if;
  end if;
end $$;

drop table if exists public_enroll_checkouts;
drop table if exists public_enroll_card_forms;

delete from crm_feature_flags where key = 'public_enroll_checkout';
