-- One CRM, two sides: LVLUP and Go Ninja. This is the switch, and only the switch.
--
-- Numbered 220. It follows 212_party_bookings.sql.
-- Additive and idempotent. Safe to re-run. Writes no row, so nothing changes for anyone.
-- Safe to apply before the new Worker.
--
-- No row, or 'off': the CRM as it was. 'owners': the two owners can switch sides.
-- 'staff': every login with a Go Ninja location sees the Go Ninja side.
-- DO NOT set 'staff' in production until the walls between the two brands are live (Stage 1b in
-- the plan): before that, family pages still show each brand the notes and payments of the other.
create table if not exists crm_sides (
  only_row boolean primary key default true check (only_row),
  open_to text not null default 'off' check (open_to in ('off', 'owners', 'staff')),
  updated_by text,
  updated_at timestamptz not null default now()
);

comment on table crm_sides is
  'Who can switch between the LVLUP side and the Go Ninja side of the CRM. One row at most. No row means off. A side is only a view: it never gives a login a right.';
comment on column crm_sides.open_to is
  'off, owners or staff. Do not set staff before the walls between the two brands are live.';

alter table crm_sides enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on crm_sides from anon, authenticated';
  end if;
end $$;
