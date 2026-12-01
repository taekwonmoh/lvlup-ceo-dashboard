-- Waiver library: templates, versions, attachment rules, and signed copies.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Local tests may read this file. They do not need Postgres to run.
-- The ordered Supabase copy is 20261201000026_waivers.sql.
--
-- This does not replace the signed-row tables from 006_platform.sql:
--   waivers, member_documents, lead_waivers, party_waivers.
-- Those stay. A signed copy in waiver_signatures points at the exact
-- waiver_template_versions row the person signed.
-- The dry-run API serves the same catalog from crm/ui/waivers.js and
-- does not write these tables. WAIVER_ENFORCEMENT_ENABLED stays off.
-- No phone numbers. No live sends. Sample text only.

create table if not exists waiver_templates (
  code text primary key,
  title text not null,
  brand text not null check (brand in ('lvlup', 'goninja', 'both')),
  optional boolean not null default false,
  per_subject boolean not null default false,
  document_codes text[] not null default '{}',
  created_at timestamptz not null default now(),
  check (code ~ '^[a-z][a-z0-9_]{1,40}$'),
  check (char_length(title) between 3 and 80)
);

create table if not exists waiver_template_versions (
  id text primary key,
  template_code text not null references waiver_templates (code),
  version_number integer not null check (version_number > 0),
  body text not null,
  sections jsonb not null default '[]'::jsonb,
  require_resign boolean not null default false,
  published boolean not null default true,
  content_hash text,
  created_at timestamptz not null default now(),
  unique (template_code, version_number),
  check (char_length(body) between 8 and 8000),
  check (body !~* 'tel:' and body !~* 'sms:'),
  check (jsonb_typeof(sections) = 'array')
);

create table if not exists waiver_rules (
  id text primary key,
  subject_kind text not null check (subject_kind in ('membership', 'event', 'party')),
  subject_type text not null,
  template_code text not null references waiver_templates (code),
  location_id text references locations (id),
  brand text not null default '',
  required boolean not null default true,
  check (brand in ('', 'lvlup', 'goninja')),
  check (subject_type ~ '^[a-z0-9_]+$')
);

create table if not exists waiver_item_overrides (
  id uuid primary key default gen_random_uuid(),
  subject_kind text not null check (subject_kind in ('membership', 'event', 'party')),
  subject_id text not null,
  template_code text not null references waiver_templates (code),
  mode text not null check (mode in ('add', 'remove')),
  unique (subject_kind, subject_id, template_code)
);

create table if not exists waiver_signatures (
  id text primary key,
  template_code text not null,
  version_id text not null references waiver_template_versions (id),
  version_number integer not null,
  subject_kind text not null,
  subject_id text not null,
  participant_id text not null,
  participant_name text not null,
  minor boolean not null default true,
  guardian_name text not null default '',
  relationship text not null default '',
  method text not null check (method in ('drawn', 'typed')),
  signature_data text not null,
  initials jsonb not null default '{}'::jsonb,
  checks jsonb not null default '{}'::jsonb,
  consent_accepted boolean not null,
  consent_text text not null,
  signed_at timestamptz not null,
  ip_address text not null default 'sample',
  user_agent text not null default 'sample',
  document_hash text not null,
  signer_group_id text not null,
  html_record text,
  dry_run boolean not null default true,
  created_at timestamptz not null default now(),
  check (consent_accepted = true),
  check (dry_run = true),
  check (char_length(participant_name) between 2 and 80),
  check (signature_data !~* '^https?://' and signature_data !~* 'tel:' and signature_data !~* 'sms:'),
  check (ip_address = 'sample' or ip_address ~ '^(203\.0\.113|192\.0\.2|198\.51\.100)\.'),
  check (
    minor = false
    or (
      char_length(guardian_name) between 3 and 80
      and relationship in ('Parent', 'Guardian', 'Grandparent')
    )
  )
);

create index if not exists waiver_signatures_participant_idx
  on waiver_signatures (participant_id, template_code, version_id);

alter table waiver_templates enable row level security;
alter table waiver_template_versions enable row level security;
alter table waiver_rules enable row level security;
alter table waiver_item_overrides enable row level security;
alter table waiver_signatures enable row level security;

drop policy if exists waiver_templates_read on waiver_templates;
create policy waiver_templates_read on waiver_templates for select to crm_app using (true);
drop policy if exists waiver_versions_read on waiver_template_versions;
create policy waiver_versions_read on waiver_template_versions for select to crm_app using (true);
drop policy if exists waiver_rules_read on waiver_rules;
create policy waiver_rules_read on waiver_rules for select to crm_app using (true);
drop policy if exists waiver_overrides_read on waiver_item_overrides;
create policy waiver_overrides_read on waiver_item_overrides for select to crm_app using (true);
drop policy if exists waiver_signatures_read on waiver_signatures;
create policy waiver_signatures_read on waiver_signatures for select to crm_app using (true);

grant select on waiver_templates, waiver_template_versions, waiver_rules, waiver_item_overrides, waiver_signatures to crm_app;

insert into waiver_templates (code, title, brand, optional, per_subject, document_codes) values
  ('lvlup_membership', 'LVLUP Membership Waiver', 'lvlup', false, false, '{}'),
  ('goninja_membership', 'Go Ninja Membership Waiver', 'goninja', false, false, '{birthday_waiver_host,goninja_waiver}'),
  ('event_tournament', 'Event/Tournament Waiver', 'both', false, true, '{}'),
  ('party_guest', 'Party Guest Waiver', 'both', false, true, '{birthday_waiver_guest}'),
  ('fitboxing_adult', 'Fitboxing/Adult Waiver', 'lvlup', false, false, '{}'),
  ('photo_release', 'Photo/Media Release', 'both', true, false, '{}'),
  ('trial_class', 'Trial Class Waiver', 'both', false, false, '{}')
on conflict (code) do nothing;

insert into waiver_template_versions (id, template_code, version_number, body, sections, require_resign) values
  ('lvlup_membership-v1', 'lvlup_membership', 1, 'Sample LVLUP membership waiver for {participant_name} at {school} on {date}. Guardian {guardian_name}. Version 1.', '[]'::jsonb, false),
  ('lvlup_membership-v2', 'lvlup_membership', 2, 'Sample LVLUP membership waiver for {participant_name} at {school} on {date}. Guardian {guardian_name}. Version 2 asks for a new signature.', '[]'::jsonb, true),
  ('goninja_membership-v1', 'goninja_membership', 1, 'Sample Go Ninja waiver for {participant_name} at {school} on {date}. First birthday booking uses this waiver.', '[]'::jsonb, false),
  ('event_tournament-v1', 'event_tournament', 1, 'Sample event waiver for {participant_name} at {school} on {date}.', '[]'::jsonb, false),
  ('party_guest-v1', 'party_guest', 1, 'Sample party guest waiver for {participant_name} at {school} on {date}.', '[]'::jsonb, false),
  ('fitboxing_adult-v1', 'fitboxing_adult', 1, 'Sample fitboxing waiver for {participant_name} at {school} on {date}.', '[]'::jsonb, false),
  ('photo_release-v1', 'photo_release', 1, 'Optional photo release for {participant_name} at {school}.', '[]'::jsonb, false),
  ('trial_class-v1', 'trial_class', 1, 'Sample trial class waiver for {participant_name} at {school} on {date}.', '[]'::jsonb, false)
on conflict (id) do nothing;

insert into waiver_rules (id, subject_kind, subject_type, template_code, brand) values
  ('m-tkd', 'membership', 'tkd', 'lvlup_membership', ''),
  ('m-ninja', 'membership', 'goninja', 'goninja_membership', ''),
  ('m-fit', 'membership', 'fitboxing', 'fitboxing_adult', 'lvlup'),
  ('m-mini', 'membership', 'mini_tigers', 'lvlup_membership', ''),
  ('m-trial', 'membership', 'trial', 'trial_class', ''),
  ('e-tournament', 'event', 'tournament', 'event_tournament', ''),
  ('e-seminar', 'event', 'seminar', 'event_tournament', ''),
  ('e-camp', 'event', 'camp', 'event_tournament', ''),
  ('e-belt', 'event', 'belt_test', 'event_tournament', ''),
  ('e-pno', 'event', 'parents_night_out', 'event_tournament', ''),
  ('e-clinic', 'event', 'clinic', 'event_tournament', ''),
  ('p-host-ninja', 'party', 'host', 'goninja_membership', 'goninja'),
  ('p-host-lvlup', 'party', 'host', 'lvlup_membership', 'lvlup'),
  ('p-guest', 'party', 'guest', 'party_guest', '')
on conflict (id) do nothing;
