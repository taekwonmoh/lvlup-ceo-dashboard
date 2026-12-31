-- Undo 315: the rate_kept column goes. A rejoin uses the price already on the membership, as before 315.
-- Safe to run twice.
alter table scheduled_cancellations drop column if exists prior_schedule_next_bill_on;
alter table scheduled_cancellations drop column if exists prior_next_bill_on;
alter table memberships drop column if exists rate_kept;
