-- First-check-in billing anchor wiring (ops-firstcheckin).
--
-- The billing-starts-on-first-check-in anchor reads memberships.first_checkin_at
-- (billing-wave2.ts loadMembership -> billingStart, and the same column in
-- platform-api.ts). Until now that column was set ONLY by schedule-booking.ts
-- noteFirstCheckin on the shipped staff attendance/booking path. A member whose
-- real first attendance is a live door punch (checkins, migration 040) or a
-- migrated GymDesk check-in (imported_first_checkins, migration 039) therefore
-- had a BLANK anchor and the enabled logic treated them as still "waiting".
--
-- This migration defines the single read-side source of truth for a member's
-- real first attendance and makes the derivation efficient. It does NOT change
-- any billing behavior by itself: it adds a read-only view and an index. The
-- separately gated ops-firstcheckin promotion (first-checkin-anchor.ts) is what
-- copies this derived date onto memberships.first_checkin_at, idempotently and
-- only into blanks (first means first; an already-set anchor is never moved).
--
-- Additive and idempotent: a read-only view (create or replace) and an index
-- created only when absent. No shipped table is altered, no column dropped, no
-- data rewritten. Does not enable charging, QuickBooks, delivery, or webhooks.
--
-- Numbered after 040. Local tests apply crm/migrations/041_first_checkin_anchor.sql.
-- The ordered Supabase copy would be 20261202000041_first_checkin_anchor.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

-- imported_first_checkins' primary key is (location_id, gymdesk_member_id); the
-- anchor derivation looks a member up by member_id, so give that lookup an index.
-- (checkins already has checkins_member_idx on (member_id, checkin_on).)
create index if not exists imported_first_checkins_member_idx
  on imported_first_checkins (member_id);

-- The member's real earliest attendance, across BOTH live door check-ins and
-- migrated GymDesk history. MIN over the union, grouped by member. A member with
-- no check-in in either source simply has no row here (the promotion then leaves
-- their anchor untouched). Read-only; the promotion selects from this view.
create or replace view member_real_first_checkin as
  select member_id, min(d) as first_checkin_on
  from (
    select member_id, checkin_on as d from checkins
    union all
    select member_id, first_checkin_on as d from imported_first_checkins
  ) s
  group by member_id;

comment on view member_real_first_checkin is
  'Single read-side source of truth for a member''s real first attendance (ops-firstcheckin): MIN across live door check-ins (checkins, 040) and migrated GymDesk history (imported_first_checkins, 039). The gated promotion in first-checkin-anchor.ts copies this date onto memberships.first_checkin_at only where that column is null, so a member''s billing anchor is their actual first attendance. Read-only: changes no billing behavior on its own.';
