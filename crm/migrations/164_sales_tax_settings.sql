-- Per-school sales tax for Billing settings.
--
-- Numbered 164. Latest file on main before this change is 163.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Do not apply this file to a live database from this pull request.
-- Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd.
--
-- tax_rates (migration 044) already stores a per-school rate in whole basis
-- points. That integer cannot hold a county rate with three decimal places
-- (5.625%). This table keeps the Billing settings rate in thousandths of a
-- percent (5.625% = 5625) and the four category switches that match the
-- Processing fee pass-through rows.
--
-- An absent row leaves tax inert: receipts keep the tax_rates rate (or 0) and
-- the receipt engine category defaults (tuition exempt, retail taxable, events
-- and parties exempt). Saving Billing settings writes a row and also upserts
-- tax_rates so older readers still see a rate.

create table if not exists sales_tax_settings (
  location_id text primary key references locations (id),
  -- Thousandths of a percent. 1% = 1000. 5.5% = 5500. 5.625% = 5625. Cap 20%.
  rate_milli integer not null default 0
    check (rate_milli >= 0 and rate_milli <= 20000),
  tuition_on boolean not null default false,
  proshop_on boolean not null default true,
  events_on boolean not null default false,
  parties_on boolean not null default false,
  jurisdiction text,
  actor_email text,
  updated_at timestamptz not null default now()
);

comment on table sales_tax_settings is
  'Per-school sales tax for Billing settings. rate_milli is thousandths of a percent so a county rate such as 5.625% stores exactly. An absent row leaves tax inert: receipts keep tax_rates (or 0) and the receipt-engine category defaults.';

alter table sales_tax_settings enable row level security;
