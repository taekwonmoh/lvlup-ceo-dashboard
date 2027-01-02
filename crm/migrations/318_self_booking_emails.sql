-- 318: a sign-in can ask for an email each time it books a class in the app itself.
--
-- message_choices.self_booking_emails: null is "never chose", and that means no email. Only true sends one.
-- It is apart from booking_emails, the email the school sends when the desk books a class for a family.
-- Nothing is sent while crm_feature_flags.message_choices is off.
--
-- Additive. No existing row is rewritten. Apply by hand, to the TEST database first.
-- Do not run npm run migrate against production.
-- The Worker reads whether this column is there: before it is, the switch is not shown and no email goes out.
-- Undo: migrations/undo/318_self_booking_emails.sql.
alter table message_choices add column if not exists self_booking_emails boolean;

comment on column message_choices.self_booking_emails is
  'True when this sign-in wants an email each time it books a class in the app itself. Null or false: none.';
