-- Flexible payments — card-on-file (stored payment methods) + installment plans.
--
-- Two capabilities Manage My Dojo and Spark both show at checkout: a card kept on file so
-- a member is not re-keyed every purchase, and a payment split into installments on a
-- custom cadence. Both are SCHEDULING / REFERENCE only here. NOTHING in this build charges
-- a card: payment_methods stores an OPAQUE processor token (never a PAN, CVV, or expiry),
-- and an installment plan is a schedule of future amounts with charged=false on every row.
-- Running the charges is a separate, certified go-live step that this migration does not
-- enable.
--
-- Writes go through the API pool (service role) only, gated behind CARD_ON_FILE_ENABLED and
-- INSTALLMENTS_ENABLED (both default '0'); while off nothing persists.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion. Does not enable charging, deletion, delivery, QBO, or webhooks.

-- Stored payment methods (card-on-file). The token is the processor's handle for a card
-- the processor holds; this app never sees or stores the card itself.
create table if not exists payment_methods (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members (id) on delete cascade,
  -- OPAQUE processor reference only (e.g. a gateway payment-profile id). NEVER a card number.
  processor_ref text not null check (char_length(processor_ref) between 1 and 128),
  brand text,                 -- display only, e.g. 'visa' (no card data)
  label text,                 -- display only, e.g. 'Visa ending 4242'
  is_default boolean not null default false,
  created_by text,
  created_at timestamptz not null default now()
);

create index if not exists payment_methods_member_idx on payment_methods (member_id, created_at desc);
-- At most one default card per member.
create unique index if not exists payment_methods_default_uidx
  on payment_methods (member_id) where is_default;

-- An installment plan: a total split into scheduled future payments. charged stays false.
create table if not exists installment_plans (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members (id) on delete cascade,
  total_cents integer not null check (total_cents >= 0 and total_cents <= 100000000),
  note text,
  status text not null default 'scheduled' check (status in ('scheduled', 'cancelled')),
  -- Explicit and permanent in this build: a plan never charges.
  charged boolean not null default false check (charged = false),
  created_by text,
  created_at timestamptz not null default now()
);

create table if not exists installment_payments (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references installment_plans (id) on delete cascade,
  seq integer not null check (seq >= 1),
  due_date date not null,
  amount_cents integer not null check (amount_cents >= 0),
  status text not null default 'scheduled' check (status in ('scheduled', 'paid', 'skipped')),
  charged boolean not null default false check (charged = false),
  unique (plan_id, seq)
);

create index if not exists installment_payments_plan_idx on installment_payments (plan_id, seq);

comment on table payment_methods is
  'Card-on-file: an OPAQUE processor token per member (never a PAN/CVV/expiry). Written only by the API pool (service role), gated by CARD_ON_FILE_ENABLED. Storing a method charges nothing.';
comment on table installment_plans is
  'Installment plans: a total split into scheduled future payments. charged is always false — this build schedules, it never charges. Written only by the API pool, gated by INSTALLMENTS_ENABLED.';

alter table payment_methods enable row level security;
alter table installment_plans enable row level security;
alter table installment_payments enable row level security;
