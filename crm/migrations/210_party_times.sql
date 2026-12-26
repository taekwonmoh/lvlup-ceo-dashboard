-- Go Ninja birthday parties are booked in the CRM: the switch for each location, and what
-- closed a party time.
--
-- Numbered 210. It follows 198_auto_checkin.sql.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Safe to apply before the new Worker. It adds no open time.

-- Off for both locations until an owner turns it on. No row means off, with these defaults.
-- The price is not here: it is in party_packages.
create table if not exists party_settings (
  location_id text primary key references locations (id) check (location_id in ('goninjaW', 'goninjaV')),
  booking_on boolean not null default false,
  min_days_online integer not null default 14 check (min_days_online between 0 and 90),
  late_days integer not null default 14 check (late_days between 0 and 90),
  late_fee_cents integer not null default 5000 check (late_fee_cents between 0 and 50000),
  full_refund_days integer not null default 21 check (full_refund_days between 0 and 180),
  cancel_fee_cents integer not null default 10000 check (cancel_fee_cents between 0 and 100000),
  waiver_version text,
  waiver_text text,
  updated_by text,
  updated_at timestamptz not null default now(),
  constraint party_settings_waiver_chk check ((waiver_text is null) = (waiver_version is null))
);

comment on table party_settings is
  'Per Go Ninja location: families can book and pay for a birthday party on the website. Off until an owner turns it on. An empty waiver means families sign at the desk.';

-- What closed a time. The first run also puts away the sample times and sample extras that 079
-- and 147 made up, so none of them can be booked. A later run never touches a time again.
do $$
begin
  if not exists (
    select 1 from pg_attribute
     where attrelid = 'party_slots'::regclass and attname = 'closed_reason' and not attisdropped
  ) then
    alter table party_slots add column closed_reason text
      constraint party_slots_closed_reason_chk check (closed_reason is null or closed_reason in ('staff', 'gymdesk', 'paying', 'booked'));

    update party_slots s set status = 'inactive', held_at = null
     where s.status in ('open', 'held') and s.starts_at > now()
       and not exists (select 1 from party_bookings b where b.slot_id = s.id and b.status not in ('cancelled', 'canceled'));

    update party_slots s
       set status = 'closed', held_at = null, closed_reason = case when b.source = 'gymdesk_import' then 'gymdesk' else 'booked' end
      from party_bookings b
     where b.slot_id = s.id and b.status not in ('cancelled', 'canceled');

    update party_addons set active = false where location_id in ('goninjaW', 'goninjaV') and active;
  end if;
end $$;

alter table party_slots add column if not exists closed_note text;
alter table party_slots add column if not exists created_by text;
alter table party_slots add column if not exists updated_by text;
alter table party_slots add column if not exists updated_at timestamptz not null default now();

comment on column party_slots.closed_reason is
  'Why a closed time is closed. staff: the desk closed it. gymdesk: a GymDesk party or hold has it. paying: a payment for it is being checked. booked: a CRM party has it.';
comment on column party_slots.status is
  'open can be booked. closed cannot, see closed_reason. inactive was removed and is never shown. held is only written by the Worker from before 210.';

-- One live time for each location and start. Of two at the same start, the one with a party
-- stays, or else the closed one, so a closed time is never opened by this.
do $$
declare twice record;
begin
  if to_regclass('party_slots_one_start') is null then
    update party_slots s set status = 'inactive', held_at = null
      from (select p.id, row_number() over (
                     partition by p.location_id, p.starts_at
                     order by (b.slot_id is not null) desc, (p.status = 'closed') desc, p.id) as place, b.slot_id is not null as has_party
              from party_slots p
              left join (select distinct slot_id from party_bookings where status not in ('cancelled', 'canceled')) b on b.slot_id = p.id
             where p.status <> 'inactive') d
     where d.id = s.id and d.place > 1 and not d.has_party;
    select location_id, to_char(starts_at at time zone 'America/Chicago', 'YYYY-MM-DD HH24:MI') as starts into twice
      from party_slots where status <> 'inactive' group by location_id, starts_at having count(*) > 1 limit 1;
    if found then
      raise exception 'STOP: two booked parties at % start at %. Move one of them first.', twice.location_id, twice.starts;
    end if;
  end if;
end $$;

create unique index if not exists party_slots_one_start on party_slots (location_id, starts_at) where status <> 'inactive';
create index if not exists party_slots_board_idx on party_slots (location_id, starts_at);

alter table party_settings enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on party_settings from anon, authenticated';
  end if;
end $$;
