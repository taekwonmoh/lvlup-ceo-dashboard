-- Cash and check payments RECORDED in the CRM (money received in person).
--
-- Record-only: there is no processor, no card number, and no gateway call. A row
-- here is a note that money already changed hands (a check deposited, cash taken
-- at the desk), so it never charges and never touches BILLING_CHARGES_ENABLED.
--
-- Kept OUT of the imported_* tables on purpose: the GymDesk refresh diffs and
-- DELETES imported_payments rows by gymdesk_ref, which would wipe a manually
-- entered row. A separate table is provably safe from that sync.
--
-- One row per payment LINE so the revenue-by-category breakdown works the same
-- way it does for imported_payments (kind is one category per row). payment_ref
-- groups the lines of a single multi-line payment. member_id is null for a
-- walk-in / no-member sale; source 'backfill' marks income entered after the fact.
create table if not exists manual_payments (
  id uuid primary key default gen_random_uuid(),
  payment_ref uuid not null,
  location_id text not null references locations (id),
  member_id uuid references members (id),
  family_id uuid,
  paid_on date not null,
  amount_cents integer not null check (amount_cents > 0),
  status text not null default 'paid',
  kind text not null default '',
  method text not null check (method in ('cash', 'check')),
  method_label text not null default '',
  check_number text,
  note text,
  source text not null default 'pos',
  recorded_by text not null default '',
  recorded_at timestamptz not null default now(),
  check (method_label !~* 'tel:' and method_label !~* 'sms:'),
  check (char_length(method_label) <= 40),
  check (coalesce(check_number, '') !~* 'tel:' and coalesce(check_number, '') !~* 'sms:'),
  check (char_length(coalesce(check_number, '')) <= 40),
  check (char_length(coalesce(note, '')) <= 300)
);

create index if not exists manual_payments_loc_paid_idx on manual_payments (location_id, paid_on);
create index if not exists manual_payments_member_idx on manual_payments (member_id, paid_on);
create index if not exists manual_payments_ref_idx on manual_payments (payment_ref);

comment on table manual_payments is
  'Cash/check payments recorded in the CRM. Record-only: never charges, no card. method is cash or check; one row per payment line, payment_ref groups a multi-line payment; member_id null = walk-in; source backfill = income entered after the fact.';
