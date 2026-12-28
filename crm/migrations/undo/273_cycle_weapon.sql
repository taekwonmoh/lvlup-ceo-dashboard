-- Undo 273. The family Pro Shop then shows no weapon of the cycle. Every cycle, item, and price stays.
-- It stops when a weapon was named by hand, because that choice is written down nowhere else.
-- Safe to run twice. The Worker reads a database without this column as "no weapon".

do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'curriculum_cycles' and column_name = 'shop_weapon_category') then
    if exists (select 1 from curriculum_cycles where shop_weapon_category is not null
        and not (start_on = '2027-01-02' and shop_weapon_category = 'Weapons - Ssahng Nat (Kama/Sickle)')) then
      raise exception 'Keep 273. A cycle has a weapon that was named by hand.';
    end if;
  end if;
end $$;

alter table if exists curriculum_cycles drop constraint if exists curriculum_cycles_shop_weapon_chk;
alter table if exists curriculum_cycles drop column if exists shop_weapon_category;
