-- 307: one saved row for each address a member automation email goes to.
--
-- The second guardian gets their own copy when they have an address on file. The old unique
-- key allowed one row for each student and message, so a second copy could not be logged.
-- Existing rows stay. A leftover Legacy row stays too: nothing reads it to send.
-- Safe to run twice. Does not turn any switch on.

alter table member_automation_sends drop constraint if exists member_automation_sends_member_id_message_key_key;
create unique index if not exists member_automation_sends_copy_uidx
  on member_automation_sends (member_id, message_key, lower(btrim(sent_to)));
