-- GymDesk settings accountability: record WHO changed a location's operations settings, and
-- keep an append-only change history, so HQ can see who changed what and when. The settings
-- store (migration 095) tracked only updated_at.
--
-- Operational config only — nothing here charges, credits, or sends. Writes stay gated behind
-- GYMDESK_SETTINGS_ENABLED (default '0'); while off nothing persists.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion of data. Does not enable charging, deletion, delivery, QBO, or webhooks.

alter table gymdesk_settings add column if not exists updated_by text;

create table if not exists gymdesk_settings_changes (
  id uuid primary key default gen_random_uuid(),
  location_id text not null
    check (location_id in ('waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV')),
  changed_by text,
  changed_at timestamptz not null default now(),
  settings jsonb not null
);

create index if not exists gymdesk_settings_changes_loc_idx
  on gymdesk_settings_changes (location_id, changed_at desc);

comment on table gymdesk_settings_changes is
  'Append-only history of per-location GymDesk settings saves (who + when + the saved snapshot). Operational config, never a charge.';

-- Writes go through the API pool (service role, bypasses RLS); deny everyone else by
-- default, same as gymdesk_settings in migration 095.
alter table gymdesk_settings_changes enable row level security;
