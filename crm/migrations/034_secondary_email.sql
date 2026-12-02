-- Secondary email per contact (guardian + lead).
--
-- A household/contact may keep ONE extra email address that also receives email
-- communications — both marketing sequences and transactional receipts/notices —
-- on top of the primary `email`. Two parents, say, who both want the receipt.
--
-- Only the EMAIL channel fans out. The phone stays single (one SMS number per
-- contact); there is no secondary phone column.
--
-- Nullable, no unique constraint: unlike the primary `email` (which is `not null
-- unique` on guardians and identifies the login), the secondary is optional and
-- may legitimately repeat across contacts (e.g. a shared family inbox). The
-- resolver de-duplicates against the primary before sending, so a secondary equal
-- to the primary never produces a double-send.
--
-- Per-address consent still applies: a secondary address is checked against the
-- unified hard-suppression store (`message_suppressions`, migration 033) on its
-- own, so it can unsubscribe independently of the primary. Nothing here changes a
-- send gate — delivery stays behind AUTOMATION_DELIVERY_ENABLED.

alter table guardians add column if not exists secondary_email text;
alter table leads add column if not exists secondary_email text;
