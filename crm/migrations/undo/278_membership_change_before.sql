-- Undo 278. Every membership, price, bill and change stays.
-- The Worker from before 278 runs with 278 in place, so going back a Worker does not need this.
-- It stops when a waiting change still has an add-on to end with it, and when a change holds the
-- bill as it was before, because those are written down nowhere else.
-- Safe to run twice.

do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'membership_transfers' and column_name = 'also_end_membership_ids') then
    if exists (select 1 from membership_transfers where applied_at is null and cardinality(also_end_membership_ids) > 0) then
      raise exception 'Keep 278. A waiting change ends an add-on with it.';
    end if;
    if exists (select 1 from membership_transfers where from_plan_name is not null or from_amount_cents is not null) then
      raise exception 'Keep 278. A change holds the bill as it was before.';
    end if;
  end if;
end $$;

drop index if exists membership_transfers_one_waiting;
alter table if exists membership_transfers drop column if exists also_end_membership_ids;
alter table if exists membership_transfers drop column if exists from_cadence;
alter table if exists membership_transfers drop column if exists from_discount_bps;
alter table if exists membership_transfers drop column if exists from_rate_effective_on;
alter table if exists membership_transfers drop column if exists from_rate_2027_cents;
alter table if exists membership_transfers drop column if exists from_amount_cents;
alter table if exists membership_transfers drop column if exists from_plan_name;
