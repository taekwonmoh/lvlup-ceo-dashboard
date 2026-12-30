-- Undo 282. Every membership, price, bill, fee and upgrade stays.
-- The Worker from before 282 runs with 282 in place, so going back a Worker does not need this.
-- It stops, and changes nothing, while the upgrade_promos switch is on, and once an upgrade was saved
-- with a promotion, because which promotion it was is written down nowhere else. The money off itself
-- stays on the upgrade either way (fee_discount_cents and fee_discount_note).
-- The promotions that were set up are dropped with the table. The key check on crm_feature_flags
-- stays wide. Safe to run twice.

do $guard$
begin
  if to_regclass('public.crm_feature_flags') is not null then
    if exists (select 1 from crm_feature_flags where key = 'upgrade_promos' and enabled) then
      raise exception 'STOP: keep 282. The upgrade_promos switch is on. Turn it off first.';
    end if;
  end if;
  -- A second run finds no column to ask about.
  if to_regclass('public.membership_upgrades') is not null then
    if exists (select 1 from membership_upgrades u where to_jsonb(u)->>'promo_id' is not null) then
      raise exception 'STOP: keep 282. An upgrade was saved with a promotion. The record of it must be kept.';
    end if;
  end if;
end $guard$;

drop table if exists upgrade_promos;
alter table if exists membership_upgrades drop column if exists promo_months_off;
alter table if exists membership_upgrades drop column if exists promo_fee_off_cents;
alter table if exists membership_upgrades drop column if exists promo_name;
alter table if exists membership_upgrades drop column if exists promo_id;
delete from crm_feature_flags where key = 'upgrade_promos';
