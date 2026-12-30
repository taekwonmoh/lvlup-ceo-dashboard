-- Undo 308: the free-period date goes, and with it every date that was set. Booking is back to the
-- usual card rule for everyone. No bill, charge or membership status changes. Safe to run twice.
alter table memberships drop column if exists card_not_required_until;
