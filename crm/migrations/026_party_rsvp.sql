-- Party guest RSVP pages and the private host list.
-- Local tests read crm/migrations/026_party_rsvp.sql.
-- The ordered Supabase copy is 20261201000026_party_rsvp.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- PARTY_RSVP_ENABLED stays 0. This file does not charge a card,
-- does not send a message, and does not add an anon read policy.
-- Guest RSVP does not collect a phone number. The host list does not read parent_email.

do $party_rsvp$
begin
  if to_regclass('public.party_bookings') is null then
    return;
  end if;

  execute 'alter table party_packages add column if not exists brand text';
  execute 'alter table party_packages add column if not exists guest_capacity integer';
  execute 'alter table party_packages drop constraint if exists party_packages_capacity_chk';
  execute $chk$
    alter table party_packages add constraint party_packages_capacity_chk
      check (guest_capacity is null or guest_capacity > 0)
  $chk$;
  execute $comment$
    comment on column party_packages.guest_capacity is
      'Guest spots for this package. Null uses the booking default of 25.'
  $comment$;

  execute 'alter table party_bookings add column if not exists brand text';
  execute 'alter table party_bookings add column if not exists family_id uuid references families (id)';
  execute 'alter table party_bookings add column if not exists member_id uuid references members (id)';
  execute 'alter table party_bookings add column if not exists child_first text';
  execute 'alter table party_bookings add column if not exists child_last text';
  execute 'alter table party_bookings add column if not exists slug text';
  execute 'alter table party_bookings add column if not exists guest_capacity integer not null default 25';
  execute 'alter table party_bookings add column if not exists full_policy text not null default ''waitlist''';
  execute 'alter table party_bookings add column if not exists host_view_days integer not null default 7';
  execute 'alter table party_bookings add column if not exists host_token_hash text';

  execute 'alter table party_bookings drop constraint if exists party_bookings_brand_chk';
  execute $chk$
    alter table party_bookings add constraint party_bookings_brand_chk
      check (brand is null or brand in ('lvlup', 'goninja'))
  $chk$;
  execute 'alter table party_bookings drop constraint if exists party_bookings_full_policy_chk';
  execute $chk$
    alter table party_bookings add constraint party_bookings_full_policy_chk
      check (full_policy in ('waitlist', 'contact_host'))
  $chk$;
  execute 'alter table party_bookings drop constraint if exists party_bookings_capacity_chk';
  execute $chk$
    alter table party_bookings add constraint party_bookings_capacity_chk
      check (guest_capacity > 0)
  $chk$;
  execute 'alter table party_bookings drop constraint if exists party_bookings_host_days_chk';
  execute $chk$
    alter table party_bookings add constraint party_bookings_host_days_chk
      check (host_view_days >= 0 and host_view_days <= 60)
  $chk$;
  execute 'alter table party_bookings drop constraint if exists party_bookings_slug_chk';
  execute $chk$
    alter table party_bookings add constraint party_bookings_slug_chk
      check (slug is null or slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
  $chk$;

  execute 'create unique index if not exists party_bookings_slug_uidx on party_bookings (slug) where slug is not null';
  execute $comment$
    comment on column party_bookings.slug is
      'Public RSVP path. Go Ninja is https://goninja.net/events/<slug>. LVLUP is https://lvlupma.com/events/<slug>.'
  $comment$;
  execute $comment$
    comment on column party_bookings.guest_capacity is
      'Guest spots. Default 25 unless the package sets guest_capacity.'
  $comment$;
  execute $comment$
    comment on column party_bookings.host_view_days is
      'Host list stays read-only this many days after the start, then the token expires. Default 7.'
  $comment$;
  execute $comment$
    comment on column party_bookings.host_token_hash is
      'Hash of the unguessable host token. The raw token is not stored.'
  $comment$;

  execute $ddl$
    create table if not exists party_rsvps (
      id uuid primary key default gen_random_uuid(),
      booking_id uuid not null references party_bookings (id),
      child_first text not null,
      child_last text not null,
      child_age text not null,
      parent_name text not null,
      parent_email text not null,
      allergy_note text not null default '',
      status text not null check (status in ('rsvp', 'waitlist', 'cancelled')),
      waiver_document_code text not null,
      waiver_signer_name text not null default '',
      waiver_accepted boolean not null default false,
      guest_token_hash text not null,
      rsvped_at timestamptz not null default now(),
      lead_marked boolean not null default false,
      created_at timestamptz not null default now()
    )
  $ddl$;
  execute 'create unique index if not exists party_rsvps_token_uidx on party_rsvps (guest_token_hash)';
  execute $comment$
    comment on table party_rsvps is
      'One row per child. parent_email is for staff. The host list shows a first name, last initial, age, waiver, allergy flag, and time.'
  $comment$;

  execute $ddl$
    create table if not exists party_rsvp_settings (
      id smallint primary key default 1 check (id = 1),
      host_view_days_after integer not null default 7 check (host_view_days_after >= 0 and host_view_days_after <= 60),
      default_guest_capacity integer not null default 25 check (default_guest_capacity > 0)
    )
  $ddl$;
  execute $seed$
    insert into party_rsvp_settings (id) values (1) on conflict (id) do nothing
  $seed$;

  execute 'alter table party_rsvps enable row level security';
  execute 'alter table party_rsvp_settings enable row level security';
end
$party_rsvp$;
