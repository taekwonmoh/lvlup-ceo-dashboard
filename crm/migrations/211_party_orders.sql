-- One press of Pay for a birthday party.
--
-- Numbered 211. It follows 210_party_times.sql.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Safe to apply before the new Worker: the current one reads and writes none of this.

-- Written in the same transaction as the gateway claim, before the card is charged, and it
-- keeps the party time while the answer is not known.
create table if not exists party_orders (
  id uuid primary key default gen_random_uuid(),
  claim_key text not null unique check (claim_key ~ '^party:[A-Za-z0-9_-]{16,64}$'),
  slot_id uuid not null references party_slots (id),
  location_id text not null references locations (id),
  merchant_location_id text not null,
  channel text not null check (channel in ('online', 'desk')),
  buyer_name text not null,
  buyer_email text not null,
  buyer_phone text not null,
  details jsonb not null check (jsonb_typeof(details) = 'object'),
  quote jsonb not null check (jsonb_typeof(quote) = 'object'),
  total_cents integer not null check (total_cents > 0),
  invoice_number text not null,
  method_label text,
  last4 text check (last4 is null or last4 ~ '^[0-9]{4}$'),
  transaction_id text,
  status text not null default 'checking' check (status in ('checking', 'paid', 'declined')),
  booking_id uuid references party_bookings (id),
  needs_time boolean not null default false,
  recorded_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists party_orders_one_checking on party_orders (slot_id) where status = 'checking';
create unique index if not exists party_orders_booking_uidx on party_orders (booking_id) where booking_id is not null;
create index if not exists party_orders_checking_idx on party_orders (created_at) where status = 'checking';
create index if not exists party_orders_location_idx on party_orders (location_id, created_at);
create index if not exists party_orders_needs_time_idx on party_orders (location_id) where needs_time;
create index if not exists party_orders_slot_idx on party_orders (slot_id);

comment on table party_orders is
  'One card payment for a birthday party. checking: sent to the card processor, the time is kept, no clear answer yet. paid: the party is booked, or needs_time says its time was gone. declined: nothing was charged and the time was given back. No card number is ever stored here.';

alter table party_orders enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on party_orders from anon, authenticated';
  end if;
end $$;
