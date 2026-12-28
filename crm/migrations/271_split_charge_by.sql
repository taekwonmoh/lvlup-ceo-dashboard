-- 271: time for two parents to agree to a split bill.
-- One optional day on a split payment. Empty is the rule from before: a share nobody agreed to
-- by the bill date is not charged by itself. With a day, a parent who adds a card or bank account
-- and agrees by then pays their own share of the first bill the next morning.
-- Needs 263. Changes no bill, no payment, and no split that is saved already. Safe to run twice.

alter table payment_splits add column if not exists charge_by date;

comment on column payment_splits.charge_by is 'Optional. A payer who agrees by this day is charged their share of a bill dated on or before it the next morning.';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'payment_splits_charge_by_chk' and conrelid = 'payment_splits'::regclass) then
    alter table payment_splits add constraint payment_splits_charge_by_chk check (charge_by is null or charge_by >= start_on);
  end if;
end $$;
