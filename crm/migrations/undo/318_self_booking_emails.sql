-- Undo 318: the choice goes, and nobody gets an email for a class they book in the app themselves.
-- Safe to run twice.
alter table message_choices drop column if exists self_booking_emails;
