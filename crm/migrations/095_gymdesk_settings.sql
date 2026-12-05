-- Per-location GymDesk-style operations settings (the staff HQ "Settings" console).
--
-- crm/ui/gymdesk-settings.js mirrors the policy doc (crm/src/gymdesk-policy.ts) and
-- lets an admin edit per-school booking / membership / attendance / billing / leads /
-- shop / email settings. Until now the console's Save was an explicit no-op ("writes
-- are off"); edits lived only in page state. This table persists the edited settings
-- per location so the console is a real control.
--
-- One row per location; `settings` is the canonical settings object (the seven
-- category keys) as JSON. These are OPERATIONAL settings, not money: nothing here
-- charges, credits, or sends. Writes go through the API pool (service role) only and
-- are gated behind GYMDESK_SETTINGS_ENABLED (default '0'); while off nothing persists.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion. Does not enable charging, deletion, delivery, QBO, or webhooks.

create table if not exists gymdesk_settings (
  location_id text primary key
    check (location_id in ('waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV')),
  -- The canonical settings object: { booking, membership, attendance, billing, leads,
  -- shop, email }. Validated and size-bounded by the handler before it is written.
  settings jsonb not null,
  updated_at timestamptz not null default now()
);

comment on table gymdesk_settings is
  'Per-location GymDesk-style operations settings edited in the staff HQ Settings console (mirrors gymdesk-policy.ts). Operational config, not money. One row per location; settings is the canonical 7-category object as JSON. Written only by the API pool (service role), gated by GYMDESK_SETTINGS_ENABLED. No card/token/charge data.';

alter table gymdesk_settings enable row level security;
