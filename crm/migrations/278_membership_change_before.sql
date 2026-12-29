-- 278: Change membership keeps the bill as it was, can end an add-on with it, and one change waits at a time.
-- Numbered 278: 272, 274, 276 and 277 are used on other branches.
--
-- 1. Six columns on membership_transfers hold what the student paid before a change: the plan
--    name, the amount, the 2027 amount with its day, the discount and the billing rhythm. A change
--    overwrites all of them on the bill, so this is the only place they stay. Nothing reads them
--    to undo a change by itself. Staff can see them and put a price back by hand.
-- 2. also_end_membership_ids lists the add-on memberships staff asked to end on the day of the
--    change. Empty means nothing else ends, and that is the default for every row.
-- 3. One waiting change for a membership. Two saves at the same moment used to leave two, and the
--    morning job applied both in turn.
--
-- Changes no membership, no price, no bill and no date. Old rows get empty values.
-- Safe to run twice. The columns have no rewrite: a null or constant default is only written down.
-- The index is on a small table and is built in one short step.
--
-- It stops when a membership already has two waiting changes. Cancel one of them first:
--   select membership_id, count(*) from membership_transfers where applied_at is null group by 1 having count(*) > 1;
--
-- No grant and no row rule is added. The Worker reads this table as its owner, as before.
-- The Worker that is live today does not know these columns and runs with them in place. It
-- deletes a waiting change before it saves a new one, so the index does not stop it.

alter table membership_transfers add column if not exists from_plan_name text;
alter table membership_transfers add column if not exists from_amount_cents integer;
alter table membership_transfers add column if not exists from_rate_2027_cents integer;
alter table membership_transfers add column if not exists from_rate_effective_on date;
alter table membership_transfers add column if not exists from_discount_bps integer;
alter table membership_transfers add column if not exists from_cadence text;
alter table membership_transfers add column if not exists also_end_membership_ids uuid[] not null default '{}';

comment on column membership_transfers.from_plan_name is 'The plan before this change.';
comment on column membership_transfers.from_amount_cents is 'The bill amount before this change. Null when the membership had no bill.';
comment on column membership_transfers.from_rate_2027_cents is 'The stored 2027 amount before this change, if there was one.';
comment on column membership_transfers.from_rate_effective_on is 'The day that 2027 amount started.';
comment on column membership_transfers.from_discount_bps is 'The discount on the bill before this change.';
comment on column membership_transfers.from_cadence is 'The billing rhythm before this change.';
comment on column membership_transfers.also_end_membership_ids is 'Add-on memberships staff asked to end on the day of this change. Empty: nothing else ends.';

do $$
begin
  if exists (select 1 from membership_transfers where applied_at is null group by membership_id having count(*) > 1) then
    raise exception 'STOP. A membership has two waiting changes. Cancel one of them, then run 278 again.';
  end if;
end $$;

create unique index if not exists membership_transfers_one_waiting
  on membership_transfers (membership_id) where applied_at is null;
