-- 308: a membership can book with no card saved until a set day.
--
-- memberships.card_not_required_until: the last day (America/Chicago) a student on this membership
-- may book a class or an event at this membership's school with no payment method saved. Null, the
-- default, means the usual rule. The day after the date the usual rule is back by itself; nobody has
-- to clear it.
--
-- Only the booking gate reads it (src/registration-eligibility.ts). The billing run, charges,
-- reminders, receipts and the past-due block do not read it, so a bill that is due is still charged
-- and an unpaid one still blocks booking. It is not manual_payment and does not stop automatic billing.
--
-- Additive: one nullable column, no default, no row changed, no new table, so no new grant or policy
-- (the column takes the table's). The Worker reads it through to_jsonb(row), so the Worker that is
-- live before this file runs, and the new Worker before this file runs, both work: the date is just
-- not seen until the column exists. Safe to run twice.
-- Undo: migrations/undo/308_card_not_required_until.sql.
alter table memberships add column if not exists card_not_required_until date;

comment on column memberships.card_not_required_until is
  'Last day (America/Chicago) this membership books with no payment method saved. Null = usual rule. Read only by the booking gate; billing ignores it.';
