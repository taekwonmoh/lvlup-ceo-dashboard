-- Website-signup members created by the registrations importer.
--
-- Numbered 146. Additive. Does not charge, does not send, and does not
-- remove rows. Apply to the TEST CRM database only when reviewing this
-- change. Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd.
--
-- A GymDesk Website Signup is not already a member. The importer creates
-- one family and one member, tagged source gymdesk_website_signup, and
-- records the GymDesk id on external_ids. It does not create a billing
-- schedule and it does not send a message.

alter table members add column if not exists source text;
alter table members add column if not exists import_batch text;

alter table members drop constraint if exists members_import_source_chk;
alter table members add constraint members_import_source_chk
  check (source is null or source = 'gymdesk_website_signup');

alter table members drop constraint if exists members_import_batch_chk;
alter table members add constraint members_import_batch_chk
  check (import_batch is null or import_batch ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$');

comment on column members.source is
  'gymdesk_website_signup when the registrations importer created this member from a GymDesk Website Signup. Other members leave this null.';
comment on column members.import_batch is
  'Batch label such as regs_2026-12-22. Set only for members this importer created.';
