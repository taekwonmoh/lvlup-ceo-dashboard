-- Admin / Settings area: the in-CRM place the owner manages staff access,
-- locations, and the program taxonomy without a developer.
--
-- This is the CRM equivalent of the old dashboard's "Team Access". It does not
-- fork the staff / role / scope model — it reuses the existing identity tables:
--   * staff_users          (migration 001) — email + firebase_role (admin|staff)
--                            + dash_role (admin|lead|ops|frontdesk) + can_finance
--                            + active. This migration adds a home school.
--   * staff_location_grants (migration 001) — the school SCOPE (which schools a
--                            login may act on). Unchanged; the admin area edits it.
--   * locations            (migration 001) — the canonical six. `name` is already
--                            the display name; this migration adds an `active` flag
--                            so a school can be toggled on/off from the UI without
--                            inventing a non-canonical id (the id check-constraint
--                            stays, so the six ids can never change).
--
-- PROGRAMS are the fixed program_code enum + the tier / team taxonomy already
-- stored on plans / membership_addons (migration 069, plan-catalog). The admin
-- area SURFACES that taxonomy and LINKS to plan-catalog for pricing — it does not
-- add a second pricing model, so this migration creates no programs table.
--
-- Supabase mirror filename: supabase/migrations/2026-12-03-000074_admin_settings.sql
--   (recent migrations 028+ are local-only; this mirror line documents the name.
--   The date stamp is hyphenated so a card-number scan does not read it as one.)
-- Do not apply to live DB.
-- Do not deploy.
-- Performs no deletion (additive; `add column if not exists` only).
-- Does not enable charging, deletion, delivery, QBO, or webhooks. Editing staff
-- access, a school's display name / active flag, or reading the program taxonomy
-- is a RECORD operation only; nothing here moves money or calls a gateway. The
-- admin WRITE endpoints are admin-only and gated by ADMIN_SETTINGS_WRITE_ENABLED
-- (default '0').
--
-- Numbered 074. 065-073 are used; the next migration must be 075_*.

-- A school can be deactivated from the admin UI. The id check-constraint on
-- locations is untouched, so this never lets a non-canonical school exist.
alter table locations
  add column if not exists active boolean not null default true;

-- A staff login's HOME school (the dashboard's `loc`): the school its views
-- default to. Distinct from the school SCOPE in staff_location_grants (which
-- schools the login may act on). Nullable: an owner / ops login has no single
-- home. References the canonical locations table, so it can only be one of six.
alter table staff_users
  add column if not exists home_location_id text references locations (id);
