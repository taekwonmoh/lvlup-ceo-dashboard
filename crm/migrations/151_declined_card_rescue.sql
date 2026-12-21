-- Declined Card Rescue — staff queue, HMAC card-update links, and gated outreach.
--
-- Numbered 151. 150 is the latest file on main. 152 is reserved for a parallel
-- pull request and is not used here. Additive. Does not enable a feature flag,
-- does not charge, and does not send mail. Apply to the TEST CRM database only
-- when reviewing this change. Do not apply it to Supabase project
-- ywyvprxxtbosdfsydhrg or xxyndswrierztzdbjvrd.
--
-- Reuses billing_dunning (open failed drafts), card-update / CIM vaulting, and
-- the existing delivery flags. No new Worker text-var is required.
--
-- One rescue case per school + invoice. The public link is an HMAC token; the
-- nonce stored here is opaque and is not a member id. last4 is four digits only.
-- Events are append-only. Templates are per school. Nothing here stores a card
-- number, a phone number, or an email address.

create table if not exists declined_card_rescues (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  member_id uuid,
  family_id uuid,
  membership_id text,
  dunning_id uuid,
  invoice_number text not null,
  amount_cents integer not null check (amount_cents >= 0),
  declined_on date not null,
  decline_reason text,
  card_last4 text check (card_last4 is null or card_last4 ~ '^[0-9]{4}$'),
  status text not null default 'open'
    check (status in ('open', 'card_updated', 'resolved', 'paid')),
  retry_status text not null default 'scheduled'
    check (retry_status in ('scheduled', 'retried', 'needs_followup', 'queued')),
  next_retry_on date,
  attempt integer not null default 1 check (attempt >= 0),
  link_nonce text not null unique
    check (link_nonce ~ '^[A-Za-z0-9_-]{24,64}$'),
  link_expires_at timestamptz not null,
  link_sent_at timestamptz,
  link_opened_at timestamptz,
  link_used_at timestamptz,
  card_updated_at timestamptz,
  followup_note text check (followup_note is null or char_length(followup_note) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (location_id, invoice_number)
);

create index if not exists declined_card_rescues_queue_idx
  on declined_card_rescues (status, declined_on, location_id);

create index if not exists declined_card_rescues_nonce_idx
  on declined_card_rescues (link_nonce);

comment on table declined_card_rescues is
  'One declined-draft rescue case per school and invoice. The public update link is HMAC-signed; link_nonce is opaque. last4 is four digits. No card number, phone, or email.';

alter table declined_card_rescues enable row level security;

create table if not exists declined_card_rescue_events (
  id uuid primary key default gen_random_uuid(),
  rescue_id uuid not null references declined_card_rescues (id) on delete cascade,
  kind text not null check (kind in (
    'opened', 'link_minted', 'link_sent', 'link_opened', 'card_updated',
    'retry_queued', 'resolved', 'paid', 'note'
  )),
  summary text not null check (char_length(summary) between 1 and 240),
  actor_email text,
  created_at timestamptz not null default now()
);

create index if not exists declined_card_rescue_events_rescue_idx
  on declined_card_rescue_events (rescue_id, created_at);

comment on table declined_card_rescue_events is
  'Append-only rescue activity. Summaries have no card number, phone, or email.';

alter table declined_card_rescue_events enable row level security;

create table if not exists declined_card_rescue_templates (
  location_id text primary key references locations (id),
  email_subject text not null check (char_length(email_subject) between 1 and 160),
  email_body text not null check (char_length(email_body) between 1 and 2000),
  sms_body text not null check (char_length(sms_body) between 1 and 320),
  updated_at timestamptz not null default now()
);

comment on table declined_card_rescue_templates is
  'Per-school rescue email and SMS copy. The one-tap link is filled in at send time. Delivery stays behind the existing flags.';

alter table declined_card_rescue_templates enable row level security;

insert into declined_card_rescue_templates (location_id, email_subject, email_body, sms_body)
select loc.id,
  loc.name || ' payment did not go through',
  'A membership payment at ' || loc.name || ' did not go through. Update the card on file with the secure link. Nothing else is needed from this message.',
  loc.name || ': a membership payment did not go through. Update the card with the secure link.'
from locations loc
where loc.id in ('waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV')
on conflict (location_id) do nothing;
