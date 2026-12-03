-- ATA membership number on the member profile.
--
-- A per-member identifier: the American Taekwondo Association (ATA) membership
-- number used to process rank promotions on atamartialarts.com. It is relevant
-- to LVLUP / ATA students (taekwondo / tigers / mini_tigers / leadership), but we
-- store it per member regardless of program and surface it on the student profile.
--
-- Design: a dedicated nullable column on members, NOT an external_ids row. This is
-- a first-class, 1:1, staff-editable profile field (shown and edited directly on the
-- profile), so a plain column is the cleaner home than a generic external_ids row
-- (which suits opaque system crosswalks like gymdesk ids that are matched, not typed
-- in). No other member column is touched.
--
-- A light CHECK keeps the value a short alphanumeric/hyphen token (3-32 chars). It is
-- deliberately permissive — ATA numbering is not standardized here — and rejects
-- anything phone/card-shaped by not permitting spaces, '+', '(' or long digit runs
-- being irrelevant (the API write layer also rejects card/phone payloads). NULL is
-- always allowed (the field clears to NULL).
--
-- Additive and idempotent: the column and its CHECK are created only when absent; no
-- shipped table is altered or dropped, and no data is rewritten.
-- Numbered after 050_retention_review_snapshots.sql (this file is 051).
-- The ordered Supabase copy would be 20261202000051_ata_membership_number.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Performs no deletion. Does not enable charging, deletion, delivery, or webhooks.

alter table members add column if not exists ata_membership_number text;

alter table members drop constraint if exists members_ata_membership_number_chk;
alter table members add constraint members_ata_membership_number_chk
  check (ata_membership_number is null or ata_membership_number ~ '^[A-Za-z0-9-]{3,32}$');

comment on column members.ata_membership_number is
  'American Taekwondo Association (ATA) membership number for this member, used to process rank promotions on atamartialarts.com. Short alphanumeric/hyphen token (3-32 chars) or NULL. A first-class, staff-editable profile field (not an external_ids crosswalk).';
