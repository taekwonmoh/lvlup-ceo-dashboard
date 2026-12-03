-- Sales tax & compliant receipts (ops-tax).
--
-- Records the SALES TAX a location charges and the itemized RECEIPTS it issues.
-- This is the accounting/compliance record of a sale — it is NOT a money movement.
-- A receipt is assembled only for a payment the (gated-OFF) charge path would have
-- produced, or for a ledger/cash record; issuing one never charges a card, never
-- calls the Authorize.net gateway, never writes a membership, and never reconciles
-- billing. Tax is a COMPUTED number stored alongside the sale, nothing more.
--
-- "Gated off by DATA": the feature is inert until a location's rate is entered.
-- With NO row in tax_rates for a location, its effective rate is 0 and nothing is
-- taxed; a receipt still issues, with tax_cents = 0. So this backbone ships live-
-- dormant with no feature flag — a location only begins charging tax once finance
-- staff seed its rate, exactly the posture the charge gate gives the payment path.
--
-- THREE additive tables, siblings of the shipped record-only tables (checkins 040,
-- booking_capacity 042, account_adjustments 043). No shipped table is altered or
-- dropped.
--
--   * tax_rates        — per-location sales-tax rate (basis points), jurisdiction
--                        label, effective date, active flag. Absent row ⇒ 0 tax.
--                        Seeded by finance staff, read at receipt time.
--   * receipts         — one row per issued receipt: a stable, human-readable
--                        receipt_number (deterministic + unique per location),
--                        the subject family/member, the America/Chicago date,
--                        reconciled subtotal / tax / total in integer cents, the
--                        rate applied, an OPTIONAL reference to the originating
--                        payment (Authorize.net trans id / invoice key, nullable —
--                        a receipt can be issued for a ledger/cash record too), and
--                        the finance actor. A deterministic idempotency_key makes a
--                        retried issue a no-op (insert ... on conflict do nothing).
--   * receipt_line_items — the itemization: one row per line (description, quantity,
--                        unit_amount_cents, line_subtotal_cents, a taxable flag, and
--                        that line's tax_cents). Tax is SEPARATELY STATED — it is a
--                        per-line figure plus the receipt-level tax_cents total,
--                        never folded into a line's price.
--
-- Money is always integer cents. Canonical location ids only (waunakee, eastmad,
-- verona, deforest, goninjaW, goninjaV).
--
-- Rounding (documented, matches src/tax.ts computeTax, never recomputed here):
--   each TAXABLE line's tax is rounded independently —
--     line tax_cents = round(line_subtotal_cents * rate_bps / 10000)
--   rounding half away from zero (amounts are non-negative, so half-up). The
--   receipt tax_cents is the SUM of the per-line tax, and total = subtotal + tax.
--   A non-taxable line carries tax_cents = 0 (CHECK). The exact rate×subtotal match
--   per taxable line is computed in src/tax.ts before insert (it needs the rate,
--   which lives on the receipt, not the line); the DB enforces the structural
--   invariants (reconciliation, non-negativity, non-taxable ⇒ 0 tax).
--
-- Taxability is an EXPLICIT per-line flag driven by an item-category map in
-- src/tax.ts, never guessed from text: martial-arts instruction / membership
-- tuition is exempt in Wisconsin, tangible retail (pro-shop / merchandise /
-- uniforms / gear) is taxable, and everything else defaults to exempt and is
-- configurable per line. The actual taxability determination is the operator's /
-- accountant's call; this encodes the defaults.
--
-- Written by a FINANCE-scoped staff route through the normal API pool (like
-- account_adjustments / checkins), so NO row-level security block is added; the
-- route authorizes the writer (assertFinance + canSeeLocation for a write; a tax-
-- rate read is assertStaff + canSeeLocation).
--
-- Additive and idempotent: tables and indexes are created only when absent and no
-- shipped table is altered or dropped.
-- Numbered after 043_account_adjustments.sql.
-- Local tests apply crm/migrations/044_tax_and_receipts.sql.
-- The ordered Supabase copy would be 20261202000044_tax_and_receipts.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, QuickBooks, delivery, or webhooks.

create table if not exists tax_rates (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  -- Combined sales-tax rate in basis points (1% = 100 bps). 0 means "no tax here".
  -- Capped at 100% (10000 bps) as a sanity bound — a fat-finger can't tax >100%.
  rate_bps integer not null check (rate_bps >= 0 and rate_bps <= 10000),
  -- Human label for the jurisdiction, e.g. 'WI state 5% + Dane County 0.5%'.
  jurisdiction text not null,
  -- America/Chicago calendar date this rate takes effect. The receipt reader picks
  -- the latest active rate with effective_on <= the receipt's date.
  effective_on date not null,
  active boolean not null default true,
  actor_email text,
  created_at timestamptz not null default now()
);

-- One rate row per (location, effective_on): a re-set of the same effective date
-- updates in place (the route uses on conflict do update). Rate history is kept by
-- using distinct effective_on dates.
create unique index if not exists tax_rates_loc_eff_idx
  on tax_rates (location_id, effective_on);

comment on table tax_rates is
  'Per-location sales-tax rate (ops-tax). rate_bps in basis points, read at receipt time. An absent row means NO tax (0) for that location, so the tax feature is inert until finance staff seed a rate. Seeded by a finance route; clients never write it in a live build.';

create table if not exists receipts (
  id uuid primary key default gen_random_uuid(),
  -- Stable, human-readable, unique per location (deterministic from the idempotency
  -- key, so a retried issue reproduces the same number). See src/tax.ts receiptNumber.
  receipt_number text not null,
  location_id text not null references locations (id),
  -- The CRM family and/or member the receipt is issued to. At least one is set
  -- (enforced below).
  family_id uuid references families (id),
  member_id uuid references members (id),
  -- America/Chicago calendar date the receipt is issued for.
  occurred_on date not null,
  -- Reconciled money, integer cents, all non-negative. total = subtotal + tax.
  subtotal_cents integer not null check (subtotal_cents >= 0),
  tax_cents integer not null check (tax_cents >= 0),
  total_cents integer not null check (total_cents >= 0),
  -- The rate applied at issue time, recorded on the receipt for audit (the line
  -- items carry only their own tax_cents, not the rate).
  applied_rate_bps integer not null default 0 check (applied_rate_bps >= 0),
  -- Jurisdiction label captured at issue time (null when no rate / 0 tax).
  jurisdiction text,
  -- Optional reference to the originating payment. Null for a ledger/cash receipt.
  original_trans_id text,
  original_invoice_number text,
  -- The finance staff who issued it.
  actor_staff_id uuid references staff_users (id),
  actor_email text,
  -- Stable idempotency key; a retried issue of the same receipt is a no-op.
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  -- Totals reconcile: the tax is separately stated and the total is exactly the
  -- subtotal plus the tax, never a re-rounded figure.
  constraint receipts_total_chk check (total_cents = subtotal_cents + tax_cents),
  -- At least one of family / member is present.
  constraint receipts_subject_chk check (
    family_id is not null or member_id is not null
  )
);

-- Idempotency: one row per idempotency_key. A retried issue collapses to a no-op.
create unique index if not exists receipts_idem_idx
  on receipts (idempotency_key);
-- The receipt number is unique within a location.
create unique index if not exists receipts_number_idx
  on receipts (location_id, receipt_number);
create index if not exists receipts_family_idx
  on receipts (family_id, occurred_on);
create index if not exists receipts_member_idx
  on receipts (member_id, occurred_on);
create index if not exists receipts_location_idx
  on receipts (location_id, occurred_on);
create index if not exists receipts_original_trans_idx
  on receipts (original_trans_id)
  where original_trans_id is not null;

comment on table receipts is
  'Compliant, itemized receipts (ops-tax). One row per issued receipt with a stable per-location receipt_number, keyed on a deterministic idempotency_key so a retry is a no-op. Sales tax is separately stated (tax_cents) and totals reconcile (total = subtotal + tax). Issuing a receipt is an accounting record, never a money movement: it never charges a card or calls the gateway. original_trans_id ties a receipt to its payment when there is one, and is null for a ledger/cash receipt.';

create table if not exists receipt_line_items (
  id uuid primary key default gen_random_uuid(),
  receipt_id uuid not null references receipts (id) on delete cascade,
  -- 1-based position within the receipt.
  line_no integer not null check (line_no >= 1),
  description text not null,
  quantity integer not null check (quantity > 0),
  unit_amount_cents integer not null check (unit_amount_cents >= 0),
  line_subtotal_cents integer not null check (line_subtotal_cents >= 0),
  -- Explicit taxability for this line (set from the category map in src/tax.ts,
  -- or an explicit per-line override). Never guessed from the description at write.
  taxable boolean not null default false,
  -- Optional reporting category (membership, proshop, uniform, party, …).
  category text,
  tax_cents integer not null check (tax_cents >= 0),
  -- The line subtotal is exactly quantity × unit price — no hidden rounding.
  constraint receipt_line_items_subtotal_chk check (
    line_subtotal_cents = quantity * unit_amount_cents
  ),
  -- A non-taxable line carries no tax. (A taxable line's exact rate×subtotal match
  -- is enforced in src/tax.ts computeTax before insert; see the header.)
  constraint receipt_line_items_untaxed_chk check (
    taxable or tax_cents = 0
  ),
  constraint receipt_line_items_lineno_uniq unique (receipt_id, line_no)
);

create index if not exists receipt_line_items_receipt_idx
  on receipt_line_items (receipt_id, line_no);

comment on table receipt_line_items is
  'Line itemization for receipts (ops-tax). One row per line: description, quantity, unit_amount_cents, line_subtotal_cents (= quantity × unit), an explicit taxable flag, and that line''s tax_cents (0 when not taxable). Tax is separately stated per line and summed into receipts.tax_cents.';
