-- Binding waiver records for the January 1, 2027 cutover.
--
-- waiver_signatures (migration 026) stays a dry-run preview: its dry_run
-- check still requires true. This file adds the legal store beside it.
-- Nothing here is applied by this change. Do not apply this file to
-- Supabase project xxyndswrierztzdbjvrd, to live Firebase, or to GymDesk.
--
-- WAIVER_BINDING_ENABLED defaults off. While it is off the API does not
-- insert these rows. WAIVER_ENFORCEMENT_ENABLED is a separate switch and
-- stays off: a stored signature does not block a booking.
--
-- A binding row freezes the exact waiver text, the version, the typed
-- name, the drawn signature, the guardian relationship for a minor, the
-- timestamp, the IP, the user agent, both hashes, and the PDF bytes.
-- member_waiver_imports is only a pointer. GymDesk PDF bytes stay outside
-- this database and outside git.

create table if not exists waiver_signed_records (
  id text primary key,
  template_code text not null,
  version_id text not null references waiver_template_versions (id),
  version_number integer not null check (version_number > 0),
  signed_text text not null,
  participant_id text not null,
  participant_name text not null,
  minor boolean not null,
  typed_name text not null,
  drawn_signature text not null,
  relationship text not null default '',
  guardian_name text not null default '',
  signed_at timestamptz not null,
  ip_address text not null,
  user_agent text not null,
  document_hash text not null,
  record_hash text not null,
  consent_text text not null,
  consent_accepted boolean not null,
  pdf_sha256 text not null,
  pdf_bytes bytea not null,
  signer_group_id text not null,
  subject_kind text not null,
  subject_id text not null,
  dry_run boolean not null default false,
  created_at timestamptz not null default now(),
  check (dry_run = false),
  check (consent_accepted = true),
  check (char_length(signed_text) between 8 and 24000),
  check (char_length(typed_name) between 2 and 80),
  check (char_length(participant_name) between 2 and 80),
  check (char_length(drawn_signature) between 8 and 20000),
  check (drawn_signature ~ '^drawn:[0-9 ,]+$'),
  check (document_hash ~ '^[0-9a-f]{64}$'),
  check (record_hash ~ '^[0-9a-f]{64}$'),
  check (pdf_sha256 ~ '^[0-9a-f]{64}$'),
  check (octet_length(pdf_bytes) between 80 and 500000),
  check (char_length(user_agent) between 1 and 180),
  check (
    ip_address ~ '^(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}$'
    or ip_address ~ '^[0-9A-Fa-f:]{3,45}$'
  ),
  check (
    (minor = false and relationship = '' and guardian_name = '')
    or (
      minor = true
      and relationship in ('Parent', 'Guardian', 'Grandparent')
      and char_length(guardian_name) between 3 and 80
    )
  )
);

create index if not exists waiver_signed_records_participant_idx
  on waiver_signed_records (participant_id, template_code, version_number);

comment on table waiver_signed_records is
  'Legally binding waiver signatures. Written only when WAIVER_BINDING_ENABLED=1. dry_run is forced false. The row stores the exact text that was signed, the typed name, the drawn signature, the guardian relationship, the time, the IP, the user agent, the document hash, the tamper-evident record hash, and the PDF. It does not block check-in; enforcement is a separate flag.';

-- Imported GymDesk waiver PDFs attach to a member by archive key.
-- The bytes are not stored here and are not committed to git.
create table if not exists member_waiver_imports (
  id uuid primary key default gen_random_uuid(),
  member_id uuid references members (id),
  location_id text references locations (id),
  participant_ref text not null default '',
  source text not null default 'gymdesk' check (source = 'gymdesk'),
  archive_key text not null,
  content_sha256 text,
  label text not null default 'Imported GymDesk waiver',
  signed_on date,
  template_code text not null default '',
  attached_at timestamptz not null default now(),
  check (char_length(archive_key) between 3 and 180),
  check (position(':' in archive_key) = 0),
  check (position('%' in archive_key) = 0),
  check (char_length(participant_ref) <= 80),
  check (content_sha256 is null or content_sha256 ~ '^[0-9a-f]{64}$'),
  check (template_code = '' or template_code ~ '^[a-z][a-z0-9_]{0,40}$'),
  check (member_id is not null or char_length(participant_ref) between 2 and 80)
);

create index if not exists member_waiver_imports_member_idx
  on member_waiver_imports (member_id, participant_ref);

comment on table member_waiver_imports is
  'A slot for an imported GymDesk waiver PDF. archive_key points at the file outside git. The PDF bytes are not stored in this row.';

alter table waiver_signed_records enable row level security;
alter table member_waiver_imports enable row level security;

drop policy if exists waiver_signed_records_read on waiver_signed_records;
create policy waiver_signed_records_read on waiver_signed_records
  for select to crm_app using (true);

drop policy if exists member_waiver_imports_read on member_waiver_imports;
create policy member_waiver_imports_read on member_waiver_imports
  for select to crm_app using (true);

grant select on waiver_signed_records, member_waiver_imports to crm_app;
