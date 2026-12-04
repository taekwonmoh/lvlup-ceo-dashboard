-- Membership lifecycle: date-ranged FREEZE / PAUSE (auto-resume) + TRANSFER
-- (program / location / plan), the owner-readiness MUST-HAVE on top of the
-- coarse "On Hold" pipeline status (members-pipeline, migration 059).
--
-- A FREEZE suspends recurring billing for a [start_on, end_on] window and resumes
-- automatically after end_on. It NEVER moves money: freezing SUSPENDS the gated
-- billing engine's scheduled drafts, it does not charge, refund, or move a dime.
-- Billing-suspended-not-moved is the whole contract here.
--
-- HOW THE BILLING ENGINE HONORS A FREEZE (no change to the billing engine):
--   The billing draft selection (crm/src/scheduled-tuition.ts) already SKIPS any
--   membership that has a row in the existing `holds` table with status in
--   ('approved','active') covering the draft day (HOLD_SQL + held()). So a freeze
--   REUSES the hold model: membership_lifecycle.ts writes an 'active' `holds` row
--   spanning [start_on, end_on], and the engine produces NO draft in that window.
--   AUTO-RESUME is the hold's own boundary: held() requires end_on >= day, so the
--   first draft on/after end_on bills normally again — nothing has to run to resume.
--   Ending a freeze early flips that hold to 'ended' (dropped from the skip set),
--   so billing resumes immediately. membership_freezes keeps the freeze-specific
--   lifecycle (auto_resume, reason, status, created_by) and points at that hold.
--
-- A TRANSFER moves a student to a new program / location / plan, repointing the
-- membership's plan_id (and location_id) so the NEXT scheduled draft bills the new
-- plan's rate — the billing engine joins the CURRENT plan (scheduled-tuition
-- MEMBER_SQL: join plans p on p.id = ms.plan_id), so a repointed plan_id is the
-- billing follow-through. No proration is charged here; nothing moves money.
-- The target program/tier combo is validated the same way conversion-enroll does
-- (no ADP / Legacy / Tiger-Leaders tier on an Unlimited plan; a tier only on the
-- 2x_week martial-arts track) in the application layer.
--
-- The lifecycle WRITE endpoints are staff/admin-scoped and gated by
-- MEMBERSHIP_LIFECYCLE_ENABLED (default '0'): while off every write returns
-- disabled and persists NOTHING. Reads (a membership's freezes / transfers) stay
-- available. Nothing here charges a card, calls the Authorize.net gateway, writes
-- an invoice, or reconciles billing in any path.
--
-- Additive + idempotent. `create table if not exists` / `create index if not
-- exists` only. It ALTERS no shipped column, DROPS nothing, and adds no enum
-- (status columns are plain text with a check constraint, like migration 059's
-- additions). It builds ON the schema that already exists: memberships, plans,
-- and holds (all 001_core).
--
-- Numbered 076. 074/075 are reserved by sibling sessions in this same group;
-- 073 and below are taken. Local tests apply it through crm/src/migrate.ts.
--
-- Do NOT apply this file to Supabase project xxyndswrierztzdbjvrd,
-- belfzlyvgjheudxhviyt, or any other live database. Do NOT deploy. It enables
-- no charging, no QBO, no delivery, and no webhooks. Local tests apply it
-- through crm/src/migrate.ts.

-- ---------------------------------------------------------------------------
-- membership_freezes — a date-ranged billing suspension with auto-resume.
--   * Each freeze points at the `holds` row it created (hold_id); that hold is
--     what the billing engine's existing draft selection honors. The freeze row
--     carries the freeze-specific lifecycle the holds table does not model:
--     a free-text reason, the auto_resume flag, the lifecycle status, and who
--     created it.
--   * status: 'active' while the freeze is in force, 'ended' once resumed (early
--     or at end_on), 'cancelled' when voided before it took effect. 'ended' and
--     'cancelled' leave the audit row; the matching hold is flipped to 'ended' so
--     billing resumes.
-- ---------------------------------------------------------------------------
create table if not exists membership_freezes (
  id uuid primary key default gen_random_uuid(),
  membership_id uuid not null references memberships (id),
  -- The holds row (001_core) that suspends billing for this window. Null only if
  -- a freeze was recorded without a backing hold (never in normal operation).
  hold_id uuid references holds (id),
  start_on date not null,
  end_on date not null,
  -- Free text (e.g. "summer break", "medical hold"); the holds row carries the
  -- mapped hold_reason enum + this text as its note.
  reason text,
  -- Resume automatically after end_on (the default and the engine's behavior).
  auto_resume boolean not null default true,
  status text not null default 'active'
    check (status in ('active', 'ended', 'cancelled')),
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (end_on >= start_on)
);

create index if not exists membership_freezes_membership_idx
  on membership_freezes (membership_id);
create index if not exists membership_freezes_active_idx
  on membership_freezes (membership_id, status)
  where status = 'active';

-- ---------------------------------------------------------------------------
-- membership_transfers — an effective-dated program / location / plan move.
--   Records both sides so the move is auditable; the membership row itself is
--   repointed to to_plan_id / to_location_id, which is the billing follow-through.
-- ---------------------------------------------------------------------------
create table if not exists membership_transfers (
  id uuid primary key default gen_random_uuid(),
  membership_id uuid not null references memberships (id),
  from_program text,
  to_program text,
  from_location_id text,
  to_location_id text,
  from_plan_id uuid,
  to_plan_id uuid,
  effective_on date not null,
  reason text,
  created_by text,
  created_at timestamptz not null default now()
);

create index if not exists membership_transfers_membership_idx
  on membership_transfers (membership_id);
