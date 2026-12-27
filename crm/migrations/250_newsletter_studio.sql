-- Visual newsletter studio: drafts, templates, images, scheduled sends, and history.
--
-- Numbered 250. 224 through 231 and 243 through 249 are reserved. 232, 240, and
-- 241 are already applied. 233 is in pull request 422. 234, 235, 236, and 242
-- are in pull request 425. This file keeps every feature-flag key those
-- migrations use, including waiver_easy_sign, and adds newsletter_studio.
--
-- The switch starts off. Nothing here sends a message, writes Firebase, or
-- writes Storage. Safe to run again.
--
-- The key check is rebuilt from the keys already allowed, the keys already
-- stored, and newsletter_studio. A later migration that rewrites the check
-- must be followed by re-applying this file. See docs/crm/NEWSLETTER-STUDIO.md.

do $$
declare
  def text := '';
  keys text[] := array[
    'newsletter_studio',
    'profile_edit',
    'member_self_edit',
    'public_enroll_checkout',
    'waiver_easy_sign',
    'bot_access',
    'html_newsletter',
    'participant_email',
    'session_copy',
    'party_concierge',
    'first_class_followups'
  ];
  found text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    for found in select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]
    loop
      keys := array_append(keys, found);
    end loop;
  end if;
  keys := keys || coalesce((select array_agg(key) from crm_feature_flags), '{}');
  keys := array(select distinct unnest(keys) order by 1);
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute format(
    'alter table crm_feature_flags add constraint crm_feature_flags_key_check check (key in (%s))',
    (select string_agg(quote_literal(k), ', ') from unnest(keys) as k)
  );
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('newsletter_studio', false, 'The newsletter studio stays off until the owner turns it on.')
on conflict (key) do nothing;

create table if not exists newsletter_studio_images (
  id uuid primary key default gen_random_uuid(),
  location_id text references locations (id),
  created_by text not null,
  content_type text not null,
  bytes bytea not null,
  byte_size integer not null,
  width integer,
  height integer,
  created_at timestamptz not null default now(),
  check (content_type in ('image/jpeg', 'image/png', 'image/webp')),
  check (byte_size > 0 and byte_size <= 2097152)
);

create index if not exists newsletter_studio_images_author_idx
  on newsletter_studio_images (created_by, created_at desc);

create table if not exists newsletter_studio_drafts (
  id uuid primary key default gen_random_uuid(),
  created_by text not null,
  brand text not null default 'lvlup',
  subject text not null default '',
  html text not null default '',
  audience jsonb not null default '{}'::jsonb,
  status text not null default 'draft',
  scheduled_at timestamptz,
  scheduled_local text,
  send_id uuid,
  source_id uuid,
  bot_prepared boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (brand in ('lvlup', 'goninja')),
  check (status in ('draft', 'scheduled', 'sending', 'sent', 'attention', 'canceled')),
  check (char_length(subject) <= 200),
  check (char_length(html) <= 120000)
);

create index if not exists newsletter_studio_drafts_author_idx
  on newsletter_studio_drafts (created_by, updated_at desc);
create index if not exists newsletter_studio_drafts_due_idx
  on newsletter_studio_drafts (scheduled_at)
  where status = 'scheduled';

create table if not exists newsletter_studio_templates (
  id uuid primary key default gen_random_uuid(),
  created_by text not null,
  name text not null,
  brand text not null default 'lvlup',
  subject text not null default '',
  html text not null default '',
  starter boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (brand in ('lvlup', 'goninja')),
  check (char_length(name) between 1 and 80),
  check (char_length(subject) <= 200),
  check (char_length(html) <= 120000)
);

create index if not exists newsletter_studio_templates_author_idx
  on newsletter_studio_templates (created_by, updated_at desc);

create table if not exists newsletter_studio_sends (
  id uuid primary key default gen_random_uuid(),
  draft_id uuid not null references newsletter_studio_drafts (id),
  send_id uuid not null unique,
  created_by text not null,
  subject text not null,
  html text not null,
  text_body text not null,
  audience jsonb not null default '{}'::jsonb,
  status text not null default 'queued',
  scheduled_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  recipient_count integer not null default 0,
  sent_count integer not null default 0,
  held_count integer not null default 0,
  failed_count integer not null default 0,
  created_at timestamptz not null default now(),
  check (status in ('queued', 'scheduled', 'sending', 'sent', 'attention', 'canceled', 'failed'))
);

create index if not exists newsletter_studio_sends_draft_idx
  on newsletter_studio_sends (draft_id, created_at desc);
create index if not exists newsletter_studio_sends_due_idx
  on newsletter_studio_sends (scheduled_at)
  where status in ('queued', 'scheduled', 'sending', 'attention');

create table if not exists newsletter_studio_recipients (
  id uuid primary key default gen_random_uuid(),
  send_row_id uuid not null references newsletter_studio_sends (id) on delete cascade,
  email text not null,
  member_id uuid,
  lead_id uuid,
  location_id text not null,
  first_name text not null default '',
  last_name text not null default '',
  family_last text not null default '',
  status text not null default 'pending',
  reason text,
  provider_message_id text,
  opened_at timestamptz,
  clicked_at timestamptz,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  check (status in ('pending', 'sending', 'sent', 'held', 'failed', 'duplicate', 'uncertain')),
  unique (send_row_id, email)
);

alter table newsletter_studio_recipients add column if not exists claimed_at timestamptz;

create index if not exists newsletter_studio_recipients_send_idx
  on newsletter_studio_recipients (send_row_id, status);
create index if not exists newsletter_studio_recipients_provider_idx
  on newsletter_studio_recipients (provider_message_id)
  where provider_message_id is not null;

alter table newsletter_studio_images enable row level security;
alter table newsletter_studio_drafts enable row level security;
alter table newsletter_studio_templates enable row level security;
alter table newsletter_studio_sends enable row level security;
alter table newsletter_studio_recipients enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on newsletter_studio_images, newsletter_studio_drafts, newsletter_studio_templates, newsletter_studio_sends, newsletter_studio_recipients from anon, authenticated';
  end if;
end $$;
