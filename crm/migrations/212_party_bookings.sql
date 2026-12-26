-- A birthday party: how it was paid, its two links, and what staff changed. And its guests.
--
-- Numbered 212. It follows 211_party_orders.sql.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Safe to apply before the new Worker: every new column has a default or may be empty.
-- charged stays false. A party is paid when payment_status is paid, and payment_source says how.

alter table party_bookings add column if not exists payment_source text;
alter table party_bookings add column if not exists order_id uuid references party_orders (id);
-- gen_random_uuid is volatile, so every row that is already there gets a code of its own.
alter table party_bookings add column if not exists guest_code text not null default replace(gen_random_uuid()::text, '-', '');
alter table party_bookings add column if not exists host_code text not null default replace(gen_random_uuid()::text, '-', '');
alter table party_bookings add column if not exists second_child jsonb;
alter table party_bookings add column if not exists children_expected integer;
alter table party_bookings add column if not exists needs_check boolean not null default false;
alter table party_bookings add column if not exists needs_check_reason text;
alter table party_bookings add column if not exists outside_note text;
alter table party_bookings add column if not exists canceled_at timestamptz;
alter table party_bookings add column if not exists canceled_by text;
alter table party_bookings add column if not exists cancel_reason text;
alter table party_bookings add column if not exists cancel_fee_cents integer;
alter table party_bookings add column if not exists refund_due_cents integer;
alter table party_bookings add column if not exists moved_at timestamptz;
alter table party_bookings add column if not exists moved_by text;
alter table party_bookings add column if not exists staff_changed_at timestamptz;
alter table party_bookings add column if not exists created_by text;
-- The version a staff save is checked against.
alter table party_bookings add column if not exists updated_at timestamptz not null default now();

create unique index if not exists party_bookings_order_uidx on party_bookings (order_id) where order_id is not null;
create unique index if not exists party_bookings_guest_code_uidx on party_bookings (guest_code);
create unique index if not exists party_bookings_host_code_uidx on party_bookings (host_code);

update party_bookings set payment_source = 'gymdesk', payment_status = 'paid'
 where source = 'gymdesk_import' and payment_source is null;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'party_bookings_payment_source_chk') then
    alter table party_bookings add constraint party_bookings_payment_source_chk
      check (payment_source is null or payment_source in ('card', 'gymdesk', 'outside')) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'party_bookings_paid_how_chk') then
    alter table party_bookings add constraint party_bookings_paid_how_chk
      check (payment_source is null or (payment_status = 'paid' and (payment_source <> 'card' or order_id is not null))) not valid;
  end if;
end $$;

comment on column party_bookings.payment_source is
  'card: paid in the CRM, see order_id. gymdesk: paid in GymDesk, not CRM income. outside: an owner says it was paid another way, not CRM income.';
comment on column party_bookings.guest_code is 'In the link the family sends to its guests.';
comment on column party_bookings.host_code is 'In the private link of the family that booked.';
comment on column party_bookings.staff_changed_at is
  'Staff changed this party in the CRM. Loading a newer GymDesk list never overwrites it.';

alter table party_rsvps add column if not exists submit_key_hash text;
alter table party_rsvps add column if not exists parent_phone text;
alter table party_rsvps add column if not exists is_birthday_child boolean not null default false;
alter table party_rsvps add column if not exists waiver_signed_at timestamptz;
alter table party_rsvps add column if not exists waiver_version text;
alter table party_rsvps add column if not exists waiver_text_hash text;
alter table party_rsvps add column if not exists staff_changed_at timestamptz;
alter table party_rsvps add column if not exists desk_note text not null default '';
alter table party_rsvps add column if not exists desk_note_for text not null default '';
alter table party_rsvps add column if not exists listed_as jsonb;
comment on column party_rsvps.allergy_note is 'What the family typed on the guest page. The family reads it back and can change it.';
comment on column party_rsvps.desk_note is
  'What staff wrote about this child. Only staff read it. A family that answers never sees, changes, or clears it.';
comment on column party_rsvps.desk_note_for is
  'The name of the child staff wrote desk_note for. The line can get another name later, and then the staff page says whose note it is.';
comment on column party_rsvps.listed_as is
  'What GymDesk had on this line before a family answered for it. Used to put the line back when the family meant another child.';

-- party_rsvps already has an index on booking_id, from 134.
create index if not exists party_rsvps_submit_idx on party_rsvps (submit_key_hash) where submit_key_hash is not null;
