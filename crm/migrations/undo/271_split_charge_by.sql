-- Undo 271 only while no split has a day to agree by. Every split, bill, and payment stays.

do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'payment_splits' and column_name = 'charge_by') then
    if exists (select 1 from payment_splits where charge_by is not null) then
      raise exception 'Keep 271. A split has a day to agree by.';
    end if;
  end if;
end $$;

alter table if exists payment_splits drop constraint if exists payment_splits_charge_by_chk;
alter table if exists payment_splits drop column if exists charge_by;
