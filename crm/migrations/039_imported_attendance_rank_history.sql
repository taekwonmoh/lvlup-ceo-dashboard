-- Cutover attendance (check-in) history and belt/rank history (mig-history).
-- Brings over each migrated member's GymDesk class check-ins and rank-award
-- history so the CRM's progress tracking and the billing anchor have the real
-- past, not a blank slate. Dates are preserved verbatim from GymDesk.
--
-- Three RECORD-ONLY additive tables, siblings of imported_billing_schedules,
-- imported_account_balances, and imported_cim_links:
--   * imported_checkins       — one row per class check-in (date, location,
--                               class/program/instructor), keyed on a
--                               deterministic GymDesk ref so a re-run updates in
--                               place and never duplicates a check-in.
--   * imported_first_checkins — one derived row per migrated member: the real
--                               first (and last) check-in date and the count.
--                               This is the authoritative value a later, SEPARATELY
--                               GATED ops-firstcheckin step promotes onto
--                               memberships.first_checkin_at. It is RECORDED here,
--                               never applied: this migration never writes
--                               memberships and never changes billing behavior.
--   * imported_rank_history   — one row per rank award (raw GymDesk belt resolved
--                               through ranks.ts to a canonical rank + CRM rank id
--                               when it resolves), keyed on a deterministic GymDesk
--                               ref. The latest award per member is flagged
--                               is_current; the shipped member_rank_events table is
--                               NOT written here (flagged, not clobbered) — a later
--                               gated step promotes the current rank.
--
-- None of this charges, calls the network, or alters a shipped table. The
-- attendance table (attendance), member_rank_events, and memberships are all left
-- exactly as they are; history is recorded alongside them for mig-validate to
-- reconcile and for a later gated step to apply.
--
-- Numbered after 038. Additive and idempotent: each table is created only when
-- absent and no shipped table is altered.
-- Local tests apply crm/migrations/039_imported_attendance_rank_history.sql.
-- The ordered Supabase copy is 20261202000039_imported_attendance_rank_history.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, QuickBooks, delivery, or webhooks.

create table if not exists imported_checkins (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  gymdesk_member_id text not null,
  member_id uuid not null references members (id),
  family_id uuid references families (id),
  -- Deterministic natural key: member + date + class/type. A re-run of the same
  -- export hits the same ref and updates in place rather than duplicating.
  gymdesk_ref text not null,
  checkin_on date not null,
  class_name text,
  program text,
  instructor text,
  imported_at timestamptz not null default now(),
  unique (gymdesk_ref)
);

create index if not exists imported_checkins_member_idx
  on imported_checkins (member_id, checkin_on);
create index if not exists imported_checkins_location_idx
  on imported_checkins (location_id, checkin_on);

create table if not exists imported_first_checkins (
  location_id text not null references locations (id),
  gymdesk_member_id text not null,
  member_id uuid not null references members (id),
  family_id uuid references families (id),
  -- The real first attendance on record, the value ops-firstcheckin would anchor
  -- billing to. Recorded only; never written onto memberships.first_checkin_at here.
  first_checkin_on date not null,
  last_checkin_on date not null,
  checkin_count integer not null default 0 check (checkin_count >= 0),
  imported_at timestamptz not null default now(),
  -- One derived summary per migrated member per school, so a re-run overwrites.
  primary key (location_id, gymdesk_member_id)
);

create table if not exists imported_rank_history (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  gymdesk_member_id text not null,
  member_id uuid not null references members (id),
  family_id uuid references families (id),
  -- Deterministic natural key: member + raw rank + awarded date.
  gymdesk_ref text not null,
  raw_rank text not null,
  program text,
  -- resolveRank canonical id (e.g. songahm.yellow); null when the belt does not
  -- resolve in its program — the row is still RECORDED (resolved = false), flagged
  -- for mig-validate, never dropped.
  canonical_rank_id text,
  -- The CRM ranks.id for that canonical id when it exists. Null when unresolved.
  rank_id uuid references ranks (id),
  -- Rank-ladder position (ranks.ts sortOrder), so the latest award is unambiguous.
  sort_order integer,
  awarded_on date,
  event_type text,
  instructor text,
  resolved boolean not null default false,
  -- The latest award per member = the member's current rank. A later gated step
  -- promotes this; member_rank_events (shipped) is not written from here.
  is_current boolean not null default false,
  imported_at timestamptz not null default now(),
  unique (gymdesk_ref)
);

create index if not exists imported_rank_history_member_idx
  on imported_rank_history (member_id, awarded_on);
create index if not exists imported_rank_history_current_idx
  on imported_rank_history (member_id) where is_current;

comment on table imported_checkins is
  'Cutover attendance/check-in history (mig-history). One row per GymDesk class check-in attributed to a migrated member, keyed on a deterministic GymDesk ref (member + date + class) and idempotent. Record-only: it never writes the shipped attendance table and enables no charging.';
comment on table imported_first_checkins is
  'Derived first/last check-in per migrated member (mig-history). The authoritative first-attendance date a later gated ops-firstcheckin step promotes onto memberships.first_checkin_at. Recorded here, never applied here: this does not change billing behavior.';
comment on table imported_rank_history is
  'Cutover belt/rank history (mig-history). One row per rank award, raw GymDesk belt resolved through ranks.ts to a canonical rank + CRM rank id when it resolves (resolved = false and recorded when it does not). The latest award per member is is_current. Record-only: the shipped member_rank_events table is not written from here.';
