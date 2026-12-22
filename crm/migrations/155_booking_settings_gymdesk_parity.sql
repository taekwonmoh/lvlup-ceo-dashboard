-- Per-school GymDesk booking settings, captured Dec 22, 2026.
--
-- Numbered 155. Idempotent and additive. Seeds gymdesk_settings.booking for
-- all six schools. Existing membership / attendance / billing / leads / shop /
-- email keys on a saved row are left in place. Nothing here charges, sends, or
-- deletes a booking.
--
-- Apply to the TEST CRM database only when reviewing this change.
-- Do not apply it to a live database. Do not deploy.

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_owner') then
    execute 'alter table gymdesk_settings owner to crm_owner';
  end if;
end $$;

alter table gymdesk_settings enable row level security;

insert into gymdesk_settings (location_id, settings, updated_at, updated_by)
values
  ('waunakee', jsonb_build_object('booking', '{
    "applyMembershipAccess": true,
    "disableOverdueBookings": false,
    "requireCardOnFile": true,
    "allowMemberCancel": true,
    "cancelNoticeHours": 0.2,
    "cancelNoticeUnit": "hours",
    "cancelNoticeValue": 0.2,
    "limitFutureBooking": false,
    "daysInAdvance": 14,
    "bookingCutoffHours": 0,
    "allowBookAfterStart": false,
    "membersSeeWhoBooked": true,
    "showBookingCountPublic": true,
    "autoCheckInAtStart": true,
    "allowRecurringBookings": false,
    "requireDocumentSignature": false,
    "notifications": {
      "confirmationAudience": "members_only",
      "reminderDayPrior": false,
      "noShowAfterMinutes": 10,
      "releaseNoShowToWaitlist": false,
      "stopWaitlistAfterMinutes": 15
    }
  }'::jsonb), now(), 'gymdesk-parity-2026-12-22'),
  ('verona', jsonb_build_object('booking', '{
    "applyMembershipAccess": true,
    "disableOverdueBookings": true,
    "requireCardOnFile": true,
    "allowMemberCancel": true,
    "cancelNoticeHours": 0.2,
    "cancelNoticeUnit": "hours",
    "cancelNoticeValue": 0.2,
    "limitFutureBooking": false,
    "daysInAdvance": 14,
    "bookingCutoffHours": null,
    "allowBookAfterStart": true,
    "membersSeeWhoBooked": true,
    "showBookingCountPublic": true,
    "autoCheckInAtStart": true,
    "allowRecurringBookings": false,
    "requireDocumentSignature": false,
    "notifications": {
      "confirmationAudience": "members_only",
      "reminderDayPrior": false,
      "noShowAfterMinutes": 10,
      "releaseNoShowToWaitlist": false,
      "stopWaitlistAfterMinutes": 15
    }
  }'::jsonb), now(), 'gymdesk-parity-2026-12-22'),
  ('eastmad', jsonb_build_object('booking', '{
    "applyMembershipAccess": true,
    "disableOverdueBookings": true,
    "requireCardOnFile": true,
    "allowMemberCancel": true,
    "cancelNoticeHours": 0.2,
    "cancelNoticeUnit": "hours",
    "cancelNoticeValue": 0.2,
    "limitFutureBooking": false,
    "daysInAdvance": 14,
    "bookingCutoffHours": 0,
    "allowBookAfterStart": true,
    "membersSeeWhoBooked": false,
    "showBookingCountPublic": true,
    "autoCheckInAtStart": true,
    "allowRecurringBookings": false,
    "requireDocumentSignature": false,
    "notifications": {
      "confirmationAudience": "members_only",
      "reminderDayPrior": false,
      "noShowAfterMinutes": 10,
      "releaseNoShowToWaitlist": false,
      "stopWaitlistAfterMinutes": 15
    }
  }'::jsonb), now(), 'gymdesk-parity-2026-12-22'),
  ('deforest', jsonb_build_object('booking', '{
    "applyMembershipAccess": true,
    "disableOverdueBookings": true,
    "requireCardOnFile": true,
    "allowMemberCancel": true,
    "cancelNoticeHours": 0.2,
    "cancelNoticeUnit": "hours",
    "cancelNoticeValue": 0.2,
    "limitFutureBooking": false,
    "daysInAdvance": 14,
    "bookingCutoffHours": null,
    "allowBookAfterStart": true,
    "membersSeeWhoBooked": true,
    "showBookingCountPublic": true,
    "autoCheckInAtStart": true,
    "allowRecurringBookings": false,
    "requireDocumentSignature": false,
    "notifications": {
      "confirmationAudience": "members_only",
      "reminderDayPrior": false,
      "noShowAfterMinutes": 10,
      "releaseNoShowToWaitlist": false,
      "stopWaitlistAfterMinutes": 15
    }
  }'::jsonb), now(), 'gymdesk-parity-2026-12-22'),
  ('goninjaW', jsonb_build_object('booking', '{
    "applyMembershipAccess": false,
    "disableOverdueBookings": false,
    "requireCardOnFile": true,
    "allowMemberCancel": false,
    "cancelNoticeHours": 72,
    "cancelNoticeUnit": "days",
    "cancelNoticeValue": 3,
    "limitFutureBooking": false,
    "daysInAdvance": null,
    "bookingCutoffHours": 0,
    "allowBookAfterStart": true,
    "membersSeeWhoBooked": false,
    "showBookingCountPublic": true,
    "autoCheckInAtStart": false,
    "allowRecurringBookings": true,
    "requireDocumentSignature": true,
    "notifications": {
      "confirmationAudience": "all",
      "reminderDayPrior": true,
      "noShowAfterMinutes": 10,
      "releaseNoShowToWaitlist": false,
      "stopWaitlistAfterMinutes": 15
    }
  }'::jsonb), now(), 'gymdesk-parity-2026-12-22'),
  ('goninjaV', jsonb_build_object('booking', '{
    "applyMembershipAccess": false,
    "disableOverdueBookings": false,
    "requireCardOnFile": false,
    "allowMemberCancel": false,
    "cancelNoticeHours": 72,
    "cancelNoticeUnit": "days",
    "cancelNoticeValue": 3,
    "limitFutureBooking": false,
    "daysInAdvance": null,
    "bookingCutoffHours": 0,
    "allowBookAfterStart": true,
    "membersSeeWhoBooked": true,
    "showBookingCountPublic": false,
    "autoCheckInAtStart": true,
    "allowRecurringBookings": false,
    "requireDocumentSignature": true,
    "notifications": {
      "confirmationAudience": "all",
      "reminderDayPrior": false,
      "noShowAfterMinutes": 10,
      "releaseNoShowToWaitlist": false,
      "stopWaitlistAfterMinutes": 15
    }
  }'::jsonb), now(), 'gymdesk-parity-2026-12-22')
on conflict (location_id) do update set
  settings = jsonb_set(
    coalesce(gymdesk_settings.settings, '{}'::jsonb),
    '{booking}',
    excluded.settings -> 'booking',
    true
  ),
  updated_at = now(),
  updated_by = excluded.updated_by;

comment on table gymdesk_settings is
  'Per-location GymDesk-style operations settings. Booking windows are enforced from settings.booking, falling back to the Dec 22, 2026 GymDesk parity defaults. Operational config, not money.';
