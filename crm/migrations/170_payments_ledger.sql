-- One payments ledger. Card and bank payments taken by the CRM are saved next to
-- the cash and checks already in manual_payments, with the price, sales tax, and
-- card fee kept apart.
--
-- Numbered 170. Latest file on main before this change is 169.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Safe to apply before the new Worker: every new column has a default or is
-- nullable, so the cash and check rows the current Worker writes still fit.
--
-- amount_cents stays the price before tax and fee, so every revenue view that
-- already sums it stays right. total_cents is always price + tax + fee.
-- Cash rows saved before this change may hold sales tax as a line of its own.
-- They are not changed here, because old rows do not say which line was the tax.

alter table manual_payments add column if not exists entry_type text not null default 'payment';
alter table manual_payments add column if not exists tax_cents integer not null default 0;
alter table manual_payments add column if not exists fee_cents integer not null default 0;
alter table manual_payments add column if not exists total_cents integer
  generated always as (amount_cents + tax_cents + fee_cents) stored;
alter table manual_payments add column if not exists line_no integer not null default 1;
alter table manual_payments add column if not exists qty integer not null default 1;
alter table manual_payments add column if not exists description text;
alter table manual_payments add column if not exists ref_id text;
alter table manual_payments add column if not exists membership_id uuid;
alter table manual_payments add column if not exists period_on date;
alter table manual_payments add column if not exists merchant_location_id text;
alter table manual_payments add column if not exists claim_key text;
alter table manual_payments add column if not exists invoice_number text;
alter table manual_payments add column if not exists gateway_trans_id text;
alter table manual_payments add column if not exists customer_profile_id text;
alter table manual_payments add column if not exists payment_profile_id text;
alter table manual_payments add column if not exists brand text;
alter table manual_payments add column if not exists last4 text;
alter table manual_payments add column if not exists refund_of uuid;
alter table manual_payments add column if not exists needs_details boolean not null default false;

alter table manual_payments drop constraint if exists manual_payments_method_check;
alter table manual_payments add constraint manual_payments_method_check
  check (method in ('cash', 'check', 'card', 'bank'));
alter table manual_payments drop constraint if exists manual_payments_method_label_check;
alter table manual_payments add constraint manual_payments_method_label_check
  check (char_length(method_label) between 1 and 80);

alter table manual_payments drop constraint if exists manual_payments_entry_type_chk;
alter table manual_payments add constraint manual_payments_entry_type_chk
  check (entry_type in ('payment', 'refund', 'void', 'return', 'chargeback'));
-- Money in is positive. Money that went back is negative.
alter table manual_payments drop constraint if exists manual_payments_amount_cents_check;
alter table manual_payments add constraint manual_payments_amount_cents_check check (
  (entry_type = 'payment' and amount_cents > 0 and tax_cents >= 0 and fee_cents >= 0)
  or (entry_type <> 'payment' and amount_cents <= 0 and tax_cents <= 0 and fee_cents <= 0
      and amount_cents + tax_cents + fee_cents < 0)
);
alter table manual_payments drop constraint if exists manual_payments_line_chk;
alter table manual_payments add constraint manual_payments_line_chk
  check (line_no between 1 and 200 and qty between 1 and 999 and char_length(coalesce(description, '')) <= 200);
alter table manual_payments drop constraint if exists manual_payments_last4_chk;
alter table manual_payments add constraint manual_payments_last4_chk check (last4 is null or last4 ~ '^[0-9]{4}$');

-- One charge is saved once, however many times it is reported. A refund uses a
-- claim key of its own and points at the payment with refund_of.
create unique index if not exists manual_payments_claim_line_idx
  on manual_payments (claim_key, entry_type, line_no) where claim_key is not null;
create index if not exists manual_payments_trans_idx
  on manual_payments (gateway_trans_id) where gateway_trans_id is not null;
create index if not exists manual_payments_family_idx on manual_payments (family_id, paid_on);
create index if not exists manual_payments_refund_of_idx
  on manual_payments (refund_of) where refund_of is not null;

comment on table manual_payments is
  'Payments ledger. Cash and checks recorded by staff, and card or bank payments the CRM charged. One row per line; payment_ref groups a payment. amount_cents is the price before sales tax and card fee; total_cents is what the family paid. Refunds, voids, returns, and chargebacks are negative rows with refund_of. No full card or bank number. The GymDesk refresh never touches this table.';
comment on column manual_payments.claim_key is
  'The idempotency key of the gateway charge. For cash or a check taken at the register, ''cash:'' and the sale number. Null for any other cash or check.';
comment on column manual_payments.period_on is
  'The billing date a tuition charge was for. Null for a one-time sale.';
comment on column manual_payments.refund_of is
  'payment_ref of the payment that was refunded, voided, returned, or disputed.';
comment on column manual_payments.needs_details is
  'True when a charge was found later with only its amount, school, and date. Staff add the member.';

-- What a charge was for, saved before the card is charged, so a payment can still
-- be written to the ledger if the Worker stops right after approval.
alter table billing_gateway_claims add column if not exists detail jsonb;
comment on column billing_gateway_claims.detail is
  'Member, family, lines, tax, fee, and saved-method ids for the ledger. No card or bank number.';

-- Emailed receipts for payments and refunds the CRM takes, school by school. No
-- row means off, which is how the register behaves today. The Worker's own
-- receipt and email switches still have to be on.
create table if not exists payment_receipt_settings (
  location_id text primary key references locations (id),
  email_receipts boolean not null default false,
  updated_by text,
  updated_at timestamptz not null default now()
);

comment on table payment_receipt_settings is
  'Per school: email a receipt to the paying parent after a payment or refund the CRM takes. Off until turned on.';

alter table payment_receipt_settings enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on manual_payments, payment_receipt_settings from anon, authenticated';
  end if;
end $$;
