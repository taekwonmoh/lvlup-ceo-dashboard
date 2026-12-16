-- Go Ninja after-school rate and imported party or term rows.
--
-- Numbered 145. Additive. Does not charge, does not send, and does not
-- remove rows. Apply to the TEST CRM database only when reviewing this
-- change. Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd.
--
-- The weekly after-school draft picks 11900 or 12900 cents at billing time.
-- rate_code and rate_note record which one and why. party_bookings.charged
-- stays false. This file does not add a pickup school or pickup day column.

alter table due_billing_lines add column if not exists rate_code text;
alter table due_billing_lines add column if not exists rate_note text;

alter table due_billing_lines drop constraint if exists due_billing_lines_rate_code_chk;
alter table due_billing_lines add constraint due_billing_lines_rate_code_chk
  check (rate_code is null or rate_code in ('lvlup_member', 'standard'));

alter table due_billing_lines drop constraint if exists due_billing_lines_rate_note_chk;
alter table due_billing_lines add constraint due_billing_lines_rate_note_chk
  check (
    rate_note is null
    or (
      char_length(rate_note) <= 200
      and rate_note !~* ('te' || 'l:')
      and rate_note !~* ('sm' || 's:')
    )
  );

comment on column due_billing_lines.rate_code is
  'After-school list price chosen for this draft: lvlup_member is 11900 cents, standard is 12900 cents. Null on every other plan.';
comment on column due_billing_lines.rate_note is
  'Why that after-school rate was chosen. No child name and no contact field.';

alter table plans add column if not exists rate_rule text;
alter table plans drop constraint if exists plans_rate_rule_chk;
alter table plans add constraint plans_rate_rule_chk
  check (rate_rule is null or rate_rule = 'afterschool_lvlup_member');

comment on column plans.rate_rule is
  'afterschool_lvlup_member: each weekly draft is 11900 cents when this child has an active or held LVLUP taekwondo membership, otherwise 12900 cents. A stored amount of 11900 or 12900 on a Go Ninja after-school plan uses the same rule without this flag. Other amounts stay as stored.';

-- party_bookings.payment_status gains paid. charged remains pinned false.
do $$
declare cname text;
begin
  for cname in
    select c.conname
      from pg_constraint c
     where c.conrelid = 'public.party_bookings'::regclass
       and c.contype = 'c'
       and pg_get_constraintdef(c.oid) ilike '%payment_status%'
  loop
    execute format('alter table party_bookings drop constraint %I', cname);
  end loop;
end $$;

alter table party_bookings add constraint party_bookings_payment_status_chk
  check (payment_status in ('unpaid', 'deposit_intent', 'full_intent', 'paid'));

alter table party_bookings add column if not exists source text;
alter table party_bookings add column if not exists gymdesk_ref text;
alter table party_bookings add column if not exists import_batch text;
alter table party_bookings add column if not exists imported_payment_id uuid;

alter table party_bookings drop constraint if exists party_bookings_import_source_chk;
alter table party_bookings add constraint party_bookings_import_source_chk
  check (source is null or source = 'gymdesk_import');

alter table party_bookings drop constraint if exists party_bookings_gymdesk_ref_chk;
alter table party_bookings add constraint party_bookings_gymdesk_ref_chk
  check (gymdesk_ref is null or gymdesk_ref ~ '^[a-f0-9]{64}$');

do $$ begin
  alter table party_bookings
    add constraint party_bookings_imported_payment_fk
    foreign key (imported_payment_id) references imported_payments (id) on delete set null;
exception when duplicate_object then null;
end $$;

create unique index if not exists party_bookings_gymdesk_ref_uidx
  on party_bookings (gymdesk_ref)
  where gymdesk_ref is not null;

comment on column party_bookings.payment_status is
  'paid means the host already paid in GymDesk. charged is still false. The importer does not run a card.';
comment on column party_bookings.gymdesk_ref is
  'SHA-256 of school, date, and start time for an imported party. One host booking per slot.';

alter table party_slots add column if not exists gymdesk_ref text;
alter table party_slots add column if not exists import_batch text;

alter table party_slots drop constraint if exists party_slots_gymdesk_ref_chk;
alter table party_slots add constraint party_slots_gymdesk_ref_chk
  check (gymdesk_ref is null or gymdesk_ref ~ '^[a-f0-9]{64}$');

create unique index if not exists party_slots_gymdesk_ref_uidx
  on party_slots (location_id, gymdesk_ref)
  where gymdesk_ref is not null;

comment on column party_slots.gymdesk_ref is
  'SHA-256 of school, date, and start time. Imported party slots use status closed. booked is not a slot status.';

alter table party_rsvps add column if not exists source text;
alter table party_rsvps add column if not exists gymdesk_ref text;
alter table party_rsvps add column if not exists import_batch text;

alter table party_rsvps drop constraint if exists party_rsvps_import_source_chk;
alter table party_rsvps add constraint party_rsvps_import_source_chk
  check (source is null or source = 'gymdesk_import');

alter table party_rsvps drop constraint if exists party_rsvps_gymdesk_ref_chk;
alter table party_rsvps add constraint party_rsvps_gymdesk_ref_chk
  check (gymdesk_ref is null or gymdesk_ref ~ '^[a-f0-9]{64}$');

create unique index if not exists party_rsvps_gymdesk_ref_uidx
  on party_rsvps (gymdesk_ref)
  where gymdesk_ref is not null;

comment on column party_rsvps.gymdesk_ref is
  'SHA-256 of the guest booking. guest_token_hash stores that same digest and is not mailed.';

alter table memberships add column if not exists gymdesk_ref text;
alter table memberships add column if not exists import_batch text;
alter table memberships add column if not exists class_label text;

alter table memberships drop constraint if exists memberships_gymdesk_ref_chk;
alter table memberships add constraint memberships_gymdesk_ref_chk
  check (gymdesk_ref is null or gymdesk_ref ~ '^[a-f0-9]{64}$');

alter table memberships drop constraint if exists memberships_class_label_chk;
alter table memberships add constraint memberships_class_label_chk
  check (
    class_label is null
    or (
      char_length(class_label) <= 120
      and class_label !~* ('te' || 'l:')
      and class_label !~* ('sm' || 's:')
    )
  );

create unique index if not exists memberships_gymdesk_ref_uidx
  on memberships (gymdesk_ref)
  where gymdesk_ref is not null;

comment on column memberships.gymdesk_ref is
  'Idempotency key for a Movement Academy term membership. gymdesk_member_id stays null so a placeholder membership is not overwritten.';
comment on column memberships.class_label is
  'Movement Academy class day and time label. The plan name repeats it. No billing schedule is created for these rows.';
