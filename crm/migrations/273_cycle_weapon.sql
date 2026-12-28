-- 273: the weapon of the cycle, for the front of the family Pro Shop.
-- Numbered 273: 272 is used on another branch.
--
-- One optional line of text on a cycle: the exact Pro Shop category of the weapon the classes
-- train with, for example 'Weapons - Ssahng Nat (Kama/Sickle)'. Empty means no weapon is named,
-- and the shop shows no weapon. GET /v1/shop/catalog sends the weapon of the cycle that is
-- running, or of the next cycle from 14 days before it starts.
--
-- Only the cycle that starts January 2, 2027 gets a weapon here. Every other cycle stays empty
-- until the owner names its weapon. Changes no cycle date, no item, and no price.
-- Safe to run twice: a weapon that was changed by hand stays changed.
--
-- No grant and no row rule is added. The Worker reads this table as its owner. crm_app has no
-- grant on curriculum_cycles and the table has no row rule, so it stays closed to every other role.
-- The Worker that is live today does not read this column, and the one that does reads a
-- database without it as "no weapon".

alter table curriculum_cycles add column if not exists shop_weapon_category text;

comment on column curriculum_cycles.shop_weapon_category is 'Optional. The exact pro_shop_items.category of the weapon trained in class this cycle. The family Pro Shop shows it first.';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'curriculum_cycles_shop_weapon_chk' and conrelid = 'curriculum_cycles'::regclass) then
    alter table curriculum_cycles add constraint curriculum_cycles_shop_weapon_chk
      check (shop_weapon_category is null or (shop_weapon_category = btrim(shop_weapon_category) and char_length(shop_weapon_category) between 1 and 80));
  end if;
end $$;

update curriculum_cycles set shop_weapon_category = 'Weapons - Ssahng Nat (Kama/Sickle)'
 where start_on = '2027-01-02' and cycle_no = 1 and shop_weapon_category is null;
