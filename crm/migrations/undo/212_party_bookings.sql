-- Takes back 212_party_bookings.sql. Not run by migrate: this folder is only for undoing by hand.
-- Put the Worker from before 210 back first. Undo 252, then 212, then 211, then 210. It stops, and changes
-- nothing, once a party was booked or brought over, because undoing would lose how it was paid.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from party_bookings where payment_source is not null) then
    raise exception 'STOP: there are paid parties. Their payment, links, and guests must be kept.';
  end if;
  if exists (select 1 from party_rsvps where submit_key_hash is not null or waiver_signed_at is not null) then
    raise exception 'STOP: guests have answered or signed. That must be kept.';
  end if;
end $guard$;

drop index if exists party_rsvps_submit_idx;
alter table party_rsvps
  drop column if exists submit_key_hash, drop column if exists parent_phone, drop column if exists is_birthday_child,
  drop column if exists waiver_signed_at, drop column if exists waiver_version, drop column if exists waiver_text_hash,
  drop column if exists staff_changed_at, drop column if exists desk_note,
  drop column if exists desk_note_for, drop column if exists listed_as;

alter table party_bookings drop constraint if exists party_bookings_paid_how_chk;
alter table party_bookings drop constraint if exists party_bookings_payment_source_chk;
alter table party_bookings
  drop column if exists payment_source, drop column if exists order_id, drop column if exists guest_code, drop column if exists host_code,
  drop column if exists second_child, drop column if exists children_expected, drop column if exists needs_check,
  drop column if exists needs_check_reason, drop column if exists outside_note, drop column if exists canceled_at,
  drop column if exists canceled_by, drop column if exists cancel_reason, drop column if exists cancel_fee_cents,
  drop column if exists refund_due_cents, drop column if exists moved_at, drop column if exists moved_by,
  drop column if exists staff_changed_at, drop column if exists created_by, drop column if exists updated_at;

delete from schema_migrations where name = '212_party_bookings.sql';
commit;
