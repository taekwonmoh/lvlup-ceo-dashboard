-- Students with a reservation are checked in by the system when their class starts.
--
-- Numbered 198. Additive and idempotent. Safe to re-run, and safe to apply while the Worker
-- from before it is live: that Worker neither reads nor writes anything new here.
-- Nothing happens until an owner turns it on at a school and picks the first day. It checks
-- nobody in by itself, charges nothing, sends nothing, and deletes no row.
-- Undo: migrations/undo/198_auto_checkin.sql.

alter table locations add column if not exists auto_checkin_on boolean not null default false;
alter table locations add column if not exists auto_checkin_from date;
alter table locations drop constraint if exists locations_auto_checkin_chk;
alter table locations add constraint locations_auto_checkin_chk check (not auto_checkin_on or auto_checkin_from is not null);

comment on column locations.auto_checkin_on is
  'Set by an owner in Settings, Class booking. The system checks booked students in when class starts.';
comment on column locations.auto_checkin_from is
  'The first day the system checks anyone in at this school. Classes before it are never touched.';

-- A booking is decided once: checked in, refused, or marked by staff. After that the system leaves it alone.
alter table bookings add column if not exists auto_checkin_at timestamptz;
alter table bookings add column if not exists auto_checkin_note text;

comment on column bookings.auto_checkin_at is
  'When the system or staff settled whether this student came. The system never looks at the booking again.';
comment on column bookings.auto_checkin_note is
  'Why the system did not check the student in: inactive_membership, membership_frozen, waiver_required, moved_up (from the waitlist after class started), or booked_again (after staff said Did not come).';

create index if not exists bookings_auto_checkin_idx on bookings (session_id)
  where status = 'booked' and auto_checkin_at is null and member_id is not null;

-- 'system' joins the ways a check-in is written. Every row there now still passes.
do $$
declare found record;
begin
  for found in
    select conname from pg_constraint
     where conrelid = 'checkins'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%source%'
  loop
    execute format('alter table checkins drop constraint %I', found.conname);
  end loop;
end $$;
alter table checkins add constraint checkins_source_check check (source in ('kiosk', 'qr', 'manual', 'staff', 'system'));
create index if not exists checkins_session_idx on checkins (class_session_id) where class_session_id is not null;
