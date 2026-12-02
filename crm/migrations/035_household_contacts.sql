-- Member / household / contact migration from the GymDesk export (mig-members).
--
-- The staging import (`crm/src/import-job.ts`) already creates a family and a
-- placeholder payer guardian per member, keyed by the member's email. This
-- migration adds the two small, additive columns the GymDesk household/guardian
-- and emergency-contact load needs so a re-run of the same export is idempotent
-- (it matches, it does not duplicate) and so the real guardian relationship from
-- the export is kept.
--
-- Nothing here is destructive: no existing column is dropped or retyped, no
-- shipped table is rewritten, and every statement is `if not exists`. The load
-- is migration tooling only — it never charges a card or sends a message.
--
--   * guardians.relationship — the household role from the GymDesk guardian
--     export (parent, grandparent, guardian, ...). The payer/contact split lives
--     in guardian_families.role; this is the free-text relationship label the
--     export carries alongside it. Nullable; older guardian rows stay null.
--
--   * member_contacts.gymdesk_ref — the stable idempotency key for an imported
--     emergency contact. GymDesk's emergency-contact export has no contact id, so
--     the loader synthesizes a deterministic ref from the student member id, the
--     contact name, and the priority ("ec:<memberId>:<slug>:<priority>"). A unique
--     partial index makes the contact upsert idempotent: a second run of the same
--     export updates the row instead of inserting a duplicate. Hand-entered
--     contacts (ref null) are untouched and the index ignores them.

alter table guardians add column if not exists relationship text;

alter table member_contacts add column if not exists gymdesk_ref text;

create unique index if not exists member_contacts_gymdesk_ref_key
  on member_contacts (gymdesk_ref)
  where gymdesk_ref is not null;

comment on column guardians.relationship is
  'Household role from the GymDesk guardian export (parent, grandparent, ...). The payer/contact split is guardian_families.role.';
comment on column member_contacts.gymdesk_ref is
  'Idempotency key for a GymDesk-imported emergency contact (ec:<memberId>:<slug>:<priority>). Null for hand-entered contacts.';
