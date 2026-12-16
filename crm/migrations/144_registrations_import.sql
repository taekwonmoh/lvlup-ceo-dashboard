-- Upcoming GymDesk class bookings and event registrations.
--
-- Numbered 144. Additive. Does not charge, does not send, and does not
-- remove rows. Apply to the TEST CRM database only when reviewing this
-- change. Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd.
--
-- The importer writes bookings and event_registrations directly. It does
-- not create charges, invoices, ledger lines, checkouts, or messages.
-- imported_payment_id points at an archive row. ON DELETE SET NULL keeps
-- the history refresh (which deletes imported_payments rows) from being
-- blocked, and the amount and payment_status stay on the registration.
--
-- external_ids.system already allows 'gymdesk' (migrations 006 and 060)
-- and entity_type has no check, so a lead crosswalk does not need a new
-- value. No change is made to that constraint.

alter table event_registrations add column if not exists source text;
alter table event_registrations add column if not exists gymdesk_ref text;
alter table event_registrations add column if not exists registered_at timestamptz;
alter table event_registrations add column if not exists amount_paid_cents integer;
alter table event_registrations add column if not exists payment_status text;
alter table event_registrations add column if not exists paid_on date;
alter table event_registrations add column if not exists imported_payment_id uuid;
alter table event_registrations add column if not exists waitlist_position integer;
alter table event_registrations add column if not exists import_batch text;

alter table event_registrations drop constraint if exists event_registrations_import_source_chk;
alter table event_registrations add constraint event_registrations_import_source_chk
  check (source is null or source = 'gymdesk_import');

alter table event_registrations drop constraint if exists event_registrations_gymdesk_ref_chk;
alter table event_registrations add constraint event_registrations_gymdesk_ref_chk
  check (gymdesk_ref is null or gymdesk_ref ~ '^[a-f0-9]{64}$');

alter table event_registrations drop constraint if exists event_registrations_payment_status_chk;
alter table event_registrations add constraint event_registrations_payment_status_chk
  check (payment_status is null or payment_status in ('paid', 'free', 'refunded', 'unknown'));

alter table event_registrations drop constraint if exists event_registrations_amount_paid_chk;
alter table event_registrations add constraint event_registrations_amount_paid_chk
  check (amount_paid_cents is null or (amount_paid_cents >= 0 and amount_paid_cents <= 100000000));

alter table event_registrations drop constraint if exists event_registrations_waitlist_position_chk;
alter table event_registrations add constraint event_registrations_waitlist_position_chk
  check (waitlist_position is null or waitlist_position >= 1);

alter table event_registrations drop constraint if exists event_registrations_import_batch_chk;
alter table event_registrations add constraint event_registrations_import_batch_chk
  check (import_batch is null or import_batch ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$');

do $$ begin
  alter table event_registrations
    add constraint event_registrations_imported_payment_fk
    foreign key (imported_payment_id) references imported_payments (id) on delete set null;
exception when duplicate_object then null;
end $$;

create unique index if not exists event_registrations_gymdesk_ref_uidx
  on event_registrations (gymdesk_ref)
  where gymdesk_ref is not null;

create index if not exists event_registrations_import_batch_idx
  on event_registrations (import_batch)
  where import_batch is not null;

comment on column event_registrations.source is
  'gymdesk_import when the registrations importer wrote the row. Staff registrations leave this null.';
comment on column event_registrations.gymdesk_ref is
  'SHA-256 of school, person, session name, date, and time. A re-run updates this row and does not insert another.';
comment on column event_registrations.registered_at is
  'When GymDesk recorded the booking. Null when the export had no booked-on value.';
comment on column event_registrations.amount_paid_cents is
  'Cents already collected in GymDesk. The importer does not create a charge for this amount.';
comment on column event_registrations.payment_status is
  'paid, free, refunded, or unknown. unknown means a priced session had no matching payment and the amount was not guessed.';
comment on column event_registrations.paid_on is
  'Charge date from the matched GymDesk payment. Null when nothing was matched.';
comment on column event_registrations.imported_payment_id is
  'Archive payment row. ON DELETE SET NULL so a history refresh can remove the archive row without removing the registration.';
comment on column event_registrations.waitlist_position is
  '1-based order among waitlisted rows for the event, by booked-on then gymdesk_ref.';
comment on column event_registrations.import_batch is
  'Batch label such as regs_2026-12-22. A later run replaces it with the later label.';

alter table bookings add column if not exists source text;
alter table bookings add column if not exists gymdesk_ref text;
alter table bookings add column if not exists booked_at timestamptz;
alter table bookings add column if not exists recurrence_group text;
alter table bookings add column if not exists import_batch text;

alter table bookings drop constraint if exists bookings_import_source_chk;
alter table bookings add constraint bookings_import_source_chk
  check (source is null or source = 'gymdesk_import');

alter table bookings drop constraint if exists bookings_gymdesk_ref_chk;
alter table bookings add constraint bookings_gymdesk_ref_chk
  check (gymdesk_ref is null or gymdesk_ref ~ '^[a-f0-9]{64}$');

alter table bookings drop constraint if exists bookings_recurrence_group_chk;
alter table bookings add constraint bookings_recurrence_group_chk
  check (recurrence_group is null or recurrence_group ~ '^[a-f0-9]{64}$');

alter table bookings drop constraint if exists bookings_import_batch_chk;
alter table bookings add constraint bookings_import_batch_chk
  check (import_batch is null or import_batch ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$');

create unique index if not exists bookings_gymdesk_ref_uidx
  on bookings (gymdesk_ref)
  where gymdesk_ref is not null;

create index if not exists bookings_import_batch_idx
  on bookings (import_batch)
  where import_batch is not null;

comment on column bookings.source is
  'gymdesk_import when the registrations importer wrote the seat. Other bookings leave this null.';
comment on column bookings.gymdesk_ref is
  'SHA-256 of school, person, class name, date, and time. A re-run updates this seat and does not insert another.';
comment on column bookings.booked_at is
  'When GymDesk recorded the booking.';
comment on column bookings.recurrence_group is
  'Shared hash for one person with 4 or more upcoming bookings of the same class name. The series is stored as one row per date.';
comment on column bookings.import_batch is
  'Batch label such as regs_2026-12-22. A later run replaces it with the later label.';

alter table events add column if not exists gymdesk_session_ref text;
alter table events add column if not exists import_batch text;

alter table events drop constraint if exists events_gymdesk_session_ref_chk;
alter table events add constraint events_gymdesk_session_ref_chk
  check (
    gymdesk_session_ref is null
    or (
      char_length(gymdesk_session_ref) between 1 and 80
      and gymdesk_session_ref !~* ('te' || 'l:')
      and gymdesk_session_ref !~* ('sm' || 's:')
    )
  );

alter table events drop constraint if exists events_import_batch_chk;
alter table events add constraint events_import_batch_chk
  check (import_batch is null or import_batch ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$');

create unique index if not exists events_gymdesk_session_ref_uidx
  on events (location_id, gymdesk_session_ref)
  where gymdesk_session_ref is not null;

create index if not exists events_import_batch_idx
  on events (import_batch)
  where import_batch is not null;

comment on column events.gymdesk_session_ref is
  'GymDesk session id for this school, date, and start time. Unique per school when set. Null on events that were not imported.';
comment on column events.import_batch is
  'Batch label such as regs_2026-12-22. A later run replaces it with the later label.';

alter table class_sessions add column if not exists gymdesk_session_ref text;
alter table class_sessions add column if not exists import_batch text;

alter table class_sessions drop constraint if exists class_sessions_gymdesk_session_ref_chk;
alter table class_sessions add constraint class_sessions_gymdesk_session_ref_chk
  check (
    gymdesk_session_ref is null
    or (
      char_length(gymdesk_session_ref) between 1 and 80
      and gymdesk_session_ref !~* ('te' || 'l:')
      and gymdesk_session_ref !~* ('sm' || 's:')
    )
  );

alter table class_sessions drop constraint if exists class_sessions_import_batch_chk;
alter table class_sessions add constraint class_sessions_import_batch_chk
  check (import_batch is null or import_batch ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$');

create unique index if not exists class_sessions_gymdesk_session_ref_uidx
  on class_sessions (location_id, gymdesk_session_ref)
  where gymdesk_session_ref is not null;

create index if not exists class_sessions_import_batch_idx
  on class_sessions (import_batch)
  where import_batch is not null;

comment on column class_sessions.gymdesk_session_ref is
  'GymDesk session id for this school and occurrence. Unique per school when set.';
comment on column class_sessions.import_batch is
  'Batch label such as regs_2026-12-22. A later run replaces it with the later label.';
