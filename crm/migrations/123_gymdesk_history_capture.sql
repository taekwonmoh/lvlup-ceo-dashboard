-- GymDesk history capture before the 18 January 2027 cancellation.
--
-- Payment rows already live in imported_payments. This file stores the rest of
-- the payments export (description, who was billed, and a unique transaction id)
-- and adds the rank-label map plus the unmapped-label report.
--
-- Record-only. It does not charge, does not write memberships, and does not
-- write the live charges or invoices tables.
--
-- Numbered 123. 120 and 121 are the merchant-account migrations.
-- 122 is the outbound message log. The next migration must be 124_*.
-- A file that reuses 123 fails crm/test/migration-numbers.test.ts.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

alter table imported_payments add column if not exists description text;
alter table imported_payments add column if not exists billed_to text;

alter table imported_payments drop constraint if exists imported_payments_description_chk;
alter table imported_payments add constraint imported_payments_description_chk check (
  description is null
  or (
    char_length(description) <= 1000
    and description !~* ('te' || 'l:')
    and description !~* ('sm' || 's:')
  )
);

alter table imported_payments drop constraint if exists imported_payments_billed_to_chk;
alter table imported_payments add constraint imported_payments_billed_to_chk check (
  billed_to is null
  or (
    char_length(billed_to) <= 200
    and billed_to !~* ('te' || 'l:')
    and billed_to !~* ('sm' || 's:')
  )
);

-- One GymDesk transaction per school. A re-import updates that row.
-- Blank transaction ids stay on gymdesk_ref and are not forced into this index.
create unique index if not exists imported_payments_gateway_txn_idx
  on imported_payments (location_id, gateway_txn_ref)
  where gateway_txn_ref is not null and btrim(gateway_txn_ref) <> '';

comment on column imported_payments.gateway_txn_ref is
  'GymDesk Transaction ID. Idempotency key with location_id. Never a card number.';
comment on column imported_payments.description is
  'Payments-export Description. Record-only. Not a card number.';
comment on column imported_payments.billed_to is
  'Payments-export Billed to label. Record-only. Not a card number.';

-- Staff mapping from a GymDesk belt label to a ranks.ts canonical id.
-- The ~750 live labels stay outside git. This table holds the approved map.
create table if not exists gymdesk_rank_label_map (
  program text not null default '',
  raw_label text not null,
  canonical_rank_id text not null,
  updated_at timestamptz not null default now(),
  primary key (program, raw_label),
  check (char_length(raw_label) between 1 and 200),
  check (char_length(program) <= 40),
  check (canonical_rank_id ~ '^[a-z0-9_.]+$')
);

comment on table gymdesk_rank_label_map is
  'GymDesk belt label to canonical rank id. Record-only lookup. It does not write member_rank_events.';

-- Labels seen in a rank-history import that did not resolve.
create table if not exists gymdesk_rank_unmapped (
  location_id text not null references locations (id),
  program text not null default '',
  raw_label text not null,
  display_label text not null,
  row_count integer not null check (row_count >= 0),
  updated_at timestamptz not null default now(),
  primary key (location_id, program, raw_label),
  check (char_length(raw_label) between 1 and 200),
  check (char_length(display_label) between 1 and 200),
  check (char_length(program) <= 40)
);

comment on table gymdesk_rank_unmapped is
  'GymDesk belt labels that did not match gymdesk_rank_label_map or ranks.ts. Counts only. The row is still stored on imported_rank_history with resolved false.';

alter table gymdesk_rank_label_map enable row level security;
alter table gymdesk_rank_unmapped enable row level security;
