-- 315: a cancel under the Dec 31, 2026 flex/monthly policy does not keep the old rate.
--
-- memberships.rate_kept is true for every row already stored, so a rejoin of a
-- membership cancelled before this change still uses the price on that membership.
-- A new cancel sets it false. Coming back then uses the current published plan price.
--
-- Additive. No existing row is rewritten. Apply by hand, to the TEST database first.
-- Do not run npm run migrate against production.
-- Undo: migrations/undo/315_cancel_rate_kept.sql.
alter table memberships add column if not exists rate_kept boolean not null default true;

comment on column memberships.rate_kept is
  'False after a cancel that gives up the current rate. A rejoin then uses the current published plan price. Existing rows stay true.';

alter table scheduled_cancellations add column if not exists prior_next_bill_on date;
alter table scheduled_cancellations add column if not exists prior_schedule_next_bill_on date;

comment on column scheduled_cancellations.prior_next_bill_on is
  'The membership next bill that was cleared when this cancel was set. Undo puts it back.';
comment on column scheduled_cancellations.prior_schedule_next_bill_on is
  'The schedule next bill that was cleared when this cancel was set. Undo puts it back.';
