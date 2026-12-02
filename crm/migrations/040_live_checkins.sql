-- Live door check-in capture (ops-checkin).
-- Records a MEMBER's (student's) attendance when they arrive at the door, in
-- real time, so attendance is captured live instead of only migrated. This is
-- STUDENT/MEMBER attendance at the door — NOT the #clock staff timeclock and
-- NOT the shipped session `attendance` table (which staff fill from a class
-- roster). It is a new, separate thing: a self-serve kiosk/QR arrival punch.
--
-- ONE additive table, a sibling of the shipped attendance table and of the
-- record-only imported_checkins (039). It mirrors imported_checkins' column
-- conventions (location_id, member_id, family_id, a date column, source) so the
-- two read the same shape, but holds LIVE punches rather than migrated history.
--
--   * checkins — one row per live arrival. A deterministic dedupe_key makes the
--                same member's second punch for the same session/day a no-op
--                (insert ... on conflict do nothing), so a double-tap or a retry
--                never doubles attendance.
--
-- RECORD-ONLY for billing: this table stores attendance and nothing else. It
-- never writes memberships, never touches memberships.first_checkin_at, never
-- charges, and never calls the network. The billing-starts-on-first-check-in
-- anchor still reads memberships.first_checkin_at exactly as today; a later,
-- SEPARATELY GATED ops-firstcheckin step is what will promote a live first
-- check-in onto that column. This migration changes no billing behavior.
--
-- Numbered after 039. Additive and idempotent: the table and its indexes are
-- created only when absent and no shipped table is altered.
-- Local tests apply crm/migrations/040_live_checkins.sql.
-- The ordered Supabase copy would be 20261202000040_live_checkins.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, QuickBooks, delivery, or webhooks.

create table if not exists checkins (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members (id),
  -- Denormalized from the member at punch time, like imported_checkins, so a
  -- read never has to re-join families.
  family_id uuid references families (id),
  location_id text not null references locations (id),
  -- The live moment of arrival (server clock). checkin_on is that moment's
  -- America/Chicago calendar date, the grain the day-dedup and the reads use.
  checked_in_at timestamptz not null default now(),
  checkin_on date not null,
  source text not null default 'kiosk' check (source in ('kiosk', 'qr', 'manual', 'staff')),
  -- Optional class the arrival is for. Null for a plain door/open-mat punch.
  class_session_id uuid references class_sessions (id),
  program text,
  -- Deterministic idempotency guard, computed by the recorder:
  --   session punch -> sess:<member>:<session>   (one per member per session)
  --   plain punch   -> day:<member>:<loc>:<date> (one per member per school per day)
  -- unique(dedupe_key) turns a repeat punch into a no-op instead of a duplicate.
  dedupe_key text not null,
  created_at timestamptz not null default now(),
  unique (dedupe_key)
);

create index if not exists checkins_member_idx on checkins (member_id, checkin_on);
create index if not exists checkins_location_idx on checkins (location_id, checkin_on);

comment on table checkins is
  'Live door check-in capture (ops-checkin). One row per member arrival, keyed on a deterministic dedupe_key (member + session, or member + school + day) so a repeat punch is a no-op. Student attendance, separate from the staff #clock timeclock and from the shipped session attendance table. Record-only: it never writes memberships/first_checkin_at and enables no charging; a later gated ops-firstcheckin step promotes a live first check-in onto the billing anchor.';
