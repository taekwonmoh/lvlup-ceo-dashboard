-- Live booking & capacity enforcement (ops-booking).
--
-- The class booking engine already exists: the shipped `bookings` table (one row
-- per seat, status in booked/waitlist/cancelled/...), `class_sessions` (capacity,
-- waitlist_capacity), the staff booking path (schedule-booking.ts
-- createStaffBookings), the family self-service preview path (platform-api.ts
-- POST /v1/sessions/:id/bookings), and promoteEarliestWaitlist. This step makes
-- family self-service booking SAFE to run live: capacity cannot be overbooked,
-- a full class rolls to a waitlist, and a member cannot be double-booked into the
-- same session.
--
-- This migration adds ONE thing the engine was missing — a DB-level guard against
-- double-booking the same session. It is:
--   * additive and idempotent (create index if not exists); no shipped table is
--     altered or dropped, no column changes, no data rewrite.
--   * a PARTIAL unique index over the ACTIVE statuses only. A member may hold at
--     most one active (booked or waitlist) seat per session. A cancelled / released
--     / no_show row is outside the predicate, so a member who cancels can re-book.
--
-- This index is also the race backstop for the atomic last-seat guard in
-- booking-capacity.ts: the booking inserts with `on conflict ... do nothing`, so
-- even if two requests slipped past the per-session row lock, the database admits
-- only one active seat for that member and the loser is told it already exists.
--
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or belfzlyvgjheudxhviyt, or to any other live database.
-- Local tests may apply crm/migrations/042_booking_capacity.sql.
-- No card data. No phone numbers. No live charges. No message delivery.
-- BOOKING_ENABLED stays off. This index only constrains; it writes nothing.

create unique index if not exists bookings_active_member_session_uidx
  on bookings (session_id, member_id)
  where member_id is not null and status in ('booked', 'waitlist');

comment on index bookings_active_member_session_uidx is
  'One active (booked or waitlist) seat per member per session. Cancelled, released, no_show and late_cancel rows are outside the predicate, so a member who cancels can book again. The booking path relies on this as the double-book guard and the last-seat race backstop.';
