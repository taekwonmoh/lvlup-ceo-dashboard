-- Families pay online for an event that costs money.
--
-- Numbered 180. Latest file on main before this change is 179.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Safe to apply before the new Worker: the current one reads and writes none of this.

-- Off for every school until an owner turns it on in Settings, Payments. No row means off.
create table if not exists event_payment_settings (
  location_id text primary key references locations (id),
  take_payment_online boolean not null default false,
  updated_by text,
  updated_at timestamptz not null default now()
);

comment on table event_payment_settings is
  'Per school: families can pay online for an event. Off until an owner turns it on. While it is off a paid event says to call the school.';

-- One press of Pay. Written in the same transaction as the gateway claim, before the card is
-- charged, and it holds the seats while the answer is not known.
create table if not exists event_orders (
  id uuid primary key default gen_random_uuid(),
  claim_key text not null unique check (claim_key ~ '^event:[A-Za-z0-9_-]{16,64}$'),
  event_id uuid not null references events (id),
  location_id text not null references locations (id),
  merchant_location_id text not null,
  family_id uuid references families (id),
  buyer_name text,
  buyer_email text not null,
  buyer_phone text,
  attendees jsonb not null check (jsonb_typeof(attendees) = 'array'),
  seats integer not null check (seats between 1 and 12),
  tier_id uuid,
  discount_id uuid references discount_definitions (id),
  form_data jsonb not null default '{}'::jsonb,
  quote jsonb not null check (jsonb_typeof(quote) = 'object'),
  total_cents integer not null check (total_cents >= 0),
  invoice_number text not null,
  method_label text,
  last4 text check (last4 is null or last4 ~ '^[0-9]{4}$'),
  transaction_id text,
  status text not null default 'checking' check (status in ('checking', 'paid', 'declined')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists event_orders_event_idx on event_orders (event_id, status);
create index if not exists event_orders_checking_idx on event_orders (created_at) where status = 'checking';
create index if not exists event_orders_location_idx on event_orders (location_id, created_at);
create index if not exists event_orders_family_idx on event_orders (family_id) where family_id is not null;
create index if not exists event_orders_discount_idx on event_orders (discount_id) where discount_id is not null;

comment on table event_orders is
  'One online payment for an event. checking: sent to the card processor, seats held, no clear answer yet. paid: the sign-ups are on the roster. declined: nothing was charged and the seats were given back. No card number.';

-- Which payment a sign-up came from. The amount and day use the columns that are already there.
alter table event_registrations add column if not exists order_id uuid references event_orders (id);
create index if not exists event_registrations_order_idx on event_registrations (order_id) where order_id is not null;

alter table event_payment_settings enable row level security;
alter table event_orders enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on event_payment_settings, event_orders from anon, authenticated';
  end if;
end $$;
