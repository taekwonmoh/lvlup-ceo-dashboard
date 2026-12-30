-- Optional medical notes for a Go Ninja camp, no-school day, or Parent Night Out child:
-- allergies stay where they are; this column holds dietary restrictions, medications,
-- and other medical notes the family typed. Empty on every existing row.
--
-- Numbered 309. Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Safe to apply before the new Worker: the Worker that is live today never reads these columns.
-- Undo: migrations/undo/309_gn_camp_medical_notes.sql.

alter table gn_kids add column if not exists medical_notes text;
alter table gn_order_kids add column if not exists medical_notes text;

comment on column gn_kids.medical_notes is
  'Dietary restrictions, medications, or other medical notes for this child. Optional. Shown only to signed-in staff. Empty: nothing extra on file.';
comment on column gn_order_kids.medical_notes is
  'What this family typed about medical notes for this child on this payment. The lists read gn_kids.medical_notes.';
