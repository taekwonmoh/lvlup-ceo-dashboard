-- Go Ninja public birthday-party booking with add-ons (parties).
--
-- The public, no-login party booking flow reuses the SAME party tables shipped in
-- migration 006 (party_packages, party_slots, party_addons, party_bookings,
-- party_booking_addons, party_waivers). It does NOT create a new party model. This
-- migration only (a) adds the few additive columns the add-on + preview-checkout flow
-- needs on those existing tables, and (b) seeds a sensible Go Ninja add-on menu + a set
-- of sample packages/slots as DATA in party_addons / party_packages / party_slots.
--
-- "Headbands for the whole guest list" is a per-guest add-on: party_addons.per_guest is
-- true and party_booking_addons.quantity holds the guest count, so the line total scales
-- with the party size. The other add-ons (laser tag, gaga ball, ...) are a flat quantity 1.
--
-- Posture (every line true):
--   * Do not apply to Supabase project xxyndswrierztzdbjvrd or any other live database.
--   * Do not deploy it. Local tests may read this file; they do not need Postgres.
--   * Performs no deletion. Additive and idempotent (add column if not exists / guarded
--     inserts that skip rows that already exist).
--   * Does not enable charging, deletion, delivery, QBO, or webhooks.
--   * party_bookings.charged is pinned false by the migration-006 CHECK, so NO party
--     booking row can ever record a real charge. The booking completion is gated off by
--     PARTY_BOOKING_ENABLED and, when on, records only a preview payment intent
--     (payment_status 'full_intent', charged still false).
--
-- Numbered 079. Migrations through 077 are on main (074 admin-settings, 076 membership-
-- lifecycle, 077 rank-event-flags); 075 and 078 are unused. The next migration should
-- be 080_*.

-- --------------------------------------------------------------------------
-- party_addons: brand / code / per_guest / description so the booking flow can
-- read a labelled, per-location add-on menu and mark the per-guest extras.
-- --------------------------------------------------------------------------
alter table party_addons add column if not exists brand text;
alter table party_addons add column if not exists code text;
alter table party_addons add column if not exists per_guest boolean not null default false;
alter table party_addons add column if not exists description text;
create unique index if not exists party_addons_location_code_uidx
  on party_addons (location_id, code) where code is not null;

-- --------------------------------------------------------------------------
-- party_booking_addons: quantity (guest count for a per-guest add-on) + a snapshot
-- of the unit price, name, and per-guest flag so a receipt reprices without a join.
-- --------------------------------------------------------------------------
alter table party_booking_addons add column if not exists quantity integer not null default 1;
alter table party_booking_addons add column if not exists unit_price_cents integer not null default 0;
alter table party_booking_addons add column if not exists addon_name text;
alter table party_booking_addons add column if not exists per_guest boolean not null default false;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'party_booking_addons_qty_chk') then
    alter table party_booking_addons add constraint party_booking_addons_qty_chk check (quantity > 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'party_booking_addons_unit_chk') then
    alter table party_booking_addons add constraint party_booking_addons_unit_chk check (unit_price_cents >= 0);
  end if;
end $$;

-- --------------------------------------------------------------------------
-- party_bookings: an opaque public handle (booking_key), an idempotency key
-- (client_key), a package-name + party-time snapshot, and the priced totals. All
-- additive; charged stays pinned false by the existing migration-006 CHECK.
-- --------------------------------------------------------------------------
alter table party_bookings add column if not exists booking_key text;
alter table party_bookings add column if not exists client_key text;
alter table party_bookings add column if not exists package_name text;
alter table party_bookings add column if not exists party_starts_at timestamptz;
alter table party_bookings add column if not exists party_ends_at timestamptz;
alter table party_bookings add column if not exists subtotal_cents integer not null default 0;
alter table party_bookings add column if not exists total_cents integer not null default 0;
create unique index if not exists party_bookings_booking_key_uidx
  on party_bookings (booking_key) where booking_key is not null;
create unique index if not exists party_bookings_client_key_uidx
  on party_bookings (client_key) where client_key is not null;

-- --------------------------------------------------------------------------
-- Seed sample Go Ninja party packages (idempotent on location_id + name).
-- --------------------------------------------------------------------------
-- Base party is paid in full (deposit 0). Waunakee $299, Verona $279.
-- Plus and Ultimate stay higher. Every package is a 105-minute block. Cap 25.
insert into party_packages (location_id, name, duration_min, price_cents, deposit_cents, active, brand, guest_capacity)
select p.loc, p.name, p.duration_min, p.price_cents, 0, true, 'goninja', 25
from (values
  ('goninjaW', 'Ninja Party', 105, 29900),
  ('goninjaV', 'Ninja Party', 105, 27900),
  ('goninjaW', 'Ninja Party Plus', 105, 39900),
  ('goninjaV', 'Ninja Party Plus', 105, 39900),
  ('goninjaW', 'Ultimate Ninja Party', 105, 49900),
  ('goninjaV', 'Ultimate Ninja Party', 105, 49900)
) as p(loc, name, duration_min, price_cents)
where exists (select 1 from locations loc2 where loc2.id = p.loc)
  and not exists (
    select 1 from party_packages pp where pp.location_id = p.loc and pp.name = p.name
  );

-- --------------------------------------------------------------------------
-- Seed sample open party slots (future weekend windows). Idempotent on
-- (location_id, starts_at). These are preview data; the booking flow lists only
-- OPEN, FUTURE slots, so stale seeds simply drop off over time.
-- --------------------------------------------------------------------------
-- 105-minute blocks. Friday 6:15 PM. Saturday and Sunday 10:45, 1:00, 3:15.
insert into party_slots (location_id, starts_at, ends_at, status)
select l.loc,
       (s.day || ' ' || s.start_t)::timestamptz,
       (s.day || ' ' || s.end_t)::timestamptz,
       'open'
from (values
  ('2027-05-14', '18:15:00-05', '20:00:00-05'),
  ('2027-05-15', '10:45:00-05', '12:30:00-05'),
  ('2027-05-15', '13:00:00-05', '14:45:00-05'),
  ('2027-05-15', '15:15:00-05', '17:00:00-05'),
  ('2027-05-16', '10:45:00-05', '12:30:00-05'),
  ('2027-05-16', '13:00:00-05', '14:45:00-05'),
  ('2027-05-16', '15:15:00-05', '17:00:00-05')
) as s(day, start_t, end_t)
cross join (values ('goninjaW'), ('goninjaV')) as l(loc)
where exists (select 1 from locations loc2 where loc2.id = l.loc)
  and not exists (
    select 1 from party_slots ps
    where ps.location_id = l.loc and ps.starts_at = (s.day || ' ' || s.start_t)::timestamptz
  );

-- --------------------------------------------------------------------------
-- Seed the Go Ninja add-on menu as DATA (idempotent on location_id + code).
-- per_guest = true means the add-on is priced per head and scales with guest count
-- (headbands for the whole guest list; the goody bags).
-- --------------------------------------------------------------------------
insert into party_addons (location_id, name, price_cents, active, brand, code, per_guest, description)
select l.loc, a.name, a.price_cents, true, 'goninja', a.code, a.per_guest, a.descr
from (values
  ('laser_tag', 'Laser Tag Arena', 12000, false, 'A 30-minute laser tag battle in the arena for the whole party.'),
  ('gaga_ball', 'Gaga Ball Pit', 7500, false, 'Open the gaga ball pit for a high-energy tournament.'),
  ('headbands', 'Ninja Headbands for the Guest List', 600, true, 'A Go Ninja headband for every guest — priced per guest.'),
  ('goody_bags', 'Goody Bags', 800, true, 'A take-home goody bag for every guest — priced per guest.'),
  ('pizza_party', 'Pizza Party', 6000, false, 'Pizza spread set up in the party room.'),
  ('extra_time', 'Extra 30 Minutes', 5000, false, 'Add 30 minutes to the party room reservation.')
) as a(code, name, price_cents, per_guest, descr)
cross join (values ('goninjaW'), ('goninjaV')) as l(loc)
where exists (select 1 from locations loc2 where loc2.id = l.loc)
  and not exists (
    select 1 from party_addons pa where pa.location_id = l.loc and pa.code = a.code
  );
