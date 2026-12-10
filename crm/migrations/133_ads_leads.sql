-- Meta and Google ads leads: intake log, private raw payloads, click attribution,
-- per-school ad settings, and a conversion queue.
-- Numbered 133. 132 is crm/migrations/132_curriculum_video_catalog.sql on the
-- open curriculum pull request. This file keeps the next free number.
-- Apply only on the CRM test copy. Do not apply this file to Supabase project
-- xxyndswrierztzdbjvrd or any other live database. Do not deploy it.
-- No tokens, pixels are ids only. Every statement is idempotent.

create table if not exists ad_intake_log (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  external_id text not null,
  location_id text references locations (id),
  lead_id uuid references leads (id),
  status text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ad_intake_log_provider_chk check (provider in ('meta', 'google', 'json', 'website')),
  constraint ad_intake_log_status_chk check (
    status in ('received', 'created', 'updated', 'duplicate', 'awaiting_fetch', 'rejected')
  ),
  constraint ad_intake_log_external_chk check (char_length(external_id) between 1 and 200),
  unique (provider, external_id)
);

create index if not exists ad_intake_log_lead_idx on ad_intake_log (lead_id);

create table if not exists ad_lead_payloads (
  id uuid primary key default gen_random_uuid(),
  intake_id uuid not null references ad_intake_log (id),
  location_id text references locations (id),
  raw jsonb not null,
  created_at timestamptz not null default now()
);

comment on table ad_lead_payloads is
  'Private raw ad-platform payload. Staff routes do not return this table.';

create table if not exists lead_ad_attribution (
  lead_id uuid primary key references leads (id),
  location_id text not null references locations (id),
  provider text not null,
  source text not null,
  campaign_id text,
  campaign_name text,
  adset_id text,
  ad_id text,
  form_id text,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  utm_content text,
  utm_term text,
  gclid text,
  gbraid text,
  wbraid text,
  fbclid text,
  fbc text,
  fbp text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists lead_ad_attribution_loc_idx
  on lead_ad_attribution (location_id, source);

create table if not exists ad_school_settings (
  location_id text primary key references locations (id),
  meta_pixel_id text,
  meta_page_id text,
  google_customer_id text,
  google_lead_action_id text,
  google_trial_action_id text,
  google_enroll_action_id text,
  enroll_value_cents integer,
  updated_at timestamptz not null default now(),
  constraint ad_school_settings_value_chk check (
    enroll_value_cents is null or (enroll_value_cents >= 0 and enroll_value_cents <= 1000000)
  )
);

comment on table ad_school_settings is
  'Per-school ad ids. Access tokens stay in Worker secrets, never in this table.';

create table if not exists ad_conversion_queue (
  id uuid primary key default gen_random_uuid(),
  lead_id uuid references leads (id),
  location_id text not null references locations (id),
  platform text not null,
  event_name text not null,
  event_id text not null,
  status text not null default 'pending',
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error text,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  constraint ad_conversion_queue_platform_chk check (platform in ('meta', 'google')),
  constraint ad_conversion_queue_status_chk check (
    status in ('pending', 'sent', 'retry', 'failed', 'skipped')
  ),
  constraint ad_conversion_queue_attempts_chk check (attempts >= 0 and attempts <= 20),
  unique (platform, event_id)
);

create index if not exists ad_conversion_queue_due_idx
  on ad_conversion_queue (status, next_attempt_at);

create index if not exists leads_loc_email_lower_idx
  on leads (location_id, lower(email));

alter table ad_intake_log enable row level security;
alter table ad_lead_payloads enable row level security;
alter table lead_ad_attribution enable row level security;
alter table ad_school_settings enable row level security;
alter table ad_conversion_queue enable row level security;

revoke all on table ad_intake_log from anon, authenticated;
revoke all on table ad_lead_payloads from anon, authenticated;
revoke all on table lead_ad_attribution from anon, authenticated;
revoke all on table ad_school_settings from anon, authenticated;
revoke all on table ad_conversion_queue from anon, authenticated;
