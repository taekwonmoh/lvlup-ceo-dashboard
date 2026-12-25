-- Holds that families place themselves from the members site.
--
-- The hold itself is still one holds row and one membership_freezes row for each membership,
-- so billing, booking, and the front door keep reading what they read before. family_holds says
-- who asked, and whether staff still have to freeze the student in GymDesk.
--
-- Numbered 184. Additive and idempotent. Safe to apply before the new Worker: every new column
-- is empty or has a default, and only that Worker reads them. Off at every school until staff
-- turn it on in Settings. Charges nothing, sends nothing, and changes no bill.

create table if not exists family_holds (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null references families (id),
  location_id text not null references locations (id),
  -- The student whose profile it was placed from.
  member_id uuid not null references members (id),
  start_on date not null,
  -- The last day on hold, as the family asked for it.
  end_on date not null,
  placed_by_email text not null,
  placed_by_name text,
  placed_at timestamptz not null default now(),
  withdrawn_at timestamptz,
  withdrawn_by text,
  gymdesk_task text check (gymdesk_task in ('freeze', 'unfreeze')),
  gymdesk_done_at timestamptz,
  gymdesk_done_by text,
  check (end_on >= start_on)
);
create index if not exists family_holds_location_idx on family_holds (location_id, end_on);
create index if not exists family_holds_family_idx on family_holds (family_id);
create index if not exists family_holds_member_idx on family_holds (member_id);

comment on table family_holds is
  'A membership hold a parent or adult member placed online. The dates in force are on the linked holds rows, which staff can change.';
comment on column family_holds.gymdesk_task is
  'What staff still have to do in GymDesk while it collects this tuition. Null when nothing is needed. Finished when gymdesk_done_at is set.';

-- Everybody one hold covers. Students who share a membership go on hold together.
create table if not exists family_hold_students (
  family_hold_id uuid not null references family_holds (id) on delete cascade,
  member_id uuid not null references members (id),
  hold_year integer not null,
  slot integer not null default 1 check (slot >= 1),
  released boolean not null default false,
  primary key (family_hold_id, member_id)
);
-- Two parents pressing the button at the same moment still make one hold.
create unique index if not exists family_hold_students_year_uidx
  on family_hold_students (member_id, hold_year, slot) where not released;

comment on column family_hold_students.slot is
  '1 for the first hold a student starts in that calendar year, 2 for the second when the school allows two.';
comment on column family_hold_students.released is
  'True when the hold was taken back before it began, so the year is free again.';

alter table holds add column if not exists family_hold_id uuid references family_holds (id);
alter table holds add column if not exists paid_days_moved integer;
alter table holds add column if not exists term_days_moved integer;
alter table holds add column if not exists before_family_hold jsonb;
alter table holds add column if not exists moved_to date;
alter table holds add column if not exists bill_move text not null default 'crm' check (bill_move in ('crm', 'gymdesk', 'done'));
create index if not exists holds_family_hold_idx on holds (family_hold_id) where family_hold_id is not null;

comment on column holds.paid_days_moved is
  'How many days this hold has moved memberships.paid_through_on so far. Null: this hold never moves it. Kept equal to the length of the hold, so ending it early gives the difference back.';
comment on column holds.term_days_moved is
  'The same for memberships.ends_on.';
comment on column holds.before_family_hold is
  'Bill dates as they were, so taking the hold back before it begins leaves no trace on billing.';
comment on column holds.moved_to is
  'The bill date this hold moved skipped_from to. A schedule on any other day was moved by a person since, and is left there.';
comment on column holds.bill_move is
  'crm: this app moves the bill for the hold. gymdesk: GymDesk collected the tuition when the hold was placed and keeps the bill date, so billing checks whether that date already has the hold in it. done: nothing is left to move.';

alter table family_holds enable row level security;
alter table family_hold_students enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon')
     and exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table family_holds, family_hold_students from anon, authenticated';
  end if;
end $$;
