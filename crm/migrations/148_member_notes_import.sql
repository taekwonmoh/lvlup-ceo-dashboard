-- GymDesk profile notes on the live member_notes table.
--
-- Staff notes stay source 'staff' with a null source_ref. An imported profile
-- note uses source 'gymdesk_import' and a source_ref of gymdesk: plus the
-- GymDesk member id, so a later load updates that row. Staff notes on the
-- same member are a different row and are not replaced.
--
-- Numbered 148. 146 and 147 are already used by open pull requests.
-- Does not change who can read notes. Does not drop the pin cap or soft delete.
-- Apply to the TEST CRM database only when reviewing this change.
-- Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd.

alter table member_notes add column if not exists source text not null default 'staff';
alter table member_notes drop constraint if exists member_notes_source_chk;
alter table member_notes add constraint member_notes_source_chk
  check (source in ('staff', 'gymdesk_import'));

alter table member_notes add column if not exists source_ref text;
alter table member_notes add column if not exists original_noted_on date;
alter table member_notes add column if not exists author_label text;

alter table member_notes drop constraint if exists member_notes_source_ref_chk;
alter table member_notes add constraint member_notes_source_ref_chk
  check (
    source_ref is null
    or (
      char_length(source_ref) between 1 and 180
      and source_ref !~* ('te' || 'l:')
      and source_ref !~* ('sm' || 's:')
    )
  );

alter table member_notes drop constraint if exists member_notes_author_label_chk;
alter table member_notes add constraint member_notes_author_label_chk
  check (
    author_label is null
    or (
      char_length(author_label) <= 120
      and author_label !~* ('te' || 'l:')
      and author_label !~* ('sm' || 's:')
    )
  );

create unique index if not exists member_notes_source_ref_uidx
  on member_notes (source_ref)
  where source_ref is not null;

comment on column member_notes.source is
  'staff for a note written in the CRM. gymdesk_import for the profile note copied from GymDesk.';
comment on column member_notes.source_ref is
  'Stable key for one imported profile note: gymdesk: plus the GymDesk member id. Null on staff notes.';
comment on column member_notes.original_noted_on is
  'Date the note carried when the export had a real note date. Null when the profile Notes cell has no date.';
comment on column member_notes.author_label is
  'Shown when the author is not a CRM staff user. GymDesk profile notes use GymDesk import.';

alter table imported_member_notes alter column noted_on drop not null;

comment on column imported_member_notes.noted_on is
  'Date from a notes export when that file has a real note date. Null for a profile Notes cell, which has no date.';

comment on table imported_member_notes is
  'GymDesk member notes archive. A row linked to a member is also upserted onto member_notes. Staff notes stay separate.';
