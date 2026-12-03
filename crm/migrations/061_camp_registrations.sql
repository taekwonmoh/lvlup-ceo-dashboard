-- Go Ninja summer-camp public registration (camp-registration).
--
-- One PUBLIC, no-login registration experience for Go Ninja summer camps: a website
-- visitor picks several camp weeks, adds several children, collects a waiver per
-- child, and completes with a PREVIEW / no-charge checkout that records a payment
-- INTENT only. A camp week is an existing `events` row (migrations 001 / 004 / 025)
-- with event_type='camp' and brand='goninja'; this migration does NOT re-model the
-- events table, the waiver library (migration 026), or the booking engine.
--
-- Why new tables instead of extending: a public visitor has no member_id and no
-- lead_id, so the shipped `event_registrations` CHECK (member_id or lead_id present)
-- cannot hold an anonymous pre-registration, and no shipped table tracks a per-child
-- waiver REQUIREMENT before a signature exists. These three additive tables hold that
-- anonymous cart/registration and point at the EXISTING waiver model for the signed
-- copy: `camp_registration_waivers.signature_id` references `waiver_signatures (id)`
-- (migration 026) and `template_code` is the same template the waiver engine resolves
-- for an event/camp subject. No existing table is altered or dropped.
--
-- Posture (every line true):
--   * Do not apply to Supabase project xxyndswrierztzdbjvrd or any other live database.
--   * Do not deploy it. Local tests may read this file; they do not need Postgres.
--   * Performs no deletion. Additive and idempotent (create table if not exists).
--   * Does not enable charging, deletion, delivery, QBO, or webhooks.
--   * The `charged` column is pinned false by a CHECK constraint, so NO row in this
--     schema can ever record a real charge. Completion is gated off by
--     CAMP_REGISTRATION_ENABLED and, when on, only records a preview payment intent.
--
-- Numbered 061. Migrations 057 (rank), 058 (pro-shop), 059 (members-pipeline),
-- 060 (external_ids firebase_events) are on main; the next migration must be 062_*.

create table if not exists camp_registrations (
  id uuid primary key default gen_random_uuid(),
  -- Opaque public handle. The only id a website visitor ever sees or sends; a
  -- registrant reaches ONLY their own registration by this key.
  reg_key text not null unique,
  -- Client-supplied idempotency key, so a re-submitted cart does not duplicate.
  client_key text unique,
  brand text not null check (brand in ('lvlup', 'goninja')),
  location_id text references locations (id),
  contact_name text not null,
  -- The buyer's email for the receipt. No phone number is collected here.
  contact_email text not null,
  subtotal_cents integer not null default 0 check (subtotal_cents >= 0),
  total_cents integer not null default 0 check (total_cents >= 0),
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'cancelled')),
  -- 'none' until a PREVIEW completion records an intent. Never a settled charge.
  payment_status text not null default 'none' check (payment_status in ('none', 'preview_authorized')),
  -- Pinned false: this table can NEVER claim a real charge. The complete step only
  -- records a preview payment intent; it never settles money.
  charged boolean not null default false check (charged = false),
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  check (char_length(contact_name) between 1 and 120),
  check (char_length(contact_email) between 3 and 160)
);

create index if not exists camp_registrations_status_idx
  on camp_registrations (status);

-- One row per (child, week). A camp week is an events row; child is a plain name on
-- the public cart (no member/lead identity). The unique key makes startRegistration
-- idempotent at the row level, so a retried cart re-inserts nothing.
create table if not exists camp_registration_items (
  id uuid primary key default gen_random_uuid(),
  registration_id uuid not null references camp_registrations (id) on delete cascade,
  event_id uuid not null references events (id),
  child_name text not null,
  child_age integer check (child_age is null or (child_age between 3 and 17)),
  week_label text,
  starts_on date,
  ends_on date,
  price_cents integer not null default 0 check (price_cents >= 0),
  created_at timestamptz not null default now(),
  unique (registration_id, event_id, child_name),
  check (char_length(child_name) between 1 and 120)
);

create index if not exists camp_registration_items_reg_idx
  on camp_registration_items (registration_id);

-- One waiver REQUIREMENT per (child, template). `template_code` is the same template
-- the waiver engine resolves for an event/camp subject; `signature_id` points at the
-- EXISTING signed-copy table (waiver_signatures, migration 026) once the waiver is
-- collected. 'needed' until then. No signature is written by this feature while
-- enforcement stays off.
create table if not exists camp_registration_waivers (
  id uuid primary key default gen_random_uuid(),
  registration_id uuid not null references camp_registrations (id) on delete cascade,
  child_name text not null,
  template_code text not null,
  status text not null default 'needed' check (status in ('needed', 'collected')),
  signature_id text references waiver_signatures (id),
  created_at timestamptz not null default now(),
  unique (registration_id, child_name, template_code),
  check (char_length(child_name) between 1 and 120)
);

create index if not exists camp_registration_waivers_reg_idx
  on camp_registration_waivers (registration_id);

comment on table camp_registrations is
  'Public Go Ninja camp registration (preview/no-charge). charged is pinned false; the complete step is gated by CAMP_REGISTRATION_ENABLED and records only a preview payment intent.';
comment on column camp_registrations.reg_key is
  'Opaque public handle. A registrant can read only their own registration by this key.';
comment on column camp_registration_waivers.signature_id is
  'References the existing waiver_signatures (migration 026) once a waiver is collected. Null while needed.';
