-- GymDesk archive capture (mig-archive).
--
-- Record-only tables for the GymDesk exports that the earlier importers do not
-- load: payment history, bookings, leads and trials, member notes, pro shop
-- sales, signed-waiver document references, email/SMS opt-outs, and former
-- members (anyone who is not active or on hold). Former members' check-ins and
-- rank awards are recorded here too, because mig-history only attaches history
-- to members importStaging kept.
--
-- This does not create memberships, does not charge, does not delete, and does
-- not cancel GymDesk. Waiver rows store an archive key and a signed date, not
-- PDF bytes. Opt-out rows are also written to message_suppressions by the
-- loader so an address that already opted out stays suppressed.
--
-- Numbered 056. Migrations 051–053 are on other open pull requests, and
-- 054–055 are the billing charge ledger and Jan 1 amounts on PR #172.
-- Additive and idempotent.
-- Local tests may read this file. They do not need Postgres to run.
-- The ordered Supabase copy would be 20261203000056_imported_gymdesk_archive.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, QuickBooks, delivery, or webhooks.

create table if not exists imported_former_members (
  location_id text not null references locations (id),
  gymdesk_member_id text not null,
  status text not null,
  first_name text not null,
  last_name text not null default '',
  email text not null default '',
  plan_name text not null default '',
  joined_on date,
  imported_at timestamptz not null default now(),
  primary key (location_id, gymdesk_member_id),
  check (status not in ('active', 'hold')),
  check (email !~* 'tel:' and email !~* 'sms:'),
  check (plan_name !~* 'tel:' and plan_name !~* 'sms:')
);

comment on table imported_former_members is
  'Former, inactive, and cancelled GymDesk members captured at cutover. Record-only: no membership and no billing schedule is created from this table.';

create table if not exists imported_payments (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  gymdesk_member_id text not null,
  member_id uuid references members (id),
  gymdesk_ref text not null unique,
  paid_on date not null,
  amount_cents integer not null,
  status text not null,
  kind text not null,
  method_label text not null default '',
  imported_at timestamptz not null default now(),
  check (method_label !~* 'tel:' and method_label !~* 'sms:'),
  check (char_length(method_label) <= 80)
);

create index if not exists imported_payments_member_idx
  on imported_payments (gymdesk_member_id, paid_on);

comment on table imported_payments is
  'GymDesk payment and transaction history. method_label is the export words (Payment Card, Bank Account), never a card or account number. Record-only: it does not charge.';

create table if not exists imported_bookings (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  gymdesk_member_id text,
  gymdesk_lead_id text,
  member_id uuid references members (id),
  gymdesk_ref text not null unique,
  booked_on date not null,
  class_name text not null default '',
  kind text not null,
  status text not null,
  imported_at timestamptz not null default now(),
  check (kind in ('member', 'trial')),
  check (gymdesk_member_id is not null or gymdesk_lead_id is not null),
  check (class_name !~* 'tel:' and class_name !~* 'sms:')
);

create index if not exists imported_bookings_member_idx
  on imported_bookings (gymdesk_member_id, booked_on);

comment on table imported_bookings is
  'GymDesk class bookings and trials. Record-only: it does not write the live bookings table and does not cancel a seat.';

create table if not exists imported_leads (
  location_id text not null references locations (id),
  gymdesk_lead_id text not null,
  guardian_name text not null default '',
  email text not null default '',
  child_name text not null default '',
  child_age text not null default '',
  source text not null default '',
  status text not null,
  trial_on date,
  imported_at timestamptz not null default now(),
  primary key (location_id, gymdesk_lead_id),
  check (email !~* 'tel:' and email !~* 'sms:'),
  check (guardian_name !~* 'tel:' and guardian_name !~* 'sms:'),
  check (child_name !~* 'tel:' and child_name !~* 'sms:')
);

comment on table imported_leads is
  'GymDesk leads and trials. A trial_on date marks a trial. Record-only: it does not write the live leads table.';

create table if not exists imported_member_notes (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  gymdesk_member_id text not null,
  member_id uuid references members (id),
  gymdesk_ref text not null unique,
  noted_on date not null,
  body text not null,
  author_label text not null default '',
  imported_at timestamptz not null default now(),
  check (char_length(btrim(body)) between 1 and 4000),
  check (body !~* 'tel:' and body !~* 'sms:'),
  check (author_label !~* 'tel:' and author_label !~* 'sms:')
);

comment on table imported_member_notes is
  'GymDesk member notes. Record-only copy. It does not write the live member_notes table.';

create table if not exists imported_pro_shop_sales (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  gymdesk_member_id text,
  member_id uuid references members (id),
  gymdesk_ref text not null unique,
  sold_on date not null,
  sku text not null default '',
  item_name text not null,
  qty integer not null,
  amount_cents integer not null,
  status text not null,
  imported_at timestamptz not null default now(),
  check (qty >= 1),
  check (amount_cents >= 0),
  check (item_name !~* 'tel:' and item_name !~* 'sms:'),
  check (sku !~* 'tel:' and sku !~* 'sms:')
);

comment on table imported_pro_shop_sales is
  'GymDesk pro shop sales. Record-only: it does not write pro_shop_orders and it does not charge.';

create table if not exists imported_waiver_documents (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  gymdesk_member_id text not null,
  member_id uuid references members (id),
  gymdesk_ref text not null unique,
  signed_on date not null,
  template_code text not null,
  document_ref text not null,
  minor boolean not null,
  signer_role text not null,
  retention_class text not null,
  imported_at timestamptz not null default now(),
  check (retention_class in ('minor_21_year', 'standard')),
  check (char_length(document_ref) between 3 and 180),
  check (document_ref !~* 'tel:' and document_ref !~* 'sms:'),
  check (document_ref !~* '^https?://'),
  check (document_ref !~* '%pdf')
);

comment on table imported_waiver_documents is
  'Signed GymDesk waiver metadata. document_ref points at the off-git archive. PDF bytes are not stored here. A minor waiver is retention_class minor_21_year.';

create table if not exists imported_message_suppressions (
  gymdesk_ref text primary key,
  channel text not null check (channel in ('email', 'sms')),
  address text not null,
  reason text not null check (reason in ('sms_stop', 'email_unsubscribe')),
  location_id text references locations (id),
  gymdesk_member_id text,
  imported_at timestamptz not null default now(),
  unique (channel, address)
);

comment on table imported_message_suppressions is
  'GymDesk email unsubscribe and SMS opt-out rows. The loader also upserts message_suppressions so the address stays suppressed. It does not send a message.';

create table if not exists imported_former_checkins (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  gymdesk_member_id text not null,
  member_id uuid references members (id),
  gymdesk_ref text not null unique,
  checkin_on date not null,
  class_name text,
  program text,
  instructor text,
  imported_at timestamptz not null default now()
);

comment on table imported_former_checkins is
  'Check-ins for former members that mig-history does not attach to a live membership. Record-only.';

create table if not exists imported_former_rank_history (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  gymdesk_member_id text not null,
  member_id uuid references members (id),
  gymdesk_ref text not null unique,
  raw_rank text not null,
  program text,
  awarded_on date,
  event_type text,
  instructor text,
  imported_at timestamptz not null default now()
);

comment on table imported_former_rank_history is
  'Rank awards for former members that mig-history does not attach to a live membership. Record-only.';
